# Krikbuzz Live

A real-time, mobile-first cricket match centre featuring a looping ball simulator, sub-second WebSocket fan-out with reconnect replay, over-bucket predictions, moderated fan chat, and grounded AI commentary and Q&A — built and hosted on **₹0 free tiers**.

- **Live Link:** https://krikbuzz-live-mw32.onrender.com
- **Health Check:** https://krikbuzz-live-mw32.onrender.com/api/health
- **Repository:** https://github.com/2420030785-vasavi/Krikbuzz

---

## Key Features

- **Live Match Feed & Scorecard:** Looping T20 `demo` match (`Deccan Dynamos vs Coastal Comets`) with sequenced deliveries, runs, wickets, legal-ball overs, run rate (CRR), extras, fall of wickets, and expandable batting/bowling tables.
- **Sub-Second Realtime & Reconnect Replay:** WebSocket hub at `/ws?matchId=demo&since=<seq>` replays missed deliveries in strict ascending order *before* flushing live balls (zero gaps, zero duplicates).
- **Over-Bucket Predictions & Leaderboard:** Fans predict the runs bucket (`0-5`, `6-10`, `11+`) before each over starts. Server locks predictions once the over begins, enforces one pick per fan per over via a database `UNIQUE` constraint, scores `10` (exact) / `3` (adjacent) / `0` (miss), and broadcasts leaderboard updates.
- **Moderated Fan Chat:** Realtime match chat with a `5 messages / 10 seconds` rate limit (`429`), deterministic abuse/spam rules (`422`), and optional AI moderation (`422`).
- **Grounded AI Commentary & "Ask the Match":** Every ball broadcasts immediately with a template line. When at least one WebSocket viewer is connected, up to 6 balls are batched into one Groq request with per-ball numeric validation. "Ask the match" answers stat questions deterministically from stored balls and refuses out-of-scope questions (`weather`, `umpire`, `toss`, etc.).
- **Auth & Role Enforcement:** `scrypt` password hashing with per-user salts, `timingSafeEqual` verification, SHA-256 hashed sessions in the DB, and server-side `fan` / `admin` roles.
- **Mobile-First Dark UI:** Original plum, coral, and gold theme with a pulsing `LIVE` badge, bottom tab navigation (`Live`, `Predict`, `Chat`, `Ask`, `Account`), ARIA roles, focus outlines, and loading/empty/error states.

## Tech Stack

- **Runtime & Server:** Node.js `22.13+`, Express `4`, `ws` `8`
- **Database:** PostgreSQL (**Supabase**, Session pooler) in production; local SQLite (`node:sqlite`, `data.db`) fallback for offline development and `:memory:` testing
- **AI (Optional, Non-Blocking):** Groq (`openai/gpt-oss-20b`, `reasoning_effort: "low"`), with deterministic template, rule-moderation, and facts-engine fallbacks
- **Frontend:** Vanilla HTML, CSS, and JavaScript (no build step)
- **Testing:** Node built-in test runner (`node --test`), contract tests, and a 50-client WebSocket load/replay script
- **Hosting (₹0):** Render Free Web Service + Supabase Free Postgres + Groq Free Tier + UptimeRobot Free (5-min health ping)

## Fan Test Login (Public Demo Account)

Use this **fan-only** account on the **Account** tab (or via `POST /api/auth/login`) to test predictions, leaderboard, chat, and "Ask the match":

- **Email:** `demo.fan@krikbuzz.live`
- **Password:** `CricketFan2026!`
- **Role:** `fan` (admin-only `POST /api/matches/:id/simulate` returns `403`; admin credentials are never committed or shared)

You can also register a new fan account on the **Account** tab.

## Honest Feature Status

