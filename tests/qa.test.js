'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createInitialState, stepMatch, buildPublicMatch } = require('../src/engine');
const { answerFromFacts, REFUSAL_MESSAGE } = require('../src/qa');
const { ruleModerate, containsOnlyAllowedNumbers, getProvider, callLLM, generateBatchCommentary } = require('../src/llm');

function sampleMatch() {
  let s = createInitialState();
  const outcomes = ['4', '6', '1', 'W', '2', '4', '0', 'Wd'];
  const balls = [];
  for (const o of outcomes) {
    const r = stepMatch(s, 'demo', o);
    balls.push(r.ball);
    s = r.nextState;
  }
  return {
    matchState: buildPublicMatch({ id: 'demo', title: 'Demo', status: 'live' }, s),
    balls,
    leaderboard: [{ rank: 1, name: 'Aanya', points: 23, exact: 2, close: 1, total: 3 }],
  };
}

test('answerFromFacts answers top scorer, run rate, wickets, boundaries, extras, and leaderboard', () => {
  const ctx = sampleMatch();

  const top = answerFromFacts('Who is the top scorer?', ctx);
  assert.equal(top.source, 'facts');
  assert.equal(top.refused, false);
  assert.match(top.answer, /Aarav Kulkarni/);
  assert.match(top.answer, /11 runs/);

  const crr = answerFromFacts('What is the current run rate?', ctx);
  assert.equal(crr.refused, false);
  assert.match(crr.answer, /18\/1/);

  const bowl = answerFromFacts('Who is the best bowler?', ctx);
  assert.equal(bowl.refused, false);
  assert.match(bowl.answer, /1 wicket/);

  const sixes = answerFromFacts('How many sixes?', ctx);
  assert.match(sixes.answer, /1 six/);

  const extras = answerFromFacts('How many extras?', ctx);
  assert.match(extras.answer, /1 wide/);

  const leader = answerFromFacts('Who leads the leaderboard?', ctx);
  assert.match(leader.answer, /Aanya/);
  assert.match(leader.answer, /23 points/);

  // Ensure "based on strike rate" does NOT falsely match "on strike"
  assert.equal(answerFromFacts('Which batter looks more aggressive based on strike rate?', ctx), null);
});

test('answerFromFacts refuses out-of-scope questions honestly', () => {
  const ctx = sampleMatch();
  const outOfScope = [
    'What is the weather at the stadium?',
    'Who is the umpire today?',
    'Who won the toss?',
    'How fast was that ball in kmph?',
    'Who will win the match?',
    'How many runs did Virat Kohli score?',
    'What is the capital of France?',
  ];
  for (const q of outOfScope) {
    const res = answerFromFacts(q, ctx);
    assert.equal(res.refused, true, `Expected refusal for: ${q}`);
    assert.equal(res.source, 'refusal');
    assert.equal(res.answer, REFUSAL_MESSAGE);
  }
});

test('ruleModerate blocks abuse and allows normal fan cheers', () => {
  assert.equal(ruleModerate('What a six! Go Dynamos!').safe, true);
  assert.equal(ruleModerate('Great bowling spell!').safe, true);
  assert.equal(ruleModerate('You are an idiot').safe, false);
  assert.equal(ruleModerate('f**k this team').safe, false);
  assert.equal(ruleModerate('I will kill you').safe, false);
  assert.equal(ruleModerate('aaaaaaaaaaaaaaa').safe, false);
});

test('containsOnlyAllowedNumbers catches hallucinated stats', () => {
  const allowed = new Set(['18', '1', '4', '6', '1.1', '15.4']);
  assert.equal(containsOnlyAllowedNumbers('Score is 18/1 with a 6 off over 1.1', allowed), true);
  assert.equal(containsOnlyAllowedNumbers('That flew 105 metres into the crowd!', allowed), false);
});

test('Groq defaults to openai/gpt-oss-20b with low reasoning_effort and max_completion_tokens', async () => {
  const prevKey = process.env.GROQ_API_KEY;
  const prevModel = process.env.GROQ_MODEL;
  const prevFetch = global.fetch;
  try {
    process.env.GROQ_API_KEY = 'dummy-test-placeholder';
    delete process.env.GROQ_MODEL;
    assert.deepEqual(getProvider(), { name: 'groq', model: 'openai/gpt-oss-20b' });

    let sentBody = null;
    global.fetch = async (_url, opts) => {
      sentBody = JSON.parse(opts.body);
      return {
        ok: true,
        status: 200,
        json: async () => ({ choices: [{ message: { content: 'ALLOW' } }] }),
      };
    };

    const reply = await callLLM('Test prompt', { maxTokens: 256, kind: 'moderation' });
    assert.equal(reply, 'ALLOW');
    assert.equal(sentBody.model, 'openai/gpt-oss-20b');
    assert.equal(sentBody.reasoning_effort, 'low');
    assert.equal(sentBody.max_completion_tokens, 256);
    assert.equal(sentBody.max_tokens, undefined);

    // Empty content (e.g., if reasoning truncated output) safely returns null
    global.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({ choices: [{ message: { content: '   ', reasoning: 'thinking...' } }] }),
    });
    const emptyReply = await callLLM('Test empty', { maxTokens: 256, kind: 'moderation' });
    assert.equal(emptyReply, null);
  } finally {
    global.fetch = prevFetch;
    if (prevKey === undefined) delete process.env.GROQ_API_KEY;
    else process.env.GROQ_API_KEY = prevKey;
    if (prevModel === undefined) delete process.env.GROQ_MODEL;
    else process.env.GROQ_MODEL = prevModel;
  }
});

test('generateBatchCommentary upgrades multiple balls in one call and drops hallucinated lines per ball', async () => {
  const prevKey = process.env.GROQ_API_KEY;
  const prevFetch = global.fetch;
  try {
    process.env.GROQ_API_KEY = 'dummy-test-placeholder';
    const ctx = sampleMatch();
    const batch = ctx.balls.slice(0, 3);
    let fetchCalls = 0;

    global.fetch = async () => {
      fetchCalls += 1;
      const jsonArray = [
        { seq: batch[0].seq, text: `${batch[0].overLabel}: ${batch[0].batter} drives ${batch[0].bowler} for ${batch[0].runs}!` },
        { seq: batch[1].seq, text: `Monster hit flying 112 metres into the stand!` }, // hallucinated 112 -> must be dropped
        { seq: batch[2].seq, text: `${batch[2].overLabel}: ${batch[2].batter} picks up ${batch[2].runs} off ${batch[2].bowler}.` },
      ];
      return {
        ok: true,
        status: 200,
        json: async () => ({ choices: [{ message: { content: '```json\n' + JSON.stringify(jsonArray) + '\n```' } }] }),
      };
    };

    const result = await generateBatchCommentary(batch);
    assert.equal(fetchCalls, 1);
    assert.equal(result.has(batch[0].seq), true);
    assert.equal(result.has(batch[1].seq), false);
    assert.equal(result.has(batch[2].seq), true);
  } finally {
    global.fetch = prevFetch;
    if (prevKey === undefined) delete process.env.GROQ_API_KEY;
    else process.env.GROQ_API_KEY = prevKey;
  }
});
