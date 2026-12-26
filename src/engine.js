'use strict';

const crypto = require('crypto');
const {
  BUCKETS,
  TEAMS,
  OVERS_PER_INNINGS,
  BALLS_PER_OVER,
  MAX_WICKETS,
} = require('./config');

const OUTCOMES = [
  '0', '0', '0', '0',
  '1', '1', '1', '1', '1',
  '2', '2', '2',
  '3',
  '4', '4', '4',
  '6', '6',
  'W',
  'Wd',
  'Nb',
];

const DISMISSALS = ['caught', 'bowled', 'lbw', 'caught behind'];

function calcRunRate(runs, legalBalls) {
  if (!legalBalls || legalBalls <= 0) return 0;
  return Number(((runs * 6) / legalBalls).toFixed(2));
}

function formatOvers(legalBalls) {
  const safe = Math.max(0, Number(legalBalls) || 0);
  return `${Math.floor(safe / BALLS_PER_OVER)}.${safe % BALLS_PER_OVER}`;
}

function runsToBucket(runs) {
  if (runs <= 5) return '0-5';
  if (runs <= 10) return '6-10';
  return '11+';
}

function scorePrediction(predictedBucket, actualRuns) {
  const actualBucket = runsToBucket(actualRuns);
  const pIdx = BUCKETS.indexOf(predictedBucket);
  const aIdx = BUCKETS.indexOf(actualBucket);
  if (pIdx === -1 || aIdx === -1) return { actualBucket, points: 0 };
  const diff = Math.abs(pIdx - aIdx);
  if (diff === 0) return { actualBucket, points: 10 };
  if (diff === 1) return { actualBucket, points: 3 };
  return { actualBucket, points: 0 };
}

function isOverLocked(state, reqInnings, reqOver) {
  if (reqInnings < state.innings) return { locked: true, reason: 'That innings is already complete.' };
  if (reqInnings > state.innings) return { locked: false };
  // Over N starts when legalBalls >= (N - 1) * 6 + 1, OR even if an extra (Wd/Nb) happened inside over N!
  const startedOver = state.overStarted ? state.currentOver : state.currentOver - 1;
  if (reqOver <= startedOver) {
    return { locked: true, reason: `Over ${reqOver} has already started and is locked.` };
  }
  return { locked: false };
}

function createInitialState() {
  return {
    innings: 1,
    cycle: 1,
    battingTeam: 'A',
    bowlingTeam: 'B',
    runs: 0,
    wickets: 0,
    legalBalls: 0,
    currentOver: 1,
    overStarted: false,
    target: null,
    firstInningsRuns: null,
    strikerIdx: 0,
    nonStrikerIdx: 1,
    nextBatterIdx: 2,
    bowlerIdx: 0,
    lastBowlerIdx: -1,
    lastSeq: 0,
    lastEvent: null,
  };
}

function startNextInnings(state) {
  const nextInnings = state.innings + 1;
  const isFirstOfCycle = nextInnings % 2 === 1;
  if (isFirstOfCycle) {
    return {
      innings: nextInnings,
      cycle: Math.ceil(nextInnings / 2),
      battingTeam: 'A',
      bowlingTeam: 'B',
      runs: 0,
      wickets: 0,
      legalBalls: 0,
      currentOver: 1,
      overStarted: false,
      target: null,
      firstInningsRuns: null,
      strikerIdx: 0,
      nonStrikerIdx: 1,
      nextBatterIdx: 2,
      bowlerIdx: 0,
      lastBowlerIdx: -1,
      lastSeq: state.lastSeq,
      lastEvent: `New match started (Cycle ${Math.ceil(nextInnings / 2)})`,
    };
  }
  return {
    innings: nextInnings,
    cycle: Math.ceil(nextInnings / 2),
    battingTeam: state.bowlingTeam,
    bowlingTeam: state.battingTeam,
    runs: 0,
    wickets: 0,
    legalBalls: 0,
    currentOver: 1,
    overStarted: false,
    target: state.runs + 1,
    firstInningsRuns: state.runs,
    strikerIdx: 0,
    nonStrikerIdx: 1,
    nextBatterIdx: 2,
    bowlerIdx: 0,
    lastBowlerIdx: -1,
    lastSeq: state.lastSeq,
    lastEvent: `Innings break complete. Target is ${state.runs + 1}.`,
  };
}

