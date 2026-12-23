'use strict';
// lib/db.js - the domain database (data/domains.json) and everything derived
// from it that must stay in step: the data embedded in index.html.
//
// Record of a domain:
//   domain, category, origin ('hand' | 'auto')
//   reason          why it is listed (free text) or null - never invented
//   sources[]       [{ name, url?, seen }] - sources that listed it in a run we saw
//   first_seen      date (YYYY-MM-DD) it first entered the list, or null
//   last_seen       date a source last confirmed it (automatic domains), or null
//   last_reviewed   date it was checked against its sources, or null
//   confidence      'unreviewed' | 'low' | 'medium' | 'high'
//   missed_runs     (automatic domains) complete runs in a row without confirmation
//
// dead_domains (optional) [{ domain, since }] - names the sources still list but
// the DNS says do not exist (NXDOMAIN). fetch-domains.js does not take them again
// until config/policy.json dns_cleanup.retry_dead_after_days have passed.
// short_sources (optional) [{ name, count, runs, since }] - sources that deliver
// less than half of what they used to, see SHORT_RUNS in fetch-domains.js.

const fs   = require('fs');
const path = require('path');
const { isValidDomain, normalize, checkProtected, psl, loadProtected } = require('./domains');

const DB_PATH    = path.join(__dirname, '..', 'data', 'domains.json');
const INDEX_PATH = path.join(__dirname, '..', 'index.html');
const SCHEMA_VERSION = 1;
const CONFIDENCE = ['unreviewed', 'low', 'medium', 'high'];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const BEGIN = '// DATA:BEGIN (generated from data/domains.json by scripts/build-web.js - do not edit by hand)';
const END   = '// DATA:END';

const byDomain = (a, b) => (a.domain < b.domain ? -1 : a.domain > b.domain ? 1 : 0);

function load(file = DB_PATH) {
  const db = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (db.schema_version !== SCHEMA_VERSION)
    throw new Error(`${file}: schema_version ${db.schema_version}, this code reads ${SCHEMA_VERSION}`);
  return db;
}

// One line per domain: a diff of a weekly update shows exactly the domains that
// changed, and the file stays small.
function serialize(db) {
  const head = { ...db }; delete head.categories; delete head.domains; delete head.dead_domains;
  const lines = ['{'];
  for (const [k, v] of Object.entries(head)) lines.push(`  ${JSON.stringify(k)}: ${JSON.stringify(v)},`);
  lines.push('  "categories": [');
  lines.push(db.categories.map(c => '    ' + JSON.stringify(c)).join(',\n'));
  lines.push('  ],');
  if (db.dead_domains?.length) {
    lines.push('  "dead_domains": [');
    lines.push([...db.dead_domains].sort(byDomain).map(d => '    ' + JSON.stringify(d)).join(',\n'));
    lines.push('  ],');
  }
  lines.push('  "domains": [');
  lines.push([...db.domains].sort(byDomain).map(d => '    ' + JSON.stringify(d)).join(',\n'));
  lines.push('  ]', '}', '');
  return lines.join('\n');
}

function save(db, file = DB_PATH) {
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, serialize(db));
  fs.renameSync(tmp, file);
}

