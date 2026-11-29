# Priced In?

**Hear a market-moving claim, see its impact across prediction markets, and act from the Even Realities G2 ring while the moment is still live.**

## The problem

The useful moment is short: a central banker says one consequential sentence, market odds move, and the audience is still deciding what it meant. Priced In? is for people watching live macro, crypto, and news events who want a grounded read without looking down at a phone or confusing a real-time observation with trading advice.

## How it works

```mermaid
flowchart LR
  LISTEN["Listen on G2"] --> CLAIM["Grounded claim"]
  CLAIM --> IMPACT["Ranked impact map"]
  FINDER["AI market finder (plan, search, refine)"] --> IMPACT
  TAPE["Live venue prices"] --> VERDICT["Priced-in verdicts"]
  IMPACT --> VERDICT
  VERDICT --> LENS["G2 call card"]
  LENS -->|"ring hold / double tap"| ACTIONS["Paper position or log"]
  VERDICT --> TG["Paired Telegram companion"]
  TG --> FOLLOWUPS["Receipts and follow-ups"]
```

The glasses listen to the live event and surface only claims grounded in a verbatim quote. Each claim maps to a primary prediction market plus ranked direct and second-order impacts from the closed candidate set. The server compares each YES price at the quote with its live price, normalizes the move against recent noise, and updates the verdict for 60 seconds. The ring keeps the action in the moment: hold and release for a paper position, or double-tap to log. Telegram is the paired companion for call cards, receipts, source upgrades, sharing from the glasses, follow-ups, and the wearer's history. DEMO runs the same workflow against official transcripts and recorded market tapes.

## Where the information comes from

