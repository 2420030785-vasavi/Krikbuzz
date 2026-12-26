# Architecture — Krikbuzz Live

## System Diagram

```mermaid
flowchart LR
  subgraph Client["Mobile / Web Client"]
    UI["HTML + CSS + JS (360px mobile-first)"]
  end

  subgraph Server["Single Node.js Process (Express + ws)"]
    API["REST API (/api/*)"]
    WS["WebSocket Hub (/ws?matchId&since)"]
    SIM["Ball Simulator (2.5s loop + admin /simulate)"]
    ENG["Pure Match Engine (src/engine.js)"]
    QA["Grounded Q&A Engine (src/qa.js)"]
    AI["Non-Blocking AI Guardrails (src/llm.js)"]
  end

  subgraph Data["Persistent Storage"]
    PG["PostgreSQL (Neon) / SQLite Fallback"]
  end

  subgraph Ext["Optional External LLM"]
    LLM["Groq / Gemini API"]
  end

  UI -->|"REST + Bearer Token"| API
  UI <-->|"WebSocket (replay + live)"| WS
  SIM --> ENG
  API --> ENG
  SIM -->|"recordBall (tx)"| PG
  SIM -->|"sync broadcast (<20ms)"| WS
  SIM -.->|"async fire-and-forget"| AI
  AI -.->|"timeout + 30s cooldown"| LLM
  AI -.->|"commentary update"| WS
  API --> PG
  API --> QA
  QA --> ENG
  QA -.->|"optional phrasing + number check"| AI
```

## Data Model

All tables use the `kb_` prefix so they never collide with older prototype tables. Identical logical schema runs in **PostgreSQL (Neon)** and **SQLite**:

- **`kb_users`**: `id`, `email` (unique, lowercase), `name`, `role` (`'fan' | 'admin'`), `password_salt`, `password_hash`, `created_at`
- **`kb_sessions`**: `token_hash` (SHA-256 PK), `user_id` (FK → `kb_users`), `created_at`, `expires_at`
- **`kb_matches`**: `id` (PK, e.g. `'demo'`), `title`, `status`, `state_json` (live innings/score/batters/bowler/cursor), `last_seq`, `updated_at`
- **`kb_balls`**: `(match_id, seq)` (composite PK), `innings`, `over_no`, `runs`, `commentary`, `commentary_source`, `data_json` (full delivery payload), `created_at`. Indexed on `(match_id, innings, over_no)`.
- **`kb_predictions`**: `id`, `match_id`, `user_id`, `innings`, `over_no`, `bucket` (`'0-5' | '6-10' | '11+'`), `actual_runs`, `actual_bucket`, `points` (`0 | 3 | 10`), `status` (`'pending' | 'settled'`), `created_at`, `settled_at`. **`UNIQUE (match_id, user_id, innings, over_no)`** prevents double predictions at the DB layer.
- **`kb_chat_messages`**: `id`, `match_id`, `user_id`, `user_name`, `text`, `created_at`. Indexed on `(match_id, id DESC)`.

### Why `innings` Increases Forever on Match Loops

When the `demo` match finishes Innings 2 and loops into a new match, `seq` and `innings` **both keep increasing monotonically** (`innings = 3, 4, 5…`, displayed to fans as `Innings 1 / Match #2`). This guarantees:
1. WebSocket clients tracking `lastSeq` never get stuck thinking a new match's ball `seq=1` is stale.
2. `UNIQUE (match_id, user_id, innings, over_no)` on `kb_predictions` never collides with previous matches.

## How Reconnect Replay Works (Zero Gaps, Zero Duplicates)

When a fan reconnects to `/ws?matchId=demo&since=42`:
1. The server immediately puts the socket into `_syncing = true` mode with an in-memory `_pendingLive` queue.
2. Any live ball broadcast while the DB query is running gets pushed into `_pendingLive` instead of being sent out of order.
3. The server reads all balls with `seq > 42` ordered by `seq ASC` from Postgres/SQLite and sends each as a top-level `{ "type": "ball", "seq": ... }` message.
4. It then flushes `_pendingLive` sorted by `seq ASC`, skipping any `seq <= lastSent`, and clears `_syncing = false`.
5. Finally, it sends `chat_history` and `leaderboard` snapshots.

