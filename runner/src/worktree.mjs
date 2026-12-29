/*
 * Git for manager/worker teams: one worktree and branch per worker, merges that
 * refuse rather than half-happen, and cleanup that never throws work away.
 *
 * Every call is `git` with an argument vector (execFile, no shell), so a branch
 * or path can never be read as a command. The runner OWNS the worktrees it
 * makes: they live under its own directory (config `worktreeRoot`, default
 * `<config dir>/worktrees`), never inside a project's committed tree.
 *
 * The rules this file keeps:
 *   - A merge is tried in git's own scratch space first (`merge-tree
 *     --write-tree`, which touches no checkout). A conflict there is a refusal
 *     with the file list, and the target checkout is never left mid-merge.
 *   - The target checkout must be on the branch we think it is, with no
 *     uncommitted changes to tracked files. Someone else's edits are never
 *     merged over.
 *   - Nothing rewrites history. Branches are deleted with `-d` (refuses if
 *     unmerged) unless the caller explicitly discards; `git worktree list` is
 *     read before any branch is deleted, so a branch checked out anywhere else
 *     is left alone (this box's rule, feedback_concurrent_sessions.md).
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readdir, rename, stat, writeFile, rm, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, isAbsolute } from 'node:path';
import { ancestorsIn, reapWorker } from './procguard.mjs';
import { linkedWorktree, worktreesFromFiles } from './repofiles.mjs';

/** A large checkout (LFS, many files) takes minutes: two minutes killed worker starts at 5%. */
export const DEFAULT_GIT_TIMEOUT_MS = 600_000;
/** `git worktree add` writes the whole checkout: ~6,000 files on a slow Windows disk outlast 10 minutes. */
export const DEFAULT_WORKTREE_ADD_TIMEOUT_MS = 1_800_000;
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const KILL_GRACE_MS = 5_000;

/** A whole number of ms a timer can hold, else null. */
function timerMs(v) {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 && n <= 2_147_483_647 ? n : null;
}

/** env CASA_GIT_TIMEOUT_MS when usable, else the default. */
export function gitTimeoutMs(env = process.env) {
  return timerMs(env.CASA_GIT_TIMEOUT_MS) ?? DEFAULT_GIT_TIMEOUT_MS;
}

/**
 * The two time limits, in ms. env wins over the runner config
 * (`gitTimeoutSeconds`, `worktreeAddTimeoutSeconds`), which wins over the
 * default. `worktree add` never defaults to less than the other git commands.
 */
export function gitTimeouts(env = process.env, config = {}) {
  const sec = (v) => (v == null ? null : timerMs(Math.round(v * 1000)));
  const git = timerMs(env.CASA_GIT_TIMEOUT_MS) ?? sec(config.gitTimeoutSeconds) ?? DEFAULT_GIT_TIMEOUT_MS;
  const worktreeAdd = timerMs(env.CASA_GIT_WORKTREE_TIMEOUT_MS) ?? sec(config.worktreeAddTimeoutSeconds) ?? Math.max(DEFAULT_WORKTREE_ADD_TIMEOUT_MS, git);
  return { git, worktreeAdd };
}

/**
 * git and everything it started: `worktree add` checks out in child processes
 * (and LFS filters under those), which outlive a kill of git alone and go on
 * filling the worktree. POSIX: the process group. Windows: git by its handle,
 * then what it started, by the reaper's rules (procguard.mjs: never a process
 * that only seems its child because a pid was reused). Resolves when done.
 */
async function killTree(child, signal, since) {
  if (process.platform === 'win32') {
    child.kill('SIGKILL');
    await reapWorker({ pid: child.pid, since, until: Date.now() + 1000, protect: (procs) => ancestorsIn(procs) });
    return;
  }
  try { process.kill(-child.pid, signal); } catch { /* already gone */ }
}

/**
 * Runs git and resolves { code, stdout, stderr }; never rejects on a non-zero
 * exit. Past the time limit the whole process tree is killed, and the result
 * (resolved once it is gone) also carries timedOut: true.
 */
