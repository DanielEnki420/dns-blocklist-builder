#!/usr/bin/env node
'use strict';
// bot-listener.js — Telegram command bot for the Pi.
// Runs as the unprivileged user dnsbl-bot (systemd: ops/systemd/dns-blocklist-bot.service),
// long-polls Telegram and answers the one chat in .telegram.
//
// Commands: /status  /update  /stats  /help
//
// It starts nothing itself. /update creates the request file $DNSBL_TRIGGER;
// the path unit dns-blocklist-update.path starts the root update service, which
// deletes the file and runs scripts/update-data.sh (lock, quality gate, Telegram).
// Tests: node --test tests/test-bot.js

const https = require('https');
const fs    = require('fs');
const path  = require('path');

const INSTALL_DIR  = __dirname;
const TELEGRAM_CFG = path.join(INSTALL_DIR, '.telegram');
const LISTS_DIR    = path.join(INSTALL_DIR, 'lists');
const TRIGGER      = process.env.DNSBL_TRIGGER || '/run/dns-blocklist/trigger/update';
const STATE_DIR    = process.env.DNSBL_STATE_DIR || '/var/lib/dns-blocklist';
const POLL_TIMEOUT = 25; // seconds (keep below OS TCP timeout)
const MIN_UPDATE_GAP_MS = 10 * 60 * 1000; // one /update per 10 minutes

const sleep = ms => new Promise(r => setTimeout(r, ms));

// ── Config ────────────────────────────────────────────────────────────────────
function loadConfig(file = TELEGRAM_CFG) {
  const raw    = fs.readFileSync(file, 'utf8');
  const token  = (raw.match(/^BOT_TOKEN=(.+)$/m) || [])[1]?.trim();
  const chatId = (raw.match(/^CHAT_ID=(.+)$/m)   || [])[1]?.trim();
  if (!token || !chatId) throw new Error('.telegram: missing BOT_TOKEN or CHAT_ID');
  return { token, chatId };
}

// ── HTTP helpers ──────────────────────────────────────────────────────────────
function api(token, method, body) {
  return new Promise((resolve, reject) => {
    const payload = new URLSearchParams(body).toString();
    const req = https.request({
      hostname: 'api.telegram.org', path: `/bot${token}/${method}`, method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(payload) },
    }, res => {
      let data = '';
      res.on('data', c => { data += c; if (data.length > 5e6) req.destroy(new Error('answer too large')); });
      res.on('end', () => { try { resolve(JSON.parse(data)); } catch (e) { reject(e); } });
    });
    req.on('error', reject);
    req.setTimeout((POLL_TIMEOUT + 10) * 1000, () => req.destroy(new Error('timeout')));
    req.end(payload);
  });
}

const send = (token, chatId, text) => api(token, 'sendMessage', { chat_id: chatId, text, parse_mode: 'HTML' });
const esc  = s => String(s).replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
const readJson = f => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };

// ── Texts (pure, tested) ──────────────────────────────────────────────────────
function statusText({ listsDir = LISTS_DIR, stateDir = STATE_DIR } = {}) {
  const m = readJson(path.join(listsDir, 'manifest.json'));
  const s = readJson(path.join(stateDir, 'state.json'));
  const when = ts => ts ? new Date(ts * 1000).toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : 'never';
  return `🛡 <b>DNS Blocklist Builder</b>\n` +
    `📊 ${m ? m.domains : '?'} domains blocked (lists of ${esc(m?.generated || '?')})\n` +
    `🕐 Last update: ${when(s?.last_run)} — ${esc(s?.result || 'unknown')}\n` +
    `✅ Last success: ${when(s?.last_success)}`;
}

function statsText({ listsDir = LISTS_DIR } = {}) {
  const m = readJson(path.join(listsDir, 'manifest.json'));
  if (!m) return '❓ No lists found';
  const rows = Object.entries(m.categories).sort((a, b) => b[1] - a[1]).map(([id, n]) => `• ${esc(id)}: ${n}`);
  return `📊 <b>Domains by category</b>\n\n${rows.join('\n')}\n\n📦 Total: ${m.domains}`;
}

// requestUpdate - creates the request file; never runs anything itself.
// The time of the last request is kept next to it (.last), so a restart of
// the bot does not lift the 10-minute limit.
let lastRequest = 0;
function requestUpdate({ trigger = TRIGGER, now = Date.now() } = {}) {
  const stamp = path.join(path.dirname(trigger), '.last');
  const last = Math.max(lastRequest, Number(fs.existsSync(stamp) ? fs.readFileSync(stamp, 'utf8') : 0) || 0);
  if (now - last < MIN_UPDATE_GAP_MS) return '⏳ An update was requested a few minutes ago — please wait';
  if (fs.existsSync(trigger)) return '⏳ Update already requested';
  fs.writeFileSync(trigger, `${new Date(now).toISOString()}\n`, { mode: 0o600, flag: 'wx' });
  fs.writeFileSync(stamp, String(now), { mode: 0o600 });
  lastRequest = now;
  return '🔄 Update requested — the result follows as a message';
}
requestUpdate.reset = () => { lastRequest = 0; };

const HELP =
  `🤖 <b>DNS Blocklist Bot</b>\n\n` +
  `/status — Domain count &amp; last update\n` +
  `/update — Request a data update now\n` +
  `/stats  — Breakdown by category\n` +
  `/help   — This message`;

// handle - the answer to one message, or null (other chats are ignored)
function handle(msg, chatId, opts = {}) {
  if (!msg?.text || String(msg.chat?.id) !== String(chatId)) return null;
  // Strip bot username suffix, e.g. /start@Pi5HoMeLaB_Bot
  const cmd = msg.text.split('@')[0].split(' ')[0].toLowerCase();
  if (cmd === '/status') return statusText(opts);
  if (cmd === '/stats')  return statsText(opts);
  if (cmd === '/update') { try { return requestUpdate(opts); } catch (e) { return `❌ Could not request the update: ${esc(e.code || e.message)}`; } }
  if (cmd === '/help' || cmd === '/start') return HELP;
  return '❓ Unknown command. Use /help';
}

// ── Polling loop ──────────────────────────────────────────────────────────────
async function main() {
  if (process.getuid && process.getuid() === 0) console.warn('bot-listener.js runs as root: it does not need to (see ops/systemd/dns-blocklist-bot.service)');
  const { token, chatId } = loadConfig();
  console.log(`[${new Date().toISOString()}] bot started`);
  let offset = 0;
  for (;;) {
    try {
      const res = await api(token, 'getUpdates', { offset, timeout: POLL_TIMEOUT, allowed_updates: JSON.stringify(['message']) });
      if (!res.ok) { console.error(`API error: ${res.description}`); await sleep(5000); continue; }
      for (const update of res.result) {
        offset = update.update_id + 1;
        const answer = handle(update.message, chatId);
        if (answer) { console.log(`[${new Date().toISOString()}] ${update.message.text.split(' ')[0]}`); await send(token, chatId, answer); }
      }
    } catch (err) {
      console.error(`[${new Date().toISOString()}] Error: ${err.message}`);
      await sleep(5000);
    }
  }
}

module.exports = { loadConfig, statusText, statsText, requestUpdate, handle };
if (require.main === module) main().catch(err => { console.error('Fatal:', err.message); process.exit(1); });
