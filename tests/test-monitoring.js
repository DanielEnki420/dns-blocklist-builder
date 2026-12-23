'use strict';
// tests/test-monitoring.js - scripts/dns-functional-test.js against a local
// UDP DNS stub, and scripts/metrics.js on prepared state files.
//   node --test tests/test-monitoring.js
// DNS_TEST=<file> / METRICS=<file> run the tests against other code (counter-checks).

const test = require('node:test');
const assert = require('node:assert');
const dgram = require('dgram');
const fs = require('fs');
const path = require('path');
const { tmp, rm } = require('./helpers');
const { parseList } = require('../lib/formats');

const root = path.join(__dirname, '..');
const dns = require(path.resolve(process.env.DNS_TEST || path.join(root, 'scripts', 'dns-functional-test.js')));
const metrics = require(path.resolve(process.env.METRICS || path.join(root, 'scripts', 'metrics.js')));

// stub(answer) - a DNS server on 127.0.0.1; answer(name, type) -> {rcode, addrs} | 'drop'
function stub(answer) {
  return new Promise(resolve => {
    const s = dgram.createSocket('udp4');
    s.on('message', (msg, rinfo) => {
      let off = 12; const labels = [];
      while (msg[off]) { labels.push(msg.subarray(off + 1, off + 1 + msg[off]).toString()); off += msg[off] + 1; }
      const qEnd = off + 5, type = msg.readUInt16BE(off + 1) === 28 ? 'AAAA' : 'A';
      const a = answer(labels.join('.'), type);
      if (a === 'drop') return;
      const head = Buffer.from(msg.subarray(0, 12));
      head.writeUInt16BE(0x8180 | (a.rcode || 0), 2); head.writeUInt16BE(1, 4); head.writeUInt16BE((a.addrs || []).length, 6);
      head.writeUInt16BE(0, 8); head.writeUInt16BE(0, 10);
      const rrs = (a.addrs || []).map(addr => {
        const v6 = addr.includes(':');
        const rd = v6 ? Buffer.alloc(16) : Buffer.from(addr.split('.').map(Number));
        if (v6) { const full = addr === '::' ? Array(8).fill('0') : addr.split(':'); full.forEach((h, i) => rd.writeUInt16BE(parseInt(h || '0', 16), i * 2)); }
        const rr = Buffer.alloc(12); rr.writeUInt16BE(0xc00c, 0); rr.writeUInt16BE(v6 ? 28 : 1, 2); rr.writeUInt16BE(1, 4); rr.writeUInt32BE(60, 6); rr.writeUInt16BE(rd.length, 10);
        return Buffer.concat([rr, rd]);
      });
      s.send(Buffer.concat([head, msg.subarray(12, qEnd), ...rrs]), rinfo.port, rinfo.address);
    });
    s.bind(0, '127.0.0.1', () => resolve(s));
  });
}

const real = { A: ['93.184.216.34'], AAAA: ['2606:2800:220:1:248:1893:25c8:1946'] };
const PROT = ['raw.githubusercontent.com', 'deb.debian.org'];
// a Pi-hole that blocks every name of the lists with 0.0.0.0 / ::
const listed = new Set(dns.samples(path.join(root, 'lists'), 1000));
const pihole = mode => (name, type) => {
  if (listed.has(name)) {
    if (mode === 'nxdomain') return { rcode: 3 };
    if (mode === 'leak') return { addrs: real[type] };
    return { addrs: [type === 'A' ? '0.0.0.0' : '::'] };
  }
  if (mode === 'servfail') return { rcode: 2 };
  if (mode === 'overblock' && PROT.includes(name)) return { addrs: [type === 'A' ? '0.0.0.0' : '::'] };
  if (mode === 'no-aaaa' && type === 'AAAA') return {};
  return { addrs: real[type] };
};
async function runWith(mode, extra = {}) {
  const s = await stub(mode === 'dead' ? () => 'drop' : pihole(mode));
  try {
    return await dns.run({ server: '127.0.0.1', port: s.address().port, timeoutMs: 300, samples: 3, protectedNames: PROT, ...extra });
  } finally { s.close(); }
}

