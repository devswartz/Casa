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
 *             beside a .NET project file). Source and non-ignored files are
 *             never touched, and the main checkout never is.
 *   Janitor   at runner start and daily: every worktree under the runner's
 *             worktree root that belongs to a finished worker (or to no known
 *             session) gets `release`. Skipped: anything a live session uses,
 *             and anything touched in the last 24 h unless the disk is low
 *             (aggressive). Never, aggressive or not: one a session is
 *             starting in, or whose worker was messaged or resumed in the last
 *             GRACE_MS (10 min). Each worktree is decided and released under
 *             its lock (WorktreeLocks, shared with the team's launches), so a
 *             release and a launch never overlap. An orphan is released only
 *             when pushed/merged (aggressive: its build outputs are cleaned too). Also a size
 *             report per project for the runner's hello.
 *   DiskGuard free space on the volume(s) holding the worktree root and the
 *             runner's data. Below `need` (default max(20 GB, 8% of the
 *             volume); CASA_RUNNER_MIN_FREE_GB) new sessions and workers are
 *             refused with a message the manager reads verbatim; below
 *             `critical` (5 GB) every live manager is warned once. A failed
 *             measurement is a visible warning, never a silent pass.
 *
 * Modes (config "janitor", env CASA_RUNNER_JANITOR=off|dry|on, default on):
 * `dry` measures and reports what would go, deleting nothing; `off` adds
 * nothing to the existing stop/merge cleanup and never scans.
 */
import { execFile } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { lstat, readdir, stat, statfs } from 'node:fs/promises';
import { dirname, isAbsolute, join, parse, resolve, sep } from 'node:path';
import { samePath, WorktreeLocks } from './worktree.mjs';

export const GB = 1024 ** 3;
/** Ignored directories that are build output by name, wherever they sit in a worktree. */
export const BUILD_DIRS = Object.freeze(['target', 'node_modules', 'dist', 'build', '.next', '.nuxt', '.svelte-kit', '__pycache__', '.venv', 'venv', '.gradle', '.turbo', '.cache']);
/** Build output only beside a .NET project file (a bin/ elsewhere may be scripts). */
export const DOTNET_DIRS = Object.freeze(['bin', 'obj']);
const DOTNET_PROJ = /\.(cs|fs|vb)proj$/i;
/** A worktree touched more recently than this is left alone unless the disk is low. */
export const RECENT_MS = 24 * 3_600_000;
/**
 * A worktree whose worker was messaged or resumed (or any session launched
 * in it) this recently is never released, aggressive or not: a manager's
 * message_worker or a resume may be on its way into it (Work PC 2026-12-09).
 */
export const GRACE_MS = 10 * 60_000;
export const JANITOR_EVERY_MS = 24 * 3_600_000;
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

/** "3.2 GB" (one decimal under 100 GB; under 0.1 GB in MB, so a small clean does not read "0.0 GB"). */
export function fmtGB(bytes) {
  const b = Math.max(0, Number(bytes) || 0);
  if (b < 0.1 * GB) return `${Math.round(b / 1024 ** 2)} MB`;
  const g = b / GB;
  return `${g >= 100 ? Math.round(g) : g.toFixed(1)} GB`;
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
    const free = Number(s.bavail) * Number(s.bsize);
    const total = Number(s.blocks) * Number(s.bsize);
    if (Number.isFinite(free) && Number.isFinite(total) && total > 0) return { free, total, how: 'statfs' };
    why.push('statfs: no usable numbers');
  } catch (e) { why.push(`statfs: ${e.code ?? e.message}`); }
  if (platform === 'win32') {
    const root = parse(at).root || at;
    const ps = `$d=[System.IO.DriveInfo]::new('${root.replace(/'/g, "''")}'); "$($d.AvailableFreeSpace) $($d.TotalSize)"`;
    const r = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps]);
    const m = /(\d+)\s+(\d+)/.exec(r.stdout);
    if (r.code === 0 && m && Number(m[2]) > 0) return { free: Number(m[1]), total: Number(m[2]), how: 'powershell' };
    why.push(`powershell: ${(r.stderr || r.stdout || r.error?.message || `exit ${r.code}`).trim().slice(0, 160)}`);
  } else {
    const r = await exec('df', ['-Pk', at]);
    const f = r.stdout.trim().split('\n')[1]?.trim().split(/\s+/) ?? [];
    if (r.code === 0 && Number(f[1]) > 0 && Number.isFinite(Number(f[3]))) return { free: Number(f[3]) * 1024, total: Number(f[1]) * 1024, how: 'df' };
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
  const isMain = !!main && samePath(main, toplevel);
  const dirty = await wt.dirtyAll(dir);
  const busy = IN_PROGRESS.find((f) => existsSync(join(gitDir, f))) ?? null;
  const locked = existsSync(join(gitDir, 'locked'));
  const remotes = await wt.g(dir, 'for-each-ref', '--contains', tip, '--format=%(refname:short)', 'refs/remotes');
  const pushed = remotes.code === 0 ? remotes.stdout.split('\n').map((s) => s.trim()).filter((s) => s && !s.endsWith('/HEAD')) : [];
  let merged = null;
  const cands = [...new Set([...targets.filter(Boolean), listed[0]?.branch, 'main', 'master'].filter(Boolean))];
  for (const b of cands) {
    if ((await wt.g(dir, 'rev-parse', '--verify', '--quiet', `refs/heads/${b}`)).code !== 0) continue;
    if ((await wt.g(dir, 'merge-base', '--is-ancestor', tip, `refs/heads/${b}`)).code === 0) { merged = b; break; }
  }
  return { toplevel, gitDir, tip, main, isMain, dirty, busy, locked, pushed, merged };
}