Market numbers are read from the venues: [Polymarket CLOB history](https://clob.polymarket.com/prices-history) and its [market WebSocket](https://docs.polymarket.com/developers/CLOB/websocket/market-channel), [Hyperliquid info](https://api.hyperliquid.xyz/info), and [Binance klines](https://api.binance.com/api/v3/klines) for replay history.

Each card carries two independent answers: what the market did (venue prices only) and how well the claim itself is sourced. On the lens the source reads as words, because the G2 font has no check-mark glyphs:

**OFFICIAL** means the claim's own wording appears in a fetched official document (for example the federalreserve.gov statement or press-conference transcript).

**via …** means an official calendar shows the event happening now (FOMC, BLS), a Fed statement shares the claim's policy terms without matching its wording, or the named company filed with the SEC around that time.

**unconfirmed** means neither has been met. Text inside the claim never raises its tier, and tiers only go up: a live FOMC quote starts as "via FOMC meeting" and upgrades to OFFICIAL when the published statement matches.

**Impact scores** (-1 to +1) are the AI's estimate of how strongly the claim bears on each market: ±1 means the claim decides it; smaller numbers are knock-on effects (next meeting, yields, the dollar, BTC). They are estimates, not measured correlations; the +60 s / +5 m / +1 h follow-ups record whether each line actually moved.

`decided by` names the source in the market's own resolution rule. `⚠ disputed` means Gamma reports that the proposed resolution is disputed.

`GET /calls/:id/evidence` returns the stored inputs. `npm run verify-call -- <id> --refetch` recomputes the verdict and, when possible, compares the stored points with the venue.

`FOMC_CONFIRM_ENABLED`, `FED_FEED_CONFIRM_ENABLED`, `SEC_CONFIRM_ENABLED`, and `BLS_CONFIRM_ENABLED` control the confirmers. SEC checks also require a descriptive `SEC_USER_AGENT` with contact information.

## On the lens

The native 576x288 card shows the verbatim quote, matched market, YES probability, move since the quote, noise, z-score, verdict, and the remaining live window. The countdown follows server update ticks, including accelerated replay, and changes to `FINAL` when the verdict freezes.

## Read and write

- Read: calls arrive automatically and update from `UNPRICED` through the final 60-second verdict.
- Hold for at least 800 ms, then release: record a fixed $20 paper position. No order is sent anywhere.
- Double tap: log the call without opening a paper position.
- Telegram companion: each call is posted to the paired chat, paper actions are reflected in the card, and results are edited after +5 minutes, +60 minutes, or resolution. `/calls` and `/board` show that paired chat's own history.

## Zero-key demo

Requires Node 22 or newer.

```sh
npm install
npm test
npm run demo -w server
```

In separate terminals, run `npm run dev:app` and `npm run sim -w app`. Select the Fed replay to use the bundled transcript and market history offline.

## Live setup

Create `server/.env` from `server/.env.example`, set `DEMO=0`, and provide:

- `DEEPGRAM_API_KEY` for streaming transcription.
- An AI provider for extraction and open matching, as described below. Without one, grounded rules and keyword matching are used.
- `TELEGRAM_BOT_TOKEN` from BotFather for pairing and call-log delivery.
- `PUBLIC_ORIGIN` for the app origin and, if needed, `BROADCAST_DELAY_MS`.

The server reads process environment variables, so load the file before starting it:

```sh
set -a
source server/.env
set +a
npm run dev:server
```

## AI layer

For an OpenAI-compatible gateway, set `AI_BASE_URL`, `AI_API_KEY`, and `AI_MODEL`; the base URL is used exactly as supplied, so include `/v1` when your provider requires it. `AI_TIMEOUT_MS` defaults to 2500. Provider selection is gateway first, then `ANTHROPIC_API_KEY`, then deterministic rules. `DEMO=1` always disables AI.

The AI may identify claim-oriented Polymarket search queries, suggest Hyperliquid symbols and directions, and propose an extraction. It cannot invent the final market match: every market id must be in the searched session candidate set, every quote must be grounded in the transcript, materiality must be at least 0.6, and every perp symbol must exist in Hyperliquid's live universe. Prices and verdicts are computed from venue data, never by the model.

## Cross-venue check and backtest

- **Cross-venue.** One claim usually has several prices that should react. For crypto and macro calls, the server also tracks a related instrument and labels the pair CONFIRMS, LAGS, LEADS, DIVERGES or QUIET:
  - live, a Hyperliquid perp (public API, no key);
  - in replays, real Binance 1-minute history.

  The lens shows it as one line (`BTC spot 65,354 -0.02% z 0.3 ▶ LAGS`: the odds moved and BTC hasn't).
- **Backtest.** Across 86 calls from eight Fed press conferences, 1.2% were priced in within 60 seconds and 75.6% were unpriced. At +15 minutes, 32.3% of unpriced calls moved at least one noise unit in the implied direction versus 33.3% at seeded random moments. The bootstrap intervals overlapped.

In another terminal:

```sh
VITE_SERVER_URL=http://localhost:8787 npm run dev:app
```

The hosted server runs at `https://pricedin.204-48-27-245.sslip.io`, and `app/app.json` allows that origin. To package against your own server, put its HTTPS origin in the `network` whitelist in `app/app.json`, set `CORS_ORIGINS=*` on the server (the packaged app has no fixed origin), and build:

```sh
VITE_SERVER_URL=https://pricedin.204-48-27-245.sslip.io npm run pack -w app
```

The output is `app/priced-in.ehpk`. The glasses app talks only to the whitelisted Priced In server; it never calls Deepgram, Anthropic, Polymarket, or Telegram directly.

## Hackathon tracks

- **Main: Crypto & DeFi.** Polymarket is the live probability and historical-tape layer; the same workflow applies to crypto policy and market events.
- **Secondary: Messaging & News.** The product turns live news into grounded, glanceable calls and a persistent message log.
- **Best Telegram.** Telegram is the glasses companion for pairing, call cards, paper stance, later edits, sharing, `/calls`, and the leaderboard.

## Safety and privacy

Priced In? is paper only by default. `TRADING_MODE=paper` records positions at the current midpoint. `TRADING_MODE=live` selects an execution stub that rejects every order with `live trading not enabled in this build`; there is no wallet, custody, private key, transaction signing, or real order path in this build. It is information, not advice.

A future real executor must be non-custodial: the user's wallet signs, and the server never holds keys or funds. It must choose the permitted venue for the user's jurisdiction (Polymarket international or Polymarket US), and offer perpetuals only where they are legal. Server-owned limits remain authoritative and cannot be changed from the glasses.

Raw audio is never stored by Priced In. In live mode PCM is forwarded to Deepgram over its streaming connection; the short “speak a topic” capture exists only in memory, is sent once, and is cleared. The SQLite database stores calls, actions, paper positions, pairing data, and scores, not audio. Deepgram remains a third-party processor in live mode; DEMO sends no microphone audio externally.

## What existed before November 23

Before November 23, the project consisted only of the Even Realities minimal template and publicly available libraries. The server, protocol integration, market data, speech and extraction pipeline, replay system, glasses UI, paper ledger, Telegram bot, rescoring, tests, fixtures, and documentation were built during the hackathon, with AI assistance.

## Tech stack

TypeScript (strict ESM), Node.js 22, npm workspaces, Hono, `ws`, Zod, Vitest, SQLite, Vite, Even Hub SDK/CLI/simulator, Polymarket Gamma and CLOB APIs, Deepgram Nova-3, an OpenAI-compatible AI gateway (or Anthropic), Hyperliquid info API, and grammY/Telegram.

## Five API requests

1. **Even Hub simulator: microphone replay files.** Feed timestamped PCM/WAV into microphone events so speech workflows can be reproduced in CI.
2. **Even Hub simulator: camera and location fixtures.** Deterministic camera frames and location routes would make multimodal plugins testable without hardware.
3. **Even Hub: a background push slot.** Permit one bounded, user-approved native notification/card update while a plugin page is not foregrounded.
4. **Polymarket: historical book snapshots.** Add bid, ask, and spread to `prices-history` (or expose a historical-book endpoint) so old verdicts need not assume a spread.
5. **Telegram: test-chat sandbox.** A local or hosted Bot API sandbox with deterministic callbacks and edit behavior would make bot acceptance tests independent of a real token/chat.

## Limitations

- Replay transcript timings are estimates at about 150 words per minute from the official 2:30 p.m. ET start, not audio-aligned timestamps.
- CLOB history is approximately one-minute resolution and contains no spread; replay uses the required 1.0-point spread fallback. Short 60-second windows can therefore look stepwise.
- Replay direction hints are curated and auditable in `meta.json`; live extraction quality depends on the rules or configured Claude model.
- Live Deepgram, the AI gateway (OpenAI-compatible, gpt-6-luna) and Telegram were exercised with real credentials end to end (speech -> card -> paper trade confirm -> share). Speech-to-card latency on that gateway is about 7-15 s, dominated by the two AI steps; the 60 s verdict window is timed from the spoken words, so the verdict is unaffected. The Anthropic path is tested behind fakes only.
- Calls fan out to all chats paired to one server because the shared call contract has no device owner field; the hackathon deployment assumes one user.
- The Even Hub simulator requires a GUI-capable macOS launch and cannot always start inside a restricted shell.

## Roadmap

Group fact-checking bot.