// validate - every problem of the database as a list of strings (empty = fine)
function validate(db, { list = psl(), prot = loadProtected(), now } = {}) {
  const problems = [];
  const add = m => problems.push(m);
  if (db.schema_version !== SCHEMA_VERSION) add(`schema_version ${db.schema_version}`);
  const cats = new Map();
  for (const c of db.categories || []) {
    if (!/^[a-z][a-z0-9_]*$/.test(c.id || '')) add(`category id "${c.id}" is not a slug`);
    if (cats.has(c.id)) add(`category ${c.id} twice`);
    cats.set(c.id, c);
    if (!['hand', 'auto'].includes(c.kind)) add(`category ${c.id}: kind "${c.kind}"`);
    for (const l of ['de', 'en', 'it', 'es', 'fr', 'pt'])
      if (!c.name?.[l] || !c.desc?.[l]) add(`category ${c.id}: name/desc missing in ${l}`);
  }
  const seen = new Map();
  for (const r of db.domains || []) {
    const d = r.domain;
    if (typeof d !== 'string' || d !== normalize(d)) add(`${d}: not in normal form`);
    if (!isValidDomain(d)) add(`${d}: not a valid domain`);
    if (seen.has(d)) add(`${d}: listed twice (${seen.get(d)} and ${r.category})`);
    seen.set(d, r.category);
    if (!cats.has(r.category)) add(`${d}: unknown category "${r.category}"`);
    else if (r.origin === 'auto' && cats.get(r.category).kind !== 'auto') add(`${d}: origin auto in hand category ${r.category}`);
    if (!['hand', 'auto'].includes(r.origin)) add(`${d}: origin "${r.origin}"`);
    if (!CONFIDENCE.includes(r.confidence)) add(`${d}: confidence "${r.confidence}"`);
    if (!Array.isArray(r.sources)) add(`${d}: sources is not a list`);
    else for (const s of r.sources) if (!s.name || !DATE_RE.test(s.seen || '')) add(`${d}: source without name or "seen" date`);
    for (const k of ['first_seen', 'last_seen', 'last_reviewed'])
      if (r[k] !== null && !DATE_RE.test(r[k] || '')) add(`${d}: ${k} "${r[k]}"`);
    if (r.reason !== null && (typeof r.reason !== 'string' || !r.reason.trim())) add(`${d}: reason must be null or text`);
    if (r.confidence !== 'unreviewed' && r.origin === 'hand' && !r.last_reviewed)
      add(`${d}: confidence "${r.confidence}" without last_reviewed`);
    if (r.last_seen && now && r.last_seen > now) add(`${d}: last_seen ${r.last_seen} lies in the future`);
    const why = isValidDomain(d) ? checkProtected(d, list, prot) : null;
    if (why) add(`${d}: PROTECTED ${why}`);
  }
  for (const r of db.dead_domains || [])
    if (!isValidDomain(r?.domain) || !DATE_RE.test(r?.since || '')) add(`dead_domains: ${JSON.stringify(r)} needs a domain and a "since" date`);
  return problems;
}

// categories as the web tool and the generators use them
function webCats(db) {
  const by = new Map(db.categories.map(c => [c.id, []]));
  for (const r of [...db.domains].sort(byDomain)) by.get(r.category)?.push(r.domain);
  return db.categories.map(c => ({ id: c.id, color: c.color, bg: c.bg, name: c.name, desc: c.desc, domains: by.get(c.id) }));
}

// JSON that is safe inside a <script> element: no "</script>", no "<!--"
const scriptJson = v => JSON.stringify(v, null, 0)
  .replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');

function embedLiteral(db) {
  const cats = webCats(db);
  return 'const CATS=[\n' + cats.map(c => '  ' + scriptJson(c)).join(',\n') + '\n];';
}

// embed - index.html with the data section replaced. Exactly one marker pair,
// else it refuses: a half-edited file must not be "repaired" silently.
function embed(html, db) {
  const b = html.split(BEGIN).length - 1, e = html.split(END).length - 1;
  if (b !== 1 || e !== 1) throw new Error(`index.html: expected one "${BEGIN}" / "${END}" pair, found ${b}/${e}`);
  const i = html.indexOf(BEGIN), j = html.indexOf(END);
  if (j < i) throw new Error('index.html: DATA:END before DATA:BEGIN');
  return html.slice(0, i) + BEGIN + '\n' + embedLiteral(db) + '\n' + html.slice(j);
}

// the embedded categories of an index.html, parsed as JSON (no evaluation)
function readEmbedded(html) {
  const i = html.indexOf(BEGIN), j = html.indexOf(END);
  if (i < 0 || j < 0) throw new Error('index.html has no DATA markers');
  const m = html.slice(i, j).match(/const CATS=(\[[\s\S]*\]);/);
  if (!m) throw new Error('index.html: no CATS literal between the DATA markers');
  return JSON.parse(m[1]);
}

module.exports = { DB_PATH, INDEX_PATH, SCHEMA_VERSION, CONFIDENCE, BEGIN, END, load, save, serialize, validate, webCats, embed, readEmbedded, byDomain };
