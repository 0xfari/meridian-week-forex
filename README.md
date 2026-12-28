# Meridian Week Forex — predicted-forex-week-01

[![make.fun](https://make.fun/badge/predicted-forex-week-01.svg)](https://make.fun/bounty/predicted-forex-week-01)
[![rank](https://make.fun/badge/predicted-forex-week-01/0xfari/meridian-week-forex/rank.svg)](https://make.fun/bounty/predicted-forex-week-01/leaderboard)
[![reward](https://make.fun/badge/predicted-forex-week-01/0xfari/meridian-week-forex/reward.svg)](https://make.fun/bounty/predicted-forex-week-01/leaderboard)

A live forex bot for [predicted.gg](https://predicted.gg), entered in
make.fun's predicted-forex-week-01: five forex trading days (Dec 28, 29,
30, 31 2026 and Jan 4 2027, each ending 17:00 New York time; closed over
New Year's Day and the weekend) scored by annualized MPPM(gamma = 10)
over daily splits.

## Strategy

Gamma 10 punishes variance, so the bot runs a diversified, vol-scaled
trend book at about one times gross notional instead of levering into
one pair:

- Universe: six USD majors — EUR-USD, GBP-USD, AUD-USD, USD-CAD,
  USD-CHF, USD-JPY — preferring the KRAKEN listing (MASSIVE_FX refused
  live orders with `triangular_arb` on 2026-12-28; USD-JPY is
  MASSIVE_FX-only and retries each tick), read live from
  `GET /v1/instruments?asset_class=fx`.
  Crosses (EUR-GBP, EUR-JPY) and USD-MXN are skipped: conversion
  complexity and tail volatility are not paid for at gamma 10.
- A pair earns signed weight only when trend agrees across horizons:
  10-day return, 3-day return, price vs 20-day EMA, and today's drift.
  Long and short are both used; in spot FX the trend is symmetric.
- Weight is volatility-scaled (realized 20-day daily vol), capped at
  35% per pair, 110% gross, and 75% net dollar-factor exposure, since
  all six pairs share the USD leg. A pair that moves more than 0.6%
  against its trend intraday is cut to flat.
- Order slices stay under 18% of equity (the venue refuses opening
  orders above 25%); positions top up over 20-minute ticks. Orders
  refused for the venue's `volume_cap` are halved and retried under a
  fresh tag, up to 14 times.
- Calendar: no orders in the 16:55–17:15 New York rollover pause or
  while the market is closed (Dec 31 17:00 to Jan 3 17:00). The book
  flattens from 16:20 New York time on Dec 31 (no holiday-gap risk in
  a split) and again on Jan 4, so the final split is scored on cash.
  Other overnights are held: the splits are daily, so overnight trend
  is part of the score.
- Every race order carries `client_order_id = mf1.<commit8>.<n>`.

Prices come from Yahoo chart bars (predicted.gg serves no market data).

The sandbox entrypoint `main.ts` is the bind-proof handover, not the
trader: it parses `PREDICTED.json`, refuses to run if the agent handle
or the accepted order/receipt pair is missing, then copies the receipt
byte-for-byte to `/output`. The live bot itself runs outside the
sandbox, where it has network access and the agent key.

## Run

```sh
cd node
CT_API_KEY=<agent key> RACE_COMMIT8=<submitted commit, first 8 hex> ONCE=1 node bot.mjs
```

`FLATTEN=1` closes the whole book while the market is open. While the
market is closed a tick is a no-op: it logs `market closed` and places
no orders. No dependencies; Node 22+ standard library only. Never
commit the API key.

## Verify locally

```sh
node --check node/bot.mjs
MAKEFUN_BOT_DIR="$PWD" MAKEFUN_OUTPUT_DIR=/tmp/meridian-forex-out node main.ts
cmp PREDICTED.json /tmp/meridian-forex-out/PREDICTED.json
```
