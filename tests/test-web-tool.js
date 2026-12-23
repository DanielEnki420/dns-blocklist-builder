'use strict';
// tests/test-web-tool.js - what the web tool (index.html) puts into a download
//
//   node --test tests/test-web-tool.js
//
// Runs the tool's own getContent() and renderPreview() from index.html in a
// sandbox with every category selected. WEB_TOOL=<path> tests another copy.
//
// Zone files (RPZ) only know ";" comments: until 19 Nov 2026 the RPZ download
// had "#" lines, which BIND reads as broken records.

const test   = require('node:test');
const assert = require('node:assert/strict');
const fs     = require('node:fs');
const path   = require('node:path');
const vm     = require('node:vm');

const src  = fs.readFileSync(process.env.WEB_TOOL || path.join(__dirname, '..', 'index.html'), 'utf8');
const grab = (re, what) => { const m = src.match(re); assert.ok(m, `index.html: ${what} not found`); return m[0]; };
const code = [
  grab(/const CATS=\[[\s\S]*?\];/, 'CATS'),
  grab(/const FMTS=\[[\s\S]*?\n\];/, 'FMTS'),
  grab(/function getDomains\(\)\{.*\}/, 'getDomains'),
  grab(/function getContent\(\)\{[\s\S]*?\n\}/, 'getContent'),
  grab(/function renderPreview\(\)\{[\s\S]*?\n\}/, 'renderPreview'),
  grab(/function esc\(s\)\{.*\}/, 'esc'),
  'this.CATS = CATS; this.FMTS = FMTS; this.getContent = getContent; this.renderPreview = renderPreview;',
].join('\n');

const els = {};
const box = { lang: 'en', I18N: { en: { empty: '' } },
  document: { getElementById: id => (els[id] ||= { textContent: '', innerHTML: '' }) } };
vm.createContext(box);
vm.runInContext(code, box);
vm.runInContext('var active = new Set(CATS.map(c => c.id)); var fmt = FMTS[0];', box);

const run = id => { vm.runInContext(`fmt = FMTS.find(f => f.id === ${JSON.stringify(id)});`, box); return box.getContent().split('\n'); };
const cmtOf = id => id === 'rpz' ? ';' : '#';
// Arrays from the sandbox have its own prototype: copy them before deepEqual.
const domains = Array.from(box.CATS.flatMap(c => c.domains));

test('the tool offers the six formats', () => {
  assert.deepEqual(Array.from(box.FMTS, f => f.id).sort(), ['adguard', 'dnsmasq', 'hosts', 'pihole', 'rpz', 'unbound']);
});

for (const id of ['dnsmasq', 'hosts', 'pihole', 'rpz', 'adguard', 'unbound']) {
  test(`${id}: header and category lines are "${cmtOf(id)}" comments, one line per domain`, () => {
    const f = box.FMTS.find(x => x.id === id);
    const lines = run(id), c = cmtOf(id), other = c === ';' ? '#' : ';';
    assert.ok(lines[0].startsWith(c + ' ====='), `first line: ${lines[0]}`);
    assert.deepEqual(lines.filter(l => l.startsWith(other)), [], `lines starting with "${other}"`);
    assert.equal(lines.filter(l => l.startsWith(c + ' --- ')).length, box.CATS.length, 'one separator per category');
    const zone = id === 'rpz' ? 3 : 0; // $TTL, SOA, NS
    assert.deepEqual(lines.filter(l => l && !l.startsWith(c)).slice(zone), Array.from(domains, d => f.fn(d)).flatMap(x => x.split('\n')));
  });
}

