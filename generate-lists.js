#!/usr/bin/env node
'use strict';
// Generates the blocklist files from data/domains.json.
//
//   node generate-lists.js                      write lists/ (in place)
//   node generate-lists.js --out DIR [--base D] write into DIR; D (default DIR)
//                                               holds the previous lists, which
//                                               keep their "Generated" date and
//                                               RPZ serial while the rules stay
//   node generate-lists.js --db FILE            another database
//
// Output: 6 formats x (all + 11 categories + 4 profiles), and manifest.json
// with the sha256 of every file. Refuses to write anything when the database
// has a problem (invalid or duplicate domain, protected platform ...).
// Used by: .github/workflows/update-lists.yml, tests/

const fs   = require('fs');
const path = require('path');
const crypto = require('crypto');
const dbm  = require('./lib/db');
const { FORMATS, LISTS_SCHEMA } = require('./lib/formats');

const arg = (name, dflt) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : dflt; };
const OUT  = path.resolve(arg('--out', path.join(__dirname, 'lists')));
const BASE = path.resolve(arg('--base', OUT));
const DB   = arg('--db', dbm.DB_PATH);
const read = f => JSON.parse(fs.readFileSync(path.join(__dirname, 'config', f), 'utf8'));

const db = dbm.load(DB);
const problems = dbm.validate(db);
if (problems.length) {
  console.error(`${problems.length} problem(s) in ${DB}, nothing written:`);
  for (const p of problems.slice(0, 30)) console.error('  ' + p);
  process.exit(1);
}

const CATS = dbm.webCats(db);
const kind = Object.fromEntries(db.categories.map(c => [c.id, c.kind]));
const today = new Date().toISOString().split('T')[0];
const LICENSE_URL = 'https://github.com/DanielEnki420/dns-blocklist-builder#license';
const SOURCE_URL  = 'https://github.com/DanielEnki420/dns-blocklist-builder';

// The categories the automatic update fills from third-party lists have their
// terms in the README (## License); subscribers never see it, so each header says it.
const license = ids => {
  const auto = ids.filter(id => kind[id] === 'auto');
  const names = auto.length > 1 ? `${auto.slice(0, -1).join(', ')} and ${auto.at(-1)}` : auto.join('');
  if (!auto.length) return `License: MIT, see ${LICENSE_URL}`;
  if (auto.length === ids.length) return `License: not MIT. These domains come from third-party lists with their own terms: ${LICENSE_URL}`;
  return `License: MIT for the hand-curated categories. The categories ${names} come from third-party lists with their own terms: ${LICENSE_URL}`;
};

// Zone files (RPZ) only know ";" comments; a "#" line there is a broken record.
const comment = (c, lines) => lines.map(l => l === '' ? '' : `${c} ${l}`).join('\n');

