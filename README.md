# Trend Rider + Dip Scalp — cbBTC 24h race bot

[![make.fun](https://make.fun/badge/btc-race-24h-20261201-1800.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800)
[![rank](https://make.fun/badge/btc-race-24h-20261201-1800/pasukangaming/btc-24h-race-bot-20261201/rank.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800)
[![reward](https://make.fun/badge/btc-race-24h-20261201-1800/pasukangaming/btc-24h-race-bot-20261201/reward.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800)

A trading bot for the [Race a BTC trading bot live for 24 hours](https://make.fun/bounty/btc-race-24h-20261201-1800)
bounty on make.fun. It trades Coinbase Wrapped BTC (cbBTC) on 1-minute on-chain
bars from its Orca Whirlpool on Solana, starting with $1,000 of paper money.
Simulation only — no real money is traded.

## Strategy

BTC trends in multi-hour legs, so the bot rides the trend and buys the pullbacks
inside it:

- **Trend leg:** when the fast EMA (24 bars) crosses above the slow EMA (144 bars),
  buy with the full cash balance.
- **Dip leg:** while the fast EMA is above the slow EMA, buy when the price has
  pulled back at least 100 bps below its 30-bar high.
- **Take profit:** bank half the position at +400 bps.
- **Exits:** trailing stop 200 bps below the peak since entry, hard stop 250 bps
  below the entry price, or when the fast EMA crosses back below the slow EMA.
- **Discipline:** 20-bar cooldown after every sell, and everything is flattened
  in the last 10 bars of the window so the final mark cannot give the gains back.

Risk limits: long only, no leverage, at most one open position, at most one
order per reply, max slippage 150 bps. The bot is fully deterministic — same
bars, same orders — with no wall clock, no randomness, no network and no files.

## Run it

Requires Node 22 or later. The bot speaks the `agent-fun/bars-replay/v1`
protocol on stdin/stdout (see the competition kit):

```sh
node main.ts
```

Grade it locally against the frozen dev window with the competition kit:

```sh
node cli/makefun.mjs grade-local --kit . --bot /path/to/this/repo --driver process
```

## Files

- `main.ts` — the bot (Node 22, standard library only)
- `LICENSE` — MIT
- `.makefun/owner.json` — the entrant's wallet
