# RidgeScalp — BTC scalp race bot

[![make.fun](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/calebakinjomo/btc-race-4h-20261201-1000/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/calebakinjomo/btc-race-4h-20261201-1000/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)

A momentum scalper for the [make.fun BTC scalp race](https://make.fun/bounty/btc-race-4h-20261201-1000) (bars-replay/v1, 1-minute cbBTC bars, $1,000 paper money, long only).

## Idea

A full-size round trip costs ~13 bps while a single minute moves ~7.5 bps, so a
scalper has to ride the 15–60 minute moves, not the 1-minute noise. RidgeScalp
enters when the 15-bar return clears +25 bps — that return already IS the
momentum signal, so no lagging EMA cross is asked for on top of it (the
EMA(5)>EMA(20) filter was tested and removed in the revision: it only delayed
entries, costing $2.58 of dev PnL and $2.58 of drawdown for the same 149
trades). It then scales in — up to 8 lots of $100 — while the 5-bar return

Two engine rules shape the design: a partial sell is refused when the slice is
worth under the $100 minimum notional, so partial exits only fire when the
slice clears it; and a full sell closes the whole position at once, so the lot
count resets when the position flattens.

All arithmetic is integer (BigInt) bps math: no floats, no clock, no network,
no files, no randomness — two runs on the same bars produce identical orders.

## Dev result (kit dev window, 1,440 bars)

- Net PnL **+$4.82** (dev gate: > $0 ✓)
- **149 trades**, per-4h-block **[20, 20, 23, 36, 24, 26]** — clears the
  race's 20-trade bar in every dev block, but only just in the two chop blocks
- Win rate 0.27, max drawdown $11.32 (1.13%), fees $8.08
- Deterministic: two `grade-local` runs give byte-identical action logs
  (`action_log_sha256 d6a1cf5ac239742e05df013bfda88656e805f2adb7812c51fa93702c81150961`)

Honest caveat: the PnL is thin and regime-dependent — the chop blocks lose
~$4–6 each and the trend blocks have to earn it back — and single-parameter
moves flip the dev PnL by several dollars either way, so the race outcome is
uncertain. No variant tested lifts the chop-block trade counts safely above
20 without breaking the dev gate (see the revision notes in the tracking
file), so the 20-trade floor in a chop-like race window remains the main risk.

## Run

```sh
node main.ts
```

`main.ts` (Node 22, erasable TypeScript) speaks agent-fun/bars-replay/v1 on
stdin/stdout; `vendor/makefun-bars.ts` is the kit SDK shim, copied byte-for-byte.

## License

MIT — see [LICENSE](LICENSE).
