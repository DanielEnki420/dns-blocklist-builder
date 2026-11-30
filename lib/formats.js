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

const FORMATS = [
  { ext: 'hosts.txt',    name: 'hosts (/etc/hosts)', comment: '#', fn: d => `0.0.0.0 ${d}` },
  { ext: 'pihole.txt',   name: 'Pi-hole adlist',     comment: '#', fn: d => d },
  { ext: 'dnsmasq.conf', name: 'dnsmasq',            comment: '#', fn: d => `address=/${d}/0.0.0.0` },
  { ext: 'adguard.txt',  name: 'AdGuard Home',       comment: '#', fn: d => `||${d}^` },
  { ext: 'unbound.conf', name: 'Unbound',            comment: '#', fn: d => `local-zone: "${d}." static` },
  { ext: 'rpz.txt',      name: 'RPZ (BIND9)',        comment: ';', zone: true, fn: d => `${d} CNAME .\n*.${d} CNAME .` },
];

const D = '([a-z0-9.-]+)';
const PARSERS = {
  'hosts.txt':    l => (l.match(new RegExp(`^0\\.0\\.0\\.0 ${D}$`)) || [])[1],
  'pihole.txt':   l => (l.match(new RegExp(`^${D}$`)) || [])[1],
  'dnsmasq.conf': l => (l.match(new RegExp(`^address=/${D}/0\\.0\\.0\\.0$`)) || [])[1],
  'adguard.txt':  l => (l.match(new RegExp(`^\\|\\|${D}\\^$`)) || [])[1],
  'unbound.conf': l => (l.match(new RegExp(`^local-zone: "${D}\\." static$`)) || [])[1],
};

// parseList - { domains: Set, bad: [lines that are neither comment nor rule] }
function parseList(ext, text) {
  const domains = new Set(), bad = [];
  const comment = ext === 'rpz.txt' ? ';' : '#';
  const wild = new Set();
  const lines = text.split('\n');
  let zone = 0;
  for (const raw of lines) {
    const l = raw.trimEnd();
    if (!l || l.startsWith(comment)) continue;
    if (ext === 'rpz.txt') {
      if (/^\$TTL \d+$/.test(l) || /^@ IN SOA \S+ \S+ \d+ \d+ \d+ \d+ \d+$/.test(l) || /^@ IN NS \S+$/.test(l)) { zone++; continue; }
      const m = l.match(new RegExp(`^(\\*\\.)?${D} CNAME \\.$`));
      if (!m) { bad.push(l); continue; }
      (m[1] ? wild : domains).add(m[2]);
      continue;
    }
    const d = PARSERS[ext](l);
    if (d === undefined) bad.push(l); else if (domains.has(d)) bad.push(`duplicate: ${l}`); else domains.add(d);
  }
  if (ext === 'rpz.txt') {
    if (zone !== 3) bad.push(`zone header has ${zone} of 3 records ($TTL, SOA, NS)`);
    for (const d of domains) if (!wild.has(d)) bad.push(`no "*." rule for ${d}`);
    for (const d of wild) if (!domains.has(d)) bad.push(`"*.${d}" without its apex rule`);
  }
  return { domains, bad };
}

module.exports = { FORMATS, parseList };
