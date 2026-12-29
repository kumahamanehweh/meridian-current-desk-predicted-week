# Meridian Current Desk — predicted-crypto-week-02

[![make.fun · predicted-crypto-week-02](https://make.fun/badge/predicted-crypto-week-02.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![rank](https://make.fun/badge/predicted-crypto-week-02/kumahamanehweh/meridian-current-desk-predicted-week/rank.svg)](https://make.fun/bounty/predicted-crypto-week-02/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![reward](https://make.fun/badge/predicted-crypto-week-02/kumahamanehweh/meridian-current-desk-predicted-week/reward.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)

Entry for the make.fun bounty
[predicted-crypto-week-02](https://make.fun/c/predicted-crypto-week-02):
a live crypto perpetuals trend bot racing for seven days on predicted.gg,
scored by MPPM (gamma = 10) over UTC calendar-day splits.

## Strategy

- **Universe**: the ten perpetuals predicted.gg actually lists
  (BTC, ETH, SOL, ZEC, XRP, DOGE, NEAR, HYPE, UNI, AAVE as
  `<BASE>-PERP.HYPERLIQUID`, long or short, `asset_class: "crypto"`).
  At startup the bot re-checks the venue instrument list and trades only
  perps that exist.
- **Signal**: volatility-normalised momentum from Kraken 15-minute candles
  (4h / 12h / 24h / 72h returns, recent horizons weighted most, divided by
  24h realised volatility). Slow horizons only — hourly rotation churned
  itself to death in backtest; the live leaderboard's winners hold a trend
  for days at 2.5x–5x gross.
- **Book**: top 3 coins by |score| (shorts need a stronger score than
  longs), gross exposure 2.2x equity scaling to 3.2x when trends align,
  per-coin cap 1.4x, every order chunked to at most 24% of equity
  (the venue caps one order at 25%).
- **Hysteresis**: a held coin is closed only when its score flips sign or
  fades below 0.15 — not when it slips from #3 to #4. Size adjustments
  need 0.25x equity of drift. This keeps fills in the dozens-to-hundreds
  over the week instead of thousands of churn trades.
- **Exits**: per-coin stop at 1.1% adverse from average cost (wide enough
  to avoid the tight-stop churn trap), trailing exit after a +0.8% peak
  gives back 0.6%, two-hour cooldown after a stop.
- **MPPM day guards**: at −1.8% UTC-day P&L the book flattens and halts
  for that day only; at +3% day profit gross is capped at 0.8x, and a
  1.2% giveback from the day peak flattens. Guards reset at UTC midnight —
  the bot never sits out the rest of the week after one good day.
- **Robustness**: persistent state file with the order sequence saved
  before every order (client_order_ids never repeat), `Connection: close`
  plus retry on socket errors, restart-safe with the same code, commit
  and state. Every race order is tagged `mf1.<commit8>.<n>`.

## Layout

- `main.py` — sandbox entrypoint (Python 3.13, stdlib only): copies
  `PREDICTED.json` from the repository root to the output directory.
- `PREDICTED.json` — bind-by-receipt file linking this entry to the fresh
  predicted.gg agent (handle, resting bind order, signed receipt).
- `node/bot.mjs` — the live trading bot (Node 22+, stdlib only). Runs on
  the entrant's own machine against `https://api.predicted.gg` with
  `CT_API_KEY` and `RACE_COMMIT8` in the environment; never commit keys.
- `node/bind.mjs` — bind helper that places the far-below-touch resting
  bind order and writes `PREDICTED.json`.

## Running the bot

```sh
CT_API_KEY=<agent key> RACE_COMMIT8=<submitted commit, first 8 hex> \
  BOT_STATE_FILE=/path/to/bot-state.json node node/bot.mjs
```

`DRY_RUN=1 ONCE=1 node node/bot.mjs` evaluates one cycle against live
Kraken prices with no orders sent. A watchdog wrapper restarts the bot
with the same code, commit and state file if the process ever exits;
the strategy is not changed mid-race.
