#!/usr/bin/env node
'use strict';
// scripts/dns-functional-test.js - does the resolver really block what the lists say?
//
//   node scripts/dns-functional-test.js [--server 127.0.0.1] [--port 53]
//        [--lists lists] [--profile ID] [--samples 5] [--control example.com ...]
//        [--reference 1.1.1.1[:53] | none] [--out FILE.json] [--timeout-ms 2000]
//
// Asks the resolver (normally the Pi-hole) directly over UDP, for A and AAAA,
// independent of the list files' syntax:
//   blocked    N domains drawn from the subscribed profile (--profile; default:
//              the hand-curated editorial part of the complete list, it stays
//              on the list): 0.0.0.0 / ::, NXDOMAIN or an empty answer.
//              A sample counts only when the reference resolver (--reference,
//              default 1.1.1.1) resolves it to a real address: a domain that no
//              longer exists gets NXDOMAIN from any resolver, blocking or not,
//              and would pass as "blocked". Such samples are skipped (listed in
//              "skipped"); with no verifiable sample the test fails.
//   controls   names that must resolve to a real address (example.com …)
//   protected  hosts from config/protected-platforms.json "never" (GitHub raw,
//              Debian mirrors, public resolvers): must NOT get a null answer
// A timeout or SERVFAIL is "error", never "blocked": a dead resolver must not
// look like a working filter. Exit 0 = all passed, 1 = a check failed, 2 = usage.
// The result (JSON) is read by scripts/metrics.js.

const dgram = require('dgram');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const root = path.join(__dirname, '..');
const TYPES = { A: 1, AAAA: 28 };
const RCODE = { 0: 'NOERROR', 2: 'SERVFAIL', 3: 'NXDOMAIN', 5: 'REFUSED' };

function buildQuery(id, name, type) {
  const labels = name.split('.').filter(Boolean).map(l => Buffer.concat([Buffer.from([l.length]), Buffer.from(l, 'ascii')]));
  const head = Buffer.alloc(12);
  head.writeUInt16BE(id, 0); head.writeUInt16BE(0x0100, 2); head.writeUInt16BE(1, 4); // RD, 1 question
  const tail = Buffer.alloc(4); tail.writeUInt16BE(TYPES[type], 0); tail.writeUInt16BE(1, 2);
  return Buffer.concat([head, ...labels, Buffer.from([0]), tail]);
}

function skipName(buf, off) {
  for (;;) {
    const len = buf[off];
    if (len === undefined) throw new Error('truncated name');
    if ((len & 0xc0) === 0xc0) return off + 2;
    if (len === 0) return off + 1;
    off += len + 1;
  }
}

// parseResponse -> { id, rcode, addresses: [..] } (only A/AAAA records of the answer section)
function parseResponse(buf) {
  if (buf.length < 12) throw new Error('short answer');
  const id = buf.readUInt16BE(0), flags = buf.readUInt16BE(2);
  const qd = buf.readUInt16BE(4), an = buf.readUInt16BE(6);
  let off = 12;
  for (let i = 0; i < qd; i++) off = skipName(buf, off) + 4;
  const addresses = [];
  for (let i = 0; i < an; i++) {
    off = skipName(buf, off);
    const type = buf.readUInt16BE(off), rdlen = buf.readUInt16BE(off + 8);
    const rd = buf.subarray(off + 10, off + 10 + rdlen);
    if (type === 1 && rdlen === 4) addresses.push([...rd].join('.'));
    if (type === 28 && rdlen === 16) addresses.push(normalize6(rd));
    off += 10 + rdlen;
  }
  return { id, rcode: RCODE[flags & 0xf] || `RCODE${flags & 0xf}`, addresses };
}
function normalize6(b) {
  const parts = []; for (let i = 0; i < 16; i += 2) parts.push(b.readUInt16BE(i).toString(16));
  const s = parts.join(':');
  return s === '0:0:0:0:0:0:0:0' ? '::' : s;
}

