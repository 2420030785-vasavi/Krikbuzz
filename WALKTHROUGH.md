# Walkthrough — Understanding Krikbuzz Live Simply

This guide explains how the whole project works in plain English, plus likely interview questions and strong answers.

## File Map (Where Everything Lives)

| File | What it does |
|---|---|
| `server.js` | Starts the app, logs which database & AI mode are active, and shuts down cleanly on Ctrl+C. |
| `src/config.js` | Holds settings (port, ball interval, team rosters, rate limits, env vars). |
| `src/auth.js` | Securely hashes passwords (`scrypt` + salt), verifies them safely (`timingSafeEqual`), and hashes session tokens with SHA-256. |
| `src/db.js` | Saves/reads users, sessions, matches, balls, predictions, and chat. Uses **PostgreSQL (Neon)** when `DATABASE_URL` is set, or local **SQLite** otherwise. |
| `src/engine.js` | Pure cricket brain (no DB or network). Simulates deliveries, updates score/overs/run rate, swaps strike, rotates bowlers, calculates scorecards, maps over buckets (`0-5`, `6-10`, `11+`), and scores predictions (`10 / 3 / 0`). |
| `src/llm.js` | Optional AI layer (Groq or Gemini). Has deterministic abuse filters, timeouts, a rate-limit cooldown, max-2 concurrent commentary calls, and a numeric hallucination checker. |
| `src/qa.js` | "Ask the match" engine. Computes exact stats from stored balls, refuses unrecorded questions (`weather`, `umpire`, etc.), and guards any optional AI fallback. |
| `src/app.js` | Express REST routes + WebSocket hub (`/ws?matchId=demo&since=<seq>`) + ball simulator timer + mutex lock to prevent duplicate sequence numbers. |
| `public/index.html` | Page layout: sticky scoreboard, 5 bottom tabs (`Live`, `Predict`, `Chat`, `Ask`, `Account`). |
| `public/styles.css` | Original dark plum, coral, and gold mobile-first design (no horizontal scroll at 360px). |
| `public/app.js` | Browser logic: hydrates initial snapshot, keeps WebSocket connected with auto-reconnect, handles login/predictions/chat/Q&A/admin controls. |
| `tests/engine.test.js` | Unit tests for cricket math, locking, scoring, innings transitions. |
| `tests/qa.test.js` | Unit tests for grounded Q&A, refusals, moderation, and hallucination checks. |
| `tests/contract.test.js` | End-to-end API & WebSocket contract test using an isolated in-memory database. |
| `tests/ws-load.js` | Connects 50 WebSocket clients, measures latency, drops 10 clients, and proves exact reconnect replay. |

## How One Ball Flows Through the App

1. Every 2.5 seconds (or when an admin calls `POST /api/matches/demo/simulate`), `bowlBall()` runs inside a **per-match lock** so two balls can never get the same `seq`.
2. `stepMatch()` computes the next ball (e.g., `4 runs` by Aarav Kulkarni off Manav Kapoor), updates overs/run rate, and attaches an instant **template commentary** line.
3. `db.recordBall()` saves both the ball and the updated match state in **one transaction**.
4. `broadcastToMatch()` immediately pushes that JSON message (`"type": "ball", "seq": ...`) to every connected WebSocket client.
5. If an over just ended, the server sums all runs in that over, settles pending predictions (`10` exact / `3` adjacent / `0` wrong), and broadcasts `over_complete` with the updated leaderboard.
6. Separately (without making anyone wait!), if an AI key is configured, `llm.generateCommentary()` asks for a punchier 1-line comment from the ball JSON only, checks it doesn't invent numbers, saves it, and broadcasts a `commentary` update.

---

## Likely Interview Questions & Answers

### 1. "How does a reconnecting fan get every missed ball without duplicates or gaps?"
> Each delivery gets a strictly increasing integer `seq` stored in the database. Every client remembers the highest `seq` it received and reconnects to `/ws?matchId=demo&since=<lastSeq>`. On connection, the server sets a `_syncing` flag on that socket and buffers any live balls arriving during the DB query into `_pendingLive`. First it replays every DB row with `seq > since` in ascending order, then it flushes `_pendingLive` while skipping any `seq <= lastSent`, and clears `_syncing`. On the client side, `renderBall()` also ignores any `ball.seq <= lastSeq`, giving both server- and client-side idempotency.

### 2. "How do you stop the AI from inventing stats in 'Ask the match' and commentary?"
> Three layers:
> 1. **Facts engine first:** Common questions (top scorer, best bowler, run rate, wickets, extras, boundaries, specific over) are computed deterministically from stored `kb_balls` rows — the LLM isn't even called.
> 2. **Explicit refusal guardrails:** Questions asking about things we don't store (weather, stadium, umpire, toss, ball speed, real-world players, future winner) return an honest refusal immediately.
> 3. **Numeric verification:** Whenever the LLM runs for commentary or open-ended Q&A, I extract all numbers from its output and verify every single one exists in the facts JSON passed to it. If it invents a number (like "105 metres"), the output is rejected and we fall back to the template or refusal.

### 3. "How did you make sure over predictions can't be cheated or doubled?"
> Predictions are locked on the server as soon as the over starts (`overStarted` is true on the first ball, even if it's a wide or no-ball). A database constraint `UNIQUE (match_id, user_id, innings, over_no)` guarantees a fan can never submit two predictions for the same over even if two requests arrive at the exact same millisecond — the second gets HTTP `409`. And when the `demo` match loops to a new match, `innings` keeps increasing monotonically so old prediction keys never collide with the new match.

### 4. "How do you enforce roles and keep auth secure?"
> Passwords are hashed with `scrypt` and a random 16-byte per-user salt, verified using `crypto.timingSafeEqual` to prevent timing attacks. Signup ignores any `role` field sent by the client — every signup is strictly `'fan'`. Session tokens are stored in `kb_sessions` as SHA-256 hashes (never raw tokens). Protected routes look up the user and role from the DB on every request; `POST /api/matches/:id/simulate` requires `role === 'admin'` and returns `403` for fans.

### 5. "What happens if the AI API fails or hits its rate limit?"
> The app keeps working 100%. Every ball broadcasts immediately with a grounded template commentary line before any AI call starts. The AI wrapper has a 3.5–4s timeout, a max concurrency of 2 commentary calls, and a 30-second cooldown circuit breaker after `429` or `5xx` errors. Chat moderation still blocks abuse deterministically via regex/spam rules even with zero AI, returning HTTP `422`.

### 6. "What breaks first at 100,000 fans?"
> First bottleneck is the **single Node.js WebSocket process** — broadcasting JSON across 100k sockets in one loop blocks the event loop. Next is a **database thundering herd** when tens of thousands of fans reconnect at once and hit Postgres for replay. I would scale by placing multiple stateless WS gateway nodes behind a load balancer, fanning out balls over **Redis Pub/Sub** (serializing each message once), serving reconnect replays from a **Redis/in-memory ring buffer** of the last ~200 balls, and adding **PgBouncer** + read replicas/caching for REST reads.
