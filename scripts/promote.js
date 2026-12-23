#!/usr/bin/env node
'use strict';
// scripts/promote.js - put a directory of lists live, but only if it passes the gate.
//
//   node scripts/promote.js --from STAGING [--to lists] [--lkg DIR] [--keep 5]
//        [--db data/domains.json | --no-db] [--allow-delta "reason"] [--web index.html]
//        [--releases N] [--reviewed docs/removed-domains.json]
//
// 1. quality gate on STAGING, compared with the lists that are live now
// 2. if it fails: exit 1, the live lists are not touched
// 3. else the live directory is replaced in one rename, the web tool's embedded
//    data is brought in step (--web), and with --lkg a last-known-good snapshot
//    is taken (and pruned to --keep).
// --releases N: STAGING is N published releases ahead of the live lists (a Pi that
// missed some); the limits of the delta check are per release and add up.
// --reviewed FILE: the hand-curated domains taken out on purpose; they and moves
// between hand-curated categories do not count as lost. For the Pi: publish.js does
// not pass it, a large change needs --allow-delta there.
// Used by scripts/publish.js (repository) and by the Pi's update-data.sh.

const fs   = require('fs');
const path = require('path');
const { runGate, deterministic, readPreviousSets, readReviewed } = require('../lib/gate');
const lkg  = require('../lib/lkg');
const dbm  = require('../lib/db');

const root = path.join(__dirname, '..');
const args = process.argv.slice(2);
const arg = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
const flag = n => args.includes(n);

function main() {
  const from = path.resolve(arg('--from', ''));
  const to   = path.resolve(arg('--to', path.join(root, 'lists')));
  const lkgDir = arg('--lkg') && path.resolve(arg('--lkg'));
  if (!arg('--from') || !fs.existsSync(path.join(from, 'manifest.json'))) { console.error('--from DIR with a manifest.json is required'); return 2; }
  const policy = JSON.parse(fs.readFileSync(path.join(root, 'config', 'policy.json'), 'utf8'));
  const db = flag('--no-db') ? null : dbm.load(path.resolve(arg('--db', dbm.DB_PATH)));
  let previousManifest;
  let previousSets;
  try { previousManifest = JSON.parse(fs.readFileSync(path.join(to, 'manifest.json'), 'utf8')); } catch { /* first publication */ }
  if (previousManifest) previousSets = readPreviousSets(to);

  let reviewed;
  if (arg('--reviewed')) {
    try { reviewed = readReviewed(fs.readFileSync(arg('--reviewed'), 'utf8')); }
    catch (e) { console.error(`${arg('--reviewed')} not used, every removed domain counts: ${e.message}`); }
  }

  const result = runGate({ listsDir: from, db, previousManifest, previousSets, policy, allowDelta: arg('--allow-delta'), releases: Number(arg('--releases', 1)), reviewed, zoneCheck: flag('--no-zone') ? 'off' : 'auto' });
  const icon = { pass: '✓', fail: '✗', warn: '!', skip: '-' };
  for (const c of result.checks) console.log(`${icon[c.status]} ${c.id.padEnd(11)} ${c.message}`);
  if (arg('--run-report')) fs.mkdirSync(path.dirname(path.resolve(arg('--run-report'))), { recursive: true }), fs.writeFileSync(arg('--run-report'), JSON.stringify({ ...result, checked_at: new Date().toISOString() }, null, 1) + '\n');
  if (result.status !== 'pass') {
    console.error(`\nquality gate FAILED: ${to} stays as it is`);
    return 1;
  }
  // the committed report describes the full check (with the database): a lists-only check on the Pi keeps it
  if (db) fs.writeFileSync(path.join(from, 'quality-report.json'), JSON.stringify(deterministic(result), null, 1) + '\n');
  // the report is a published file like the others: list it in the manifest check by name
  const unchanged = previousManifest && JSON.stringify(previousManifest.files) === JSON.stringify(JSON.parse(fs.readFileSync(path.join(from, 'manifest.json'), 'utf8')).files);

  const staged = `${to}.new-${process.pid}`;
  fs.rmSync(staged, { recursive: true, force: true });
  lkg.copyDir(from, staged);
  lkg.swap(staged, to);
  console.log(`\npromoted: ${result.stats.domains} domains live in ${to}${unchanged ? ' (unchanged)' : ''}`);

  const web = arg('--web');
  if (web && db) {
    const html = fs.readFileSync(web, 'utf8'), next = dbm.embed(html, db);
    if (next !== html) { fs.writeFileSync(web, next); console.log(`${web}: embedded data updated`); }
  }
  if (lkgDir) {
    const id = lkg.snapshot(to, lkgDir, { dbFile: db ? path.resolve(arg('--db', dbm.DB_PATH)) : null, keep: Number(arg('--keep', 5)) });
    console.log(`last-known-good: ${id}`);
  }
  return 0;
}
try { process.exit(main()); } catch (e) { console.error('promote crashed (live lists untouched unless it says promoted): ' + (e.stack || e.message)); process.exit(2); }
