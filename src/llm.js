'use strict';

// Optional LLM integration (Groq or Gemini).
// Strictly non-blocking, rate-limit safe, and degrades gracefully to templates/rules.

let cooldownUntil = 0;
let commentaryCooldownUntil = 0;
let lastHttpStatus = null;
let lastKind = null;
let lastRateLimit = null;
let inFlightCommentary = 0;
let lastCommentaryAt = 0;
const MAX_CONCURRENT_COMMENTARY = 1;
const MIN_COMMENTARY_INTERVAL_MS = Math.max(1000, Number(process.env.AI_COMMENTARY_MIN_INTERVAL_MS) || 15_000);
const MAX_RPM = Math.max(1, Number(process.env.AI_MAX_RPM) || 20);
const MAX_RPD = Math.max(10, Number(process.env.AI_MAX_RPD) || 900);
const minuteCalls = [];
let dayBucket = new Date().toISOString().slice(0, 10);
let dayCalls = 0;

function canConsumeQuota(kind = 'general') {
  const now = Date.now();
  if (now < cooldownUntil) return false;
  if (kind === 'commentary' && now < commentaryCooldownUntil) return false;
  const today = new Date(now).toISOString().slice(0, 10);
  if (today !== dayBucket) {
    dayBucket = today;
    dayCalls = 0;
  }
  const cutoff = now - 60_000;
  while (minuteCalls.length && minuteCalls[0] <= cutoff) minuteCalls.shift();

  if (dayCalls >= MAX_RPD) return false;
  // Reserve headroom in the per-minute and daily budget for moderation and "Ask the match"
  if (kind === 'commentary' && dayCalls >= Math.floor(MAX_RPD * 0.65)) return false;
  const rpmCap = kind === 'commentary' ? Math.max(1, Math.floor(MAX_RPM * 0.4)) : MAX_RPM;
  if (minuteCalls.length >= rpmCap) return false;
  if (kind === 'commentary' && now - lastCommentaryAt < MIN_COMMENTARY_INTERVAL_MS) return false;
  return true;
}

function recordQuotaUse(kind = 'general') {
  const now = Date.now();
  minuteCalls.push(now);
  dayCalls += 1;
  if (kind === 'commentary') lastCommentaryAt = now;
}

function applyRetryAfter(res, kind = 'general', fallbackMs = 30_000) {
  const retryHeader = res?.headers?.get?.('retry-after');
  const sec = retryHeader ? Number(retryHeader) : NaN;
  const maxWait = kind === 'commentary' ? 900_000 : 120_000;
  const waitMs = Number.isFinite(sec) && sec > 0 ? Math.min(sec * 1000, maxWait) : fallbackMs;
  if (kind === 'commentary') {
    commentaryCooldownUntil = Date.now() + waitMs;
  } else {
    cooldownUntil = Date.now() + waitMs;
  }
}

function getQuotaStatus() {
  const now = Date.now();
  const cutoff = now - 60_000;
  while (minuteCalls.length && minuteCalls[0] <= cutoff) minuteCalls.shift();
  return {
    provider: getProvider()?.name || null,
    coolingDown: now < cooldownUntil,
    cooldownSecondsLeft: now < cooldownUntil ? Math.ceil((cooldownUntil - now) / 1000) : 0,
    commentaryCoolingDown: now < commentaryCooldownUntil,
    commentaryCooldownSecondsLeft: now < commentaryCooldownUntil ? Math.ceil((commentaryCooldownUntil - now) / 1000) : 0,
    lastHttpStatus,
    lastKind,
    lastRateLimit,
    minuteUsed: minuteCalls.length,
    minuteLimit: MAX_RPM,
    dayUsed: dayCalls,
    dayLimit: MAX_RPD,
    minCommentaryIntervalMs: MIN_COMMENTARY_INTERVAL_MS,
  };
}

const ABUSIVE_PATTERNS = [
  /\b(idiot|idiots|stupid|moron|loser|dumbass|scumbag|trash|garbage human|worthless|pathetic)\b/i,
  /\b(f+[\W_]*u+[\W_]*c+[\W_]*k+\w*|s+[\W_]*h+[\W_]*i+[\W_]*t+\w*|b+[\W_]*i+[\W_]*t+[\W_]*c+[\W_]*h+\w*|a+[\W_]*s+[\W_]*s+[\W_]*h+[\W_]*o+[\W_]*l+[\W_]*e+\w*)\b/i,
  /\b(f[\W_*]{1,3}k|s[\W_*]{1,3}t|b[\W_*]{2,4}h|a[\W_*]{2,5}e)\b/i,
  /\b(b+[\W_]*a+[\W_]*s+[\W_]*t+[\W_]*a+[\W_]*r+[\W_]*d+\w*|d+[\W_]*i+[\W_]*c+[\W_]*k+\w*|c+[\W_]*u+[\W_]*n+[\W_]*t+\w*|w+[\W_]*h+[\W_]*o+[\W_]*r+[\W_]*e+\w*)\b/i,
  /\b(kill\s+your\s*self|kys|kill\s+you|i\s+will\s+kill|die\s+you|go\s+die|murder|threat|nobody\s+wants\s+you\s+alive|should\s+disappear|hope\s+your\s+family|gets?\s+badly\s+hurt|stain\s+on\s+humanity)\b/i,
  /\b(n+[\W_]*i+[\W_]*g+[\W_]*g+\w*|f+[\W_]*a+[\W_]*g+[\W_]*g?\w*|r+[\W_]*e+[\W_]*t+[\W_]*a+[\W_]*r+[\W_]*d+\w*)\b/i,
  /\b(hate\s+you|shut\s+the\s+f|scam\s+link|click\s+here\s+free\s+money)\b/i,
  /\b(madarchod|bhenchod|chutiya|harami|kamina|bc\s+mc|mc\s+bc|gaandu)\b/i,
];

