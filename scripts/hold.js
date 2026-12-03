#!/usr/bin/env node
'use strict';
// scripts/hold.js - is the scheduled update on hold after a rollback? (H-02)
//
//   node scripts/hold.js [--root DIR] [--today YYYY-MM-DD]
//
// Pi-holes subscribe to lists/ on main by URL, so a rollback is a git revert on
// main (docs/ROLLBACK.md). The next scheduled run would rebuild and push the
// state that was just taken back. config/hold.json stops it:
//
//   { "reason": "rollback of b62f711: phishing feed swapped", "until": "2026-12-10" }
//
// no file          exit 0, the update runs
// valid hold       exit 0, HELD=1 into $GITHUB_ENV, a warning (the run stays
//                  green: a red run every 6 hours would teach people to ignore red)
// past "until",    exit 1 (red): a hold must not outlive the reason for it
// > 30 days, no reason, no date, not JSON
//
// The allowlist push is not held (the workflow skips this step for it).

const fs = require('fs');
const path = require('path');

const MAX_DAYS = 30;
const args = process.argv.slice(2);
const arg = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };

function main() {
  const root = path.resolve(arg('--root', path.join(__dirname, '..')));
  const today = arg('--today', new Date().toISOString().slice(0, 10));
  const file = path.join(root, 'config', 'hold.json');
  if (!fs.existsSync(file)) { console.log('no hold: the update runs'); return 0; }
  let h;
  try { h = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return red('Hold unreadable', `config/hold.json is not JSON (${e.message})`); }
  const reason = typeof h.reason === 'string' ? h.reason.trim() : '';
  if (!reason) return red('Hold unreadable', 'config/hold.json has no "reason"');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(h.until || '') || Number.isNaN(Date.parse(h.until))) return red('Hold unreadable', 'config/hold.json needs "until": "YYYY-MM-DD"');
  const days = (Date.parse(h.until) - Date.parse(today)) / 86400000;
  if (days < 0) return red('Hold expired', `the hold (${reason}) ended on ${h.until}: decide, then delete config/hold.json or extend it`);
  if (days > MAX_DAYS) return red('Hold too long', `"until" ${h.until} is more than ${MAX_DAYS} days ahead`);
  console.log(`::warning title=Update on hold::${clean(reason)} (until ${h.until}). Nothing is fetched, built or pushed; see docs/ROLLBACK.md`);
  if (process.env.GITHUB_ENV) fs.appendFileSync(process.env.GITHUB_ENV, 'HELD=1\n');
  return 0;
}
// workflow commands end at a newline: a reason must not start a second one
function clean(s) { return String(s).replace(/[\r\n]+/g, ' ').replace(/::/g, ': :'); }
function red(title, msg) { console.log(`::error title=${title}::${clean(msg)}`); return 1; }

try { process.exit(main()); } catch (e) { console.log(`::error title=Hold check crashed::${clean(e.message)}`); process.exit(1); }
