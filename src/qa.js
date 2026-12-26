'use strict';

const { computeScorecard } = require('./engine');
const llm = require('./llm');

const REFUSAL_MESSAGE =
  "I can only answer questions using this match's stored ball-by-ball data. That detail isn't recorded in the match data.";

// Questions asking for data that does NOT exist in our stored match state
const OUT_OF_SCOPE_PATTERNS = [
  /\b(weather|rain|temperature|humidity|wind|forecast|cloud)\b/i,
  /\b(stadium|venue|ground|city|country|pitch|surface|dew)\b/i,
  /\b(umpire|referee|commentator|coach|owner|sponsor|ticket|price|broadcast|tv|channel)\b/i,
  /\b(toss|drs|review|hawk[- ]?eye|snicko|ultraedge|speed|kmph|mph|pace\s+in)\b/i,
  /\b(injury|injured|hospital|height|age|salary|net\s+worth|wife|birthday|instagram|twitter)\b/i,
  /\b(who\s+will\s+win|predict|next\s+ball|future|odds|betting|dream11|fantasy)\b/i,
  /\b(world\s+cup|ipl|test\s+match|ashes|odi|virat|kohli|rohit|dhoni|bumrah|sachin|messi|ronaldo)\b/i,
  /\b(capital\s+of|president|prime\s+minister|movie|recipe|code|python|javascript|math|joke)\b/i,
];

function extractNumbers(obj, set = new Set()) {
  if (obj === null || obj === undefined) return set;
  if (typeof obj === 'number' && Number.isFinite(obj)) {
    set.add(String(obj));
    if (Number.isInteger(obj)) set.add(String(obj));
    else set.add(obj.toFixed(1)), set.add(obj.toFixed(2));
    return set;
  }
  if (typeof obj === 'string') {
    for (const m of obj.match(/\d+(?:\.\d+)?/g) || []) set.add(m);
    return set;
  }
  if (Array.isArray(obj)) {
    for (const item of obj) extractNumbers(item, set);
    return set;
  }
  if (typeof obj === 'object') {
    for (const val of Object.values(obj)) extractNumbers(val, set);
  }
  return set;
}

function findPlayerByName(list, qLower) {
  let best = null;
  for (const p of list) {
    const full = p.name.toLowerCase();
    const parts = full.split(/\s+/);
    if (qLower.includes(full) || parts.some((part) => part.length >= 4 && new RegExp(`\\b${part}\\b`, 'i').test(qLower))) {
      best = p;
      break;
    }
  }
  return best;
}