test('a Pi-hole that blocks with 0.0.0.0 / :: passes, for A and AAAA', async () => {
  const r = await runWith('null');
  assert.strictEqual(r.status, 'pass', JSON.stringify(r.checks.filter(c => !c.ok)));
  assert.deepStrictEqual([...new Set(r.checks.map(c => c.type))].sort(), ['A', 'AAAA']);
  assert.strictEqual(r.checks.filter(c => c.expect === 'blocked').length, 6);
  assert.strictEqual(r.checks.filter(c => c.expect === 'not-blocked').length, 4);
});

test('NXDOMAIN blocking counts as blocked', async () => {
  assert.strictEqual((await runWith('nxdomain')).status, 'pass');
});

test('an empty AAAA answer of a listed domain whose A resolves is not "blocked"', async () => {
  const s = await stub((name, type) => listed.has(name) ? (type === 'A' ? { addrs: real.A } : {}) : { addrs: real[type] });
  try {
    const r = await dns.run({ server: '127.0.0.1', port: s.address().port, timeoutMs: 300, samples: 2, protectedNames: PROT });
    assert.ok(r.checks.filter(c => c.expect === 'blocked').every(c => !c.ok));
  } finally { s.close(); }
});

test('a Pi-hole in NODATA mode (empty A and AAAA) passes', async () => {
  const s = await stub((name, type) => listed.has(name) ? {} : { addrs: real[type] });
  try {
    assert.strictEqual((await dns.run({ server: '127.0.0.1', port: s.address().port, timeoutMs: 300, samples: 2, protectedNames: PROT })).status, 'pass');
  } finally { s.close(); }
});

test('a listed domain that resolves fails the test', async () => {
  const r = await runWith('leak');
  assert.strictEqual(r.status, 'fail');
  assert.ok(r.checks.filter(c => !c.ok).every(c => c.expect === 'blocked'));
});

test('a blocked protected host (GitHub raw, Debian) fails the test', async () => {
  const r = await runWith('overblock');
  assert.strictEqual(r.status, 'fail');
  assert.deepStrictEqual([...new Set(r.checks.filter(c => !c.ok).map(c => c.name))].sort(), PROT.slice().sort());
});

test('a dead resolver is an error, never "blocked"', async () => {
  const r = await runWith('dead');
  assert.strictEqual(r.status, 'fail');
  assert.ok(r.checks.every(c => c.got === 'error' && !c.ok));
});

test('SERVFAIL for the controls fails the test', async () => {
  const r = await runWith('servfail');
  assert.strictEqual(r.status, 'fail');
  assert.ok(r.checks.filter(c => c.expect !== 'blocked').every(c => !c.ok));
});

test('a control without IPv6 (empty AAAA) is fine', async () => {
  assert.strictEqual((await runWith('no-aaaa')).status, 'pass');
});

test('samples come from the hand-curated editorial profile and are stable', () => {
  const ed = parseList('pihole.txt', fs.readFileSync(path.join(root, 'lists', 'profiles', 'editorial.pihole.txt'), 'utf8')).domains;
  const a = dns.samples(path.join(root, 'lists'), 5);
  assert.strictEqual(a.length, 5);
  assert.ok(a.every(d => ed.has(d)));
  assert.deepStrictEqual(dns.samples(path.join(root, 'lists'), 5), a);
});

// ── H-03: no false "blocked" from domains that no longer exist ───────────────
// A Pi-hole that does NOT block a dead domain still answers NXDOMAIN (the
// upstream does). Samples count only when a reference resolver resolves them.

const lists = path.join(root, 'lists');
async function withRef(refAnswer, piholeAnswer, extra = {}) {
  const ref = await stub(refAnswer), ph = await stub(piholeAnswer);
  try {
    return await dns.run({ server: '127.0.0.1', port: ph.address().port, timeoutMs: 300, samples: 3, protectedNames: PROT,
      reference: { server: '127.0.0.1', port: ref.address().port }, ...extra });
  } finally { ref.close(); ph.close(); }
}
const upstreamReal = (name, type) => ({ addrs: real[type] });