function templateCommentary(ball) {
  const { batter, bowler, outcome, overLabel, dismissal, teamRuns, teamWickets } = ball;
  const score = `${teamRuns}/${teamWickets}`;
  switch (outcome) {
    case '0':
      return `${overLabel} — Dot ball. ${bowler} keeps it tight against ${batter}. Score ${score}.`;
    case '1':
      return `${overLabel} — ${batter} works ${bowler} for a single. Score ${score}.`;
    case '2':
      return `${overLabel} — Good running! ${batter} takes two off ${bowler}. Score ${score}.`;
    case '3':
      return `${overLabel} — Three runs taken by ${batter} off ${bowler}. Score ${score}.`;
    case '4':
      return `${overLabel} — FOUR! ${batter} finds the gap off ${bowler}. Score ${score}.`;
    case '6':
      return `${overLabel} — SIX! ${batter} launches ${bowler} over the rope! Score ${score}.`;
    case 'W':
      return `${overLabel} — WICKET! ${batter} is out (${dismissal}) off ${bowler}. Score ${score}.`;
    case 'Wd':
      return `${overLabel} — Wide bowled by ${bowler}, 1 extra run. Score ${score}.`;
    case 'Nb':
      return `${overLabel} — No ball from ${bowler}, 1 extra run. Score ${score}.`;
    default:
      return `${overLabel} — ${outcome} off ${bowler} by ${batter}. Score ${score}.`;
  }
}

function stepMatch(prevState, matchId, forcedOutcome = null, nowIso = new Date().toISOString()) {
  let s = { ...prevState };
  const batTeam = TEAMS[s.battingTeam];
  const bowlTeam = TEAMS[s.bowlingTeam];

  const outcome = forcedOutcome && ['0', '1', '2', '3', '4', '6', 'W', 'Wd', 'Nb'].includes(forcedOutcome)
    ? forcedOutcome
    : OUTCOMES[crypto.randomInt(OUTCOMES.length)];

  const isWide = outcome === 'Wd';
  const isNoBall = outcome === 'Nb';
  const isExtra = isWide || isNoBall;
  const isLegal = !isExtra;
  const isWicket = outcome === 'W';
  const extraType = isWide ? 'Wd' : isNoBall ? 'Nb' : null;
  const extras = isExtra ? 1 : 0;
  const batterRuns = isExtra || isWicket ? 0 : Number(outcome);
  const runs = batterRuns + extras;

  const overNo = Math.floor(s.legalBalls / BALLS_PER_OVER) + 1;
  const ballInOver = (s.legalBalls % BALLS_PER_OVER) + 1;
  const overLabel = `${overNo - 1}.${ballInOver}`;

  const batter = batTeam.batters[s.strikerIdx] || `Batter ${s.strikerIdx + 1}`;
  const nonStriker = batTeam.batters[s.nonStrikerIdx] || `Batter ${s.nonStrikerIdx + 1}`;
  const bowler = bowlTeam.bowlers[s.bowlerIdx] || `Bowler ${s.bowlerIdx + 1}`;
  const dismissal = isWicket ? DISMISSALS[crypto.randomInt(DISMISSALS.length)] : null;

  const nextRuns = s.runs + runs;
  const nextWickets = s.wickets + (isWicket ? 1 : 0);
  const nextLegalBalls = s.legalBalls + (isLegal ? 1 : 0);
  const seq = (s.lastSeq || 0) + 1;

  const ball = {
    type: 'ball',
    matchId,
    seq,
    innings: s.innings,
    displayInnings: s.innings % 2 === 1 ? 1 : 2,
    cycle: s.cycle,
    battingTeam: batTeam.name,
    battingShort: batTeam.short,
    bowlingTeam: bowlTeam.name,
    bowlingShort: bowlTeam.short,
    over: overNo,
    overNo,
    ballInOver,
    overLabel,
    outcome,
    runs,
    batterRuns,
    extras,
    extraType,
    isLegal,
    isExtra,
    isWicket,
    dismissal,
    batter,
    nonStriker,
    bowler,
    teamRuns: nextRuns,
    teamWickets: nextWickets,
    legalBalls: nextLegalBalls,
    overs: formatOvers(nextLegalBalls),
    runRate: calcRunRate(nextRuns, nextLegalBalls),
    target: s.target,
    timestamp: nowIso,
    inningsEnded: false,
    overCompleted: null,
  };
  ball.commentary = templateCommentary(ball);
  ball.commentarySource = 'template';
  ball.score = {
    innings: s.innings,
    displayInnings: ball.displayInnings,
    runs: nextRuns,
    wickets: nextWickets,
    legalBalls: nextLegalBalls,
    overs: ball.overs,
    runRate: ball.runRate,
    target: s.target,
  };

  // Update state for the next delivery
  s.runs = nextRuns;
  s.wickets = nextWickets;
  s.legalBalls = nextLegalBalls;
  s.lastSeq = seq;
  s.currentOver = overNo;
  s.overStarted = true;

  // Handle wicket -> bring in next batter
  if (isWicket && nextWickets < MAX_WICKETS) {
    s.strikerIdx = s.nextBatterIdx;
    s.nextBatterIdx = Math.min(s.nextBatterIdx + 1, batTeam.batters.length - 1);
  }

  // Rotate strike on odd batter runs
  if (batterRuns === 1 || batterRuns === 3) {
    const tmp = s.strikerIdx;
    s.strikerIdx = s.nonStrikerIdx;
    s.nonStrikerIdx = tmp;
  }

  const reachedTarget = s.target !== null && s.runs >= s.target;
  const allOut = s.wickets >= MAX_WICKETS;
  const oversDone = s.legalBalls >= OVERS_PER_INNINGS * BALLS_PER_OVER;
  const overComplete = isLegal && s.legalBalls % BALLS_PER_OVER === 0;

  let settleTarget = null;

  if (reachedTarget || allOut || oversDone) {
    ball.inningsEnded = true;
    ball.overCompleted = overNo;
    settleTarget = { innings: s.innings, over: overNo };
    const reason = reachedTarget
      ? `${batTeam.name} chased down ${s.target}!`
      : allOut
        ? `${batTeam.name} all out for ${s.runs}.`
        : `End of ${OVERS_PER_INNINGS} overs (${s.runs}/${s.wickets}).`;
    ball.inningsEndReason = reason;
    s = startNextInnings(s);
    s.lastEvent = reason;
  } else if (overComplete) {
    ball.overCompleted = overNo;
    settleTarget = { innings: s.innings, over: overNo };
    // Swap strike at end of over
    const tmp = s.strikerIdx;
    s.strikerIdx = s.nonStrikerIdx;
    s.nonStrikerIdx = tmp;
    // Rotate bowler (never same bowler back-to-back)
    s.lastBowlerIdx = s.bowlerIdx;
    const count = bowlTeam.bowlers.length;
    s.bowlerIdx = (s.bowlerIdx + 1) % count;
    if (s.bowlerIdx === s.lastBowlerIdx) {
      s.bowlerIdx = (s.bowlerIdx + 1) % count;
    }
    s.currentOver = overNo + 1;
    s.overStarted = false;
  }

  return { ball, nextState: s, settleTarget };
}

