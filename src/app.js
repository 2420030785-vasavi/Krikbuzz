'use strict';

const express = require('express');
const http = require('http');
const path = require('path');
const { URL } = require('url');
const { WebSocketServer, WebSocket } = require('ws');

const config = require('./config');
const { Database } = require('./db');
const { verifyPassword, createToken, publicUser } = require('./auth');
const {
  createInitialState,
  stepMatch,
  buildPublicMatch,
  computeScorecard,
  isOverLocked,
} = require('./engine');
const llm = require('./llm');
const qa = require('./qa');

class SlidingWindowLimiter {
  constructor(limit, windowMs) {
    this.limit = limit;
    this.windowMs = windowMs;
    this.hits = new Map();
  }

  check(key) {
    const now = Date.now();
    const cutoff = now - this.windowMs;
    let list = this.hits.get(key);
    if (!list) {
      list = [];
      this.hits.set(key, list);
    }
    while (list.length && list[0] <= cutoff) list.shift();
    if (list.length >= this.limit) {
      const retryAfterSec = Math.max(1, Math.ceil((list[0] + this.windowMs - now) / 1000));
      return { allowed: false, retryAfterSec };
    }
    list.push(now);
    // Occasional map cleanup to avoid unbounded growth
    if (this.hits.size > 5000) {
      for (const [k, v] of this.hits.entries()) {
        if (!v.length || v[v.length - 1] <= cutoff) this.hits.delete(k);
      }
    }
    return { allowed: true, retryAfterSec: 0 };
  }
}

function isValidEmail(email) {
  return typeof email === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim()) && email.trim().length <= 120;
}