test('dead domains are not counted as blocked: NXDOMAIN at the reference too means "no evidence"', async () => {
  // nothing is blocked; every listed name is dead upstream, so the Pi-hole says NXDOMAIN as well
  const dead = (name, type) => listed.has(name) ? { rcode: 3 } : { addrs: real[type] };
  const r = await withRef(dead, dead);
  assert.strictEqual(r.status, 'fail', 'a resolver that blocks nothing must not pass');
  assert.ok(r.checks.some(c => c.expect === 'blocked' && c.got === 'no-verifiable-sample'));
});

test('samples the reference cannot resolve are skipped, the next ones are used', async () => {
  const pool = dns.samples(lists, 1000);
  const deadOnes = new Set(pool.slice(0, 2));
  const ref = (name, type) => deadOnes.has(name) ? { rcode: 3 } : { addrs: real[type] };
  const r = await withRef(ref, pihole('null'));
  assert.strictEqual(r.status, 'pass', JSON.stringify(r.checks.filter(c => !c.ok)));
  const used = [...new Set(r.checks.filter(c => c.expect === 'blocked').map(c => c.name))];
  assert.deepStrictEqual(used, pool.slice(2, 5));
  assert.deepStrictEqual(r.skipped.map(x => x.name), pool.slice(0, 2));
});

test('a resolver that answers NXDOMAIN for live listed domains still passes (NXDOMAIN blocking mode)', async () => {
  assert.strictEqual((await withRef(upstreamReal, pihole('nxdomain'))).status, 'pass');
});

test('samples come from the subscribed profile (--profile)', () => {
  const sec = parseList('pihole.txt', fs.readFileSync(path.join(lists, 'profiles', 'security-core.pihole.txt'), 'utf8')).domains;
  const a = dns.samples(lists, 5, 'security-core');
  assert.strictEqual(a.length, 5);
  assert.ok(a.every(d => sec.has(d)), 'samples outside the profile');
  assert.throws(() => dns.samples(lists, 5, 'no-such-profile'), /profile/);
});

test('with a profile, a domain listed only days ago is never a sample (Pi-hole may not have it yet)', () => {
  const d = tmp('dns-prof-');
  try {
    fs.mkdirSync(path.join(d, 'lists', 'profiles'), { recursive: true }); fs.mkdirSync(path.join(d, 'data'));
    const today = new Date().toISOString().slice(0, 10);
    const recs = [];
    for (let i = 0; i < 40; i++) recs.push({ domain: `new${i}.fresh-feed.com`, origin: 'auto', first_seen: today });
    for (let i = 0; i < 3; i++) recs.push({ domain: `old${i}.fresh-feed.com`, origin: 'auto', first_seen: '2026-01-01' });
    recs.push({ domain: 'hand.fresh-feed.com', origin: 'hand', first_seen: today });
    fs.writeFileSync(path.join(d, 'data', 'domains.json'), JSON.stringify({ domains: recs }));
    for (const line of [r => `||${r.domain}^`, r => r.domain]) { // lists schema 3, and the one before
      fs.writeFileSync(path.join(d, 'lists', 'profiles', 'p.pihole.txt'), recs.map(line).join('\n') + '\n');
      const got = dns.samples(path.join(d, 'lists'), 10, 'p');
      assert.deepStrictEqual(got.slice().sort(), ['hand.fresh-feed.com', 'old0.fresh-feed.com', 'old1.fresh-feed.com', 'old2.fresh-feed.com']);
    }
  } finally { rm(d); }
});

test('the CLI checks with a reference resolver by default and takes --profile', () => {
  assert.deepStrictEqual(dns.options([]).reference, { server: '1.1.1.1', port: 53 });
  assert.deepStrictEqual(dns.options(['--reference', '9.9.9.9:5353']).reference, { server: '9.9.9.9', port: 5353 });
  assert.strictEqual(dns.options(['--reference', 'none']).reference, null);
  assert.strictEqual(dns.options(['--profile', 'security-core']).profile, 'security-core');
  const sh = fs.readFileSync(path.join(root, 'scripts', 'dns-test.sh'), 'utf8');
  assert.match(sh, /--profile "\$DNS_TEST_PROFILE"/);
  assert.match(sh, /--reference "\$DNS_TEST_REFERENCE"/);
});

