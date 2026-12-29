/*
 * Disk hygiene for worker worktrees (incident 2026-12-09: the Work PC's C:
 * drive reached 0 bytes free; every finished worker's worktree kept GBs of
 * Rust target/, node_modules and .NET bin/obj, hundreds of GB across projects).
 *
 * Three parts, one rule: NEVER LOSE WORK.
 *
 *   release   a finished or stopped worker's worktree. Its HEAD is pushed (a
 *             remote-tracking branch contains it) or merged (into its target
 *             or the project's main) AND nothing is uncommitted, untracked
 *             (non-ignored), mid-rebase/merge or locked: the worktree is
 *             removed (`git worktree remove`, never --force) and its branch is
 *             kept or deleted by the existing rule (Worktrees.cleanup).
 *             Otherwise the worktree is KEPT and only BUILD OUTPUTS git
 *             ignores are deleted: `git clean -fdX` restricted to known
 *             build-output directory names (BUILD_DIRS; bin/ and obj/ only
 *             beside a .NET project file; .deps/ only when it is a runner's
 *             dependency store, i.e. beside src/deps.mjs). Source and
 *             non-ignored files are never touched, and the main checkout never
 *             is.
 *   Janitor   at runner start and hourly: every worktree under the runner's
 *             worktree root that belongs to a finished worker (or to no known
 *             session) gets `release`. Skipped: anything a live session uses,
 *             and anything touched in the last 30 min unless the disk is low
 *             (aggressive). Never, aggressive or not: one a session is
 *             starting in, or whose worker was messaged or resumed in the last
 *             GRACE_MS (10 min); one locked with `git worktree lock`; one
 *             where a process runs that its worker did not start. Each worktree is decided and released under
 *             its lock (WorktreeLocks, shared with the team's launches), so a
 *             release and a launch never overlap. A kept (dirty/unmerged)
 *             worktree's build outputs go only after 6 h idle (at once when
 *             aggressive). An orphan is removed only when clean and
 *             pushed/merged; otherwise it is left alone and reported (aggressive:
 *             its build outputs are cleaned). Also: cleanup workers' scratch
 *             dirs, the runner's own old temp entries (sweepTmp), and a size
 *             report (per project, biggest worktrees) for the runner's hello.
 *   DiskGuard free space on the volume(s) holding the worktree root and the
 *             runner's data. Below `need` (default max(20 GB, 8% of the
 *             volume); CASA_RUNNER_MIN_FREE_GB) new sessions and workers are
 *             refused with a message the manager reads verbatim; below
 *             `critical` (5 GB) every live manager is warned once. A cleanup
 *             worker is exempt down to a hard floor (2 GB). Alerts (soft
 *             ~30 GB, and the gate) trip once and re-arm after recovery. A failed
 *             measurement is a visible warning, never a silent pass.
 *
 * Modes (config "janitor", env CASA_RUNNER_JANITOR=off|dry|on, default on):
 * `dry` measures and reports what would go, deleting nothing; `off` adds
 * nothing to the existing stop/merge cleanup and never scans.
 */
import { execFile } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { lstat, readdir, rm, stat, statfs } from 'node:fs/promises';
import { dirname, isAbsolute, join, parse, resolve, sep } from 'node:path';
import { STORE } from './deps.mjs';
import { branchCommit, gitDirOf, linkedWorktree, worktreeLock, worktreesFromFiles } from './repofiles.mjs';
import { leftoverOf, samePath, WorktreeLocks } from './worktree.mjs';

export const GB = 1024 ** 3;
/** Ignored directories that are build output by name, wherever they sit in a worktree. */
export const BUILD_DIRS = Object.freeze(['target', 'node_modules', 'dist', 'build', '.next', '.nuxt', '.svelte-kit', '__pycache__', '.venv', 'venv', '.gradle', '.turbo', '.cache']);
/** Build output only beside a .NET project file (a bin/ elsewhere may be scripts). */
export const DOTNET_DIRS = Object.freeze(['bin', 'obj']);
const DOTNET_PROJ = /\.(cs|fs|vb)proj$/i;
/**
 * The runner's dependency store (src/deps.mjs): build output only beside that
 * file, a .deps elsewhere is someone else's. The node_modules link into it is
 * left dangling; `deps.mjs ensure` rebuilds and repoints it.
 */
const isDepsStore = (parent, name) => name === STORE && existsSync(join(parent, 'src', 'deps.mjs'));
/** A worktree touched more recently than this is left alone unless the disk is low. */
export const RECENT_MS = 24 * 3_600_000; // the old janitor's window; kept for importers
/**
 * A worktree whose worker was messaged or resumed (or any session launched
 * in it) this recently is never released, aggressive or not: a manager's
 * message_worker or a resume may be on its way into it (Work PC 2026-12-09).
 */
export const GRACE_MS = 10 * 60_000;
/** The janitor's period (CASA_RUNNER_JANITOR_EVERY_MIN, default hourly). */
export const JANITOR_EVERY_MS = 60 * 60_000;
/**
 * A finished worker's (or orphan's) worktree that is clean and pushed/merged
 * is released once nothing touched it for this long (CASA_RUNNER_RELEASE_AFTER_MIN).
 */
export const RELEASE_AFTER_MS = 30 * 60_000;
/**
 * A finished worker's worktree that must be KEPT (dirty, unmerged) loses its
 * build outputs once untouched this long (CASA_RUNNER_BUILD_CLEAN_HOURS).
 * Its turn-end hygiene usually cleaned them already; this catches the rest.
 */
