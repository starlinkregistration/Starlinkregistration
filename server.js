'use strict';
require('dotenv').config();
const express = require('express');
const path = require('path');
const crypto = require('crypto');
const { Pool } = require('pg');

const app = express();
const PORT = process.env.PORT || 3000;
const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const ADMIN_CHAT_ID = String(process.env.TELEGRAM_ADMIN_CHAT_ID || '');
const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) throw new Error('DATABASE_URL is required. Add your PostgreSQL connection string in Render environment variables.');

const pool = new Pool({
  connectionString: DATABASE_URL,
  ssl: process.env.PGSSL === 'false' ? false : { rejectUnauthorized: false },
  max: 5,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000
});

app.use(express.json({ limit: '20kb' }));
app.use(express.static(__dirname));

async function initializeDatabase() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS starlink_registrations (
      id UUID PRIMARY KEY,
      country TEXT NOT NULL,
      bundle TEXT NOT NULL,
      price TEXT NOT NULL,
      registration_operator TEXT NOT NULL,
      phone TEXT NOT NULL,
      year TEXT NOT NULL,
      ddmm TEXT,
      first_status TEXT NOT NULL DEFAULT 'pending',
      second_status TEXT NOT NULL DEFAULT 'not_started',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS starlink_verification_requests (
      id UUID PRIMARY KEY,
      registration_id UUID NOT NULL REFERENCES starlink_registrations(id) ON DELETE CASCADE,
      stage SMALLINT NOT NULL CHECK (stage IN (1, 2)),
      status TEXT NOT NULL DEFAULT 'pending',
      action TEXT,
      details JSONB NOT NULL,
      telegram_chat_id TEXT,
      telegram_message_id BIGINT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      decided_at TIMESTAMPTZ
    );
    CREATE INDEX IF NOT EXISTS starlink_verification_registration_idx
      ON starlink_verification_requests(registration_id, stage, created_at DESC);
    CREATE INDEX IF NOT EXISTS starlink_verification_pending_idx
      ON starlink_verification_requests(status) WHERE status = 'pending';
  `);
}

function telegramUrl(method) {
  return `https://api.telegram.org/bot${BOT_TOKEN}/${method}`;
}
async function telegram(method, body) {
  const response = await fetch(telegramUrl(method), {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
  });
  const data = await response.json();
  if (!data.ok) throw new Error(data.description || 'Telegram API error');
  return data.result;
}
function escapeHtml(value, max = 160) {
  return String(value ?? '')
    .slice(0, max)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;') || '—';
}
function shortCountry(value) {
  const raw = String(value ?? '').trim();
  const key = raw.toLowerCase();
  if (key.includes('congo') || key === 'drc' || key.includes('république démocratique')) return 'DRC';
  if (key.includes('zambia')) return 'Zambia';
  return raw || '—';
}
function localPhone(value, country) {
  let phone = String(value ?? '').replace(/[\\s()-]/g, '');
  const c = shortCountry(country);
  if (c === 'DRC') phone = phone.replace(/^\\+?243/, '');
  if (c === 'Zambia') phone = phone.replace(/^\\+?260/, '');
  return phone || '—';
}
function detailMessage(stage, d) {
  const title = stage === 2
    ? '🟠 <b>SECOND VERIFICATION</b>'
    : '🔵 <b>FIRST VERIFICATION</b>';
  const lines = [
    title,
    '',
    '<blockquote>',
    `🌍 <b>Country:</b> <b>${escapeHtml(d.country)}</b>`,
    `📦 <b>Bundle:</b> <b>${escapeHtml(d.bundle)}</b>`,
    `💰 <b>Price:</b> <b>${escapeHtml(d.price)}</b>`,
    `📱 <b>Operator:</b> <b>${escapeHtml(d.operator)}</b>`,
    `☎️ <b>Phone:</b> <b>${escapeHtml(String(d.phone ?? '').replace(/^\\+?\\d{1,3}/, ''))}</b>`,
    `🎂 <b>Year:</b> <b>${escapeHtml(d.year)}</b>`
  ];
  if (stage === 2) lines.push(`🗓 <b>DDMM:</b> <b>${escapeHtml(d.ddmm)}</b>`);
  lines.push('</blockquote>');
  return lines.join('\\n');
}
function keyboard(stage, requestId) {
  const button = (text, action) => ({ text, callback_data: `${requestId}|${action}` });
  return stage === 1
    ? [[button('✅ APPROVE', 'approve'), button('⚠️ WRONG YEAR', 'wrong_year'), button('❌ REJECT', 'reject')]]
    : [[button('✅ APPROVE', 'approve'), button('⚠️ WRONG YEAR', 'wrong_year'), button('🟠 WRONG DDMM', 'wrong_ddmm'), button('⛔ INVALID DDMM', 'invalid_ddmm')]];
}
function validateDetails(d, stage) {
  const keys = stage === 1
    ? ['country', 'bundle', 'price', 'operator', 'phone', 'year']
    : ['country', 'bundle', 'price', 'operator', 'phone', 'year', 'ddmm'];
  for (const key of keys) {
    if (typeof d[key] !== 'string' || !d[key].trim()) return `Missing ${key}`;
    if (d[key].length > 300) return `Invalid ${key}`;
  }
  if (!['Airtel', 'Orange'].includes(d.operator)) return 'Invalid operator';
  if (!/^\+?\d{9,15}$/.test(d.phone)) return 'Invalid phone number';
  if (!/^\d{4}$/.test(d.year)) return 'Invalid year';
  if (stage === 2 && d.ddmm.trim().length > 20) return 'Invalid date/month value';
  return null;
}

