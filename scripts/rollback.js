#!/usr/bin/env node
'use strict';
// scripts/rollback.js - go back to a last-known-good snapshot.
//
//   node scripts/rollback.js --lkg DIR [--to ID] [--lists lists] [--db data/domains.json | --no-db] [--web index.html] [--list]
//
// The snapshot is checked against its own manifest, run through the quality
// gate again, and only then replaces the live lists (and, when it has one, the
// database and the web tool's data). The state that was live is kept as a
// snapshot first, so a rollback can itself be undone.
// --no-db (the Pi): lists only; the database and index.html are left alone.

const fs   = require('fs');
const path = require('path');
const { runGate } = require('../lib/gate');
const lkg  = require('../lib/lkg');
const dbm  = require('../lib/db');

const root = path.join(__dirname, '..');
const args = process.argv.slice(2);
const arg = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };

function main() {
  const lkgDir = path.resolve(arg('--lkg', path.join(root, '.lkg')));
  if (args.includes('--list')) {
    for (const id of lkg.list(lkgDir)) console.log(id);
    return 0;
  }
  const to = path.resolve(arg('--lists', path.join(root, 'lists')));
  const noDb = args.includes('--no-db');
  const dbFile = path.resolve(arg('--db', dbm.DB_PATH));
  const snap = lkg.restore(lkgDir, arg('--to'));
  const policy = JSON.parse(fs.readFileSync(path.join(root, 'config', 'policy.json'), 'utf8'));
  const db = snap.db && !noDb ? dbm.load(snap.db) : null;
  const result = runGate({ listsDir: snap.lists, db, policy, zoneCheck: 'off' });
  if (result.status !== 'pass') { console.error(`snapshot ${snap.id} fails the quality gate: ${result.checks.filter(c => c.status === 'fail').map(c => c.message).join('; ')}`); return 1; }

  if (fs.existsSync(path.join(to, 'manifest.json'))) {
    const before = lkg.snapshot(to, lkgDir, { dbFile: !noDb && fs.existsSync(dbFile) ? dbFile : null, keep: 10, note: `before rollback to ${snap.id}` });
    console.log(`state before the rollback saved as ${before}`);
  }
  const staged = `${to}.rollback-${process.pid}`;
  fs.rmSync(staged, { recursive: true, force: true });
  lkg.copyDir(snap.lists, staged);
  lkg.swap(staged, to);
  if (snap.db && !noDb) {
    fs.copyFileSync(snap.db, `${dbFile}.tmp`); fs.renameSync(`${dbFile}.tmp`, dbFile);
    const web = path.resolve(arg('--web', dbm.INDEX_PATH));
    if (fs.existsSync(web)) fs.writeFileSync(web, dbm.embed(fs.readFileSync(web, 'utf8'), db));
  }
  fs.writeFileSync(path.join(lkgDir, 'current.json'), JSON.stringify({ id: snap.id }) + '\n');
  console.log(`rolled back to ${snap.id}: ${result.stats.domains} domains live in ${to}`);
  return 0;
}
try { process.exit(main()); } catch (e) { console.error('rollback failed: ' + (e.stack || e.message)); process.exit(2); }
