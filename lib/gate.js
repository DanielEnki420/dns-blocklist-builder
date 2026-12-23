'use strict';
// lib/gate.js - the quality gate: may these list files be published?
//
// It does not trust the generator. It reads the finished files back, parses
// every format and checks what a subscriber would actually load:
//
//   manifest      every file there, sha256 as listed, nothing unlisted
//   syntax        every line of every file is a comment or a rule of its format
//   domains       every domain valid, none a public suffix or protected platform
//   duplicates    none inside a file
//   identical     the six combined files block the same domains
//   categories    each category/profile file, in every format, = its domains;
//                 categories are disjoint and add up to the combined list
//   database      (when given) the lists are exactly what data/domains.json says
//   zone          (when named-checkzone exists) BIND loads the RPZ files
//   delta         (when previous lists are given) no collapse, no explosion, and
//                 per category no more new domains than max_new_per_run and no
//                 more removed than max_removed_fraction: compared domain by
//                 domain, so an exchange with an unchanged count is caught too.
//                 The limits are per release; a Pi that missed some releases
//                 passes how many it catches up on (releases) and which
//                 hand-curated domains were taken out on purpose (reviewed)
//
// check({ ok|fail|warn|skip }) - only "fail" blocks publishing.

const fs   = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { FORMATS, LISTS_SCHEMA, parseList } = require('./formats');
const { isValidDomain, checkProtected, psl, loadProtected } = require('./domains');
const dbm = require('./db');

const sha = t => crypto.createHash('sha256').update(t).digest('hex');
const eq = (a, b) => a.size === b.size && [...a].every(x => b.has(x));
const diff = (a, b) => [...a].filter(x => !b.has(x));
const short = (arr, n = 5) => arr.slice(0, n).join(', ') + (arr.length > n ? `, … (+${arr.length - n})` : '');

function hasNamedCheckzone() {
  try { execFileSync('named-checkzone', ['-v'], { stdio: 'ignore' }); return true; } catch { return false; }
}