function query(name, type, { server, port, timeoutMs }) {
  return new Promise(resolve => {
    const sock = dgram.createSocket(server.includes(':') ? 'udp6' : 'udp4');
    const id = crypto.randomInt(0, 65536);
    const done = r => { clearTimeout(t); sock.close(); resolve(r); };
    const t = setTimeout(() => done({ rcode: 'TIMEOUT', addresses: [] }), timeoutMs);
    sock.on('error', e => done({ rcode: 'ERROR', addresses: [], error: e.message }));
    sock.on('message', msg => {
      try { const r = parseResponse(msg); if (r.id === id) done(r); } catch (e) { done({ rcode: 'ERROR', addresses: [], error: e.message }); }
    });
    sock.send(buildQuery(id, name, type), port, server);
  });
}

const NULL_ADDR = new Set(['0.0.0.0', '::']);
// classify -> 'blocked' | 'resolved' | 'error'
function classify(r) {
  if (r.rcode === 'NXDOMAIN') return 'blocked';
  if (r.rcode !== 'NOERROR') return 'error';
  if (!r.addresses.length || r.addresses.every(a => NULL_ADDR.has(a))) return 'blocked';
  return 'resolved';
}

// samples - N stable domains of a profile (hash order, so the same lists give
// the same picks). No profile: the editorial part of the complete list.
// With a profile, only domains the resolver has surely loaded: hand-curated, or
// listed for at least STABLE_DAYS (data/domains.json). Pi-hole refreshes its
// lists weekly by default; a domain added yesterday may not be there yet.
const STABLE_DAYS = 14;
function stableFilter(dbFile, today = Date.now()) {
  let db; try { db = JSON.parse(fs.readFileSync(dbFile, 'utf8')); } catch { return null; }
  const ok = new Set();
  for (const r of db.domains || []) if (r.origin === 'hand' || (r.first_seen && today - Date.parse(r.first_seen) >= STABLE_DAYS * 86400000)) ok.add(r.domain);
  return ok;
}
function samples(listsDir, n, profile, dbFile = path.join(listsDir, '..', 'data', 'domains.json')) {
  // "||d^" is the format since lists schema 3, a plain "d" the one before
  const pick = f => fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(l => l && !/^[#!;]/.test(l)).map(l => l.replace(/^\|\||\^$/g, '')) : null;
  let pool;
  if (profile) {
    if (!/^[a-z0-9-]+$/.test(profile)) throw new Error(`profile: not a profile id: ${profile}`);
    pool = pick(path.join(listsDir, 'profiles', `${profile}.pihole.txt`));
    if (!pool) throw new Error(`profile ${profile}: no lists/profiles/${profile}.pihole.txt`);
    const stable = stableFilter(dbFile);
    if (stable) pool = pool.filter(d => stable.has(d));
  } else pool = pick(path.join(listsDir, 'profiles', 'editorial.pihole.txt')) || pick(path.join(listsDir, 'blocklist-all.pihole.txt')) || [];
  const h = d => crypto.createHash('sha256').update(d).digest('hex');
  return pool.sort((a, b) => h(a) < h(b) ? -1 : 1).slice(0, n);
}

// verifiedSamples - the first N samples the reference resolver resolves to a
// real address (A record); the others are skipped with the reason
async function verifiedSamples(o) {
  const pool = samples(o.lists, Math.max(o.samples * 10, 50), o.profile);
  if (!o.reference) return { names: pool.slice(0, o.samples), skipped: [] };
  const names = [], skipped = [];
  for (const name of pool) {
    if (names.length >= o.samples) break;
    const r = await query(name, 'A', { ...o, server: o.reference.server, port: o.reference.port });
    if (r.rcode === 'NOERROR' && r.addresses.some(a => !NULL_ADDR.has(a))) names.push(name);
    else skipped.push({ name, reference: r.rcode, addresses: r.addresses });
  }
  return { names, skipped };
}

async function run(opts) {
  const o = { server: '127.0.0.1', port: 53, timeoutMs: 2000, samples: 5, lists: path.join(root, 'lists'),
    controls: ['example.com', 'wikipedia.org'], protectedFile: path.join(root, 'config', 'protected-platforms.json'), ...opts };
  const prot = o.protectedNames || JSON.parse(fs.readFileSync(o.protectedFile, 'utf8')).never.slice(0, 4);
  const { names, skipped } = await verifiedSamples(o);
  const plan = [
    ...names.map(name => ({ name, expect: 'blocked' })),
    ...o.controls.map(name => ({ name, expect: 'resolved' })),
    ...prot.map(name => ({ name, expect: 'not-blocked' })),
  ];
  const checks = [];
  // nothing on the list could be proven to exist: no evidence of blocking at all
  if (!names.length) checks.push({ name: '(none)', type: 'A', expect: 'blocked', rcode: '-', addresses: [], got: 'no-verifiable-sample', ok: false });
  for (const p of plan) for (const type of ['A', 'AAAA']) {
    const r = await query(p.name, type, o);
    const got = classify(r);
    let ok;
    // an empty AAAA answer is also what a domain without IPv6 gets: it shows
    // blocking only when the A answer of the same name was blocked too
    const emptyAAAA = type === 'AAAA' && r.rcode === 'NOERROR' && !r.addresses.length;
    const aBlocked = checks.find(c => c.name === p.name && c.type === 'A')?.got === 'blocked';
    if (p.expect === 'blocked') ok = got === 'blocked' && (!emptyAAAA || aBlocked);
    else if (p.expect === 'resolved') ok = got === 'resolved' || (type === 'AAAA' && got === 'blocked' && r.rcode === 'NOERROR' && !r.addresses.length);
    else ok = got !== 'error' && !r.addresses.some(a => NULL_ADDR.has(a)) && r.rcode !== 'NXDOMAIN';
    checks.push({ name: p.name, type, expect: p.expect, rcode: r.rcode, addresses: r.addresses, got, ok });
  }
  return { checked_at: new Date().toISOString(), server: `${o.server}:${o.port}`, profile: o.profile || null,
    reference: o.reference ? `${o.reference.server}:${o.reference.port}` : null, status: checks.every(c => c.ok) ? 'pass' : 'fail', checks, skipped };
}

// address "1.1.1.1", "1.1.1.1:5353", "2606:4700:4700::1111" or "[2606:4700:4700::1111]:5353"
// (without the brackets the last group of an IPv6 address is not a port)
function address(s) {
  const m = s.match(/^\[([^\]]+)\](?::(\d+))?$/) || s.match(/^([^:]+)(?::(\d+))?$/) || [null, s];
  return { server: m[1], port: Number(m[2] || 53) };
}

// options - the run() options of a command line
function options(argv) {
  const arg = (n, d) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : d; };
  const controls = argv.flatMap((a, i) => a === '--control' ? [argv[i + 1]] : []);
  // the reference proves that a sample exists; "none" turns that off (then a dead
  // sample can pass as blocked, the result says reference: null)
  const refArg = arg('--reference', '1.1.1.1');
  const reference = refArg === 'none' ? null : address(refArg);
  return {
    reference, profile: arg('--profile') || undefined,
    server: arg('--server', '127.0.0.1'), port: Number(arg('--port', 53)), timeoutMs: Number(arg('--timeout-ms', 2000)),
    samples: Number(arg('--samples', 5)), lists: path.resolve(arg('--lists', path.join(root, 'lists'))),
    ...(controls.length ? { controls } : {}),
  };
}

async function main(argv = process.argv.slice(2)) {
  const arg = (n, d) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : d; };
  const res = await run(options(argv));
  for (const x of res.skipped) console.log(`- skipped   ${x.name}: reference ${x.reference} (does not exist upstream, proves nothing)`);
  for (const c of res.checks) console.log(`${c.ok ? '✓' : '✗'} ${c.expect.padEnd(11)} ${c.type.padEnd(4)} ${c.name} -> ${c.rcode} ${c.addresses.join(' ')}`);
  console.log(`DNS functional test: ${res.status.toUpperCase()} (${res.server})`);
  const out = arg('--out');
  if (out) { fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true }); fs.writeFileSync(out + '.tmp', JSON.stringify(res, null, 1) + '\n'); fs.renameSync(out + '.tmp', out); }
  return res.status === 'pass' ? 0 : 1;
}

module.exports = { buildQuery, parseResponse, classify, samples, verifiedSamples, options, run, main };
if (require.main === module) main().then(c => process.exit(c), e => { console.error(e.message); process.exit(2); });
