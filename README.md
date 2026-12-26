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
| M5 Fan Chat & Moderation | **PASS (live)** | Normal message `201`, rule-blocked abuse `422` (`source: "rules"`), subtle abuse caught by Groq `422` (`source: "ai"`), burst rate limit `201,201,429,429,429,429` (5 msgs / 10s). **Note:** when Groq hits its free-tier `429` quota, moderation falls back to deterministic rules only; this commit separates commentary cooldowns from moderation/QA cooldowns and lowers background commentary frequency to preserve free-tier quota. |
| M6 AI Commentary & "Ask the Match" | **PASS (commentary live; facts/refusal live; open-ended LLM Ask rate-limited during live check)** | Groq `openai/gpt-oss-20b` (`reasoning_effort: "low"`) generated real live commentary on `77` balls before hitting Groq's free-tier rolling limit (auto-fallback to template kept the feed unblocked). `Ask` computed exact facts (`top scorer`, `source: "facts"`) and refused `weather` (`source: "refusal"`). Fixed a regex bug where `"based on strike rate"` matched `"on strike"`. |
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
npm test              # 15 unit + full HTTP/WS contract + retention tests (isolated :memory: DB)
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
   - Model: **`openai/gpt-oss-20b`** (`reasoning_effort: "low"`, `max_completion_tokens`: 256 moderation / 320 commentary / 512 Q&A).
   - Free-tier rate limits apply; background commentary is throttled to **1 call per 60s** (`AI_COMMENTARY_MIN_INTERVAL_MS`) with a **separate cooldown** so commentary `429`s never starve chat moderation or "Ask the match". Templates and deterministic rules keep everything working if Groq hits its limit.

## AI Usage Log

- Starter files (`server.js`, `llm.js`, `public/index.html`, initial docs) were originally generated with Claude.
- Full `BRIEF.md` rewrite (exact API/WS contract, `src/db.js` Postgres + SQLite fallback, `src/engine.js`, `src/qa.js`, `src/llm.js`, `src/auth.js`, `src/app.js`, dark plum/coral/gold UI, unit/contract/50-client WS load tests, retention pruning, `render.yaml`, and docs) was built and live-tested with Antigravity (AI coding assistant).
- Live secrets (`DATABASE_URL`, `GROQ_API_KEY`, `ADMIN_PASSWORD`) are stored only in Render's environment variables and never committed to git.
