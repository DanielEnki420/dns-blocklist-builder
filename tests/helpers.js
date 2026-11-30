'use strict';
// tests/helpers.js - shared by the tests

const fs   = require('node:fs');
const os   = require('node:os');
const path = require('node:path');

const root = path.join(__dirname, '..');

// copyRepo DEST - the files a generator or fetcher needs, without .git, lists/
// and caches, so a test can change them without touching the real ones
function copyRepo(dest, { withLists = false } = {}) {
  const skip = new Set(['.git', '.cache', '.lkg', 'build', 'node_modules', 'tests', 'ops', ...(withLists ? [] : ['lists'])]);
  (function copy(src, dst) {
    fs.mkdirSync(dst, { recursive: true });
    for (const e of fs.readdirSync(src, { withFileTypes: true })) {
      if (src === root && skip.has(e.name)) continue;
      const s = path.join(src, e.name), d = path.join(dst, e.name);
      if (e.isDirectory()) copy(s, d); else fs.copyFileSync(s, d);
    }
  })(root, dest);
  return dest;
}

const tmp = prefix => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const rm = d => fs.rmSync(d, { recursive: true, force: true });

// the real database, parsed
const realDb = () => JSON.parse(fs.readFileSync(path.join(root, 'data', 'domains.json'), 'utf8'));

module.exports = { root, copyRepo, tmp, rm, realDb };