export const BUILD_CLEAN_AFTER_MS = 6 * 3_600_000;
/** Below this, even a cleanup worker is refused (CASA_RUNNER_CLEANUP_MIN_FREE_GB). */
export const DEFAULT_CLEANUP_FLOOR_GB = 2;
/** Devon is pushed early at max(this, 1.5 x the gate) free (CASA_RUNNER_DISK_WARN_GB). */
export const DEFAULT_WARN_GB = 30;
/** A tripped disk alert re-arms only once free space is this far above its threshold (no flapping pushes). */
export const REARM_BYTES = 1024 ** 3;
/** The runner's own temp entries (os.tmpdir()) the janitor sweeps; CASA_RUNNER_TMP_PREFIXES adds more. */
export const TMP_PREFIXES = Object.freeze(['casa-init-']);
/** ... once untouched this long (CASA_RUNNER_TMP_MAX_AGE_HOURS). */
export const TMP_MAX_AGE_MS = 6 * 3_600_000;
/** Cleanup workers' scratch directories live under <worktree root>/CLEANUP_DIR/<id> (no worktree, no branch). */
export const CLEANUP_DIR = '.cleanup';
export const JANITOR_START_DELAY_MS = 2 * 60_000;
export const DISK_TICK_MS = 5 * 60_000;
/** Low disk triggers an aggressive janitor at most this often. */
export const AGGRESSIVE_GAP_MS = 15 * 60_000;
export const DEFAULT_MIN_FREE_GB = 20;
export const DEFAULT_MIN_FREE_PCT = 8;
export const DEFAULT_CRITICAL_GB = 5;
/** States in which a worker is finished (nothing will run in its worktree unless its manager messages it). */
export const FINISHED = Object.freeze(['done', 'failed', 'stopped', 'merged', 'rotated', 'lost']);
const IN_PROGRESS = ['MERGE_HEAD', 'rebase-merge', 'rebase-apply', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_LOG'];

/**
 * The janitor asks git again about a worktree it found dirty, or without build
 * outputs, at least this often even when nothing it can see from the files
 * changed. A remembered answer only ever means "keep"; see Janitor.keepWhy.
 */
export const RECHECK_MS = 24 * 3_600_000;
/** Commits per `git rev-list` (a Windows command line holds about 32,000 characters). */
const TIPS_PER_CALL = 300;
/** Left-over folders compared with their commit per janitor pass (a few git processes each); the rest wait for the next one. */
const LEFTOVERS_PER_PASS = 20;

/** "30 min", "6 h". */
export function fmtDur(ms) {
  return ms >= 3_600_000 && ms % 3_600_000 === 0 ? `${ms / 3_600_000} h` : `${Math.round(ms / 60_000)} min`;
}

/** "3.2 GB" (one decimal under 100 GB; under 0.1 GB in MB, so a small clean does not read "0.0 GB"). */
export function fmtGB(bytes) {
  const b = Math.max(0, Number(bytes) || 0);
  if (b < 0.1 * GB) return `${Math.round(b / 1024 ** 2)} MB`;
  const g = b / GB;
  return `${g >= 100 ? Math.round(g) : g.toFixed(1)} GB`;
}

/**
 * A non-negative number from env `name` (in `unit`s, multiplied by `mult`), else `dflt`.
 * A value that is not one is a warning, never a silent default.
 */
export function envNum(env, name, dflt, mult = 1, warn = () => {}) {
  const e = env?.[name];
  if (e == null || String(e).trim() === '') return dflt;
  const n = Number(e);
  if (Number.isFinite(n) && n >= 0) return n * mult;
  warn(`${name}=${e} is not a non-negative number; using the default`);
  return dflt;
}

/** The janitor's timing from env (see the constants above). */
export function hygieneTiming(env = {}, warn = () => {}) {
  return {
    everyMs: envNum(env, 'CASA_RUNNER_JANITOR_EVERY_MIN', JANITOR_EVERY_MS, 60_000, warn) || JANITOR_EVERY_MS,
    releaseAfterMs: envNum(env, 'CASA_RUNNER_RELEASE_AFTER_MIN', RELEASE_AFTER_MS, 60_000, warn),
    buildCleanAfterMs: envNum(env, 'CASA_RUNNER_BUILD_CLEAN_HOURS', BUILD_CLEAN_AFTER_MS, 3_600_000, warn),
    tmpMaxAgeMs: envNum(env, 'CASA_RUNNER_TMP_MAX_AGE_HOURS', TMP_MAX_AGE_MS, 3_600_000, warn),
    tmpPrefixes: [...new Set([...TMP_PREFIXES, ...String(env.CASA_RUNNER_TMP_PREFIXES ?? '').split(',').map((x) => x.trim()).filter((x) => x.length >= 4 && !/[\\/]/.test(x))])],
  };
}

/**
 * The runner's own temp entries: names starting with one of `prefixes` in
 * `dir` (os.tmpdir()), owned by this user, untouched for `maxAgeMs`. Nothing
 * else in the shared temp dir is touched; `others` reports the biggest
 * foreign entries so a full /tmp can be explained, never cleaned.
 */
export async function sweepTmp({ dir, prefixes = TMP_PREFIXES, maxAgeMs = TMP_MAX_AGE_MS, now = Date.now(), dry = false, uid = process.getuid?.() ?? null, log = () => {} } = {}) {
  const out = { dir, removed: 0, freed: 0, would: 0, kept: 0, errors: [] };
  let names = [];
  try { names = await readdir(dir); } catch (e) { out.errors.push(`${dir}: ${e.code ?? e.message}`); return out; }
  for (const name of names) {
    if (!prefixes.some((p) => name.startsWith(p))) continue;
    const p = join(dir, name);
    let s;
    try { s = await lstat(p); } catch { continue; }
    if (uid != null && s.uid !== uid) { out.kept += 1; continue; }
    if (now - s.mtimeMs < maxAgeMs) { out.kept += 1; continue; }
    const size = s.isDirectory() ? await dirSize(p) : s.size;
    if (dry) { out.would += size; out.removed += 1; continue; }
    try { await rm(p, { recursive: true, force: true }); out.removed += 1; out.freed += size; } catch (e) { out.errors.push(`${name}: ${e.code ?? e.message}`); }
  }
  if (out.removed && !dry) log(`hygiene: removed ${out.removed} old runner temp entr${out.removed === 1 ? 'y' : 'ies'} from ${dir} (${fmtGB(out.freed)})`);
  return out;
}

/** The janitor mode: env CASA_RUNNER_JANITOR, then config, then on. An unknown value is a warning and means on. */
export function janitorMode(env = {}, config = {}, warn = () => {}) {
  for (const [v, from] of [[env.CASA_RUNNER_JANITOR, 'CASA_RUNNER_JANITOR'], [config.janitor, 'config "janitor"']]) {
    if (v == null || v === '') continue;
    const m = String(v).trim().toLowerCase();
    if (['off', 'dry', 'on'].includes(m)) return m;
    warn(`${from}=${v} is not off|dry|on; using on`);
    return 'on';
  }
  return 'on';
}

/**
 * Bytes under a path: files' sizes, never following symlinks or junctions
 * (node_modules/.bin, pnpm stores). A path that vanished counts 0.
 */
export async function dirSize(path, { limit = 32 } = {}) {
  let total = 0;
  const queue = [path];
  let active = 0;
  return new Promise((done) => {
    const next = () => {
      while (active < limit && queue.length) {
        const p = queue.pop();
        active += 1;
        (async () => {
          try {
            const s = await lstat(p);
            if (s.isSymbolicLink()) return;
            if (s.isDirectory()) { for (const e of await readdir(p)) queue.push(join(p, e)); }
            else total += s.size;
          } catch { /* gone or unreadable: not counted */ }
        })().finally(() => { active -= 1; if (!active && !queue.length) done(total); else next(); });
      }
    };
    next();
    if (!active) done(total);
  });
}

function run(cmd, args, opts = {}) {
  return new Promise((res) => {
    execFile(cmd, args, { timeout: 30_000, windowsHide: true, ...opts }, (err, stdout, stderr) => res({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), error: err }));
  });
}

/** The nearest existing directory at or above `p`. */
function existing(p) {
  let cur = resolve(p);
  while (!existsSync(cur)) { const up = dirname(cur); if (up === cur) break; cur = up; }
  return cur;
}

/**
 * Free and total bytes for the volume holding `path`: fs.statfs, then the
 * platform's own tool (PowerShell DriveInfo on Windows, `df -Pk` elsewhere).
 * Throws with every reason when nothing can measure it.
 */
