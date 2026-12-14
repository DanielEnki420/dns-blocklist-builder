'use strict';
// tests/test-gate.js - the quality gate, publishing, last-known-good and rollback
//
//   node --test tests/test-gate.js
//
// Every test builds lists in a temporary copy of the repository. The gate is
// tried on lists that were damaged on purpose: each damage must make it fail,
// and the live lists must stay as they were.

const test   = require('node:test');
const assert = require('node:assert/strict');
const fs     = require('node:fs');
const path   = require('node:path');
const crypto = require('node:crypto');
const { execFileSync, spawnSync } = require('node:child_process');
const { root, copyRepo, tmp, rm } = require('./helpers');
const dbm = require('../lib/db');
const { runGate } = require('../lib/gate');
const { FORMATS } = require('../lib/formats');

const policy = JSON.parse(fs.readFileSync(path.join(root, 'config', 'policy.json'), 'utf8'));

// a repository copy with lists generated and published once
function repo() {
  const dir = copyRepo(tmp('gate-'));
  node(dir, 'scripts/publish.js', '--lkg', path.join(dir, '.lkg'), '--no-zone');
  return dir;
}
const node = (cwd, ...args) => execFileSync(process.execPath, args, { cwd, stdio: 'pipe', encoding: 'utf8' });
const nodeFail = (cwd, ...args) => { const r = spawnSync(process.execPath, args, { cwd, encoding: 'utf8' }); return r; };
const sha = f => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const treeHash = dir => { const out = {}; (function w(d) { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) w(p); else out[path.relative(dir, p)] = sha(p); } })(dir); return out; };
const gate = (dir, extra = {}) => runGate({ listsDir: path.join(dir, 'lists'), db: dbm.load(path.join(dir, 'data', 'domains.json')), policy, zoneCheck: 'off', ...extra });
const failedIds = r => r.checks.filter(c => c.status === 'fail').map(c => c.id);

// damage a file and fix its sha256 in the manifest, so only the content check can catch it
function damage(dir, rel, fn) {
  const f = path.join(dir, 'lists', rel);
  const text = fn(fs.readFileSync(f, 'utf8'));
  fs.writeFileSync(f, text);
  const mf = path.join(dir, 'lists', 'manifest.json');
  const m = JSON.parse(fs.readFileSync(mf, 'utf8'));
  m.files[rel].sha256 = crypto.createHash('sha256').update(text).digest('hex');
  fs.writeFileSync(mf, JSON.stringify(m));
}
const lines = (t) => t.split('\n');

const dir = repo();
test.after(() => rm(dir));

test('freshly published lists pass every check', () => {
  const r = gate(dir);
  assert.equal(r.status, 'pass', JSON.stringify(r.checks.filter(c => c.status === 'fail')));
  assert.deepEqual(r.checks.map(c => c.id), ['manifest', 'syntax', 'duplicates', 'identical', 'domains', 'protected', 'categories', 'database', 'zone', 'delta']);
});

test('all six combined formats hold the same domains, and as many as the database', () => {
  const db = dbm.load(path.join(dir, 'data', 'domains.json'));
  const { parseList } = require('../lib/formats');
  for (const f of FORMATS) {
    const { domains, bad } = parseList(f.ext, fs.readFileSync(path.join(dir, 'lists', `blocklist-all.${f.ext}`), 'utf8'));
    assert.deepEqual(bad, [], f.ext);
    assert.equal(domains.size, db.domains.length, f.ext);
  }
});

test('a changed byte makes the manifest check fail', () => {
  const d = copyRepo(tmp('gate-m-')); fs.cpSync(path.join(dir, 'lists'), path.join(d, 'lists'), { recursive: true });
  try {
    fs.appendFileSync(path.join(d, 'lists', 'blocklist-all.hosts.txt'), '0.0.0.0 injected.example\n');
    assert.deepEqual(failedIds(gate(d)), ['manifest']);
  } finally { rm(d); }
});

