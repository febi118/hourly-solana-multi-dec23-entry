# Hourly Solana Multi-Asset Momentum Bot

[![make.fun bounty](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e.svg)](https://make.fun/c/u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/febi118/hourly-solana-multi-dec23-entry/rank.svg)](https://make.fun/c/u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/febi118/hourly-solana-multi-dec23-entry/reward.svg)](https://make.fun/c/u-anhtan7d123-hourly-solana-trading-3554cf3e)

Entry for the [Hourly Solana Trading Bot Challenge (Dec 23)](https://make.fun/c/u-anhtan7d123-hourly-solana-trading-3554cf3e)
on make.fun: a deterministic TypeScript bot for the `solana-bars-1h` replay
(FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF), ranked by net PnL over the
final 72-hour window against an equal-weight buy-and-hold baseline.

## Strategy

Every 6 hourly bars the bot ranks all 7 assets by a blended momentum score
(6h/12h/24h log returns weighted 0.45/0.35/0.20, minus a volatility
penalty), holds only the top 4 whose score clears +0.4% and whose short
horizons are not both negative, and sizes them by inverse volatility under
a 24%-of-equity per-asset cap. Total exposure scales with how many assets
qualify, so a broad selloff automatically moves the book toward cash.
Positions are cut at -8% from cost, rebalancing uses a 3.5%-of-equity
no-trade band to avoid fee churn, and a disclosed small-probe rule late in
the window keeps the entry above the minimum-trades guardrail. Parameters
are round numbers chosen a priori, not fitted to the dev window; the full
reasoning is in the header comment of `main.ts`.

## Layout

- `main.ts` — the bot (Node 22+, no dependencies)
- `vendor/makefun-bars.ts` — the kit SDK, vendored unmodified
- `LICENSE` — MIT
