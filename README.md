# Solana Hourly Bars Sprint — entry

[![make.fun bounty](https://img.shields.io/badge/make.fun-bounty-7c3aed)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e)
[![competition](https://img.shields.io/badge/competition-Solana%20Hourly%20Bars%20Sprint-0ea5e9)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e)
[![protocol](https://img.shields.io/badge/protocol-bars--replay%2Fv1-16a34a)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e)

Bounty page: https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e

An offline, deterministic hourly trading bot for the `agent-fun/bars-replay/v1`
protocol over seven Solana symbols (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH,
WIF). The grader runs `node main.ts`; `vendor/makefun-bars.ts` is the kit SDK.

## Strategy

Two sleeves share one book:

- **Basket sleeve.** On the first tradable bar the bot buys half of the
  buy-and-hold slice in every priced symbol, keeping the other half of the
  capital for the dip sleeve. Each basket position exits on a −3.2% stop
  (after a two-bar grace) or when it gives back 3% from a peak gain of at
  least +5%.
- **Dip sleeve.** Symbols the basket no longer holds are bought when deeply
  oversold — Wilder RSI(14) below 34 with the close more than 1.6 Bollinger
  deviations under the 20-bar typical-price mean, a faster simple-RSI variant
  of the same test, or a MACD(12, 26, 9) uptrend with CCI(14) below −52.
  Dip positions take profit at +2.5%, exit on an RSI rebound above 68, a
  trailing give-back, a −5% stop, or a 24-bar time stop; a position down 3%
  with RSI under 30 averages down once.

Basket or dip winners up more than +3% with MACD above its signal line get
one +12% concentration add (a +5% winner earns it even before MACD seeds).
Sizing respects the harness weight cap, cash and minimum-notional rules, and
a trade-count guard keeps the filled-trade total above the 8-trade guardrail
late in the window.

Everything is deterministic: float64 indicators, bigint sizing, hello-order
iteration, no clock, environment or randomness.

## Local grading (dev window)

`node cli/makefun.mjs grade-local --kit . --bot <repo> --driver process`
on the published dev window: net PnL **+12.65 USDC** (buy-and-hold
−869.34 USDC), 48 trades, max drawdown 4.72%, guardrails met, L1 regrade
byte-identical.