## How We Stop AI From Inventing Stats

1. **Deterministic facts first (`src/qa.js`)**: Questions about score, run rate, wickets, top scorer, best bowler, player stats, overs, boundaries, extras, dismissals, and leaderboard are computed directly from stored `kb_balls` rows using `computeScorecard()`.
2. **Explicit refusal guardrails**: Out-of-scope questions (`weather`, `stadium`, `umpire`, `toss`, `ball speed`, `who will win`, real-world players not in the match, general trivia) return an explicit refusal without calling the LLM.
3. **Numeric verification on LLM outputs**: Whenever the optional LLM is invoked (for commentary enhancement or open-ended match questions), `containsOnlyAllowedNumbers()` checks every number in the AI text against the JSON facts supplied to the prompt. Any invented number rejects the reply and keeps the safe template/refusal.
4. **Non-blocking & fault-tolerant (`src/llm.js`)**: Defaults to Groq `openai/gpt-oss-20b` with `reasoning_effort: "low"` and enough `max_completion_tokens` headroom (256 moderation / 320 commentary / 512 Q&A) so reasoning tokens never starve `message.content`. Live balls broadcast *before* the AI call runs. Timeouts (4–5s), max-1 concurrent commentary call, 10s minimum commentary interval, RPM/RPD caps, and a 30-second cooldown circuit breaker on HTTP `429`/`5xx` keep the live feed fast even if the AI provider is down.

## Trade-offs

| Decision | Benefit | Trade-off |
|---|---|---|
| Single Node.js process + in-memory room `Map` | Zero extra infra, ~7–17 ms latency for 50 clients, trivial to deploy | Vertical scaling ceiling; restarting briefly drops sockets (clients auto-reconnect & replay). |
| Postgres (Neon) primary + SQLite local fallback | Cloud-persistent data survives deploys/restarts; offline tests run in `:memory:` | Must keep SQL queries compatible across both dialects in `src/db.js`. |
| Periodic pruning (`keepCount = 3000` balls, never current innings) | Keeps Neon free 0.5 GB DB tiny indefinitely | Clients disconnected for days (>3000 balls) jump to the oldest retained ball. |
| Sliding-window rate limiter in memory | Fast, zero Redis dependency for single instance | Resets on restart and isn't shared across multiple servers. |

## What Breaks First at 100,000 Fans (and How to Scale)

1. **Single-process WebSocket memory & event loop (breaks first ~10k–25k concurrent sockets)**
   - JSON serialization and looping over 100k sockets in one Node thread stalls the event loop past the 1s SLA.
   - **Fix:** Run multiple stateless WebSocket gateway nodes behind an L7 load balancer (nginx / ALB / Cloudflare). Serialize each ball payload **once**, publish it on **Redis Pub/Sub** (or NATS/Kafka), and let each gateway fan out to its ~5k–10k local sockets.
2. **Database thundering herd on reconnect & HTTP snapshot polls**
   - After a mobile tower blip or wicket spike, 50k fans reconnecting at once with `?since=N` will hammer Postgres with 50k `SELECT * FROM kb_balls` queries.
   - **Fix:** Cache the latest ~200 balls per match in **Redis** (or a ring buffer in each gateway) so 99% of replays never touch Postgres. Put HTTP `/api/matches/:id` and `/api/matches/:id/leaderboard` behind a 1–2s CDN/Redis cache.
3. **Database write contention & chat/auth spikes**
   - 100k fans posting chat or predictions simultaneously saturates a single Postgres pool.
   - **Fix:** Add **PgBouncer** connection pooling, Redis-backed distributed rate limiting, read replicas for Q&A/leaderboard queries, and queue prediction settlement via a background worker.