| Area | Status | Evidence & Notes |
|---|---|---|
| **M1 Auth & Roles** (`signup`, `login`, `logout`, `me`, `fan` / `admin`) | **PASS (live)** | Role escalation blocked (`role: "admin"` on signup returns `"fan"`). Duplicate email → `409`, logout revokes token (`401`), `simulate` → `401` (no auth) / `403` (fan). |
| **M2 Live Feed & Scorecard** | **PASS (live)** | Persisted on Supabase Postgres (`db: "postgres"`), strictly ascending `seq`, legal-ball overs, CRR, batters/bowlers tables, looping `demo` match. |
| **M3 Realtime WebSocket & Replay** | **PASS (live)** | 50 concurrent live WS clients on Render received live balls with **6 ms max fan-out spread** (`< 1000 ms` limit). Reconnect replay (`since=1307`) delivered exact missed seqs in strict order with zero gaps/duplicates. |
| **M4 Predictions & Leaderboard** | **PASS (live)** | Locked over → `409`, invalid bucket → `400`, valid pick → `201`, duplicate pick → `409`. Scored `10 / 3 / 0` with live leaderboard updates. |
| **M5 Fan Chat & Moderation** | **PASS (live, AI quota caveat)** | Normal cheer → `201`, rule-blocked abuse → `422` (`source: "rules"`), subtle abuse caught by real Groq → `422` (`source: "ai"` when quota was available), rate limit burst → `201,201,429,429,429,429` (`5 / 10s`). During Groq `429` cooldown, only deterministic rules run, so novel insults outside the rule list can pass. |
| **M6 AI Commentary & "Ask the Match"** | **PARTIAL (free-tier limit)** | Grounded template commentary, computed `Ask` facts (`top scorer`, `source: "facts"`), and out-of-scope refusals (`weather`, `source: "refusal"`) **passed live**. Earlier unbatched live run generated **77** real Groq `openai/gpt-oss-20b` commentary lines before exhausting Groq's rolling 24h free-tier quota (`HTTP 429`, `remReq: "0"`, `resetReq: "24h0m0s"`, `retryAfter: "864"`). After deploying viewer-gated batching (`62ce5d1`), idle `0`-viewer usage stayed at `dayUsed: 0`, **but batched AI commentary is not verified live** (0/8 balls upgraded during the `429` window; all 8 fell back to templates) and **open-ended Ask has not passed live** (returned `refusal` during the `429` window). Batching & per-ball hallucination filtering are unit tested locally. |
| **M7 Mobile-First Dark UI (360px)** | **PASS locally; live browser check pending** | Local `360 × 740` browser QA passed on all 5 tabs with zero horizontal scrolling. Live assets (`/`, `/styles.css`, `/app.js`) returned `200`, though a second automated live-browser pass could not run due to browser-tool quota exhaustion. |
| **Storage Retention (₹0 free tier)** | **PASS (unit tested & active)** | `pruneOldBalls()` runs on startup and every `50` balls, keeping the latest `2000` balls and `500` chat messages while protecting current-innings balls and overs with pending predictions. |
| **G1 Redis pub/sub multi-instance** | Skipped | Out of scope until M1–M7 are complete; scaling design documented in [ARCHITECTURE.md](ARCHITECTURE.md). |
| **G2 AI innings summary** | Skipped | Out of scope. |
| **Bonus (Push / PWA / Voice)** | Skipped | Out of scope. |

## API & WebSocket Contract

| Method / Endpoint | Auth | Response / Behavior |
|---|---|---|
| `GET /api/health` | Public | `200 { status, db, ai, viewers, aiQuota, uptime }` |
| `POST /api/auth/signup` | Public | `{ email, password, name }` → `201 { token, user }` (always `role: "fan"`) |
| `POST /api/auth/login` | Public | `{ email, password }` → `200 { token, user }` |
| `GET /api/auth/me` | Bearer | User profile + prediction stats (`401` if invalid/logged out) |
| `POST /api/auth/logout` | Bearer | Revokes current session token |
| `GET /api/matches` | Public | `{ matches: [...] }` (includes `demo`) |
| `GET /api/matches/:id` | Public | Snapshot: `match`, `scorecard`, `recentBalls`, `leaderboard`, `chat` |
| `GET /api/matches/:id/balls?since=<seq>` | Public | `{ balls: [...] }` (strictly ascending `seq`) |
| `WS /ws?matchId=<id>&since=<seq>` | Public | Top-level `{ "type": "ball", "seq": <int>, ... }` replayed in order before live balls |
| `POST /api/matches/:id/predictions` | Bearer | `{ innings, over, bucket }` (`0-5` \| `6-10` \| `11+`) → `201` (`409` locked/duplicate) |
| `GET /api/matches/:id/leaderboard` | Public | `{ matchId, leaderboard }` |
| `GET /api/matches/:id/chat` | Public | Recent 50 chat messages |
| `POST /api/matches/:id/chat` | Bearer | `{ text }` → `201` (`422` abusive, `429` >5 msgs / 10s) |
| `POST /api/matches/:id/ask` | Bearer | `{ question }` → `200 { answer, source, refused }` |
| `POST /api/matches/:id/simulate` | Admin | Optional `{ count, outcome }` → `200 { balls, match }` (`403` for fans) |

## Local Setup

Requires **Node.js 22.13+**.

```bash
npm install
cp .env.example .env
# Edit .env if desired (all fields are optional locally)
npm start
```

Open http://localhost:3000.

> **Database selection:** If `DATABASE_URL` is set, the server connects to **Supabase PostgreSQL**. When empty, it uses local **SQLite** (`data.db`) with `kb_*` tables so older tables remain untouched.

### Environment Variables (`.env.example`)