function answerFromFacts(question, { matchState, balls, leaderboard = [] }) {
  const q = String(question || '').trim();
  const qLower = q.toLowerCase();

  if (!q) {
    return { answer: 'Please ask a question about the current match.', source: 'refusal', refused: true };
  }

  // Hard refusal for clearly out-of-scope questions
  for (const rx of OUT_OF_SCOPE_PATTERNS) {
    if (rx.test(qLower)) {
      return { answer: REFUSAL_MESSAGE, source: 'refusal', refused: true };
    }
  }

  if (!balls || balls.length === 0) {
    return {
      answer: 'No deliveries have been bowled yet in this match, so there are no stats to report.',
      source: 'facts',
      refused: false,
    };
  }

  const card = computeScorecard(balls, matchState?.innings);
  const scoreStr = `${card.runs}/${card.wickets}`;
  const oversStr = card.overs;

  // 1. Leaderboard / prediction questions
  if (/\b(leaderboard|top\s+predictor|most\s+points|leading\s+fan)\b/i.test(qLower)) {
    if (!leaderboard.length) {
      return { answer: 'No fans are on the leaderboard yet.', source: 'facts', refused: false };
    }
    const top = leaderboard[0];
    return {
      answer: `${top.name} leads the leaderboard with ${top.points} points (${top.exact} exact over prediction${top.exact === 1 ? '' : 's'}).`,
      source: 'facts',
      refused: false,
    };
  }

  // 2. Specific over query e.g. "over 3", "3rd over", "last over"
  const overMatch = qLower.match(/\bover\s+(\d{1,2})\b/) || qLower.match(/\b(\d{1,2})(?:st|nd|rd|th)\s+over\b/);
  if (overMatch) {
    const reqOver = Number(overMatch[1]);
    const ov = card.oversSummary.find((o) => o.over === reqOver);
    if (!ov) {
      return {
        answer: `Over ${reqOver} has not been bowled yet in the current innings (currently at ${oversStr} overs).`,
        source: 'facts',
        refused: false,
      };
    }
    return {
      answer: `In over ${ov.over}, ${ov.runs} run${ov.runs === 1 ? '' : 's'} and ${ov.wickets} wicket${ov.wickets === 1 ? '' : 's'} fell. Balls: ${ov.balls.join(', ')}.`,
      source: 'facts',
      refused: false,
    };
  }
  if (/\b(last\s+over|previous\s+over)\b/i.test(qLower)) {
    const ov = card.oversSummary[card.oversSummary.length - 1];
    if (ov) {
      return {
        answer: `In over ${ov.over}, ${ov.runs} run${ov.runs === 1 ? '' : 's'} and ${ov.wickets} wicket${ov.wickets === 1 ? '' : 's'} fell. Balls: ${ov.balls.join(', ')}.`,
        source: 'facts',
        refused: false,
      };
    }
  }

  // 3. Top scorer / highest run getter
  if (/\b(top\s+scor\w*|highest\s+scor\w*|most\s+runs|leading\s+batter|leading\s+batsman|best\s+batter|best\s+batsman)\b/i.test(qLower)) {
    const ts = card.topScorer;
    if (!ts) return { answer: 'No batter stats recorded yet.', source: 'facts', refused: false };
    return {
      answer: `Top scorer in the current innings is ${ts.name} with ${ts.runs} run${ts.runs === 1 ? '' : 's'} off ${ts.balls} ball${ts.balls === 1 ? '' : 's'} (${ts.fours} four${ts.fours === 1 ? '' : 's'}, ${ts.sixes} six${ts.sixes === 1 ? '' : 'es'}, SR ${ts.strikeRate}, ${ts.out ? ts.dismissal : 'not out'}).`,
      source: 'facts',
      refused: false,
    };
  }

  // 4. Top wicket-taker / best bowler
  if (/\b(top\s+bowler|best\s+bowler|most\s+wickets|leading\s+wicket\w*|highest\s+wicket\w*|who\s+took\s+the\s+most)\b/i.test(qLower)) {
    const tb = card.topBowler;
    if (!tb) return { answer: 'No bowler stats recorded yet.', source: 'facts', refused: false };
    if (tb.wickets === 0) {
      return {
        answer: `No wickets have fallen yet in the current innings. Most economical bowler so far is ${tb.name} (${tb.runs} runs in ${tb.overs} overs, econ ${tb.economy}).`,
        source: 'facts',
        refused: false,
      };
    }
    return {
      answer: `Top wicket-taker in the current innings is ${tb.name} with ${tb.wickets} wicket${tb.wickets === 1 ? '' : 's'} for ${tb.runs} runs in ${tb.overs} overs (economy ${tb.economy}).`,
      source: 'facts',
      refused: false,
    };
  }

  // 5. Named batter/bowler stats
  const matchedBatter = findPlayerByName(card.batters, qLower);
  const matchedBowler = findPlayerByName(card.bowlers, qLower);
  if (matchedBatter && (!matchedBowler || /\b(run|scor|bat|ball|four|six|strike|out)\b/i.test(qLower))) {
    return {
      answer: `${matchedBatter.name} has ${matchedBatter.runs} run${matchedBatter.runs === 1 ? '' : 's'} off ${matchedBatter.balls} ball${matchedBatter.balls === 1 ? '' : 's'} (${matchedBatter.fours} fours, ${matchedBatter.sixes} sixes, SR ${matchedBatter.strikeRate}, ${matchedBatter.out ? matchedBatter.dismissal : 'not out'}).`,
      source: 'facts',
      refused: false,
    };
  }
  if (matchedBowler) {
    return {
      answer: `${matchedBowler.name} has bowled ${matchedBowler.overs} overs, conceded ${matchedBowler.runs} runs, and taken ${matchedBowler.wickets} wicket${matchedBowler.wickets === 1 ? '' : 's'} (economy ${matchedBowler.economy}, ${matchedBowler.dots} dots).`,
      source: 'facts',
      refused: false,
    };
  }

  // 6. Currently batting / bowling
  if (/\b(who\s+is\s+batting|current\s+batter|at\s+the\s+crease|on\s+strike(?!\s*rate)|striker)\b/i.test(qLower)) {
    const striker = matchState?.striker || card.lastBall?.batter;
    const nonStriker = matchState?.nonStriker || card.lastBall?.nonStriker;
    return {
      answer: `Currently at the crease: ${striker}${nonStriker ? ` and ${nonStriker}` : ''}. Score is ${scoreStr} in ${oversStr} overs.`,
      source: 'facts',
      refused: false,
    };
  }
  if (/\b(who\s+is\s+bowling|current\s+bowler|bowling\s+now)\b/i.test(qLower)) {
    const bowler = matchState?.bowler || card.lastBall?.bowler;
    const bs = card.bowlers.find((b) => b.name === bowler);
    if (bs) {
      return {
        answer: `${bowler} is currently bowling (${bs.overs} overs, ${bs.runs} runs, ${bs.wickets} wicket${bs.wickets === 1 ? '' : 's'}, economy ${bs.economy}).`,
        source: 'facts',
        refused: false,
      };
    }
    return { answer: `${bowler} is currently bowling.`, source: 'facts', refused: false };
  }

  // 7. Fall of wickets / who got out
  if (/\b(who\s+got\s+out|fall\s+of\s+wickets|dismissal\w*|list.*wicket\w*|wicket\w*.*fall\w*)\b/i.test(qLower)) {
    if (card.fallOfWickets.length === 0) {
      return { answer: `No wickets have fallen yet in the current innings (${scoreStr} in ${oversStr} overs).`, source: 'facts', refused: false };
    }
    const list = card.fallOfWickets
      .map((w) => `${w.batter} (${w.dismissal} b ${w.bowler} at ${w.score}, over ${w.overLabel})`)
      .join('; ');
    return { answer: `Wickets fallen (${card.wickets}): ${list}.`, source: 'facts', refused: false };
  }

  // 8. Boundaries / sixes / fours
  if (/\b(how\s+many\s+six\w*|sixes)\b/i.test(qLower)) {
    return { answer: `There ${card.boundaries.sixes === 1 ? 'has been 1 six' : `have been ${card.boundaries.sixes} sixes`} in the current innings.`, source: 'facts', refused: false };
  }
  if (/\b(how\s+many\s+four\w*|fours)\b/i.test(qLower)) {
    return { answer: `There ${card.boundaries.fours === 1 ? 'has been 1 four' : `have been ${card.boundaries.fours} fours`} in the current innings.`, source: 'facts', refused: false };
  }
  if (/\bboundar\w*\b/i.test(qLower)) {
    return {
      answer: `Current innings boundaries: ${card.boundaries.fours} fours and ${card.boundaries.sixes} sixes (${card.boundaries.fours + card.boundaries.sixes} total).`,
      source: 'facts',
      refused: false,
    };
  }

  // 9. Extras / wides / no balls
  if (/\b(extra\w*|wide\w*|no[- ]?ball\w*)\b/i.test(qLower)) {
    return {
      answer: `Extras in the current innings: ${card.extras.total} (${card.extras.wides} wide${card.extras.wides === 1 ? '' : 's'}, ${card.extras.noBalls} no-ball${card.extras.noBalls === 1 ? '' : 's'}).`,
      source: 'facts',
      refused: false,
    };
  }

  // 10. Last ball / recent balls
  if (/\b(last\s+ball|latest\s+ball|previous\s+ball|just\s+happened)\b/i.test(qLower)) {
    return { answer: `Last ball: ${card.lastBall.commentary}`, source: 'facts', refused: false };
  }

  // 11. Run rate / target / overs / score / wickets
  if (/\b(run\s*rate|crr|rpo)\b/i.test(qLower)) {
    return {
      answer: `The current run rate is ${card.runRate} (${scoreStr} in ${oversStr} overs).`,
      source: 'facts',
      refused: false,
    };
  }
  if (/\b(target|need\s+to\s+win|chasing)\b/i.test(qLower)) {
    if (!card.target) {
      return { answer: `This is the first innings, so no target has been set yet (${card.battingTeam}: ${scoreStr} in ${oversStr} overs).`, source: 'facts', refused: false };
    }
    const needed = Math.max(0, card.target - card.runs);
    const ballsLeft = Math.max(0, 120 - card.legalBalls);
    return {
      answer: `Target is ${card.target}. ${card.battingTeam} needs ${needed} more run${needed === 1 ? '' : 's'} from ${ballsLeft} legal ball${ballsLeft === 1 ? '' : 's'}.`,
      source: 'facts',
      refused: false,
    };
  }
  if (/\b(how\s+many\s+wickets|wickets?\s+fallen|wickets?\s+lost)\b/i.test(qLower)) {
    return {
      answer: `${card.wickets} wicket${card.wickets === 1 ? '' : 's'} ${card.wickets === 1 ? 'has' : 'have'} fallen in the current innings (${scoreStr} in ${oversStr} overs).`,
      source: 'facts',
      refused: false,
    };
  }
  if (/\b(score|how\s+many\s+runs|total\s+runs|overs|summary|status|match\s+update)\b/i.test(qLower)) {
    const topPart = card.topScorer ? ` Top scorer: ${card.topScorer.name} (${card.topScorer.runs} off ${card.topScorer.balls}).` : '';
    const bowlPart = card.topBowler && card.topBowler.wickets > 0 ? ` Top bowler: ${card.topBowler.name} (${card.topBowler.wickets}/${card.topBowler.runs}).` : '';
    return {
      answer: `${card.battingTeam} is ${scoreStr} in ${oversStr} overs (CRR ${card.runRate}).${card.target ? ` Target: ${card.target}.` : ''}${topPart}${bowlPart}`,
      source: 'facts',
      refused: false,
    };
  }

  return null; // Let optional grounded LLM try, or refuse cleanly
}