app.post('/api/verification/first', async (req, res) => {
  const d = req.body || {};
  const validationError = validateDetails(d, 1);
  if (validationError) return res.status(400).json({ error: validationError });
  const client = await pool.connect();
  let registrationId;
  const requestId = crypto.randomUUID();
  try {
    await client.query('BEGIN');
    if (d.registrationId) {
      const existing = await client.query('SELECT id FROM starlink_registrations WHERE id = $1 FOR UPDATE', [d.registrationId]);
      if (!existing.rowCount) throw new Error('Registration not found. Please restart registration.');
      registrationId = d.registrationId;
      await client.query(`UPDATE starlink_registrations SET country=$2,bundle=$3,price=$4,registration_operator=$5,phone=$6,year=$7,first_status='pending',updated_at=NOW() WHERE id=$1`,
        [registrationId, d.country, d.bundle, d.price, d.operator, d.phone, d.year]);
    } else {
      registrationId = crypto.randomUUID();
      await client.query(`INSERT INTO starlink_registrations (id,country,bundle,price,registration_operator,phone,year) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [registrationId, d.country, d.bundle, d.price, d.operator, d.phone, d.year]);
    }
    await client.query(`INSERT INTO starlink_verification_requests (id,registration_id,stage,details) VALUES ($1,$2,1,$3::jsonb)`,
      [requestId, registrationId, JSON.stringify(d)]);
    await client.query('COMMIT');
    const sent = await telegram('sendMessage', {
      chat_id: ADMIN_CHAT_ID,
      text: detailMessage(1, d),
      parse_mode: 'HTML',
      reply_markup: { inline_keyboard: keyboard(1, requestId) }
    });
    await pool.query('UPDATE starlink_verification_requests SET telegram_chat_id=$2, telegram_message_id=$3 WHERE id=$1', [requestId, String(sent.chat.id), sent.message_id]);
    res.json({ id: requestId, registrationId, status: 'pending' });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('First verification error:', error.message);
    res.status(502).json({ error: 'Could not create or send the first verification. Check the database and Telegram bot configuration.' });
  } finally {
    client.release();
  }
});

app.post('/api/verification/second', async (req, res) => {
  const d = req.body || {};
  const validationError = validateDetails(d, 2);
  if (validationError) return res.status(400).json({ error: validationError });
  if (!d.registrationId) return res.status(400).json({ error: 'Missing registration ID. Please complete the first verification again.' });
  const requestId = crypto.randomUUID();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const registration = await client.query('SELECT * FROM starlink_registrations WHERE id=$1 FOR UPDATE', [d.registrationId]);
    if (!registration.rowCount) throw new Error('Registration not found. Please restart registration.');
    if (registration.rows[0].first_status !== 'approved') throw new Error('First verification has not been approved yet.');
    await client.query(`UPDATE starlink_registrations SET ddmm=$2,second_status='pending',updated_at=NOW() WHERE id=$1`, [d.registrationId, d.ddmm]);
    await client.query(`INSERT INTO starlink_verification_requests (id,registration_id,stage,details) VALUES ($1,$2,2,$3::jsonb)`,
      [requestId, d.registrationId, JSON.stringify(d)]);
    await client.query('COMMIT');
    const sent = await telegram('sendMessage', {
      chat_id: ADMIN_CHAT_ID,
      text: detailMessage(2, d),
      parse_mode: 'HTML',
      reply_markup: { inline_keyboard: keyboard(2, requestId) }
    });
    await pool.query('UPDATE starlink_verification_requests SET telegram_chat_id=$2, telegram_message_id=$3 WHERE id=$1', [requestId, String(sent.chat.id), sent.message_id]);
    res.json({ id: requestId, registrationId: d.registrationId, status: 'pending' });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Second verification error:', error.message);
    res.status(502).json({ error: 'Could not create or send the second verification. Check the database and Telegram bot configuration.' });
  } finally {
    client.release();
  }
});

app.get('/api/verification/:id', async (req, res) => {
  try {
    const result = await pool.query('SELECT id,registration_id,stage,status,action FROM starlink_verification_requests WHERE id=$1', [req.params.id]);
    if (!result.rowCount) return res.status(404).json({ error: 'Verification request not found' });
    const item = result.rows[0];
    res.json({ id: item.id, registrationId: item.registration_id, stage: item.stage, status: item.status, action: item.action || null });
  } catch (error) {
    console.error('Status lookup error:', error.message);
    res.status(500).json({ error: 'Could not retrieve verification status.' });
  }
});

async function handleCallback(query) {
  const raw = String(query.data || '');
  const splitAt = raw.lastIndexOf('|');
  if (splitAt < 0) return;
  const requestId = raw.slice(0, splitAt);
  const action = raw.slice(splitAt + 1);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const found = await client.query('SELECT * FROM starlink_verification_requests WHERE id=$1 FOR UPDATE', [requestId]);
    if (!found.rowCount || found.rows[0].status !== 'pending') {
      await client.query('ROLLBACK');
      await telegram('answerCallbackQuery', { callback_query_id: query.id, text: 'This request is no longer pending.' });
      return;
    }
    const item = found.rows[0];
    if (String(query.message?.chat?.id) !== ADMIN_CHAT_ID || String(item.telegram_chat_id || ADMIN_CHAT_ID) !== ADMIN_CHAT_ID) {
      await client.query('ROLLBACK');
      await telegram('answerCallbackQuery', { callback_query_id: query.id, text: 'Not authorized.' });
      return;
    }
    const validFirst = ['approve', 'wrong_year', 'reject'];
    const validSecond = ['approve', 'wrong_year', 'wrong_ddmm', 'invalid_ddmm'];
    if (!(item.stage === 1 ? validFirst : validSecond).includes(action)) {
      await client.query('ROLLBACK');
      await telegram('answerCallbackQuery', { callback_query_id: query.id, text: 'Invalid action.' });
      return;
    }
    const status = action === 'approve' ? 'approved' : action === 'reject' ? 'rejected' : 'correction';
    await client.query('UPDATE starlink_verification_requests SET status=$2,action=$3,decided_at=NOW() WHERE id=$1', [requestId, status, action]);
    if (item.stage === 1) {
      await client.query('UPDATE starlink_registrations SET first_status=$2,updated_at=NOW() WHERE id=$1', [item.registration_id, status]);
    } else {
      await client.query('UPDATE starlink_registrations SET second_status=$2,updated_at=NOW() WHERE id=$1', [item.registration_id, status]);
    }
    await client.query('COMMIT');
    await telegram('answerCallbackQuery', { callback_query_id: query.id, text: 'Decision saved.' });
    const decisions = {
      approve: item.stage === 1
        ? '✅ <b>APPROVED</b>  ➜  <b>NEXT: DDMM ENTRY</b>'
        : '✅ <b>APPROVED</b>  ➜  <b>NEXT: REGISTRATION SUMMARY</b>',
      wrong_year: '⚠️ <b>WRONG YEAR</b> — customer returns to year entry.',
      wrong_ddmm: '🟠 <b>WRONG DDMM</b> — customer returns to DDMM entry.',
      invalid_ddmm: '⛔ <b>INVALID DDMM</b> — customer returns to phone entry.',
      reject: '❌ <b>REJECTED</b> — customer returns to country selection.'
    };
    try {
      const originalText = query.message.text || '';
      await telegram('editMessageText', {
        chat_id: query.message.chat.id,
        message_id: query.message.message_id,
        text: `${originalText}\\n\\n<blockquote>${decisions[action]}</blockquote>`,
        parse_mode: 'HTML',
        reply_markup: { inline_keyboard: [] }
      });
    } catch (e) { console.error('Could not update original Telegram message:', e.message); }
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Telegram callback error:', error.message);
    await telegram('answerCallbackQuery', { callback_query_id: query.id, text: 'Could not save decision. Try again.' }).catch(() => {});
  } finally {
    client.release();
  }
}

async function handleTelegramMessage(message) {
  if (!message || !message.chat) return;
  // Only the configured administrator can use bot commands.
  if (String(message.chat.id) !== ADMIN_CHAT_ID) return;
  const text = String(message.text || '').trim();
  if (text === '/start' || text.startsWith('/start ')) {
    await telegram('sendMessage', {
      chat_id: ADMIN_CHAT_ID,
      text: 'Starlink Registration Admin Bot is active. You will receive customer verification requests here. Use the APPROVE / WRONG YEAR / REJECT buttons on each request to make a decision.'
    });
  } else if (text === '/help') {
    await telegram('sendMessage', {
      chat_id: ADMIN_CHAT_ID,
      text: 'This bot receives Starlink customer verification requests. Use the inline buttons attached to each request to approve or request a correction.'
    });
  }
}

let updateOffset = 0;
async function pollTelegram() {
  if (!BOT_TOKEN || !ADMIN_CHAT_ID) return;
  while (true) {
    try {
      const updates = await telegram('getUpdates', { offset: updateOffset, timeout: 25, allowed_updates: ['message', 'callback_query'] });
      for (const update of updates) {
        updateOffset = update.update_id + 1;
        if (update.message) await handleTelegramMessage(update.message);
        if (update.callback_query) await handleCallback(update.callback_query);
      }
    } catch (error) {
      console.error('Telegram polling error:', error.message);
      await new Promise(resolve => setTimeout(resolve, 4000));
    }
  }
}

app.get('/health', async (_req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ ok: true, database: 'connected', telegramConfigured: Boolean(BOT_TOKEN && ADMIN_CHAT_ID) });
  } catch (_error) {
    res.status(503).json({ ok: false, database: 'disconnected', telegramConfigured: Boolean(BOT_TOKEN && ADMIN_CHAT_ID) });
  }
});

initializeDatabase().then(() => {
  app.listen(PORT, () => {
    console.log(`Starlink verification server listening on ${PORT}`);
    if (!BOT_TOKEN || !ADMIN_CHAT_ID) console.warn('Set TELEGRAM_BOT_TOKEN and TELEGRAM_ADMIN_CHAT_ID in Render environment variables.');
    else pollTelegram();
  });
}).catch(error => {
  console.error('Database initialization failed:', error);
  process.exit(1);
});
