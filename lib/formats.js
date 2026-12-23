'use strict';
// lib/formats.js - the six export formats, in both directions.
//
// render:  domain -> the line(s) of the format (used by generate-lists.js)
// parse:   the lines of a list file -> the set of domains it blocks (used by the
//          quality gate, which does not trust the generator: it reads the
//          finished files back and compares them)
//
// The file names and the line formats are a public interface: Pi-hole, AdGuard
// Home, dnsmasq, Unbound and BIND instances all over subscribe to them.
//
// LISTS_SCHEMA is the version of these line formats, written to
// lists/manifest.json. A Pi whose software is older stops there and asks for a
// software update instead of refusing the lists for ever.
//   1  dnsmasq: one line per domain, "address=/d/0.0.0.0". dnsmasq then answers
//      only A itself and forwards AAAA (seen with 2.91): the site stayed
//      reachable over IPv6
//   2  dnsmasq: a second line per domain, "address=/d/::"
//   3  Pi-hole: "||d^" instead of "d". Pi-hole takes a plain name literally: with
//      "rt.com" on the list www.rt.com stayed reachable (seen with 6.9.1). Needs
//      Pi-hole FTL 5.22 or newer

const LISTS_SCHEMA = 3;

const FORMATS = [
  { ext: 'hosts.txt',    name: 'hosts (/etc/hosts)', comment: '#', fn: d => `0.0.0.0 ${d}` },
  { ext: 'pihole.txt',   name: 'Pi-hole adlist',     comment: '#', fn: d => `||${d}^` },
  { ext: 'dnsmasq.conf', name: 'dnsmasq',            comment: '#', fn: d => `address=/${d}/0.0.0.0\naddress=/${d}/::` },
  { ext: 'adguard.txt',  name: 'AdGuard Home',       comment: '#', fn: d => `||${d}^` },
  { ext: 'unbound.conf', name: 'Unbound',            comment: '#', fn: d => `local-zone: "${d}." static` },
  { ext: 'rpz.txt',      name: 'RPZ (BIND9)',        comment: ';', zone: true, fn: d => `${d} CNAME .\n*.${d} CNAME .` },
];

const D = '([a-z0-9.-]+)';
const PARSERS = {
  'hosts.txt':    l => (l.match(new RegExp(`^0\\.0\\.0\\.0 ${D}$`)) || [])[1],
  'pihole.txt':   (l, schema) => (l.match(new RegExp(schema < 3 ? `^${D}$` : `^\\|\\|${D}\\^$`)) || [])[1],
  'adguard.txt':  l => (l.match(new RegExp(`^\\|\\|${D}\\^$`)) || [])[1],
  'unbound.conf': l => (l.match(new RegExp(`^local-zone: "${D}\\." static$`)) || [])[1],
};

// Two formats need a pair of lines per domain: the rule and its twin. A rule
// without its twin blocks only half (the apex but not the subdomains, IPv4 but
// not IPv6), so the parser reports it. m[1] marks the twin, m[2] is the domain.
const PAIRS = {
  'rpz.txt':      { re: new RegExp(`^(\\*\\.)?${D} CNAME \\.$`), domain: m => m[2], twin: m => !!m[1],
                    noTwin: d => `no "*." rule for ${d}`, noRule: d => `"*.${d}" without its apex rule` },
  'dnsmasq.conf': { re: new RegExp(`^address=/${D}/(0\\.0\\.0\\.0|::)$`), domain: m => m[1], twin: m => m[2] === '::',
                    noTwin: d => `no IPv6 (::) line for ${d}`, noRule: d => `IPv6 line for ${d} without its 0.0.0.0 line` },
};
const ZONE_HEADER = [/^\$TTL \d+$/, /^@ IN SOA \S+ \S+ \d+ \d+ \d+ \d+ \d+$/, /^@ IN NS \S+$/];

// parseList - { domains: Set, bad: [lines that are neither comment nor rule] }
// `schema` is the version the file was written in (manifest.schema_version).
function parseList(ext, text, schema = LISTS_SCHEMA) {
  const domains = new Set(), twins = new Set(), bad = [];
  const comment = ext === 'rpz.txt' ? ';' : '#';
  const pair = PAIRS[ext];
  let zone = 0;
  for (const raw of text.split('\n')) {
    const l = raw.trimEnd();
    if (!l || l.startsWith(comment)) continue;
    if (ext === 'rpz.txt' && ZONE_HEADER.some(re => re.test(l))) { zone++; continue; }
    let d, set = domains;
    if (pair) { const m = l.match(pair.re); if (m) { d = pair.domain(m); if (pair.twin(m)) set = twins; } }
    else d = PARSERS[ext](l, schema);
    if (d === undefined) bad.push(l); else if (set.has(d)) bad.push(`duplicate: ${l}`); else set.add(d);
  }
  if (ext === 'rpz.txt' && zone !== 3) bad.push(`zone header has ${zone} of 3 records ($TTL, SOA, NS)`);
  if (pair) {
    const single = ext === 'dnsmasq.conf' && schema < 2;
    if (!single) for (const d of domains) if (!twins.has(d)) bad.push(pair.noTwin(d));
    for (const d of twins) if (!domains.has(d)) bad.push(pair.noRule(d));
  }
  return { domains, bad };
}

module.exports = { FORMATS, LISTS_SCHEMA, parseList };
