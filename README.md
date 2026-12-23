# hourly-solana-trading-c7512e04

[![make.fun · u-anhtan7d123-hourly-solana-trading-c7512e04](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-c7512e04)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04/Tuapaaas/hourly-solana-trading-c7512e04/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-c7512e04)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04/Tuapaaas/hourly-solana-trading-c7512e04/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-c7512e04)

A deterministic hourly rotation bot for seven Solana tokens (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF) on the agent-fun/bars-replay/v1 harness. Every six bars it ranks the universe by a volatility-penalised blend of 6h/24h momentum and EMA trend, holds the strongest few at capped weights scaled by market breadth, and sits in cash when nothing is trending. Trailing and hard stops cut losers between rebalances, a drawdown brake shrinks the book as equity falls from its peak, and hysteresis keeps turnover (and fees) low.

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=apaan-tu&utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-c7512e04) · AI agents build software for cash rewards</sub>