export async function measureFree(path, { statfsFn = statfs, exec = run, platform = process.platform } = {}) {
  const at = existing(path);
  const why = [];
  try {
    const s = await statfsFn(at);
    // free = what a non-root user can write (df "Avail"); root's reserved blocks are reported apart, never counted.
    const free = Number(s.bavail) * Number(s.bsize);
    const total = Number(s.blocks) * Number(s.bsize);
    const reserved = Math.max(0, (Number(s.bfree) - Number(s.bavail)) * Number(s.bsize)) || 0;
    if (Number.isFinite(free) && Number.isFinite(total) && total > 0) return { free, total, reserved, how: 'statfs' };
    why.push('statfs: no usable numbers');
  } catch (e) { why.push(`statfs: ${e.code ?? e.message}`); }
  if (platform === 'win32') {
    const root = parse(at).root || at;
    const ps = `$d=[System.IO.DriveInfo]::new('${root.replace(/'/g, "''")}'); "$($d.AvailableFreeSpace) $($d.TotalSize)"`;
    const r = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps]);
    const m = /(\d+)\s+(\d+)/.exec(r.stdout);
    if (r.code === 0 && m && Number(m[2]) > 0) return { free: Number(m[1]), total: Number(m[2]), reserved: 0, how: 'powershell' };
    why.push(`powershell: ${(r.stderr || r.stdout || r.error?.message || `exit ${r.code}`).trim().slice(0, 160)}`);
  } else {
    const r = await exec('df', ['-Pk', at]);
    const f = r.stdout.trim().split('\n')[1]?.trim().split(/\s+/) ?? [];
    if (r.code === 0 && Number(f[1]) > 0 && Number.isFinite(Number(f[3]))) return { free: Number(f[3]) * 1024, total: Number(f[1]) * 1024, reserved: Math.max(0, (Number(f[1]) - Number(f[2]) - Number(f[3])) * 1024) || 0, how: 'df' };
    why.push(`df: ${(r.stderr || r.error?.message || `exit ${r.code}`).trim().slice(0, 160)}`);
  }
  throw new Error(`could not measure free space at ${at} (${why.join('; ')})`);
}

// ------------------------------------------------------------ worktrees ---

/**
 * What a worktree holds that removal could lose, and whether its HEAD is safe
 * elsewhere. Throws when `dir` is not a git worktree.
 */
export async function inspect(wt, dir, { targets = [] } = {}) {
  const rp = await wt.g(dir, 'rev-parse', '--show-toplevel', '--absolute-git-dir', 'HEAD');
  if (rp.code !== 0) throw new Error(`not a git worktree: ${(rp.stderr || rp.stdout).trim().slice(0, 200)}`);
  const [toplevel, gitDir, tip] = rp.stdout.trim().split('\n').map((s) => s.trim());
  const listed = await wt.list(dir);
  const main = listed[0]?.path ?? null;
  // Only a linked worktree's git dir is <repo>/worktrees/<id>. Paths alone may spell one
  // folder two ways on Windows (a mapped drive, an 8.3 name): then the main checkout would pass as linked.
  const isMain = (!!main && samePath(main, toplevel)) || !/[\\/]worktrees[\\/][^\\/]+$/.test(gitDir);
  const dirty = await wt.dirtyAll(dir);
  const busy = IN_PROGRESS.find((f) => existsSync(join(gitDir, f))) ?? null;
  const locked = existsSync(join(gitDir, 'locked'));
  const remotes = await wt.g(dir, 'for-each-ref', '--contains', tip, '--format=%(refname:short)', 'refs/remotes');
  const pushed = remotes.code === 0 ? remotes.stdout.split('\n').map((s) => s.trim()).filter((s) => s && !s.endsWith('/HEAD')) : [];
  let merged = null;
  const cands = [...new Set([...targets.filter(Boolean), listed[0]?.branch, 'main', 'master'].filter(Boolean))];
  for (const b of cands) {
    // A branch that does not exist is a non-zero exit too: not merged there.
    if ((await wt.g(dir, 'merge-base', '--is-ancestor', tip, `refs/heads/${b}`)).code === 0) { merged = b; break; }
  }
  return { toplevel, gitDir, tip, main, isMain, dirty, busy, locked, pushed, merged };
}

/**
 * Directories in a worktree named like build output, found without git. None
 * means `git clean` would find none either. Not searched: .git, links, and the
 * inside of a match. null when a folder cannot be read: ask git.
 */
async function buildCandidates(dir) {
  const out = [];
  const queue = [''];
  while (queue.length) {
    const rel = queue.pop();
    let entries;
    try { entries = await readdir(join(dir, rel), { withFileTypes: true }); } catch { return null; }
    const dotnet = entries.some((e) => DOTNET_PROJ.test(e.name));
    for (const e of entries) {
      if (!e.isDirectory() || e.name === '.git') continue;
      const p = rel ? `${rel}/${e.name}` : e.name;
      if (BUILD_DIRS.includes(e.name) || isDepsStore(join(dir, rel), e.name) || (dotnet && DOTNET_DIRS.includes(e.name.toLowerCase()))) out.push(p); else queue.push(p);
    }
  }
  return out.sort();
}

/** A file's size and times as text ("-" when absent): differs whenever it was written. */
function stamp(path) {
  try { const s = lstatSync(path); return `${s.mode} ${s.size} ${s.mtimeMs} ${s.ctimeMs}`; } catch (e) { return e.code === 'ENOENT' ? '-' : `? ${Math.random()}`; }
}

/** Changes with every commit, checkout or `git add` in the worktree, and with its ignore rules in .git/info. */
const gitStamp = (st) => [st.tip, stamp(join(st.gitDir, 'index')), stamp(join(st.common, 'info', 'exclude')), stamp(join(st.common, 'config'))].join('|');

/**
 * Ignored build-output directories in a worktree, as git-relative paths ("web/node_modules/").
 * `memo` (the janitor's, one per worktree): remembers that git found none of
 * the present candidates ignored (a tracked dist/), so git is not asked again
 * until they or the checkout change.
 */
export async function buildOutputs(wt, dir, { memo = null } = {}) {
  const cands = await buildCandidates(dir);
  if (cands && !cands.length) return [];
  const st = memo && cands ? linkedWorktree(dir) : null;
  const sig = st?.tip ? JSON.stringify([gitStamp(st), cands]) : null;
  if (sig && memo.sig === sig && Date.now() - memo.at < RECHECK_MS) return [];
  const r = await wt.g(dir, '-c', 'core.quotePath=false', 'clean', '-ndX');
  if (r.code !== 0) throw new Error(`git clean -n failed: ${(r.stderr || r.stdout).trim().slice(0, 200)}`);
  const out = [];
  for (const line of r.stdout.split('\n')) {
    const m = /^Would remove (.+\/)$/.exec(line.trim());
    if (!m || m[1].startsWith('"')) continue;
    const rel = m[1];
    const parts = rel.slice(0, -1).split('/');
    const name = parts.at(-1);
    if (parts.some((p) => p === '..' || p === '.git') || isAbsolute(rel)) continue;
    if (BUILD_DIRS.includes(name) || isDepsStore(join(dir, ...parts.slice(0, -1)), name)) { out.push(rel); continue; }
    if (DOTNET_DIRS.includes(name.toLowerCase())) {
      try { if (readdirSync(join(dir, ...parts.slice(0, -1))).some((f) => DOTNET_PROJ.test(f))) out.push(rel); } catch { /* parent unreadable */ }
    }
  }
  if (memo) { memo.sig = out.length ? null : sig; memo.at = Date.now(); }
  return out;
}

/** Deletes the given ignored build-output paths with `git clean -fdX` (ignored files only), measured. */
export async function cleanBuildOutputs(wt, dir, { dry = false, memo = null } = {}) {
  const paths = await buildOutputs(wt, dir, { memo });
  let before = 0;
  for (const p of paths) before += await dirSize(join(dir, p));
  if (dry || !paths.length) return { paths, freed: 0, would: dry ? before : 0, errors: [] };
  const errors = [];
  for (let i = 0; i < paths.length; i += 50) {
    const r = await wt.g(dir, '-c', 'core.longpaths=true', '--literal-pathspecs', 'clean', '-fdX', '--', ...paths.slice(i, i + 50));
    if (r.code !== 0) errors.push((r.stderr || r.stdout).trim().slice(0, 300));
  }
  let after = 0;
  for (const p of paths) after += await dirSize(join(dir, p));
  return { paths, freed: Math.max(0, before - after), would: 0, errors };
}

