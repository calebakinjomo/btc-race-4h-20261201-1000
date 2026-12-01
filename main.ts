// RidgeScalp — a momentum scalper for the make.fun BTC scalp race (bars-replay/v1).
//
// Idea: BTC's 1-minute bars carry mild positive autocorrelation, but a full-size
// round trip costs ~13 bps while a single minute moves ~7.5 bps, so a scalper has
// to ride the 15–60 minute moves, not the 1-minute noise. RidgeScalp enters when
// the 15-bar return clears +25 bps with the fast EMA above the slow EMA, then
// scales in — up to 8 lots of $100 — while the 5-bar return keeps confirming, and
// scales out in slices: one lot at +40 bps, half the rest at +60 bps, the remainder
// on a trailing stop once the position has peaked +40 bps, a hard stop at −25 bps,
// or a 120-bar time stop. A hard-stop or time-stop exit starts a 20-bar cooldown
// so the bot does not bleed straight back into the same chop. Long only, one symbol (CBBTC),
// $100 lots, at most one order per bar.
//
// All arithmetic is integer (BigInt) bps math: no floats, no clock, no network, no
// files, no randomness — two runs on the same bars produce identical orders.
//
// Backtested on the kit dev window (1,440 bars, 2026-11-30 11:00 → 2026-12-01
// 11:00 UTC, +2.90% drift) with a harness-exact replay: net PnL +$2.24, 149
// trades, per-4h-block trades [20, 20, 23, 36, 24, 26], max drawdown $13.90
// (1.39%). Two engine rules shape the design and are modelled exactly: a partial
// sell is refused when the slice is worth under the $100 minimum notional, so
// partial exits only fire when the slice clears it; and the harness flatten at
// the end is not a counted trade. The trade count clears the race's 20-trade
// bar in every dev block, but only just in the two chop blocks (20 each); the
// PnL is thin and regime-dependent — the chop blocks lose ~$6–7 each and the
// trend blocks have to earn it back — so the race outcome is honestly uncertain,
// and single-parameter moves flip the dev PnL by several dollars either way.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const BPS = 10_000n;

// Entry: 15-bar return and EMA confirmation.
const LOOKBACK = 15;
const ENTRY_BPS = 25n;
const EMA_FAST_SPAN = 5;
const EMA_SLOW_SPAN = 20;
const EMA_SCALE = 1_000_000n;

// Sizing: $100 lots (the race minimum), at most 8 lots ($800) in one position.
const LOT_USDC = 100_000_000n; // $100 in micro-USDC
const MAX_LOTS = 8;
// Scale-in: 5-bar return re-confirms, at least 2 bars after the previous lot.
const ADD_LOOKBACK = 5;
const ADD_BPS = 8n;
const ADD_GAP_BARS = 2;

// Exits (position PnL in bps against the position's cost basis).
const TP1_BPS = 40n; // sell one lot
const TP2_BPS = 60n; // sell half of what is left
const ARM_BPS = 40n; // trailing stop arms once the peak reaches this
const TRAIL_BPS = 15n; // trail distance below the peak, once armed
const STOP_BPS = 25n; // hard stop
const MAX_HOLD_BARS = 120;
const COOLDOWN_BARS = 20; // bars to sit out after a hard-stop or time-stop exit

const MAX_SLIPPAGE_BPS = 100; // 1% — a 1-minute move never gets near this

// Position bookkeeping, all derived from the fills the harness reports back.
let closes: bigint[] = [];
let emaFast = 0n;
let emaSlow = 0n;
let lots = 0;
let peakBps = 0n;
let heldBars = 0;
let lastAddSeq = -1000;
let cooldown = 0;

function emaUpdate(prev: bigint, price: bigint, span: number): bigint {
  return prev + ((price * EMA_SCALE - prev) * 2n) / BigInt(span + 1);
}

