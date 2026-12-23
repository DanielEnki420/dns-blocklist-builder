#!/usr/bin/env node
'use strict';
// fetch-domains.js — fetches new domains from external sources → data/domains.json
//
// Usage:
//   node fetch-domains.js                      fetch new domains, expire old ones
//   node fetch-domains.js --categories a,b     only the sources/categories named
//   node fetch-domains.js --cleanup            also check DNS (NXDOMAIN, confirmed repeatedly)
//   node fetch-domains.js --dry-run            preview changes without writing any files
//   node fetch-domains.js --allowlist-only     only apply allowlist.txt, fetch nothing
//
// allowlist.txt holds false positives: the automatic categories (those with
// sources) drop these domains and never add them again. See the file itself.
//
// Every automatic domain carries its provenance in data/domains.json: the
// sources that listed it in a run, first_seen, last_seen, confidence. Expiry is
// time-based per category (config/policy.json): a domain goes when its sources
// have not confirmed it for expire_after_days AND in at least expire_min_missed_runs
// complete runs. Hand-curated domains never expire and are never removed here.
//
// A new domain must exist: a candidate both cleanup resolvers answer with NXDOMAIN
// is not added, and neither is one the DNS cleanup removed. Both are remembered in
// dead_domains and tried again after dns_cleanup.retry_dead_after_days. The sources
// keep listing dead names, and the pick below is a fixed order: without this memory
// every removed domain came straight back (15 to 22 Dec 2026: 492 of 550 additions).
//
// A source that fails (HTTP error, timeout, too large, too few valid domains,
// less than half of what it delivered last time, until it has done so for
// SHORT_RUNS runs and SHORT_HOURS hours) is skipped so the others still
// update, and it is reported: listed at the end, as a GitHub warning in
// Actions, and written to $FAILED_SOURCES_FILE if that is set (the workflow
// turns a non-empty file into a failed run, so it is noticed).
// Tests: node --test tests/test-fetch-domains.js

const crypto = require('crypto');
const dnsmod = require('dns');
const fs     = require('fs');
const path   = require('path');
const http   = require('./lib/http');
const dbm    = require('./lib/db');
const { normalize, isValidDomain, checkProtected, psl, loadProtected } = require('./lib/domains');

const ALLOWLIST_PATH = path.join(__dirname, 'allowlist.txt');
const CACHE_DIR  = path.join(__dirname, '.cache');
const CACHE_FILE = path.join(CACHE_DIR, 'source-cache.json');
const POLICY_PATH = path.join(__dirname, 'config', 'policy.json');

// Domain must appear in ≥MIN_SOURCES sources within its category before being added.
// Only applied when a category has ≥2 sources; otherwise all valid domains are candidates.
const MIN_SOURCES  = 2;
const DNS_BATCH    = 30; // concurrent DNS lookups during cleanup
// A source that returns less than this share of what it returned last time is
// treated as truncated, not as "these domains are gone".
const TRUNCATED_BELOW = 0.5;
// ... unless it keeps delivering about that much: then the list really is shorter,
// and the short one becomes the new baseline. Before, it was refused for ever.
// Counted in the database (short_sources), not in the cache: a run with a refused
// source is red, and actions/cache saves nothing after a red run.
const SHORT_RUNS  = 3;
const SHORT_HOURS = 48;