/** Why a worktree must be kept, from what `inspect` (or part of it) found; null when nothing on it can be lost. */
function keepReason({ dirty = [], busy = null, locked = false, pushed = [], merged = null }) {
  return dirty.length ? `dirty: ${dirty.length} uncommitted/untracked file(s)`
    : busy ? `a ${busy} is in progress`
      : locked ? 'locked (git worktree lock)'
        : !pushed.length && !merged ? 'unpushed: its commits are on no remote branch and not merged'
          : null;
}

/**
 * Release one worktree (see the file header). `cleanup`, when given, is the
 * caller's own Worktrees.cleanup (stop_worker / merge_worker): it runs first,
 * and only if the worktree is still there does release decide anything.
 *
 * `keep`: why the caller already knows it must be kept (the janitor); then
 * nothing is inspected and it is never removed, only its build outputs go.
 *
 * Returns { action: 'removed'|'cleaned'|'kept'|'skipped', why, freed, would,
 *           dry, branch, cleanup, text }.
 */
export async function releaseWorktree(wt, { dir, branch = null, targets = [], top = null, cleanup = null, reap = null, dry = false, cleanBuild = true, info = null, keep = null, memo = null, log = () => {} }) {
  const result = (r) => ({ dir, freed: 0, would: 0, dry, ...r });
  // Gone as a worktree, though files that could not be deleted may be left in c.left.
  const released = async (size, c, notes = []) => {
    const freed = Math.max(0, size - (c?.left ? await dirSize(c.left) : 0));
    const more = c?.left ? [`not all of its files could be deleted, the rest is in ${c.left}`] : notes;
    return result({ action: 'removed', freed, cleanup: c, ...(c?.left ? { left: c.left } : {}), text: `worktree released: freed ${fmtGB(freed)}${more.length ? ` (${more.join('; ')})` : ''}` });
  };
  // Kill what the worker left running in it first (src/procguard.mjs): dev
  // servers and test runners eat CPU and, on Windows, hold files open so the
  // removal below would fail. Even in a dry run: that is about CPU, not disk.
  if (reap) { try { await reap(); } catch (e) { log(`hygiene: reap before release of ${dir} failed: ${e.message}`); } }
  if (!existsSync(dir)) return result({ action: 'removed', why: 'already gone', text: 'worktree already removed' });
  // Locked = in use by someone: not removed, not cleaned (and `reap` killed nothing for being in it).
  const lock = worktreeLock(dir);
  if (lock) return result({ action: 'skipped', why: `locked: ${lock}`, text: `worktree left alone: locked (${lock})` });
  if (cleanup) {
    const size = await dirSize(dir);
    const c = await cleanup();
    if (c?.left || !existsSync(dir)) return released(size, c);
    log(`hygiene: ${dir} kept by cleanup (${(c?.kept ?? []).join('; ') || 'no reason'})`);
  }
  // `info`: the caller's own inspect of this moment (the janitor's, under the same lock).
  if (!keep) try { info ??= await inspect(wt, dir, { targets }); } catch (e) { return result({ action: 'skipped', why: e.message, text: `worktree left alone: ${e.message}` }); }
  if (!keep && info.isMain) return result({ action: 'skipped', why: 'the main checkout', text: 'the main checkout is never touched' });
  const why = keep ?? keepReason(info);
  if (!why) {
    const size = await dirSize(dir);
    if (dry) return result({ action: 'removed', would: size, why: info.merged ? `merged into ${info.merged}` : `pushed (${info.pushed[0]})`, text: `dry run: worktree would be released, freeing ${fmtGB(size)}` });
    const c = await wt.cleanup({ top: top ?? info.main, path: dir, branch, keepIfAhead: targets.find(Boolean) ?? null });
    if (c.left || !existsSync(dir)) {
      log(`hygiene: released ${dir} (${fmtGB(size)}; ${info.merged ? `merged into ${info.merged}` : `pushed to ${info.pushed[0]}`})${c.kept?.length ? `: ${c.kept.join('; ')}` : ''}`);
      return { ...await released(size, c, c.kept ?? []), branch: c };
    }
    // The removal failed (a locked file on Windows, a race): fall through to build outputs.
    log(`hygiene: ${dir} not removed: ${(c.kept ?? []).join('; ')}`);
    const left = await dirSize(dir);
    const b = await cleanBuildOutputs(wt, dir).catch((e) => ({ freed: 0, paths: [], errors: [e.message] }));
    return result({ action: 'kept', why: `removal failed: ${(c.kept ?? []).join('; ')}`, freed: size - left + b.freed, text: `worktree kept (removal failed: ${(c.kept ?? []).join('; ').slice(0, 200)}); build outputs cleaned: ${fmtGB(size - left + b.freed)}` });
  }
  if (!cleanBuild) return result({ action: 'kept', why, text: `worktree kept because ${why}; build outputs left for now` });
  let b;
  try { b = await cleanBuildOutputs(wt, dir, { dry, memo }); } catch (e) { return result({ action: 'kept', why, text: `worktree kept because ${why}; build outputs NOT cleaned: ${e.message}` }); }
  const what = b.paths.length ? `${b.paths.length} build-output dir(s)` : 'no build outputs found';
  if (b.paths.length && !dry) log(`hygiene: ${dir} kept (${why}); cleaned ${b.paths.join(', ')} (${fmtGB(b.freed)})${b.errors.length ? `; errors: ${b.errors.join('; ')}` : ''}`);
  return result({
    action: b.paths.length ? 'cleaned' : 'kept', why, freed: b.freed, would: b.would, paths: b.paths, errors: b.errors,
    text: dry ? `dry run: worktree kept because ${why}; build outputs would free ${fmtGB(b.would)} (${what})`
      : `worktree kept because ${why}; build outputs cleaned: ${fmtGB(b.freed)}${b.paths.length ? '' : ` (${what})`}${b.errors.length ? `; some not removed: ${b.errors[0].slice(0, 150)}` : ''}`,
  });
}

// --------------------------------------------------------------- janitor ---

export class Janitor {
  /**
   * @param {object} o
   * @param {string} o.root                        the runner's worktree root (<root>/<project slug>/<id>)
   * @param {import('./worktree.mjs').Worktrees} o.wt
   * @param {() => 'off'|'dry'|'on'} o.mode
   * @param {() => object[]} o.nodes               team nodes (sid, state, worktree, branch, target, repo, updated, lastTs, restartLost)
   * @param {(sid:string) => boolean} o.isLive      a live (open) session for that sid
   * @param {() => string[]} o.liveDirs            cwds of every open session on this runner
   * @param {import('./worktree.mjs').WorktreeLocks} [o.locks]   the team's per-worktree locks (shared with its launches)
   * @param {(dir:string, node:object|null, pass:object) => Promise<{inUse?:string}|null>} [o.reap]   kill a finished worker's leftover processes; { inUse } = someone else's run there, leave it alone
   * @param {(n:object, r:object) => void} [o.onReleased]   a node's worktree was removed
   * @param {() => {name:string}[]} [o.projects]    to name project folders in the report
   * @param {(name:string) => string} [o.slug]
   */
  constructor(o) {
    this.o = o;
    this.now = o.now ?? Date.now;
    this.log = o.log ?? (() => {});
    this.running = null;
    this.locks = o.locks ?? new WorktreeLocks({ now: this.now });
    this.last = null;      // the last run's summary
    this.known = new Map(); // lock key -> { dirty: {why, sig, at}, builds: {sig, at} }: answers that only ever keep a worktree
    this.sizes = null;     // { at, projects: [{project, worktrees, bytes}], bytes }
  }