test('--reference takes IPv4 and IPv6, each with and without a port', () => {
  const ref = s => dns.options(['--reference', s]).reference;
  assert.deepStrictEqual(ref('9.9.9.9'), { server: '9.9.9.9', port: 53 });
  assert.deepStrictEqual(ref('127.0.0.1:5335'), { server: '127.0.0.1', port: 5335 });
  assert.deepStrictEqual(ref('2606:4700:4700::1111'), { server: '2606:4700:4700::1111', port: 53 });
  assert.deepStrictEqual(ref('::1'), { server: '::1', port: 53 });
  assert.deepStrictEqual(ref('[::1]'), { server: '::1', port: 53 });
  assert.deepStrictEqual(ref('[2606:4700:4700::1111]:5353'), { server: '2606:4700:4700::1111', port: 5353 });
  assert.strictEqual(ref('none'), null);
});

test('the query and the answer parser agree (compression pointer, :: )', () => {
  const q = dns.buildQuery(4660, 'a.example.com', 'AAAA');
  assert.strictEqual(q.readUInt16BE(0), 4660);
  assert.strictEqual(q.readUInt16BE(q.length - 4), 28);
  assert.deepStrictEqual(dns.classify({ rcode: 'NOERROR', addresses: ['::'] }), 'blocked');
  assert.deepStrictEqual(dns.classify({ rcode: 'REFUSED', addresses: [] }), 'error');
});

test('the result file is written and the exit code says fail', async () => {
  const d = tmp('dnsbl-mon-');
  const s = await stub(pihole('leak'));
  try {
    const out = path.join(d, 'x', 'dns-test.json');
    const code = await dns.main(['--server', '127.0.0.1', '--port', String(s.address().port), '--timeout-ms', '300', '--samples', '1', '--out', out, '--control', 'example.com']);
    assert.strictEqual(code, 1);
    assert.strictEqual(JSON.parse(fs.readFileSync(out, 'utf8')).status, 'fail');
  } finally { s.close(); rm(d); }
});

// ── metrics ──────────────────────────────────────────────────────────────────
function stateDir() {
  const d = tmp('dnsbl-mon-');
  fs.writeFileSync(path.join(d, 'state.json'), JSON.stringify({ last_run: 1800000100, last_success: 1800000000, result: 'rejected', domains: 2275, duration_s: 7 }));
  fs.mkdirSync(path.join(d, 'lkg', 'a'), { recursive: true }); fs.mkdirSync(path.join(d, 'lkg', 'b'));
  fs.writeFileSync(path.join(d, 'lkg', 'current.json'), '{}');
  fs.writeFileSync(path.join(d, 'last-gate.json'), JSON.stringify({ status: 'fail', checks: [{ id: 'syntax', status: 'fail' }, { id: 'zone', status: 'skip' }, { id: 'delta', status: 'warn' }] }));
  fs.writeFileSync(path.join(d, 'dns-test.json'), JSON.stringify({ status: 'pass', checked_at: '2027-01-15T08:00:00.000Z', checks: [
    { expect: 'blocked', type: 'A', ok: true }, { expect: 'blocked', type: 'AAAA', ok: false }] }));
  return d;
}
const value = (text, series) => { const l = text.split('\n').find(x => x.startsWith(series + ' ')); return l === undefined ? undefined : Number(l.split(' ').pop()); };

