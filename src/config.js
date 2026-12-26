'use strict';

const BUCKETS = ['0-5', '6-10', '11+'];

const TEAMS = {
  A: {
    name: 'Deccan Dynamos',
    short: 'DDY',
    batters: [
      'Aarav Kulkarni',
      'Rohan Deshmukh',
      'Vihaan Nair',
      'Kabir Malhotra',
      'Siddharth Rao',
      'Devansh Patel',
      'Pranav Iyer',
      'Arjun Verma',
      'Nikhil Joshi',
      'Sameer Shaikh',
      'Karan Bedi',
    ],
    bowlers: [
      'Arjun Verma',
      'Nikhil Joshi',
      'Sameer Shaikh',
      'Karan Bedi',
      'Pranav Iyer',
    ],
  },
  B: {
    name: 'Coastal Comets',
    short: 'CCM',
    batters: [
      'Reyansh Menon',
      'Aditya Bhatia',
      'Ishaan Sen',
      'Vivaan Shetty',
      'Tanmay Gupta',
      'Harshvardhan Gill',
      'Rishabh Chawla',
      'Manav Kapoor',
      'Yashwant Reddy',
      'Omkar Sawant',
      'Deepak Thakur',
    ],
    bowlers: [
      'Manav Kapoor',
      'Yashwant Reddy',
      'Omkar Sawant',
      'Deepak Thakur',
      'Rishabh Chawla',
    ],
  },
};

const DEFAULT_MATCH_ID = 'demo';
const OVERS_PER_INNINGS = 20;
const BALLS_PER_OVER = 6;
const MAX_WICKETS = 10;

module.exports = {
  BUCKETS,
  TEAMS,
  DEFAULT_MATCH_ID,
  OVERS_PER_INNINGS,
  BALLS_PER_OVER,
  MAX_WICKETS,
  PORT: Number(process.env.PORT) || 3000,
  BALL_INTERVAL_MS: Math.max(500, Number(process.env.BALL_INTERVAL_MS) || 2500),
  DATABASE_URL: (process.env.DATABASE_URL || '').trim(),
  DB_FILE: (process.env.DB_FILE || 'data.db').trim(),
  ADMIN_EMAIL: (process.env.ADMIN_EMAIL || 'admin@krikbuzz.live').trim().toLowerCase(),
  ADMIN_PASSWORD: process.env.ADMIN_PASSWORD || '',
  SESSION_TTL_HOURS: Math.max(1, Number(process.env.SESSION_TTL_HOURS) || 168),
  CHAT_RATE_LIMIT: 5,
  CHAT_RATE_WINDOW_MS: 10_000,
  ASK_RATE_LIMIT: 12,
  ASK_RATE_WINDOW_MS: 60_000,
  AUTH_RATE_LIMIT: 20,
  AUTH_RATE_WINDOW_MS: 60_000,
  MAX_REPLAY_BALLS: 5000,
  BALL_RETENTION_COUNT: Math.max(200, Number(process.env.BALL_RETENTION_COUNT) || 2000),
  CHAT_RETENTION_COUNT: Math.max(50, Number(process.env.CHAT_RETENTION_COUNT) || 500),
  PRUNE_EVERY_BALLS: Math.max(10, Number(process.env.PRUNE_EVERY_BALLS) || 50),
  AI_COMMENTARY_BATCH_SIZE: Math.max(2, Math.min(12, Number(process.env.AI_COMMENTARY_BATCH_SIZE) || 6)),
  AI_COMMENTARY_BATCH_INTERVAL_MS: Math.max(5000, Number(process.env.AI_COMMENTARY_BATCH_INTERVAL_MS) || 15_000),
};
