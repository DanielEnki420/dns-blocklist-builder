#!/usr/bin/env node
'use strict';
// scripts/rollback.js - go back to a last-known-good snapshot.
//
//   node scripts/rollback.js --lkg DIR [--to ID] [--lists lists] [--db data/domains.json | --no-db] [--web index.html] [--list]
//
// Without --to: the version before the live one; run it again to go back one more.
// The snapshot is checked against its own manifest, run through the quality
// gate again, and only then replaces the live lists (and, when it has one, the
// database and the web tool's data). The state that was live is kept as a
// snapshot first, so a rollback can itself be undone (--to that snapshot).
// --no-db (the Pi): lists only; the database and index.html are left alone. The
// same goes for a snapshot without a database: the Pi's data/domains.json is as old
// as its software, saved next to newer lists it would make the undo fail the gate.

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
  const dbFile = path.resolve(arg('--db', dbm.DB_PATH));
  const id = arg('--to') ?? lkg.previous(lkgDir, to);
  if (!id) { console.error(`no older version in ${lkgDir}: nothing to go back to (--list shows the snapshots)`); return 1; }
  const snap = lkg.restore(lkgDir, id);
  const noDb = args.includes('--no-db') || !snap.db;
  const policy = JSON.parse(fs.readFileSync(path.join(root, 'config', 'policy.json'), 'utf8'));
  const db = noDb ? null : dbm.load(snap.db);
  const result = runGate({ listsDir: snap.lists, db, policy, zoneCheck: 'off' });
  if (result.status !== 'pass') { console.error(`snapshot ${snap.id} fails the quality gate: ${result.checks.filter(c => c.status === 'fail').map(c => c.message).join('; ')}`); return 1; }

  if (fs.existsSync(path.join(to, 'manifest.json'))) {
    const before = lkg.snapshot(to, lkgDir, { dbFile: !noDb && fs.existsSync(dbFile) ? dbFile : null, keep: 10, note: `before rollback to ${snap.id}`, protect: [snap.id] });
    console.log(`state before the rollback saved as ${before}`);
  }
  const staged = `${to}.rollback-${process.pid}`;
  fs.rmSync(staged, { recursive: true, force: true });
  lkg.copyDir(snap.lists, staged);
  lkg.swap(staged, to);
  if (!noDb) {
    fs.copyFileSync(snap.db, `${dbFile}.tmp`); fs.renameSync(`${dbFile}.tmp`, dbFile);
    const web = path.resolve(arg('--web', dbm.INDEX_PATH));
    if (fs.existsSync(web)) fs.writeFileSync(web, dbm.embed(fs.readFileSync(web, 'utf8'), db));
  }
  fs.writeFileSync(path.join(lkgDir, 'current.json'), JSON.stringify({ id: snap.id }) + '\n');
  console.log(`rolled back to ${snap.id}: ${result.stats.domains} domains live in ${to}`);
  return 0;
}
try { process.exit(main()); } catch (e) { console.error('rollback failed: ' + (e.stack || e.message)); process.exit(2); }
