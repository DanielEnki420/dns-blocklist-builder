'use strict';
// lib/domains.js - one definition of "a domain we may list", used by the
// fetcher, the generator and the quality gate.
//
//   normalize(s)            lower case, no trailing dot, punycode; '' if hopeless
//   isValidDomain(d)        syntax only (LDH labels, no IP, no reserved TLD)
//   loadPsl(text)           parse a Public Suffix List
//   psl.suffix(d)           public suffix of d (longest matching rule)
//   psl.isSuffix(d)         d is itself a public suffix (e.g. com, github.io)
//   checkProtected(d, ...)  why d must not be blocked, or null
//
// Public suffixes and hosting platforms are the dangerous ones: dnsmasq,
// AdGuard, Unbound and RPZ block a name together with everything below it, so
// listing "github.io" or "amazonaws.com" would block every site hosted there.

const fs   = require('fs');
const path = require('path');
const { domainToASCII } = require('url');

const ROOT = path.join(__dirname, '..');
const PSL_PATH = path.join(ROOT, 'data', 'public_suffix_list.dat');
const PROTECTED_PATH = path.join(ROOT, 'config', 'protected-platforms.json');

const DOMAIN_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;
const RESERVED  = new Set(['localhost', 'local', 'internal', 'example', 'test', 'invalid', 'onion']);

function normalize(s) {
  if (typeof s !== 'string') return '';
  let d = s.trim().toLowerCase();
  if (d.endsWith('.')) d = d.slice(0, -1);
  if (!d || /[\s/:@?#*]/.test(d)) return '';
  if (/[^\x00-\x7f]/.test(d)) d = domainToASCII(d);
  return d;
}

function isValidDomain(d) {
  if (!d || typeof d !== 'string' || d.length > 253) return false;
  if (!DOMAIN_RE.test(d))                            return false;
  if (/^(\d{1,3}\.){3}\d{1,3}$/.test(d))             return false; // IPv4
  if (RESERVED.has(d.split('.').pop()))              return false;
  return true;
}

// ── Public Suffix List ────────────────────────────────────────────────────────
// Rules: "a.b" (normal), "*.a" (wildcard), "!x.a" (exception). Algorithm from
// https://publicsuffix.org/list/ : the matching rule with the most labels wins,
// an exception wins over everything; no match means the rule "*".
function loadPsl(text) {
  const normal = new Set(), wild = new Set(), except = new Set();
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('//')) continue;
    const rule = line.split(/\s/)[0].toLowerCase();
    const ascii = rule.replace(/^[!*.]+/, '').split('.').map(l => domainToASCII(l) || l).join('.');
    if (rule.startsWith('!')) except.add(ascii);
    else if (rule.startsWith('*.')) wild.add(ascii);
    else normal.add(ascii);
  }

  function suffix(domain) {
    const labels = domain.split('.');
    // exception rule: the suffix is the rule without its leftmost label
    for (let i = 0; i < labels.length; i++) {
      if (except.has(labels.slice(i).join('.'))) return labels.slice(i + 1).join('.');
    }
    let best = 1; // implicit "*"
    for (let i = 0; i < labels.length; i++) {
      const rest = labels.slice(i).join('.');
      const n = labels.length - i;
      if (normal.has(rest)) best = Math.max(best, n);
      // wildcard "*.a" matches "x.a": the rule has n labels
      if (i + 1 < labels.length && wild.has(labels.slice(i + 1).join('.'))) best = Math.max(best, n);
    }
    return labels.slice(-best).join('.');
  }
  return {
    suffix,
    isSuffix: d => suffix(d) === d,
    registrable(d) {
      const s = suffix(d);
      if (s === d) return null;
      const rest = d.slice(0, -(s.length + 1)).split('.');
      return `${rest[rest.length - 1]}.${s}`;
    },
    size: normal.size + wild.size + except.size,
  };
}

let pslCache;
function psl(file = PSL_PATH) {
  if (file === PSL_PATH && pslCache) return pslCache;
  const p = loadPsl(fs.readFileSync(file, 'utf8'));
  if (file === PSL_PATH) pslCache = p;
  return p;
}

// ── Protected names ───────────────────────────────────────────────────────────
// config/protected-platforms.json:
//   never:     "github.com" - this name, its parents and everything below it
//              must never be listed
//   platforms: "github.io" - hosting platforms; the name itself and its parents
//              must not be listed, a single hosted site below it may be
function loadProtected(file = PROTECTED_PATH) {
  const j = JSON.parse(fs.readFileSync(file, 'utf8'));
  const norm = a => (a || []).map(normalize).filter(Boolean);
  return { never: norm(j.never), platforms: norm(j.platforms) };
}

const isUnder = (d, parent) => d === parent || d.endsWith('.' + parent);

// checkProtected - the reason a domain must not be listed, or null.
function checkProtected(d, list = psl(), prot = loadProtected()) {
  if (list.isSuffix(d)) return `${d} is a public suffix: blocking it blocks every site below it`;
  for (const n of prot.never) {
    if (isUnder(d, n)) return `${d} is under protected name ${n}`;
    if (isUnder(n, d)) return `${d} is a parent of protected name ${n}`;
  }
  for (const p of prot.platforms) {
    if (d === p) return `${d} is a hosting platform: blocking it blocks every site on it`;
    if (isUnder(p, d)) return `${d} is a parent of hosting platform ${p}`;
  }
  return null;
}

module.exports = { normalize, isValidDomain, loadPsl, psl, loadProtected, checkProtected, isUnder, PSL_PATH, PROTECTED_PATH };
