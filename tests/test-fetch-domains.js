'use strict';
// tests/test-fetch-domains.js - tests for fetch-domains.js
//
//   node --test tests/test-fetch-domains.js
//
// No network: a local HTTP server serves the source lists (allowHttp is the
// tests' switch; production refuses plain http), and every run works on a copy
// of data/domains.json in a temporary directory. FETCH_DOMAINS=<path> runs the
// same tests against another copy of the script (for the counter-check).

const test   = require('node:test');
const assert = require('node:assert/strict');
const http   = require('node:http');
const fs     = require('node:fs');
const path   = require('node:path');
const { execFile } = require('node:child_process');
const { root, tmp, rm, realDb } = require('./helpers');

const script = path.resolve(process.env.FETCH_DOMAINS || path.join(root, 'fetch-domains.js'));
const fd     = require(script);

// 1 Dec 2026, noon UTC: "today" of every run unless a test says otherwise
const NOW = Date.parse('2026-12-01T12:00:00Z');
const TODAY = '2026-12-01';

// The head of each configured source as it looked on 19 Nov 2026: comments,
// headers and the first entries, in the source's own format. A new source needs
// a sample here, so its format is checked before the weekly run meets it.
const SAMPLES = {
  "Peter Lowe's Ad & Tracking List": {
    text: '101com.com\n180hits.de\n2mdn.net\n',
    want: ['101com.com', '180hits.de', '2mdn.net'],
  },
  'Disconnect.me Tracking': {
    text: '# Basic tracking list by Disconnect\n# License: GPLv3\n# Contact: support [at] disconnect.me\n\nadjust.io\nairbrake.io\n',
    want: ['adjust.io', 'airbrake.io'],
  },
  'Hagezi Multi Light': {
    text: "# Title: HaGeZi's Multi LIGHT - basic protection\n# Syntax: Domains (without subdomains)\n# Number of entries: 91291\n#\n2mdn.net\nadjust.io\n",
    want: ['2mdn.net', 'adjust.io'],
  },
  'malware-filter (URLhaus)': {
    text: '# Title: Malicious Hosts Blocklist\n# Source: https://urlhaus.abuse.ch/api/\n0.0.0.0 02teste.cc\n0.0.0.0 0x1x2x3.top\n',
    want: ['02teste.cc', '0x1x2x3.top'],
  },
  'Hagezi Threat Intelligence Feeds (mini)': {
    text: "# Title: HaGeZi's Threat Intelligence Feeds - mini version\n# Syntax: Domains (without subdomains)\n#\npl.0003201.site\ntestingirs.000a.de\n",
    want: ['pl.0003201.site', 'testingirs.000a.de'],
  },
  'Phishing Army Blocklist': {
    text: '#\n# Title: Phishing Army | Community phishing domain blocklist\n# Format: domains; version=1\n#\n0121z3.ralind.at\n047589294903.cfd\n',
    want: ['0121z3.ralind.at', '047589294903.cfd'],
  },
};