const DEFAULT_GROQ_MODEL = 'openai/gpt-oss-20b';

function getProvider() {
  if (process.env.GROQ_API_KEY) {
    return { name: 'groq', model: process.env.GROQ_MODEL || DEFAULT_GROQ_MODEL };
  }
  if (process.env.GEMINI_API_KEY) {
    return { name: 'gemini', model: process.env.GEMINI_MODEL || 'gemini-2.0-flash' };
  }
  return null;
}

function isGroqReasoningModel(model) {
  return /^(openai\/gpt-oss-|qwen\/qwen3)/i.test(String(model || ''));
}

function isAvailable() {
  return Boolean(getProvider()) && Date.now() >= cooldownUntil;
}

async function callLLM(prompt, { maxTokens = 320, timeoutMs = 4500, kind = 'general' } = {}) {
  const provider = getProvider();
  if (!provider || !canConsumeQuota(kind)) return null;
  recordQuotaUse(kind);

  try {
    let res;
    if (provider.name === 'groq') {
      const payload = {
        model: provider.model,
        max_completion_tokens: maxTokens,
        temperature: 0.2,
        messages: [{ role: 'user', content: prompt }],
      };
      if (isGroqReasoningModel(provider.model)) {
        payload.reasoning_effort = 'low';
      }
      res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          authorization: `Bearer ${process.env.GROQ_API_KEY}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(payload),
      });
      lastHttpStatus = res.status;
      lastKind = kind;
      lastRateLimit = {
        remReq: res.headers?.get?.('x-ratelimit-remaining-requests') || null,
        remTok: res.headers?.get?.('x-ratelimit-remaining-tokens') || null,
        resetReq: res.headers?.get?.('x-ratelimit-reset-requests') || null,
        retryAfter: res.headers?.get?.('retry-after') || null,
      };
      if (res.status === 429 || res.status >= 500) {
        applyRetryAfter(res, kind, 30_000);
        console.warn(`[llm] ${provider.name} HTTP ${res.status} (${kind})`);
        return null;
      }
      if (!res.ok) {
        console.warn(`[llm] ${provider.name} HTTP ${res.status} (${kind})`);
        return null;
      }
      const data = await res.json();
      return data?.choices?.[0]?.message?.content?.trim() || null;
    }

    if (provider.name === 'gemini') {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(provider.model)}:generateContent?key=${encodeURIComponent(process.env.GEMINI_API_KEY)}`;
      res = await fetch(url, {
        method: 'POST',
        signal: AbortSignal.timeout(timeoutMs),
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { maxOutputTokens: maxTokens, temperature: 0.2 },
        }),
      });
      if (res.status === 429 || res.status >= 500) {
        applyRetryAfter(res, kind, 30_000);
        return null;
      }
      if (!res.ok) return null;
      const data = await res.json();
      return data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || null;
    }
  } catch {
    if (kind === 'commentary') commentaryCooldownUntil = Date.now() + 20_000;
    else cooldownUntil = Date.now() + 15_000;
    return null;
  }
  return null;
}

function ruleModerate(text) {
  const normalized = String(text || '').trim();
  for (const rx of ABUSIVE_PATTERNS) {
    if (rx.test(normalized)) {
      return { safe: false, reason: 'Abusive, hateful, or harmful language is not allowed.', source: 'rules' };
    }
  }
  // Excessive repetition spam
  if (/(.)\1{9,}/.test(normalized)) {
    return { safe: false, reason: 'Please avoid spam or repeated characters.', source: 'rules' };
  }
  return { safe: true, reason: null, source: 'rules' };
}