// runGate - { status, checks, summary }
// releases: how many published releases lie between the previous lists and these.
// 1 in the workflow. On a Pi more, when it was off or two releases came between
// its updates: every one of them passed the limits when it was published, so the
// limits for new and removed domains add up. With a fixed 1 the first missed release
// (+50 phishing, limit 25) was refused, the distance grew, and no update ever got
// through again. The limits against a collapse (total, category size) do not scale:
// a list that lost most of its domains is refused however long the Pi was off.
// reviewed: the domains of docs/removed-domains.json, given on a Pi only. See
// reviewedBaseline.
function runGate({ listsDir, db, previousManifest, previousSets, policy, allowDelta, releases = 1, reviewed, zoneCheck = 'auto', list = psl(), prot = loadProtected() }) {
  const checks = [];
  const parsed = {}; // rel -> Set
  let manifest;
  const add = (id, status, message, details) => checks.push({ id, status, message, ...(details ? { details } : {}) });
  const read = rel => fs.readFileSync(path.join(listsDir, rel), 'utf8');
  const exists = rel => fs.existsSync(path.join(listsDir, rel));

  // ── manifest ────────────────────────────────────────────────────────────────
  try { manifest = JSON.parse(read('manifest.json')); } catch (e) { add('manifest', 'fail', `manifest.json: ${e.message}`); return finish(); }
  const listed = Object.keys(manifest.files || {});
  const bad = [];
  for (const rel of listed) {
    if (!exists(rel)) { bad.push(`${rel}: missing`); continue; }
    const t = read(rel);
    if (sha(t) !== manifest.files[rel].sha256) bad.push(`${rel}: sha256 differs from the manifest`);
  }
  const onDisk = [];
  (function walk(dir, pre = '') {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) { if (e.name !== 'last-known-good') walk(path.join(dir, e.name), pre + e.name + '/'); }
      else if (/\.(txt|conf)$/.test(e.name)) onDisk.push(pre + e.name);
    }
  })(listsDir);
  for (const rel of onDisk) if (!manifest.files[rel]) bad.push(`${rel}: not in the manifest`);
  // older formats stay readable: snapshots on a Pi, and lists/ until the next run rebuilds it
  const schema = manifest.schema_version;
  if (!Number.isInteger(schema) || schema < 1 || schema > LISTS_SCHEMA) bad.push(`schema_version ${schema}, this gate reads 1 to ${LISTS_SCHEMA}`);
  add('manifest', bad.length ? 'fail' : 'pass', bad.length ? `${bad.length} problem(s): ${short(bad)}` : `${listed.length} files, sha256 and schema fine`);
  if (bad.length) return finish();

  // ── parse everything ────────────────────────────────────────────────────────
  const syntax = [];
  for (const rel of listed) {
    const ext = FORMATS.find(f => rel.endsWith('.' + f.ext))?.ext;
    if (!ext) { syntax.push(`${rel}: unknown format`); continue; }
    const { domains, bad: b } = parseList(ext, read(rel), schema);
    parsed[rel] = domains;
    for (const l of b.slice(0, 3)) syntax.push(`${rel}: ${l}`);
    if (manifest.files[rel].domains !== domains.size) syntax.push(`${rel}: manifest says ${manifest.files[rel].domains} domains, file has ${domains.size}`);
  }
  add('syntax', syntax.length ? 'fail' : 'pass', syntax.length ? short(syntax) : `${listed.length} files parse in their own format`);
  add('duplicates', syntax.some(s => /duplicate:/.test(s)) ? 'fail' : 'pass', 'no domain twice inside a file');

  // ── identical domain sets in the six combined files ─────────────────────────
  const all = FORMATS.map(f => [f.ext, parsed[`blocklist-all.${f.ext}`]]);
  const missing = all.filter(([, s]) => !s).map(([e]) => e);
  if (missing.length) { add('identical', 'fail', `missing: ${missing.join(', ')}`); return finish(); }
  const ref = all[0][1];
  const unequal = all.filter(([, s]) => !eq(s, ref)).map(([e, s]) => `${e} (${s.size} vs ${ref.size}: ${short([...diff(s, ref), ...diff(ref, s)], 3)})`);
  add('identical', unequal.length ? 'fail' : 'pass',
    unequal.length ? `the six formats differ: ${unequal.join('; ')}` : `${ref.size} domains in all ${all.length} combined formats`);

  // ── domain validity and protection (judged on the files, not the database) ──
  const invalid = [], protectedHit = [];
  for (const d of ref) {
    if (!isValidDomain(d)) { invalid.push(d); continue; }
    const why = checkProtected(d, list, prot);
    if (why) protectedHit.push(`${d}: ${why}`);
  }
  add('domains', invalid.length ? 'fail' : 'pass', invalid.length ? `invalid: ${short(invalid)}` : 'all domains are valid');
  add('protected', protectedHit.length ? 'fail' : 'pass',
    protectedHit.length ? `${protectedHit.length} protected name(s): ${short(protectedHit, 3)}` : 'no public suffix, hosting platform or protected host is blocked');

  // ── categories and profiles ─────────────────────────────────────────────────
  const catIds = Object.keys(manifest.categories || {});
  const problems = [];
  const union = new Set(); let total = 0;
  for (const id of catIds) {
    const sets = FORMATS.map(f => [f.ext, parsed[`by-category/${id}.${f.ext}`]]);
    if (sets.some(([, s]) => !s)) { problems.push(`${id}: a format is missing`); continue; }
    for (const [e, s] of sets) if (!eq(s, sets[0][1])) problems.push(`${id}: ${e} differs from ${sets[0][0]}`);
    const s = sets[0][1];
    if (s.size !== manifest.categories[id]) problems.push(`${id}: manifest ${manifest.categories[id]}, file ${s.size}`);
    for (const d of s) { union.add(d); total++; }
  }
  if (total !== union.size) problems.push(`categories overlap: ${total - union.size} domain(s) in more than one category`);
  if (!eq(union, ref)) problems.push(`categories add up to ${union.size} domains, combined list has ${ref.size}`);
  for (const [id, p] of Object.entries(manifest.profiles || {})) {
    const want = new Set(); for (const c of p.categories) for (const d of parsed[`by-category/${c}.pihole.txt`] || []) want.add(d);
    for (const f of FORMATS) {
      const s = parsed[`profiles/${id}.${f.ext}`];
      if (!s || !eq(s, want)) problems.push(`profile ${id}: ${f.ext} is not the union of its categories`);
    }
  }
  add('categories', problems.length ? 'fail' : 'pass', problems.length ? short(problems) : `${catIds.length} categories x ${FORMATS.length} formats and ${Object.keys(manifest.profiles || {}).length} profiles agree`);

  // ── database ────────────────────────────────────────────────────────────────
  if (db) {
    const dbProblems = dbm.validate(db, { list, prot });
    const dbSet = new Set(db.domains.map(r => r.domain));
    const off = [...diff(dbSet, ref).map(d => `${d} missing in lists`), ...diff(ref, dbSet).map(d => `${d} not in database`)];
    add('database', dbProblems.length || off.length ? 'fail' : 'pass',
      dbProblems.length || off.length ? short([...dbProblems, ...off]) : `data/domains.json valid (${dbSet.size} domains) and equal to the lists`);
  } else add('database', 'skip', 'no database given: lists-only check');

  // ── BIND ────────────────────────────────────────────────────────────────────
  const rpz = listed.filter(r => r.endsWith('.rpz.txt'));
  if (zoneCheck === 'off' || (zoneCheck === 'auto' && !hasNamedCheckzone())) add('zone', 'skip', 'named-checkzone is not installed');
  else {
    const zbad = [];
    for (const rel of rpz) {
      try {
        const out = execFileSync('named-checkzone', ['rpz.test', path.join(listsDir, rel)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
        if (/out-of-zone/i.test(out)) zbad.push(`${rel}: out-of-zone data`);
      } catch (e) { zbad.push(`${rel}: ${String(e.stdout || e.message).split('\n').slice(-3).join(' ')}`); }
    }
    add('zone', zbad.length ? 'fail' : 'pass', zbad.length ? short(zbad) : `BIND loads ${rpz.length} RPZ files`);
  }

  // ── delta against the previous publication ──────────────────────────────────
  // Counts alone miss an exchange (a feed that swapped its content keeps its
  // size), so with previousSets the domains themselves are compared per category.
  const g = policy?.gate || {};
  const n = Math.max(1, Math.floor(releases) || 1);
  const per = n > 1 ? ` (${n} releases)` : '';
  const shrunk = f => 1 - (1 - f) ** n;     // share that may go in n steps of at most f
  const grown  = f => (1 + f) ** n - 1;     // growth in n steps of at most f
  const minSize = g.delta_min_category_size ?? 20;
  const total2 = ref.size;
  const floor = [];
  const changes = {};
  // what the categories are measured against: the previous lists or, with
  // reviewed, those less the documented changes. The total below is not adjusted.
  const now = Object.fromEntries(catIds.map(id => [id, parsed[`by-category/${id}.pihole.txt`]]));
  const base = reviewed && previousManifest && previousSets
    ? reviewedBaseline({ counts: previousManifest.categories || {}, sets: previousSets, now, reviewed, automatic: policy?.categories || {} })
    : { counts: previousManifest?.categories || {}, sets: previousSets, removed: 0, moved: 0 };
  const known = base.removed || base.moved ? `, not counting documented changes: ${base.removed} removed, ${base.moved} moved` : '';
  if (g.min_total_domains && total2 < g.min_total_domains) floor.push(`only ${total2} domains, minimum ${g.min_total_domains}`);
  if (previousManifest) {
    const prev = previousManifest.domains;
    if (g.min_fraction_of_previous && total2 < prev * g.min_fraction_of_previous) floor.push(`${total2} domains is less than ${Math.round(g.min_fraction_of_previous * 100)}% of the previous ${prev}`);
    if (g.max_growth_fraction && total2 > prev * (1 + grown(g.max_growth_fraction))) floor.push(`${total2} domains is more than ${Math.round(grown(g.max_growth_fraction) * 100)}% above the previous ${prev}${per}`);
    for (const [id, c] of Object.entries(manifest.categories)) {
      const p = base.counts[id], f = g.max_changed_fraction_per_category;
      if (p >= minSize && f && (c > p * (1 + grown(f)) || c < p * (1 - f))) floor.push(`category ${id}: ${p} -> ${c}${per}`);
    }
    // a category that was published and is gone now is no normal update
    for (const [id, p] of Object.entries(previousManifest.categories || {}))
      if (!(id in manifest.categories) && p > 0) floor.push(`category ${id}: missing in the new lists (previously ${p} domains)`);
    if (previousSets) {
      for (const id of catIds) {
        const before = previousSets[id];
        if (!before) { if (previousManifest.categories?.[id]) floor.push(`category ${id}: the previous domains could not be read`); continue; }  // new category
        changes[id] = { previous: before.size, now: now[id].size, added: diff(now[id], before).length, removed: diff(before, now[id]).length };
        const from = base.sets[id], added = diff(now[id], from).length, removed = diff(from, now[id]).length;
        const cp = policy?.categories?.[id];
        if (cp?.max_new_per_run != null && added > cp.max_new_per_run * n)
          floor.push(`category ${id}: +${added} new, at most ${cp.max_new_per_run} per run${per}`);
        const maxRem = cp?.max_removed_fraction ?? g.max_removed_fraction_per_category;
        if (maxRem != null && from.size >= minSize && removed > from.size * shrunk(maxRem))
          floor.push(`category ${id}: ${removed} of ${from.size} removed, at most ${Math.round(shrunk(maxRem) * 100)}%${per}`);
      }
    }
  }
  const moved = Object.entries(changes).filter(([, c]) => c.added || c.removed).map(([id, c]) => `${id}: +${c.added} -${c.removed}`);
  const changeText = previousSets ? (moved.length ? ` [${moved.join(', ')}]` : ' [no domain changed]') : ' [counts only: previous domains not given]';
  const details = previousSets ? { categories: changes } : undefined;
  if (!floor.length) add('delta', previousManifest ? 'pass' : 'warn', previousManifest ? `change against the previous lists is within limits${per}${known} (${previousManifest.domains} -> ${total2})${changeText}` : `no previous lists to compare; floor ${g.min_total_domains || 0} met`, details);
  else if (allowDelta) add('delta', 'warn', `OVERRIDDEN (${allowDelta}): ${floor.join('; ')}${changeText}`, details);
  else add('delta', 'fail', floor.join('; ') + known + changeText, details);

  return finish();

  function finish() {
    const failed = checks.filter(c => c.status === 'fail');
    return {
      status: failed.length ? 'fail' : 'pass',
      checks,
      stats: manifest && parsed ? {
        generated: manifest.generated, domains: manifest.domains, categories: manifest.categories,
        profiles: Object.fromEntries(Object.entries(manifest.profiles || {}).map(([k, v]) => [k, v.domains])),
        formats: FORMATS.map(f => f.ext),
        files: Object.keys(manifest.files || {}).length,
      } : null,
      previous: previousManifest ? { domains: previousManifest.domains, generated: previousManifest.generated } : null,
    };
  }
}

// reviewedBaseline - the previous categories as if the documented changes had
// already been in them: { counts, sets, removed, moved }.
// The maintainer may take more out of a category than the limits allow, over
// several releases or with --allow-delta. A Pi saw only the sum, refused it, and
// refused every later update as well (23 December 2026: farright_intl 48 -> 16).
// Not counted as lost: a domain in docs/removed-domains.json that is in no list any
// more, and one that is now in another hand-curated category (still blocked).
// Only between hand-curated categories: no feed or workflow writes to them or to the
// archive. The automatic ones keep every limit, and so does the total.
function reviewedBaseline({ counts, sets, now, reviewed, automatic }) {
  const out = { counts: { ...counts }, sets: Object.fromEntries(Object.entries(sets).map(([id, s]) => [id, new Set(s)])), removed: 0, moved: 0 };
  const archived = new Set(reviewed);
  const home = new Map();
  for (const [id, s] of Object.entries(now)) for (const d of s) home.set(d, id);
  for (const [id, before] of Object.entries(sets)) {
    if (id in automatic) continue;
    for (const d of before) {
      const to = home.get(d);
      if (to === id || (to ? to in automatic : !archived.has(d))) continue;
      out.sets[id].delete(d); out.counts[id]--;
      if (!to) { out.removed++; continue; }
      out.moved++;
      if (out.sets[to]) { out.sets[to].add(d); out.counts[to]++; }
    }
  }
  return out;
}

// readReviewed - the domains of docs/removed-domains.json. Throws when the file is
// not what it should be: the caller then goes on without it, with the strict limits.
function readReviewed(text) {
  const { removed } = JSON.parse(text);
  if (!Array.isArray(removed)) throw new Error('no list "removed"');
  return removed.map(({ record }) => {
    if (record?.origin !== 'hand' || !isValidDomain(record.domain)) throw new Error(`not a hand-curated record: ${JSON.stringify(record?.domain)}`);
    return record.domain;
  });
}

// the part of a result that depends on the lists alone: what is committed as
// lists/quality-report.json, so a re-run on the same lists changes nothing
function deterministic(result) {
  return {
    schema_version: 1,
    status: result.status,
    ...result.stats,
    checks: result.checks.filter(c => c.id !== 'delta' && c.id !== 'zone').map(c => ({ id: c.id, status: c.status, message: c.message })),
  };
}

// readPreviousSets - category id -> Set of its domains, read from the
// by-category Pi-hole files of a published lists directory (or, with `show`,
// from another place such as a git revision: show(rel) -> text or null), in
// the format they were published in
function readPreviousSets(listsDir, show) {
  const get = show || (rel => { try { return fs.readFileSync(path.join(listsDir, rel), 'utf8'); } catch { return null; } });
  const m = JSON.parse(get('manifest.json'));
  const sets = {};
  for (const id of Object.keys(m.categories || {})) {
    const t = get(`by-category/${id}.pihole.txt`);
    if (t !== null) sets[id] = parseList('pihole.txt', t, m.schema_version).domains;
  }
  return sets;
}

module.exports = { runGate, deterministic, hasNamedCheckzone, readPreviousSets, readReviewed };