export function runGit(args, { cwd, env, timeoutMs = gitTimeoutMs(), limit = 'env CASA_GIT_TIMEOUT_MS' } = {}) {
  return new Promise((resolve) => {
    const out = { stdout: [], stderr: [] };
    let bytes = 0;
    let timedOut = false;
    let overflow = false;
    const timers = [];
    const since = Date.now();
    let killing = null;   // the first kill: the result waits for it
    const kill = (signal) => { const k = killTree(child, signal, since); killing ??= k; };
    const done = async (code) => {
      await killing;
      for (const t of timers) clearTimeout(t);
      const stdout = Buffer.concat(out.stdout).toString();
      let stderr = Buffer.concat(out.stderr).toString();
      if (timedOut) stderr = `timed out after ${Math.round(timeoutMs / 1000)} s (${limit})\n${stderr}`;
      resolve({ code: timedOut || overflow ? code || 1 : code, stdout, stderr, ...(timedOut ? { timedOut } : {}) });
    };
    let child;
    try {
      child = spawn('git', args, { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
    } catch (e) { out.stderr.push(Buffer.from(e.message)); done(1); return; }
    for (const k of ['stdout', 'stderr']) {
      child[k].on('data', (d) => {
        bytes += d.length;
        if (bytes <= MAX_OUTPUT_BYTES) out[k].push(d);
        else if (!overflow) { overflow = true; kill('SIGKILL'); }
      });
    }
    timers.push(setTimeout(() => {
      timedOut = true;
      kill('SIGTERM');
      timers.push(setTimeout(() => {
        kill('SIGKILL');
        // A process that left the group can still hold the pipes open.
        timers.push(setTimeout(() => { child.stdout.destroy(); child.stderr.destroy(); }, KILL_GRACE_MS));
      }, KILL_GRACE_MS));
    }, timeoutMs));
    child.on('error', (e) => { out.stderr.push(Buffer.from(e.message)); });
    child.on('close', (code) => done(typeof code === 'number' && code >= 0 ? code : 1));
  });
}

/** A short branch-safe slug from a task. */
export function slug(text, n = 32) {
  return String(text ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, n).replace(/-+$/, '') || 'task';
}

export const INITIAL_COMMIT_MESSAGE = 'Initial commit (created by casa so workers can start)';
export const MAX_INITIAL_FILE_BYTES = 5 * 1024 * 1024;
const DENY_DIRS = new Set(['secrets', '.aws', '.ssh', 'node_modules', 'dist', 'build', '.venv', '__pycache__']);
const DENY_FILE = [
  /^\.env/i, /\.(pem|key|p12|pfx|p8|kdbx)$/i, /^id_rsa/i, /^id_ed25519/i, /^credentials/i,
  /^\.?(npmrc|netrc|pypirc)$/i, /(^|[._-])tokens?([._-]|$)/i,
];

/** Why a repo-relative path (git's forward slashes) must never be in casa's initial commit, or null. */
export function denylisted(path) {
  const parts = String(path).split('/');
  const name = parts.pop();
  const dir = parts.find((d) => DENY_DIRS.has(d.toLowerCase()));
  if (dir) return `inside ${dir}/`;
  if (DENY_FILE.some((re) => re.test(name))) return 'looks like a secret or credential';
  return null;
}

/**
 * Whether two paths name the same place. git prints forward slashes on
 * Windows (C:/Users/...) where node's join() gives backslashes, and Windows
 * paths are case-insensitive: compared raw, a worker's worktree was never
 * found in `git worktree list`, so cleanup said "removed" and left it on disk
 * with its branch "kept: checked out at" it (Work PC, 2026-12-09).
 */
export function samePath(a, b, platform = process.platform) {
  if (!a || !b) return false;
  const norm = (p) => {
    let s = String(p).replace(/\\/g, '/').replace(/\/+$/, '');
    if (platform === 'win32' || /^[a-zA-Z]:\//.test(s)) s = s.toLowerCase();
    return s;
  };
  return norm(a) === norm(b);
}

/**
 * `<worktree>.leftover-<commit>`: a worktree being removed, or what is left of
 * one. The commit is the one it was at, so its files can be compared later.
 */
const LEFTOVER = /^(.+)\.leftover-([0-9a-f]{7,40}|unknown)(?:-\d+)?$/;

/** { path, commit } of the worktree a left-over folder comes from (commit null when unknown), or null for any other folder. */
export function leftoverOf(dir) {
  const m = LEFTOVER.exec(String(dir));
  return m && { path: m[1], commit: m[2] === 'unknown' ? null : m[2] };
}

function leftoverPath(path, commit) {
  const p = `${path}.leftover-${commit ? commit.slice(0, 12) : 'unknown'}`;
  let free = p;
  for (let i = 2; existsSync(free); i++) free = `${p}-${i}`;
  return free;
}

export class Worktrees {
  /**
   * @param {object} o
   * @param {string} o.root          where worktrees live (runner-owned)
   * @param {Function} [o.git]       (args, {cwd, env, timeoutMs, limit}) => {code, stdout, stderr}
   * @param {Function} [o.timeouts]  () => {git, worktreeAdd} in ms, asked at every call (so a change applies live)
   * @param {Function} [o.skipLfs]   (top) => true when `worktree add` must not download LFS content there
   * @param {Record<string,string>} [o.env]  git's env (no secrets needed; built by the caller)
   */
  constructor(o) {
    this.root = o.root;
    this.git = o.git ?? runGit;
    this.env = o.env;
    this.timeouts = o.timeouts ?? (() => gitTimeouts());
    this.skipLfs = o.skipLfs ?? (() => false);
  }

  async g(cwd, ...args) { return this.git(args, { cwd, env: this.env, timeoutMs: this.timeouts().git }); }

  async must(cwd, ...args) {
    const r = await this.g(cwd, ...args);
    if (r.code !== 0) throw new Error(`git ${args[0]} failed: ${(r.stderr || r.stdout).trim().slice(0, 400)}`);
    return r.stdout.trim();
  }

  /**
   * `git worktree add <flags> <path> <ref>`, with its own, longer time limit.
   * One that timed out leaves a partial (and locked) checkout; retries would
   * pile up full copies, so it is removed, with the branch this call made. A
   * path that already held files is not ours. The result's stderr says, right
   * under the timeout, whether that left anything behind.
   *
   * core.fsmonitor=false: a new checkout gains nothing from a file watcher,
   * and one that stays running can hold the command open. This command only.
   *
   * git-lfs downloads and writes every tracked binary during the checkout. A
   * project set to skip that (skipLfs) gets pointer files, and the result says
   * so (`lfs`) when the repository has LFS rules, so nobody takes a pointer
   * for the file. The default is the full checkout.
   */
  async addWorktree(top, path, { newBranch = null, ref }) {
    const occupied = await readdir(path).then((f) => f.length > 0, (e) => e.code !== 'ENOENT');
    const newRef = newBranch && `refs/heads/${newBranch}`;
    const hadBranch = newRef ? (await this.g(top, 'rev-parse', '--verify', '--quiet', newRef)).code === 0 : true;
    const skip = Boolean(this.skipLfs(top));
    const r = await this.git(['-c', 'core.fsmonitor=false', 'worktree', 'add', ...(newBranch ? ['-b', newBranch] : []), path, ref], {
      cwd: top, env: skip ? { ...(this.env ?? process.env), GIT_LFS_SKIP_SMUDGE: '1' } : this.env, timeoutMs: this.timeouts().worktreeAdd,
      limit: 'runner config worktreeAddTimeoutSeconds, or env CASA_GIT_WORKTREE_TIMEOUT_MS',
    });
    if (skip && r.code === 0) r.lfs = await this.lfsNote(top, ref);
    if (!r.timedOut) return r;
    const [first, ...rest] = r.stderr.trim().split('\n');
    const note = occupied
      ? `${path} already held files before this call, so it was left as it is`
      : await this.removeHalfMade(top, path, hadBranch ? null : newBranch).catch((e) => `cleanup was incomplete: ${e.message}`);
    r.stderr = [first, note, ...rest].join('\n');
    return r;
  }

  /** The sentence for a worktree made without LFS content, or null when `ref` has no LFS rules. */
  async lfsNote(top, ref) {
    const r = await this.g(top, 'grep', '-q', '-e', 'filter=lfs', ref, '--', ':(glob)**/.gitattributes');
    if (r.code === 1) return null;
    return `This project skips git LFS downloads when a worktree is made (runner config lfs "skip"): files tracked by LFS may be small pointer files here, not their content. ` +
      `Before you use, build with or test against any of them, run \`git lfs pull --include="<paths>"\` (or \`git lfs pull\` for all).`;
  }

  /** Clears what a killed `worktree add` left; returns the sentence that says how it went. */
  async removeHalfMade(top, path, branch) {
    const left = [];
    // --force twice: git locks a worktree while it is still being added.
    await this.g(top, 'worktree', 'remove', '--force', '--force', path);
    try {
      // Windows lets go of a killed process's files a moment late.
      await rm(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch (e) {
      left.push(`the partial worktree ${path} could not be removed: ${e.message}`);
    }
    // git may still list it (and hold its branch) if `remove` refused the half-made directory.
    if (!left.length && (await this.list(top)).some((w) => samePath(w.path, path))) {
      await this.g(top, 'worktree', 'unlock', path);
      await this.g(top, 'worktree', 'prune');
    }
    if (branch && (await this.g(top, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`)).code === 0) {
      const d = await this.g(top, 'branch', '-D', branch);
      if (d.code !== 0) left.push(`branch ${branch} could not be deleted: ${d.stderr.trim()}`);
    }
    return left.length ? `cleanup was incomplete: ${left.join('; ')}` : 'the half-made worktree was removed, so a retry starts clean';
  }

  /** The repository a directory sits in: { top, sub } or null for a non-git project. */
  async repoOf(dir) {
    const r = await this.g(dir, 'rev-parse', '--show-toplevel');
    if (r.code !== 0) return null;
    const top = r.stdout.trim();
    const sub = relative(top, dir);
    return { top, sub: sub && !sub.startsWith('..') && !isAbsolute(sub) ? sub : '' };
  }

  /** The branch checked out in a directory, or null if detached. */
  async branchOf(dir) {
    const r = await this.g(dir, 'symbolic-ref', '--quiet', '--short', 'HEAD');
    return r.code === 0 ? r.stdout.trim() : null;
  }

  /** `git status --porcelain` paths. Not trimmed: the leading status column is significant. */
  async porcelain(dir, ...extra) {
    const r = await this.g(dir, 'status', '--porcelain', ...extra);
    if (r.code !== 0) throw new Error(`git status failed: ${(r.stderr || r.stdout).trim().slice(0, 300)}`);
    return r.stdout.split('\n').filter((l) => l.length > 3).map((l) => l.slice(3));
  }

  /** Tracked files with uncommitted changes (untracked files do not block a merge). */
  dirtyTracked(dir) { return this.porcelain(dir, '--untracked-files=no'); }

  /** Everything uncommitted, untracked included: what a cleanup would lose. */
  dirtyAll(dir) { return this.porcelain(dir); }

  /** `git worktree list --porcelain`, as [{ path, branch }], main checkout first: from git's files, or git itself when they are unusual. */
  async list(top) {
    const files = worktreesFromFiles(top);
    if (files) return files;
    const out = await this.must(top, 'worktree', 'list', '--porcelain');
    const items = [];
    let cur = null;
    for (const line of out.split('\n')) {
      if (line.startsWith('worktree ')) { cur = { path: line.slice(9), branch: null }; items.push(cur); }
      else if (cur && line.startsWith('branch ')) cur.branch = line.slice(7).replace(/^refs\/heads\//, '');
    }
    return items;
  }

  /** True when HEAD resolves to a commit. */
  async hasHead(top) { return (await this.g(top, 'rev-parse', '--verify', '--quiet', 'HEAD^{commit}')).code === 0; }

  /**
   * A repo with no commits has nothing to start a worker from. Make an initial
   * commit of what is NOT ignored, minus a hard denylist (secrets, build output,
   * big files). Does nothing when HEAD exists. Never changes the repo's config
   * or ignore files. Returns null (nothing done) or { files, skipped: [{path, why}] }.
   * Throws a clear Error if the commit cannot be made.
   */
  async ensureInitialCommit(top) {
    if (await this.hasHead(top)) return null;
    const fail = (why) => new Error(`${top} is a git repository with no commits, and casa could not create an initial commit for the worker: ${why}`);
    const ls = await this.g(top, '--literal-pathspecs', 'ls-files', '-z', '--others', '--exclude-standard');
    if (ls.code !== 0) throw fail((ls.stderr || ls.stdout).trim().slice(0, 300));
    const skipped = [];
    const keep = [];
    for (const path of ls.stdout.split('\0').filter(Boolean)) {
      if (path.endsWith('/')) { skipped.push({ path, why: 'nested git repository or submodule' }); continue; }
      const why = denylisted(path);
      if (why) { skipped.push({ path, why }); continue; }
      let size = 0;
      try { size = (await stat(join(top, path))).size; } catch (e) { skipped.push({ path, why: `unreadable (${e.code ?? e.message})` }); continue; }
      if (size > MAX_INITIAL_FILE_BYTES) { skipped.push({ path, why: `larger than ${MAX_INITIAL_FILE_BYTES / 1024 / 1024} MB` }); continue; }
      keep.push(path);
    }
    if (keep.length) {
      const dir = await mkdtemp(join(tmpdir(), 'casa-init-'));
      const list = join(dir, 'paths');
      try {
        await writeFile(list, keep.join('\0') + '\0');
        const add = await this.g(top, '--literal-pathspecs', 'add', '--pathspec-from-file=' + list, '--pathspec-file-nul');
        if (add.code !== 0) { await this.g(top, 'read-tree', '--empty'); throw fail(`git add: ${(add.stderr || add.stdout).trim().slice(0, 300)}`); }
      } finally { await rm(dir, { recursive: true, force: true }); }
    }
    // Verify before committing: nothing denylisted may be staged, whoever staged it.
    const staged = (await this.g(top, 'diff', '--cached', '--name-only', '-z')).stdout.split('\0').filter(Boolean);
    const bad = staged.filter((f) => denylisted(f));
    if (bad.length) {
      await this.g(top, 'read-tree', '--empty');
      throw fail(`refused: denylisted files were staged (${bad.slice(0, 5).join(', ')}); the index was cleared and nothing was committed`);
    }
    const cfg = [];
    if (!(await this.g(top, 'config', 'user.name')).stdout.trim()) cfg.push('-c', 'user.name=casa');
    if (!(await this.g(top, 'config', 'user.email')).stdout.trim()) cfg.push('-c', 'user.email=casa@localhost');
    const c = await this.g(top, ...cfg, '-c', 'commit.gpgsign=false', 'commit', '--no-verify', '--allow-empty', '-q', '-m', INITIAL_COMMIT_MESSAGE);
    if (c.code !== 0) throw fail((c.stderr || c.stdout).trim().slice(0, 300));
    return { files: staged.length, skipped };
  }

  /**
   * A new worktree on a new branch, from `fromBranch`'s tip.
   * Returns { path, branch, base } where base is the commit it started from.
   */
  async create({ top, project, id, task, fromBranch }) {
    const branch = `casa/${id}-${slug(task, 24)}`;
    const path = join(this.root, slug(project, 40), id);
    await mkdir(dirname(path), { recursive: true });
    const initial = await this.ensureInitialCommit(top);
    const base = await this.must(top, 'rev-parse', '--verify', `${fromBranch}^{commit}`);
    const r = await this.addWorktree(top, path, { newBranch: branch, ref: base });
    if (r.code !== 0) throw new Error(`git worktree add failed: ${(r.stderr || r.stdout).trim().slice(0, r.timedOut ? 900 : 400)}`);
    return { path, branch, base, initial, ...(r.lfs ? { lfs: r.lfs } : {}) };
  }

  /**
   * Put back a worker's worktree that is gone (disk hygiene released it, or
   * someone removed it) at the same path, so its next session has somewhere
   * to run. In order:
   *   1. its local branch still exists: `git worktree add <path> <branch>`;
   *   2. only `origin/<branch>` has it (the branch was deleted locally, e.g.
   *      after a merge): the local branch is recreated at that tip;
   *   3. neither (merged and deleted everywhere): a FRESH branch of the same
   *      name from the first of `fallback` that resolves (the merge target,
   *      then main/master). The caller tells the manager.
   * Returns { path, branch, how: 'branch'|'origin'|'fresh', from, base }.
   * Throws with every reason when none works.
   */
  async restore({ top, path, branch, fallback = [] }) {
    await this.g(top, 'worktree', 'prune');
    await mkdir(dirname(path), { recursive: true });
    // A removal cut short (removeTree) can still hold the branch in its left-over folder: let go of it, no file changes.
    const half = (await this.list(top)).find((w) => w.branch === branch && samePath(leftoverOf(w.path)?.path, path));
    if (half) await this.g(half.path, 'checkout', '--quiet', '--detach');
    const has = async (ref) => (await this.g(top, 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`)).code === 0;
    const why = [];
    if (await has(`refs/heads/${branch}`)) {
      const r = await this.addWorktree(top, path, { ref: branch });
      if (r.code === 0) return { path, branch, how: 'branch', from: branch, base: await this.must(path, 'rev-parse', 'HEAD'), ...(r.lfs ? { lfs: r.lfs } : {}) };
      // A branch that exists but cannot be checked out (checked out elsewhere): no silent fallback.
      throw new Error(`git worktree add ${branch} failed: ${(r.stderr || r.stdout).trim().slice(0, r.timedOut ? 900 : 400)}`);
    }
    why.push(`no local branch ${branch}`);
    let remote = `refs/remotes/origin/${branch}`;
    if (!(await has(remote))) {
      // Not known locally: ask origin once (a branch pushed from elsewhere). No origin = nothing to ask.
      const o = await this.g(top, 'remote', 'get-url', 'origin');
      if (o.code === 0) {
        const f = await this.g(top, 'fetch', '--quiet', 'origin', `+refs/heads/${branch}:${remote}`);
        if (f.code !== 0) why.push(`origin has no ${branch} (${(f.stderr || f.stdout).trim().split('\n').pop()?.slice(0, 160) || `fetch exit ${f.code}`})`);
      } else why.push('no remote origin');
    }
    if (await has(remote)) {
      const r = await this.addWorktree(top, path, { newBranch: branch, ref: remote });
      if (r.code === 0) return { path, branch, how: 'origin', from: `origin/${branch}`, base: await this.must(path, 'rev-parse', 'HEAD'), ...(r.lfs ? { lfs: r.lfs } : {}) };
      // Too slow is not "origin's copy is unusable": a fresh branch would leave its work behind.
      if (r.timedOut) throw new Error(`git worktree add from origin/${branch} failed: ${r.stderr.trim().slice(0, 900)}`);
      why.push(`git worktree add from origin/${branch} failed: ${(r.stderr || r.stdout).trim().slice(0, 200)}`);
    }
    const tried = [];
    for (const f of [...new Set(fallback.filter(Boolean))]) {
      tried.push(f);
      if (!(await has(f))) continue;
      const base = await this.must(top, 'rev-parse', '--verify', `${f}^{commit}`);
      const r = await this.addWorktree(top, path, { newBranch: branch, ref: base });
      if (r.code === 0) return { path, branch, how: 'fresh', from: f, base, ...(r.lfs ? { lfs: r.lfs } : {}) };
      why.push(`git worktree add from ${f} failed: ${(r.stderr || r.stdout).trim().slice(0, 200)}`);
      break;
    }
    if (!tried.length) why.push('no main branch to start a fresh worktree from');
    else if (!why.some((w) => w.startsWith('git worktree add from'))) why.push(`none of ${tried.join(', ')} exists to start a fresh worktree from`);
    throw new Error(why.join('; '));
  }

  /** Commits on `branch` that `target` lacks, newest first, as "sha subject". */
  async ahead(top, target, branch) {
    const out = await this.must(top, 'log', '--format=%h %s', `${target}..${branch}`);
    return out ? out.split('\n') : [];
  }

  /** Files `branch` changed since it left `base`. */
  async changed(top, base, branch) {
    const out = await this.must(top, 'diff', '--name-only', `${base}...${branch}`);
    return out ? out.split('\n') : [];
  }

  /**
   * Merge `branch` into the branch checked out at `checkout`, or refuse.
   *   { ok: true, how: 'fast-forward'|'merge'|'nothing', head }
   *   { ok: false, reason, conflicts? }
   */
  async merge({ checkout, target, branch, message }) {
    const on = await this.branchOf(checkout);
    if (on !== target) return { ok: false, reason: `the checkout at ${checkout} is on ${on ?? 'a detached HEAD'}, not ${target}; refusing to merge into it` };
    const dirty = await this.dirtyTracked(checkout);
    if (dirty.length) return { ok: false, reason: `${checkout} has uncommitted changes to tracked files (${dirty.slice(0, 5).join(', ')}${dirty.length > 5 ? ', …' : ''}); refusing to merge over someone's work` };
    const pending = await this.g(checkout, 'rev-parse', '-q', '--verify', 'MERGE_HEAD');
    if (pending.code === 0) return { ok: false, reason: `${checkout} is already in the middle of a merge; refusing` };
    const ahead = await this.ahead(checkout, target, branch);
    if (!ahead.length) return { ok: true, how: 'nothing', head: await this.must(checkout, 'rev-parse', 'HEAD') };

    // Dry run in git's own object store: no checkout is touched.
    const trial = await this.g(checkout, 'merge-tree', '--write-tree', '--name-only', '--no-messages', target, branch);
    if (trial.code === 1) {
      const conflicts = trial.stdout.trim().split('\n').slice(1).filter(Boolean);
      return { ok: false, reason: `merging ${branch} into ${target} conflicts`, conflicts };
    }
    if (trial.code !== 0) return { ok: false, reason: `git merge-tree failed: ${(trial.stderr || trial.stdout).trim().slice(0, 300)}` };

    const isAncestor = (await this.g(checkout, 'merge-base', '--is-ancestor', target, branch)).code === 0;
    // A merge commit needs an identity; a box with none configured gets the runner's.
    const who = (await this.g(checkout, 'config', 'user.email')).code === 0 ? [] : ['-c', 'user.name=casa-runner', '-c', 'user.email=casa-runner@localhost'];
    const r = isAncestor
      ? await this.g(checkout, 'merge', '--ff-only', branch)
      : await this.g(checkout, ...who, 'merge', '--no-ff', '--no-edit', '-m', message || `Merge ${branch}`, branch);
    if (r.code !== 0) {
      // A race with someone else's commit. Never leave the checkout mid-merge.
      await this.g(checkout, 'merge', '--abort');
      return { ok: false, reason: `git merge failed and was aborted: ${(r.stderr || r.stdout).trim().slice(0, 300)}` };
    }
    return { ok: true, how: isAncestor ? 'fast-forward' : 'merge', head: await this.must(checkout, 'rev-parse', 'HEAD') };
  }

  /**
   * Remove a worker's worktree, and its branch when that loses nothing.
   *   discard=false: a worktree with uncommitted work is KEPT; a branch with
   *                  commits `keepIfAhead` lacks is KEPT.
   *   discard=true:  the manager chose to throw the work away.
   * Returns { removed, kept: [...reasons], branchDeleted, left? }. `left`: the
   * folder holding what could not be deleted of a removed worktree.
   */
  async cleanup({ top, path, branch, keepIfAhead, discard = false }) {
    const kept = [];
    let removed = false;
    let branchDeleted = false;
    let left = null;
    const listed = await this.list(top);
    const wt = listed.find((w) => samePath(w.path, path));
    if (wt) {
      const dirty = discard ? [] : await this.dirtyAll(path);
      if (dirty.length) kept.push(`worktree ${path} kept: ${dirty.length} uncommitted file(s)`);
      else {
        const r = await this.removeTree(top, path, { discard });
        ({ removed, left } = r);
        if (r.why) kept.push(r.why);
      }
    } else {
      removed = true;
      const broken = linkedWorktree(path)?.broken;
      if (broken) { left = path; kept.push(`${path} is still there but is no git worktree: ${broken}`); }
    }
    if (branch) {
      // Fresh list: is the branch still checked out anywhere (another worktree, the main checkout)?
      const elsewhere = (await this.list(top)).find((w) => w.branch === branch);
      if (elsewhere) kept.push(`branch ${branch} kept: checked out at ${elsewhere.path}`);
      else {
        const exists = (await this.g(top, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`)).code === 0;
        if (exists) {
          const unmerged = !discard && keepIfAhead ? await this.ahead(top, keepIfAhead, branch) : [];
          if (unmerged.length) kept.push(`branch ${branch} kept: ${unmerged.length} commit(s) not in ${keepIfAhead}`);
          else {
            // -D only once nothing can be lost: discarded on purpose, or checked
            // just above to hold no commit `keepIfAhead` lacks (`-d` would judge
            // against whatever HEAD the main checkout has, not the merge target).
            const r = await this.g(top, 'branch', discard || keepIfAhead ? '-D' : '-d', branch);
            if (r.code === 0) branchDeleted = true; else kept.push(`branch ${branch} kept: ${(r.stderr || r.stdout).trim().slice(0, 200)}`);
          }
        }
      }
    }
    return { removed, kept, branchDeleted, ...(left ? { left } : {}) };
  }

  /**
   * `git worktree remove` in two steps. Once git starts deleting it drops the
   * registration even when a file cannot be deleted (in use, a path too long
   * for Windows), leaving a folder that is no worktree in the worktree's
   * place. So it is renamed first: with a file in use Windows refuses that
   * with nothing deleted, and after it whatever cannot be deleted is out of
   * the way of a resume. Git refuses both steps for a locked worktree.
   * Returns { removed, left, why }.
   */
  async removeTree(top, path, { discard = false } = {}) {
    const wt = (...a) => this.g(top, '-c', 'core.longpaths=true', 'worktree', ...a);
    const said = (r) => (r.stderr || r.stdout).trim().slice(0, 200);
    let at = path;
    if (!leftoverOf(path)) {
      const tip = linkedWorktree(path)?.tip ?? ((await this.g(path, 'rev-parse', '--verify', '--quiet', 'HEAD')).stdout.trim() || null);
      const aside = leftoverPath(path, tip);
      const m = await wt('move', path, aside);
      if (m.code === 0) at = aside;
      else if (!discard) return { removed: false, left: null, why: `worktree ${path} not removed: ${said(m)}` };
    }
    const r = await wt('remove', ...(discard ? ['--force'] : []), at);
    if (!existsSync(at)) return { removed: true, left: null, why: null };
    if ((await this.list(top)).some((w) => samePath(w.path, at))) {
      // Refused before anything was deleted (it changed since we looked).
      const back = at === path ? null : await wt('move', at, path);
      return { removed: false, left: null, why: `worktree ${path} not removed: ${said(r)}${back?.code ? `; it is now at ${at} (moving it back failed: ${said(back)})` : ''}` };
    }
    await this.dropDeadPointer(at);
    return { removed: true, left: at, why: `worktree ${path} removed, but not all of its files could be deleted; the rest is in ${at}: ${said(r) || 'git gave no reason'}` };
  }

  /** The .git file of a folder that is no worktree any more names a git dir a restored worktree may get again: it must not point there. */
  async dropDeadPointer(dir) {
    if (linkedWorktree(dir)?.broken) await rm(join(dir, '.git'), { force: true }).catch(() => {});
  }

  /**
   * Moves what is left of a worker's worktree (a folder git no longer knows)
   * to a left-over sibling, so the worktree can be put back at `path`. Nothing
   * is deleted. Returns the new path; throws with the reason.
   */
  async setAside({ top, path, branch }) {
    const entry = (await this.must(top, 'worktree', 'list', '--porcelain')).split(/\n\n+/).find((e) => samePath(/^worktree (.+)$/m.exec(e)?.[1], path));
    const lock = entry && /^locked ?(.*)$/m.exec(entry);
    if (lock) throw new Error(`it is locked (git worktree lock${lock[1] ? `: ${lock[1]}` : ''})`);
    let tip = null;
    for (const ref of [`refs/heads/${branch}`, `refs/remotes/origin/${branch}`]) tip ||= (await this.g(top, 'rev-parse', '--verify', '--quiet', ref)).stdout.trim();
    await this.dropDeadPointer(path);
    const aside = leftoverPath(path, tip);
    try { await rename(path, aside); } catch (e) {
      throw new Error(['EBUSY', 'EPERM', 'EACCES'].includes(e.code) ? `a file in it is probably in use, close what uses it and try again (${e.message})` : e.message);
    }
    return aside;
  }

  /**
   * The files in `dir` that `commit` does not hold as they are and git does
   * not ignore: what deleting that folder would lose. Missing files are no
   * loss. `dir` need not be a worktree: git compares it with the commit
   * through a throwaway index, changing neither it nor the repository.
   */
  async notInCommit(top, commit, dir) {
    const tmp = await mkdtemp(join(tmpdir(), 'casa-init-'));
    const env = { ...(this.env ?? process.env), GIT_INDEX_FILE: join(tmp, 'index') };
    const git = async (...a) => {
      const r = await this.git(['-c', 'core.fsmonitor=false', '-c', 'core.longpaths=true', `--work-tree=${dir}`, ...a], { cwd: top, env, timeoutMs: this.timeouts().git });
      if (r.code !== 0) throw new Error(`git ${a[0]} failed: ${(r.stderr || r.stdout).trim().slice(0, 200)}`);
      return r.stdout;
    };
    try {
      await git('read-tree', commit);
      // A deleted .gitignore still counts: git reads it from the index only when marked so.
      const ignores = (await git('ls-files', '-z', '--deleted', '--', ':(top,glob)**/.gitignore')).split('\0').filter(Boolean);
      for (let i = 0; i < ignores.length; i += 100) await git('update-index', '--skip-worktree', '--', ...ignores.slice(i, i + 100));
      // First column: the commit against the main checkout's HEAD, no matter here. Second: the folder against the commit.
      return (await git('status', '--porcelain', '--untracked-files=all')).split('\n').filter((l) => l.length > 3 && !' D'.includes(l[1])).map((l) => l.slice(3));
    } finally { await rm(tmp, { recursive: true, force: true }); }
  }
}

/**
 * One lock per worktree (by path; a worker without one by sid), shared by
 * everything that removes a worktree (turn-end hygiene, stop/merge cleanup,
 * the janitor, the session-end reaper) and everything that starts a session
 * in one (message_worker, a resume, continueFresh, Devon's Resume, an
 * auto-resume). Work PC 2026-12-09: hygiene removed worker 8a24158c's
 * worktree while its resume was launching into it; the spawn's missing cwd
 * came back from the SDK as "native binary exists but failed to launch".
 *
 *   run(key, fn)  fn runs alone for that key (a promise chain): a launch
 *                 waits for an in-flight release to finish, then restores.
 *   intend(key)   says, synchronously, that a session is about to start
 *                 there; returns the function that withdraws it. A release
 *                 that gets the lock while any intent is held does nothing.
 *   touchedAt(key) the last message/resume intent: the janitor's grace period
 *                 (a first start does not count).
 */
export class WorktreeLocks {
  constructor({ now = Date.now } = {}) {
    this.now = now;
    this.chains = new Map();   // key -> tail promise
    this.intents = new Map();  // key -> count
    this.touched = new Map();  // key -> ms
  }

  static key(path, sid = null) {
    if (!path) return `sid:${sid ?? ''}`;
    let s = String(path).replace(/\\/g, '/').replace(/\/+$/, '');
    if (process.platform === 'win32' || /^[a-zA-Z]:\//.test(s)) s = s.toLowerCase();
    return s;
  }

  run(key, fn) {
    const prev = this.chains.get(key) ?? Promise.resolve();
    const p = prev.then(() => fn());
    const tail = p.catch(() => {});
    this.chains.set(key, tail);
    tail.then(() => { if (this.chains.get(key) === tail) this.chains.delete(key); });
    return p;
  }

  /** Resolves once everything queued for `key` so far has finished. */
  settle(key) { return this.chains.get(key) ?? Promise.resolve(); }

  busy(key) { return this.chains.has(key); }

  intend(key, { touch = true } = {}) {
    this.intents.set(key, (this.intents.get(key) ?? 0) + 1);
    if (touch) this.touched.set(key, this.now());
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const n = (this.intents.get(key) ?? 1) - 1;
      if (n > 0) this.intents.set(key, n); else this.intents.delete(key);
    };
  }

  pending(key) { return this.intents.get(key) ?? 0; }

  touchedAt(key) { return this.touched.get(key) ?? 0; }
}
