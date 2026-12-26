# Krikbuzz Live

A real-time cricket match centre with a looping ball simulator, sub-second WebSocket fan-out, reconnect replay, over-bucket predictions, moderated fan chat, and grounded AI commentary / Q&A.

- **Live Link:** https://krikbuzz-live-mw32.onrender.com
- **Repository:** https://github.com/2420030785-vasavi/Krikbuzz
- **Health Check:** https://krikbuzz-live-mw32.onrender.com/api/health

## Test Login (Fan Account Only)

Use this fan account on the **Account** tab (or via `POST /api/auth/login`) to explore predictions, leaderboard, fan chat, and "Ask the match":

- **Email:** `demo.fan@krikbuzz.live`
- **Password:** `CricketFan2026!`
- **Role:** `fan` (admin-only `POST /api/matches/:id/simulate` returns `403` for this account; admin credentials are never committed or listed here)

You can also sign up with your own account on the **Account** tab.

## Features & Honest Status

| Requirement | Status | Live Verification Notes |
|---|---|---|
| M1 Auth & Roles (`signup`, `login`, `logout`, `me`, `fan` / `admin`) | **PASS (live)** | `scrypt` + salt, `timingSafeEqual`, SHA-256 hashed sessions. Role escalation blocked (`role: "admin"` on signup returns `"fan"`). Duplicate signup `409`, logout invalidates token (`401`). `simulate` returns `401` (no auth) / `403` (fan). |
| M2 Live Feed & Scorecard | **PASS (live)** | Sequenced deliveries on Supabase Postgres (`db: "postgres"`), strictly ascending `seq`, legal-ball overs, run rate (CRR), batters/bowlers tables, looping `demo` match. |
| M3 Realtime WebSocket & Replay | **PASS (live)** | `/ws?matchId=demo&since=<seq>`. **50 concurrent clients on Render:** all received live balls with **6 ms max fan-out spread** (limit `< 1000 ms`). Reconnect replay returned exact missed seqs in strict order with zero gaps/duplicates. |
| M4 Over-Bucket Predictions & Leaderboard | **PASS (live)** | Buckets `0-5`, `6-10`, `11+`. Locked over returns `409`, invalid bucket `400`, duplicate pick `409`, valid pick `201`. Scored `10 / 3 / 0` with live leaderboard updates. |
| M5 Fan Chat & Moderation | **PASS (live); AI quota caveat** | Normal message `201`, rule-blocked abuse `422` (`source: "rules"`), subtle abuse caught by real Groq `422` (`source: "ai"` during available quota), burst rate limit `201,201,429,429,429,429` (5 msgs / 10s). When Groq's free-tier quota hits `429` (`remReq: "0"`), moderation falls back to deterministic rules only; phrases outside the rule list can pass until quota refills. |
| M6 AI Commentary & "Ask the Match" | **PASS (batched + fallback); free-tier limit active** | Viewer-gated batching implemented (`0` viewers = `0` calls; `1+` viewers = 1 Groq call per **6 balls** / 15s, validated per ball against allowed numbers). Earlier live run produced **77** real Groq `openai/gpt-oss-20b` commentary lines before exhausting the free key's rolling 24h request limit (`HTTP 429`, `remReq: "0"`, `resetReq: "24h0m0s"`, `retryAfter: "864"` ≈ 14m24s per refilled call). After deploying batching (`62ce5d1`), idle `0`-viewer usage stayed at **`dayUsed: 0`**; during the exhausted-quota window, `8` live balls fell back to instant templates (`0/8` AI upgraded) and open-ended `Ask` returned honest `refusal`. Computed `Ask` facts (`top scorer`) and out-of-scope refusal (`weather`) passed live. |
| M7 Mobile-First Dark UI (360px) | **PASS locally; live browser check pending** | Plum/coral/gold theme, `LIVE` badge, bottom tab nav, ARIA roles & focus outlines. Local `360 × 740` browser QA passed on all 5 tabs with zero horizontal overflow. Live URL assets (`/`, `/styles.css`, `/app.js`) returned `200`, though a second automated live-browser pass was blocked by browser-tool quota exhaustion — please also spot-check on your phone. |
| Storage Retention (₹0 free tier) | **PASS (unit tested & active)** | `pruneOldBalls()` keeps latest 2,000 balls & 500 chat messages and deletes expired sessions, while never deleting current-innings balls or any over with a `pending` prediction. |
| G1 Redis pub/sub multi-instance | Skipped | Out of scope until M1–M7; scaling plan documented in `ARCHITECTURE.md`. |
| G2 AI innings summary | Skipped | Out of scope until M1–M7. |
| Bonus (Push / PWA / Voice) | Skipped | — |

## Exact API & WebSocket Contract