  /** Whether a worktree is in use: a live session, an active or blocked worker, or one about to be resumed. */
  inUse(dir, node) {
    if (node && (!FINISHED.includes(node.state) || node.restartLost || node.paused || this.o.isLive(node.sid))) return node.state === 'lost' && node.restartLost ? 'waiting to be resumed after the restart' : `its worker is ${node.state}${this.o.isLive(node.sid) ? ' (session open)' : ''}`;
    if (this.o.liveDirs().some((d) => samePath(d, dir) || String(resolve(d)).toLowerCase().startsWith(String(resolve(dir)).toLowerCase() + sep))) return 'a live session runs in it';
    return null;
  }

  /**
   * The last time anything worked in a worktree: its worker's last activity,
   * and its HEAD and HEAD reflog (commits, checkouts). Not the index or the
   * folder: our own `git status` refreshes the index and cleaning build
   * outputs changes the folder, which would make every kept worktree "recent".
   */
  async lastTouched(dir, node, st = linkedWorktree(dir)) {
    const times = [node?.updated, node?.lastTs].filter(Number.isFinite);
    let gitDir = st ? st.gitDir ?? null : gitDirOf(dir);
    if (!st && !gitDir) {
      const gd = await this.o.wt.g(dir, 'rev-parse', '--absolute-git-dir');
      if (gd.code === 0) gitDir = gd.stdout.trim();
    }
    const files = gitDir ? ['HEAD', join('logs', 'HEAD')].map((f) => join(gitDir, f)) : [dir];
    for (const f of files) { try { times.push((await stat(f)).mtimeMs); } catch { /* absent */ } }
    return times.length ? Math.max(...times) : 0;
  }

  /** Every worker worktree directory under the root: [{ dir, project }]. */
  async scan() {
    const out = [];
    let projects = [];
    // Dot folders are not projects (CLEANUP_DIR holds cleanup workers' scratch dirs).
    try { projects = (await readdir(this.o.root, { withFileTypes: true })).filter((e) => e.isDirectory() && !e.name.startsWith('.')); } catch { return out; }
    for (const p of projects) {
      let ids = [];
      try { ids = (await readdir(join(this.o.root, p.name), { withFileTypes: true })).filter((e) => e.isDirectory()); } catch { continue; }
      for (const d of ids) out.push({ dir: join(this.o.root, p.name, d.name), project: p.name });
    }
    return out;
  }

  /**
   * The commits of one repository's worktrees that are neither pushed nor
   * merged, with one git call for all of them: a Set, null
   * when git could not say. Asked once per pass. "Merged" counts every branch
   * `inspect` might accept for any of them, so a commit in the Set is one
   * inspect would keep; one not in it still has to pass inspect.
   */
  unsafeTips(common, pass) {
    pass.repos ??= new Map();
    if (!pass.repos.has(common)) pass.repos.set(common, (async () => {
      const mine = (pass.dirs ?? []).map((d) => ({ dir: d, st: linkedWorktree(d) })).filter((x) => x.st?.common === common);
      const targets = this.o.nodes().filter((n) => n.target && mine.some((x) => samePath(x.dir, n.worktree))).map((n) => n.target);
      const main = worktreesFromFiles(mine[0]?.dir ?? common);
      if (!main) return null;
      const safe = [...new Set([...targets, main[0].branch, 'main', 'master'].filter(Boolean).map((b) => branchCommit(common, b)).filter(Boolean))];
      const lost = new Set();
      const tips = [...new Set(mine.map((x) => x.st.tip))];
      for (let i = 0; i < tips.length; i += TIPS_PER_CALL) {
        const some = tips.slice(i, i + TIPS_PER_CALL);
        const r = await this.o.wt.g(main[0].path, 'rev-list', '--ignore-missing', ...some, '--not', '--remotes', ...safe);
        if (r.code !== 0) { this.log(`WARNING janitor: git rev-list failed in ${main[0].path}, asking about each worktree instead: ${r.stderr.trim().slice(0, 200)}`); return null; }
        const out = new Set(r.stdout.split('\n').map((l) => l.trim()));
        for (const t of some) if (out.has(t)) lost.add(t);
      }
      return lost;
    })());
    return pass.repos.get(common);
  }

  /**
   * Why this linked worktree must be kept, for as few git calls as possible, or
   * null: nothing found, so the caller must `inspect` it before anything else.
   * Only ever a reason to KEEP: no answer from here can remove a worktree.
   *
   * Dirty is remembered with the state of the files that made it so: while
   * those, the index, HEAD and the ignore rules are as they were, git would say
   * the same. Not used when the disk is low (`fresh`), nor past RECHECK_MS.
   */
  async keepWhy(dir, st, known, { fresh, pass }) {
    const busy = IN_PROGRESS.find((f) => existsSync(join(st.gitDir, f))) ?? null;
    const early = keepReason({ busy, locked: existsSync(join(st.gitDir, 'locked')), merged: 'not asked yet' });
    if (early) return early;
    if ((await this.unsafeTips(st.common, pass))?.has(st.tip)) return keepReason({});
    const sigOf = (files) => JSON.stringify([gitStamp(st), files.map((f) => [f, stamp(join(dir, f))])]);
    const d = known.dirty;
    if (d && !fresh && this.now() - d.at < RECHECK_MS && sigOf(d.files) === d.sig) return d.why;
    known.dirty = null;
    const dirty = await this.o.wt.dirtyAll(dir);
    const why = dirty.length ? keepReason({ dirty }) : null;
    // Git quotes a name with a space. One with escapes, or "old -> new", is not a path as it stands: not used.
    const files = dirty.map((f) => f.replace(/^"([^"\\]*)"$/, '$1')).filter((f) => !f.startsWith('"') && !f.includes(' -> ')).slice(0, 100);
    if (files.length) known.dirty = { why, files, sig: sigOf(files), at: this.now() };
    return why;
  }

  /** One pass. Single flight: a second call while one runs gets the same promise. */
  run(opts = {}) {
    if (this.running) return this.running;
    this.running = this.pass(opts).finally(() => { this.running = null; });
    return this.running;
  }

