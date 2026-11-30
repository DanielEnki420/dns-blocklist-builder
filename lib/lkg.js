'use strict';
// lib/lkg.js - last-known-good snapshots of the published lists, and the swap
// that puts a verified directory in place of the live one.
//
// A snapshot is a copy of lists/ (with manifest.json) and, in the repository,
// of data/domains.json. It is taken only AFTER a directory passed the quality
// gate and went live, so every snapshot is a state that was good once.
//
//   swap(newDir, liveDir)            liveDir becomes newDir (rename, one step)
//   snapshot(liveDir, lkgDir, opts)  copy, point current.json at it, prune to `keep`
//   list(lkgDir)                     snapshots, newest first
//   restore(lkgDir, id)              path of a snapshot, after re-checking its sha256

const fs   = require('fs');
const path = require('path');
const crypto = require('crypto');

const sha = f => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');

function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    if (e.name === 'last-known-good') continue;
    const s = path.join(src, e.name), d = path.join(dst, e.name);
    // only plain files and directories: a symlink in published lists would make
    // root copy whatever it points to (e.g. /etc/shadow) into lists/
    if (e.isDirectory()) copyDir(s, d);
    else if (e.isFile()) fs.copyFileSync(s, d);
    else throw new Error(`refused: ${s} is neither a file nor a directory`);
  }
}

// swap - liveDir is replaced by newDir. Two renames next to each other; the
// old directory is kept as `<liveDir>.old-<pid>` until the new one is in place.
function swap(newDir, liveDir) {
  const old = `${liveDir}.old-${process.pid}`;
  const had = fs.existsSync(liveDir);
  if (had) fs.renameSync(liveDir, old);
  try { fs.renameSync(newDir, liveDir); }
  catch (e) { if (had) fs.renameSync(old, liveDir); throw e; }
  if (had) fs.rmSync(old, { recursive: true, force: true });
}

function list(lkgDir) {
  if (!fs.existsSync(lkgDir)) return [];
  return fs.readdirSync(lkgDir, { withFileTypes: true }).filter(e => e.isDirectory())
    .map(e => e.name).sort().reverse();
}

function snapshot(liveDir, lkgDir, { dbFile, keep = 5, note } = {}) {
  const manifest = JSON.parse(fs.readFileSync(path.join(liveDir, 'manifest.json'), 'utf8'));
  // milliseconds, and a counter if two snapshots fall in the same one
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('.', '');
  fs.mkdirSync(lkgDir, { recursive: true });
  let id = `${stamp}-${manifest.generated}-${String(manifest.domains)}`, n = 1;
  while (fs.existsSync(path.join(lkgDir, id))) id = `${stamp}-${manifest.generated}-${manifest.domains}-${++n}`;
  const dst = path.join(lkgDir, id);
  const tmp = `${dst}.tmp`;
  fs.rmSync(tmp, { recursive: true, force: true });
  copyDir(liveDir, path.join(tmp, 'lists'));
  if (dbFile && fs.existsSync(dbFile)) fs.copyFileSync(dbFile, path.join(tmp, 'domains.json'));
  fs.writeFileSync(path.join(tmp, 'snapshot.json'), JSON.stringify({ id, domains: manifest.domains, generated: manifest.generated, manifest_sha256: sha(path.join(liveDir, 'manifest.json')), note: note || null }, null, 1) + '\n');
  fs.renameSync(tmp, dst);
  fs.writeFileSync(path.join(lkgDir, 'current.json'), JSON.stringify({ id }) + '\n');
  for (const old of list(lkgDir).slice(keep)) fs.rmSync(path.join(lkgDir, old), { recursive: true, force: true });
  return id;
}

// restore - the directory of snapshot `id` (default: the current one), checked
// against its own manifest first. Throws when the snapshot is damaged.
function restore(lkgDir, id) {
  if (!id) { try { id = JSON.parse(fs.readFileSync(path.join(lkgDir, 'current.json'), 'utf8')).id; } catch { id = list(lkgDir)[0]; } }
  if (!id) throw new Error(`no snapshot in ${lkgDir}`);
  const dir = path.join(lkgDir, id);
  const lists = path.join(dir, 'lists');
  const manifest = JSON.parse(fs.readFileSync(path.join(lists, 'manifest.json'), 'utf8'));
  for (const [rel, info] of Object.entries(manifest.files))
    if (!fs.existsSync(path.join(lists, rel)) || sha(path.join(lists, rel)) !== info.sha256)
      throw new Error(`snapshot ${id} is damaged: ${rel}`);
  return { id, dir, lists, db: fs.existsSync(path.join(dir, 'domains.json')) ? path.join(dir, 'domains.json') : null };
}

module.exports = { copyDir, swap, snapshot, restore, list, sha };
