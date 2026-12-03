'use strict';
// tests/test-hold.js - the hold after a rollback (H-02).
//   node --test tests/test-hold.js
// Pi-holes subscribe to lists/ on main by URL. A rollback there is a git revert;
// without a hold the next scheduled run (every 6 hours) would rebuild and push
// the state that was just taken back. config/hold.json stops the scheduled
// update; it needs a reason and an end date, and turns the run red after it.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { root, tmp, rm } = require('./helpers');

const script = path.join(root, 'scripts', 'hold.js');
function run(hold, { today = '2026-12-03', env = {} } = {}) {
  const d = tmp('hold-');
  fs.mkdirSync(path.join(d, 'config'));
  if (hold !== undefined) fs.writeFileSync(path.join(d, 'config', 'hold.json'), typeof hold === 'string' ? hold : JSON.stringify(hold));
  const envFile = path.join(d, 'github-env');
  const r = spawnSync(process.execPath, [script, '--root', d, '--today', today], { encoding: 'utf8', env: { ...process.env, GITHUB_ENV: envFile, ...env } });
  const written = fs.existsSync(envFile) ? fs.readFileSync(envFile, 'utf8') : '';
  rm(d);
  return { ...r, written };
}

test('no hold file: the update runs', () => {
  const r = run(undefined);
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.written, /HELD=1/);
});

test('a valid hold stops the update, green with a warning that names the reason', () => {
  const r = run({ reason: 'rollback of b62f711: feed swapped', until: '2026-12-10' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.written, /^HELD=1$/m);
  assert.match(r.stdout, /::warning title=Update on hold::.*rollback of b62f711.*2026-12-10/);
});

test('a hold past its end date turns the run red instead of holding for ever', () => {
  const r = run({ reason: 'rollback', until: '2026-12-02' });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /::error title=Hold expired::/);
  assert.doesNotMatch(r.written, /HELD=1/);
});

test('a hold without reason or end date, or not JSON, is red, never silently ignored', () => {
  for (const h of [{ until: '2026-12-10' }, { reason: 'x' }, { reason: 'x', until: 'next week' }, 'not json']) {
    const r = run(h);
    assert.equal(r.status, 1, JSON.stringify(h));
    assert.doesNotMatch(r.written, /HELD=1/);
  }
});

test('a hold may last at most 30 days', () => {
  assert.equal(run({ reason: 'x', until: '2027-02-01' }).status, 1);
});

// the workflow honours it: every step that can change main checks HELD
const y = fs.readFileSync(path.join(root, '.github', 'workflows', 'update-lists.yml'), 'utf8');
const steps = y.split(/\n(?=      - name: )/);
const step = name => { const s = steps.find(x => x.startsWith(`      - name: ${name}`)); assert.ok(s, `step "${name}" missing`); return s; };

test('the update workflow checks the hold before it fetches, builds or pushes', () => {
  const h = step('Hold after a rollback');
  assert.match(h, /node scripts\/hold\.js/);
  assert.ok(y.indexOf('node scripts/hold.js') < y.indexOf('node fetch-domains.js'));
  for (const name of ['Fetch new domains', 'Build, check and stage', 'Commit and push', 'Fail if a source is down'])
    assert.match(step(name), /if: env\.HELD != '1'/, `${name} runs during a hold`);
});

test('an allowlist push is not held: removing a false positive is a safety action', () => {
  assert.match(step('Hold after a rollback'), /if: github\.event_name != 'push'/);
});