const mutants = [
  ['a domain missing in one format', 'blocklist-all.adguard.txt', t => lines(t).filter((l, i, a) => i !== a.findIndex(x => x.startsWith('||'))).join('\n'), ['syntax', 'identical']],
  ['an extra domain in one format', 'blocklist-all.dnsmasq.conf', t => t + 'address=/extra-domain.example/0.0.0.0\n', ['syntax', 'identical']],
  ['a duplicate line', 'blocklist-all.hosts.txt', t => t + lines(t).find(l => l.startsWith('0.0.0.0 ')) + '\n', ['syntax', 'duplicates']],
  ['a line that is no rule', 'blocklist-all.pihole.txt', t => t + 'this is not a domain\n', ['syntax']],
  ['a hosts line with a wrong address', 'blocklist-all.hosts.txt', t => t.replace(/^0\.0\.0\.0 /m, '127.0.0.1 '), ['syntax']],
  ['a "#" comment in the RPZ zone', 'blocklist-all.rpz.txt', t => t + '# comment\n', ['syntax']],
  ['an RPZ rule without its "*." twin', 'blocklist-all.rpz.txt', t => lines(t).filter((l, i, a) => i !== a.findIndex(x => x.startsWith('*.'))).join('\n'), ['syntax']],
  ['a public suffix in every format', null, null, ['protected', 'database']],
];
for (const [name, rel, fn, expect] of mutants) {
  test(`the gate fails on ${name}`, () => {
    const d = copyRepo(tmp('gate-x-')); fs.cpSync(path.join(dir, 'lists'), path.join(d, 'lists'), { recursive: true });
    try {
      if (rel) damage(d, rel, fn);
      else for (const f of FORMATS) damage(d, `blocklist-all.${f.ext}`, t => t + f.fn('github.io') + '\n');
      const r = gate(d, { db: dbm.load(path.join(dir, 'data', 'domains.json')) });
      assert.equal(r.status, 'fail', name);
      for (const id of expect) assert.ok(failedIds(r).includes(id), `${name}: expected "${id}" to fail, failed: ${failedIds(r)}`);
    } finally { rm(d); }
  });
}