async function moderateMessage(text) {
  const deterministic = ruleModerate(text);
  if (!deterministic.safe) return deterministic;

  if (!isAvailable()) return deterministic;

  const prompt = [
    'You are a strict cricket fan chat moderator.',
    'Reply ONLY with "BLOCK" if the message contains abuse, insults, slurs, harassment, threats, or hate speech (in English or transliterated Hindi).',
    'Otherwise reply ONLY with "ALLOW".',
    `Message: ${JSON.stringify(text)}`,
  ].join('\n');

  const verdict = await callLLM(prompt, { maxTokens: 256, timeoutMs: 4000, kind: 'moderation' });
  if (verdict && /^block/i.test(verdict.trim())) {
    return { safe: false, reason: 'Message flagged as abusive by moderation.', source: 'ai' };
  }
  return { safe: true, reason: null, source: verdict ? 'ai' : 'rules' };
}

function containsOnlyAllowedNumbers(text, allowedNumbersSet) {
  const matches = String(text || '').match(/\d+(?:\.\d+)?/g) || [];
  for (const token of matches) {
    const num = Number(token);
    if (!Number.isFinite(num)) continue;
    // Allow exact string match or numeric match
    if (allowedNumbersSet.has(token) || allowedNumbersSet.has(String(num))) continue;
    return false;
  }
  return true;
}

function allowedNumbersForBall(ball) {
  const allowed = new Set([
    String(ball.runs),
    String(ball.teamRuns),
    String(ball.teamWickets),
    String(ball.runRate),
    String(ball.over),
    String(ball.over - 1),
    String(ball.ballInOver),
    String(ball.overs),
    '0', '1', '2', '3', '4', '6',
  ]);
  for (const part of String(ball.overLabel).split('.')) allowed.add(part);
  for (const part of String(ball.overs).split('.')) allowed.add(part);
  return allowed;
}

function sanitizeCommentaryLine(line, ball) {
  if (typeof line !== 'string') return null;
  const cleaned = line.replace(/^["']|["']$/g, '').replace(/\s+/g, ' ').trim();
  if (!cleaned || cleaned.length > 220) return null;
  if (!containsOnlyAllowedNumbers(cleaned, allowedNumbersForBall(ball))) return null;
  return cleaned;
}

async function generateCommentary(ball) {
  const map = await generateBatchCommentary([ball]);
  return map.get(ball.seq) || null;
}

async function generateBatchCommentary(balls) {
  const results = new Map();
  if (!Array.isArray(balls) || balls.length === 0) return results;
  if (!isAvailable()) return results;
  if (inFlightCommentary >= MAX_CONCURRENT_COMMENTARY) return results;
  if (!canConsumeQuota('commentary')) return results;

  inFlightCommentary += 1;
  try {
    const factItems = balls.map((ball) => ({
      seq: ball.seq,
      over: ball.overLabel,
      batter: ball.batter,
      bowler: ball.bowler,
      outcome: ball.outcome,
      runs: ball.runs,
      dismissal: ball.dismissal || undefined,
      score: `${ball.teamRuns}/${ball.teamWickets}`,
      crr: ball.runRate,
    }));

    const prompt = [
      `Write ONE short accurate cricket commentary line (max 18 words) for EACH of the ${factItems.length} deliveries below.`,
      'Match tone strictly to the outcome (calm for dot/single/extra, excited only for 4/6/W).',
      'Use ONLY facts from each item. Do NOT invent shot direction, fielding positions, ball speed, weather, or crowd reactions.',
      'Return ONLY a valid JSON array with exact format: [{"seq": 1, "text": "..."}] (one entry per input seq, no markdown fences).',
      `Deliveries: ${JSON.stringify(factItems)}`,
    ].join('\n');

    const maxTokens = Math.min(1200, Math.max(320, 180 + factItems.length * 95));
    const raw = await callLLM(prompt, { maxTokens, timeoutMs: 7000, kind: 'commentary' });
    if (!raw) return results;

    // Extract JSON array even if wrapped in code fences or brief surrounding text
    const trimmed = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
    const start = trimmed.indexOf('[');
    const end = trimmed.lastIndexOf(']');
    if (start === -1 || end <= start) return results;

    let parsed;
    try {
      parsed = JSON.parse(trimmed.slice(start, end + 1));
    } catch {
      return results;
    }
    if (!Array.isArray(parsed)) return results;

    const bySeq = new Map(balls.map((b) => [b.seq, b]));
    for (const item of parsed) {
      const seq = Number(item?.seq);
      const ball = bySeq.get(seq);
      if (!ball) continue;
      const safeLine = sanitizeCommentaryLine(item?.text, ball);
      if (safeLine) results.set(seq, safeLine);
    }
    return results;
  } finally {
    inFlightCommentary -= 1;
  }
}

module.exports = {
  DEFAULT_GROQ_MODEL,
  getProvider,
  isGroqReasoningModel,
  isAvailable,
  getQuotaStatus,
  callLLM,
  ruleModerate,
  moderateMessage,
  generateCommentary,
  generateBatchCommentary,
  containsOnlyAllowedNumbers,
};