async function askMatch(question, context) {
  const direct = answerFromFacts(question, context);
  if (direct) return direct;

  // Compute strict grounded facts object for optional LLM fallback
  const card = computeScorecard(context.balls || [], context.matchState?.innings);
  if (!llm.isAvailable() || !card.lastBall) {
    return { answer: REFUSAL_MESSAGE, source: 'refusal', refused: true };
  }

  const facts = {
    bat: card.battingTeam,
    bowl: card.bowlingTeam,
    score: `${card.runs}/${card.wickets}`,
    overs: card.overs,
    crr: card.runRate,
    target: card.target,
    extras: card.extras,
    boundaries: card.boundaries,
    topScorer: card.topScorer,
    topBowler: card.topBowler,
    batters: card.batters.map((b) => ({ name: b.name, r: b.runs, b: b.balls, f4: b.fours, f6: b.sixes, sr: b.strikeRate, out: b.out })),
    bowlers: card.bowlers.map((bw) => ({ name: bw.name, o: bw.overs, r: bw.runs, w: bw.wickets, d: bw.dots, econ: bw.economy })),
    recentOvers: card.oversSummary.slice(-4),
    fow: card.fallOfWickets.slice(-6),
  };

  const prompt = [
    'Answer strictly from the JSON match data below in 1-3 concise sentences.',
    'Do not use numbered lists or invent extra counts/numbers; use plain prose with only names and numbers present in Data.',
    'If Data does not contain the answer, reply with EXACTLY: CANNOT_ANSWER',
    `Data: ${JSON.stringify(facts)}`,
    `Question: ${question}`,
  ].join('\n');

  const raw = await llm.callLLM(prompt, { maxTokens: 512, timeoutMs: 6500, kind: 'qa' });
  if (!raw || /CANNOT_ANSWER/i.test(raw)) {
    return { answer: REFUSAL_MESSAGE, source: 'refusal', refused: true };
  }

  // Strict hallucination check: every number in the AI answer MUST appear in the facts JSON
  const allowedNumbers = extractNumbers(facts);
  if (!llm.containsOnlyAllowedNumbers(raw, allowedNumbers)) {
    return { answer: REFUSAL_MESSAGE, source: 'refusal', refused: true };
  }

  return { answer: raw.trim(), source: 'ai', refused: false };
}

module.exports = {
  REFUSAL_MESSAGE,
  answerFromFacts,
  askMatch,
  extractNumbers,
};