  async pass({ aggressive = false, reason = 'scheduled' } = {}) {
    const mode = this.o.mode();
    const sum = { at: this.now(), reason, mode, aggressive, removed: 0, cleaned: 0, kept: 0, skipped: 0, broken: 0, freed: 0, would: 0, items: [], orphans: [], locked: [], errors: [] };
    if (mode === 'off') { this.last = { ...sum, off: true }; return this.last; }
    const dry = mode === 'dry';
    const nodes = this.o.nodes();
    const found = await this.scan();
    // Notes for this pass: the reaper's (one process list for all worktrees) and one commit check per repository.
    const pass = { dirs: found.map((x) => x.dir) };
    const keys = new Set(pass.dirs.map((d) => WorktreeLocks.key(d)));
    for (const k of this.known.keys()) if (!keys.has(k)) this.known.delete(k);
    for (const { dir, project } of found) {
      const node0 = nodes.find((n) => n.worktree && samePath(n.worktree, dir)) ?? null;
      const item = { dir, project, sid: node0?.sid ?? null, state: node0?.state ?? 'orphan' };
      try {
        // Decided and done under the worktree's lock: a launch waits for it, and it re-reads everything first.
        await this.locks.run(WorktreeLocks.key(dir), () => this.one(dir, item, { aggressive, dry, sum, pass }));
      } catch (e) {
        sum.errors.push(`${dir}: ${e.message}`);
        sum.items.push({ ...item, action: 'error', why: e.message });
      }
    }
    await this.sweepScratch(sum, dry);
    if (this.o.tmpDir) {
      const t = await sweepTmp({ dir: this.o.tmpDir, prefixes: this.o.tmpPrefixes, maxAgeMs: this.o.tmpMaxAgeMs, now: this.now(), dry, log: this.log });
      sum.tmp = { removed: t.removed, freed: t.freed, would: t.would, errors: t.errors.slice(0, 3) };
      sum.freed += t.freed; sum.would += t.would;
    }
    await this.measure();
    this.last = sum;
    this.log(`janitor (${reason}${aggressive ? ', aggressive' : ''}${dry ? ', DRY RUN' : ''}): ${sum.removed} released, ${sum.cleaned} build outputs cleaned, ${sum.kept} kept, ${sum.skipped} skipped${sum.broken ? ` (${sum.broken} of them left-over folders that are no git worktree, left alone)` : ''}${sum.locked.length ? ` (${sum.locked.length} locked: ${sum.locked.map((l) => `${l.dir}: ${l.why}`).join('; ')})` : ''}; ${dry ? `would free ${fmtGB(sum.would)}` : `freed ${fmtGB(sum.freed)}`}${sum.errors.length ? `; ${sum.errors.length} error(s): ${sum.errors.slice(0, 3).join('; ')}` : ''}`);
    return sum;
  }

  /** One worktree of a pass, under its lock. */
  async one(dir, item, { aggressive, dry, sum, pass = {} }) {
    const skip = (why) => { sum.skipped += 1; sum.items.push({ ...item, action: 'skipped', why }); };
    const key = WorktreeLocks.key(dir);
    if (this.locks.pending(key)) return skip('a session is starting in it');
    const lock = worktreeLock(dir);
    if (lock) { sum.locked.push({ dir, project: item.project, why: lock }); return skip(`locked: ${lock}`); }
    // Fresh: a message or resume may have arrived while the pass worked on others.
    const node = this.o.nodes().find((n) => n.worktree && samePath(n.worktree, dir)) ?? null;
    const busy = this.inUse(dir, node);
    if (busy) return skip(busy);
    const last = Math.max(this.locks.touchedAt(key), Number(node?.touchedAt) || 0, Number(node?.resumeTry?.at) || 0);
    if (this.now() - last < (this.o.graceMs ?? GRACE_MS)) return skip(`its worker was messaged or resumed in the last ${Math.round((this.o.graceMs ?? GRACE_MS) / 60_000)} min`);
    // What its worker left running goes (dev servers, test runners, browsers); anyone else's process means the worktree is in use.
    if (this.o.reap) {
      let r = null;
      try { r = await this.o.reap(dir, node, pass); } catch (e) { sum.errors.push(`${dir}: reap: ${e.message}`); return skip(`could not tell whether anything runs in it: ${e.message}`); }
      if (r?.inUse) { this.log(`janitor: ${dir} left alone: ${r.inUse}`); return skip(r.inUse); }
    }
    const st = linkedWorktree(dir);
    const age = this.now() - await this.lastTouched(dir, node, st);
    const releaseAfter = this.o.releaseAfterMs ?? RELEASE_AFTER_MS;
    if (!aggressive && age < releaseAfter) return skip(`touched in the last ${fmtDur(releaseAfter)}`);
    if (st?.broken || leftoverOf(dir)) return this.leftover(dir, node, st, { item, aggressive, dry, sum, pass, skip });
    if (!this.known.has(key)) this.known.set(key, {});
    const known = this.known.get(key);
    let info = null;
    let keep = null;
    // Gone since the scan (its worker's own release): nothing to ask, releaseWorktree records it.
    if (existsSync(dir)) try {
      if (st) keep = await this.keepWhy(dir, st, known, { fresh: aggressive, pass });
      // Nothing speaks against removal so far: git is asked about everything, now, whatever was known before.
      if (!keep) { info = await inspect(this.o.wt, dir, { targets: [node?.target] }); if (!info.isMain) keep = keepReason(info); }
    } catch (e) { return skip(e.message); }
    if (!node && !aggressive) {
      // An orphan: released only when nothing on it can be lost; otherwise left exactly as it is and reported.
      const why = info?.isMain ? 'the main checkout' : keep?.replace(/^unpushed:/, 'unmerged:');
      if (why) { sum.orphans.push({ dir, project: item.project, why }); return skip(`orphan, left alone: ${why}`); }
    }
    // Kept worktrees (dirty, unmerged) lose their build outputs only after buildCleanAfterMs, or when the disk is low.
    const cleanBuild = aggressive || age >= (this.o.buildCleanAfterMs ?? BUILD_CLEAN_AFTER_MS);
    const r = await releaseWorktree(this.o.wt, { dir, branch: node?.branch ?? null, targets: [node?.target], top: node?.repo ?? null, dry, cleanBuild, info, keep, memo: aggressive ? null : known.builds ??= {}, log: this.log });
    sum.items.push({ ...item, action: r.action, why: r.why ?? null, freed: r.freed, would: r.would, text: r.text });
    if (r.action === 'removed') { sum.removed += 1; if (!dry && node) this.o.onReleased?.(node, r); }
    else if (r.action === 'cleaned') sum.cleaned += 1;
    else if (r.action === 'skipped') sum.skipped += 1;
    else sum.kept += 1;
    sum.freed += r.freed ?? 0;
    sum.would += r.would ?? 0;
  }

