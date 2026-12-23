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
//   previous(lkgDir, liveDir)        the newest snapshot older than the live lists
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
  // "<id>.tmp" is a snapshot that was never finished (power cut)
  return fs.readdirSync(lkgDir, { withFileTypes: true }).filter(e => e.isDirectory() && !e.name.endsWith('.tmp'))
    .map(e => e.name).sort().reverse();
}

const manifestSha = dir => { try { return sha(path.join(dir, 'manifest.json')); } catch { return null; } };

const currentId = lkgDir => { try { return JSON.parse(fs.readFileSync(path.join(lkgDir, 'current.json'), 'utf8')).id; } catch { return null; } };

// previous - the id of the version before the live one, null when there is none.
// current.json names the snapshot of the LIVE lists (every update takes it right
// after going live), so the way back starts at the next older one that differs.
// Without a snapshot of the live lists: the newest that differs from them.
function previous(lkgDir, liveDir) {
  const live = manifestSha(liveDir);
  const isLive = id => live !== null && manifestSha(path.join(lkgDir, id, 'lists')) === live;
  const ids = list(lkgDir), cur = currentId(lkgDir);
  const at = ids.includes(cur) && isLive(cur) ? ids.indexOf(cur) : ids.findIndex(isLive);
  return ids.slice(at + 1).find(id => !isLive(id)) ?? null;
}

// Lists that did not change since the newest snapshot get no second one: a Pi
// updates every 6 hours, and ten copies of one version would push out every
// older one. A snapshot with a note (setup, before a rollback) is always taken.
// `protect` lists ids that pruning must not touch.
function snapshot(liveDir, lkgDir, { dbFile, keep = 5, note, protect = [] } = {}) {
  const manifest = JSON.parse(fs.readFileSync(path.join(liveDir, 'manifest.json'), 'utf8'));
  const db = dbFile && fs.existsSync(dbFile) ? sha(dbFile) : null;
  const [newest] = list(lkgDir);
  if (newest && !note) {
    const f = path.join(lkgDir, newest, 'domains.json');
    if (manifestSha(path.join(lkgDir, newest, 'lists')) === manifestSha(liveDir) && db === (fs.existsSync(f) ? sha(f) : null)) {
      fs.writeFileSync(path.join(lkgDir, 'current.json'), JSON.stringify({ id: newest }) + '\n');
      return newest;
    }
  }
  // milliseconds, and a counter if two snapshots fall in the same one
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('.', '');
  fs.mkdirSync(lkgDir, { recursive: true });
  let id = `${stamp}-${manifest.generated}-${String(manifest.domains)}`, n = 1;
  while (fs.existsSync(path.join(lkgDir, id))) id = `${stamp}-${manifest.generated}-${manifest.domains}-${++n}`;
  const dst = path.join(lkgDir, id);
  const tmp = `${dst}.tmp`;
  fs.rmSync(tmp, { recursive: true, force: true });
  copyDir(liveDir, path.join(tmp, 'lists'));
  if (db) fs.copyFileSync(dbFile, path.join(tmp, 'domains.json'));
  fs.writeFileSync(path.join(tmp, 'snapshot.json'), JSON.stringify({ id, domains: manifest.domains, generated: manifest.generated, manifest_sha256: sha(path.join(liveDir, 'manifest.json')), note: note || null }, null, 1) + '\n');
  fs.renameSync(tmp, dst);
  fs.writeFileSync(path.join(lkgDir, 'current.json'), JSON.stringify({ id }) + '\n');
  for (const old of list(lkgDir).slice(keep)) if (!protect.includes(old)) fs.rmSync(path.join(lkgDir, old), { recursive: true, force: true });
  return id;
}

// restore - the directory of snapshot `id` (default: the current one), checked
// against its own manifest first. Throws when the snapshot is damaged.
function restore(lkgDir, id) {
  if (!id) id = currentId(lkgDir) ?? list(lkgDir)[0];
  if (!id) throw new Error(`no snapshot in ${lkgDir}`);
  const dir = path.join(lkgDir, id);
  const lists = path.join(dir, 'lists');
  const manifest = JSON.parse(fs.readFileSync(path.join(lists, 'manifest.json'), 'utf8'));
  for (const [rel, info] of Object.entries(manifest.files))
    if (!fs.existsSync(path.join(lists, rel)) || sha(path.join(lists, rel)) !== info.sha256)
      throw new Error(`snapshot ${id} is damaged: ${rel}`);
  return { id, dir, lists, db: fs.existsSync(path.join(dir, 'domains.json')) ? path.join(dir, 'domains.json') : null };
}

module.exports = { copyDir, swap, snapshot, previous, restore, list, sha };
