'use strict';

const { scorePrediction } = require('./engine');
const { hashPassword, hashToken } = require('./auth');

class Database {
  constructor({ databaseUrl = '', dbFile = 'data.db' } = {}) {
    this.databaseUrl = (databaseUrl || '').trim();
    this.dbFile = dbFile || 'data.db';
    this.driver = this.databaseUrl ? 'postgres' : 'sqlite';
    this.pool = null;
    this.sqlite = null;
  }

  getDriver() {
    return this.driver;
  }

  async init() {
    if (this.driver === 'postgres') {
      const { Pool } = require('pg');
      const isLocal = /localhost|127\.0\.0\.1/i.test(this.databaseUrl);
      this.pool = new Pool({
        connectionString: this.databaseUrl,
        ssl: isLocal ? false : { rejectUnauthorized: false },
        max: 10,
        idleTimeoutMillis: 30_000,
        connectionTimeoutMillis: 10_000,
      });
      await this.pool.query('SELECT 1');
      await this.migratePostgres();
    } else {
      const { DatabaseSync } = require('node:sqlite');
      this.sqlite = new DatabaseSync(this.dbFile);
      this.sqlite.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
      this.migrateSqlite();
    }
  }

  async migratePostgres() {
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS kb_users (
        id SERIAL PRIMARY KEY,
        email TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'fan' CHECK (role IN ('fan', 'admin')),
        password_salt TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS kb_sessions (
        token_hash TEXT PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES kb_users(id) ON DELETE CASCADE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        expires_at TIMESTAMPTZ NOT NULL
      );

      CREATE TABLE IF NOT EXISTS kb_matches (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'live',
        state_json JSONB NOT NULL,
        last_seq INTEGER NOT NULL DEFAULT 0,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS kb_balls (
        match_id TEXT NOT NULL REFERENCES kb_matches(id) ON DELETE CASCADE,
        seq INTEGER NOT NULL,
        innings INTEGER NOT NULL,
        over_no INTEGER NOT NULL,
        runs INTEGER NOT NULL,
        commentary TEXT NOT NULL,
        commentary_source TEXT NOT NULL DEFAULT 'template',
        data_json JSONB NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (match_id, seq)
      );

      CREATE INDEX IF NOT EXISTS idx_kb_balls_match_innings_over
        ON kb_balls (match_id, innings, over_no);

      CREATE TABLE IF NOT EXISTS kb_predictions (
        id SERIAL PRIMARY KEY,
        match_id TEXT NOT NULL REFERENCES kb_matches(id) ON DELETE CASCADE,
        user_id INTEGER NOT NULL REFERENCES kb_users(id) ON DELETE CASCADE,
        innings INTEGER NOT NULL,
        over_no INTEGER NOT NULL,
        bucket TEXT NOT NULL CHECK (bucket IN ('0-5', '6-10', '11+')),
        actual_runs INTEGER,
        actual_bucket TEXT,
        points INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'settled')),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        settled_at TIMESTAMPTZ,
        UNIQUE (match_id, user_id, innings, over_no)
      );

      CREATE INDEX IF NOT EXISTS idx_kb_predictions_match_status
        ON kb_predictions (match_id, status, innings, over_no);

      CREATE TABLE IF NOT EXISTS kb_chat_messages (
        id SERIAL PRIMARY KEY,
        match_id TEXT NOT NULL REFERENCES kb_matches(id) ON DELETE CASCADE,
        user_id INTEGER NOT NULL REFERENCES kb_users(id) ON DELETE CASCADE,
        user_name TEXT NOT NULL,
        text TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE INDEX IF NOT EXISTS idx_kb_chat_match_id
        ON kb_chat_messages (match_id, id DESC);
    `);
  }

  migrateSqlite() {
    this.sqlite.exec(`
      CREATE TABLE IF NOT EXISTS kb_users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        email TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'fan' CHECK (role IN ('fan', 'admin')),
        password_salt TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS kb_sessions (
        token_hash TEXT PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES kb_users(id) ON DELETE CASCADE,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS kb_matches (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'live',
        state_json TEXT NOT NULL,
        last_seq INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS kb_balls (
        match_id TEXT NOT NULL REFERENCES kb_matches(id) ON DELETE CASCADE,
        seq INTEGER NOT NULL,
        innings INTEGER NOT NULL,
        over_no INTEGER NOT NULL,
        runs INTEGER NOT NULL,
        commentary TEXT NOT NULL,
        commentary_source TEXT NOT NULL DEFAULT 'template',
        data_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (match_id, seq)
      );

      CREATE INDEX IF NOT EXISTS idx_kb_balls_match_innings_over
        ON kb_balls (match_id, innings, over_no);

      CREATE TABLE IF NOT EXISTS kb_predictions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        match_id TEXT NOT NULL REFERENCES kb_matches(id) ON DELETE CASCADE,
        user_id INTEGER NOT NULL REFERENCES kb_users(id) ON DELETE CASCADE,
        innings INTEGER NOT NULL,
        over_no INTEGER NOT NULL,
        bucket TEXT NOT NULL CHECK (bucket IN ('0-5', '6-10', '11+')),
        actual_runs INTEGER,
        actual_bucket TEXT,
        points INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'settled')),
        created_at TEXT NOT NULL,
        settled_at TEXT,
        UNIQUE (match_id, user_id, innings, over_no)
      );

      CREATE INDEX IF NOT EXISTS idx_kb_predictions_match_status
        ON kb_predictions (match_id, status, innings, over_no);

      CREATE TABLE IF NOT EXISTS kb_chat_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        match_id TEXT NOT NULL REFERENCES kb_matches(id) ON DELETE CASCADE,
        user_id INTEGER NOT NULL REFERENCES kb_users(id) ON DELETE CASCADE,
        user_name TEXT NOT NULL,
        text TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_kb_chat_match_id
        ON kb_chat_messages (match_id, id DESC);
    `);
  }

  async close() {
    if (this.pool) {
      await this.pool.end();
      this.pool = null;
    }
    if (this.sqlite) {
      this.sqlite.close();
      this.sqlite = null;
    }
  }

  async ping() {
    if (this.driver === 'postgres') {
      await this.pool.query('SELECT 1');
    } else {
      this.sqlite.prepare('SELECT 1').get();
    }
    return true;
  }

  // ---- Users & Auth ----
  async createUser({ email, name, password, role = 'fan' }) {
    const cleanEmail = String(email).trim().toLowerCase();
    const { salt, hash } = hashPassword(password);
    const now = new Date().toISOString();
    if (this.driver === 'postgres') {
      const { rows } = await this.pool.query(
        `INSERT INTO kb_users (email, name, role, password_salt, password_hash, created_at)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING id, email, name, role, password_salt, password_hash, created_at`,
        [cleanEmail, name, role, salt, hash, now],
      );
      return rows[0];
    }
    const info = this.sqlite.prepare(
      `INSERT INTO kb_users (email, name, role, password_salt, password_hash, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(cleanEmail, name, role, salt, hash, now);
    return this.sqlite.prepare('SELECT * FROM kb_users WHERE id = ?').get(Number(info.lastInsertRowid));
  }

  async getUserByEmail(email) {
    const cleanEmail = String(email).trim().toLowerCase();
    if (this.driver === 'postgres') {
      const { rows } = await this.pool.query('SELECT * FROM kb_users WHERE email = $1', [cleanEmail]);
      return rows[0] || null;
    }
    return this.sqlite.prepare('SELECT * FROM kb_users WHERE email = ?').get(cleanEmail) || null;
  }

  async getUserById(id) {
    if (this.driver === 'postgres') {
      const { rows } = await this.pool.query('SELECT * FROM kb_users WHERE id = $1', [id]);
      return rows[0] || null;
    }
    return this.sqlite.prepare('SELECT * FROM kb_users WHERE id = ?').get(id) || null;
  }

  async ensureAdminUser({ email, password }) {
    if (!email || !password) return null;
    const cleanEmail = email.trim().toLowerCase();
    const existing = await this.getUserByEmail(cleanEmail);
    if (existing) {
      if (existing.role !== 'admin') {
        if (this.driver === 'postgres') {
          await this.pool.query("UPDATE kb_users SET role = 'admin' WHERE id = $1", [existing.id]);
        } else {
          this.sqlite.prepare("UPDATE kb_users SET role = 'admin' WHERE id = ?").run(existing.id);
        }
        existing.role = 'admin';
      }
      return existing;
    }
    return this.createUser({ email: cleanEmail, name: 'Admin', password, role: 'admin' });
  }

  async createSession(userId, rawToken, ttlHours = 168) {
    const tokenHash = hashToken(rawToken);
    const now = new Date();
    const expires = new Date(now.getTime() + ttlHours * 3600_000);
    if (this.driver === 'postgres') {
      await this.pool.query(
        `INSERT INTO kb_sessions (token_hash, user_id, created_at, expires_at)
         VALUES ($1, $2, $3, $4)`,
        [tokenHash, userId, now.toISOString(), expires.toISOString()],
      );
    } else {
      this.sqlite.prepare(
        `INSERT INTO kb_sessions (token_hash, user_id, created_at, expires_at)
         VALUES (?, ?, ?, ?)`,
      ).run(tokenHash, userId, now.toISOString(), expires.toISOString());
    }
    return { expiresAt: expires.toISOString() };
  }

  async getSessionUser(rawToken) {
    if (!rawToken) return null;
    const tokenHash = hashToken(rawToken);
    const nowIso = new Date().toISOString();
    if (this.driver === 'postgres') {
      const { rows } = await this.pool.query(
        `SELECT u.id, u.email, u.name, u.role, u.created_at
         FROM kb_sessions s
         JOIN kb_users u ON u.id = s.user_id
         WHERE s.token_hash = $1 AND s.expires_at > NOW()`,
        [tokenHash],
      );
      return rows[0] || null;
    }
    return this.sqlite.prepare(
      `SELECT u.id, u.email, u.name, u.role, u.created_at
       FROM kb_sessions s
       JOIN kb_users u ON u.id = s.user_id
       WHERE s.token_hash = ? AND s.expires_at > ?`,
    ).get(tokenHash, nowIso) || null;
  }

  async deleteSession(rawToken) {
    if (!rawToken) return;
    const tokenHash = hashToken(rawToken);
    if (this.driver === 'postgres') {
      await this.pool.query('DELETE FROM kb_sessions WHERE token_hash = $1', [tokenHash]);
    } else {
      this.sqlite.prepare('DELETE FROM kb_sessions WHERE token_hash = ?').run(tokenHash);
    }
  }

  // ---- Matches ----
  parseMatchRow(row) {
    if (!row) return null;
    return {
      id: row.id,
      title: row.title,
      status: row.status,
      state: typeof row.state_json === 'string' ? JSON.parse(row.state_json) : row.state_json,
      lastSeq: Number(row.last_seq),
      updatedAt: row.updated_at,
    };
  }

  async ensureMatch({ id, title, initialState }) {
    const existing = await this.getMatch(id);
    if (existing) return existing;
    const now = new Date().toISOString();
    const stateJson = JSON.stringify(initialState);
    if (this.driver === 'postgres') {
      await this.pool.query(
        `INSERT INTO kb_matches (id, title, status, state_json, last_seq, updated_at)
         VALUES ($1, $2, 'live', $3::jsonb, $4, $5)
         ON CONFLICT (id) DO NOTHING`,
        [id, title, stateJson, initialState.lastSeq || 0, now],
      );
    } else {
      this.sqlite.prepare(
        `INSERT OR IGNORE INTO kb_matches (id, title, status, state_json, last_seq, updated_at)
         VALUES (?, ?, 'live', ?, ?, ?)`,
      ).run(id, title, stateJson, initialState.lastSeq || 0, now);
    }
    return this.getMatch(id);
  }

  async getMatch(id) {
    if (this.driver === 'postgres') {
      const { rows } = await this.pool.query('SELECT * FROM kb_matches WHERE id = $1', [id]);
      return this.parseMatchRow(rows[0]);
    }
    const row = this.sqlite.prepare('SELECT * FROM kb_matches WHERE id = ?').get(id);
    return this.parseMatchRow(row);
  }

  async listMatches() {
    if (this.driver === 'postgres') {
      const { rows } = await this.pool.query('SELECT * FROM kb_matches ORDER BY id ASC');
      return rows.map((r) => this.parseMatchRow(r));
    }
    return this.sqlite.prepare('SELECT * FROM kb_matches ORDER BY id ASC').all().map((r) => this.parseMatchRow(r));
  }

  // ---- Balls ----
  parseBallRow(row) {
    const data = typeof row.data_json === 'string' ? JSON.parse(row.data_json) : row.data_json;
    return {
      ...data,
      commentary: row.commentary ?? data.commentary,
      commentarySource: row.commentary_source ?? data.commentarySource ?? 'template',
    };
  }

  async recordBall(matchId, ball, nextState) {
    const now = new Date().toISOString();
    const ballJson = JSON.stringify(ball);
    const stateJson = JSON.stringify(nextState);
    if (this.driver === 'postgres') {
      const client = await this.pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          `INSERT INTO kb_balls (match_id, seq, innings, over_no, runs, commentary, commentary_source, data_json, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9)`,
          [matchId, ball.seq, ball.innings, ball.over, ball.runs, ball.commentary, ball.commentarySource || 'template', ballJson, now],
        );
        await client.query(
          `UPDATE kb_matches SET state_json = $1::jsonb, last_seq = $2, updated_at = $3 WHERE id = $4`,
          [stateJson, ball.seq, now, matchId],
        );
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
      return;
    }
    this.sqlite.exec('BEGIN');
    try {
      this.sqlite.prepare(
        `INSERT INTO kb_balls (match_id, seq, innings, over_no, runs, commentary, commentary_source, data_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(matchId, ball.seq, ball.innings, ball.over, ball.runs, ball.commentary, ball.commentarySource || 'template', ballJson, now);
      this.sqlite.prepare(
        `UPDATE kb_matches SET state_json = ?, last_seq = ?, updated_at = ? WHERE id = ?`,
      ).run(stateJson, ball.seq, now, matchId);
      this.sqlite.exec('COMMIT');
    } catch (err) {
      this.sqlite.exec('ROLLBACK');
      throw err;
    }
  }

  async getBallsSince(matchId, since = 0, limit = 5000) {
    const safeSince = Math.max(0, Math.floor(Number(since) || 0));
    const safeLimit = Math.min(Math.max(1, Number(limit) || 5000), 5000);
    if (this.driver === 'postgres') {
      const { rows } = await this.pool.query(
        `SELECT commentary, commentary_source, data_json
         FROM kb_balls
         WHERE match_id = $1 AND seq > $2
         ORDER BY seq ASC
         LIMIT $3`,
        [matchId, safeSince, safeLimit],
      );
      return rows.map((r) => this.parseBallRow(r));
    }
    const rows = this.sqlite.prepare(
      `SELECT commentary, commentary_source, data_json
       FROM kb_balls
       WHERE match_id = ? AND seq > ?
       ORDER BY seq ASC
       LIMIT ?`,
    ).all(matchId, safeSince, safeLimit);
    return rows.map((r) => this.parseBallRow(r));
  }

  async getRecentBalls(matchId, limit = 40) {
    const safeLimit = Math.min(Math.max(1, Number(limit) || 40), 500);
    if (this.driver === 'postgres') {
      const { rows } = await this.pool.query(
        `SELECT commentary, commentary_source, data_json
         FROM kb_balls
         WHERE match_id = $1
         ORDER BY seq DESC
         LIMIT $2`,
        [matchId, safeLimit],
      );
      return rows.map((r) => this.parseBallRow(r)).reverse();
    }
    const rows = this.sqlite.prepare(
      `SELECT commentary, commentary_source, data_json
       FROM kb_balls
       WHERE match_id = ?
       ORDER BY seq DESC
       LIMIT ?`,
    ).all(matchId, safeLimit);
    return rows.map((r) => this.parseBallRow(r)).reverse();
  }

  async getBallsByInnings(matchId, innings) {
    if (this.driver === 'postgres') {
      const { rows } = await this.pool.query(
        `SELECT commentary, commentary_source, data_json
         FROM kb_balls
         WHERE match_id = $1 AND innings = $2
         ORDER BY seq ASC`,
        [matchId, innings],
      );
      return rows.map((r) => this.parseBallRow(r));
    }
    const rows = this.sqlite.prepare(
      `SELECT commentary, commentary_source, data_json
       FROM kb_balls
       WHERE match_id = ? AND innings = ?
       ORDER BY seq ASC`,
    ).all(matchId, innings);
    return rows.map((r) => this.parseBallRow(r));
  }

  async updateBallCommentary(matchId, seq, commentary, source = 'ai') {
    if (this.driver === 'postgres') {
      await this.pool.query(
        `UPDATE kb_balls
         SET commentary = $1,
             commentary_source = $2,
             data_json = jsonb_set(jsonb_set(data_json, '{commentary}', to_jsonb($1::text)), '{commentarySource}', to_jsonb($2::text))
         WHERE match_id = $3 AND seq = $4`,
        [commentary, source, matchId, seq],
      );
      return;
    }
    const row = this.sqlite.prepare('SELECT data_json FROM kb_balls WHERE match_id = ? AND seq = ?').get(matchId, seq);
    if (!row) return;
    const data = JSON.parse(row.data_json);
    data.commentary = commentary;
    data.commentarySource = source;
    this.sqlite.prepare(
      'UPDATE kb_balls SET commentary = ?, commentary_source = ?, data_json = ? WHERE match_id = ? AND seq = ?',
    ).run(commentary, source, JSON.stringify(data), matchId, seq);
  }

  async getOverRuns(matchId, innings, overNo) {
    if (this.driver === 'postgres') {
      const { rows } = await this.pool.query(
        `SELECT COALESCE(SUM(runs), 0)::int AS total_runs
         FROM kb_balls
         WHERE match_id = $1 AND innings = $2 AND over_no = $3`,
        [matchId, innings, overNo],
      );
      return Number(rows[0]?.total_runs || 0);
    }
    const row = this.sqlite.prepare(
      `SELECT COALESCE(SUM(runs), 0) AS total_runs
       FROM kb_balls
       WHERE match_id = ? AND innings = ? AND over_no = ?`,
    ).get(matchId, innings, overNo);
    return Number(row?.total_runs || 0);
  }

  async pruneOldBalls(matchId, currentInnings, keepCount = 2000, keepChat = 500) {
    const row = this.driver === 'postgres'
      ? (await this.pool.query('SELECT MAX(seq) AS max_seq FROM kb_balls WHERE match_id = $1', [matchId])).rows[0]
      : this.sqlite.prepare('SELECT MAX(seq) AS max_seq FROM kb_balls WHERE match_id = ?').get(matchId);
    const maxSeq = Number(row?.max_seq || 0);
    const cutoff = maxSeq - keepCount;
    let deletedBalls = 0;
    if (cutoff > 0) {
      if (this.driver === 'postgres') {
        // Never delete balls from current innings OR any over with pending predictions
        const res = await this.pool.query(
          `DELETE FROM kb_balls b
           WHERE b.match_id = $1
             AND b.seq <= $2
             AND b.innings < $3
             AND NOT EXISTS (
               SELECT 1 FROM kb_predictions p
               WHERE p.match_id = b.match_id
                 AND p.innings = b.innings
                 AND p.over_no = b.over_no
                 AND p.status = 'pending'
             )`,
          [matchId, cutoff, currentInnings],
        );
        deletedBalls = Number(res.rowCount || 0);
      } else {
        const res = this.sqlite.prepare(
          `DELETE FROM kb_balls
           WHERE match_id = ?
             AND seq <= ?
             AND innings < ?
             AND NOT EXISTS (
               SELECT 1 FROM kb_predictions p
               WHERE p.match_id = kb_balls.match_id
                 AND p.innings = kb_balls.innings
                 AND p.over_no = kb_balls.over_no
                 AND p.status = 'pending'
             )`,
        ).run(matchId, cutoff, currentInnings);
        deletedBalls = Number(res.changes || 0);
      }
    }

    // Keep chat bounded and remove expired sessions
    if (this.driver === 'postgres') {
      await this.pool.query(
        `DELETE FROM kb_chat_messages
         WHERE match_id = $1
           AND id NOT IN (
             SELECT id FROM kb_chat_messages WHERE match_id = $1 ORDER BY id DESC LIMIT $2
           )`,
        [matchId, keepChat],
      );
      await this.pool.query('DELETE FROM kb_sessions WHERE expires_at <= NOW()');
    } else {
      this.sqlite.prepare(
        `DELETE FROM kb_chat_messages
         WHERE match_id = ?
           AND id NOT IN (
             SELECT id FROM kb_chat_messages WHERE match_id = ? ORDER BY id DESC LIMIT ?
           )`,
      ).run(matchId, matchId, keepChat);
      this.sqlite.prepare('DELETE FROM kb_sessions WHERE expires_at <= ?').run(new Date().toISOString());
    }
    return deletedBalls;
  }

  // ---- Predictions ----
  formatPrediction(row) {
    if (!row) return null;
    return {
      id: Number(row.id),
      matchId: row.match_id,
      userId: Number(row.user_id),
      innings: Number(row.innings),
      over: Number(row.over_no),
      bucket: row.bucket,
      actualRuns: row.actual_runs === null || row.actual_runs === undefined ? null : Number(row.actual_runs),
      actualBucket: row.actual_bucket || null,
      points: Number(row.points || 0),
      status: row.status,
      createdAt: row.created_at,
      settledAt: row.settled_at || null,
    };
  }

  async createPrediction({ matchId, userId, innings, over, bucket }) {
    const now = new Date().toISOString();
    if (this.driver === 'postgres') {
      const { rows } = await this.pool.query(
        `INSERT INTO kb_predictions (match_id, user_id, innings, over_no, bucket, status, created_at)
         VALUES ($1, $2, $3, $4, $5, 'pending', $6)
         RETURNING *`,
        [matchId, userId, innings, over, bucket, now],
      );
      return this.formatPrediction(rows[0]);
    }
    const info = this.sqlite.prepare(
      `INSERT INTO kb_predictions (match_id, user_id, innings, over_no, bucket, status, created_at)
       VALUES (?, ?, ?, ?, ?, 'pending', ?)`,
    ).run(matchId, userId, innings, over, bucket, now);
    const row = this.sqlite.prepare('SELECT * FROM kb_predictions WHERE id = ?').get(Number(info.lastInsertRowid));
    return this.formatPrediction(row);
  }

  async settleOverPredictions(matchId, innings, overNo, actualRuns) {
    const now = new Date().toISOString();
    let pending = [];
    if (this.driver === 'postgres') {
      const { rows } = await this.pool.query(
        `SELECT * FROM kb_predictions
         WHERE match_id = $1 AND innings = $2 AND over_no = $3 AND status = 'pending'`,
        [matchId, innings, overNo],
      );
      pending = rows;
      for (const p of pending) {
        const { actualBucket, points } = scorePrediction(p.bucket, actualRuns);
        await this.pool.query(
          `UPDATE kb_predictions
           SET actual_runs = $1, actual_bucket = $2, points = $3, status = 'settled', settled_at = $4
           WHERE id = $5`,
          [actualRuns, actualBucket, points, now, p.id],
        );
      }
      return pending.length;
    }
    pending = this.sqlite.prepare(
      `SELECT * FROM kb_predictions
       WHERE match_id = ? AND innings = ? AND over_no = ? AND status = 'pending'`,
    ).all(matchId, innings, overNo);
    const upd = this.sqlite.prepare(
      `UPDATE kb_predictions
       SET actual_runs = ?, actual_bucket = ?, points = ?, status = 'settled', settled_at = ?
       WHERE id = ?`,
    );
    for (const p of pending) {
      const { actualBucket, points } = scorePrediction(p.bucket, actualRuns);
      upd.run(actualRuns, actualBucket, points, now, p.id);
    }
    return pending.length;
  }

  async getUserPredictions(matchId, userId, limit = 30) {
    const safeLimit = Math.min(Math.max(1, Number(limit) || 30), 100);
    if (this.driver === 'postgres') {
      const { rows } = await this.pool.query(
        `SELECT * FROM kb_predictions
         WHERE match_id = $1 AND user_id = $2
         ORDER BY innings DESC, over_no DESC
         LIMIT $3`,
        [matchId, userId, safeLimit],
      );
      return rows.map((r) => this.formatPrediction(r));
    }
    const rows = this.sqlite.prepare(
      `SELECT * FROM kb_predictions
       WHERE match_id = ? AND user_id = ?
       ORDER BY innings DESC, over_no DESC
       LIMIT ?`,
    ).all(matchId, userId, safeLimit);
    return rows.map((r) => this.formatPrediction(r));
  }

  async getUserStats(matchId, userId) {
    if (this.driver === 'postgres') {
      const { rows } = await this.pool.query(
        `SELECT
           COALESCE(SUM(points), 0)::int AS points,
           COUNT(*) FILTER (WHERE status = 'settled' AND points = 10)::int AS exact,
           COUNT(*) FILTER (WHERE status = 'settled' AND points = 3)::int AS close,
           COUNT(*)::int AS total,
           COUNT(*) FILTER (WHERE status = 'settled')::int AS settled
         FROM kb_predictions
         WHERE match_id = $1 AND user_id = $2`,
        [matchId, userId],
      );
      return rows[0];
    }
    const row = this.sqlite.prepare(
      `SELECT
         COALESCE(SUM(points), 0) AS points,
         SUM(CASE WHEN status = 'settled' AND points = 10 THEN 1 ELSE 0 END) AS exact,
         SUM(CASE WHEN status = 'settled' AND points = 3 THEN 1 ELSE 0 END) AS close,
         COUNT(*) AS total,
         SUM(CASE WHEN status = 'settled' THEN 1 ELSE 0 END) AS settled
       FROM kb_predictions
       WHERE match_id = ? AND user_id = ?`,
    ).get(matchId, userId);
    return {
      points: Number(row?.points || 0),
      exact: Number(row?.exact || 0),
      close: Number(row?.close || 0),
      total: Number(row?.total || 0),
      settled: Number(row?.settled || 0),
    };
  }

  async getLeaderboard(matchId, limit = 20) {
    const safeLimit = Math.min(Math.max(1, Number(limit) || 20), 100);
    let rows;
    if (this.driver === 'postgres') {
      const res = await this.pool.query(
        `SELECT
           u.id AS user_id,
           u.name,
           COALESCE(SUM(p.points), 0)::int AS points,
           COUNT(p.id) FILTER (WHERE p.status = 'settled' AND p.points = 10)::int AS exact,
           COUNT(p.id) FILTER (WHERE p.status = 'settled' AND p.points = 3)::int AS close,
           COUNT(p.id)::int AS total
         FROM kb_predictions p
         JOIN kb_users u ON u.id = p.user_id
         WHERE p.match_id = $1
         GROUP BY u.id, u.name
         ORDER BY points DESC, exact DESC, u.name ASC
         LIMIT $2`,
        [matchId, safeLimit],
      );
      rows = res.rows;
    } else {
      rows = this.sqlite.prepare(
        `SELECT
           u.id AS user_id,
           u.name,
           COALESCE(SUM(p.points), 0) AS points,
           SUM(CASE WHEN p.status = 'settled' AND p.points = 10 THEN 1 ELSE 0 END) AS exact,
           SUM(CASE WHEN p.status = 'settled' AND p.points = 3 THEN 1 ELSE 0 END) AS close,
           COUNT(p.id) AS total
         FROM kb_predictions p
         JOIN kb_users u ON u.id = p.user_id
         WHERE p.match_id = ?
         GROUP BY u.id, u.name
         ORDER BY points DESC, exact DESC, u.name ASC
         LIMIT ?`,
      ).all(matchId, safeLimit);
    }
    return rows.map((r, idx) => ({
      rank: idx + 1,
      userId: Number(r.user_id),
      name: r.name,
      points: Number(r.points || 0),
      exact: Number(r.exact || 0),
      close: Number(r.close || 0),
      total: Number(r.total || 0),
    }));
  }

  // ---- Chat ----
  async insertChatMessage({ matchId, userId, userName, text }) {
    const now = new Date().toISOString();
    if (this.driver === 'postgres') {
      const { rows } = await this.pool.query(
        `INSERT INTO kb_chat_messages (match_id, user_id, user_name, text, created_at)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING id, match_id, user_id, user_name, text, created_at`,
        [matchId, userId, userName, text, now],
      );
      const r = rows[0];
      return {
        id: Number(r.id),
        matchId: r.match_id,
        userId: Number(r.user_id),
        name: r.user_name,
        text: r.text,
        createdAt: r.created_at,
      };
    }
    const info = this.sqlite.prepare(
      `INSERT INTO kb_chat_messages (match_id, user_id, user_name, text, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(matchId, userId, userName, text, now);
    return {
      id: Number(info.lastInsertRowid),
      matchId,
      userId: Number(userId),
      name: userName,
      text,
      createdAt: now,
    };
  }

  async getRecentChat(matchId, limit = 50) {
    const safeLimit = Math.min(Math.max(1, Number(limit) || 50), 200);
    if (this.driver === 'postgres') {
      const { rows } = await this.pool.query(
        `SELECT id, match_id, user_id, user_name, text, created_at
         FROM kb_chat_messages
         WHERE match_id = $1
         ORDER BY id DESC
         LIMIT $2`,
        [matchId, safeLimit],
      );
      return rows.reverse().map((r) => ({
        id: Number(r.id),
        matchId: r.match_id,
        userId: Number(r.user_id),
        name: r.user_name,
        text: r.text,
        createdAt: r.created_at,
      }));
    }
    const rows = this.sqlite.prepare(
      `SELECT id, match_id, user_id, user_name, text, created_at
       FROM kb_chat_messages
       WHERE match_id = ?
       ORDER BY id DESC
       LIMIT ?`,
    ).all(matchId, safeLimit);
    return rows.reverse().map((r) => ({
      id: Number(r.id),
      matchId: r.match_id,
      userId: Number(r.user_id),
      name: r.user_name,
      text: r.text,
      createdAt: r.created_at,
    }));
  }
}

module.exports = { Database };
