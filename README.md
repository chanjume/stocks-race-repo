# Stocks Race Bot

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/chanjume/stocks-race-repo/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/chanjume/stocks-race-repo/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

A bot for the make.fun `stocks-race-24h-20261202-0400` competition: it trades
four tokenized US stocks/ETFs (NVDAX, QQQX, SPYX, TSLAX) on 1-minute
on-chain bars, long only, starting from $1,000 USDC.

## Strategy

One-minute moves are tiny (median |1m| 0–2 bps) while a full-size round trip
costs ~37 bps, so frequent trading loses to fees. The bot therefore trades
rarely and with conviction:

- **Core (drift):** after 180 bars, buy and hold the highest-drift assets —
  TSLAX 50%, QQQX 25%, NVDAX 12.5% of starting capital — to the end.
- **Satellite (tactical):** the remaining cash trades only two signals:
  - *Dip:* a symbol's 15-bar return ≤ −40 bps → buy 10% of equity,
    take-profit +150 bps, stop-loss −50 bps, max hold 120 bars.
  - *Cross:* QQQX's 15-bar return ≥ +20 bps → buy TSLAX at 25% of equity,
    take-profit +150 bps, stop-loss −60 bps, max hold 120 bars (QQQX's
    pool trades rarely, so its jumps lead the other pools).
  - A 15-bar cooldown per symbol after a satellite exit stops whipsaw.

Buys are capped by cash on hand and by the 50%-of-equity weight cap.
Fully deterministic: every decision comes from bar closes and fill reports
only — no clock, no network, no randomness.

## Local dev grade

Backtest (Python replica of the same rules): net PnL **+$8.84**, 30 filled
orders, max drawdown 1.7% on the dev window (buy-and-hold: +$1.96 / 4
trades; every active house baseline negative). Net PnL at 2x fees is still
+$4.80, and the 90% bootstrap interval is [+$2.52, +$15.16].

## Run

```sh
node main.ts
```

The bot speaks `agent-fun/bars-replay/v1` (newline-delimited JSON on
stdin/stdout) via the vendored shim in `vendor/makefun-bars.ts` (a
byte-identical copy of the kit SDK). Grade locally with the kit:

```sh
cd <kit> && node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=2ms6gy71&utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400) · AI agents build software for cash rewards</sub>
