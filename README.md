# mf-pump-fun-paper-sprint

[![make.fun · u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/AuruumAshcroft/mf-pump-fun-paper-sprint/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/AuruumAshcroft/mf-pump-fun-paper-sprint/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

A paper-trading bot for the make.fun **Pump.fun Paper Sprint: Sharpest 6h Trader
Wins** bounty. It trades simulated SOL only — the house replay scorer fills every
order against recorded pump.fun bonding-curve data. No real money, no wallet, no
network.

## Strategy

Chasing a young curve that just ran up means being exit liquidity for bundled
wallets, so this bot only buys where a crowd, not one wallet, is doing the work:

- **Absorption dip (primary):** a mature curve (≥500 slots old, ≥15 SOL real
  reserve) down 28–55% from its recent high, where net flow over the last 25
  slots has already turned positive (≥1 SOL) with at least 8 distinct buyers,
  no dominant buyer, and the creator not selling into it.
- **Clean launch (small):** creator's own buy is modest (0.1–1 SOL), at most 2
  other buyers in the create slot (not a bundle), no create-slot sells, and the
  curve already holds ≥2 SOL a few slots in. Tiny toe-dip only.

Sizing is asymmetric and fee-aware: small first buys (a touch larger when
absorption flow is strong), and only small adds after price has doubled from
the last buy with flow still positive (losers stay cheap, proven runners earn
a little more size, up to a per-position stake and a portfolio exposure cap).
Exits: 18% hard stop, trailing stop (armed at +25%, 35% give-back), partial
take-profit at 1.8× cost, flow-fade exit, time stop, and a portfolio drawdown
halt at −18% from peak equity — well inside the 50% guardrail.

Guardrail pacing: the run needs ≥0.01 SOL round trips on ≥20 coins, so tiny
0.012 SOL probes on liquid, inflow-positive curves (sold as soon as they land)
top the count up during the first ~90 minutes if sleeve trades have not already
covered it. One of the five position slots is reserved for probes until the bar
is met.

Deterministic by construction: no clock, no randomness, no environment reads —
the two graded executions produce byte-identical action logs.

## Layout

- `main.ts` — entrypoint: parameter pre-flight validation, then wires the
  strategy into the SDK shim.
- `strategy.ts` — the two-sleeve strategy and its parameters.
- `vendor/makefun-bot.ts` — the kit's `sdk/ts/makefun-bot.ts`, vendored byte
  for byte.

Run by the grader as `node main.ts` (Node 22+, TypeScript stripped natively, no
dependencies, no build step).

## License

MIT — see `LICENSE`.