function buildPublicMatch(matchRow, state) {
  const batTeam = TEAMS[state.battingTeam] || TEAMS.A;
  const bowlTeam = TEAMS[state.bowlingTeam] || TEAMS.B;
  const displayInnings = state.innings % 2 === 1 ? 1 : 2;
  const nextOpenOver = state.overStarted ? state.currentOver + 1 : state.currentOver;
  return {
    id: matchRow.id,
    title: matchRow.title,
    status: matchRow.status || 'live',
    teams: [TEAMS.A.name, TEAMS.B.name],
    teamShorts: [TEAMS.A.short, TEAMS.B.short],
    battingTeam: batTeam.name,
    battingShort: batTeam.short,
    bowlingTeam: bowlTeam.name,
    bowlingShort: bowlTeam.short,
    innings: state.innings,
    displayInnings,
    cycle: state.cycle || Math.ceil(state.innings / 2),
    runs: state.runs,
    wickets: state.wickets,
    legalBalls: state.legalBalls,
    overs: formatOvers(state.legalBalls),
    oversLimit: OVERS_PER_INNINGS,
    runRate: calcRunRate(state.runs, state.legalBalls),
    target: state.target,
    currentOver: state.currentOver,
    overStarted: !!state.overStarted,
    nextOpenOver: nextOpenOver <= OVERS_PER_INNINGS ? nextOpenOver : 1,
    nextOpenInnings: nextOpenOver <= OVERS_PER_INNINGS ? state.innings : state.innings + 1,
    striker: batTeam.batters[state.strikerIdx] || null,
    nonStriker: batTeam.batters[state.nonStrikerIdx] || null,
    bowler: bowlTeam.bowlers[state.bowlerIdx] || null,
    lastSeq: state.lastSeq || 0,
    lastEvent: state.lastEvent || null,
  };
}