// ── Sources ───────────────────────────────────────────────────────────────────
// Each source maps to a category id (data/domains.json).
// maxNew (optional) caps how many new domains are added per category per run
// after filtering; the default is max_new_per_run of the category in
// config/policy.json (a safety valve should a source go bad; the rest follows
// in the next runs).
// minEntries: fewer valid domains than this counts as a failed source - a 200
// with an error page, a changed format or an abandoned list (Disconnect Malware
// shrank to one test domain and went unnoticed that way).
// maxBytes: downloads are cut off at this size (default 64 MiB).
// Every source needs a sample of its format in tests/test-fetch-domains.js.
const SOURCES = [
  // tracking: ads and tracking. Hagezi takes yoyo as one of its inputs, so here
  // the second source is Hagezi's curation of yoyo (popular domains only, few
  // false positives) rather than an independent confirmation.
  {
    cat: 'tracking', minEntries: 1000,
    name: "Peter Lowe's Ad & Tracking List",
    url: 'https://pgl.yoyo.org/adservers/serverlist.php?hostformat=nohtml&showintro=0&mimetype=plaintext',
  },
  {
    cat: 'tracking', minEntries: 10,
    name: 'Disconnect.me Tracking',
    url: 'https://s3.amazonaws.com/lists.disconnect.me/simple_tracking.txt',
  },
  {
    cat: 'tracking', minEntries: 10000,
    name: 'Hagezi Multi Light',
    url: 'https://raw.githubusercontent.com/hagezi/dns-blocklists/main/wildcard/light-onlydomains.txt',
  },
  // malware: URLhaus hosts that are online now (abuse.ch ended its free hostfile,
  // malware-filter rebuilds it from the URLhaus API twice a day and leaves out
  // popular domains), confirmed by Hagezi's threat feeds, which do not use URLhaus.
  // Online only: cleaned-up sites still resolve and would never leave the list.
  {
    cat: 'malware', minEntries: 50,
    name: 'malware-filter (URLhaus)',
    url: 'https://malware-filter.gitlab.io/malware-filter/urlhaus-filter-hosts-online.txt',
    hostsFormat: true, // "0.0.0.0 domain" lines
  },
  {
    cat: 'malware', minEntries: 10000,
    name: 'Hagezi Threat Intelligence Feeds (mini)',
    url: 'https://raw.githubusercontent.com/hagezi/dns-blocklists/main/wildcard/tif.mini-onlydomains.txt',
  },
  {
    cat: 'phishing', minEntries: 10000,
    name: 'Phishing Army Blocklist',
    url: 'https://phishing.army/download/phishing_army_blocklist.txt',
  },
];

const readPolicy = (file = POLICY_PATH) => JSON.parse(fs.readFileSync(file, 'utf8'));

// ── Domain parsing ────────────────────────────────────────────────────────────
// parseDomains - the valid, normalised domains of a source, each once. A source
// that lists a name twice (or in two spellings: capitals, a trailing dot)
// counts it once, so it can never "confirm itself".
function parseDomains(text, hostsFormat) {
  const out = new Set();
  for (let l of text.split('\n')) {
    l = l.trim().toLowerCase();
    if (hostsFormat) {
      const m = l.match(/^(?:127\.0\.0\.1|0\.0\.0\.0)\s+(\S+)/);
      l = m ? m[1] : '';
    } else if (l.startsWith('#') || l.startsWith('!')) l = '';
    const d = normalize(l);
    if (isValidDomain(d)) out.add(d);
  }
  return [...out];
}

// ── ETag cache ────────────────────────────────────────────────────────────────
// Persists parsed domains + conditional-request headers between runs.
// GitHub Actions caches .cache/ via actions/cache so 304s are effective in CI.
function loadCache(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { return {}; }
}

function saveCache(file, cache) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(cache, null, 2));
}

// Timeouts, network errors, 429 and 5xx may pass; 404 or 410 will not.
const retryable = err => (!err.status && !/too large|refused/.test(err.message)) || err.status === 429 || err.status >= 500;

