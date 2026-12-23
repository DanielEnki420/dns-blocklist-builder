'use strict';
// tests/test-db.js - data/domains.json, its validation and the data embedded in index.html
//
//   node --test tests/test-db.js

const test   = require('node:test');
const assert = require('node:assert/strict');
const fs     = require('node:fs');
const path   = require('node:path');
const vm     = require('node:vm');
const dbm    = require('../lib/db');
const { root, realDb } = require('./helpers');

// The real database is checked against the real date: the scheduled update
// writes today's date into it, so a fixed date here turns the tests red the
// day after the next update (it did on 2 Dec 2026, see docs/AUDIT-2026-12-02.md).
const today = new Date().toISOString().slice(0, 10);
const valid = () => realDb();
const probs = (db, mutate) => { mutate(db); return dbm.validate(db, { now: today }); };

test('the real database is valid', () => {
  assert.deepEqual(dbm.validate(valid(), { now: today }), []);
});

test('the database keeps the 11 categories, 6 languages and the migrated 2275 domains', () => {
  const db = valid();
  assert.deepEqual(db.categories.map(c => c.id), ['rt', 'epoch', 'compact', 'farright_intl', 'conspiracy', 'antivax', 'chinese_state', 'climate_denial', 'tracking', 'phishing', 'malware']);
  for (const c of db.categories) assert.deepEqual(Object.keys(c.name).sort(), ['de', 'en', 'es', 'fr', 'it', 'pt']);
  assert.ok(db.domains.length >= 2200);
});

test('legacy hand-curated domains carry no invented evidence', () => {
  const hand = valid().domains.filter(r => r.origin === 'hand' && !r.last_reviewed);
  for (const r of hand) {
    assert.deepEqual(r.sources, [], r.domain);
    assert.equal(r.reason, null, r.domain);
    assert.equal(r.confidence, 'unreviewed', r.domain);
    assert.equal(r.last_reviewed, null, r.domain);
  }
});

test('a reviewed hand-curated domain says why it is listed and which page says so', () => {
  const reviewed = valid().domains.filter(r => r.origin === 'hand' && r.last_reviewed);
  assert.ok(reviewed.length > 0);
  for (const r of reviewed) {
    assert.ok(r.reason, `${r.domain}: no reason`);
    assert.notEqual(r.confidence, 'unreviewed', r.domain);
    assert.ok(r.sources.length >= (r.confidence === 'high' ? 2 : 1), `${r.domain}: ${r.confidence} with ${r.sources.length} source(s)`);
    for (const s of r.sources) assert.match(s.url || '', /^https:\/\/[^\s@]+$/, `${r.domain}: ${s.name}`);
    assert.equal(new Set(r.sources.map(s => s.url)).size, r.sources.length, `${r.domain}: the same page twice`);
  }
});

// Until 23 December 2026 the automatic categories still held 78 hand-added domains
// without any source, among them browser-update.org (a harmless project) as malware.
test('no hand-added domain is without a source, in the automatic categories either', () => {
  assert.deepEqual(valid().domains.filter(r => r.origin === 'hand' && !r.sources.length).map(r => r.domain), []);
});

// Newsmax or Tichys Einblick are listed for claims rated as false, not for conspiracy
// theories: the name must say what the evidence shows. The id stays, URLs depend on it.
test('the category conspiracy is named after what its evidence shows', () => {
  const { name } = valid().categories.find(c => c.id === 'conspiracy');
  assert.equal(name.en, 'Repeated False Claims');
  for (const [l, n] of Object.entries(name)) assert.doesNotMatch(n, /conspir|verschw|complot/i, l);
});

test('validation finds each kind of problem', () => {
  assert.match(probs(valid(), db => db.domains.push({ ...db.domains[0] }))[0], /listed twice/);
  assert.match(probs(valid(), db => { db.domains[0].domain = 'not a domain'; })[0], /not in normal form|not a valid domain/);
  assert.match(probs(valid(), db => { db.domains[0].domain = 'Upper.example'; }).join(), /normal form/);
  assert.match(probs(valid(), db => { db.domains[0].category = 'nope'; }).join(), /unknown category/);
  assert.match(probs(valid(), db => { db.domains[0].confidence = 'certain'; }).join(), /confidence/);
  assert.match(probs(valid(), db => { db.domains[0].first_seen = '1.12.2026'; }).join(), /first_seen/);
  assert.match(probs(valid(), db => { db.domains[0].last_seen = '2099-01-01'; }).join(), /future/);
  assert.match(probs(valid(), db => { db.domains[0].reason = '  '; }).join(), /reason/);
  assert.match(probs(valid(), db => { db.domains[0].sources = [{ name: 'X' }]; }).join(), /source without/);
  assert.match(probs(valid(), db => { db.domains[0].confidence = 'high'; db.domains[0].origin = 'hand'; }).join(), /without last_reviewed/);
  assert.match(probs(valid(), db => db.domains.push({ ...db.domains[0], domain: 'github.io' })).join(), /PROTECTED/);
  assert.match(probs(valid(), db => db.domains.push({ ...db.domains[0], domain: 'com' })).join(), /not a valid domain/);
  assert.match(probs(valid(), db => { db.categories[0].name.pt = ''; }).join(), /missing in pt/);
  assert.match(probs(valid(), db => { db.schema_version = 99; })[0], /schema_version/);
});