function computeScorecard(balls, targetInnings = null) {
  if (!balls || balls.length === 0) {
    return {
      innings: targetInnings || 1,
      battingTeam: null,
      bowlingTeam: null,
      runs: 0,
      wickets: 0,
      legalBalls: 0,
      overs: '0.0',
      runRate: 0,
      target: null,
      extras: { wides: 0, noBalls: 0, total: 0 },
      boundaries: { fours: 0, sixes: 0 },
      batters: [],
      bowlers: [],
      fallOfWickets: [],
      oversSummary: [],
      topScorer: null,
      topBowler: null,
      lastBall: null,
    };
  }

  const innings = targetInnings || balls[balls.length - 1].innings;
  const innBalls = balls.filter((b) => b.innings === innings).sort((a, b) => a.seq - b.seq);
  if (innBalls.length === 0) {
    return computeScorecard([], innings);
  }

  const batterMap = new Map();
  const bowlerMap = new Map();
  const overMap = new Map();
  const fallOfWickets = [];
  let wides = 0;
  let noBalls = 0;
  let fours = 0;
  let sixes = 0;

  const ensureBatter = (name) => {
    if (!batterMap.has(name)) {
      batterMap.set(name, {
        name,
        runs: 0,
        balls: 0,
        fours: 0,
        sixes: 0,
        strikeRate: 0,
        out: false,
        dismissal: 'not out',
      });
    }
    return batterMap.get(name);
  };

  const ensureBowler = (name) => {
    if (!bowlerMap.has(name)) {
      bowlerMap.set(name, {
        name,
        legalBalls: 0,
        overs: '0.0',
        runs: 0,
        wickets: 0,
        dots: 0,
        economy: 0,
      });
    }
    return bowlerMap.get(name);
  };

  for (const b of innBalls) {
    const bat = ensureBatter(b.batter);
    if (b.nonStriker) ensureBatter(b.nonStriker);
    const bowl = ensureBowler(b.bowler);

    if (b.extraType === 'Wd') wides += b.extras || 1;
    if (b.extraType === 'Nb') noBalls += b.extras || 1;

    if (b.extraType !== 'Wd') {
      bat.balls += 1;
    }
    bat.runs += b.batterRuns || 0;
    if (b.outcome === '4') {
      bat.fours += 1;
      fours += 1;
    } else if (b.outcome === '6') {
      bat.sixes += 1;
      sixes += 1;
    }

    if (b.isLegal) bowl.legalBalls += 1;
    bowl.runs += b.runs || 0;
    if (b.outcome === '0') bowl.dots += 1;
    if (b.isWicket) {
      bat.out = true;
      bat.dismissal = `${b.dismissal || 'out'} b ${b.bowler}`;
      bowl.wickets += 1;
      fallOfWickets.push({
        wicketNo: b.teamWickets,
        batter: b.batter,
        bowler: b.bowler,
        dismissal: b.dismissal || 'out',
        score: `${b.teamRuns}/${b.teamWickets}`,
        overLabel: b.overLabel,
        seq: b.seq,
      });
    }

    const overNo = b.over || b.overNo;
    if (!overMap.has(overNo)) {
      overMap.set(overNo, { over: overNo, runs: 0, wickets: 0, balls: [] });
    }
    const ov = overMap.get(overNo);
    ov.runs += b.runs || 0;
    if (b.isWicket) ov.wickets += 1;
    ov.balls.push(b.outcome);
  }

  const batters = Array.from(batterMap.values()).map((bat) => ({
    ...bat,
    strikeRate: bat.balls > 0 ? Number(((bat.runs * 100) / bat.balls).toFixed(1)) : 0,
  }));

  const bowlers = Array.from(bowlerMap.values()).map((bw) => ({
    ...bw,
    overs: formatOvers(bw.legalBalls),
    economy: bw.legalBalls > 0 ? Number(((bw.runs * 6) / bw.legalBalls).toFixed(2)) : 0,
  }));

  const topScorer = [...batters].sort((a, b) => b.runs - a.runs || a.balls - b.balls)[0] || null;
  const topBowler = [...bowlers].sort((a, b) => b.wickets - a.wickets || a.runs - b.runs)[0] || null;
  const lastBall = innBalls[innBalls.length - 1];

  return {
    innings,
    displayInnings: lastBall.displayInnings || (innings % 2 === 1 ? 1 : 2),
    battingTeam: lastBall.battingTeam,
    bowlingTeam: lastBall.bowlingTeam,
    runs: lastBall.teamRuns,
    wickets: lastBall.teamWickets,
    legalBalls: lastBall.legalBalls,
    overs: formatOvers(lastBall.legalBalls),
    runRate: calcRunRate(lastBall.teamRuns, lastBall.legalBalls),
    target: lastBall.target ?? null,
    extras: { wides, noBalls, total: wides + noBalls },
    boundaries: { fours, sixes },
    batters,
    bowlers,
    fallOfWickets,
    oversSummary: Array.from(overMap.values()).sort((a, b) => a.over - b.over),
    topScorer,
    topBowler,
    lastBall,
  };
}

module.exports = {
  calcRunRate,
  formatOvers,
  runsToBucket,
  scorePrediction,
  isOverLocked,
  createInitialState,
  startNextInnings,
  templateCommentary,
  stepMatch,
  buildPublicMatch,
  computeScorecard,
};
