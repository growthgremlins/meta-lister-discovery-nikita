// The pinned harness: `.claude/`, `CLAUDE.md`, `AGENTS.md` and `scripts/dev/devflow-lib.mjs` (the claim and queue
// logic the runner imports) of one commit of the base branch, extracted with `git archive` into
// <state dir>/pinned/<sha>/. Reviewer and qa sessions run there (agent definitions, hooks and CLAUDE.md that the branch
// under review cannot change), and `start` runs the supervisor's own code from there. A pinned folder is written once
// (complete when it has .pinned.json) and never updated: a later base commit gets a folder of its own.
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const HARNESS_PATHS = ['.claude', 'CLAUDE.md', 'AGENTS.md', 'scripts/dev/devflow-lib.mjs'];
const MARKER = '.pinned.json';

export const pinnedRoot = (stateDir) => path.join(stateDir, 'pinned');
export const isPinned = (dir) => existsSync(path.join(dir, MARKER));

/** Pins the harness of commit `sha` (full sha) of `repo`; returns the folder. Reuses a complete earlier pin. */
export function pinTree(repo, sha, stateDir) {
  if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(String(sha))) throw new Error(`pinTree needs a full commit sha, got ${sha}`);
  const dir = path.join(pinnedRoot(stateDir), sha);
  if (isPinned(dir)) return dir;
  const ls = spawnSync('git', ['ls-tree', '--name-only', sha, '--', ...HARNESS_PATHS], { cwd: repo, encoding: 'utf8', windowsHide: true });
  if (ls.status !== 0) throw new Error(`git ls-tree ${sha} failed: ${ls.stderr || ls.error?.message}`);
  const present = ls.stdout.split('\n').map((s) => s.trim()).filter(Boolean);
  const tmp = `${dir}.tmp-${process.pid}-${Date.now()}`;
  mkdirSync(tmp, { recursive: true });
  try {
    let files = 0;
    if (present.length) {
      const a = spawnSync('git', ['archive', '--format=tar', sha, '--', ...present], { cwd: repo, windowsHide: true, maxBuffer: 512 * 1024 * 1024 });
      if (a.status !== 0) throw new Error(`git archive ${sha} failed: ${String(a.stderr || a.error?.message)}`);
      files = extractTar(a.stdout, tmp);
    }
    writeFileSync(path.join(tmp, MARKER), `${JSON.stringify({ sha, paths: present, files, at: new Date().toISOString() }, null, 2)}\n`);
    if (isPinned(dir)) { rmSync(tmp, { recursive: true, force: true }); return dir; } // pinned by another process meanwhile
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true }); // an attempt that never completed
    renameSync(tmp, dir);
  } catch (err) {
    rmSync(tmp, { recursive: true, force: true });
    if (isPinned(dir)) return dir;
    throw err;
  }
  return dir;
}

const cstr = (b) => b.toString('utf8').replace(/\0[\s\S]*$/, '');

function paxRecords(body) {
  const out = {};
  for (let i = 0; i < body.length;) {
    const sp = body.indexOf(0x20, i);
    const len = sp > i ? Number(body.subarray(i, sp).toString('ascii')) : 0;
    if (!len) break;
    const rec = body.subarray(sp + 1, i + len - 1).toString('utf8'); // "key=value", without the trailing newline
    const eq = rec.indexOf('=');
    if (eq > 0) out[rec.slice(0, eq)] = rec.slice(eq + 1);
    i += len;
  }
  return out;
}

/**
 * Extracts a tar archive as `git archive --format=tar` writes it (ustar, with the prefix field and pax headers for long
 * names) into dest; returns the number of files written. Refuses absolute paths and `..`; skips symlinks and specials.
 */
export function extractTar(buf, dest) {
  let files = 0;
  let pax = null;
  let longName = null;
  for (let off = 0; off + 512 <= buf.length;) {
    const h = buf.subarray(off, off + 512);
    if (h.every((b) => b === 0)) break;
    const size = parseInt(cstr(h.subarray(124, 136)).trim() || '0', 8);
    const type = String.fromCharCode(h[156] || 0x30);
    const body = buf.subarray(off + 512, off + 512 + size);
    off += 512 + Math.ceil(size / 512) * 512;
    if (type === 'g') continue; // pax global header (git: the commit id)
    if (type === 'x') { pax = paxRecords(body); continue; }
    if (type === 'L') { longName = cstr(body); continue; }
    const prefix = cstr(h.subarray(345, 500));
    const base = cstr(h.subarray(0, 100));
    const name = String(pax?.path ?? longName ?? (prefix ? `${prefix}/${base}` : base)).replace(/\\/g, '/').replace(/\/+$/, '');
    pax = null;
    longName = null;
    if (!name || name.startsWith('/') || /^[a-z]:/i.test(name) || name.split('/').includes('..')) {
      throw new Error(`refused an unsafe path in the archive: ${name}`);
    }
    const target = path.join(dest, ...name.split('/'));
    if (type === '5') { mkdirSync(target, { recursive: true }); continue; }
    if (type !== '0' && type !== '7') continue; // symlinks, links, devices: not pinned
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, body);
    if (process.platform !== 'win32') {
      try { chmodSync(target, parseInt(cstr(h.subarray(100, 108)).trim() || '644', 8) & 0o755); } catch { /* keep the default mode */ }
    }
    files++;
  }
  return files;
}