test('metrics: lists, update state, snapshots, gate and DNS test', () => {
  const d = stateDir();
  try {
    const t = metrics.render({ listsDir: path.join(root, 'lists'), stateDir: d });
    const m = JSON.parse(fs.readFileSync(path.join(root, 'lists', 'manifest.json'), 'utf8'));
    assert.strictEqual(value(t, 'dnsbl_domains'), m.domains);
    assert.strictEqual(value(t, 'dnsbl_category_domains{category="phishing"}'), m.categories.phishing);
    assert.strictEqual(value(t, 'dnsbl_profile_domains{profile="security-core"}'), m.profiles['security-core'].domains);
    assert.strictEqual(value(t, 'dnsbl_update_last_success_timestamp_seconds'), 1800000000);
    assert.strictEqual(value(t, 'dnsbl_update_result{result="rejected"}'), 1);
    assert.strictEqual(value(t, 'dnsbl_update_result{result="ok"}'), 0);
    assert.strictEqual(value(t, 'dnsbl_lkg_snapshots'), 2, 'current.json is not a snapshot');
    assert.strictEqual(value(t, 'dnsbl_gate_pass'), 0);
    assert.strictEqual(value(t, 'dnsbl_gate_check_ok{check="syntax"}'), 0);
    assert.strictEqual(value(t, 'dnsbl_gate_check_ok{check="delta"}'), 1, 'a warning is not a failure');
    assert.strictEqual(value(t, 'dnsbl_gate_check_ok{check="zone"}'), undefined, 'skipped checks are left out');
    assert.strictEqual(value(t, 'dnsbl_dns_test_pass'), 1);
    assert.strictEqual(value(t, 'dnsbl_dns_test_timestamp_seconds'), Date.parse('2027-01-15T08:00:00Z') / 1000);
    assert.strictEqual(value(t, 'dnsbl_dns_test_checks{expect="blocked",type="AAAA",outcome="fail"}'), 1);
    // exposition format: every series has HELP and TYPE, values are numbers
    for (const l of t.trim().split('\n').filter(x => !x.startsWith('#'))) {
      assert.match(l, /^dnsbl_[a-z_]+(\{[a-z_]+="[^"]*"(,[a-z_]+="[^"]*")*\})? -?\d+(\.\d+)?(e[+-]?\d+)?$/, l);
      assert.ok(t.includes(`# TYPE ${l.split(/[ {]/)[0]} gauge`), l);
    }
  } finally { rm(d); }
});

test('metrics: missing state files give fewer metrics, not an error; the file is replaced whole', () => {
  const d = tmp('dnsbl-mon-');
  try {
    const t = metrics.render({ listsDir: path.join(d, 'nolists'), stateDir: path.join(d, 'nostate') });
    assert.strictEqual(t.trim(), '');
    const out = path.join(d, 'm.prom');
    fs.writeFileSync(out, 'old');
    assert.strictEqual(metrics.main(['--lists', path.join(root, 'lists'), '--out', out]), 0);
    assert.match(fs.readFileSync(out, 'utf8'), /^# HELP dnsbl_domains/);
    assert.deepStrictEqual(fs.readdirSync(d).filter(f => f.endsWith('.tmp')), []);
  } finally { rm(d); }
});

test('the Perses dashboard and the alert rules use only metrics that exist', () => {
  const d = stateDir();
  try {
    const names = new Set(metrics.render({ listsDir: path.join(root, 'lists'), stateDir: d }).split('\n').filter(l => l.startsWith('# TYPE')).map(l => l.split(' ')[2]));
    const dash = fs.readFileSync(path.join(root, 'ops', 'perses', 'dns-blocklist-dashboard.json'), 'utf8');
    const rules = fs.readFileSync(path.join(root, 'ops', 'prometheus', 'dns-blocklist.rules.yml'), 'utf8');
    const j = JSON.parse(dash);
    assert.strictEqual(j.kind, 'Dashboard');
    for (const [id, p] of Object.entries(j.spec.panels)) assert.ok(p.spec.queries?.length, `panel ${id} without query`);
    const refs = JSON.stringify(j.spec.layouts).match(/#\/spec\/panels\/[\w-]+/g).map(r => r.split('/').pop());
    assert.deepStrictEqual([...new Set(refs)].sort(), Object.keys(j.spec.panels).sort(), 'every panel placed once');
    for (const used of new Set([...(dash + rules).matchAll(/\bdnsbl_[a-z_]+/g)].map(m => m[0])))
      assert.ok(names.has(used), `${used} is used but never written by metrics.js`);
  } finally { rm(d); }
});