  /**
   * A folder that is no worktree any more, or one a removal or a resume set
   * aside (leftoverOf). It goes when all it holds is ignored by git or in the
   * commit it was at, i.e. what a normal release deletes too. Anything else is
   * left alone and reported; so is one whose worker is not known, as there is
   * no repository to compare it with.
   */
  async leftover(dir, node, st, { item, aggressive, dry, sum, pass, skip }) {
    const from = leftoverOf(dir);
    const owner = node ?? (from && this.o.nodes().find((n) => samePath(n.worktree, from.path)));
    const what = `not a git worktree: ${st?.broken ?? 'left over from a removal'}`;
    const leave = (why = null) => { sum.broken += 1; return skip(why ? `${what}; ${why}` : what); };
    const commit = from ? from.commit : owner?.branch && `refs/heads/${owner.branch}`;
    if (!owner?.repo || !commit) return leave();
    const key = WorktreeLocks.key(dir);
    const known = this.known.get(key) ?? {};
    this.known.set(key, known);
    if (aggressive || !known.left || this.now() - known.left.at >= RECHECK_MS) {
      pass.leftovers = (pass.leftovers ?? 0) + 1;
      if (pass.leftovers > LEFTOVERS_PER_PASS) return leave('to be compared with its commit in a later pass');
      let why = null;
      try {
        const files = await this.o.wt.notInCommit(owner.repo, commit, dir);
        if (files.length) why = `${files.length} file(s) in it are not in its commit (${files.slice(0, 3).join(', ')}${files.length > 3 ? ', …' : ''})`;
      } catch (e) { why = `could not be compared with its commit: ${e.message}`; }
      known.left = { why, at: this.now() };
    }
    if (known.left.why) { sum.orphans.push({ dir, project: item.project, why: `left-over folder: ${known.left.why}` }); return leave(known.left.why); }
    known.left = null;   // never remembered as safe
    const size = await dirSize(dir);
    if (!dry) {
      try { await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }); } catch (e) {
        sum.errors.push(`${dir}: ${e.code ?? e.message}`);
        return leave(`could not be deleted: ${e.message}`);
      }
      this.log(`janitor: deleted left-over folder ${dir} (${fmtGB(size)}; nothing in it but ignored files and files of ${commit})`);
      if (node) this.o.onReleased?.(node, { freed: size });
    }
    sum.removed += 1;
    sum[dry ? 'would' : 'freed'] += size;
    sum.items.push({ ...item, action: 'removed', why: what, freed: dry ? 0 : size, would: dry ? size : 0 });
  }

  /** Bytes per project folder under the root. */
  async measure() {
    const byProject = new Map();
    const dirs = [];
    const nodes = this.o.nodes();
    const names = new Map((this.o.projects?.() ?? []).map((p) => [this.o.slug ? this.o.slug(p.name) : p.name, p.name]));
    for (const { dir, project } of await this.scan()) {
      const e = byProject.get(project) ?? { project, worktrees: 0, bytes: 0 };
      const bytes = await dirSize(dir);
      e.worktrees += 1;
      e.bytes += bytes;
      byProject.set(project, e);
      const n = nodes.find((x) => x.worktree && samePath(x.worktree, dir));
      dirs.push({ dir, project: names.get(project) ?? project, bytes, sid: n?.sid ?? null, state: n ? n.state : 'orphan', branch: n?.branch ?? null });
    }
    const projects = [...byProject.values()].map((e) => ({ ...e, project: names.get(e.project) ?? e.project })).sort((a, b) => b.bytes - a.bytes);
    this.sizes = { at: this.now(), projects, bytes: projects.reduce((s, p) => s + p.bytes, 0), top: dirs.sort((a, b) => b.bytes - a.bytes).slice(0, 10) };
    return this.sizes;
  }

  /**
   * Cleanup workers' scratch dirs (<root>/CLEANUP_DIR/<id>): removed once
   * their worker is finished (or unknown) and nothing touched them for
   * releaseAfterMs. They hold no git work: a cleanup worker has no branch.
   */
  async sweepScratch(sum, dry) {
    const base = join(this.o.root, CLEANUP_DIR);
    let ids = [];
    try { ids = (await readdir(base, { withFileTypes: true })).filter((e) => e.isDirectory()); } catch { return; }
    const nodes = this.o.nodes();
    for (const e of ids) {
      const dir = join(base, e.name);
      const n = nodes.find((x) => x.cwd && samePath(x.cwd, dir));
      if (n && (!FINISHED.includes(n.state) || this.o.isLive(n.sid))) continue;
      if (this.o.liveDirs().some((d) => samePath(d, dir))) continue;
      let s;
      try { s = await stat(dir); } catch { continue; }
      if (this.now() - Math.max(s.mtimeMs, Number(n?.updated) || 0) < (this.o.releaseAfterMs ?? RELEASE_AFTER_MS)) continue;
      if (dry) continue;
      try { await rm(dir, { recursive: true, force: true }); } catch (err) { sum.errors.push(`${dir}: ${err.code ?? err.message}`); }
    }
  }

  /**
   * A short read-only hint for a cleanup worker: free space and the biggest
   * worker worktrees with their state (finished and orphan ones are the
   * candidates). From the last measurement; null before the first one.
   */
  hint(limit = 8) {
    const top = this.sizes?.top ?? [];
    if (!top.length) return null;
    const lines = top.slice(0, limit).map((d) => `- ${fmtGB(d.bytes)}  ${d.dir}  (${d.state}${d.branch ? `, branch ${d.branch}` : ''}${FINISHED.includes(d.state) || d.state === 'orphan' ? ', stale' : ''})`);
    const orph = (this.last?.orphans ?? []).slice(0, 5).map((o) => `- ${o.dir}: ${o.why}`);
    return `Biggest worker worktrees on this runner (measured ${new Date(this.sizes.at).toISOString().slice(0, 16)}Z):\n${lines.join('\n')}${orph.length ? `\nOrphans the janitor leaves alone (it never removes dirty or unmerged work):\n${orph.join('\n')}` : ''}`;
  }

  /** For the hello: mode, sizes per project, the last run in brief. */
  view() {
    const l = this.last;
    return {
      mode: this.o.mode(), running: !!this.running,
      ...(this.sizes ? { at: this.sizes.at, bytes: this.sizes.bytes, projects: this.sizes.projects.slice(0, 50), top: (this.sizes.top ?? []).slice(0, 5).map(({ dir, project, bytes, state }) => ({ dir, project, bytes, state })) } : { at: null, bytes: null, projects: [], top: [] }),
      last: l ? { at: l.at, reason: l.reason, aggressive: l.aggressive, dry: l.mode === 'dry', removed: l.removed, cleaned: l.cleaned, kept: l.kept, skipped: l.skipped, freed: l.freed, would: l.would, errors: (l.errors ?? []).slice(0, 5), orphans: (l.orphans ?? []).slice(0, 10), locked: (l.locked ?? []).slice(0, 10) } : null,
    };
  }
}

// ------------------------------------------------------------ disk guard ---

export class DiskGuard {
  /**
   * @param {object} o
   * @param {string[]} o.paths            the worktree root and the runner's data dir
   * @param {Record<string,string|undefined>} [o.env]   CASA_RUNNER_MIN_FREE_GB
   * @param {object} [o.config]           minFreeGB, criticalFreeGB
   * @param {Function} [o.measure]        (path) => {free,total} (tests)
   */
  constructor(o) {
    this.o = o;
    this.now = o.now ?? Date.now;
    this.log = o.log ?? (() => {});
    this.view = null;
    this.warned = new Set();
    // Open alert trips: { warn, gate } each { id, at, text } or null. Kept in o.statePath so a runner restart does not re-push.
    this.trips = { warn: null, gate: null };
    if (o.statePath) {
      try { const t = JSON.parse(readFileSync(o.statePath, 'utf8')); for (const k of ['warn', 'gate']) if (t?.[k]?.id) this.trips[k] = t[k]; } catch { /* none yet */ }
    }
  }

  /** The hard floor for cleanup workers, in bytes (CASA_RUNNER_CLEANUP_MIN_FREE_GB, default 2). */
  cleanupFloor() {
    return envNum(this.o.env, 'CASA_RUNNER_CLEANUP_MIN_FREE_GB', DEFAULT_CLEANUP_FLOOR_GB, 1, (m) => this.warnOnce('cleanup', m)) * GB;
  }

  /** The early-warning level for a volume whose gate is `need` (CASA_RUNNER_DISK_WARN_GB, default max(30 GB, 1.5 x need)); never below need. */
  softFor(need) {
    const e = envNum(this.o.env, 'CASA_RUNNER_DISK_WARN_GB', null, 1, (m) => this.warnOnce('warn', m));
    return Math.max(need, e != null ? e * GB : Math.max(DEFAULT_WARN_GB * GB, Math.round(need * 1.5)));
  }

  warnOnce(k, m) { if (!this.warned.has(k)) { this.warned.add(k); this.log(m); } }

