'use strict';

// Optional LLM integration (Groq or Gemini).
// Strictly non-blocking, rate-limit safe, and degrades gracefully to templates/rules.

let cooldownUntil = 0;
let inFlightCommentary = 0;
const MAX_CONCURRENT_COMMENTARY = 2;

const ABUSIVE_PATTERNS = [
  /\b(idiot|idiots|stupid|moron|loser|dumbass|scumbag|trash|garbage human)\b/i,
  /\b(f+[\W_]*u+[\W_]*c+[\W_]*k+\w*|s+[\W_]*h+[\W_]*i+[\W_]*t+\w*|b+[\W_]*i+[\W_]*t+[\W_]*c+[\W_]*h+\w*|a+[\W_]*s+[\W_]*s+[\W_]*h+[\W_]*o+[\W_]*l+[\W_]*e+\w*)\b/i,
  /\b(f[\W_*]{1,3}k|s[\W_*]{1,3}t|b[\W_*]{2,4}h|a[\W_*]{2,5}e)\b/i,
  /\b(b+[\W_]*a+[\W_]*s+[\W_]*t+[\W_]*a+[\W_]*r+[\W_]*d+\w*|d+[\W_]*i+[\W_]*c+[\W_]*k+\w*|c+[\W_]*u+[\W_]*n+[\W_]*t+\w*|w+[\W_]*h+[\W_]*o+[\W_]*r+[\W_]*e+\w*)\b/i,
  /\b(kill\s+your\s*self|kys|kill\s+you|i\s+will\s+kill|die\s+you|go\s+die|murder|threat)\b/i,
  /\b(n+[\W_]*i+[\W_]*g+[\W_]*g+\w*|f+[\W_]*a+[\W_]*g+[\W_]*g?\w*|r+[\W_]*e+[\W_]*t+[\W_]*a+[\W_]*r+[\W_]*d+\w*)\b/i,
  /\b(hate\s+you|shut\s+the\s+f|scam\s+link|click\s+here\s+free\s+money)\b/i,
  /\b(madarchod|bhenchod|chutiya|harami|kamina|bc\s+mc|mc\s+bc|gaandu)\b/i,
];

function getProvider() {
  if (process.env.GROQ_API_KEY) {
    return { name: 'groq', model: process.env.GROQ_MODEL || 'llama-3.1-8b-instant' };
  }
  if (process.env.GEMINI_API_KEY) {
    return { name: 'gemini', model: process.env.GEMINI_MODEL || 'gemini-2.0-flash' };
  }
  return null;
}

function isAvailable() {
  return Boolean(getProvider()) && Date.now() >= cooldownUntil;
}

async function callLLM(prompt, { maxTokens = 90, timeoutMs = 4000 } = {}) {
  const provider = getProvider();
  if (!provider || Date.now() < cooldownUntil) return null;

  try {
    let res;
    if (provider.name === 'groq') {
      res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          authorization: `Bearer ${process.env.GROQ_API_KEY}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: provider.model,
          max_tokens: maxTokens,
          temperature: 0.2,
          messages: [{ role: 'user', content: prompt }],
        }),
      });
      if (res.status === 429 || res.status >= 500) {
        cooldownUntil = Date.now() + 30_000;
        return null;
      }
      if (!res.ok) return null;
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
        cooldownUntil = Date.now() + 30_000;
        return null;
      }
      if (!res.ok) return null;
      const data = await res.json();
      return data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || null;
    }
  } catch {
    cooldownUntil = Date.now() + 15_000;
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

  const verdict = await callLLM(prompt, { maxTokens: 10, timeoutMs: 2500 });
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

async function generateCommentary(ball) {
  if (!isAvailable()) return null;
  if (inFlightCommentary >= MAX_CONCURRENT_COMMENTARY) return null;

  inFlightCommentary += 1;
  try {
    const factPayload = {
      over: ball.overLabel,
      batter: ball.batter,
      bowler: ball.bowler,
      outcome: ball.outcome,
      runs: ball.runs,
      dismissal: ball.dismissal || undefined,
      score: `${ball.teamRuns}/${ball.teamWickets}`,
      overs: ball.overs,
      runRate: ball.runRate,
    };

    const prompt = [
      'Write ONE short exciting cricket commentary sentence (max 22 words).',
      'Use ONLY the facts below. Do NOT invent shot direction, fielding positions, ball speed, weather, crowd reactions, or historical stats.',
      `Facts: ${JSON.stringify(factPayload)}`,
    ].join('\n');

    const line = await callLLM(prompt, { maxTokens: 60, timeoutMs: 3500 });
    if (!line) return null;

    const cleaned = line.replace(/^["']|["']$/g, '').replace(/\s+/g, ' ').trim();
    if (!cleaned || cleaned.length > 220) return null;

    // Guardrail: reject AI commentary if it invents numbers not in the ball data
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
    // Extract individual digits/parts from overLabel like "2.4"
    for (const part of String(ball.overLabel).split('.')) allowed.add(part);
    for (const part of String(ball.overs).split('.')) allowed.add(part);
    if (!containsOnlyAllowedNumbers(cleaned, allowed)) return null;

    return cleaned;
  } finally {
    inFlightCommentary -= 1;
  }
}

module.exports = {
  getProvider,
  isAvailable,
  callLLM,
  ruleModerate,
  moderateMessage,
  generateCommentary,
  containsOnlyAllowedNumbers,
};