// Two copies of the RPZ format exist: the download here and lists/ from
// generate-lists.js. They must give the same zone (apart from the serial).
test('the RPZ download is the same zone as the generated RPZ file', () => {
  const os = require('node:os'), { execFileSync } = require('node:child_process');
  const root = path.join(__dirname, '..');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'web-rpz-'));
  try {
    require('./helpers').copyRepo(dir);
    if (process.env.WEB_TOOL) fs.copyFileSync(process.env.WEB_TOOL, path.join(dir, 'index.html'));
    execFileSync(process.execPath, [path.join(dir, 'generate-lists.js')], { cwd: dir, stdio: 'ignore' });
    const zone = text => text.split('\n').filter(l => l && !l.startsWith(';'))
      .map(l => l.replace(/^(@ IN SOA \S+ \S+ )\d+ /, '$1SERIAL ')).sort();
    assert.deepEqual(zone(run('rpz').join('\n')), zone(fs.readFileSync(path.join(dir, 'lists', 'blocklist-all.rpz.txt'), 'utf8')));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// Pi-hole takes a plain name literally: until 23 Dec 2026 the download and the lists
// blocked rt.com but not www.rt.com. Both copies of every format must agree.
test('the tool and the generated lists write the same line for a domain', () => {
  for (const f of require('../lib/formats').FORMATS) {
    const id = f.ext.split('.')[0], web = box.FMTS.find(x => x.id === id);
    assert.equal(web.fn('rt.com'), f.fn('rt.com'), id);
  }
  assert.equal(box.FMTS.find(x => x.id === 'pihole').fn('rt.com'), '||rt.com^');
});

test('the preview shows the RPZ comments as comments', () => {
  run('rpz');
  box.renderPreview();
  const html = els.preview.innerHTML;
  const shown = [...html.matchAll(/<span class="c-cmt">(.*?)<\/span>/g)].map(m => m[1]);
  const comments = box.getContent().split('\n').filter(l => l.startsWith(';'));
  assert.equal(shown.length, comments.length, 'every ";" line is shown as a comment');
  assert.doesNotMatch(html, /<span class="c-(dom|key)">;/, 'a ";" line is shown as a rule');
});

// 81.cn stood twice in Chinese State Media (until 19 Nov 2026): the category
// showed 33 domains for 32, and the download listed it twice.
test('every domain appears once in the whole tool', () => {
  const seen = new Map(), twice = [];
  for (const c of box.CATS) for (const d of c.domains) {
    if (seen.has(d)) twice.push(`${d} (${seen.get(d)} and ${c.id})`);
    else seen.set(d, c.id);
  }
  assert.deepEqual(twice, []);
});

// The footer said "MIT License" in every language, but the automatic categories
// are not MIT (until 19 Nov 2026). It now says the code is MIT and links to the
// license notes in the README, in all six languages.
const I18N = vm.runInContext(`(${grab(/const I18N=(\{[\s\S]*?\n\});/, 'I18N').replace(/^const I18N=/, '').replace(/;$/, '')})`, box);
const LANGS = ['de', 'en', 'it', 'es', 'fr', 'pt'];

test('every language has every text, none empty', () => {
  assert.deepEqual(Object.keys(I18N).sort(), [...LANGS].sort());
  const keys = new Set(LANGS.flatMap(l => Object.keys(I18N[l])));
  for (const l of LANGS) for (const k of keys)
    assert.ok(typeof I18N[l][k] === 'string' && I18N[l][k].trim(), `${l}: "${k}" missing or empty`);
});

test('the footer links to the license notes and is set in every language', () => {
  const footer = grab(/<div class="footer">[\s\S]*?\n<\/div>/, 'footer');
  const link = footer.match(/<a [^>]*id="t-footer-lic"[^>]*>/);
  assert.ok(link, 'no link with id t-footer-lic in the footer');
  assert.match(link[0], /href="https:\/\/github\.com\/DanielEnki420\/dns-blocklist-builder#license"/);
  const set = {};
  const doc = { documentElement: {}, querySelectorAll: () => [],   // every id exists here; the next tests are stricter
    getElementById: id => (set[id] ||= { textContent: '', childNodes: [{}] }) };
  const ctx = vm.createContext({ I18N, document: doc, track() {}, renderCats() {}, renderPreview() {}, lang: '' });
  vm.runInContext(grab(/function setLang\(l\)\{[\s\S]*?\n\}/, 'setLang'), ctx);
  for (const l of LANGS) {
    vm.runInContext(`setLang(${JSON.stringify(l)})`, ctx);
    assert.equal(set['t-footer-lic'].textContent, I18N[l].footerLic, `${l}: link text not set`);
    assert.equal(set['t-footer'].textContent, I18N[l].footer, `${l}: footer not set`);
    assert.match(I18N[l].footer, /MIT/, `${l}: footer does not mention MIT`);
  }
});

// page - the whole script of index.html on a document that behaves like the real
// one: only ids that are in the HTML (or in an innerHTML set since) exist, all
// others are null. With a stand-in that answers every id, setLang passed although
// it crashed on #t-empty as soon as a category was selected.
function page() {
  const html = src.replace(/<script[\s\S]*<\/script>/, '');
  const ids = new Map(), timers = [];
  const el = () => {
    let inner = '';
    return { textContent: '', childNodes: [{}], classList: { add() {}, remove() {}, toggle() {} }, setAttribute() {}, click() {},
      own: [], get innerHTML() { return inner; },
      set innerHTML(v) { inner = v; for (const i of this.own) ids.delete(i); this.own = [...v.matchAll(/ id="([^"]+)"/g)].map(m => m[1]); for (const i of this.own) ids.set(i, el()); } };
  };
  for (const [, id] of html.matchAll(/ id="([^"]+)"/g)) ids.set(id, el());
  const doc = { documentElement: {}, head: { appendChild() {} }, getElementById: id => ids.get(id) ?? null, querySelectorAll: () => [], createElement: el };
  const ctx = vm.createContext({ document: doc, window: {}, localStorage: { getItem: () => null, setItem() {} }, navigator: {},
    Blob: class {}, URL: { createObjectURL: () => 'blob:x', revokeObjectURL() {} }, setTimeout: f => timers.push(f), alert() {} });
  vm.runInContext(src.match(/<script>([\s\S]*)<\/script>/)[1], ctx);
  return { ctx, ids, timers, text: id => ids.get(id).textContent };
}

test('the language can be changed with and without a selected category', () => {
  const p = page();
  const cat = I18N => p.ids.get('cats').innerHTML.includes(I18N);
  const rt = box.CATS.find(c => c.id === 'rt');
  for (const l of LANGS) { p.ctx.setLang(l); assert.ok(p.ids.get('preview').innerHTML.includes(I18N[l].empty), `${l}: hint in the empty preview`); }
  p.ctx.toggleCat('rt');
  for (const l of LANGS) { p.ctx.setLang(l); assert.ok(cat(rt.name[l].replace(/&/g, '&amp;')), `${l}: the categories stayed in the old language`); }
  p.ctx.selectNone();
  assert.ok(p.ids.get('preview').innerHTML.includes(I18N.pt.empty));
});

test('nothing selected means 0 lines, not 1', () => {
  const p = page();
  assert.equal(p.text('s-l'), 0);
  p.ctx.toggleCat('rt');
  assert.equal(p.text('s-l'), p.ctx.getContent().split('\n').length);
});

test('the download button gets its label back after two quick clicks', () => {
  const p = page();
  p.ctx.setLang('en'); p.ctx.toggleCat('rt');
  p.ctx.download(); p.ctx.download();
  for (const f of p.timers.splice(0)) f();
  assert.equal(p.text('t-dl'), I18N.en.dl);
});
