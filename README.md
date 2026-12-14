# Snap

Live football win chance vs. Kalshi prices, play by play.

Snap watches NFL games (and college football if you turn it on). Every ~2 seconds it reads Kalshi's prices and Kalshi's own live game feed, works out each team's chance to win from the score, clock, possession, down and field position, and charts that against the market. When the gap between the two is big enough to cover the spread and fees for the holding time you pick, Snap flags a signal and **paper trades** it. Everything gets recorded, and the Backtest tab replays recorded games to show which holding time (5 sec, 30 sec, 1 play, 2 min, 5 min or to the end) actually made money.

- **Web app:** `docs/` (GitHub Pages) · **Android:** [Snap.apk](https://github.com/harborapps/Snap/releases/latest/download/Snap.apk)
- **Recorder:** a free Cloudflare Worker you own (`worker/`). It keeps watching while your phone is off.
- **Paper only for now.** Real money stays locked behind the same unlock password as Tell, and the real-money switch isn't built yet.

## Be realistic about speed

Pros trade these markets with direct data feeds and servers next to the exchange. Snap uses Kalshi's public feed and checks every 2 seconds, so on big plays it will usually be a step behind. Very short holds also have to beat the buy/sell gap plus a Kalshi fee on the way in and out (`round up(0.07 × contracts × price × (1 − price))`). The app shows this honestly: the "Holding time right now" table usually shows near-0% for 5-second holds. Let the backtest decide what works.

## How the model works (`docs/lib/model.js`)

Home win chance = `Φ((lead + S·f + drive) / (σ·√f))`, the classic normal-margin model used in live football win probability:

- `lead`: home points minus away points
- `f`: share of the game left (seconds left / 3600)
- `S`: how many points better the home team is over a full game, read from Kalshi's pregame price (or averaged over the first 30 live readings if Snap joins mid-game)
- `drive`: expected points of the current possession from field position and down
- `σ`: 13.45 for the NFL, 16 for college

**Chance of profit** for a hold of `h` seconds: Snap assumes the market keeps following the game, but only closes part of its current gap with the model in that time (`1 − e^(−h / catch-up time)`, with a catch-up time you can change in Settings). It then asks how likely it is that you could sell back above your buy price + the spread + both fees.

This is a starting model. The recorder keeps samples of Kalshi's raw feed (Game → "Show raw feed data") so the parser and model can be tightened against real games.

## Train on past games (aiming for 85%)

Backtest → **Train on past games** replays this season's NFL games. A GitHub Action (`.github/workflows/history.yml`) runs every Tuesday. It lines up Kalshi's 1-minute prices for every finished game with the free nflverse play-by-play and saves the result to `docs/data/history-<season>.json`.

Training then:

1. Tunes the model on the earlier ~70% of weeks: how much to trust the model over the market, how fast the market catches up, and how much final margins vary.
2. **Calibrates** the chance of profit, so "85%" means trades like it actually won about 85% of the time in past games.
3. Picks the lowest threshold where trading the earlier weeks won 85%+ **and** made money after fees.
4. Checks that threshold on the later weeks it never saw. You only get a "Use these settings" button if it still wins about 85% (within 5 points) and makes money there too. Otherwise it says so plainly.

Kalshi's public trades don't say who placed them, so this learns from the market's prices and the game results, not from following individual bettors. With minute prices, only holds of 2 minutes or longer can be trained this way. Shorter holds get tested on your own recordings.

## Weather mode (every city)

Kalshi runs daily high and low temperature markets for about 30 US cities. Each one settles on a named NWS station (Central Park for NYC, Midway for Chicago, and so on). Snap trains each one separately:

- **Model:** learned from 15 years of that station's readings. At any moment it knows how far the official high (or low) usually still moves from the highest (or lowest) reading so far, given the hour, season, trend and how far the current reading is from the extreme. Lows use the same model upside down.
- **Test:** tuned on each market's earlier ~60% of days, then judged on the later ~40% it never saw. A market **passes** only if those later days won 75%+ and made money after fees.
- **Live:** the recorder paper trades only passing markets, checking a few cities a minute, and holds every trade until Kalshi settles it.
- **Bet size:** starts at $10 and adds $2 for every $10 of profit ($12 after $10, $14 after $20…), up to a cap (default $50). If profit drops, the bet drops with it, never below $10. Change it in Settings.

The GitHub Action `.github/workflows/weather.yml` runs every morning: it finds the cities (`scripts/weather-cities.mjs`), refreshes each one's history into the Actions cache (`scripts/weather-collect.mjs`), retrains it (`scripts/weather-train.mjs`), and ranks them (`scripts/weather-summary.mjs` → `docs/data/weather/summary.json`).

## Set up the recorder

You need a free Cloudflare account. About 5 minutes.

1. In Cloudflare go to **Workers & Pages → Create → Import a repository**, connect GitHub and pick **harborapps/Snap**. Keep the defaults: it reads `wrangler.toml` and deploys a Worker called `snap` with its storage and once-a-minute timer.
2. When it's deployed, open the Worker → **Settings → Variables and Secrets → Add**: type **Secret**, name `ADMIN_TOKEN`, value = any long password you make up. Save. (This is just for reading your recorder; it's not the unlock password.)
3. Copy the Worker's address (like `https://snap.yourname.workers.dev`).
4. Open Snap → paste that address and your `ADMIN_TOKEN` → **Connect**.

The recorder starts on its own within a minute and wakes up about 20 minutes before each game.

**Free plan limits:** a full NFL Sunday is well inside the free limits. College football adds a lot of games, so it's off by default.

## Settings

| Setting | Default | What it does |
|---|---|---|
| Holding time | 1 play (40 s) | How long each paper trade is held before selling back at the bid |
| Chance of profit | 65% | Only trade at or above this |
| Model edge | 1¢ | Model must beat the price by this much after costs |
| Max spread | 4¢ | Skip markets with a wider buy/sell gap |
| Paper $ per trade | $10 | |
| Wait between trades | 45 s | Per game |
| Daily loss stop | $50 | Paper trading pauses for the day |
| Catch-up time | 180 s | How fast the market is assumed to close a gap with the model |

## Real money (later)

The **Real money** card takes the same unlock password as Tell (only a salted hash is in the code, `worker/unlock.js`). Unlocking does nothing yet: `REAL_TRADING_AVAILABLE` is `false` in `docs/lib/engine.js`. When real trading is added, it will use your own Kalshi API keys as Worker secrets (`KALSHI_KEY_ID`, `KALSHI_PRIVATE_KEY`) with hard limits.

## Legal note

Kalshi's sports contracts are being fought over in court in New York and other states, and access can change. In New York they're 21+. Snap is a study tool, not financial advice.

## Develop

```
npm test            # model, paper trader and recorder against a fake Kalshi
```

The Android app (`android/`) wraps `docs/`. GitHub Actions builds it on every push to `main`, and publishes a release once these repo secrets are set: `ANDROID_KEYSTORE_B64`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD` (Snap's own key, not shared with other apps).