async function fetchSource(source, cache, short, retryDelayMs, httpOpts, nowMs) {
  const cached = cache[source.url];
  const condHeaders = {};
  if (cached?.etag)          condHeaders['If-None-Match']     = cached.etag;
  else if (cached?.lm)       condHeaders['If-Modified-Since'] = cached.lm;
  const opts = { ...httpOpts, headers: condHeaders, ...(source.maxBytes ? { maxBytes: source.maxBytes } : {}) };

  let res;
  try {
    res = await http.get(source.url, opts);
  } catch (err) {
    if (!retryable(err)) throw err;
    process.stdout.write(`${err.message}, retrying... `);
    await new Promise(r => setTimeout(r, retryDelayMs));
    res = await http.get(source.url, opts);
  }

  if (res.status === 304 && cached?.domains) {
    process.stdout.write('304 Not Modified → ');
    short.delete(source.name);
    return { domains: cached.domains, previous: cached.domains.length };
  }

  const domains = parseDomains(res.body, source.hostsFormat);
  const previous = cached?.domains?.length ?? null;
  // Judged before the cache is overwritten: a truncated answer must not become the baseline
  if (previous && domains.length < previous * TRUNCATED_BELOW) {
    // much shorter again than the last short answer: that is no stable new size, count anew
    const before = short.get(source.name);
    const s = before && domains.length >= before.count * TRUNCATED_BELOW ? before : { runs: 0, since: new Date(nowMs).toISOString() };
    const runs = s.runs + 1;
    short.set(source.name, { name: source.name, count: domains.length, runs, since: s.since });
    if (runs < SHORT_RUNS || nowMs - Date.parse(s.since) < SHORT_HOURS * 3600 * 1000)
      throw new Error(`only ${domains.length} valid domains, last time ${previous} (less than ${Math.round(TRUNCATED_BELOW * 100)}%: looks truncated; run ${runs} like this, the new size is accepted after ${SHORT_RUNS} runs and ${SHORT_HOURS} h)`);
    console.log(`only ${domains.length} domains instead of ${previous} for ${runs} runs: accepted as the new size of this source`);
    if (process.env.GITHUB_ACTIONS) console.log(`::warning title=Source shrank::${source.name}: ${previous} -> ${domains.length} domains, accepted after ${runs} runs`);
  } else short.delete(source.name);
  cache[source.url] = {
    etag: res.headers['etag']          ?? cached?.etag ?? null,
    lm:   res.headers['last-modified'] ?? cached?.lm   ?? null,
    domains,
  };
  return { domains, previous };
}

// ── Allowlist ─────────────────────────────────────────────────────────────────
// readAllowlist FILE - { domains, problems }; one exact domain per line, "#"
// starts a comment. A missing file is an empty list.
function readAllowlist(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); }
  catch (err) { if (err.code === 'ENOENT') return { domains: new Set(), problems: [] }; throw err; }
  const domains = new Set(), problems = [];
  text.split('\n').forEach((line, i) => {
    const d = line.replace(/#.*/, '').trim().toLowerCase();
    if (!d) return;
    if (isValidDomain(d)) domains.add(d);
    else problems.push(`allowlist.txt line ${i + 1}: "${d}" is not a domain`);
  });
  return { domains, problems };
}

// applyAllowlist - drops allowlisted domains from the automatic categories and
// names what it may not or cannot drop: a domain in a hand-curated category
// (an editorial decision, removed by hand) and a domain whose parent stays
// listed (dnsmasq, AdGuard, Unbound and RPZ block subdomains along with it).
// Mutates db.domains.
function applyAllowlist(db, allow, autoCats) {
  const removed = {}, problems = [];
  const keep = [];
  for (const r of db.domains) {
    if (!allow.has(r.domain)) { keep.push(r); continue; }
    // hand-added domains inside an automatic category go too: the allowlist is the reviewer's decision
    if (autoCats.has(r.category)) (removed[r.category] ||= []).push(r.domain);
    else { keep.push(r); problems.push(`allowlist.txt: ${r.domain} is in the hand-curated category ${r.category} — remove it there by hand`); }
  }
  db.domains = keep;
  const listed = new Map(keep.map(r => [r.domain, r.category]));
  for (const d of allow) {
    const parts = d.split('.');
    for (let i = 1; i < parts.length - 1; i++) {
      const parent = parts.slice(i).join('.');
      if (listed.has(parent))
        problems.push(`allowlist.txt: ${d} stays blocked in dnsmasq, AdGuard, Unbound and RPZ through ${parent} (category ${listed.get(parent)})`);
    }
  }
  return { removed, problems };
}

// ── Dead-domain cleanup ───────────────────────────────────────────────────────
// A domain counts as dead only on repeated, independent evidence:
//   - EVERY resolver says NXDOMAIN (Node reports it as ENOTFOUND). SERVFAIL,
//     REFUSED, timeouts and any other answer are "unknown", never "dead". The
//     resolvers must not filter malware (Quad9, 1.1.1.2 and Pi-hole itself
//     answer NXDOMAIN for exactly the domains we list), see config/policy.json.
//   - that happens in `strikes_to_remove` separate runs, at least
//     `min_hours_between_strikes` apart; any answer that resolves resets it.
//   - only automatic domains are removed, and at most max_removed_fraction of
//     them per run. A hand-curated domain that looks dead is reported for a
//     human decision, never removed.
const isDead = codes => codes.length > 0 && codes.every(c => c === 'ENOTFOUND');