// RPZ is a zone file. BIND and Unbound load it only with SOA and NS, and take its
// name from the zone the user configures in named.conf: so the rules are relative
// names (no trailing dot, no $ORIGIN), with "*." for the subdomains, as in the
// BIND manual. Refresh is one day. The serial is the Unix time of the last change
// of the rules; it stays when they stay.
const RPZ_ZONE = serial => [
  '$TTL 3600',
  `@ IN SOA localhost. hostmaster.localhost. ${serial} 86400 900 2592000 7200`,
  '@ IN NS localhost.',
  ''
].join('\n');
const rules = text => text.split('\n').filter(l => l && !/^[#;$@]/.test(l)).join('\n');
const readOld = rel => { try { return fs.readFileSync(path.join(BASE, rel), 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; return ''; } };
const oldDate = old => (old.match(/^[#;] Generated: (\d{4}-\d{2}-\d{2})$/m) || [])[1];
function rpzSerial(old, body) {
  const prev = Number((old.match(/^@ IN SOA \S+ \S+ (\d+) /m) || [])[1] || 0);
  if (prev && rules(old) === body) return prev;
  return Math.max(prev + 1, Math.floor(Date.now() / 1000));
}

const written = {}; // relative path -> { sha256, bytes, domains }
function emit(rel, fmt, headerLines, domains) {
  const c = fmt.comment;
  const body = domains.map(fmt.fn).join('\n');
  const old = readOld(rel);
  const same = old && rules(old) === rules(body);
  const date = (same && oldDate(old)) || today;
  const header = comment(c, [
    '============================================================',
    ...headerLines.map(l => l.replace('@DATE@', date)),
    '============================================================',
    ''
  ]);
  const zone = fmt.zone ? RPZ_ZONE(rpzSerial(old, rules(body))) : '';
  const text = header + zone + body + '\n';
  const target = path.join(OUT, rel);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, text);
  written[rel] = { sha256: crypto.createHash('sha256').update(text).digest('hex'), bytes: Buffer.byteLength(text), domains: domains.length, date };
}

const allDomains = [...new Set(CATS.flatMap(c => c.domains))].sort();

// ── combined lists ────────────────────────────────────────────────────────────
for (const fmt of FORMATS) {
  emit(`blocklist-all.${fmt.ext}`, fmt, [
    'DNS Blocklist Builder – All Categories',
    `Format: ${fmt.name}`,
    'Generated: @DATE@',
    `Categories: ${CATS.length}`,
    `Domains: ${allDomains.length}`,
    license(CATS.map(c => c.id)),
    `Source: ${SOURCE_URL}`,
    `Issues: ${SOURCE_URL}/issues`,
  ], allDomains);
}
console.log(`✓ blocklist-all.* (${allDomains.length} domains, ${FORMATS.length} formats)`);

// ── per category ──────────────────────────────────────────────────────────────
for (const cat of CATS) {
  const domains = [...new Set(cat.domains)].sort();
  for (const fmt of FORMATS) {
    emit(`by-category/${cat.id}.${fmt.ext}`, fmt, [
      `DNS Blocklist Builder – ${cat.name.en}`,
      `Category: ${cat.id}`,
      `Format: ${fmt.name}`,
      'Generated: @DATE@',
      `Domains: ${domains.length}`,
      license([cat.id]),
      `Source: ${SOURCE_URL}`,
    ], domains);
  }
}
console.log(`✓ by-category/ (${CATS.length} cats x ${FORMATS.length} formats)`);

// ── profiles ──────────────────────────────────────────────────────────────────
const profiles = read('profiles.json').profiles;
const known = new Set(CATS.map(c => c.id));
const profileInfo = {};
for (const p of profiles) {
  const ids = p.categories === '*' ? CATS.map(c => c.id) : p.categories;
  for (const id of ids) if (!known.has(id)) { console.error(`profile ${p.id}: unknown category ${id}`); process.exit(1); }
  const domains = [...new Set(CATS.filter(c => ids.includes(c.id)).flatMap(c => c.domains))].sort();
  profileInfo[p.id] = { categories: ids, domains: domains.length };
  for (const fmt of FORMATS) {
    emit(`profiles/${p.id}.${fmt.ext}`, fmt, [
      `DNS Blocklist Builder – Profile: ${p.name.en}`,
      `Profile: ${p.id}`,
      `Categories: ${ids.join(', ')}`,
      `Format: ${fmt.name}`,
      'Generated: @DATE@',
      `Domains: ${domains.length}`,
      license(ids),
      `Source: ${SOURCE_URL}`,
    ], domains);
  }
}
console.log(`✓ profiles/ (${profiles.length} profiles x ${FORMATS.length} formats)`);

// ── manifest ──────────────────────────────────────────────────────────────────
// What a subscriber (the Pi) checks before it trusts a download: schema, counts
// and the sha256 of every file. No clock inside: it only changes with the lists.
const files = Object.fromEntries(Object.entries(written).sort(([a], [b]) => (a < b ? -1 : 1))
  .map(([k, v]) => [k, { sha256: v.sha256, bytes: v.bytes, domains: v.domains }]));
const manifest = {
  schema_version: LISTS_SCHEMA,
  generated: Object.values(written).map(w => w.date).sort().at(-1),
  domains: allDomains.length,
  categories: Object.fromEntries(CATS.map(c => [c.id, c.domains.length])),
  profiles: profileInfo,
  files,
};
fs.writeFileSync(path.join(OUT, 'manifest.json'), JSON.stringify(manifest, null, 1) + '\n');
console.log(`\nDone: ${allDomains.length} domains, ${CATS.length} categories, ${FORMATS.length} formats, ${Object.keys(files).length} files`);
