'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { WebSocket } = require('ws');
const { createApp } = require('../src/app');

async function startTestServer() {
  const instance = createApp({
    databaseUrl: '',
    dbFile: ':memory:',
    autoStartSimulator: false,
    enableAiCommentary: false,
    adminEmail: 'admin@test.local',
    adminPassword: 'AdminStrongPassword123!',
  });
  const port = await instance.start(0);
  const baseUrl = `http://127.0.0.1:${port}`;
  const wsBase = `ws://127.0.0.1:${port}`;
  return { instance, baseUrl, wsBase };
}

async function req(baseUrl, path, { method = 'GET', token, body } = {}) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

function collectWs(url, expectedCount, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const messages = [];
    const timer = setTimeout(() => {
      ws.close();
      resolve({ ws: null, messages });
    }, timeoutMs);
    ws.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'ball') {
        messages.push(msg);
        if (messages.length >= expectedCount) {
          clearTimeout(timer);
          resolve({ ws, messages });
        }
      }
    });
  });
}

test('full BRIEF.md contract test (auth, roles, balls, WS replay, predictions, chat, ask)', async () => {
  const { instance, baseUrl, wsBase } = await startTestServer();
  try {
    // 1. Health
    const health = await req(baseUrl, '/api/health');
    assert.equal(health.status, 200);
    assert.equal(health.data.status, 'ok');

    // 2. Signup (attempt role escalation -> must stay fan)
    const signup = await req(baseUrl, '/api/auth/signup', {
      method: 'POST',
      body: { email: 'fan1@test.local', password: 'password123', name: 'Fan One', role: 'admin' },
    });
    assert.equal(signup.status, 201);
    assert.ok(signup.data.token);
    assert.equal(signup.data.user.role, 'fan');
    const fan1Token = signup.data.token;

    // Duplicate email rejected
    const dup = await req(baseUrl, '/api/auth/signup', {
      method: 'POST',
      body: { email: 'fan1@test.local', password: 'password123', name: 'Fan Dup' },
    });
    assert.equal(dup.status, 409);

    // Second fan for leaderboard test
    const fan2 = await req(baseUrl, '/api/auth/signup', {
      method: 'POST',
      body: { email: 'fan2@test.local', password: 'password123', name: 'Fan Two' },
    });
    assert.equal(fan2.status, 201);
    const fan2Token = fan2.data.token;

    // Third fan for 0-point comparison
    const fan3 = await req(baseUrl, '/api/auth/signup', {
      method: 'POST',
      body: { email: 'fan3@test.local', password: 'password123', name: 'Fan Three' },
    });
    assert.equal(fan3.status, 201);
    const fan3Token = fan3.data.token;

    // Admin login
    const adminLogin = await req(baseUrl, '/api/auth/login', {
      method: 'POST',
      body: { email: 'admin@test.local', password: 'AdminStrongPassword123!' },
    });
    assert.equal(adminLogin.status, 200);
    assert.equal(adminLogin.data.user.role, 'admin');
    const adminToken = adminLogin.data.token;

    // 3. Matches & balls
    const matches = await req(baseUrl, '/api/matches');
    assert.equal(matches.status, 200);
    assert.ok(matches.data.matches.some((m) => m.id === 'demo'));

    // 4. Admin-only simulate enforcement
    assert.equal((await req(baseUrl, '/api/matches/demo/simulate', { method: 'POST' })).status, 401);
    assert.equal((await req(baseUrl, '/api/matches/demo/simulate', { method: 'POST', token: fan1Token })).status, 403);

    // 5. Over-bucket predictions (predict Over 2 BEFORE Over 2 starts)
    // Currently Over 1 has 1 ball (seeded on startup) -> Over 1 is locked!
    const lockedPick = await req(baseUrl, '/api/matches/demo/predictions', {
      method: 'POST',
      token: fan1Token,
      body: { innings: 1, over: 1, bucket: '6-10' },
    });
    assert.equal(lockedPick.status, 409);

    // Invalid bucket -> 400
    const badBucket = await req(baseUrl, '/api/matches/demo/predictions', {
      method: 'POST',
      token: fan1Token,
      body: { innings: 1, over: 2, bucket: '99+' },
    });
    assert.equal(badBucket.status, 400);

    // Valid picks for Over 2: fan1=0-5 (exact when 4 runs), fan2=6-10 (adjacent=3), fan3=11+ (wrong=0)
    const p1 = await req(baseUrl, '/api/matches/demo/predictions', {
      method: 'POST',
      token: fan1Token,
      body: { innings: 1, over: 2, bucket: '0-5' },
    });
    assert.equal(p1.status, 201);

    // Double prediction for same over -> 409
    const p1Dup = await req(baseUrl, '/api/matches/demo/predictions', {
      method: 'POST',
      token: fan1Token,
      body: { innings: 1, over: 2, bucket: '6-10' },
    });
    assert.equal(p1Dup.status, 409);

    assert.equal((await req(baseUrl, '/api/matches/demo/predictions', {
      method: 'POST',
      token: fan2Token,
      body: { innings: 1, over: 2, bucket: '6-10' },
    })).status, 201);

    assert.equal((await req(baseUrl, '/api/matches/demo/predictions', {
      method: 'POST',
      token: fan3Token,
      body: { innings: 1, over: 2, bucket: '11+' },
    })).status, 201);

    // Finish Over 1 (5 more legal balls)
    const sim1 = await req(baseUrl, '/api/matches/demo/simulate', {
      method: 'POST',
      token: adminToken,
      body: { count: 5, outcome: '1' },
    });
    assert.equal(sim1.status, 200);
    assert.equal(sim1.data.match.currentOver, 2);

    // Bowl Over 2: total = 4 runs (bucket 0-5)
    assert.equal((await req(baseUrl, '/api/matches/demo/simulate', {
      method: 'POST',
      token: adminToken,
      body: { count: 1, outcome: '4' },
    })).status, 200);
    assert.equal((await req(baseUrl, '/api/matches/demo/simulate', {
      method: 'POST',
      token: adminToken,
      body: { count: 5, outcome: '0' },
    })).status, 200);

    // Verify leaderboard scoring: fan1=10, fan2=3, fan3=0
    const lb = await req(baseUrl, '/api/matches/demo/leaderboard');
    assert.equal(lb.status, 200);
    assert.equal(lb.data.leaderboard[0].name, 'Fan One');
    assert.equal(lb.data.leaderboard[0].points, 10);
    assert.equal(lb.data.leaderboard[1].name, 'Fan Two');
    assert.equal(lb.data.leaderboard[1].points, 3);
    assert.equal(lb.data.leaderboard[2].name, 'Fan Three');
    assert.equal(lb.data.leaderboard[2].points, 0);

    // 6. Balls since replay API
    const since5 = await req(baseUrl, '/api/matches/demo/balls?since=5');
    assert.equal(since5.status, 200);
    assert.ok(since5.data.balls.length >= 7);
    assert.equal(since5.data.balls[0].seq, 6);
    for (let i = 1; i < since5.data.balls.length; i++) {
      assert.ok(since5.data.balls[i].seq > since5.data.balls[i - 1].seq);
    }

    // 7. WebSocket reconnect replay (since=8) BEFORE live ball
    const lastBefore = since5.data.balls.at(-1).seq; // 12
    const expectedReplayCount = lastBefore - 8;
    const { ws, messages } = await collectWs(`${wsBase}/ws?matchId=demo&since=8`, expectedReplayCount);
    assert.ok(ws);
    assert.deepEqual(messages.map((m) => m.seq), [9, 10, 11, 12]);
    assert.ok(messages.every((m) => m.type === 'ball'));

    // Now trigger live ball 13 and confirm top-level type & seq
    const livePromise = new Promise((resolve) => {
      ws.on('message', (raw) => {
        const m = JSON.parse(raw.toString());
        if (m.type === 'ball' && m.seq === 13) resolve(m);
      });
    });
    await req(baseUrl, '/api/matches/demo/simulate', {
      method: 'POST',
      token: adminToken,
      body: { count: 1, outcome: '6' },
    });
    const liveBall = await livePromise;
    assert.equal(liveBall.type, 'ball');
    assert.equal(liveBall.seq, 13);
    ws.close();

    // 8. Chat moderation (422) + rate limit (5 per 10s -> 6th is 429)
    const badChat = await req(baseUrl, '/api/matches/demo/chat', {
      method: 'POST',
      token: fan1Token,
      body: { text: 'You are an idiot!' },
    });
    assert.equal(badChat.status, 422);

    for (let i = 1; i <= 5; i++) {
      const okChat = await req(baseUrl, '/api/matches/demo/chat', {
        method: 'POST',
        token: fan2Token,
        body: { text: `Cheer number ${i}!` },
      });
      assert.equal(okChat.status, 201);
    }
    const sixth = await req(baseUrl, '/api/matches/demo/chat', {
      method: 'POST',
      token: fan2Token,
      body: { text: 'One too fast!' },
    });
    assert.equal(sixth.status, 429);

    // 9. Ask the match (grounded facts + refusal)
    const askTop = await req(baseUrl, '/api/matches/demo/ask', {
      method: 'POST',
      token: fan1Token,
      body: { question: 'Who is the top scorer?' },
    });
    assert.equal(askTop.status, 200);
    assert.equal(askTop.data.refused, false);
    assert.ok(askTop.data.answer.length > 10);

    const askWeather = await req(baseUrl, '/api/matches/demo/ask', {
      method: 'POST',
      token: fan1Token,
      body: { question: 'What is the weather at the stadium?' },
    });
    assert.equal(askWeather.status, 200);
    assert.equal(askWeather.data.refused, true);

    // 10. Logout invalidates token
    assert.equal((await req(baseUrl, '/api/auth/logout', { method: 'POST', token: fan1Token })).status, 200);
    assert.equal((await req(baseUrl, '/api/auth/me', { token: fan1Token })).status, 401);
  } finally {
    await instance.close();
  }
});
