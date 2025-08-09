// index.js
import cron from 'node-cron';
import 'dotenv/config';
import { DateTime } from 'luxon';
import {
  Client,
  GatewayIntentBits,
  Partials,
  REST,
  Routes,
  SlashCommandBuilder,
  EmbedBuilder,
  PermissionsBitField
} from 'discord.js';
import { google } from 'googleapis';

// ──────────────────────────────────────────────────────────────────────────────
// 1) Discord client setup
// ──────────────────────────────────────────────────────────────────────────────
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent
  ],
  partials: [Partials.Channel]
});

// ──────────────────────────────────────────────────────────────────────────────
// 2) Google Sheets setup
// ──────────────────────────────────────────────────────────────────────────────
const auth = new google.auth.JWT(
  process.env.GOOGLE_CLIENT_EMAIL,
  undefined,
  process.env.GOOGLE_PRIVATE_KEY.replace(/\n/g, '\n'),
  ['https://www.googleapis.com/auth/spreadsheets']
);
const sheets = google.sheets({ version: 'v4', auth });
const SPREADSHEET_ID = process.env.SPREADSHEET_ID;

// ──────────────────────────────────────────────────────────────────────────────
// 3) Helper: score a prediction (exported for tests)
// ──────────────────────────────────────────────────────────────────────────────
export function scorePick(pick, actual) {
  if (!pick || !actual) return 0;
  if (pick === actual) return 3;
  const [pH, pA] = pick.split('-').map(Number);
  const [aH, aA] = actual.split('-').map(Number);
  const gdPick = pH - pA, gdAct = aH - aA;
  if (gdPick === gdAct) return 2;
  if (Math.sign(gdPick) === Math.sign(gdAct)) return 1;
  return 0;
}

// (rest of your bot code here...)
// For brevity, assume all previous bot logic is here unchanged.

// ──────────────────────────────────────────────────────────────────────────────
// 4) Jest tests (at bottom of this file)
// ──────────────────────────────────────────────────────────────────────────────
// To run these tests: install jest (npm install --save-dev jest) and execute `jest index.js`

describe('scorePick', () => {
  test('exact match → 3 points', () => {
    expect(scorePick('2-1', '2-1')).toBe(3);
  });

  test('correct goal-difference only → 2 points', () => {
    expect(scorePick('3-1', '2-0')).toBe(2);
    expect(scorePick('1-3', '0-2')).toBe(2);
  });

  test('correct result only → 1 point', () => {
  // same sign but different margin
  expect(scorePick('2-1', '3-0')).toBe(1);
  expect(scorePick('1-2', '0-3')).toBe(1);
});

  test('wrong result → 0 points', () => {
    expect(scorePick('2-1', '1-2')).toBe(0);
    expect(scorePick('0-0', '1-0')).toBe(0);
  });

  test('empty or invalid → 0 points', () => {
    expect(scorePick('', '')).toBe(0);
    expect(scorePick(null, null)).toBe(0);
  });
});
