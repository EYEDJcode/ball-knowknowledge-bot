// sheets.js (with BotMessages persistence)
import { google } from 'googleapis';

// ────────────────────────────────────────────────────────────────
// 1) Google Sheets client & auth
// ────────────────────────────────────────────────────────────────
const auth = new google.auth.JWT(
  process.env.GOOGLE_CLIENT_EMAIL,
  undefined,
  process.env.GOOGLE_PRIVATE_KEY.replace(/\\n/g, '\n'),
  ['https://www.googleapis.com/auth/spreadsheets']
);
const sheetsApi     = google.sheets({ version: 'v4', auth });
const SPREADSHEET_ID = process.env.SPREADSHEET_ID;

// ────────────────────────────────────────────────────────────────
// 2) Simple in-memory TTL cache
// ────────────────────────────────────────────────────────────────
const cache = new Map();
async function memoize(key, fn, ttlMs = 300_000) {
  const now = Date.now();
  if (cache.has(key)) {
    const { expires, value } = cache.get(key);
    if (now < expires) return value;
  }
  const value = await fn();
  cache.set(key, { expires: now + ttlMs, value });
  return value;
}

export function clearCache() {
  cache.clear();
}

// ────────────────────────────────────────────────────────────────
// 3) Cached getters (existing)
// ────────────────────────────────────────────────────────────────
export async function getFixtures() {
  return memoize('fixtures', async () => {
    const res = await sheetsApi.spreadsheets.values.get({
      spreadsheetId: SPREADSHEET_ID,
      range: 'Fixtures!A2:G8'
    });
    return res.data.values || [];
  });
}

export async function getPredictions() {
  return memoize('predictions', async () => {
    const res = await sheetsApi.spreadsheets.values.get({
      spreadsheetId: SPREADSHEET_ID,
      range: 'Predictions!A2:H'
    });
    return res.data.values || [];
  });
}

export async function getResults() {
  return memoize('results', async () => {
    const res = await sheetsApi.spreadsheets.values.get({
      spreadsheetId: SPREADSHEET_ID,
      range: 'Results!B2:B8'
    });
    return (res.data.values || []).flat();
  });
}

export async function getPayout() {
  return memoize('payout', async () => {
    const res = await sheetsApi.spreadsheets.values.get({
      spreadsheetId: SPREADSHEET_ID,
      range: 'Payout!A2:C'
    });
    return res.data; // { values: [ [pos, prize, bank], … ] }
  });
}

// ────────────────────────────────────────────────────────────────
// 4) Mutators (existing)
// ────────────────────────────────────────────────────────────────
export async function updatePrediction(userId, dayIndex, score) {
  const col = String.fromCharCode(66 + dayIndex); // B + index
  await sheetsApi.spreadsheets.values.update({
    spreadsheetId: SPREADSHEET_ID,
    range: 'Predictions!A2:A',
    valueInputOption: 'USER_ENTERED',
    requestBody: { values: [[userId]] }
  });
  await sheetsApi.spreadsheets.values.update({
    spreadsheetId: SPREADSHEET_ID,
    range: `Predictions!${col}2`,
    valueInputOption: 'USER_ENTERED',
    requestBody: { values: [[score]] }
  });
  clearCache();
}

export async function setFinalScore(dayIndex, score) {
  const row = 2 + dayIndex;
  await sheetsApi.spreadsheets.values.update({
    spreadsheetId: SPREADSHEET_ID,
    range: `Results!B${row}`,
    valueInputOption: 'USER_ENTERED',
    requestBody: { values: [[score]] }
  });
  clearCache();
}

export async function markFixtureReported(idx) {
  const row = idx + 2;
  await sheetsApi.spreadsheets.values.update({
    spreadsheetId: SPREADSHEET_ID,
    range: `Fixtures!G${row}`,
    valueInputOption: 'USER_ENTERED',
    requestBody: { values: [['TRUE']] }
  });
  clearCache();
}

export async function clearPredictions() {
  await sheetsApi.spreadsheets.values.clear({
    spreadsheetId: SPREADSHEET_ID,
    range: 'Predictions!A2:H'
  });
  clearCache();
}

export async function clearResults() {
  await sheetsApi.spreadsheets.values.clear({
    spreadsheetId: SPREADSHEET_ID,
    range: 'Results!B2:B8'
  });
  clearCache();
}

