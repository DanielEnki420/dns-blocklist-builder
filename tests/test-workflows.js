'use strict';
// tests/test-workflows.js - the GitHub workflows keep their safety rules.
//   node --test tests/test-workflows.js
// Plain text checks (no YAML parser: the project has no dependencies).
// WORKFLOWS_DIR=<dir> runs them against other files (counter-checks).

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const dir = process.env.WORKFLOWS_DIR || path.join(root, '.github', 'workflows');
const files = fs.readdirSync(dir).filter(f => /\.ya?ml$/.test(f));
const read = f => fs.readFileSync(path.join(dir, f), 'utf8');
const update = () => read('update-lists.yml');

test('every action is pinned to a full commit SHA with its version as a comment', () => {
  let n = 0;
  for (const f of files) for (const line of read(f).split('\n')) {
    const m = line.match(/^\s*(?:-\s*)?uses:\s*(\S+)(.*)$/);
    if (!m) continue;
    n++;
    assert.match(m[1], /^[\w.-]+\/[\w.\/-]+@[0-9a-f]{40}$/, `${f}: ${m[1]} is not pinned to a SHA`);
    assert.match(m[2], /#\s*v\d+(\.\d+)*/, `${f}: ${m[1]} has no "# vX.Y.Z" comment`);
  }
  assert.ok(n >= 6, `only ${n} uses: lines found`);
});

test('no workflow runs on pull_request_target', () => {
  for (const f of files) assert.doesNotMatch(read(f).replace(/#.*$/gm, ""), /pull_request_target/, f);
});

test('workflows grant nothing by default; write access only in the update job', () => {
  for (const f of files) assert.match(read(f), /^permissions: \{\}$/m, `${f}: no top-level "permissions: {}"`);
  for (const f of files) {
    const writes = read(f).match(/^\s+\w[\w-]*: write\b.*$/gm) || [];
    if (f === 'update-lists.yml') assert.deepStrictEqual(writes.map(s => s.trim().split('#')[0].trim()), ['contents: write'], f);
    else assert.deepStrictEqual(writes, [], `${f} asks for write access`);
  }
});

test('the update runs the tests and the quality gate before anything is pushed', () => {
  const y = update();
  const at = s => { const i = y.indexOf(s); assert.ok(i >= 0, `"${s}" missing`); return i; };
  assert.ok(at('node --test tests/') < at('git push'), 'tests after the push');
  assert.ok(at('node scripts/publish.js') < at('git push'), 'gate after the push');
  assert.doesNotMatch(y, /node generate-lists\.js/, 'lists built around the gate');
  assert.doesNotMatch(y, /git push --force|git push -f\b/);
});

test('workflow inputs reach shell scripts only through env', () => {
  for (const f of files) {
    const runs = read(f).split(/\n(?=\s*- name:|\s*- uses:)/).filter(s => /\brun: /.test(s));
    for (const block of runs) {
      const script = block.slice(block.indexOf('run:'));
      assert.doesNotMatch(script, /\$\{\{\s*github\.event\.(inputs|schedule|head_commit|pull_request)/, `${f}: event data pasted into a script`);
    }
  }
});

test('one concurrency group for every trigger of the update', () => {
  const y = update();
  assert.match(y, /^concurrency:\n\s+group: update-lists\n\s+cancel-in-progress: false/m);
});

test('the schedules match config/policy.json', () => {
  const policy = JSON.parse(fs.readFileSync(path.join(root, 'config', 'policy.json'), 'utf8'));
  const y = update();
  const crons = [...y.matchAll(/- cron: '([^']+)'/g)].map(m => m[1]);
  const cats = cron => {
    const m = y.match(new RegExp(`'schedule:${cron.replace(/[*]/g, '\\*')}'\\)\\s+args=\\(([^)]*)\\)`));
    return m ? m[1] : 'ALL';
  };
  const expect = { 'every 6 hours': /^\d+ \*\/6 \* \* \*$/, daily: /^\d+ \d+ \* \* \*$/, weekly: /^\d+ \d+ \* \* \d$/ };
  for (const [cat, p] of Object.entries(policy.categories)) {
    const hit = crons.filter(c => expect[p.schedule].test(c) && (cats(c) === 'ALL' || cats(c).split(/[ ,]/).includes(cat)));
    assert.ok(hit.length, `${cat} (${p.schedule}): no matching cron in update-lists.yml`);
  }
  assert.ok(crons.some(c => cats(c).includes('--cleanup')), 'no schedule runs the DNS cleanup');
});

test('dependabot keeps the pinned actions up to date', () => {
  const d = fs.readFileSync(path.join(root, '.github', 'dependabot.yml'), 'utf8');
  assert.match(d, /package-ecosystem: github-actions/);
});

test('container images in workflows are pinned by digest', () => {
  let n = 0;
  for (const f of files) for (const m of read(f).matchAll(/^\s*(?:docker run\b.*?\s)?([a-z0-9.\/-]+\/[a-z0-9.-]+)@(sha256:[0-9a-f]+)?/gm)) { n++; assert.match(m[2] || '', /^sha256:[0-9a-f]{64}$/, `${f}: ${m[1]}`); }
  for (const f of files) assert.doesNotMatch(read(f), /^\s+(?:prom\/prometheus|persesdev\/perses)(?::[\w.-]+)?\s*\\?$/m, `${f}: image by tag`);
  assert.ok(n >= 2, `only ${n} pinned images`);
});