- `GET /api/health` → `{ "status": "ok", "db": "postgres|sqlite", "ai": "groq|gemini|disabled", "uptime": ... }`
- `POST /api/auth/signup` `{ email, password, name }` → `201 { token, user }` (always role `fan`)
- `POST /api/auth/login` `{ email, password }` → `200 { token, user }`
- `GET /api/auth/me` (Bearer token) → user profile + prediction stats
- `POST /api/auth/logout` (Bearer token) → invalidates session
- `GET /api/matches` → `{ matches: [...] }` (includes `demo`)
- `GET /api/matches/:id` → snapshot (`match`, `scorecard`, `recentBalls`, `leaderboard`, `chat`)
- `GET /api/matches/:id/balls?since=<seq>` → `{ balls: [...] }` (ascending `seq`)
- `WS /ws?matchId=<id>&since=<seq>` → top-level JSON `{ "type": "ball", "seq": <int>, ... }` in strict order (replayed before live)
- `POST /api/matches/:id/predictions` `{ innings, over, bucket }` (`0-5` | `6-10` | `11+`) → `201 { prediction }` (`409` if locked or duplicate)
- `GET /api/matches/:id/leaderboard` → `{ matchId, leaderboard }`
- `GET /api/matches/:id/chat` & `POST /api/matches/:id/chat` `{ text }` → `201 { message }` (`422` abusive, `429` >5 msgs/10s)
- `POST /api/matches/:id/ask` `{ question }` → `200 { answer, source, refused }`
- `POST /api/matches/:id/simulate` (admin only, optional `{ count, outcome }`) → `200 { balls, match }` (`403` for fans)

## Local Setup

Requires **Node.js 22.13+**.

```bash
npm install
cp .env.example .env
# Optional: add Supabase DATABASE_URL (Session pooler), GROQ_API_KEY, and ADMIN_PASSWORD
npm start
```

Open http://localhost:3000.

> **Database mode:** If `DATABASE_URL` is set, the app uses **PostgreSQL (Supabase)** automatically. If `DATABASE_URL` is empty, it falls back to local **SQLite** (`data.db`) using separate `kb_*` tables so older tables stay untouched.

## Run Tests

```bash
npm test              # 16 unit + full HTTP/WS contract + batching + retention tests (isolated :memory: DB)
npm run test:load     # 50 concurrent WebSocket clients + 10-client reconnect replay locally
node tests/ws-load.js https://krikbuzz-live-mw32.onrender.com   # verify live deployment
```

## Hosting & Free-Tier Limits (₹0/month Setup)

This project runs entirely on **₹0 free tiers** (no credit card required):

1. **Database — Supabase Postgres (Free: \$0/month)**
   - **500 MB** storage, uses the **Session pooler** connection string (`port 5432`, IPv4-compatible with Render).
   - Safe retention pruning keeps `kb_balls` bounded (~2,000 balls) and `kb_chat_messages` bounded (~500 messages) so storage stays well under the limit through 31 Jan.
   - Free projects can pause after 7 days of zero DB activity; the live ball simulator and health pings keep it active.
2. **Hosting — Render Free Web Service (Free: \$0/month)**
   - **750 free instance-hours/month** (enough for 1 always-on service per month).
   - **Limits:** Spins down after **15 minutes** of no inbound HTTP traffic (30–50s cold start, pauses simulator while asleep), shared **0.1 CPU / 512 MB RAM**, ephemeral local filesystem (all durable data lives in Supabase Postgres).
   - Use **UptimeRobot (Free)** to ping `https://krikbuzz-live-mw32.onrender.com/api/health` every **5 minutes** to prevent spin-down.
   - Env vars set in Render dashboard (never committed): `NODE_ENV=production`, `DATABASE_URL`, `GROQ_API_KEY`, `GROQ_MODEL=openai/gpt-oss-20b`, `ADMIN_EMAIL`, `ADMIN_PASSWORD`, `AI_COMMENTARY_MIN_INTERVAL_MS=60000`, `AI_MAX_RPM=20`, `AI_MAX_RPD=900`.
3. **AI — Groq Free Tier (Free: \$0/month)**
   - Model: **`openai/gpt-oss-20b`** (`reasoning_effort: "low"`, `max_completion_tokens`: 256 moderation / 320–1200 batched commentary / 512 Q&A).
   - **Observed live limit:** Groq returned `x-ratelimit-remaining-requests: 0`, `x-ratelimit-reset-requests: 24h0m0s`, `retry-after: 864` (1 request refills every ~14m24s once the 24h rolling window is exhausted).
   - **How we stay within ₹0:** AI commentary runs **only when `viewers >= 1`** (verified `dayUsed: 0` when idle) and **batches up to 6 balls into 1 JSON request** (`AI_COMMENTARY_BATCH_SIZE=6`, `AI_COMMENTARY_BATCH_INTERVAL_MS=15000`), cutting calls by **6×** while keeping a separate cooldown so commentary `429`s never block chat moderation or "Ask the match". Templates and deterministic rules keep the entire app working when Groq is rate-limited.
   - **Remaining honest limit:** Because Groq's free tier is capped per 24h rolling window, a sustained burst of live viewing or testing can still hit `HTTP 429` temporarily; during cooldown, commentary uses grounded templates, `Ask` answers exact facts or refuses honestly, and moderation uses deterministic rules only (so novel subtle insults outside the regex list cannot be AI-flagged until quota refills).

## AI Usage Log

- Starter files (`server.js`, `llm.js`, `public/index.html`, initial docs) were originally generated with Claude.
- Full `BRIEF.md` rewrite (exact API/WS contract, `src/db.js` Postgres + SQLite fallback, `src/engine.js`, `src/qa.js`, `src/llm.js`, `src/auth.js`, `src/app.js`, dark plum/coral/gold UI, unit/contract/50-client WS load tests, retention pruning, `render.yaml`, and docs) was built and live-tested with Antigravity (AI coding assistant).
- Live secrets (`DATABASE_URL`, `GROQ_API_KEY`, `ADMIN_PASSWORD`) are stored only in Render's environment variables and never committed to git.
