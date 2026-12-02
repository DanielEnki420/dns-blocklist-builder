#!/usr/bin/env node
'use strict';
// scripts/quality-gate.js - may these lists be published? Exit 0 = yes.
//
//   node scripts/quality-gate.js [--lists lists] [--db data/domains.json | --no-db]
//        [--previous DIR|FILE] [--previous-ref GITREF] [--allow-delta "reason"]
//        [--report FILE] [--run-report FILE] [--summary FILE] [--no-zone]
//
// --report      deterministic JSON (the same lists give the same bytes): what
//               lists/quality-report.json holds
// --run-report  everything of this run, with the delta against the previous lists
// --previous    a lists directory or a manifest.json to compare against;
//               --previous-ref reads lists/manifest.json from a git revision
// --allow-delta publishes despite a failed delta check; the reason is recorded.
//               A failed gate in every other respect cannot be overridden.
//
// Fail closed: a crash is a failed gate.

const fs   = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { runGate, deterministic, readPreviousSets } = require('../lib/gate');
const dbm = require('../lib/db');

const root = path.join(__dirname, '..');
const args = process.argv.slice(2);
const arg = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
const flag = n => args.includes(n);

function main() {
  const listsDir = path.resolve(arg('--lists', path.join(root, 'lists')));
  const policy = JSON.parse(fs.readFileSync(path.join(root, 'config', 'policy.json'), 'utf8'));
  const db = flag('--no-db') ? null : dbm.load(path.resolve(arg('--db', dbm.DB_PATH)));

  // the previous domains themselves, not only their counts: a directory or a git
  // revision gives both; a bare manifest.json gives counts only (said in the report)
  let previousManifest, previousSets;
  const prev = arg('--previous');
  const ref = arg('--previous-ref');
  if (prev) {
    const isDir = fs.statSync(prev).isDirectory();
    const f = isDir ? path.join(prev, 'manifest.json') : prev;
    if (fs.existsSync(f)) previousManifest = JSON.parse(fs.readFileSync(f, 'utf8'));
    if (previousManifest && isDir) previousSets = readPreviousSets(prev);
  } else if (ref) {
    const show = rel => { try { return execFileSync('git', ['-C', root, 'show', `${ref}:lists/${rel}`], { encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return null; } };
    const m = show('manifest.json');
    if (m !== null) { previousManifest = JSON.parse(m); previousSets = readPreviousSets(null, show); }
  }

  const result = runGate({ listsDir, db, previousManifest, previousSets, policy, allowDelta: arg('--allow-delta'),
                           zoneCheck: flag('--no-zone') ? 'off' : 'auto' });

  const icon = { pass: '✓', fail: '✗', warn: '!', skip: '-' };
  for (const c of result.checks) console.log(`${icon[c.status]} ${c.id.padEnd(11)} ${c.message}`);
  console.log(`\nquality gate: ${result.status.toUpperCase()}`);

  const w = (f, o) => { if (f) { fs.mkdirSync(path.dirname(path.resolve(f)), { recursive: true }); fs.writeFileSync(f, JSON.stringify(o, null, 1) + '\n'); } };
  w(arg('--report'), deterministic(result));
  w(arg('--run-report'), { ...result, checked_at: new Date().toISOString() });
  const sum = arg('--summary') || process.env.GITHUB_STEP_SUMMARY;
  if (sum) fs.appendFileSync(sum, ['### Quality gate: ' + result.status.toUpperCase(), '', '| | Check | Result |', '|---|---|---|',
    ...result.checks.map(c => `| ${icon[c.status]} | ${c.id} | ${c.message.replace(/\|/g, '\\|')} |`), ''].join('\n') + '\n');
  return result.status === 'pass' ? 0 : 1;
}

try { process.exit(main()); } catch (e) { console.error('quality gate crashed (counts as failed): ' + (e.stack || e.message)); process.exit(2); }
