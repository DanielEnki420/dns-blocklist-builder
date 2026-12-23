#!/usr/bin/env node
'use strict';
// scripts/publish.js - build the lists from data/domains.json and publish them,
// or publish nothing.
//
//   node scripts/publish.js [--lkg DIR] [--allow-delta "reason"] [--no-zone]
//
// generate into a staging directory (keeping the dates and RPZ serials of the
// live lists) -> scripts/promote.js (quality gate, swap, web data, snapshot).
// The working tree changes only when the gate passes.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const root = path.join(__dirname, '..');
const pass = process.argv.slice(2);

// returns the exit code: process.exit() in here would skip the cleanup of the
// staging directory (about 3 MB left in /tmp by every run)
function main() {
  const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'dnsbl-staging-'));
  try {
    const gen = spawnSync(process.execPath, [path.join(root, 'generate-lists.js'), '--out', staging, '--base', path.join(root, 'lists')], { stdio: 'inherit' });
    if (gen.status !== 0) { console.error('generation failed: nothing published'); return 1; }
    const run = spawnSync(process.execPath, [path.join(__dirname, 'promote.js'), '--from', staging, '--web', path.join(root, 'index.html'), ...pass], { stdio: 'inherit' });
    return run.status ?? 2;
  } finally { fs.rmSync(staging, { recursive: true, force: true }); }
}
process.exit(main());
