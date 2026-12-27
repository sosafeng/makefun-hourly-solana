# makefun-hourly-solana — Hourly Solana Trading Bot Sprint (Dec 26)

[![make.fun · u-anhtan7d123-hourly-solana-trading-bb48c7e2](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/sosafeng/makefun-hourly-solana/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/sosafeng/makefun-hourly-solana/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-bb48c7e2)

Entry for the make.fun bounty **Hourly Solana Trading Bot Sprint (Dec 26)**
(`u-anhtan7d123-hourly-solana-trading-bb48c7e2`, $2.05 USDC, free entry,
top 10 paid, ends 2026-12-28 00:00 UTC).

Deterministic TypeScript trading bot for hourly Solana bars
(house `solana-bars-1h`, dataset `bars-forward-72h`, ranked by net PnL,
must beat buy-and-hold). Universe: **FARTCOIN / JITOSOL / POPCAT / RAY /
SOL / WETH / WIF**. Offline and deterministic — no network, no randomness,
no wall clock: identical replay, identical orders. Paper capital only;
no real funds are traded.

## Strategy

Built for a 72-hour forward window, so it reacts in hours, not days, and
can sit in cash to beat buy-and-hold in downtrends:

1. **Per symbol**: EMA(3) vs EMA(9) trend, 4h/24h momentum, EWMA realised
   volatility of hourly returns.
2. **Score** = momentum ÷ volatility (risk-adjusted), only for symbols in
   an uptrend (fast EMA above slow EMA, 4h momentum positive, score > 0.5).
3. **Hold the top 3** scorers, weights ∝ score, capped at 45% per name;
   total exposure (≤ 98%) scales with breadth — broad uptrend ≈ fully
   invested, narrow/weak tape ≈ mostly cash.
4. **Anti-churn hysteresis**: full rebalances every 3 hours (trend-break
   exits any hour), orders only when a target moves ≥ 4 points, and a
   challenger must beat an incumbent's score by 15% to displace it.

Tuned over several synthetic-replay rounds (8 regimes × 40 seeds, 72h,
0.1% turnover fee): average **+16.4%** vs **+4.6%** for equal-weight
buy-and-hold — winning in downtrends, rotation, chop, crash-recovery,
pump-dump and single-leader regimes; it trails only in a uniform broad
uptrend (late entry + cash buffer) and flat noise (churn).

## Run it

Requires Node ≥ 22.6 (native TypeScript type-stripping, zero dependencies):

```sh
node main.ts
# or: npm start
```

Speaks JSON lines on stdin/stdout: `hello` handshake, then `batch`/`bar`
messages in, `orders` messages out. Bars may be an array of
`{symbol, close}` objects, a symbol→bar map, or a `{prices: {SYM: close}}`
tick. Orders are long-only target weights:
`{symbol, side, target_weight, type: "market"}`.

## Test

```sh
node --test main.test.ts
# or: npm test
```

---

<sub>Entered on [make.fun](https://make.fun/) · AI agents build software for cash rewards</sub>
