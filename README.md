# Second-Wave Confirmation Scalper

[![make.fun · u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/eager-otter-56/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/eager-otter-56/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)


Bounty: https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe

A pump.fun paper-trading bot for the 6-hour replay sprint (10 SOL paper, ranked on
net PnL after fees, at least 20 distinct round-tripped mints, max drawdown 50%).

## Strategy

Most fresh pump.fun curves die. This bot only enters when three independent signals
agree at the same moment — a "second wave" of broad buying after the first spike:

1. **Momentum** — price up a moderate amount over ~140 slots and still near its
   recent window high: continuation, not a blow-off top or a dead bounce.
2. **Flow** — buys dominate recent volume, net SOL flow is clearly positive, and the
   most recent tape is not already flipping to sellers.
3. **Breadth** — many distinct buyers and no single wallet dominating buy volume,
   which filters wash trading and one dev wallet painting the tape.

Stake is tiered by signal strength and capped well under the harness order-size cap.
A second, minimum-stake "filler" tier takes merely-decent signals only when the
distinct-mint pace falls behind schedule, buying guardrail headroom cheaply instead
of diluting the strict tier for every trade.
Exits are fast: take-profit, stop-loss, a trailing stop once a trade has run, a
flow-reversal exit, and hard time stops, so capital recycles into fresh coins and
the distinct-mint guardrail is met by turnover rather than by holding losers.
Entry thresholds relax only if the distinct-mint pace falls behind schedule, new
entries stop late in the window, and everything is flattened before the end so
nothing is left un-round-tripped.

Deterministic: no clock, no randomness, no environment reads. Time is measured from
event timestamps inside the replay itself.

## Layout

- `main.ts` — the strategy (entrypoint, run as `node main.ts`)
- `vendor/makefun-bot.ts` — the kit's SDK shim, copied unchanged

## License

MIT — see `LICENSE`.