function createApp(options = {}) {
  const db = options.db || new Database({
    databaseUrl: options.databaseUrl ?? config.DATABASE_URL,
    dbFile: options.dbFile ?? config.DB_FILE,
  });
  const ballIntervalMs = options.ballIntervalMs ?? config.BALL_INTERVAL_MS;
  const autoStartSimulator = options.autoStartSimulator ?? true;
  const enableAiCommentary = options.enableAiCommentary ?? true;
  const adminEmail = options.adminEmail ?? config.ADMIN_EMAIL;
  const adminPassword = options.adminPassword ?? config.ADMIN_PASSWORD;
  const publicDir = options.publicDir ?? path.join(__dirname, '..', 'public');

  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '16kb' }));

  // Basic security headers
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });

  // CORS (safe defaults for API testing)
  app.use((req, res, next) => {
    const origin = process.env.CORS_ORIGIN || '*';
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  });

  app.use(express.static(publicDir));

  const server = http.createServer(app);
  const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 4096 });

  const chatLimiter = new SlidingWindowLimiter(config.CHAT_RATE_LIMIT, config.CHAT_RATE_WINDOW_MS);
  const askLimiter = new SlidingWindowLimiter(config.ASK_RATE_LIMIT, config.ASK_RATE_WINDOW_MS);
  const authLimiter = new SlidingWindowLimiter(config.AUTH_RATE_LIMIT, config.AUTH_RATE_WINDOW_MS);

  // matchId -> Set<WebSocket>
  const rooms = new Map();
  // matchId -> Promise chain (prevents duplicate seq race conditions)
  const matchLocks = new Map();
  // matchId -> Array<ball> waiting for viewer-gated batched AI commentary
  const commentaryQueues = new Map();
  let commentaryTimer = null;
  let simulatorTimer = null;
  let heartbeatTimer = null;
  let started = false;

  function viewerCount(matchId) {
    return rooms.get(matchId)?.size || 0;
  }

  function enqueueCommentaryBall(matchId, ball) {
    if (!enableAiCommentary || !llm.isAvailable()) return;
    // Skip AI commentary entirely when nobody is watching live
    if (viewerCount(matchId) === 0) return;

    let q = commentaryQueues.get(matchId);
    if (!q) {
      q = [];
      commentaryQueues.set(matchId, q);
    }
    q.push(ball);
    // Keep queue bounded so memory never grows if AI is rate-limited
    const maxQueue = config.AI_COMMENTARY_BATCH_SIZE * 2;
    if (q.length > maxQueue) q.splice(0, q.length - maxQueue);

    if (q.length >= config.AI_COMMENTARY_BATCH_SIZE) {
      flushCommentaryBatch(matchId).catch(() => {});
    }
  }

  async function flushCommentaryBatch(matchId) {
    if (!enableAiCommentary || !llm.isAvailable()) {
      commentaryQueues.delete(matchId);
      return;
    }
    if (viewerCount(matchId) === 0) {
      commentaryQueues.delete(matchId);
      return;
    }
    const q = commentaryQueues.get(matchId);
    if (!q || q.length === 0) return;

    const batch = q.splice(0, config.AI_COMMENTARY_BATCH_SIZE);
    const lines = await llm.generateBatchCommentary(batch);
    if (lines.size === 0) return;

    for (const [seq, aiLine] of lines.entries()) {
      try {
        await db.updateBallCommentary(matchId, seq, aiLine, 'ai');
        broadcastToMatch(matchId, {
          type: 'commentary',
          matchId,
          seq,
          text: aiLine,
          source: 'ai',
        });
      } catch {
        // Non-fatal: template commentary stays intact
      }
    }
  }

  function withMatchLock(matchId, fn) {
    const prev = matchLocks.get(matchId) || Promise.resolve();
    const next = prev.then(fn, fn);
    matchLocks.set(matchId, next.catch(() => {}));
    return next;
  }

  function safeSend(ws, payloadStr) {
    if (ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(payloadStr);
    } catch {
      // Ignore closed/broken socket write errors
    }
  }

  function broadcastToMatch(matchId, payload) {
    const clients = rooms.get(matchId);
    if (!clients || clients.size === 0) return;
    const raw = JSON.stringify(payload);
    for (const ws of clients) {
      if (ws._syncing && payload.type === 'ball') {
        ws._pendingLive.push(payload);
      } else {
        safeSend(ws, raw);
      }
    }
  }

  function addClient(matchId, ws) {
    let set = rooms.get(matchId);
    if (!set) {
      set = new Set();
      rooms.set(matchId, set);
    }
    set.add(ws);
  }

  function removeClient(ws) {
    if (!ws._matchId) return;
    const set = rooms.get(ws._matchId);
    if (set) {
      set.delete(ws);
      if (set.size === 0) rooms.delete(ws._matchId);
    }
  }

  async function requireAuth(req, res, next) {
    const authHeader = req.get('authorization') || '';
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    if (!match) return res.status(401).json({ error: 'Authentication required.' });
    const token = match[1].trim();
    try {
      const user = await db.getSessionUser(token);
      if (!user) return res.status(401).json({ error: 'Invalid or expired session.' });
      req.user = publicUser(user);
      req.token = token;
      return next();
    } catch (err) {
      return next(err);
    }
  }

  function requireAdmin(req, res, next) {
    if (!req.user || req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Admin access required.' });
    }
    return next();
  }

  async function ensureMatchOr404(matchId, res) {
    const match = await db.getMatch(matchId);
    if (!match) {
      res.status(404).json({ error: 'Match not found.' });
      return null;
    }
    return match;
  }

  // ---- Core ball simulator step ----
  async function bowlBall(matchId = config.DEFAULT_MATCH_ID, forcedOutcome = null) {
    return withMatchLock(matchId, async () => {
      const match = await db.getMatch(matchId);
      if (!match) throw new Error(`Match ${matchId} not found`);

      const { ball, nextState, settleTarget } = stepMatch(match.state, matchId, forcedOutcome);
      await db.recordBall(matchId, ball, nextState);

      // Broadcast ball immediately BEFORE any AI call or pruning
      broadcastToMatch(matchId, ball);

      let updatedLeaders = null;
      if (settleTarget) {
        const overRuns = await db.getOverRuns(matchId, settleTarget.innings, settleTarget.over);
        const settledCount = await db.settleOverPredictions(matchId, settleTarget.innings, settleTarget.over, overRuns);
        updatedLeaders = await db.getLeaderboard(matchId);
        broadcastToMatch(matchId, {
          type: 'over_complete',
          matchId,
          innings: settleTarget.innings,
          over: settleTarget.over,
          runs: overRuns,
          settledPredictions: settledCount,
          leaderboard: updatedLeaders,
        });
      }

      // Periodically keep DB lean on free cloud tiers (never prunes current innings or pending prediction overs)
      if (ball.seq % config.PRUNE_EVERY_BALLS === 0) {
        db.pruneOldBalls(
          matchId,
          nextState.innings,
          config.BALL_RETENTION_COUNT,
          config.CHAT_RETENTION_COUNT,
        ).catch(() => {});
      }

      // Non-blocking, viewer-gated, batched AI commentary upgrade (never delays the live feed!)
      enqueueCommentaryBall(matchId, ball);

      return { ball, match: buildPublicMatch(match, nextState) };
    });
  }

  // ---- Routes ----
  app.get('/api/health', async (req, res) => {
    try {
      await db.ping();
      let viewers = 0;
      for (const set of rooms.values()) viewers += set.size;
      return res.json({
        status: 'ok',
        db: db.getDriver(),
        ai: llm.getProvider()?.name || 'disabled',
        viewers,
        aiQuota: llm.getQuotaStatus(),
        uptime: Math.floor(process.uptime()),
      });
    } catch {
      return res.status(503).json({ status: 'error', db: db.getDriver() });
    }
  });

  app.post('/api/auth/signup', async (req, res, next) => {
    try {
      const ip = req.ip || req.socket.remoteAddress || 'unknown';
      const rl = authLimiter.check('signup:' + ip);
      if (!rl.allowed) {
        res.setHeader('Retry-After', String(rl.retryAfterSec));
        return res.status(429).json({ error: 'Too many requests. Try again shortly.' });
      }
      const { email, password, name } = req.body || {};
      if (!isValidEmail(email)) return res.status(400).json({ error: 'Enter a valid email address.' });
      if (typeof password !== 'string' || password.length < 6 || password.length > 128) {
        return res.status(400).json({ error: 'Password must be at least 6 characters.' });
      }
      const cleanName = typeof name === 'string' ? name.trim().slice(0, 40) : '';
      if (cleanName.length < 2) return res.status(400).json({ error: 'Name must be at least 2 characters.' });

      const existing = await db.getUserByEmail(email);
      if (existing) return res.status(409).json({ error: 'An account with that email already exists.' });

      // Never accept role from request body; every signup is strictly 'fan'
      const row = await db.createUser({ email, name: cleanName, password, role: 'fan' });
      const token = createToken();
      await db.createSession(row.id, token, config.SESSION_TTL_HOURS);
      return res.status(201).json({ token, user: publicUser(row) });
    } catch (err) {
      if (err && (err.code === '23505' || /UNIQUE constraint/i.test(String(err.message)))) {
        return res.status(409).json({ error: 'An account with that email already exists.' });
      }
      return next(err);
    }
  });

  app.post('/api/auth/login', async (req, res, next) => {
    try {
      const ip = req.ip || req.socket.remoteAddress || 'unknown';
      const rl = authLimiter.check('login:' + ip);
      if (!rl.allowed) {
        res.setHeader('Retry-After', String(rl.retryAfterSec));
        return res.status(429).json({ error: 'Too many requests. Try again shortly.' });
      }
      const { email, password } = req.body || {};
      if (!isValidEmail(email) || typeof password !== 'string' || !password) {
        return res.status(400).json({ error: 'Email and password are required.' });
      }
      const row = await db.getUserByEmail(email);
      if (!row || !verifyPassword(password, row.password_salt, row.password_hash)) {
        return res.status(401).json({ error: 'Invalid email or password.' });
      }
      const token = createToken();
      await db.createSession(row.id, token, config.SESSION_TTL_HOURS);
      return res.json({ token, user: publicUser(row) });
    } catch (err) {
      return next(err);
    }
  });

  async function meHandler(req, res, next) {
    try {
      const matchId = typeof req.query.matchId === 'string' ? req.query.matchId : config.DEFAULT_MATCH_ID;
      const stats = await db.getUserStats(matchId, req.user.id);
      return res.json({
        ...req.user,
        user: req.user,
        points: Number(stats.points || 0),
        exact: Number(stats.exact || 0),
        close: Number(stats.close || 0),
        total: Number(stats.total || 0),
        settled: Number(stats.settled || 0),
      });
    } catch (err) {
      return next(err);
    }
  }

  app.get('/api/auth/me', requireAuth, meHandler);
  app.get('/api/me', requireAuth, meHandler);

  app.post('/api/auth/logout', requireAuth, async (req, res, next) => {
    try {
      await db.deleteSession(req.token);
      return res.json({ ok: true });
    } catch (err) {
      return next(err);
    }
  });

  app.get('/api/matches', async (req, res, next) => {
    try {
      const rows = await db.listMatches();
      return res.json({ matches: rows.map((m) => buildPublicMatch(m, m.state)) });
    } catch (err) {
      return next(err);
    }
  });

  app.get('/api/matches/:id', async (req, res, next) => {
    try {
      const match = await ensureMatchOr404(req.params.id, res);
      if (!match) return;
      const [recentBalls, innBalls, leaderboard, chat] = await Promise.all([
        db.getRecentBalls(match.id, 36),
        db.getBallsByInnings(match.id, match.state.innings),
        db.getLeaderboard(match.id, 20),
        db.getRecentChat(match.id, 50),
      ]);
      const publicMatch = buildPublicMatch(match, match.state);
      const scorecard = computeScorecard(innBalls, match.state.innings);
      return res.json({ match: publicMatch, scorecard, recentBalls, leaderboard, chat });
    } catch (err) {
      return next(err);
    }
  });

  app.get('/api/matches/:id/balls', async (req, res, next) => {
    try {
      const match = await ensureMatchOr404(req.params.id, res);
      if (!match) return;
      const sinceRaw = req.query.since;
      const since = sinceRaw === undefined ? 0 : Number(sinceRaw);
      if (!Number.isFinite(since) || since < 0) {
        return res.status(400).json({ error: 'Query parameter "since" must be a non-negative integer.' });
      }
      const limit = req.query.limit ? Number(req.query.limit) : config.MAX_REPLAY_BALLS;
      const balls = await db.getBallsSince(match.id, Math.floor(since), limit);
      return res.json({ balls });
    } catch (err) {
      return next(err);
    }
  });

  app.post('/api/matches/:id/predictions', requireAuth, async (req, res, next) => {
    try {
      const match = await ensureMatchOr404(req.params.id, res);
      if (!match) return;

      const { innings, over, bucket } = req.body || {};
      const innNum = Number(innings);
      const overNum = Number(over);

      if (!Number.isInteger(innNum) || innNum < 1) {
        return res.status(400).json({ error: 'innings must be a positive integer.' });
      }
      if (!Number.isInteger(overNum) || overNum < 1 || overNum > config.OVERS_PER_INNINGS) {
        return res.status(400).json({ error: `over must be an integer between 1 and ${config.OVERS_PER_INNINGS}.` });
      }
      if (!config.BUCKETS.includes(bucket)) {
        return res.status(400).json({ error: 'bucket must be one of: 0-5, 6-10, 11+.' });
      }

      const lockStatus = isOverLocked(match.state, innNum, overNum);
      if (lockStatus.locked) {
        return res.status(409).json({ error: lockStatus.reason });
      }

      const prediction = await db.createPrediction({
        matchId: match.id,
        userId: req.user.id,
        innings: innNum,
        over: overNum,
        bucket,
      });
      return res.status(201).json({ prediction });
    } catch (err) {
      if (err && (err.code === '23505' || /UNIQUE constraint/i.test(String(err.message)))) {
        return res.status(409).json({ error: 'You already made a prediction for that over.' });
      }
      return next(err);
    }
  });

  app.get('/api/matches/:id/predictions/me', requireAuth, async (req, res, next) => {
    try {
      const match = await ensureMatchOr404(req.params.id, res);
      if (!match) return;
      const [predictions, stats] = await Promise.all([
        db.getUserPredictions(match.id, req.user.id, 30),
        db.getUserStats(match.id, req.user.id),
      ]);
      return res.json({ predictions, stats });
    } catch (err) {
      return next(err);
    }
  });

  app.get('/api/matches/:id/leaderboard', async (req, res, next) => {
    try {
      const match = await ensureMatchOr404(req.params.id, res);
      if (!match) return;
      const leaderboard = await db.getLeaderboard(match.id, 50);
      return res.json({ matchId: match.id, leaderboard });
    } catch (err) {
      return next(err);
    }
  });

  app.get('/api/matches/:id/chat', async (req, res, next) => {
    try {
      const match = await ensureMatchOr404(req.params.id, res);
      if (!match) return;
      const messages = await db.getRecentChat(match.id, 50);
      return res.json({ messages });
    } catch (err) {
      return next(err);
    }
  });

  app.post('/api/matches/:id/chat', requireAuth, async (req, res, next) => {
    try {
      const match = await ensureMatchOr404(req.params.id, res);
      if (!match) return;

      const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
      if (!text) return res.status(400).json({ error: 'Message text is required.' });
      if (text.length > 300) return res.status(400).json({ error: 'Message must be 300 characters or fewer.' });

      // Rate limit: 5 messages per 10 seconds per user
      const rl = chatLimiter.check(`chat:${match.id}:${req.user.id}`);
      if (!rl.allowed) {
        res.setHeader('Retry-After', String(rl.retryAfterSec));
        return res.status(429).json({
          error: `Rate limit reached: max ${config.CHAT_RATE_LIMIT} messages per 10 seconds. Wait ${rl.retryAfterSec}s.`,
        });
      }

      const mod = await llm.moderateMessage(text);
      if (!mod.safe) {
        return res.status(422).json({
          error: mod.reason || 'Message blocked by moderation.',
          source: mod.source,
        });
      }

      const message = await db.insertChatMessage({
        matchId: match.id,
        userId: req.user.id,
        userName: req.user.name,
        text,
      });

      broadcastToMatch(match.id, {
        type: 'chat',
        matchId: match.id,
        id: message.id,
        userId: message.userId,
        name: message.name,
        text: message.text,
        createdAt: message.createdAt,
      });

      return res.status(201).json({ message });
    } catch (err) {
      return next(err);
    }
  });

  app.post('/api/matches/:id/ask', requireAuth, async (req, res, next) => {
    try {
      const match = await ensureMatchOr404(req.params.id, res);
      if (!match) return;

      const question = typeof req.body?.question === 'string' ? req.body.question.trim() : '';
      if (!question) return res.status(400).json({ error: 'Question is required.' });
      if (question.length > 300) return res.status(400).json({ error: 'Question must be 300 characters or fewer.' });

      const rl = askLimiter.check(`ask:${req.user.id}`);
      if (!rl.allowed) {
        res.setHeader('Retry-After', String(rl.retryAfterSec));
        return res.status(429).json({ error: `Too many questions. Wait ${rl.retryAfterSec}s.` });
      }

      const [innBalls, leaderboard] = await Promise.all([
        db.getBallsByInnings(match.id, match.state.innings),
        db.getLeaderboard(match.id, 10),
      ]);
      const publicMatch = buildPublicMatch(match, match.state);
      const result = await qa.askMatch(question, {
        matchState: publicMatch,
        balls: innBalls,
        leaderboard,
      });

      return res.json({
        answer: result.answer,
        source: result.source,
        refused: Boolean(result.refused),
      });
    } catch (err) {
      return next(err);
    }
  });

  app.post('/api/matches/:id/simulate', requireAuth, requireAdmin, async (req, res, next) => {
    try {
      const match = await ensureMatchOr404(req.params.id, res);
      if (!match) return;

      const countRaw = req.body?.count;
      const count = countRaw === undefined ? 1 : Number(countRaw);
      if (!Number.isInteger(count) || count < 1 || count > 20) {
        return res.status(400).json({ error: 'count must be an integer between 1 and 20.' });
      }
      const outcomeRaw = req.body?.outcome;
      const validOutcomes = ['0', '1', '2', '3', '4', '6', 'W', 'Wd', 'Nb'];
      if (outcomeRaw !== undefined && outcomeRaw !== null && !validOutcomes.includes(outcomeRaw)) {
        return res.status(400).json({ error: 'Invalid outcome.' });
      }

      const balls = [];
      let latestMatch = null;
      for (let i = 0; i < count; i++) {
        const result = await bowlBall(match.id, outcomeRaw || null);
        balls.push(result.ball);
        latestMatch = result.match;
      }
      return res.json({ balls, match: latestMatch });
    } catch (err) {
      return next(err);
    }
  });

  // Fallback 404 for unknown API routes
  app.use('/api', (req, res) => {
    res.status(404).json({ error: 'API endpoint not found.' });
  });

  // Central error handler (never leaks stack traces or secrets)
  app.use((err, req, res, _next) => {
    if (err && err.type === 'entity.parse.failed') {
      return res.status(400).json({ error: 'Invalid JSON body.' });
    }
    console.error('[server error]', err?.message || err);
    return res.status(500).json({ error: 'Internal server error.' });
  });

  // ---- WebSocket hub (/ws?matchId=<id>&since=<seq>) ----
  async function replayMissedBalls(ws, matchId, since) {
    ws._syncing = true;
    ws._pendingLive = [];
    let lastSent = since;
    try {
      const missed = await db.getBallsSince(matchId, since, config.MAX_REPLAY_BALLS);
      for (const ball of missed) {
        if (ws.readyState !== WebSocket.OPEN) return;
        if (ball.seq > lastSent) {
          safeSend(ws, JSON.stringify({ ...ball, type: 'ball', seq: ball.seq, replay: true }));
          lastSent = ball.seq;
        }
      }
      // Flush any live balls that arrived during async replay (strict order, no duplicates)
      const pending = ws._pendingLive.sort((a, b) => a.seq - b.seq);
      ws._pendingLive = [];
      ws._syncing = false;
      for (const ball of pending) {
        if (ws.readyState !== WebSocket.OPEN) return;
        if (ball.seq > lastSent) {
          safeSend(ws, JSON.stringify({ ...ball, type: 'ball', seq: ball.seq }));
          lastSent = ball.seq;
        }
      }
      ws._lastSeq = lastSent;
    } catch {
      ws._syncing = false;
      ws._pendingLive = [];
    }
  }

  wss.on('connection', async (ws, req) => {
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });
    ws.on('error', () => {});

    let parsedUrl;
    try {
      parsedUrl = new URL(req.url || '/ws', 'http://localhost');
    } catch {
      ws.close(1008, 'Invalid URL');
      return;
    }

    const matchId = parsedUrl.searchParams.get('matchId') || config.DEFAULT_MATCH_ID;
    const sinceParam = parsedUrl.searchParams.get('since');
    const since = sinceParam !== null && Number.isFinite(Number(sinceParam)) && Number(sinceParam) >= 0
      ? Math.floor(Number(sinceParam))
      : 0;

    const match = await db.getMatch(matchId);
    if (!match) {
      ws.close(4004, 'Match not found');
      return;
    }

    ws._matchId = matchId;
    ws._syncing = true;
    ws._pendingLive = [];
    addClient(matchId, ws);

    ws.on('close', () => removeClient(ws));

    ws.on('message', async (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (msg?.type === 'sync' || msg?.type === 'join') {
        const reqSince = Number(msg.since ?? msg.after ?? 0);
        if (Number.isFinite(reqSince) && reqSince >= 0) {
          await replayMissedBalls(ws, matchId, Math.floor(reqSince));
        }
      }
    });

    // Replay missed balls in ascending order BEFORE any live ball
    await replayMissedBalls(ws, matchId, since);

    // Send initial chat & leaderboard snapshot after ball replay
    if (ws.readyState === WebSocket.OPEN) {
      try {
        const [chat, leaderboard] = await Promise.all([
          db.getRecentChat(matchId, 50),
          db.getLeaderboard(matchId, 20),
        ]);
        safeSend(ws, JSON.stringify({ type: 'chat_history', matchId, messages: chat }));
        safeSend(ws, JSON.stringify({ type: 'leaderboard', matchId, leaderboard }));
      } catch {
        // Non-fatal
      }
    }
  });

  async function init() {
    if (started) return;
    await db.init();
    await db.ensureMatch({
      id: config.DEFAULT_MATCH_ID,
      title: 'Deccan Dynamos vs Coastal Comets',
      initialState: createInitialState(),
    });
    if (adminEmail && adminPassword) {
      await db.ensureAdminUser({ email: adminEmail, password: adminPassword });
    }
    const existing = await db.getMatch(config.DEFAULT_MATCH_ID);
    if (existing && existing.state.lastSeq === 0) {
      // Seed opening delivery so new visitors see a live scorecard immediately
      await bowlBall(config.DEFAULT_MATCH_ID);
    } else if (existing) {
      // Run one safe retention pass on startup
      db.pruneOldBalls(
        config.DEFAULT_MATCH_ID,
        existing.state.innings,
        config.BALL_RETENTION_COUNT,
        config.CHAT_RETENTION_COUNT,
      ).catch(() => {});
    }

    heartbeatTimer = setInterval(() => {
      for (const ws of wss.clients) {
        if (ws.isAlive === false) {
          removeClient(ws);
          ws.terminate();
          continue;
        }
        ws.isAlive = false;
        try { ws.ping(); } catch {}
      }
    }, 30_000);
    heartbeatTimer.unref?.();

    if (enableAiCommentary) {
      commentaryTimer = setInterval(() => {
        for (const matchId of commentaryQueues.keys()) {
          flushCommentaryBatch(matchId).catch(() => {});
        }
      }, config.AI_COMMENTARY_BATCH_INTERVAL_MS);
      commentaryTimer.unref?.();
    }

    if (autoStartSimulator) {
      simulatorTimer = setInterval(() => {
        bowlBall(config.DEFAULT_MATCH_ID).catch((err) => {
          console.error('[simulator error]', err?.message || err);
        });
      }, ballIntervalMs);
      simulatorTimer.unref?.();
    }
    started = true;
  }

  async function start(port = config.PORT) {
    await init();
    await new Promise((resolve) => server.listen(port, resolve));
    const addr = server.address();
    return typeof addr === 'object' && addr ? addr.port : port;
  }

  async function close() {
    if (simulatorTimer) {
      clearInterval(simulatorTimer);
      simulatorTimer = null;
    }
    if (commentaryTimer) {
      clearInterval(commentaryTimer);
      commentaryTimer = null;
    }
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    for (const ws of wss.clients) {
      try { ws.close(); } catch {}
    }
    await new Promise((resolve) => wss.close(() => resolve()));
    if (server.listening) {
      await new Promise((resolve) => server.close(() => resolve()));
    }
    await db.close();
    started = false;
  }

  return { app, server, wss, db, init, start, close, bowlBall, rooms };
}

module.exports = { createApp };
