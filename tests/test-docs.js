'use strict';
// tests/test-docs.js - the issue templates, the links to them, and the
// license notes for the sources
//
//   node --test tests/test-docs.js
//
// README.md linked to two templates that did not exist (until 19 Nov 2026), so
// every "Open a GitHub Issue" link opened an empty issue.

const test   = require('node:test');
const assert = require('node:assert/strict');
const fs     = require('node:fs');
const path   = require('node:path');

const root  = path.join(__dirname, '..');
const tdir  = path.join(root, '.github', 'ISSUE_TEMPLATE');
const read  = f => fs.readFileSync(path.join(root, f), 'utf8');
const templates = fs.existsSync(tdir) ? fs.readdirSync(tdir).filter(f => f.endsWith('.md')) : [];

test('every template link in the docs and the web tool points to a template', () => {
  let links = 0;
  for (const f of ['README.md', 'CONTRIBUTING.md', 'index.html']) {
    for (const [, name] of read(f).matchAll(/issues\/new\?template=([\w.-]+)/g)) {
      links++;
      assert.ok(templates.includes(name), `${f} links to ${name}, which is not in .github/ISSUE_TEMPLATE/`);
    }
  }
  assert.ok(links >= 4, `only ${links} template links found`);
});

test('every template has a name, a description and a title', () => {
  assert.ok(templates.length >= 4, `templates: ${templates.join(', ')}`);
  for (const t of templates) {
    const head = fs.readFileSync(path.join(tdir, t), 'utf8').match(/^---\n([\s\S]*?)\n---\n/);
    assert.ok(head, `${t}: no front matter`);
    for (const key of ['name', 'about', 'title'])
      assert.match(head[1], new RegExp(`^${key}: \\S`, 'm'), `${t}: no ${key}`);
  }
});

test('the domain template names every category of the web tool', () => {
  const dbm = require('../lib/db');
  const cats = dbm.webCats(dbm.load());
  const text = fs.readFileSync(path.join(tdir, 'domain_suggestion.md'), 'utf8').replace(/\s+/g, ' ');
  for (const c of cats) assert.ok(text.includes(c.name.en), `missing: ${c.name.en}`);
});

// The automatic categories copy domains from public lists, and some of them are
// GPL-3.0. Until 19 Nov 2026 the README said only "MIT"; a new source must come
// with its terms.
test('the license section names every source of the weekly update', () => {
  const { SOURCES } = require('../fetch-domains.js');
  const section = read('README.md').split(/^## License$/m)[1];
  assert.ok(section, 'README.md has no "## License" section');
  for (const s of SOURCES)
    assert.ok(section.includes(s.name), `the license section in README.md does not name "${s.name}": add its terms`);
});

// The README said "at most 5 % per run" long after phishing had its own 50 %.
test('the README names the cleanup limits of config/policy.json', () => {
  const p = JSON.parse(read('config/policy.json'));
  const text = read('README.md').replace(/\s+/g, ' ');
  const pct = c => `${c} ${Math.round((p.categories[c].dns_max_removed_fraction ?? p.dns_cleanup.max_removed_fraction) * 100)} %`;
  assert.ok(text.includes(`(${['phishing', 'malware', 'tracking'].map(pct).join(', ')})`), ['phishing', 'malware', 'tracking'].map(pct).join(', '));
  assert.ok(text.includes(`for ${p.dns_cleanup.retry_dead_after_days} days`), 'retry_dead_after_days');
});

// The README said "none of the 167 editorial ones" when there were 225. Automatic
// categories change daily, so only the numbers that change by hand are checked.
test('the README has the current numbers of the hand-curated categories', () => {
  const dbm = require('../lib/db');
  const db = dbm.load();
  const text = read('README.md').replace(/\s+/g, ' ');
  const auto = ['tracking', 'phishing', 'malware'];
  const hand = db.domains.filter(d => !auto.includes(d.category));
  const key = name => name.toLowerCase().replace(/[^a-z]/g, '').slice(0, 8);
  const rows = [...read('README.md').matchAll(/^\| [^\x00-\x7f]\S* (.+?) \| (\d+) \|/gm)].map(m => [key(m[1]), Number(m[2])]);
  const want = dbm.webCats(db).filter(c => !auto.includes(c.id))
    .map(c => [key(c.name.en), hand.filter(d => d.category === c.id).length]);
  assert.equal(want.length, 8);
  assert.deepEqual(rows.slice(0, 8), want);
  assert.ok(text.includes(`Each of the ${hand.length} domains`), `total ${hand.length}`);
  assert.ok(text.includes(`none of the ${hand.length} editorial ones`), `overlap ${hand.length}`);
  for (const level of ['high', 'medium', 'low'])
    assert.ok(text.includes(`| \`${level}\` | ${hand.filter(d => d.confidence === level).length} |`), level);
});

test('allowlist.txt points to the file the hand-curated domains live in', () => {
  assert.match(read('allowlist.txt').replace(/\n# ?/g, ' '), /removed in data\/domains\.json by hand/);
});
