'use strict';
// tests/test-domains.js - domain syntax, Public Suffix List, protected platforms
//
//   node --test tests/test-domains.js

const test   = require('node:test');
const assert = require('node:assert/strict');
const fs     = require('node:fs');
const path   = require('node:path');
const crypto = require('node:crypto');
const d = require('../lib/domains');
const { root } = require('./helpers');

test('normalize: case, trailing dot, unicode; rubbish becomes empty', () => {
  assert.equal(d.normalize(' Example.COM. '), 'example.com');
  assert.equal(d.normalize('bücher.de'), 'xn--bcher-kva.de');
  for (const bad of ['', 'a b.com', 'http://x.com', 'x.com/path', 'user@x.com', '*.x.com', null, 5]) assert.equal(d.normalize(bad), '', String(bad));
});

test('isValidDomain: labels, length, IPs, reserved TLDs', () => {
  for (const ok of ['a.co', 'xn--bcher-kva.de', 'a-b.c-d.org', '0.0.0.0.example.net']) assert.ok(d.isValidDomain(ok), ok);
  for (const bad of ['com', '-a.com', 'a-.com', 'a..com', 'a.com.', '1.2.3.4', 'x.localhost', 'a.onion', `${'a'.repeat(64)}.com`, `${'a.'.repeat(130)}com`, 'a_b.com', 'A.com'])
    assert.ok(!d.isValidDomain(bad), bad);
});

test('the Public Suffix List snapshot is the one its metadata names', () => {
  const meta = JSON.parse(fs.readFileSync(path.join(root, 'data', 'public_suffix_list.meta.json'), 'utf8'));
  const text = fs.readFileSync(d.PSL_PATH);
  assert.equal(crypto.createHash('sha256').update(text).digest('hex'), meta.sha256);
  assert.match(text.toString(), new RegExp(`VERSION: ${meta.version}`));
  assert.match(meta.source, /^https:\/\/publicsuffix\.org\//);
});

test('PSL: suffix, registrable domain, wildcard and exception rules (the rules of publicsuffix.org)', () => {
  const p = d.psl();
  assert.equal(p.suffix('www.example.com'), 'com');
  assert.equal(p.suffix('a.b.co.uk'), 'co.uk');
  assert.equal(p.registrable('a.b.co.uk'), 'b.co.uk');
  assert.equal(p.suffix('x.unknowntld'), 'unknowntld', 'no rule: the default rule "*"');
  assert.equal(p.suffix('foo.bar.ck'), 'bar.ck', '*.ck');
  assert.equal(p.suffix('www.ck'), 'ck', '!www.ck is an exception: www.ck is registrable');
  assert.equal(p.isSuffix('www.ck'), false);
  assert.equal(p.isSuffix('github.io'), true, 'private section');
  assert.equal(p.registrable('evil.github.io'), 'evil.github.io');
  assert.equal(p.registrable('com'), null);
});

test('checkProtected: suffixes and platforms are refused, single sites below them are fine', () => {
  const refuse = ['com', 'co.uk', 'github.io', 'blogspot.com', 's3.amazonaws.com', 'amazonaws.com', 'storage.googleapis.com',
    'github.com', 'raw.githubusercontent.com', 'x.raw.githubusercontent.com', 'ufs.sh', 'pages.dev'];
  const allow = ['evil.github.io', 'x.blogspot.com', 'bucket.s3.amazonaws.com', 'x.storage.googleapis.com', 'mail-ads.google.com',
    'rt.com', 'abc.ufs.sh', 'bad.pages.dev', 'www.ck'];
  for (const x of refuse) assert.ok(d.checkProtected(x), `${x} should be refused`);
  for (const x of allow) assert.equal(d.checkProtected(x), null, `${x} should be allowed`);
});

test('checkProtected: a parent of a protected name is refused too (it would block the child)', () => {
  assert.match(d.checkProtected('githubusercontent.com'), /platform|protected|suffix/);
  assert.match(d.checkProtected('googleapis.com'), /suffix|platform/);
});

test('the protected list is well-formed and every name in it is valid', () => {
  const p = d.loadProtected();
  assert.ok(p.never.length >= 10 && p.platforms.length >= 30);
  for (const n of [...p.never, ...p.platforms]) assert.ok(d.isValidDomain(n), n);
  assert.equal(new Set([...p.never, ...p.platforms]).size, p.never.length + p.platforms.length, 'a name twice in the protected list');
});

test('no domain of the real database is protected', () => {
  const db = require('../lib/db').load();
  const bad = db.domains.map(r => [r.domain, d.checkProtected(r.domain)]).filter(([, why]) => why);
  assert.deepEqual(bad, []);
});