// pickAlive - the first WANT of NAMES that are not dead, looking up at most
// MAXLOOKUPS of them. An unknown answer (timeout, SERVFAIL) is not "dead", so
// resolver trouble never keeps a domain off the list.
async function pickAlive(names, want, resolve, maxLookups) {
  const alive = [], dead = [], todo = names.slice(0, maxLookups);
  for (let i = 0; i < todo.length && alive.length < want; i += DNS_BATCH) {
    const batch = todo.slice(i, i + DNS_BATCH);
    const answers = await Promise.all(batch.map(d => resolve(d)));
    batch.forEach((d, j) => (isDead(answers[j]) ? dead : alive).push(d));
  }
  return { picked: alive.slice(0, want), dead };
}

function makeResolver(servers) {
  const rs = servers.map(s => { const r = new dnsmod.Resolver({ timeout: 4000, tries: 2 }); r.setServers([s]); return r; });
  return (domain) => Promise.all(rs.map(r => new Promise(res => {
    r.resolve4(domain, (err) => res(err ? err.code : 'OK'));
  })));
}

async function dnsCleanup(db, { policy, nowMs, resolveFn, log = console.log }) {
  const cfg = policy.dns_cleanup;
  const resolve = resolveFn || makeResolver(cfg.resolvers);
  const recs = db.domains;
  log(`\nDNS cleanup: checking ${recs.length} domains against ${cfg.resolvers.join(', ')} (${DNS_BATCH} parallel)...`);
  const nx = new Set(), unknown = new Set();
  for (let i = 0; i < recs.length; i += DNS_BATCH) {
    const batch = recs.slice(i, i + DNS_BATCH);
    const answers = await Promise.all(batch.map(r => resolve(r.domain)));
    answers.forEach((codes, j) => {
      const d = batch[j].domain;
      if (isDead(codes)) nx.add(d);
      else if (codes.some(c => c === 'OK' || c === 'ENODATA')) { /* alive */ }
      else unknown.add(d);
    });
    process.stdout.write('.');
  }
  process.stdout.write('\n');

  const gap = cfg.min_hours_between_strikes * 3600 * 1000;
  const removable = [], candidates = [];
  for (const r of recs) {
    const dns = r.dns;
    if (nx.has(r.domain)) {
      const last = dns?.last ? Date.parse(dns.last) : 0;
      const strikes = dns?.strikes || 0;
      if (!last || nowMs - last >= gap) r.dns = { strikes: strikes + 1, last: new Date(nowMs).toISOString() };
      if (r.dns.strikes >= cfg.strikes_to_remove) (r.origin === 'auto' ? removable : candidates).push(r.domain);
    } else if (!unknown.has(r.domain) && r.dns) delete r.dns; // it resolves again: start over
  }
  // limit per category: policy.categories.<id>.dns_max_removed_fraction, else dns_cleanup.max_removed_fraction.
  // A category over its limit removes nothing (resolver trouble looks like mass death); the others go on.
  const result = { removed: [], candidates, unknown: unknown.size, nxdomainNow: nx.size, problems: [] };
  const byCat = {};
  for (const r of recs) if (r.origin === 'auto') (byCat[r.category] ||= { count: 0, dead: [] }).count++;
  for (const d of removable) byCat[recs.find(r => r.domain === d).category].dead.push(d);
  const gone = new Set();
  for (const [cat, { count, dead }] of Object.entries(byCat)) {
    if (!dead.length) continue;
    const fraction = policy.categories?.[cat]?.dns_max_removed_fraction ?? cfg.max_removed_fraction;
    const limit = Math.max(5, Math.floor(count * fraction));
    if (dead.length > limit) {
      result.problems.push(`dns cleanup: ${dead.length} automatic ${cat} domains are dead, more than ${limit} (${Math.round(fraction * 100)}%) — none removed; check the resolvers`);
    } else for (const d of dead) gone.add(d);
  }
  if (gone.size) {
    db.domains = recs.filter(r => !gone.has(r.domain));
    result.removed = removable.filter(d => gone.has(d));
  }
  console.log(`DNS: ${nx.size} NXDOMAIN now, ${unknown.size} unknown (not counted), removed ${result.removed.length}` +
    (candidates.length ? `, ${candidates.length} hand-curated look dead (for review: ${candidates.slice(0, 3).join(', ')}${candidates.length > 3 ? '…' : ''})` : ''));
  return result;
}

