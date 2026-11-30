#!/usr/bin/env node
'use strict';
// scripts/legacy/migrate-index-to-db.js - ONE-TIME migration (30 Nov 2026)
//
// Read the old store (the `const CATS=[...]` literal in index.html plus
// auto-domains.json) from a git revision and write data/domains.json.
// It stays in the repository so the migration can be reproduced from history:
//
//   node scripts/legacy/migrate-index-to-db.js [REV=2608f2a] > data/domains.json
//
// Nothing is invented: hand-curated domains get no sources, no reason and
// confidence "unreviewed". first_seen is the committer date of the first commit
// of index.html that contained the domain (a fact from git, not a research
// result). The old literal is read in a vm sandbox without any globals, not
// with eval; the live pipeline no longer evaluates anything.

const { execFileSync } = require('child_process');
const vm = require('vm');
const path = require('path');
const root = path.join(__dirname, '..', '..');
const REV = process.argv[2] || '2608f2a';
const git = (...a) => execFileSync('git', ['-C', root, ...a], { encoding: 'utf8', maxBuffer: 1 << 28 });

const catsOf = rev => {
  const html = git('show', `${rev}:index.html`);
  const m = html.match(/const CATS=(\[[\s\S]*?\]);/);
  return m ? vm.runInNewContext('(' + m[1] + ')', Object.create(null), { timeout: 2000 }) : [];
};

// first appearance of every domain, oldest commit first
const first = new Map();
const revs = git('log', '--reverse', '--format=%H %cs', REV, '--', 'index.html').trim().split('\n').map(l => l.split(' '));
for (const [h, date] of revs) {
  for (const c of catsOf(h)) for (const d of c.domains) if (!first.has(d)) first.set(d, date);
}

const cats = catsOf(REV);
let auto = {};
try { auto = JSON.parse(git('show', `${REV}:auto-domains.json`)).domains; } catch { /* none */ }
const AUTO = new Set(['tracking', 'malware', 'phishing']);

const seen = new Set();
const domains = [];
for (const c of cats) {
  for (const d of c.domains) {
    if (seen.has(d)) continue; // exact duplicate across categories: first wins
    seen.add(d);
    const tracked = AUTO.has(c.id) && auto[c.id] && d in auto[c.id];
    domains.push({
      domain: d,
      category: c.id,
      origin: AUTO.has(c.id) ? (tracked ? 'auto' : 'hand') : 'hand',
      reason: null,
      sources: [],
      first_seen: first.get(d) || null,
      last_seen: null,
      last_reviewed: null,
      confidence: 'unreviewed',
      ...(tracked ? { missed_runs: auto[c.id][d] } : {}),
    });
  }
}
domains.sort((a, b) => (a.domain < b.domain ? -1 : a.domain > b.domain ? 1 : 0));

const out = {
  schema_version: 1,
  about: 'Source of truth for the blocklists. Written by fetch-domains.js and edited by hand for the hand-curated categories; index.html and lists/ are generated from it (node scripts/build.js). Provenance fields are only filled with facts: a source appears in `sources` only when a run actually saw the domain there.',
  migrated: { date: '2026-11-30', from: `git ${REV}`, note: 'Hand-curated domains have no per-domain evidence in the old store: sources [], reason null, confidence "unreviewed". first_seen = date of the first commit that contained the domain.' },
  categories: cats.map(c => ({
    id: c.id, kind: AUTO.has(c.id) ? 'auto' : 'hand', color: c.color, bg: c.bg, name: c.name, desc: c.desc,
  })),
  domains,
};
process.stdout.write(JSON.stringify(out, null, 1) + '\n');
