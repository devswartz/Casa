/*
 * A repository's worktrees and branches read from git's own files, without
 * starting git (README "Process spawn load"). Always read fresh, so there is
 * nothing to go stale. Anything unusual (a submodule, a bare repository,
 * core.worktree, reftable, an unreadable file) gives null, and the caller asks
 * git itself: these functions never guess.
 */
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

const read = (f) => readFileSync(f, 'utf8').replace(/[\r\n]+$/, '');
const slashes = (p) => (process.platform === 'win32' ? p.replace(/\\/g, '/') : p);   // as git prints them

/** The branch a HEAD file names; null when detached. Throws on anything else. */
function headBranch(gitDir) {
  const head = read(join(gitDir, 'HEAD')).trim();
  const m = /^ref:\s*refs\/heads\/(.+)$/.exec(head);
  if (m) return m[1];
  if (/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(head)) return null;
  throw new Error('unusual HEAD');
}

/** { top, gitDir, common } of the checkout holding `dir` (searched upwards, as git does), or null. */
export function findRepo(dir) {
  try {
    let top = realpathSync(resolve(dir));
    while (!existsSync(join(top, '.git'))) {
      const up = dirname(top);
      if (up === top) return null;
      top = up;
    }
    const dot = join(top, '.git');
    let gitDir = dot;
    let common = dot;
    if (statSync(dot).isFile()) {
      const m = /^gitdir: (.+)$/.exec(read(dot));
      if (!m) return null;
      gitDir = resolve(top, m[1]);
      common = resolve(gitDir, read(join(gitDir, 'commondir')));   // a submodule has none: null
      if (dirname(gitDir) !== join(common, 'worktrees')) return null;
    }
    if (basename(common) !== '.git' || existsSync(join(common, 'reftable'))) return null;
    for (const f of ['config', 'config.worktree']) {
      let text = '';
      try { text = read(join(common, f)); } catch (e) { if (f === 'config' || e.code !== 'ENOENT') return null; }
      if (/^\s*worktree\s*=/im.test(text) || /^\s*bare\s*(=\s*(true|yes|on|1)\s*)?$/im.test(text) || /^\s*\[include/im.test(text)) return null;
    }
    headBranch(gitDir);
    return { top, gitDir, common };
  } catch { return null; }
}

/** Is there any .git in this folder or above it? */
export function insideGit(dir) {
  for (let d = resolve(dir); ; d = dirname(d)) {
    if (existsSync(join(d, '.git'))) return true;
    if (dirname(d) === d) return false;
  }
}

/** What `git worktree list --porcelain` says, as [{ path, branch }], the main checkout first; null = ask git. */
export function worktreesFromFiles(dir) {
  const repo = findRepo(dir);
  if (!repo) return null;
  try {
    const out = [{ path: slashes(realpathSync(dirname(repo.common))), branch: headBranch(repo.common) }];
    const admin = join(repo.common, 'worktrees');
    let names = [];
    try { names = readdirSync(admin); } catch (e) { if (e.code !== 'ENOENT') return null; }
    for (const n of names) {
      const d = join(admin, n);
      const back = read(join(d, 'gitdir')).trim();
      if (!/[\\/]\.git$/.test(back)) return null;
      const path = isAbsolute(back) ? back : resolve(d, back);
      out.push({ path: slashes(dirname(path)), branch: headBranch(d) });
    }
    return out;
  } catch { return null; }
}

/** The absolute git dir of a checkout's own top directory, or null = ask git. */
export function gitDirOf(dir) {
  const r = findRepo(dir);
  return r?.gitDir ?? null;
}

/** The commit a branch ("refs/heads/x") points at: its own file, then packed-refs. null when there is none; throws on anything unusual. */
function refCommit(common, ref) {
  let v = null;
  try { v = read(join(common, ref)).trim(); } catch (e) { if (!['ENOENT', 'EISDIR', 'ENOTDIR'].includes(e.code)) throw e; }
  if (v == null) {
    let packed = '';
    try { packed = read(join(common, 'packed-refs')); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    v = packed.split(/\r?\n/).find((l) => l.endsWith(` ${ref}`))?.split(' ')[0] ?? null;
  }
  if (v != null && !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(v)) throw new Error('unusual ref');
  return v;
}

/** The commit a branch of this repository points at; null when it does not exist; its full ref name when only git can say (a symbolic ref). */
export function branchCommit(common, branch) {
  try { return refCommit(common, `refs/heads/${branch}`); } catch { return `refs/heads/${branch}`; }
}

/**
 * Why a worktree is locked (`git worktree lock [--reason ...]`): git's own
 * "locked" file, which holds the reason. null when it is not locked.
 */
export function worktreeLock(dir) {
  let file;
  try { file = join(resolve(dir, /^gitdir: (.+)$/.exec(read(join(dir, '.git')))[1]), 'locked'); } catch { return null; }   // not a linked worktree
  if (!existsSync(file)) return null;
  try { return read(file).trim() || 'no reason given'; } catch (e) { return `its reason is unreadable: ${e.code ?? e.message}`; }
}

/**
 * What a folder that should be a linked worktree is, from git's files:
 *   { broken: why }              git cannot work in it as a worktree: no .git of its own,
 *                                or one naming a git dir that no longer exists
 *   { gitDir, common, tip }      a linked worktree and the commit it is at
 *   null                         anything else (a main checkout, unusual, unreadable): ask git
 */
export function linkedWorktree(dir) {
  try {
    const dot = join(dir, '.git');
    let st;
    try { st = statSync(dot); } catch (e) { return e.code === 'ENOENT' && statSync(dir).isDirectory() ? { broken: 'it has no .git' } : null; }
    if (!st.isFile()) return null;
    const m = /^gitdir: (.+)$/.exec(read(dot));
    if (!m) return null;
    const target = resolve(dir, m[1]);
    try { statSync(target); } catch (e) { return e.code === 'ENOENT' ? { broken: `its git dir ${target} no longer exists` } : null; }
    const repo = findRepo(dir);
    if (!repo || repo.gitDir === repo.common) return null;
    const branch = headBranch(repo.gitDir);
    const tip = branch ? refCommit(repo.common, `refs/heads/${branch}`) : read(join(repo.gitDir, 'HEAD')).trim();
    return tip ? { gitDir: repo.gitDir, common: repo.common, tip } : null;
  } catch { return null; }
}