// ── Main ──────────────────────────────────────────────────────────────────────
// opts are for the tests; the defaults are the real run
async function main({
  sources     = SOURCES,
  dbPath      = dbm.DB_PATH,
  allowlistPath = ALLOWLIST_PATH,
  policyPath  = POLICY_PATH,
  cacheFile   = CACHE_FILE,
  failedFile  = process.env.FAILED_SOURCES_FILE,
  summaryFile = process.env.GITHUB_STEP_SUMMARY,
  argv        = process.argv,
  retryDelayMs = 10000,
  nowMs       = Date.now(),
  allowHttp   = false,          // tests only: the sources are served from 127.0.0.1
  resolveFn,                    // tests only: replaces the DNS lookups
} = {}) {
  const DRY_RUN = argv.includes('--dry-run');
  const CLEANUP = argv.includes('--cleanup');
  const ALLOWLIST_ONLY = argv.includes('--allowlist-only');
  const ci = argv.indexOf('--categories');
  const ONLY = ci > 0 ? new Set(argv[ci + 1].split(',').filter(Boolean)) : null;
  console.log(`fetch-domains.js${DRY_RUN ? ' [DRY RUN]' : ''}${CLEANUP ? ' [+CLEANUP]' : ''}${ALLOWLIST_ONLY ? ' [ALLOWLIST ONLY]' : ''}${ONLY ? ` [${[...ONLY].join(',')}]` : ''}\n`);

  const today = new Date(nowMs).toISOString().split('T')[0];
  const policy = readPolicy(policyPath);
  const db = dbm.load(dbPath);
  const allSources = sources;
  const autoCats = new Set(allSources.map(s => s.cat));
  if (ONLY) for (const c of ONLY) if (!autoCats.has(c)) throw new Error(`--categories: "${c}" is not an automatic category (${[...autoCats].join(', ')})`);
  sources = ONLY ? sources.filter(s => ONLY.has(s.cat)) : sources;

  // Allowlist first: what it drops must not come back below
  const allow   = readAllowlist(allowlistPath);
  const applied = applyAllowlist(db, allow.domains, autoCats);
  const allowlist = { entries: allow.domains.size, removed: applied.removed,
                      problems: [...allow.problems, ...applied.problems] };
  for (const [catId, gone] of Object.entries(applied.removed))
    console.log(`Allowlist: ${catId} -${gone.length} (${gone.join(', ')})`);

  const noExpiry = { removed: {}, pending: {}, paused: [], problems: [] };

  if (ALLOWLIST_ONLY) {
    if (!DRY_RUN) dbm.save(db, dbPath); else console.log('[DRY RUN] No files written.');
    report([], [], [], allowlist, noExpiry, failedFile, summaryFile);
    return { additions: {}, failed: [], frozen: [], allowlist, expiry: noExpiry, cleanup: null };
  }

  // Global existing-domain set — new domains must not already live in any category
  const allExisting = new Set(db.domains.map(r => r.domain));
  console.log(`Existing: ${allExisting.size} domains in ${db.categories.length} categories\n`);

  // Source count per category (used to decide whether to apply MIN_SOURCES filter)
  const srcCount = {};
  for (const s of allSources) srcCount[s.cat] = (srcCount[s.cat] || 0) + 1;

  const cache  = loadCache(cacheFile);
  const failed = []; // { name, reason }
  const status = []; // { name, cat, ok, count, reason } for the run summary

  // Collect: catId → Map<domain, Set<sourceName>>
  const seen = {};
  // and for the domains already in the database: catId → Map<domain, sources listing it>
  const confirm = {};
  const own = new Map(db.domains.map(r => [r.domain, r]));
  // names known to be dead, until it is time to try them again
  const retryMs = policy.dns_cleanup.retry_dead_after_days * 86400000;
  const dead = new Map((db.dead_domains || []).filter(r => nowMs - Date.parse(r.since) < retryMs).map(r => [r.domain, r.since]));
  const resolve = resolveFn || makeResolver(policy.dns_cleanup.resolvers);
  // sources that delivered far less than before, by name (see SHORT_RUNS)
  const short = new Map((db.short_sources || []).map(s => [s.name, s]));
  const prot = loadProtected(), pslList = psl();
  const rejected = new Set();

  for (const source of sources) {
    process.stdout.write(`Fetching ${source.name}... `);
    let domains;
    try {
      ({ domains } = await fetchSource(source, cache, short, retryDelayMs, { allowHttp }, nowMs));
      const min = source.minEntries ?? 1;
      if (domains.length < min)
        throw new Error(`only ${domains.length} valid domains, expected at least ${min}`);
      console.log(`${domains.length.toLocaleString()} domains`);
      status.push({ name: source.name, cat: source.cat, ok: true, count: domains.length });
    } catch (err) {
      console.log(`SKIP — ${err.message}`);
      failed.push({ name: source.name, reason: err.message });
      status.push({ name: source.name, cat: source.cat, ok: false, reason: err.message });
      continue;
    }

    if (!seen[source.cat]) seen[source.cat] = new Map();
    if (!confirm[source.cat]) confirm[source.cat] = new Map();
    const catMap = seen[source.cat];
    for (const d of domains) {
      const r = own.get(d);
      if (r && r.category === source.cat) {
        if (!confirm[source.cat].has(d)) confirm[source.cat].set(d, new Set());
        confirm[source.cat].get(d).add(source.name);
      }
      if (allExisting.has(d) || allow.domains.has(d) || dead.has(d)) continue;
      // never a public suffix, hosting platform or protected host (checked once per name)
      if (!catMap.has(d)) {
        if (checkProtected(d, pslList, prot)) { rejected.add(d); continue; }
        catMap.set(d, new Set());
      }
      catMap.get(d).add(source.name);
    }
  }
  if (rejected.size) console.log(`Rejected ${rejected.size} candidate(s): public suffix, hosting platform or protected host`);

  saveCache(cacheFile, cache);

  // A category whose filter needs two sources but has fewer than two working
  // ones cannot grow at all - the silent state this check exists for.
  const frozen = [];
  for (const [catId, n] of Object.entries(srcCount)) {
    if (ONLY && !ONLY.has(catId)) continue;
    const working = status.filter(x => x.cat === catId && x.ok).length;
    if (n >= MIN_SOURCES && working < MIN_SOURCES) frozen.push({ cat: catId, working, of: n });
  }

  // Filter by min appearances (counted against the configured sources, so a
  // failed source never loosens the filter) and apply the per-category cap.
  // Over the cap, candidates are taken in the order of a hash of the name: a
  // fixed but spread-out order. Alphabetical order took only names starting
  // with a digit, week after week. Dead names are passed over, not counted.
  const additions = {};
  const addedFrom = {}; // domain -> sources
  for (const [catId, domainMap] of Object.entries(seen)) {
    const minApp     = srcCount[catId] >= MIN_SOURCES ? MIN_SOURCES : 1;
    const maxNew     = Math.max(...allSources.filter(s => s.cat === catId).map(s => s.maxNew ?? policy.categories[catId]?.max_new_per_run ?? 100));
    const candidates = [...domainMap.entries()]
      .filter(([, srcs]) => srcs.size >= minApp)
      .map(([d]) => d);
    const order = candidates
      .map(d => [crypto.createHash('sha256').update(d).digest('hex'), d])
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([, d]) => d);
    const pick = await pickAlive(order, maxNew, resolve, policy.dns_cleanup.max_new_lookups_per_run);
    const filtered = pick.picked.sort();
    for (const d of pick.dead) dead.set(d, today);
    if (pick.dead.length) console.log(`  ${catId}: ${pick.dead.length} candidates do not exist any more (NXDOMAIN), not added`);
    if (candidates.length > maxNew)
      console.log(`  ${catId}: ${candidates.length} candidates, cap ${maxNew} per run — the rest follows in later runs`);
    if (filtered.length) additions[catId] = filtered;
    for (const d of filtered) addedFrom[d] = [...domainMap.get(d)].sort();
  }

  const totalNew = Object.values(additions).reduce((n, a) => n + a.length, 0);
  console.log(`\nNew domains (≥${MIN_SOURCES}-source confidence filter): ${totalNew}`);
  for (const [catId, domains] of Object.entries(additions))
    console.log(`  ${catId}: +${domains.length}`);

  // Confirmation and expiry of the domains the update added itself.
  // A domain is confirmed when enough sources list it (same rule as for adding):
  // last_seen = today, sources and confidence refreshed, missed_runs 0. Otherwise
  // the run counts as missed. It counts only if every source of the category
  // delivered, so an outage cannot empty a category. A domain expires when it
  // has been missed in expire_min_missed_runs runs AND is not confirmed for
  // expire_after_days (counted from last_seen; from the migration date if it
  // was never seen by a run). More than half of a category due at once looks
  // like a broken source: nothing goes.
  const expiry = { removed: {}, pending: {}, paused: [], problems: [] };
  const sourceUrl = Object.fromEntries(allSources.map(s => [s.name, s.url]));
  const baseline = db.migrated?.date || today;
  const toRemove = new Set();
  for (const catId of Object.keys(srcCount)) {
    if (ONLY && !ONLY.has(catId)) continue;
    const recs = db.domains.filter(r => r.category === catId && r.origin === 'auto');
    if (!recs.length) continue;
    if (status.some(x => x.cat === catId && !x.ok)) { expiry.paused.push(catId); continue; }
    const pol = policy.categories[catId] || { expire_after_days: 28, expire_min_missed_runs: 4 };
    const minApp = srcCount[catId] >= MIN_SOURCES ? MIN_SOURCES : 1;
    for (const r of recs) {
      const srcs = confirm[catId]?.get(r.domain);
      if (srcs && srcs.size >= minApp) {
        r.last_seen = today; r.missed_runs = 0;
        r.sources = [...srcs].sort().map(name => ({ name, url: sourceUrl[name], seen: today }));
        r.confidence = srcs.size >= 2 ? 'high' : 'medium';
      } else r.missed_runs = (r.missed_runs || 0) + 1;
    }
    const age = r => (Date.parse(today) - Date.parse(r.last_seen || baseline)) / 86400000;
    const due   = recs.filter(r => r.missed_runs >= pol.expire_min_missed_runs && age(r) >= pol.expire_after_days);
    const limit = Math.max(10, Math.floor(recs.length / 2));
    if (due.length > limit)
      expiry.problems.push(`expiry: ${due.length} of ${recs.length} automatic ${catId} domains are due at once, more than ${limit} — none removed; check the sources`);
    else if (due.length) { expiry.removed[catId] = due.map(r => r.domain); for (const r of due) toRemove.add(r.domain); }
    expiry.pending[catId] = recs.filter(r => r.missed_runs > 0 && !toRemove.has(r.domain)).length;
  }
  for (const catId of expiry.paused)
    console.log(`Expiry paused for ${catId}: a source failed, this run does not count`);
  for (const [catId, gone] of Object.entries(expiry.removed))
    console.log(`Expired (unconfirmed ${policy.categories[catId]?.expire_after_days} days): ${catId} -${gone.length} (${gone.slice(0, 5).join(', ')}${gone.length > 5 ? '…' : ''})`);
  if (toRemove.size) db.domains = db.domains.filter(r => !toRemove.has(r.domain));

  // Additions carry their provenance from the first day
  for (const [catId, newDomains] of Object.entries(additions)) {
    for (const d of newDomains) {
      const srcs = addedFrom[d];
      db.domains.push({
        domain: d, category: catId, origin: 'auto', reason: null,
        sources: srcs.map(name => ({ name, url: sourceUrl[name], seen: today })),
        first_seen: today, last_seen: today, last_reviewed: null,
        confidence: srcs.length >= 2 ? 'high' : 'medium', missed_runs: 0,
      });
      allExisting.add(d);
    }
  }

  // Dead-domain cleanup (--cleanup flag, skipped in dry-run)
  let cleanup = null;
  if (CLEANUP && !DRY_RUN) {
    cleanup = await dnsCleanup(db, { policy, nowMs, resolveFn });
    for (const p of cleanup.problems) expiry.problems.push(p);
    for (const d of cleanup.removed) dead.set(d, today);
  } else if (CLEANUP) {
    console.log('\n[DRY RUN] Skipping DNS cleanup.');
  }

  const listed = new Set(db.domains.map(r => r.domain)); // a name someone added by hand is no longer "dead"
  db.dead_domains = [...dead].filter(([d]) => !listed.has(d)).map(([domain, since]) => ({ domain, since }));

  if (short.size) db.short_sources = [...short.values()]; else delete db.short_sources;

  if (!DRY_RUN) {
    const problems = dbm.validate(db, { now: today });
    if (problems.length) {
      // never write a database the generator would refuse
      throw new Error(`the updated database is invalid, nothing written:\n  ${problems.slice(0, 10).join('\n  ')}`);
    }
    db.domains.sort(dbm.byDomain);
    dbm.save(db, dbPath);
    console.log(`\ndata/domains.json updated — total unique domains: ${db.domains.length}`);
  } else {
    console.log('\n[DRY RUN] No files written.');
  }

  report(failed, frozen, status, allowlist, expiry, failedFile, summaryFile, policy);
  return { additions, failed, frozen, allowlist, expiry, cleanup };
}