function buy(state: BarsState, orders: OrderInput[]): void {
  const room = state.weightRoom(SYMBOL);
  const size = LOT_USDC < room ? LOT_USDC : room;
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  if (size >= minNotional && size <= state.cash) {
    orders.push({
      side: 'buy',
      symbol: SYMBOL,
      notional_quote_units: size.toString(),
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
    // Record the decision bar (not the fill's timestamp): the add-gap clock
    // runs from when the order was decided.
    lastAddSeq = state.seq;
  }
}

/** A partial sell is refused when the slice is worth less than the minimum
 * notional, so only send one when its value at the latest close clears it. */
function partialSell(state: BarsState, orders: OrderInput[], qty: bigint): void {
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  if (qty > 0n && state.value(SYMBOL, qty) >= minNotional) {
    orders.push({ side: 'sell', symbol: SYMBOL, qty: qty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
  }
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const close = state.close(SYMBOL);
    if (close === null) return [];

    // Fold in the fills of the orders decided on the previous bar.
    for (const fill of batch.fills) {
      if (fill.symbol !== SYMBOL || fill.status !== 'filled') continue;
      if (fill.side === 'buy') {
        lots += 1;
        peakBps = 0n;
        heldBars = 0;
      } else {
        lots = Math.max(0, lots - 1);
      }
    }
    // A full sell closes the whole position at once, not one lot: when the
    // position is flat the lot count resets, or later trips stay stuck at the
    // cap with a single lot and can never scale in again.
    if ((state.positions.get(SYMBOL)?.qty ?? 0n) === 0n) lots = 0;

    closes.push(close);
    const seq = state.seq;
    if (emaFast === 0n) {
      emaFast = close * EMA_SCALE;
      emaSlow = close * EMA_SCALE;
    }
    emaFast = emaUpdate(emaFast, close, EMA_FAST_SPAN);
    emaSlow = emaUpdate(emaSlow, close, EMA_SLOW_SPAN);
    if (cooldown > 0) cooldown -= 1;

    const orders: OrderInput[] = [];
    const pos = state.positions.get(SYMBOL);
    const qty = pos?.qty ?? 0n;
    const cost = pos?.cost ?? 0n;

    if (qty === 0n) {
      // Flat: look for a momentum entry.
      if (seq >= LOOKBACK && cooldown === 0) {
        const back = closes[seq - LOOKBACK];
        const ret = ((close - back) * BPS) / back;
        if (ret >= ENTRY_BPS && emaFast > emaSlow) buy(state, orders);
      }
      return orders;
    }

    // Holding: mark the position, then decide one action for this bar.
    heldBars += 1;
    const value = (qty * close) / 10n ** 7n;
    const pnlBps = ((value - cost) * BPS) / cost;
    if (pnlBps > peakBps) peakBps = pnlBps;

    // Scale in while the short-term return keeps confirming.
    if (lots < MAX_LOTS && seq - lastAddSeq >= ADD_GAP_BARS && seq >= ADD_LOOKBACK) {
      const back5 = closes[seq - ADD_LOOKBACK];
      const ret5 = ((close - back5) * BPS) / back5;
      if (ret5 >= ADD_BPS && pnlBps > -STOP_BPS) {
        buy(state, orders);
        return orders;
      }
    }

    // Exits, in priority order. Partial sells go through the min-notional
    // guard: a slice worth under $100 is refused, so it is never sent — and
    // when a partial is blocked the later exits still get their turn.
    if (pnlBps >= TP2_BPS) partialSell(state, orders, qty / 2n);
    if (orders.length === 0 && pnlBps >= TP1_BPS && lots > 1) {
      partialSell(state, orders, qty / BigInt(lots));
    }
    if (orders.length === 0 && peakBps >= ARM_BPS && pnlBps <= peakBps - TRAIL_BPS) {
      orders.push({ side: 'sell', symbol: SYMBOL, qty: qty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
    } else if (orders.length === 0 && pnlBps <= -STOP_BPS) {
      orders.push({ side: 'sell', symbol: SYMBOL, qty: qty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
      cooldown = COOLDOWN_BARS;
    } else if (orders.length === 0 && heldBars >= MAX_HOLD_BARS) {
      orders.push({ side: 'sell', symbol: SYMBOL, qty: qty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
      // A position that timed out went stale: sit out the same cooldown as a
      // hard stop instead of buying straight back into the same drift.
      cooldown = COOLDOWN_BARS;
    }
    return orders;
  },
});
