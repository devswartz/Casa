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
import { execFile } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { dirname, join, relative, isAbsolute } from 'node:path';

/** Runs git and resolves { code, stdout, stderr }; never rejects on a non-zero exit. */
export function runGit(args, { cwd, env } = {}) {
  return new Promise((resolve) => {
    execFile('git', args, { cwd, env, maxBuffer: 16 * 1024 * 1024, timeout: 120_000 }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
    });
  });
}

/** A short branch-safe slug from a task. */
export function slug(text, n = 32) {
  return String(text ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, n).replace(/-+$/, '') || 'task';
}

export class Worktrees {
  /**
   * @param {object} o
   * @param {string} o.root          where worktrees live (runner-owned)
   * @param {Function} [o.git]       (args, {cwd, env}) => {code, stdout, stderr}
   * @param {Record<string,string>} [o.env]  git's env (no secrets needed; built by the caller)
   */
  constructor(o) {
    this.root = o.root;
    this.git = o.git ?? runGit;
    this.env = o.env;
  }

  async g(cwd, ...args) { return this.git(args, { cwd, env: this.env }); }

  async must(cwd, ...args) {
    const r = await this.g(cwd, ...args);
    if (r.code !== 0) throw new Error(`git ${args[0]} failed: ${(r.stderr || r.stdout).trim().slice(0, 400)}`);
    return r.stdout.trim();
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

  /** `git worktree list --porcelain`, as [{ path, branch }]. */
  async list(top) {
    const out = await this.must(top, 'worktree', 'list', '--porcelain');
    const items = [];
    let cur = null;
    for (const line of out.split('\n')) {
      if (line.startsWith('worktree ')) { cur = { path: line.slice(9), branch: null }; items.push(cur); }
      else if (cur && line.startsWith('branch ')) cur.branch = line.slice(7).replace(/^refs\/heads\//, '');
    }
    return items;
  }

  /**
   * A new worktree on a new branch, from `fromBranch`'s tip.
   * Returns { path, branch, base } where base is the commit it started from.
   */
  async create({ top, project, id, task, fromBranch }) {
    const branch = `casa/${id}-${slug(task, 24)}`;
    const path = join(this.root, slug(project, 40), id);
    await mkdir(dirname(path), { recursive: true });
    const base = await this.must(top, 'rev-parse', '--verify', `${fromBranch}^{commit}`);
    await this.must(top, 'worktree', 'add', '-b', branch, path, base);
    return { path, branch, base };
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
   * Returns { removed, kept: [...reasons], branchDeleted }.
   */
  async cleanup({ top, path, branch, keepIfAhead, discard = false }) {
    const kept = [];
    let removed = false;
    let branchDeleted = false;
    const listed = await this.list(top);
    const wt = listed.find((w) => w.path === path);
    if (wt) {
      const dirty = discard ? [] : await this.dirtyAll(path);
      if (dirty.length) kept.push(`worktree ${path} kept: ${dirty.length} uncommitted file(s)`);
      else {
        const r = await this.g(top, 'worktree', 'remove', ...(discard ? ['--force'] : []), path);
        if (r.code === 0) removed = true; else kept.push(`worktree ${path} not removed: ${(r.stderr || r.stdout).trim().slice(0, 200)}`);
      }
    } else removed = true;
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
    return { removed, kept, branchDeleted };
  }
}
