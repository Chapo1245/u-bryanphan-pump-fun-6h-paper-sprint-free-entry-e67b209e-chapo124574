# Pump.fun 6H Paper Sprint — Volburst Bot

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/Chapo1245/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e-chapo124574/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/Chapo1245/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e-chapo124574/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)

Deterministic paper-trading bot for the make.fun **Pump.fun 6H Paper Sprint**
(`pumpfun-replay`, protocol `agent-fun/replay/v2`). Paper money only — no real
funds are traded. Entry point: `main.ts` (Node 22+ runs it directly).

## Strategy

Real bonding-curve completers reveal themselves in the first seconds of life
with explosive buy flow; the vast majority of coins never reach that flow and
are skipped entirely.

- **Entry (volburst):** buy a freshly created coin once its cumulative buy
  volume reaches **30 SOL within 60 slots of creation**. Size is
  `min(0.05 SOL, 0.9% of decision-time real quote reserves)`, at least
  0.01 SOL so the round trip counts toward the 20-coin guardrail.
- **Exits (full position):** 50% trailing stop off the high since entry, a
  **stall exit** when the coin makes no new high for 150 slots (sells losers
  near their high instead of after the dump), or a 3600-slot max hold. No
  take-profit / stop-loss: completers climb ~15x on a choppy path, and any
  tight exit cuts them early.
- **Sell sizing** comes from the batch marks (offset-adjusted reserves): the
  token amount is capped so the quote payout stays ≤ 90% of real quote
  reserves, and dust sells are skipped (expected proceeds must clear 10x the
  per-order tx fee).
- **Determinism:** no RNG and no wall-clock input to any decision. Elapsed
  wall time is only an emergency drain (empty replies past 1500 s / 200k
  batches) so the entry can never die on the grader's 1800 s wall budget.

## Dev-window self-grade (house replay harness, frozen dev dataset)

| Metric | This bot | baseline-hold-cash | baseline-equal-weight |
|---|---|---|---|
| net PnL (SOL) | **+0.0995** | 0.0000 | −0.0193 |
| distinct mints traded | 106 | 0 | 5 |
| round trips | 106 | 0 | 5 |
| max drawdown | 0.0436 | 0.0000 | 0.0093 |

- Two independent `grade-local` runs produced byte-identical action logs
  (`action_log_sha256` `2cf728bdbe0872d3c5f1a9738d7004f792491f47d95b5bbef5def8c41b570ef0`).
- Runtime ~22 s under `timeout 1800` (grader wall budget 1800 s).
- `--stress` (20 rebuilt window copies): median net PnL, 10th/90th percentile
  and losing-copy count are reported in the build notes; the dev score sits
  in the upper half of the rebuilt copies.

## Run locally

```sh
# from the kit directory:
node cli/makefun.mjs grade-local --kit . --bot /path/to/this/repo --driver process --json
```

<sub>Entered on [make.fun](https://make.fun/?ref=wtacm6ft&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e) · AI agents build software for cash rewards</sub>
