'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  calcRunRate,
  formatOvers,
  runsToBucket,
  scorePrediction,
  isOverLocked,
  createInitialState,
  stepMatch,
  computeScorecard,
} = require('../src/engine');

test('formatOvers counts legal balls only', () => {
  assert.equal(formatOvers(0), '0.0');
  assert.equal(formatOvers(1), '0.1');
  assert.equal(formatOvers(5), '0.5');
  assert.equal(formatOvers(6), '1.0');
  assert.equal(formatOvers(14), '2.2');
});

test('calcRunRate handles zero balls and computes exact rate', () => {
  assert.equal(calcRunRate(0, 0), 0);
  assert.equal(calcRunRate(1, 0), 0);
  assert.equal(calcRunRate(6, 6), 6);
  assert.equal(calcRunRate(9, 6), 9);
  assert.equal(calcRunRate(10, 4), 15);
});

test('runsToBucket and scorePrediction award 10 / 3 / 0', () => {
  assert.equal(runsToBucket(0), '0-5');
  assert.equal(runsToBucket(5), '0-5');
  assert.equal(runsToBucket(6), '6-10');
  assert.equal(runsToBucket(10), '6-10');
  assert.equal(runsToBucket(11), '11+');
  assert.equal(runsToBucket(24), '11+');

  assert.deepEqual(scorePrediction('0-5', 4), { actualBucket: '0-5', points: 10 });
  assert.deepEqual(scorePrediction('6-10', 8), { actualBucket: '6-10', points: 10 });
  assert.deepEqual(scorePrediction('11+', 15), { actualBucket: '11+', points: 10 });

  assert.deepEqual(scorePrediction('0-5', 7), { actualBucket: '6-10', points: 3 });
  assert.deepEqual(scorePrediction('6-10', 3), { actualBucket: '0-5', points: 3 });
  assert.deepEqual(scorePrediction('6-10', 12), { actualBucket: '11+', points: 3 });
  assert.deepEqual(scorePrediction('11+', 9), { actualBucket: '6-10', points: 3 });

  assert.deepEqual(scorePrediction('0-5', 14), { actualBucket: '11+', points: 0 });
  assert.deepEqual(scorePrediction('11+', 2), { actualBucket: '0-5', points: 0 });
});

test('isOverLocked locks started and past overs', () => {
  const s0 = createInitialState();
  assert.equal(isOverLocked(s0, 1, 1).locked, false);
  assert.equal(isOverLocked(s0, 1, 2).locked, false);

  const { nextState: s1 } = stepMatch(s0, 'demo', '1');
  assert.equal(isOverLocked(s1, 1, 1).locked, true);
  assert.equal(isOverLocked(s1, 1, 2).locked, false);
  assert.equal(isOverLocked(s1, 2, 1).locked, false);
});

test('wides and no-balls do not increment legal balls or complete over', () => {
  let s = createInitialState();
  let r = stepMatch(s, 'demo', 'Wd');
  assert.equal(r.ball.isLegal, false);
  assert.equal(r.ball.runs, 1);
  assert.equal(r.ball.legalBalls, 0);
  assert.equal(r.ball.overs, '0.0');
  s = r.nextState;

  r = stepMatch(s, 'demo', 'Nb');
  assert.equal(r.ball.isLegal, false);
  assert.equal(r.ball.teamRuns, 2);
  assert.equal(r.ball.legalBalls, 0);
  assert.equal(r.ball.over, 1);
});

test('completing an over rotates bowler and increments currentOver', () => {
  let s = createInitialState();
  const initialBowler = s.bowlerIdx;
  const balls = [];
  for (let i = 0; i < 6; i++) {
    const r = stepMatch(s, 'demo', '1');
    balls.push(r.ball);
    s = r.nextState;
  }
  assert.equal(balls[5].overCompleted, 1);
  assert.equal(s.currentOver, 2);
  assert.equal(s.overStarted, false);
  assert.notEqual(s.bowlerIdx, initialBowler);
  assert.equal(balls[5].overs, '1.0');
  assert.equal(balls[5].runRate, 6);
});

test('innings transitions cleanly after 10 wickets and keeps seq & innings increasing', () => {
  let s = createInitialState();
  let lastSeq = 0;
  let inningsEnded = false;
  for (let i = 0; i < 10; i++) {
    const r = stepMatch(s, 'demo', 'W');
    assert.ok(r.ball.seq > lastSeq);
    lastSeq = r.ball.seq;
    if (r.ball.inningsEnded) inningsEnded = true;
    s = r.nextState;
  }
  assert.equal(inningsEnded, true);
  assert.equal(s.innings, 2);
  assert.equal(s.lastSeq, 10);
  assert.equal(s.target, 1);
});

test('computeScorecard calculates batter, bowler, extras, and boundaries accurately', () => {
  let s = createInitialState();
  const seq = ['4', '6', 'Wd', '0', 'W', '2', '1'];
  const balls = [];
  for (const out of seq) {
    const r = stepMatch(s, 'demo', out);
    balls.push(r.ball);
    s = r.nextState;
  }
  const card = computeScorecard(balls, 1);
  assert.equal(card.runs, 14);
  assert.equal(card.wickets, 1);
  assert.equal(card.legalBalls, 6);
  assert.equal(card.overs, '1.0');
  assert.equal(card.extras.wides, 1);
  assert.equal(card.boundaries.fours, 1);
  assert.equal(card.boundaries.sixes, 1);
  assert.equal(card.topScorer.runs, 10);
  assert.equal(card.topBowler.wickets, 1);
});
