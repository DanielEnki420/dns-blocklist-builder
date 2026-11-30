#!/usr/bin/env node
'use strict';
// scripts/build-web.js - the data embedded in index.html, from data/domains.json.
//
//   node scripts/build-web.js          rewrite the embedded data
//   node scripts/build-web.js --check  exit 1 if index.html is not in step (CI)

const fs = require('fs');
const dbm = require('../lib/db');
const db = dbm.load();
const html = fs.readFileSync(dbm.INDEX_PATH, 'utf8');
const next = dbm.embed(html, db);
if (process.argv.includes('--check')) {
  if (next !== html) { console.error('index.html is not in step with data/domains.json: run node scripts/build-web.js'); process.exit(1); }
  console.log('index.html matches data/domains.json');
} else if (next !== html) { fs.writeFileSync(dbm.INDEX_PATH, next); console.log('index.html updated'); }
else console.log('index.html already up to date');