export async function appendArchive(rows) {
  await sheetsApi.spreadsheets.values.append({
    spreadsheetId: SPREADSHEET_ID,
    range: 'Archive!A2',
    valueInputOption: 'USER_ENTERED',
    insertDataOption: 'INSERT_ROWS',
    requestBody: { values: rows }
  });
}

// ────────────────────────────────────────────────────────────────
// 5) NEW — BotMessages persistence for fixture message IDs
// ────────────────────────────────────────────────────────────────
const BOT_MESSAGES_SHEET = 'BotMessages';

export async function ensureBotMessagesSheet() {
  // Check if sheet exists
  const meta = await sheetsApi.spreadsheets.get({ spreadsheetId: SPREADSHEET_ID });
  const exists = meta.data.sheets?.some(s => s.properties?.title === BOT_MESSAGES_SHEET);
  if (!exists) {
    // Create sheet
    await sheetsApi.spreadsheets.batchUpdate({
      spreadsheetId: SPREADSHEET_ID,
      requestBody: {
        requests: [{ addSheet: { properties: { title: BOT_MESSAGES_SHEET } } }]
      }
    });
    // Header row
    await sheetsApi.spreadsheets.values.update({
      spreadsheetId: SPREADSHEET_ID,
      range: `${BOT_MESSAGES_SHEET}!A1:F1`,
      valueInputOption: 'USER_ENTERED',
      requestBody: { values: [[
        'guildId', 'weekKey', 'fixtureIndex', 'channelId', 'messageId', 'lastUpdated'
      ]] }
    });
  }
}

export async function getMessageLinks({ guildId, weekKey }) {
  await ensureBotMessagesSheet();
  return memoize(`botmsgs:${guildId}:${weekKey}`, async () => {
    const res = await sheetsApi.spreadsheets.values.get({
      spreadsheetId: SPREADSHEET_ID,
      range: `${BOT_MESSAGES_SHEET}!A2:F`
    });
    const rows = res.data.values || [];
    const map = new Map();
    for (let i = 0; i < rows.length; i++) {
      const [g, wk, idx, ch, msg] = rows[i];
      if (g === String(guildId) && wk === String(weekKey)) {
        const fi = Number(idx);
        if (!Number.isNaN(fi) && ch && msg) map.set(fi, { channelId: ch, messageId: msg });
      }
    }
    return map;
  }, 120_000); // 2 min cache
}

export async function upsertMessageLink({ guildId, weekKey, fixtureIndex, channelId, messageId }) {
  await ensureBotMessagesSheet();
  // Read all rows to locate existing (guildId+weekKey+fixtureIndex)
  const res = await sheetsApi.spreadsheets.values.get({
    spreadsheetId: SPREADSHEET_ID,
    range: `${BOT_MESSAGES_SHEET}!A2:F`
  });
  const rows = res.data.values || [];
  let targetRow = -1; // absolute row number in the sheet
  for (let i = 0; i < rows.length; i++) {
    const [g, wk, idx] = rows[i];
    if (g === String(guildId) && wk === String(weekKey) && Number(idx) === Number(fixtureIndex)) {
      targetRow = i + 2; // +2 because A2 is index 0
      break;
    }
  }

  const payload = [[
    String(guildId),
    String(weekKey),
    Number(fixtureIndex),
    String(channelId),
    String(messageId),
    new Date().toISOString()
  ]];

  if (targetRow === -1) {
    // Append new
    await sheetsApi.spreadsheets.values.append({
      spreadsheetId: SPREADSHEET_ID,
      range: `${BOT_MESSAGES_SHEET}!A2`,
      valueInputOption: 'USER_ENTERED',
      insertDataOption: 'INSERT_ROWS',
      requestBody: { values: payload }
    });
  } else {
    // Update existing
    await sheetsApi.spreadsheets.values.update({
      spreadsheetId: SPREADSHEET_ID,
      range: `${BOT_MESSAGES_SHEET}!A${targetRow}:F${targetRow}`,
      valueInputOption: 'USER_ENTERED',
      requestBody: { values: payload }
    });
  }
  // bust cache for this key
  cache.delete(`botmsgs:${guildId}:${weekKey}`);
}