Copy `.env.example` to `.env` locally (never commit `.env`):

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `3000` | HTTP/WebSocket listen port |
| `NODE_ENV` | `development` | Set to `production` on Render |
| `BALL_INTERVAL_MS` | `2500` | Simulator delivery interval (ms) |
| `DATABASE_URL` | *(empty)* | Supabase **Session pooler** URI (`port 5432`); empty uses SQLite |
| `DB_FILE` | `data.db` | SQLite fallback path |
| `BALL_RETENTION_COUNT` | `2000` | Retained historical balls (current innings & pending overs protected) |
| `CHAT_RETENTION_COUNT` | `500` | Retained chat messages |
| `PRUNE_EVERY_BALLS` | `50` | Retention sweep interval |
| `ADMIN_EMAIL` | `admin@krikbuzz.live` | Admin account email seeded on startup |
| `ADMIN_PASSWORD` | *(empty)* | Admin password (set only in `.env` or host env vars) |
| `GROQ_API_KEY` | *(empty)* | Optional Groq free-tier API key |
| `GROQ_MODEL` | `openai/gpt-oss-20b` | Default Groq reasoning model (`reasoning_effort: "low"`) |
| `AI_COMMENTARY_MIN_INTERVAL_MS` | `15000` | Minimum gap between batched commentary calls |
| `AI_COMMENTARY_BATCH_SIZE` | `6` | Max balls batched into one commentary request |
| `AI_COMMENTARY_BATCH_INTERVAL_MS` | `15000` | Flush interval for queued viewer-gated commentary |
| `AI_MAX_RPM` | `20` | Soft per-minute AI request cap |
| `AI_MAX_RPD` | `900` | Soft per-day AI request cap (commentary capped at 65%) |
| `CORS_ORIGIN` | `*` | Allowed CORS origin |
| `SESSION_TTL_HOURS` | `168` | Bearer session lifetime (7 days) |

## Run Tests

```bash
npm test                                                    # 16 unit, contract, batching & retention tests (:memory: DB)
npm run test:load                                           # 50 local WS clients + 10-client reconnect replay
node tests/ws-load.js https://krikbuzz-live-mw32.onrender.com   # live 50-client WS fan-out check
```

## Free-Plan Limits (₹0/month Setup)

No credit card or paid plan is used anywhere in this deployment:

1. **Render Free Web Service (\$0/month):**
   - **750 free instance-hours/month**, shared `0.1 CPU / 512 MB RAM`, ephemeral disk (durable state stays in Supabase).
   - Spins down after **15 minutes** without inbound HTTP traffic (30–50s cold start; simulator pauses while asleep).
   - **UptimeRobot (Free)** pings `/api/health` every **5 minutes** to keep the service awake.
2. **Supabase Postgres Free (\$0/month):**
   - **500 MB** storage; connects via the **Session pooler** (`port 5432`, IPv4-compatible with Render).
   - Retention pruning keeps `kb_balls` (`2000`) and `kb_chat_messages` (`500`) well within the free limit through 31 Jan.
   - Free projects pause after 7 days of zero DB activity; the live simulator and health pings keep it active.
3. **Groq Free Tier (\$0/month):**
   - Model: `openai/gpt-oss-20b` (`reasoning_effort: "low"`, `max_completion_tokens`: `256` moderation / `320–1200` batched commentary / `512` Q&A).
   - Observed live limit: `x-ratelimit-remaining-requests: 0`, `x-ratelimit-reset-requests: 24h0m0s`, `retry-after: 864` (~14m24s per refilled request once the 24h rolling window is exhausted).
   - Viewer-gated 6-ball batching (`AI_COMMENTARY_MIN_INTERVAL_MS=15000`, `AI_COMMENTARY_BATCH_SIZE=6`, `AI_COMMENTARY_BATCH_INTERVAL_MS=15000`) uses `0` calls when no viewers are connected and cuts active commentary calls by 6×, with a separate cooldown so commentary `429`s never block moderation or Q&A.
   - During cooldown, commentary uses grounded templates, `Ask` serves exact facts or honest refusals, and moderation uses deterministic rules only.

## AI Usage Log

- Starter files (`server.js`, `llm.js`, `public/index.html`, initial docs) were originally generated with Claude.
- Full `BRIEF.md` implementation (`src/*`, dark mobile-first UI, Postgres/SQLite layer, unit/contract/load tests, retention pruning, viewer-gated batched Groq commentary, `render.yaml`, and docs) was built and live-tested with Antigravity (AI coding assistant).
- Live secrets (`DATABASE_URL`, `GROQ_API_KEY`, `ADMIN_PASSWORD`) are stored exclusively in Render environment variables and never committed to git.
