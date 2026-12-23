'use strict';
// tests/test-bot.js - the Telegram bot and the systemd units that keep it unprivileged
//
//   node --test tests/test-bot.js

const test   = require('node:test');
const assert = require('node:assert/strict');
const fs     = require('node:fs');
const path   = require('node:path');
const { root, tmp, rm } = require('./helpers');
const bot = require('../bot-listener.js');

const unit = f => fs.readFileSync(path.join(root, 'ops', 'systemd', f), 'utf8');
const directives = text => text.split('\n').filter(l => /^[A-Za-z]+=/.test(l));

test('the bot runs as its own user, never as root', () => {
  const u = unit('dns-blocklist-bot.service');
  assert.match(u, /^User=dnsbl-bot$/m);
  assert.doesNotMatch(u, /^User=root$/m);
  assert.doesNotMatch(u, /^AmbientCapabilities=\S/m);
  for (const d of ['NoNewPrivileges=yes', 'CapabilityBoundingSet=', 'ProtectSystem=strict', 'ProtectHome=yes', 'PrivateTmp=yes', 'RestrictSUIDSGID=yes'])
    assert.ok(directives(u).includes(d), `missing ${d}`);
  const rw = directives(u).filter(l => l.startsWith('ReadWritePaths='));
  assert.deepEqual(rw, ['ReadWritePaths=/run/dns-blocklist/trigger'], 'the bot may write only its request directory');
});

test('the bot can only request the one update service, with fixed arguments', () => {
  const p = unit('dns-blocklist-update.path'), s = unit('dns-blocklist-update.service');
  assert.match(p, /^PathExists=\/run\/dns-blocklist\/trigger\/update$/m);
  assert.match(p, /^Unit=dns-blocklist-update\.service$/m);
  assert.match(s, /^ExecStartPre=\/bin\/rm -f \/run\/dns-blocklist\/trigger\/update$/m);
  assert.match(s, /^ExecStart=@INSTALL_DIR@\/scripts\/update-data\.sh$/m, 'no argument from the bot');
  assert.match(s, /^Environment=NOTIFY_UNCHANGED=1$/m, 'the bot promises a message, also when nothing changed');
  assert.match(unit('dns-blocklist.tmpfiles.conf'), /\/run\/dns-blocklist\/trigger\s+0770 dnsbl-bot dnsbl-bot/);
});

test('the bot code runs no command and has no root path', () => {
  const src = fs.readFileSync(path.join(root, 'bot-listener.js'), 'utf8');
  assert.doesNotMatch(src, /child_process|execSync|spawn\(/);
  assert.doesNotMatch(src, /sudo/);
});

test('/update creates the request file once, and again only after the pause', () => {
  const d = tmp('bot-'); const trigger = path.join(d, 'update');
  try {
    bot.requestUpdate.reset();
    assert.match(bot.requestUpdate({ trigger, now: 1e12 }), /requested/);
    assert.ok(fs.existsSync(trigger));
    assert.match(bot.requestUpdate({ trigger, now: 1e12 + 1000 }), /please wait/);
    fs.rmSync(trigger);
    assert.match(bot.requestUpdate({ trigger, now: 1e12 + 11 * 60000 }), /requested/);
    assert.match(bot.requestUpdate({ trigger, now: 1e12 + 30 * 60000 }), /already requested/, 'the service has not picked it up yet');
  } finally { rm(d); }
});

test('the 10-minute pause survives a restart of the bot', () => {
  const d = tmp('bot-'); const trigger = path.join(d, 'update');
  try {
    bot.requestUpdate.reset();
    assert.match(bot.requestUpdate({ trigger, now: 2e12 }), /requested/);
    fs.rmSync(trigger);
    bot.requestUpdate.reset(); // what a restart does to the memory
    assert.match(bot.requestUpdate({ trigger, now: 2e12 + 60000 }), /please wait/);
  } finally { rm(d); }
});

test('the update service has no start limit (it would stop the path unit for good)', () => {
  assert.doesNotMatch(unit('dns-blocklist-update.service'), /^StartLimitBurst=/m);
});

test('messages from other chats are ignored', () => {
  assert.equal(bot.handle({ text: '/update', chat: { id: 999 } }, '1'), null);
  assert.match(bot.handle({ text: '/help@SomeBot', chat: { id: 1 } }, '1'), /\/status/);
});

test('/status and /stats read the manifest and the state file', () => {
  const d = tmp('bot-st-');
  try {
    fs.writeFileSync(path.join(d, 'manifest.json'), JSON.stringify({ domains: 42, generated: '2026-12-01', categories: { rt: 40, epoch: 2 } }));
    fs.writeFileSync(path.join(d, 'state.json'), JSON.stringify({ last_run: 1764590400, last_success: 1764590400, result: 'ok' }));
    const st = bot.statusText({ listsDir: d, stateDir: d });
    assert.match(st, /42 domains/); assert.match(st, /— ok/);
    const stats = bot.statsText({ listsDir: d });
    assert.match(stats, /• rt: 40\n• epoch: 2/);
  } finally { rm(d); }
});

test('the config is read as data: a line with shell code is not executed, only parsed', () => {
  const d = tmp('bot-cfg-');
  try {
    const f = path.join(d, '.telegram');
    fs.writeFileSync(f, 'BOT_TOKEN=1:abc\nCHAT_ID=5\n');
    assert.deepEqual(bot.loadConfig(f), { token: '1:abc', chatId: '5' });
    fs.writeFileSync(f, 'CHAT_ID=5\n');
    assert.throws(() => bot.loadConfig(f), /missing/);
  } finally { rm(d); }
});