/** Ignored build-output directories in a worktree, as git-relative paths ("web/node_modules/"). */
export async function buildOutputs(wt, dir) {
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
    if (BUILD_DIRS.includes(name)) { out.push(rel); continue; }
    if (DOTNET_DIRS.includes(name.toLowerCase())) {
      try { if (readdirSync(join(dir, ...parts.slice(0, -1))).some((f) => DOTNET_PROJ.test(f))) out.push(rel); } catch { /* parent unreadable */ }
    }
  }
  return out;
}

/** Deletes the given ignored build-output paths with `git clean -fdX` (ignored files only), measured. */
export async function cleanBuildOutputs(wt, dir, { dry = false } = {}) {
  const paths = await buildOutputs(wt, dir);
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

/**
 * Release one worktree (see the file header). `cleanup`, when given, is the
 * caller's own Worktrees.cleanup (stop_worker / merge_worker): it runs first,
 * and only if the worktree is still there does release decide anything.
 *
 * Returns { action: 'removed'|'cleaned'|'kept'|'skipped', why, freed, would,
 *           dry, branch, cleanup, text }.
 */
export async function releaseWorktree(wt, { dir, branch = null, targets = [], top = null, cleanup = null, reap = null, dry = false, log = () => {} }) {
  const result = (r) => ({ dir, freed: 0, would: 0, dry, ...r });
  // Kill what the worker left running in it first (src/procguard.mjs): dev
  // servers and test runners eat CPU and, on Windows, hold files open so the
  // removal below would fail. Even in a dry run: that is about CPU, not disk.
  if (reap) { try { await reap(); } catch (e) { log(`hygiene: reap before release of ${dir} failed: ${e.message}`); } }
  if (!existsSync(dir)) return result({ action: 'removed', why: 'already gone', text: 'worktree already removed' });
  if (cleanup) {
    const size = await dirSize(dir);
    const c = await cleanup();
    if (!existsSync(dir)) return result({ action: 'removed', freed: size, cleanup: c, text: `worktree released: freed ${fmtGB(size)}` });
    log(`hygiene: ${dir} kept by cleanup (${(c?.kept ?? []).join('; ') || 'no reason'})`);
  }
  let info;
  try { info = await inspect(wt, dir, { targets }); } catch (e) { return result({ action: 'skipped', why: e.message, text: `worktree left alone: ${e.message}` }); }
  if (info.isMain) return result({ action: 'skipped', why: 'the main checkout', text: 'the main checkout is never touched' });
  const why = info.dirty.length ? `dirty: ${info.dirty.length} uncommitted/untracked file(s)`
    : info.busy ? `a ${info.busy} is in progress`
      : info.locked ? 'locked (git worktree lock)'
        : !info.pushed.length && !info.merged ? 'unpushed: its commits are on no remote branch and not merged'
          : null;
  if (!why) {
    const size = await dirSize(dir);
    if (dry) return result({ action: 'removed', would: size, why: info.merged ? `merged into ${info.merged}` : `pushed (${info.pushed[0]})`, text: `dry run: worktree would be released, freeing ${fmtGB(size)}` });
    const c = await wt.cleanup({ top: top ?? info.main, path: dir, branch, keepIfAhead: targets.find(Boolean) ?? null });
    if (!existsSync(dir)) {
      log(`hygiene: released ${dir} (${fmtGB(size)}; ${info.merged ? `merged into ${info.merged}` : `pushed to ${info.pushed[0]}`})`);
      return result({ action: 'removed', freed: size, branch: c, cleanup: c, text: `worktree released: freed ${fmtGB(size)}${c.kept?.length ? ` (${c.kept.join('; ')})` : ''}` });
    }
    // The removal failed (a locked file on Windows, a race): fall through to build outputs.
    log(`hygiene: ${dir} not removed: ${(c.kept ?? []).join('; ')}`);
    const left = await dirSize(dir);
    const b = await cleanBuildOutputs(wt, dir).catch((e) => ({ freed: 0, paths: [], errors: [e.message] }));
    return result({ action: 'kept', why: `removal failed: ${(c.kept ?? []).join('; ')}`, freed: size - left + b.freed, text: `worktree kept (removal failed: ${(c.kept ?? []).join('; ').slice(0, 200)}); build outputs cleaned: ${fmtGB(size - left + b.freed)}` });
  }
  let b;
  try { b = await cleanBuildOutputs(wt, dir, { dry }); } catch (e) { return result({ action: 'kept', why, text: `worktree kept because ${why}; build outputs NOT cleaned: ${e.message}` }); }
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
   * @param {(dir:string, node:object|null) => Promise} [o.reap]   kill leftover processes of a worktree nothing uses (src/procguard.mjs)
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
  async lastTouched(dir, node) {
    const times = [node?.updated, node?.lastTs].filter(Number.isFinite);
    const gd = await this.o.wt.g(dir, 'rev-parse', '--absolute-git-dir');
    const files = gd.code === 0 ? ['HEAD', join('logs', 'HEAD')].map((f) => join(gd.stdout.trim(), f)) : [dir];
    for (const f of files) { try { times.push((await stat(f)).mtimeMs); } catch { /* absent */ } }
    return times.length ? Math.max(...times) : 0;
  }

  /** Every worker worktree directory under the root: [{ dir, project }]. */
  async scan() {
    const out = [];
    let projects = [];
    try { projects = (await readdir(this.o.root, { withFileTypes: true })).filter((e) => e.isDirectory()); } catch { return out; }
    for (const p of projects) {
      let ids = [];
      try { ids = (await readdir(join(this.o.root, p.name), { withFileTypes: true })).filter((e) => e.isDirectory()); } catch { continue; }
      for (const d of ids) out.push({ dir: join(this.o.root, p.name, d.name), project: p.name });
    }
    return out;
  }

  /** One pass. Single flight: a second call while one runs gets the same promise. */
  run(opts = {}) {
    if (this.running) return this.running;
    this.running = this.pass(opts).finally(() => { this.running = null; });
    return this.running;
  }

  async pass({ aggressive = false, reason = 'scheduled' } = {}) {
    const mode = this.o.mode();
    const sum = { at: this.now(), reason, mode, aggressive, removed: 0, cleaned: 0, kept: 0, skipped: 0, freed: 0, would: 0, items: [], errors: [] };
    if (mode === 'off') { this.last = { ...sum, off: true }; return this.last; }
    const dry = mode === 'dry';
    const nodes = this.o.nodes();
    for (const { dir, project } of await this.scan()) {
      const node0 = nodes.find((n) => n.worktree && samePath(n.worktree, dir)) ?? null;
      const item = { dir, project, sid: node0?.sid ?? null, state: node0?.state ?? 'orphan' };
      try {
        // Decided and done under the worktree's lock: a launch waits for it, and it re-reads everything first.
        await this.locks.run(WorktreeLocks.key(dir), () => this.one(dir, item, { aggressive, dry, sum }));
      } catch (e) {
        sum.errors.push(`${dir}: ${e.message}`);
        sum.items.push({ ...item, action: 'error', why: e.message });
      }
    }
    await this.measure();
    this.last = sum;
    this.log(`janitor (${reason}${aggressive ? ', aggressive' : ''}${dry ? ', DRY RUN' : ''}): ${sum.removed} released, ${sum.cleaned} build outputs cleaned, ${sum.kept} kept, ${sum.skipped} skipped; ${dry ? `would free ${fmtGB(sum.would)}` : `freed ${fmtGB(sum.freed)}`}${sum.errors.length ? `; ${sum.errors.length} error(s): ${sum.errors.slice(0, 3).join('; ')}` : ''}`);
    return sum;
  }

  /** One worktree of a pass, under its lock. */
  async one(dir, item, { aggressive, dry, sum }) {
    const skip = (why) => { sum.skipped += 1; sum.items.push({ ...item, action: 'skipped', why }); };
    const key = WorktreeLocks.key(dir);
    if (this.locks.pending(key)) return skip('a session is starting in it');
    // Fresh: a message or resume may have arrived while the pass worked on others.
    const node = this.o.nodes().find((n) => n.worktree && samePath(n.worktree, dir)) ?? null;
    const busy = this.inUse(dir, node);
    if (busy) return skip(busy);
    const last = Math.max(this.locks.touchedAt(key), Number(node?.touchedAt) || 0, Number(node?.resumeTry?.at) || 0);
    if (this.now() - last < (this.o.graceMs ?? GRACE_MS)) return skip(`its worker was messaged or resumed in the last ${Math.round((this.o.graceMs ?? GRACE_MS) / 60_000)} min`);
    // Nothing works here any more: whatever still runs in it is a leftover (dev servers, test runners, browsers).
    if (this.o.reap) { try { await this.o.reap(dir, node); } catch (e) { sum.errors.push(`${dir}: reap: ${e.message}`); } }
    const touched = await this.lastTouched(dir, node);
    if (!aggressive && this.now() - touched < (this.o.recentMs ?? RECENT_MS)) return skip('touched in the last 24 h');
    if (!node && !aggressive) {
      // An orphan: released only when nothing on it can be lost.
      let info;
      try { info = await inspect(this.o.wt, dir); } catch (e) { return skip(e.message); }
      if (info.isMain || info.dirty.length || info.busy || info.locked || (!info.pushed.length && !info.merged)) return skip('orphan, not pushed/merged or not clean');
    }
    const r = await releaseWorktree(this.o.wt, { dir, branch: node?.branch ?? null, targets: [node?.target], top: node?.repo ?? null, dry, log: this.log });
    sum.items.push({ ...item, action: r.action, why: r.why ?? null, freed: r.freed, would: r.would, text: r.text });
    if (r.action === 'removed') { sum.removed += 1; if (!dry && node) this.o.onReleased?.(node, r); }
    else if (r.action === 'cleaned') sum.cleaned += 1;
    else if (r.action === 'skipped') sum.skipped += 1;
    else sum.kept += 1;
    sum.freed += r.freed ?? 0;
    sum.would += r.would ?? 0;
  }

  /** Bytes per project folder under the root. */
  async measure() {
    const byProject = new Map();
    for (const { dir, project } of await this.scan()) {
      const e = byProject.get(project) ?? { project, worktrees: 0, bytes: 0 };
      e.worktrees += 1;
      e.bytes += await dirSize(dir);
      byProject.set(project, e);
    }
    const names = new Map((this.o.projects?.() ?? []).map((p) => [this.o.slug ? this.o.slug(p.name) : p.name, p.name]));
    const projects = [...byProject.values()].map((e) => ({ ...e, project: names.get(e.project) ?? e.project })).sort((a, b) => b.bytes - a.bytes);
    this.sizes = { at: this.now(), projects, bytes: projects.reduce((s, p) => s + p.bytes, 0) };
    return this.sizes;
  }

  /** For the hello: mode, sizes per project, the last run in brief. */
  view() {
    const l = this.last;
    return {
      mode: this.o.mode(), running: !!this.running,
      ...(this.sizes ? { at: this.sizes.at, bytes: this.sizes.bytes, projects: this.sizes.projects.slice(0, 50) } : { at: null, bytes: null, projects: [] }),
      last: l ? { at: l.at, reason: l.reason, aggressive: l.aggressive, dry: l.mode === 'dry', removed: l.removed, cleaned: l.cleaned, kept: l.kept, skipped: l.skipped, freed: l.freed, would: l.would, errors: (l.errors ?? []).slice(0, 5) } : null,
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
  }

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
      const v = { volume: DiskGuard.label(p, platform), paths: [p], free: null, total: null, need: null, state: 'unknown', error: null };
      vols.set(key, v);
      try {
        const m = await measure(p);
        v.free = m.free; v.total = m.total;
        const floor = this.floor();
        v.need = floor ?? Math.max(DEFAULT_MIN_FREE_GB * GB, Math.round(m.total * DEFAULT_MIN_FREE_PCT / 100));
        v.state = m.free < this.critical() ? 'critical' : m.free < v.need ? 'low' : 'ok';
      } catch (e) { v.error = String(e?.message ?? e).slice(0, 300); errors.push(`${v.volume}: ${v.error}`); }
    }
    const volumes = [...vols.values()];
    const rank = { ok: 0, unknown: 1, low: 2, critical: 3 };
    const state = volumes.reduce((w, v) => (rank[v.state] > rank[w] ? v.state : w), volumes.length ? 'ok' : 'unknown');
    const warning = errors.length ? `disk free space NOT measured (${errors.join('; ')}); new sessions are allowed but nothing guards the disk` : null;
    if (warning && warning !== this.view?.warning) this.log(`WARNING ${warning}`);
    this.view = { at: this.now(), state, critical: this.critical(), volumes, warning };
    return this.view;
  }

  /** The refusal for a new session or worker, or null. Verbatim for the manager. */
  refusal() {
    const low = (this.view?.volumes ?? []).filter((v) => v.state === 'low' || v.state === 'critical');
    if (!low.length) return null;
    return low.map((v) => `disk low: ${fmtGB(v.free)} free on ${v.volume}, need ${fmtGB(v.need)}; clean worktrees`).join('; ')
      + ' (this runner starts no new sessions or workers until there is room; running sessions continue)';
  }
}