// Lists failed sources and frozen categories. The file gets one line per problem
// and is written on every run, empty if all is well, so the workflow can fail
// on a non-empty file and on a missing one.
function report(failed, frozen, status, allowlist, expiry, failedFile, summaryFile, policy) {
  const gh = !!process.env.GITHUB_ACTIONS;
  const lines = [];
  for (const [title, msgs] of [['Allowlist', allowlist.problems], ['Expiry or DNS cleanup', expiry.problems]]) for (const msg of msgs) {
    lines.push(msg);
    console.log(`\n${msg}`);
    if (gh) console.log(`::error title=${title}::${msg}`);
  }
  for (const f of frozen) {
    const msg = `category ${f.cat}: only ${f.working} of ${f.of} sources working — it gets no new domains`;
    lines.push(msg);
    console.log(`\n${msg}`);
    if (gh) console.log(`::error title=Category frozen::${msg}`);
  }
  if (failed.length) console.log(`\n${failed.length} source(s) failed:`);
  for (const f of failed) {
    lines.push(`${f.name}: ${f.reason}`);
    console.log(`  ${f.name}: ${f.reason}`);
    if (gh) console.log(`::warning title=Source failed::${f.name}: ${f.reason}`);
  }
  if (failedFile) fs.writeFileSync(failedFile, lines.map(l => l + '\n').join(''));
  if (summaryFile) {
    const rows = status.map(x => `| ${x.ok ? '✅' : '❌'} | ${x.cat} | ${x.name} | ${x.ok ? x.count : x.reason} |`);
    fs.appendFileSync(summaryFile, ['### Sources', '', '| | Category | Source | Domains |', '|---|---|---|---|', ...rows,
      ...frozen.map(f => `\n**${f.cat}: only ${f.working} of ${f.of} sources working.**`),
      '', `Allowlist: ${allowlist.entries} entries` +
        Object.entries(allowlist.removed).map(([c, d]) => `, ${c} -${d.length}`).join(''),
      ...allowlist.problems.map(p => `\n**${p}**`),
      '', 'Expiry: ' +
        (Object.entries(expiry.pending).map(([c, n]) => `${c} ${n} unconfirmed, -${(expiry.removed[c] || []).length}`).join(' · ') || 'nothing tracked') +
        (expiry.paused.length ? ` · paused: ${expiry.paused.join(', ')}` : ''),
      ...expiry.problems.map(p => `\n**${p}**`), ''].join('\n') + '\n');
  }
}

module.exports = { SOURCES, parseDomains, isValidDomain, readAllowlist, dnsCleanup, main };

if (require.main === module) {
  main().catch(err => { console.error(err.message); process.exit(1); });
}