test('the file is canonical: one domain per line, sorted, and saving changes nothing', () => {
  const text = fs.readFileSync(path.join(root, 'data', 'domains.json'), 'utf8');
  assert.equal(dbm.serialize(JSON.parse(text)), text, 'data/domains.json is not in canonical form: run any script that saves it');
  const names = JSON.parse(text).domains.map(r => r.domain);
  assert.deepEqual(names, [...names].sort());
});

test('dead_domains: one line each, sorted, checked, and absent when empty', () => {
  const db = valid();
  db.dead_domains = [{ domain: 'z-dead.net', since: '2026-12-01' }, { domain: 'a-dead.net', since: '2026-12-02' }];
  const text = dbm.serialize(db);
  assert.match(text, /\n    \{"domain":"a-dead\.net","since":"2026-12-02"\},\n    \{"domain":"z-dead\.net","since":"2026-12-01"\}\n  \],\n  "domains": \[/);
  assert.equal(dbm.serialize(JSON.parse(text)), text);
  assert.deepEqual(dbm.validate(db, { now: today }), []);
  assert.match(probs(valid(), x => { x.dead_domains = [{ domain: 'a-dead.net' }]; }).join(), /dead_domains/);
  db.dead_domains = [];
  assert.doesNotMatch(dbm.serialize(db), /dead_domains/);
});

test('the marker in index.html names a script that exists', () => {
  const [, script] = dbm.BEGIN.match(/by (\S+)/);
  assert.ok(fs.existsSync(path.join(root, script)), script);
});

test('no eval, new Function or vm in the pipeline or the web tool', () => {
  const files = ['index.html', 'fetch-domains.js', 'generate-lists.js', 'bot-listener.js', ...fs.readdirSync(path.join(root, 'lib')).map(f => 'lib/' + f),
    ...fs.readdirSync(path.join(root, 'scripts')).filter(f => f.endsWith('.js')).map(f => 'scripts/' + f)];
  for (const f of files) {
    const text = fs.readFileSync(path.join(root, f), 'utf8').replace(/\/\/.*$/gm, '');
    assert.doesNotMatch(text, /\beval\s*\(|new\s+Function\s*\(|require\(['"]vm['"]\)/, f);
  }
});

// ── index.html ───────────────────────────────────────────────────────────────

const html = () => fs.readFileSync(path.join(root, 'index.html'), 'utf8');

test('the data embedded in index.html is exactly what data/domains.json says', () => {
  assert.equal(dbm.embed(html(), valid()), html(), 'index.html is stale: run node scripts/build-web.js');
  const emb = dbm.readEmbedded(html());
  assert.deepEqual(emb, JSON.parse(JSON.stringify(dbm.webCats(valid()))));
});

test('embedding escapes "<", so a domain or text can never close the script element', () => {
  const db = valid();
  db.categories[0].desc.en = '</script><script>alert(1)</script><!--';
  const out = dbm.embed(html(), db);
  const data = out.slice(out.indexOf(dbm.BEGIN), out.indexOf(dbm.END));
  assert.doesNotMatch(data, /<\/script|<!--/i);
  assert.equal(dbm.readEmbedded(out)[0].desc.en, '</script><script>alert(1)</script><!--', 'it still round-trips');
  // and the page still runs it as one array literal
  const lit = data.match(/const CATS=(\[[\s\S]*\]);/)[1];
  assert.equal(vm.runInNewContext(lit, Object.create(null))[0].desc.en, '</script><script>alert(1)</script><!--');
});

test('embedding needs exactly one pair of markers, else it refuses', () => {
  assert.throws(() => dbm.embed('<script>const CATS=[];</script>', valid()), /expected one/);
  assert.throws(() => dbm.embed(html() + dbm.BEGIN, valid()), /expected one/);
  assert.throws(() => dbm.embed(`${dbm.END}\n${dbm.BEGIN}`, valid()), /DATA:END before DATA:BEGIN/);
});

test('the web tool renders names and descriptions as text, never as HTML from the data', () => {
  // renderCats puts the translated name through esc(); the domain strings never reach innerHTML
  const src = html();
  const render = src.match(/function renderCats\(\)\{[\s\S]*?\n\}/)[0];
  assert.match(render, /esc\(/);
});