// serve ROUTES - on a free local port. A route is [status, body], or a function
// of the request number (1, 2, ...) that returns one, or 'drop' to cut the
// connection. hits[path] counts the requests. [status, body, headers] may carry headers.
async function serve(routes, hits = {}, port = 0) {
  const server = http.createServer((req, res) => {
    hits[req.url] = (hits[req.url] || 0) + 1;
    let route = routes[req.url] || [404, 'not found'];
    if (typeof route === 'function') route = route(hits[req.url]);
    if (route === 'drop') return req.socket.destroy();
    const [status, body, headers = {}] = route;
    res.writeHead(status, { 'Content-Type': 'text/plain', ...headers });
    res.end(body);
  });
  await new Promise(r => server.listen(port, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, close: () => new Promise(r => server.close(r)) };
}

// atTestClock DB - the tests run at the fixed TODAY, but the real database
// carries the dates of the last scheduled update. A date after TODAY would
// "lie in the future" and make every run refuse to write, so it is set back.
// What the live runs remember (dead_domains, short_sources) is dropped: a test
// says itself which names are dead and which sources are short.
function atTestClock(db) {
  delete db.dead_domains;
  delete db.short_sources;
  for (const r of db.domains) {
    for (const k of ['first_seen', 'last_seen', 'last_reviewed']) if (r[k] && r[k] > TODAY) r[k] = TODAY;
    for (const s of r.sources || []) if (s.seen > TODAY) s.seen = TODAY;
  }
  return db;
}

// run SOURCES ROUTES [{ argv, hits, allowlist, patch, now, dir }] - fetch-domains
// on a copy of data/domains.json with ALLOWLIST as allowlist.txt, in its own
// process (its output stays out of the test report). patch(db) may change the
// database first (set last_seen, missed_runs ...). `dir` keeps the directory
// (and with it the source cache) for a second run. Returns what main()
// returned, its output, the resulting database, the failed-sources file.
// dns: { domain: [answer of resolver 1, answer of resolver 2] }, everything else
// exists; without this stand-in the invented names here would be NXDOMAIN.
async function run(sources, routes, { argv = ['node', 'fetch-domains.js'], hits = {}, allowlist = '', patch, now = NOW, dir, port, dns = {} } = {}) {
  const own = !dir;
  dir ||= tmp('fetch-domains-');
  const dbPath = path.join(dir, 'domains.json');
  if (!fs.existsSync(dbPath)) {
    const db = atTestClock(realDb());
    if (patch) patch(db);
    fs.writeFileSync(dbPath, require('../lib/db').serialize(db));
  }
  fs.writeFileSync(path.join(dir, 'allowlist.txt'), allowlist);
  const srv = await serve(routes, hits, port);
  try {
    const opts = {
      sources: sources.map(s => ({ ...s, url: srv.base + s.url })),
      dbPath,
      allowlistPath: path.join(dir, 'allowlist.txt'),
      cacheFile:  path.join(dir, 'cache', 'source-cache.json'),
      failedFile:  path.join(dir, 'failed-sources.txt'),
      summaryFile: path.join(dir, 'summary.md'),
      argv, retryDelayMs: 10, nowMs: now, allowHttp: true,
    };
    const driver = `const dns = ${JSON.stringify(dns)};
      require(${JSON.stringify(script)}).main({ ...${JSON.stringify(opts)}, resolveFn: async d => dns[d] || ['OK', 'OK'] })
      .then(r => require('fs').writeFileSync(${JSON.stringify(path.join(dir, 'result.json'))}, JSON.stringify(r)))`;
    const env = { ...process.env };
    delete env.GITHUB_ACTIONS; delete env.FAILED_SOURCES_FILE;
    const out = await new Promise((resolve, reject) => {
      execFile(process.execPath, ['-e', driver], { env }, (err, stdout, stderr) =>
        err ? reject(new Error(`${err.message}\n${stdout}${stderr}`)) : resolve(stdout));
    });
    return { ...JSON.parse(fs.readFileSync(path.join(dir, 'result.json'), 'utf8')), out, dir,
             dbText: fs.readFileSync(dbPath, 'utf8'),
             db: JSON.parse(fs.readFileSync(dbPath, 'utf8')),
             failedText: fs.readFileSync(opts.failedFile, 'utf8'),
             summary: fs.readFileSync(opts.summaryFile, 'utf8') };
  } finally {
    await srv.close();
    if (own) rm(dir);
  }
}

const inCat  = (db, cat) => db.domains.filter(r => r.category === cat);
const namesIn = (db, cat) => inCat(db, cat).map(r => r.domain);
const rec    = (db, d) => db.domains.find(r => r.domain === d);
const autoOf = (cat, n = 1) => realDb().domains.filter(r => r.category === cat && r.origin === 'auto').slice(0, n).map(r => r.domain);
const handOf = (cat) => realDb().domains.filter(r => r.category === cat && r.origin === 'hand').map(r => r.domain);
const catOf  = id => realDb().domains.filter(r => r.category === id).map(r => r.domain);
const src = (name, url, extra = {}) => ({ cat: 'tracking', maxNew: 300, name, url, ...extra });

test('every configured source has a sample of its real format, and it parses', () => {
  for (const s of fd.SOURCES) {
    const sample = SAMPLES[s.name];
    assert.ok(sample, `no sample for "${s.name}" (${s.url})`);
    assert.deepEqual(fd.parseDomains(sample.text, s.hostsFormat), sample.want, s.name);
  }
});

test('every category with a confirmation filter has at least two sources', () => {
  const perCat = {};
  for (const s of fd.SOURCES) (perCat[s.cat] ||= []).push(s.name);
  for (const cat of ['tracking', 'malware'])
    assert.ok((perCat[cat] || []).length >= 2, `${cat}: ${perCat[cat]}`);
});

test('a domain is added only when two sources of its category list it, with its provenance', async () => {
  const r = await run(
    [src('A', '/a'), src('B', '/b')],
    { '/a': [200, 'one-only-a.net\nboth-ab.net\n'], '/b': [200, 'both-ab.net\none-only-b.net\n'] },
  );
  assert.deepEqual(r.additions.tracking, ['both-ab.net']);
  assert.ok(namesIn(r.db, 'tracking').includes('both-ab.net'));
  assert.ok(!namesIn(r.db, 'tracking').some(d => d.startsWith('one-only')));
  const n = rec(r.db, 'both-ab.net');
  assert.equal(n.origin, 'auto');
  assert.equal(n.first_seen, TODAY);
  assert.equal(n.last_seen, TODAY);
  assert.equal(n.confidence, 'high');
  assert.deepEqual(n.sources.map(x => [x.name, x.seen]), [['A', TODAY], ['B', TODAY]]);
  assert.equal(n.reason, null, 'a reason is never made up');
});

test('over the cap the pick is spread over the alphabet, the same on every run, and said', async () => {
  const names = [...'abcdefghijklmnopqrstuvwxyz'].map(c => `${c}-cap.net`);
  const list  = names.join('\n') + '\n';
  const sources = [src('A', '/a', { maxNew: 5 }), src('B', '/b', { maxNew: 5 })];
  const r1 = await run(sources, { '/a': [200, list], '/b': [200, list] });
  const r2 = await run(sources, { '/a': [200, list], '/b': [200, list] });
  assert.equal(r1.additions.tracking.length, 5);
  assert.notDeepEqual(r1.additions.tracking, names.slice(0, 5), 'took the first five alphabetically');
  assert.deepEqual(r2.additions.tracking, r1.additions.tracking);
  assert.match(r1.out, /tracking: 26 candidates, cap 5 per run/);
});

test('without maxNew the cap of the category in config/policy.json applies', async () => {
  const names = Array.from({ length: 130 }, (_, i) => `n${i}-pol.net`);
  const list = names.join('\n') + '\n';
  const r = await run([{ cat: 'tracking', name: 'A', url: '/a' }, { cat: 'tracking', name: 'B', url: '/b' }],
                      { '/a': [200, list], '/b': [200, list] });
  assert.equal(r.additions.tracking.length, 100, 'tracking: max_new_per_run is 100');
});

test('a source that fails is reported, and the others still update', async () => {
  const r = await run(
    [src('A', '/a'), src('B', '/b'), src('Gone', '/gone')],
    { '/a': [200, 'both-ab.net\n'], '/b': [200, 'both-ab.net\n'], '/gone': [410, 'Gone'] },
  );
  assert.deepEqual(r.additions.tracking, ['both-ab.net']);
  assert.deepEqual(r.failed.map(f => f.name), ['Gone']);
  assert.match(r.failedText, /^Gone: HTTP 410/);
  assert.match(r.out, /1 source\(s\) failed/);
});

test('a source that answers 200 without any domain counts as failed', async () => {
  const r = await run(
    [src('A', '/a'), src('Page', '/page')],
    { '/a': [200, 'both-ab.net\n'], '/page': [200, '<!DOCTYPE html>\n<html><body>moved</body></html>\n'] },
  );
  assert.deepEqual(r.failed.map(f => f.name), ['Page']);
  assert.match(r.failedText, /^Page: only 0 valid domains/m);
});

test('a source below its minimum of entries counts as failed', async () => {
  const r = await run(
    [src('A', '/a'), src('B', '/b'), src('Thin', '/thin', { minEntries: 10 })],
    { '/a': [200, 'both-ab.net\n'], '/b': [200, 'both-ab.net\n'],
      '/thin': [200, 'Malware list by Disconnect\nmalware-check.disconnect.me\n'] },
  );
  assert.deepEqual(r.failed.map(f => f.name), ['Thin']);
  assert.match(r.failedText, /^Thin: only 1 valid domains, expected at least 10/);
});

test('one of two sources down: nothing is added and the category is reported frozen', async () => {
  const r = await run(
    [src('A', '/a'), src('Gone', '/gone')],
    { '/a': [200, 'only-in-a.net\nalso-in-a.net\n'], '/gone': [410, 'Gone'] },
  );
  assert.equal(r.additions.tracking, undefined);
  assert.ok(!namesIn(r.db, 'tracking').some(d => /in-a\.net$/.test(d)));
  assert.deepEqual(r.frozen, [{ cat: 'tracking', working: 1, of: 2 }]);
  assert.match(r.failedText, /^category tracking: only 1 of 2 sources working/m);
});

test('a 503 or a cut connection is tried once more, a 410 is not', async () => {
  const hits = {};
  const r = await run(
    [src('A', '/a'), src('B', '/b'), src('Gone', '/gone')],
    { '/a': n => (n === 1 ? [503, 'busy'] : [200, 'both-ab.net\n']),
      '/b': n => (n === 1 ? 'drop' : [200, 'both-ab.net\n']),
      '/gone': [410, 'Gone'] },
    { hits },
  );
  assert.deepEqual(r.additions.tracking, ['both-ab.net']);
  assert.deepEqual(hits, { '/a': 2, '/b': 2, '/gone': 1 });
});

test('the run summary lists every source with its state', async () => {
  const r = await run([src('A', '/a'), src('Gone', '/gone')],
                      { '/a': [200, 'both-ab.net\n'], '/gone': [404, ''] });
  assert.match(r.summary, /\| ✅ \| tracking \| A \| 1 \|/);
  assert.match(r.summary, /\| ❌ \| tracking \| Gone \| HTTP 404/);
  assert.match(r.summary, /tracking: only 1 of 2 sources working/);
});

test('with every source working the failed-sources file is empty', async () => {
  const r = await run([src('A', '/a'), src('B', '/b')],
                      { '/a': [200, 'both-ab.net\n'], '/b': [200, 'both-ab.net\n'] });
  assert.deepEqual(r.failed, []);
  assert.equal(r.failedText, '');
});

test('a dry run reports failures but writes no domains', async () => {
  const before = require('../lib/db').serialize(atTestClock(realDb()));
  const r = await run([src('A', '/a'), src('B', '/b'), src('Gone', '/gone')],
                      { '/a': [200, 'both-ab.net\n'], '/b': [200, 'both-ab.net\n'], '/gone': [404, ''] },
                      { argv: ['node', 'fetch-domains.js', '--dry-run'] });
  assert.equal(r.dbText, before);
  assert.deepEqual(r.failed.map(f => f.name), ['Gone']);
});

// --- transport: https only, size, redirects, truncation, one count per source -

test('a source that lists a name twice, or in capitals, counts once', async () => {
  const r = await run([src('A', '/a'), src('B', '/b')],
                      { '/a': [200, 'dup-a.net\nDUP-A.NET\ndup-a.net.\nonly-a.net\n'], '/b': [200, 'only-b.net\n'] });
  // A lists dup-a.net three times: still one source, not two
  assert.equal(r.additions.tracking, undefined);
  const parsed = fd.parseDomains('dup-a.net\nDUP-A.NET\ndup-a.net.\n', false);
  assert.deepEqual(parsed, ['dup-a.net']);
});

test('a source over its size limit counts as failed', async () => {
  const big = 'x'.repeat(2000) + '\n';
  const r = await run([src('A', '/a'), src('B', '/b'), src('Big', '/big', { maxBytes: 1000 })],
                      { '/a': [200, 'both-ab.net\n'], '/b': [200, 'both-ab.net\n'], '/big': [200, big] });
  assert.deepEqual(r.failed.map(f => f.name), ['Big']);
  assert.match(r.failedText, /^Big: too large/m);
});

test('a source that suddenly delivers less than half of the last time is reported as truncated', async () => {
  const dir = tmp('fetch-trunc-');
  try {
    const many = Array.from({ length: 40 }, (_, i) => `t${i}-trunc.net`).join('\n') + '\n';
    const few  = 't1-trunc.net\nt2-trunc.net\n';
    // the cache is keyed by URL: both runs need the same port
    const probe = http.createServer(); await new Promise(r => probe.listen(0, '127.0.0.1', r));
    const port = probe.address().port; await new Promise(r => probe.close(r));
    await run([src('A', '/a'), src('B', '/b')], { '/a': [200, many], '/b': [200, many] }, { dir, port });
    const r = await run([src('A', '/a'), src('B', '/b')], { '/a': [200, few], '/b': [200, many] }, { dir, port });
    assert.deepEqual(r.failed.map(f => f.name), ['A']);
    assert.match(r.failedText, /^A: only 2 valid domains, last time 40 .*truncated/m);
  } finally { rm(dir); }
});

// The port stays the same (the cache is keyed by URL). A run with a refused source
// is red, and actions/cache saves nothing then: the cache of the last green run
// comes back every time, so the counter must not live in it.
async function shrinkRuns(hours, deliver) {
  const dir = tmp('fetch-shrink-');
  try {
    const list = n => Array.from({ length: n }, (_, i) => `s${i}-shrink.net`).join('\n') + '\n';
    const probe = http.createServer(); await new Promise(r => probe.listen(0, '127.0.0.1', r));
    const port = probe.address().port; await new Promise(r => probe.close(r));
    const cacheFile = path.join(dir, 'cache', 'source-cache.json');
    const go = (n, now) => run([src('A', '/a')], { '/a': [200, list(n)] }, { dir, port, now });
    await go(100, NOW);
    const out = [];
    for (const [i, h] of hours.entries()) {
      const green = fs.readFileSync(cacheFile);
      const r = await go(deliver(i), NOW + h * 3600 * 1000);
      out.push(r.failed.length ? 'refused' : 'ok');
      if (r.failed.length) fs.writeFileSync(cacheFile, green);
    }
    return { out, db: JSON.parse(fs.readFileSync(path.join(dir, 'domains.json'), 'utf8')) };
  } finally { rm(dir); }
}

test('a source that stays short is accepted after three runs and 48 hours, not refused for ever', async () => {
  const daily = await shrinkRuns([24, 48, 72, 96], () => 40);
  assert.deepEqual(daily.out, ['refused', 'refused', 'ok', 'ok']);
  assert.equal(daily.db.short_sources, undefined, 'the counter is gone once the new size is the baseline');
  const often = await shrinkRuns([6, 12, 18, 24], () => 40);
  assert.deepEqual(often.out, ['refused', 'refused', 'refused', 'refused'], 'three runs within 12 hours are not enough');
});

test('a short answer in between does not add up: full answers and new collapses start the count again', async () => {
  assert.deepEqual((await shrinkRuns([24, 48, 72, 96], i => (i === 1 ? 100 : 40))).out, ['refused', 'ok', 'refused', 'refused']);
  assert.deepEqual((await shrinkRuns([24, 48, 72, 96], i => [40, 40, 3, 3][i])).out, ['refused', 'refused', 'refused', 'refused']);
});

test('a name that is a public suffix or a hosting platform is never added, a single site below it is', async () => {
  const list = 'github.io\nevil-site.github.io\namazonaws.com\nbucket-x.s3.amazonaws.com\nco.uk\nrt-copy.co.uk\n';
  const r = await run([src('A', '/a'), src('B', '/b')], { '/a': [200, list], '/b': [200, list] });
  assert.deepEqual(r.additions.tracking, ['bucket-x.s3.amazonaws.com', 'evil-site.github.io', 'rt-copy.co.uk']);
  assert.match(r.out, /Rejected 3 candidate\(s\)/);
});

test('--categories fetches only those sources', async () => {
  const hits = {};
  const r = await run([src('A', '/a'), src('B', '/b'), { cat: 'phishing', name: 'P', url: '/p', maxNew: 5 }],
    { '/a': [200, 'both-ab.net\n'], '/b': [200, 'both-ab.net\n'], '/p': [200, 'phish-one.net\nphish-two.net\n'] },
    { hits, argv: ['node', 'fetch-domains.js', '--categories', 'phishing'] });
  assert.deepEqual(hits, { '/p': 1 });
  assert.deepEqual(r.additions, { phishing: ['phish-one.net', 'phish-two.net'] });
  assert.equal(rec(r.db, 'phish-one.net').confidence, 'medium', 'one source only: medium');
});

// --- allowlist -------------------------------------------------------------

const both = { '/a': [200, 'both-ab.net\nfalse-positive.net\n'], '/b': [200, 'both-ab.net\nfalse-positive.net\n'] };

test('an allowlisted domain is not added, even when both sources list it', async () => {
  const r = await run([src('A', '/a'), src('B', '/b')], both,
                      { allowlist: 'false-positive.net   # not a tracker\n' });
  assert.deepEqual(r.additions.tracking, ['both-ab.net']);
  assert.ok(!namesIn(r.db, 'tracking').includes('false-positive.net'));
  assert.equal(r.failedText, '');
});

test('an allowlisted domain already in an automatic category is removed from it', async () => {
  const [gone, stays] = catOf('tracking');
  const r = await run([src('A', '/a'), src('B', '/b')], both, { allowlist: `${gone}\n` });
  assert.deepEqual(r.allowlist.removed, { tracking: [gone] });
  assert.ok(!namesIn(r.db, 'tracking').includes(gone));
  assert.ok(namesIn(r.db, 'tracking').includes(stays));
});

test('--allowlist-only removes without fetching anything', async () => {
  const [gone] = catOf('tracking');
  const hits = {};
  const r = await run([src('A', '/a'), src('B', '/b')], both,
                      { argv: ['node', 'fetch-domains.js', '--allowlist-only'], hits, allowlist: `${gone}\n` });
  assert.deepEqual(hits, {});
  assert.deepEqual(r.additions, {});
  assert.deepEqual(r.allowlist.removed, { tracking: [gone] });
  assert.ok(!namesIn(r.db, 'tracking').includes(gone));
  assert.equal(r.failedText, '');
});

test('a hand-curated domain on the allowlist stays and fails the run', async () => {
  const [curated] = catOf('rt');
  const r = await run([src('A', '/a'), src('B', '/b')], both, { allowlist: `${curated}\n` });
  assert.ok(namesIn(r.db, 'rt').includes(curated));
  assert.match(r.failedText, new RegExp(`${curated.replace(/\./g, '\\.')} is in the hand-curated category rt`));
});

test('an allowed name under a listed parent fails the run with the reason', async () => {
  const [parent] = catOf('rt');
  const r = await run([src('A', '/a'), src('B', '/b')], both, { allowlist: `news.${parent}\n` });
  assert.match(r.failedText, new RegExp(`news\\.${parent.replace(/\./g, '\\.')} stays blocked .* through ${parent.replace(/\./g, '\\.')} \\(category rt\\)`));
});

test('a line that is no domain fails the run, the update itself goes on', async () => {
  const r = await run([src('A', '/a'), src('B', '/b')], both,
                      { allowlist: '# comment\n\nhttps://shop.example.org/login\n' });
  assert.deepEqual(r.additions.tracking, ['both-ab.net', 'false-positive.net']);
  assert.match(r.failedText, /^allowlist\.txt line 3: "https:\/\/shop\.example\.org\/login" is not a domain/m);
});

test("the repository's allowlist.txt is valid against the current lists", async () => {
  // the real sources decide which categories are automatic; nothing is fetched
  const r = await run(fd.SOURCES.map(x => ({ ...x, url: '/unused' })), {},
                      { argv: ['node', 'fetch-domains.js', '--allowlist-only'],
                        allowlist: fs.readFileSync(path.join(root, 'allowlist.txt'), 'utf8') });
  assert.deepEqual(r.allowlist.problems, []);
});

// --- time-based expiry of automatically added domains ------------------------
// policy for tracking: unconfirmed for 28 days AND missed in 4 complete runs.
// A run that confirms nothing of its own: "both-ab.net" only.

const onlyAB = { '/a': [200, 'both-ab.net\n'], '/b': [200, 'both-ab.net\n'] };
const setState = (dom, state) => db => { Object.assign(rec(db, dom), state); };
const patchAll = list => db => { for (const [d, st] of list) setState(d, st)(db); };

test('a domain goes when it is missed in 4 runs AND 28 days have passed, not on either alone', async () => {
  const [old4, old3, young4] = autoOf('tracking', 3);
  const r = await run([src('A', '/a'), src('B', '/b')], onlyAB, { patch: patchAll([
    [old4,   { last_seen: '2026-10-01', missed_runs: 3 }],   // -> 4 runs, 61 days: goes
    [old3,   { last_seen: '2026-10-01', missed_runs: 2 }],   // -> 3 runs, 61 days: stays
    [young4, { last_seen: '2026-11-20', missed_runs: 3 }],   // -> 4 runs, 11 days: stays
  ]) });
  assert.deepEqual(r.expiry.removed, { tracking: [old4] });
  assert.ok(!rec(r.db, old4));
  assert.equal(rec(r.db, old3).missed_runs, 3);
  assert.equal(rec(r.db, young4).missed_runs, 4);
});

test('the expiry time is per category: phishing 7 days, malware 30 days', async () => {
  const [ph] = autoOf('phishing'), [mw] = autoOf('malware');
  const phish = { cat: 'phishing', maxNew: 5, minEntries: 1 }, mal = { cat: 'malware', maxNew: 5, minEntries: 1 };
  const r = await run([{ ...phish, name: 'P', url: '/p' }, { ...mal, name: 'M1', url: '/m1' }, { ...mal, name: 'M2', url: '/m2' }],
    { '/p': [200, 'keep-phish.net\n'], '/m1': [200, 'keep-mal.net\n'], '/m2': [200, 'keep-mal.net\n'] },
    { patch: patchAll([
      [ph, { last_seen: '2026-11-20', missed_runs: 20 }],   // 11 days: phishing goes
      [mw, { last_seen: '2026-11-20', missed_runs: 20 }],   // 11 days: malware stays
    ]) });
  assert.deepEqual(r.expiry.removed, { phishing: [ph] });
  assert.ok(rec(r.db, mw));
});

test('a domain its sources list again starts from zero and is seen today', async () => {
  const [t1] = autoOf('tracking');
  const r = await run([src('A', '/a'), src('B', '/b')],
                      { '/a': [200, `${t1}\n`], '/b': [200, `${t1}\n`] }, { patch: setState(t1, { last_seen: '2026-10-01', missed_runs: 3 }) });
  const n = rec(r.db, t1);
  assert.equal(n.missed_runs, 0);
  assert.equal(n.last_seen, TODAY);
  assert.deepEqual(n.sources.map(x => x.name), ['A', 'B']);
  assert.equal(n.confidence, 'high');
});

test('one source listing it is not enough where the category needs two', async () => {
  const [t1] = autoOf('tracking');
  const r = await run([src('A', '/a'), src('B', '/b')],
                      { '/a': [200, `${t1}\n`], '/b': [200, 'both-ab.net\n'] }, { patch: setState(t1, { missed_runs: 1 }) });
  assert.equal(rec(r.db, t1).missed_runs, 2);
});

test('a run with a failed source in the category does not count', async () => {
  const [t1] = autoOf('tracking');
  const r = await run([src('A', '/a'), src('Gone', '/gone')], { '/a': [200, 'both-ab.net\n'], '/gone': [410, 'Gone'] },
                      { patch: setState(t1, { last_seen: '2026-01-01', missed_runs: 99 }) });
  assert.deepEqual(r.expiry.paused, ['tracking']);
  assert.ok(rec(r.db, t1));
  assert.equal(rec(r.db, t1).missed_runs, 99);
});

test('a domain added by hand never expires, however old', async () => {
  const hand = handOf('tracking')[0];
  assert.ok(hand, 'the real database has hand-added domains in tracking');
  const r = await run([src('A', '/a'), src('B', '/b')], onlyAB, { patch: setState(hand, { last_seen: '2020-01-01', missed_runs: 99 }) });
  assert.ok(rec(r.db, hand));
});

test('a hand-curated category is never touched by expiry', async () => {
  const r = await run([src('A', '/a'), src('B', '/b')], onlyAB);
  assert.deepEqual(namesIn(r.db, 'rt').sort(), catOf('rt').sort());
});

test('more than half of a category due at once: nothing goes, the run fails', async () => {
  const all = autoOf('tracking', 10000);
  const r = await run([src('A', '/a'), src('B', '/b')], onlyAB,
                      { patch: patchAll(all.map(d => [d, { last_seen: '2026-01-01', missed_runs: 9 }])) });
  assert.deepEqual(r.expiry.removed, {});
  for (const d of all) assert.ok(rec(r.db, d), `${d} removed`);
  assert.match(r.failedText, new RegExp(`^expiry: ${all.length} of ${all.length} automatic tracking domains are due at once`, 'm'));
});

test('a dry run changes neither the list nor the provenance', async () => {
  const [t1] = autoOf('tracking');
  const before = fs.readFileSync(path.join(root, 'data', 'domains.json'), 'utf8');
  const r = await run([src('A', '/a'), src('B', '/b')], onlyAB,
                      { patch: setState(t1, { last_seen: '2026-01-01', missed_runs: 9 }), argv: ['node', 'fetch-domains.js', '--dry-run'] });
  assert.deepEqual(r.expiry.removed, { tracking: [t1] }, 'reported');
  assert.ok(rec(r.db, t1));
  assert.notEqual(r.dbText, '');
  assert.equal(JSON.parse(before).domains.length >= r.db.domains.length, true);
});

test('the database written is valid: no duplicate, no invalid, nothing protected', async () => {
  const r = await run([src('A', '/a'), src('B', '/b')], onlyAB);
  assert.deepEqual(require('../lib/db').validate(r.db, { now: TODAY }), []);
});

// --- DNS cleanup: NXDOMAIN must be confirmed, repeatedly ---------------------
// in process, with a stand-in for the resolvers (no network)

const policy = JSON.parse(fs.readFileSync(path.join(root, 'config', 'policy.json'), 'utf8'));
const HOUR = 3600 * 1000;
const T0 = Date.parse('2026-12-01T00:00:00Z');
function cleanupDb(domains) {
  return { domains: domains.map(([d, origin]) => ({ domain: d, category: 'tracking', origin })) };
}
async function cleanup(db, answers, nowMs) {
  const log = process.stdout.write; process.stdout.write = () => true;
  try { return await fd.dnsCleanup(db, { policy, nowMs, resolveFn: async d => answers[d] || ['OK', 'OK'], log: () => {} }); }
  finally { process.stdout.write = log; }
}

test('dns cleanup: one NXDOMAIN is a strike, three strikes 12 hours apart remove an automatic domain', async () => {
  const db = cleanupDb([['dead.net', 'auto'], ['live.net', 'auto']]);
  const dead = { 'dead.net': ['ENOTFOUND', 'ENOTFOUND'] };
  let r = await cleanup(db, dead, T0);
  assert.equal(db.domains[0].dns.strikes, 1);
  r = await cleanup(db, dead, T0 + 1 * HOUR);          // too soon: no second strike
  assert.equal(db.domains[0].dns.strikes, 1);
  r = await cleanup(db, dead, T0 + 13 * HOUR);
  assert.equal(db.domains[0].dns.strikes, 2);
  assert.deepEqual(r.removed, []);
  r = await cleanup(db, dead, T0 + 26 * HOUR);
  assert.deepEqual(r.removed, ['dead.net']);
  assert.deepEqual(db.domains.map(x => x.domain), ['live.net']);
});

test('dns cleanup: both resolvers must say NXDOMAIN; SERVFAIL, timeouts and REFUSED never count', async () => {
  const db = cleanupDb([['a.net', 'auto'], ['b.net', 'auto'], ['c.net', 'auto'], ['d.net', 'auto']]);
  const answers = { 'a.net': ['ENOTFOUND', 'ESERVFAIL'], 'b.net': ['ENOTFOUND', 'ETIMEOUT'], 'c.net': ['EREFUSED', 'EREFUSED'], 'd.net': ['ENOTFOUND', 'OK'] };
  for (let i = 0; i < 5; i++) await cleanup(db, answers, T0 + i * 24 * HOUR);
  assert.equal(db.domains.length, 4);
  assert.ok(db.domains.every(x => !x.dns), 'no strike was counted');
});

test('dns cleanup: a domain that resolves again starts over, a strike survives an unknown answer', async () => {
  const db = cleanupDb([['flaky.net', 'auto']]);
  const nx = { 'flaky.net': ['ENOTFOUND', 'ENOTFOUND'] };
  await cleanup(db, nx, T0);
  await cleanup(db, nx, T0 + 13 * HOUR);
  assert.equal(db.domains[0].dns.strikes, 2);
  await cleanup(db, { 'flaky.net': ['ESERVFAIL', 'ESERVFAIL'] }, T0 + 30 * HOUR);
  assert.equal(db.domains[0].dns.strikes, 2, 'unknown changes nothing');
  await cleanup(db, {}, T0 + 40 * HOUR);
  assert.equal(db.domains[0].dns, undefined, 'it resolves: the strikes are gone');
});

test('dns cleanup: a hand-curated domain is reported, never removed', async () => {
  const db = cleanupDb([['editorial.net', 'hand']]);
  const nx = { 'editorial.net': ['ENOTFOUND', 'ENOTFOUND'] };
  let r;
  for (let i = 0; i < 5; i++) r = await cleanup(db, nx, T0 + i * 24 * HOUR);
  assert.equal(db.domains.length, 1);
  assert.deepEqual(r.candidates, ['editorial.net']);
});

test('dns cleanup: more than 5% of the automatic domains dead at once removes nothing', async () => {
  const names = Array.from({ length: 100 }, (_, i) => [`d${i}.net`, 'auto']);
  const db = cleanupDb(names);
  const nx = Object.fromEntries(names.slice(0, 30).map(([d]) => [d, ['ENOTFOUND', 'ENOTFOUND']]));
  let r;
  for (let i = 0; i < 4; i++) r = await cleanup(db, nx, T0 + i * 24 * HOUR);
  assert.equal(db.domains.length, 100);
  assert.match(r.problems[0], /30 automatic tracking domains are dead, more than 5/);
});

test('dns cleanup: a category may allow more dead domains (phishing dies fast); others keep the strict limit', async () => {
  const ph = Array.from({ length: 100 }, (_, i) => [`p${i}.net`, 'auto', 'phishing']);
  const tr = Array.from({ length: 100 }, (_, i) => [`t${i}.net`, 'auto', 'tracking']);
  const db = { domains: [...ph, ...tr].map(([d, origin, category]) => ({ domain: d, category, origin })) };
  const dead = [...ph.slice(0, 40), ...tr.slice(0, 30)];
  const nx = Object.fromEntries(dead.map(([d]) => [d, ['ENOTFOUND', 'ENOTFOUND']]));
  let r;
  for (let i = 0; i < 4; i++) r = await cleanup(db, nx, T0 + i * 24 * HOUR);
  assert.ok(policy.categories.phishing.dns_max_removed_fraction >= 0.4);
  assert.equal(db.domains.filter(x => x.category === 'phishing').length, 60, '40% dead phishing is removed');
  assert.equal(db.domains.filter(x => x.category === 'tracking').length, 100, '30% dead tracking stays');
  assert.equal(r.problems.length, 1);
  assert.match(r.problems[0], /30 automatic tracking domains are dead, more than 5/);
});

test('the default resolvers do not filter malware', () => {
  for (const r of policy.dns_cleanup.resolvers) assert.ok(['1.1.1.1', '8.8.8.8', '8.8.4.4', '1.0.0.1'].includes(r), `${r} may answer NXDOMAIN for malware`);
});

// --- no churn: dead names are not added, and removed ones do not come back ----
// Until 23 Dec 2026 the cleanup removed dead phishing domains, the source still
// listed them, and the fixed pick order took the same ones again: 492 of 550.

const NX = ['ENOTFOUND', 'ENOTFOUND'];
const day = 24 * HOUR;
const pool = Array.from({ length: 40 }, (_, i) => `pool${i}-churn.net`);
const byHash = [...pool].sort((a, b) => { const h = x => require('node:crypto').createHash('sha256').update(x).digest('hex'); return h(a) < h(b) ? -1 : 1; });
const poolRun = opts => run([src('A', '/a', { maxNew: 5 }), src('B', '/b', { maxNew: 5 })],
  { '/a': [200, pool.join('\n')], '/b': [200, pool.join('\n')] }, opts);

test('a candidate that does not exist is passed over, and the living ones get its slot', async () => {
  const gone = byHash.slice(0, 4);
  const r = await poolRun({ dns: Object.fromEntries(gone.map(d => [d, NX])) });
  assert.deepEqual(r.additions.tracking, byHash.slice(4, 9).sort());
  for (const d of gone) assert.ok(r.db.dead_domains.some(x => x.domain === d && x.since === TODAY), `${d} is not remembered`);
});

test('a candidate is dead only when both resolvers say NXDOMAIN', async () => {
  const [a, b, c] = byHash;
  const r = await poolRun({ dns: { [a]: ['ESERVFAIL', 'ESERVFAIL'], [b]: ['ENOTFOUND', 'ETIMEOUT'], [c]: ['ENOTFOUND', 'OK'] } });
  assert.deepEqual(r.additions.tracking, byHash.slice(0, 5).sort());
  assert.equal(r.db.dead_domains, undefined);
});

test('a domain the DNS cleanup removed does not come back while its source still lists it', async () => {
  const dir = tmp('fetch-churn-');
  try {
    const first = (await poolRun({ dir })).additions.tracking;
    const dns = { [first[0]]: NX };
    const argv = ['node', 'fetch-domains.js', '--cleanup'];
    let r;
    for (let i = 1; i <= 3; i++) r = await poolRun({ dir, dns, argv, now: NOW + i * day });
    assert.deepEqual(r.cleanup.removed, [first[0]]);
    r = await poolRun({ dir, dns, now: NOW + 4 * day });
    assert.equal(rec(r.db, first[0]), undefined, 'the removed domain was added again');
    // it lives again later: after retry_dead_after_days it gets a new chance
    const left = policy.dns_cleanup.retry_dead_after_days;
    for (let i = 0; i < 8; i++) r = await poolRun({ dir, now: NOW + (3 + left + i) * day });
    assert.ok(rec(r.db, first[0]), 'a domain that exists again is never tried again');
    assert.equal((r.db.dead_domains || []).length, 0);
  } finally { rm(dir); }
});