test('the gate fails when a category no longer adds up to the combined list', () => {
  const d = copyRepo(tmp('gate-c-')); fs.cpSync(path.join(dir, 'lists'), path.join(d, 'lists'), { recursive: true });
  try {
    for (const f of FORMATS) damage(d, `by-category/rt.${f.ext}`, t => { const l = lines(t); const i = l.findIndex((x, k) => k > 8 && x && !/^[#;$@]/.test(x)); l.splice(i, 1); return l.join('\n'); });
    assert.ok(failedIds(gate(d)).includes('categories'));
  } finally { rm(d); }
});

test('the gate fails when the lists are not what the database says', () => {
  const d = copyRepo(tmp('gate-d-')); fs.cpSync(path.join(dir, 'lists'), path.join(d, 'lists'), { recursive: true });
  try {
    const db = dbm.load(path.join(dir, 'data', 'domains.json')); db.domains.pop();
    const r = gate(d, { db });
    assert.ok(failedIds(r).includes('database'));
  } finally { rm(d); }
});

// ── delta against the previous publication ───────────────────────────────────
const manifestOf = d => JSON.parse(fs.readFileSync(path.join(d, 'lists', 'manifest.json'), 'utf8'));

test('delta: a list that lost 40% of the previous one is not published', () => {
  const prev = manifestOf(dir); prev.domains = Math.ceil(prev.domains / 0.6);
  const r = gate(dir, { previousManifest: prev });
  assert.deepEqual(failedIds(r), ['delta']);
  assert.match(r.checks.at(-1).message, /less than 70%/);
});

test('delta: a list that grew by more than half is not published', () => {
  const prev = manifestOf(dir); prev.domains = Math.floor(prev.domains / 1.7);
  assert.match(gate(dir, { previousManifest: prev }).checks.at(-1).message, /above the previous/);
});

test('delta: a category that halves fails, even when the total is within limits', () => {
  const prev = manifestOf(dir); prev.categories.phishing *= 3;
  const r = gate(dir, { previousManifest: prev });
  assert.deepEqual(failedIds(r), ['delta']);
  assert.match(r.checks.at(-1).message, /category phishing/);
});

test('delta: a floor under the minimum size fails even with no previous lists', () => {
  const r = runGate({ listsDir: path.join(dir, 'lists'), db: null, policy: { gate: { min_total_domains: 99999 } }, zoneCheck: 'off' });
  assert.deepEqual(failedIds(r), ['delta']);
});

test('delta: --allow-delta publishes anyway, and says so in the report', () => {
  const prev = manifestOf(dir); prev.domains = prev.domains * 3;
  const r = gate(dir, { previousManifest: prev, allowDelta: 'review of 2026-12-01: sources were cleaned up' });
  assert.equal(r.status, 'pass');
  assert.match(r.checks.at(-1).message, /OVERRIDDEN \(review of 2026-12-01/);
});

test('--allow-delta cannot override any other failure', () => {
  const d = copyRepo(tmp('gate-o-')); fs.cpSync(path.join(dir, 'lists'), path.join(d, 'lists'), { recursive: true });
  try {
    damage(d, 'blocklist-all.pihole.txt', t => t + 'garbage line\n');
    assert.equal(gate(d, { allowDelta: 'whatever' }).status, 'fail');
  } finally { rm(d); }
});

// ── publish: nothing goes live when the gate fails ───────────────────────────

test('publish with an invalid database changes nothing and exits non-zero', () => {
  const d = repo();
  try {
    const before = treeHash(path.join(d, 'lists')), idxBefore = sha(path.join(d, 'index.html'));
    const db = dbm.load(path.join(d, 'data', 'domains.json'));
    db.domains.push({ ...db.domains[5], domain: 'github.io' });
    dbm.save(db, path.join(d, 'data', 'domains.json'));
    const r = nodeFail(d, 'scripts/publish.js', '--lkg', path.join(d, '.lkg'), '--no-zone');
    assert.notEqual(r.status, 0);
    assert.deepEqual(treeHash(path.join(d, 'lists')), before, 'the live lists changed');
    assert.equal(sha(path.join(d, 'index.html')), idxBefore, 'index.html changed');
  } finally { rm(d); }
});

test('publish whose delta check fails leaves lists/ untouched; with --allow-delta it goes live', () => {
  const d = repo();
  try {
    const db = dbm.load(path.join(d, 'data', 'domains.json'));
    db.domains = db.domains.filter(r => r.category !== 'phishing');  // 1020 of 2275 gone: -45%
    dbm.save(db, path.join(d, 'data', 'domains.json'));
    const before = treeHash(path.join(d, 'lists'));
    const r = nodeFail(d, 'scripts/publish.js', '--no-zone');
    assert.equal(r.status, 1);
    assert.match(r.stdout, /✗ delta/);
    assert.deepEqual(treeHash(path.join(d, 'lists')), before);
    const ok = nodeFail(d, 'scripts/publish.js', '--no-zone', '--allow-delta', 'test: phishing removed on purpose');
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
    assert.equal(manifestOf(d).categories.phishing, 0);
  } finally { rm(d); }
});

test('a successful publish updates the web tool and writes a deterministic quality report', () => {
  const d = repo();
  try {
    const db = dbm.load(path.join(d, 'data', 'domains.json'));
    const first = db.domains.find(r => r.category === 'tracking');
    db.domains = db.domains.filter(r => r !== first);
    dbm.save(db, path.join(d, 'data', 'domains.json'));
    node(d, 'scripts/publish.js', '--no-zone');
    assert.ok(!fs.readFileSync(path.join(d, 'index.html'), 'utf8').includes(`"${first.domain}"`));
    const report = path.join(d, 'lists', 'quality-report.json');
    const a = fs.readFileSync(report, 'utf8');
    node(d, 'scripts/publish.js', '--no-zone');
    assert.equal(fs.readFileSync(report, 'utf8'), a, 'the report changes without a change in the lists');
    const j = JSON.parse(a);
    assert.equal(j.status, 'pass');
    assert.equal(j.domains, db.domains.length);
    assert.doesNotMatch(a, /checked_at|\d{2}:\d{2}:\d{2}/, 'a clock inside the committed report');
  } finally { rm(d); }
});

// ── last-known-good and rollback ─────────────────────────────────────────────

test('rollback restores the previous state byte for byte (lists, database, web tool)', () => {
  const d = repo();
  try {
    const lkgDir = path.join(d, '.lkg');
    const good = { lists: treeHash(path.join(d, 'lists')), db: sha(path.join(d, 'data', 'domains.json')), idx: sha(path.join(d, 'index.html')) };
    // a second, different, valid publication (one category loses a few domains)
    const db = dbm.load(path.join(d, 'data', 'domains.json'));
    db.domains = db.domains.filter(r => !(r.category === 'tracking' && r.origin === 'auto' && r.domain < 'b'));
    dbm.save(db, path.join(d, 'data', 'domains.json'));
    node(d, 'scripts/publish.js', '--lkg', lkgDir, '--no-zone');
    assert.notDeepEqual(treeHash(path.join(d, 'lists')), good.lists, 'the second publication changed nothing');
    assert.equal(fs.readdirSync(lkgDir).filter(x => !x.endsWith('.json')).length, 2, 'two snapshots');

    const ids = node(d, 'scripts/rollback.js', '--lkg', lkgDir, '--list').trim().split('\n');
    node(d, 'scripts/rollback.js', '--lkg', lkgDir, '--to', ids[ids.length - 1]);   // the oldest

    assert.deepEqual(treeHash(path.join(d, 'lists')), good.lists, 'lists differ from the good state');
    assert.equal(sha(path.join(d, 'data', 'domains.json')), good.db, 'database differs');
    assert.equal(sha(path.join(d, 'index.html')), good.idx, 'index.html differs');
    assert.equal(gate(d).status, 'pass', 'the restored state fails the gate');
    // the state before the rollback is kept, so the rollback can be undone
    assert.ok(fs.readdirSync(lkgDir).some(x => x.endsWith('.tmp') === false && fs.existsSync(path.join(lkgDir, x, 'snapshot.json')) && /before rollback/.test(fs.readFileSync(path.join(lkgDir, x, 'snapshot.json'), 'utf8'))));
  } finally { rm(d); }
});

test('rollback refuses a damaged snapshot and leaves the live lists alone', () => {
  const d = repo();
  try {
    const lkgDir = path.join(d, '.lkg');
    const [id] = fs.readdirSync(lkgDir).filter(x => fs.existsSync(path.join(lkgDir, x, 'snapshot.json')));
    fs.appendFileSync(path.join(lkgDir, id, 'lists', 'blocklist-all.hosts.txt'), '0.0.0.0 tampered.example\n');
    const before = treeHash(path.join(d, 'lists'));
    const r = nodeFail(d, 'scripts/rollback.js', '--lkg', lkgDir);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /damaged/);
    assert.deepEqual(treeHash(path.join(d, 'lists')), before);
  } finally { rm(d); }
});

test('snapshots are pruned to the number asked for', () => {
  const d = repo();
  try {
    const lkg = require('../lib/lkg');
    for (let i = 0; i < 4; i++) { lkg.snapshot(path.join(d, 'lists'), path.join(d, '.lkg'), { keep: 3 }); }
    assert.ok(lkg.list(path.join(d, '.lkg')).length <= 3);
  } finally { rm(d); }
});

// ── the committed lists ──────────────────────────────────────────────────────

test('the lists in this repository pass the gate', () => {
  const r = runGate({ listsDir: path.join(root, 'lists'), db: dbm.load(), policy, zoneCheck: 'off' });
  assert.equal(r.status, 'pass', JSON.stringify(r.checks.filter(c => c.status === 'fail')));
});

test('lists/blocklist-all.pihole.txt keeps its path and format (Pi-hole instances subscribe to it)', () => {
  const t = fs.readFileSync(path.join(root, 'lists', 'blocklist-all.pihole.txt'), 'utf8').split('\n');
  assert.ok(t[0].startsWith('# ====='));
  const rules = t.filter(l => l && !l.startsWith('#'));
  assert.ok(rules.length >= 1000);
  for (const l of rules) assert.match(l, /^[a-z0-9.-]+$/);
});

test('snapshots copy only plain files: a symlink in the lists is refused', () => {
  const lkg = require('../lib/lkg');
  const d = fs.mkdtempSync(path.join(require('os').tmpdir(), 'lkg-link-'));
  try {
    fs.mkdirSync(path.join(d, 'src'));
    fs.writeFileSync(path.join(d, 'src', 'a.txt'), 'x');
    fs.symlinkSync('/etc/hosts', path.join(d, 'src', 'b.txt'));
    assert.throws(() => lkg.copyDir(path.join(d, 'src'), path.join(d, 'dst')), /neither a file nor a directory/);
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

// ── H-01: the delta compares the domains themselves, not only their number ───
// A source that swaps its content (hijacked feed, wrong file behind the same URL)
// keeps the counts and passed the count-only check unseen.

// replace `fraction` of the domains of `cat` by as many new names: the count stays
let exchanges = 0;
function exchange(d, cat, fraction) {
  const tag = ++exchanges;
  const f = path.join(d, 'data', 'domains.json');
  const db = dbm.load(f);
  const recs = db.domains.filter(r => r.category === cat && !r.domain.endsWith('.exchanged-feed.com'));
  const n = Math.ceil(recs.length * fraction);
  recs.slice(0, n).forEach((r, i) => { r.domain = `swap${tag}-${cat}-${i}.exchanged-feed.com`; });
  db.domains.sort((a, b) => a.domain < b.domain ? -1 : a.domain > b.domain ? 1 : 0);
  dbm.save(db, f);
  return n;
}

test('delta: a mass exchange of domains with the same count is not published', () => {
  const d = repo();
  try {
    const before = treeHash(path.join(d, 'lists'));
    const countBefore = manifestOf(d).categories.phishing;
    exchange(d, 'phishing', 1);
    const r = nodeFail(d, 'scripts/publish.js', '--no-zone');
    assert.equal(r.status, 1, 'publish must refuse: ' + r.stdout);
    assert.match(r.stdout, /✗ delta .*phishing/);
    assert.match(r.stdout, /phishing: \+\d+ -\d+/);
    assert.deepEqual(treeHash(path.join(d, 'lists')), before, 'live lists untouched');
    assert.equal(manifestOf(d).categories.phishing, countBefore);
  } finally { rm(d); }
});

test('delta: the limits are configurable and the report lists added and removed per category', () => {
  const d = repo();
  try {
    // a share that stays under max_new_per_run however large tracking grows, and above the stricter 10% below
    const size = JSON.parse(fs.readFileSync(path.join(d, 'data', 'domains.json'), 'utf8')).domains.filter(r => r.category === 'tracking').length;
    const share = Math.min(0.2, 90 / size);
    const n = exchange(d, 'tracking', share);   // within max_new_per_run (100) and the removal limit
    const ok = nodeFail(d, 'scripts/publish.js', '--no-zone', '--run-report', path.join(d, 'run.json'));
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
    const rep = JSON.parse(fs.readFileSync(path.join(d, 'run.json'), 'utf8'));
    const delta = rep.checks.find(c => c.id === 'delta');
    assert.equal(delta.details.categories.tracking.added, n);
    assert.equal(delta.details.categories.tracking.removed, n);
    // a stricter removal limit refuses the same kind of change
    const pf = path.join(d, 'config', 'policy.json');
    const p = JSON.parse(fs.readFileSync(pf, 'utf8')); p.gate.max_removed_fraction_per_category = 0.1;
    fs.writeFileSync(pf, JSON.stringify(p));
    exchange(d, 'tracking', share);
    const no = nodeFail(d, 'scripts/publish.js', '--no-zone');
    assert.equal(no.status, 1, no.stdout);
    assert.match(no.stdout, /✗ delta .*tracking/);
  } finally { rm(d); }
});

test('delta: an automatic category may not gain more than max_new_per_run in one step', () => {
  const prevSets = require('../lib/gate').readPreviousSets(path.join(dir, 'lists'));
  const prev = manifestOf(dir);
  // the previous phishing list lacks 30 of today's domains: +30 > 25
  const cut = [...prevSets.phishing].slice(0, 30); for (const x of cut) prevSets.phishing.delete(x);
  prev.categories.phishing -= 30;
  const r = gate(dir, { previousManifest: prev, previousSets: prevSets });
  assert.deepEqual(failedIds(r), ['delta']);
  assert.match(r.checks.at(-1).message, /phishing: \+30 new, at most 25/);
});

test('delta: a category that vanished from the lists fails; a new category passes', () => {
  const prevSets = require('../lib/gate').readPreviousSets(path.join(dir, 'lists'));
  const prev = manifestOf(dir);
  prev.categories.ghost = 40; prevSets.ghost = new Set(['a.example']);
  const r = gate(dir, { previousManifest: prev, previousSets: prevSets });
  assert.deepEqual(failedIds(r), ['delta']);
  assert.match(r.checks.at(-1).message, /category ghost: missing/);
  const prev2 = manifestOf(dir); const sets2 = require('../lib/gate').readPreviousSets(path.join(dir, 'lists'));
  delete prev2.categories.rt; delete sets2.rt; prev2.domains -= manifestOf(dir).categories.rt;
  assert.equal(gate(dir, { previousManifest: prev2, previousSets: sets2 }).status, 'pass');
});

test('delta: quality-gate.js --previous DIR compares the domain sets too', () => {
  const d = repo();
  try {
    const prev = tmp('gate-prev-'); fs.cpSync(path.join(d, 'lists'), prev, { recursive: true });
    exchange(d, 'malware', 1);
    nodeFail(d, 'generate-lists.js', '--out', path.join(d, 'staged'), '--base', path.join(d, 'lists'));
    const r = nodeFail(d, 'scripts/quality-gate.js', '--lists', path.join(d, 'staged'), '--previous', prev, '--no-zone');
    rm(prev);
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stdout, /✗ delta .*malware/);
  } finally { rm(d); }
});

test('delta: a category can have its own removal limit (policy.categories.<id>.max_removed_fraction)', () => {
  const { readPreviousSets } = require('../lib/gate');
  const prevSets = readPreviousSets(path.join(dir, 'lists'));
  const prev = manifestOf(dir);
  const k = Math.ceil(prevSets.tracking.size * 0.25);   // 20 % of the previous tracking domains are gone now
  for (let i = 0; i < k; i++) prevSets.tracking.add(`gone-${i}.removed-feed.com`);
  prev.categories.tracking += k; prev.domains += k;
  assert.equal(gate(dir, { previousManifest: prev, previousSets: prevSets }).status, 'pass', 'default limit 50 %');
  const strict = JSON.parse(JSON.stringify(policy)); strict.categories.tracking.max_removed_fraction = 0.1;
  const r = gate(dir, { previousManifest: prev, previousSets: prevSets, policy: strict });
  assert.deepEqual(failedIds(r), ['delta']);
  assert.match(r.checks.at(-1).message, /category tracking: \d+ of \d+ removed, at most 10%/);
});
