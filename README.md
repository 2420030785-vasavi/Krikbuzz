# Krikbuzz Live

A real-time cricket match centre with a looping ball simulator, sub-second WebSocket fan-out, reconnect replay, over-bucket predictions, moderated fan chat, and grounded AI commentary / Q&A.

## Features & Honest Status

| Requirement | Status | Notes |
|---|---|---|
| M1 Auth & Roles (`signup`, `login`, `logout`, `me`, `fan` / `admin`) | Working (tested locally) | `scrypt` + per-user salt, `timingSafeEqual`, SHA-256 hashed sessions, server-side role enforcement. |
| M2 Live Feed & Scorecard | Working (tested locally) | Sequenced deliveries, runs, wickets, legal-ball overs, run rate (CRR), batters/bowlers tables, looping `demo` match. |
| M3 Realtime WebSocket & Replay | Working (tested locally) | `/ws?matchId=demo&since=<seq>`. 50 clients × 5 balls: p50 **7 ms**, p95 **15 ms**, max **17 ms**. Reconnect replay verified with zero duplicates/gaps. |
| M4 Over-Bucket Predictions & Leaderboard | Working (tested locally) | Buckets `0-5`, `6-10`, `11+`, locked when over starts, unique per fan/over, scored `10 / 3 / 0`, live leaderboard. |
| M5 Fan Chat & Moderation | Working (tested locally) | Realtime chat, **5 msgs / 10s** rate limit (`429`), deterministic + optional AI moderation returning **`422`**. |
| M6 AI Commentary & "Ask the Match" | Working (template/facts tested; live LLM key not configured here) | Non-blocking commentary (template fallback if AI fails/limits). Q&A computes exact facts from stored balls and refuses unrecorded questions (`weather`, `umpire`, `toss`, etc.). |
| M7 Mobile-First Dark UI | Built (needs manual browser visual check at 360px) | Plum/coral/gold theme, pulsing `LIVE` badge, bottom tab nav, loading/empty/error states, ARIA roles & focus outlines. |
| Postgres (Neon) Support | Implemented (tested via SQLite fallback locally) | Automatic schema creation when `DATABASE_URL` is set. Needs your live Neon `DATABASE_URL` to verify against Postgres. |
| Deployment | Ready (`render.yaml` included) | Not deployed yet — follow the steps below after pushing to GitHub. |
| G1 Redis pub/sub multi-instance | Skipped (out of scope until M1–M7 live) | Documented in `ARCHITECTURE.md`. |
| G2 AI innings summary | Skipped (out of scope until M1–M7 live) | — |
| Bonus (Push / PWA / Voice) | Skipped | — |

## Exact API & WebSocket Contract

- `GET /api/health` → `{ "status": "ok", "db": "postgres|sqlite", "uptime": ... }`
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
# Edit .env (optional: add DATABASE_URL from Neon, ADMIN_PASSWORD, GROQ_API_KEY or GEMINI_API_KEY)
npm start
```

Open http://localhost:3000.

> **Database mode:** If `DATABASE_URL` is set, the app uses **PostgreSQL (Neon)** automatically. If `DATABASE_URL` is empty, it falls back to local **SQLite** (`data.db`) using separate `kb_*` tables so any older tables stay untouched.

## Test Logins

- **Fan account:** Create one in the **Account** tab (e.g., `fan@example.com` / `password123`).
- **Admin account:** Set `ADMIN_EMAIL` and `ADMIN_PASSWORD` in `.env` (or in your host's environment variables). The server seeds/promotes that admin user automatically on startup. Never commit real passwords to git.

## Run Tests

```bash
npm test              # 13 unit + full HTTP/WS contract tests (isolated :memory: DB)
npm run test:load     # 50 concurrent WebSocket clients + 10-client reconnect replay
node tests/ws-load.js https://your-live-url.onrender.com   # verify live deployment
```

## Deploy to Render + Neon Postgres (Live until Jan 31)

1. **Create Neon Postgres (Free: \$0/month, 0.5 GB, no expiry):**
   - Go to https://neon.tech → Sign in → **Create Project** → copy the `postgresql://...` **Connection String** (with `sslmode=require`).
2. **Push this repo to GitHub (Public).**
3. **Create Render Web Service:**
   - Go to https://render.com → **New +** → **Web Service** → Connect your GitHub repo.
   - Runtime: **Node**, Build Command: `npm install`, Start Command: `npm start`.
   - **Cost warning:**
     - **Free plan (\$0):** Sleeps after 15 min of no traffic (cold start ~30–50s, simulator pauses while asleep). Not ideal if a judge hits the link cold.
     - **Starter plan (\$7/month):** Always-on 24/7 with zero cold starts and steady WebSockets — recommended through **31 Jan** (you can downgrade/delete on 1 Feb).
   - Add **Environment Variables**:
     - `DATABASE_URL` = your Neon connection string
     - `NODE_ENV` = `production`
     - `ADMIN_EMAIL` = `admin@krikbuzz.live`
     - `ADMIN_PASSWORD` = a strong password of your choice
     - `GROQ_API_KEY` = optional free key for live AI commentary/moderation (`GROQ_MODEL=openai/gpt-oss-20b`, configured with `reasoning_effort: "low"` and generous `max_completion_tokens`)
   - Click **Create Web Service**.
4. **Verify live:**
   - Visit `https://your-app.onrender.com/api/health` → `{"status":"ok","db":"postgres"}`.
   - Run `node tests/ws-load.js https://your-app.onrender.com` from your terminal.

## AI Usage Log

- Starter files (`server.js`, `llm.js`, `public/index.html`, initial docs) were originally generated with Claude.
- Full `BRIEF.md` rewrite (exact API/WS contract, `src/db.js` Postgres + SQLite fallback, `src/engine.js`, `src/qa.js`, `src/llm.js`, `src/auth.js`, `src/app.js`, dark plum/coral/gold UI, unit/contract/50-client WS load tests, `render.yaml`, and docs) was built with Antigravity (AI coding assistant).
- Live LLM keys were **not** stored in the repository; all automated tests ran deterministically using the built-in template, rule-moderation, and facts-engine fallbacks.