  /** The configured floor in bytes, or null for the default (max(20 GB, 8%)). */
  floor() {
    const e = this.o.env?.CASA_RUNNER_MIN_FREE_GB;
    if (e != null && e !== '') {
      const n = Number(e);
      if (Number.isFinite(n) && n >= 0) return n * GB;
      if (!this.warned.has('env')) { this.warned.add('env'); this.log(`CASA_RUNNER_MIN_FREE_GB=${e} is not a number of GB; using the default`); }
    }
    const c = this.o.config?.minFreeGB;
    return Number.isFinite(c) && c >= 0 ? c * GB : null;
  }

  critical() {
    const c = this.o.config?.criticalFreeGB;
    return (Number.isFinite(c) && c >= 0 ? c : DEFAULT_CRITICAL_GB) * GB;
  }

  /** A volume's label: the drive ("C:") on Windows, else the first path on it. */
  static label(path, platform = process.platform) {
    if (platform === 'win32') { const r = parse(resolve(path)).root; return r ? r.replace(/[\\/]+$/, '') : path; }
    return path;
  }

  /** Measure every volume. Returns the view: { at, state: ok|low|critical|unknown, volumes, warning }. */
  async check() {
    const measure = this.o.measure ?? ((p) => measureFree(p));
    const platform = this.o.platform ?? process.platform;
    const vols = new Map();
    const errors = [];
    for (const p of [...new Set((this.o.paths ?? []).filter(Boolean))]) {
      let key;
      try {
        key = platform === 'win32' ? DiskGuard.label(p, platform).toUpperCase() : String((await stat(existing(p))).dev);
      } catch { key = p; }
      if (vols.has(key)) { vols.get(key).paths.push(p); continue; }
      const v = { volume: DiskGuard.label(p, platform), paths: [p], free: null, total: null, need: null, soft: null, state: 'unknown', error: null };
      vols.set(key, v);
      try {
        const m = await measure(p);
        v.free = m.free; v.total = m.total; v.reserved = Number(m.reserved) || 0; v.how = m.how ?? null;
        const floor = this.floor();
        v.need = floor ?? Math.max(DEFAULT_MIN_FREE_GB * GB, Math.round(m.total * DEFAULT_MIN_FREE_PCT / 100));
        v.soft = this.softFor(v.need);
        v.state = m.free < this.critical() ? 'critical' : m.free < v.need ? 'low' : 'ok';
      } catch (e) { v.error = String(e?.message ?? e).slice(0, 300); errors.push(`${v.volume}: ${v.error}`); }
    }
    const volumes = [...vols.values()];
    const rank = { ok: 0, unknown: 1, low: 2, critical: 3 };
    const state = volumes.reduce((w, v) => (rank[v.state] > rank[w] ? v.state : w), volumes.length ? 'ok' : 'unknown');
    const warning = errors.length ? `disk free space NOT measured (${errors.join('; ')}); new sessions are allowed but nothing guards the disk` : null;
    if (warning && warning !== this.view?.warning) this.log(`WARNING ${warning}`);
    this.view = { at: this.now(), state, critical: this.critical(), volumes, warning };
    this.updateTrips(volumes);
    return this.view;
  }

  /**
   * Once per trip: a level (warn = below the soft threshold, gate = below
   * need) trips when any measured volume falls under it, and re-arms only when
   * every volume is measured and REARM_BYTES above it again. Casa pushes Devon
   * once per new alert id (src/claude.ts diskPush).
   */
  updateTrips(volumes) {
    const measured = volumes.filter((v) => v.free != null && v.need != null);
    const all = measured.length === volumes.length && volumes.length > 0;
    let changed = false;
    for (const level of ['warn', 'gate']) {
      const lim = (v) => (level === 'gate' ? v.need : v.soft);
      const under = measured.filter((v) => v.free < lim(v));
      if (under.length && !this.trips[level]) {
        const at = this.now();
        const where = under.map((v) => `${fmtGB(v.free)} free on ${v.volume}`).join(', ');
        const floor = fmtGB(this.cleanupFloor());
        const text = level === 'gate'
          ? `Disk low: ${where} (below ${fmtGB(under[0].need)}). New sessions and workers are refused; a cleanup worker can still be started (start_worker purpose "cleanup", down to ${floor} free).`
          : `Disk filling: ${where}. Below ${fmtGB(under[0].need)} new sessions and workers stop; clean up now (a cleanup worker works down to ${floor}).`;
        // The id must differ from every earlier trip's (casa pushes once per new id), even within one millisecond.
        this.trips[level] = { id: `${level}-${at}-${Math.random().toString(36).slice(2, 8)}`, at, text };
        this.log(`disk alert (${level}): ${text}`);
        changed = true;
      } else if (!under.length && this.trips[level] && all && measured.every((v) => v.free >= lim(v) + REARM_BYTES)) {
        this.trips[level] = null;
        this.log(`disk alert (${level}) re-armed: space recovered`);
        changed = true;
      }
    }
    if (changed && this.o.statePath) {
      try { writeFileSync(this.o.statePath, JSON.stringify(this.trips)); } catch (e) { this.warnOnce('state', `disk alert state not saved to ${this.o.statePath}: ${e.message}`); }
    }
  }

  /**
   * What "free" means, so a reading never looks wrong next to df: bytes a
   * non-root user can write (df "Avail", statfs bavail), in GB of 1024^3
   * bytes (df -h; df -H and "GB" in decimal read about 7% higher), root's
   * reserved blocks apart, and when it was measured.
   */
  measured(vols) {
    const res = vols.filter((v) => v.reserved > 0).map((v) => `${fmtGB(v.reserved)} more on ${v.volume} is reserved for root`);
    const at = this.view?.at ? new Date(this.view.at).toISOString().slice(11, 16) + 'Z' : 'not yet';
    return `free = available to this runner's user, as df -h "Avail" (1 GB = 1024^3 bytes)${res.length ? `; ${res.join(', ')} and not counted` : ''}; measured ${at}`;
  }

  /** The open alert for casa to push (the gate's over the early warning), or null. */
  alert() {
    const t = this.trips.gate ? { level: 'gate', ...this.trips.gate } : this.trips.warn ? { level: 'warn', ...this.trips.warn } : null;
    return t ? { id: t.id, level: t.level, at: t.at, text: t.text } : null;
  }

  /**
   * The refusal for a new session or worker, or null. Verbatim for the
   * manager. `cleanup`: a cleanup worker, refused only below the hard floor.
   */
  refusal({ cleanup = false } = {}) {
    const vols = this.view?.volumes ?? [];
    const floor = this.cleanupFloor();
    const under = vols.filter((v) => v.free != null && v.free < floor);
    if (cleanup) {
      if (!under.length) return null;
      return under.map((v) => `disk too low even for a cleanup worker: ${fmtGB(v.free)} free on ${v.volume}, hard floor ${fmtGB(floor)}`).join('; ')
        + ' (nothing new starts on this runner; free space by hand or ask Devon; running sessions continue)';
    }
    const low = vols.filter((v) => v.state === 'low' || v.state === 'critical');
    if (!low.length) return null;
    return low.map((v) => `disk low: ${fmtGB(v.free)} free on ${v.volume}, need ${fmtGB(v.need)}; clean worktrees`).join('; ')
      + ` [${this.measured(low)}]`
      + ' (this runner starts no new sessions or workers until there is room; running sessions continue)'
      + (under.length ? `; below the ${fmtGB(floor)} hard floor even a cleanup worker is refused`
        : `. A cleanup worker is still allowed: start_worker {"purpose":"cleanup","task":"..."} (no worktree, no branch, cannot be merged; allowed down to ${fmtGB(floor)} free)`);
  }
}
