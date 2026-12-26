'use strict';

// 50-client WebSocket fan-out latency & reconnect replay test.
// Usage:
//   Local isolated server: node tests/ws-load.js
//   Live server (passive observe): node tests/ws-load.js https://your-app.onrender.com

const assert = require('node:assert/strict');
const { WebSocket } = require('ws');
const { createApp } = require('../src/app');

const CLIENT_COUNT = 50;
const TEST_BALLS = 5;

async function connectClient(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

async function runLocal() {
  const instance = createApp({
    databaseUrl: '',
    dbFile: ':memory:',
    autoStartSimulator: false,
    enableAiCommentary: false,
  });
  const port = await instance.start(0);
  const wsUrl = `ws://127.0.0.1:${port}/ws?matchId=demo&since=0`;

  try {
    console.log(`Connecting ${CLIENT_COUNT} WebSocket clients to local server...`);
    const clients = await Promise.all(
      Array.from({ length: CLIENT_COUNT }, async () => {
        const ws = await connectClient(wsUrl);
        const received = new Map(); // seq -> receivedAtMs
        ws.on('message', (raw) => {
          const m = JSON.parse(raw.toString());
          if (m.type === 'ball') {
            if (!received.has(m.seq)) received.set(m.seq, Date.now());
          }
        });
        return { ws, received };
      }),
    );

    // Wait briefly for initial replay of ball 1
    await new Promise((r) => setTimeout(r, 150));

    const latencies = [];
    for (let i = 0; i < TEST_BALLS; i++) {
      const sentAt = Date.now();
      const { ball } = await instance.bowlBall('demo');
      const deadline = sentAt + 1000;
      while (Date.now() < deadline) {
        const allGot = clients.every((c) => c.received.has(ball.seq));
        if (allGot) break;
        await new Promise((r) => setTimeout(r, 5));
      }
      for (const c of clients) {
        assert.ok(c.received.has(ball.seq), `A client missed ball seq=${ball.seq}`);
        const dt = c.received.get(ball.seq) - sentAt;
        latencies.push(dt);
      }
    }

    latencies.sort((a, b) => a - b);
    const p50 = latencies[Math.floor(latencies.length * 0.5)];
    const p95 = latencies[Math.floor(latencies.length * 0.95)];
    const max = latencies[latencies.length - 1];
    console.log(`Fan-out PASS: ${CLIENT_COUNT} clients x ${TEST_BALLS} balls (${latencies.length} deliveries)`);
    console.log(`Latency ms -> p50: ${p50}ms, p95: ${p95}ms, max: ${max}ms`);
    assert.ok(max < 1000, `Expected max latency < 1000ms, got ${max}ms`);

    // Reconnect replay test: disconnect 10 clients at seq=6, bowl 5 more balls, reconnect with since=6
    const dropped = clients.slice(0, 10);
    const lastSeen = 1 + TEST_BALLS; // 6
    dropped.forEach((c) => c.ws.close());
    await new Promise((r) => setTimeout(r, 50));

    const missedSeqs = [];
    for (let i = 0; i < 5; i++) {
      const { ball } = await instance.bowlBall('demo');
      missedSeqs.push(ball.seq);
    }

    await Promise.all(
      dropped.map(
        (c, idx) =>
          new Promise((resolve, reject) => {
            const replayed = [];
            const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?matchId=demo&since=${lastSeen}`);
            const timer = setTimeout(() => reject(new Error(`Client ${idx} replay timed out`)), 3000);
            ws.on('message', (raw) => {
              const m = JSON.parse(raw.toString());
              if (m.type === 'ball') {
                replayed.push(m.seq);
                if (replayed.length === missedSeqs.length) {
                  clearTimeout(timer);
                  assert.deepEqual(replayed, missedSeqs, `Client ${idx} got wrong replay order`);
                  ws.close();
                  resolve();
                }
              }
            });
            ws.on('error', reject);
          }),
      ),
    );
    console.log(`Reconnect replay PASS: 10 dropped clients received exact missed seqs [${missedSeqs.join(', ')}] in order with zero duplicates.`);

    clients.slice(10).forEach((c) => c.ws.close());
  } finally {
    await instance.close();
  }
}

async function runRemote(baseUrl) {
  const clean = baseUrl.replace(/\/+$/, '');
  const wsBase = clean.replace(/^http/i, 'ws');
  const healthRes = await fetch(`${clean}/api/health`);
  assert.equal(healthRes.status, 200, 'Remote health check failed');
  const ballsRes = await fetch(`${clean}/api/matches/demo/balls?since=0`);
  const { balls } = await ballsRes.json();
  const startSeq = balls.length ? balls[balls.length - 1].seq : 0;

  console.log(`Connecting ${CLIENT_COUNT} WS clients to ${clean} (since=${startSeq})...`);
  const receivedMap = new Map();
  let firstBallAt = new Map();

  const sockets = await Promise.all(
    Array.from({ length: CLIENT_COUNT }, async (_, idx) => {
      const ws = await connectClient(`${wsBase}/ws?matchId=demo&since=${startSeq}`);
      const seen = [];
      receivedMap.set(idx, seen);
      ws.on('message', (raw) => {
        const m = JSON.parse(raw.toString());
        if (m.type === 'ball' && m.seq > startSeq) {
          seen.push({ seq: m.seq, t: Date.now() });
          if (!firstBallAt.has(m.seq)) firstBallAt.set(m.seq, Date.now());
        }
      });
      return ws;
    }),
  );

  // Wait up to 12 seconds for 2 live balls
  const deadline = Date.now() + 12_000;
  while (Date.now() < deadline) {
    const done = Array.from(receivedMap.values()).every((arr) => arr.length >= 2);
    if (done) break;
    await new Promise((r) => setTimeout(r, 100));
  }

  let maxSpread = 0;
  for (const [idx, arr] of receivedMap.entries()) {
    assert.ok(arr.length >= 2, `Client ${idx} received only ${arr.length} live balls`);
    for (const item of arr) {
      const spread = item.t - firstBallAt.get(item.seq);
      if (spread > maxSpread) maxSpread = spread;
    }
  }
  sockets.forEach((ws) => ws.close());
  console.log(`Remote 50-client PASS: all 50 clients received >=2 live balls. Max fan-out spread: ${maxSpread}ms`);
  assert.ok(maxSpread < 1000, `Spread exceeded 1000ms: ${maxSpread}ms`);
}

const targetUrl = process.argv[2];
(targetUrl ? runRemote(targetUrl) : runLocal()).catch((err) => {
  console.error('LOAD TEST FAILED:', err);
  process.exit(1);
});
