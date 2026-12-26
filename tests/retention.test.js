'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Database } = require('../src/db');
const { createInitialState, stepMatch } = require('../src/engine');

test('pruneOldBalls keeps current innings and pending prediction overs while deleting old settled balls', async () => {
  const db = new Database({ databaseUrl: '', dbFile: ':memory:' });
  await db.init();
  try {
    const user = await db.createUser({ email: 'p@test.local', name: 'Pruner', password: 'password123', role: 'fan' });
    await db.ensureMatch({ id: 'demo', title: 'Demo', initialState: createInitialState() });

    let state = createInitialState();
    // Bowl 20 balls: force innings 1 to end after 10 wickets (target=1), then 10 dots in innings 2 so it stays in innings 2
    for (let i = 0; i < 20; i++) {
      const outcome = i < 10 ? 'W' : '0';
      const { ball, nextState } = stepMatch(state, 'demo', outcome);
      await db.recordBall('demo', ball, nextState);
      state = nextState;
    }

    // Add a pending prediction on innings 1, over 1 (must NOT be deleted!)
    await db.createPrediction({ matchId: 'demo', userId: user.id, innings: 1, over: 1, bucket: '0-5' });

    // Add 8 chat messages and prune keeping latest 3
    for (let i = 1; i <= 8; i++) {
      await db.insertChatMessage({ matchId: 'demo', userId: user.id, userName: user.name, text: `msg ${i}` });
    }

    // Keep latest 5 balls -> cutoff = 15, innings 1 over 1 (seqs 1..6) is protected, innings 1 over 2 (seqs 7..10) deleted, innings 2 (seqs 11..20) kept
    const deleted = await db.pruneOldBalls('demo', state.innings, 5, 3);
    assert.equal(deleted, 4);

    const remaining = await db.getBallsSince('demo', 0, 100);
    assert.deepEqual(remaining.map((b) => b.seq), [1, 2, 3, 4, 5, 6, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20]);

    const chat = await db.getRecentChat('demo', 50);
    assert.equal(chat.length, 3);
    assert.deepEqual(chat.map((c) => c.text), ['msg 6', 'msg 7', 'msg 8']);
  } finally {
    await db.close();
  }
});
