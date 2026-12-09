/*
 * Remote self-update (feature `update1`): casa's Update button, so Devon never
 * has to be at a machine to move its runner to origin/main.
 *
 *   check()  the tree may be updated: a git checkout, on main, nothing modified.
 *            Fast; runs inside casa's request, so a refusal is the reply.
 *   apply()  fetch; install origin/main's dependencies into a NEW directory
 *            and point node_modules at it (src/deps.mjs: the live install is
 *            never deleted or rewritten in place); fast-forward; and a smoke
 *            check that the NEW code loads and parses the LIVE config. Any
 *            failure points node_modules back, resets to the old commit,
 *            checks the old install still imports, and the runner stays up on
 *            the code it already has in memory.
 *
 * On success the runner exits with EXIT_UPDATED and its supervisor starts the
 * new code: systemd's Restart=always on CT105, runner/windows/casa-runner.ps1
 * on Windows. Nothing here restarts anything itself.
 *
 * Every command goes through `run` (injected), so test/update.test.mjs drives
 * the whole sequence with a fake git and npm.
 */
import { exec, execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { relative } from 'node:path';
import { DEPS, Deps, lockHash, tailLines } from './deps.mjs';

/** The exit code that means "updated, start me again". Distinct from 64 (usage) and 78 (refused env). */
export const EXIT_UPDATED = 42;
/** runner/ in this checkout: where package.json and src/ live. */
export const RUNNER_DIR = fileURLToPath(new URL('..', import.meta.url));
export const BRANCH = 'main';

/**
 * The smoke check, run by the NEW code's node in runner/: every module but the
 * entry point imports (main.mjs has side effects; it gets `node --check`), the
 * three dependencies resolve from the fresh node_modules, and the live config
 * parses with the new parser. Inline on purpose: it must not depend on a file
 * the new commit might have moved.
 */
export const SMOKE = `
const { pathToFileURL } = await import('node:url');
const { readdirSync } = await import('node:fs');
const { join } = await import('node:path');
const src = join(process.cwd(), 'src');
for (const f of readdirSync(src).filter((n) => n.endsWith('.mjs') && n !== 'main.mjs')) await import(pathToFileURL(join(src, f)).href);
for (const d of ['@anthropic-ai/claude-agent-sdk', 'ws', 'zod']) await import(d);
const { loadConfig } = await import(pathToFileURL(join(src, 'config.mjs')).href);
if (process.argv[1]) loadConfig(process.argv[1]);
console.log('smoke ok');
`;

export class UpdateRefused extends Error {}

/**
 * The environment for git and npm during an update: the runner's no-secrets
 * git env, plus what a corporate network needs to reach GitHub and the npm
 * registry (the Work PC): proxies, extra CAs, and npm's own settings. Never
 * an Anthropic variable; main.mjs refuses to start with one anyway.
 */
export const PASS = /^(https?_proxy|no_proxy|all_proxy|node_extra_ca_certs|ssl_cert_file|ssl_cert_dir|git_ssl_cainfo|npm_config_[a-z0-9_]+|programdata|programfiles|programfiles\(x86\)|windir|systemdrive)$/i;
export function updateEnv(base, parent) {
  const env = { ...base };
  for (const [k, v] of Object.entries(parent ?? {})) {
    if (v != null && PASS.test(k) && !/^anthropic_/i.test(k)) env[k] = String(v);
  }
  return env;
}

/**
 * An error for casa's card (which keeps 1500 characters and shows the first
 * line): the summary first, then as much of npm's tail as fits, newest last.
 */
export function fit(summary, output, max = 1500) {
  if (!output) return String(summary).slice(0, max);
  const head = `${summary}\nnpm said (last lines):\n`;
  const lines = String(output).split('\n');
  while (lines.length && head.length + lines.join('\n').length > max) lines.shift();
  return (head + lines.join('\n')).slice(0, max);
}

/** The last few lines of whatever a failed command said. */
function tail(s, n = 6) {
  const lines = String(s ?? '').split(/\r?\n/).map((l) => l.trimEnd())
    .filter((l) => l.trim() && !/^\s+at /.test(l) && !/^Node\.js v/.test(l) && !/^[{}]$/.test(l.trim()));
  return lines.slice(-n).join('\n');
}

/**
 * Runs a command with a fixed argument list. On Windows `npm` is npm.cmd, and
 * since Node 20.12 a .cmd only runs through a shell; its arguments here are
 * constants, never input.
 */
export function makeRun({ env, platform = process.platform } = {}) {
  return (cmd, args, { cwd, timeoutMs = 120_000 } = {}) => new Promise((resolve, reject) => {
    const done = (err, stdout, stderr) => {
      if (!err) return resolve({ stdout: String(stdout), stderr: String(stderr) });
      const label = [cmd === process.execPath ? 'node' : cmd, ...args.map((x) => (x.length > 80 ? '<script>' : x))].join(' ');
      const e = new Error(`${label}: ${tail(stderr) || tail(stdout) || err.message}`.slice(0, 1500));
      e.exitCode = err.code;
      // npm's own words: the last 40 lines (its debug log file is one of only ten kept).
      if (cmd === 'npm') e.output = tailLines(stderr, 40) || tailLines(stdout, 40);
      reject(e);
    };
    const o = { cwd, env, timeout: timeoutMs, maxBuffer: 32 << 20, windowsHide: true };
    if (platform === 'win32' && cmd === 'npm') exec(['npm', ...args].join(' '), o, done);
    else execFile(cmd, args, o, done);
  });
}

export class Updater {
  /**
   * @param {object} o
   * @param {(cmd:string, args:string[], o?:{cwd?:string,timeoutMs?:number}) => Promise<{stdout:string}>} o.run
   * @param {string} [o.runnerDir]   runner/ of this checkout
   * @param {string|null} [o.configPath]   the live config, parsed by the smoke check
   * @param {string} [o.node]        the node binary for the smoke check (this one)
   */
  constructor(o) {
    this.run = o.run;
    this.dir = o.runnerDir ?? RUNNER_DIR;
    this.configPath = o.configPath ?? null;
    this.node = o.node ?? process.execPath;
    this.deps = o.deps ?? new Deps({ dir: this.dir, run: this.run, node: this.node, fs: o.fs, renameRetryMs: o.renameRetryMs });
  }

  async git(args, o = {}) { return (await this.run('git', args, { cwd: this.root ?? this.dir, ...o })).stdout.trim(); }

  /**
   * This checkout's commit, for the hello: `{commit, short, branch, date, dirty, dirtyFiles}`.
   * Dirty means a TRACKED file differs; untracked files (logs, node_modules)
   * do not block a fast-forward and are not counted. Never throws: a runner
   * that is not a checkout says so in `error`.
   */
  async version() {
    try {
      this.root = await this.git(['rev-parse', '--show-toplevel'], { cwd: this.dir });
      const commit = await this.git(['rev-parse', 'HEAD']);
      const branch = await this.git(['rev-parse', '--abbrev-ref', 'HEAD']);
      const date = Number(await this.git(['log', '-1', '--format=%ct', 'HEAD'])) || null;
      // Not this.git(): its trim() would eat the porcelain's leading status column.
      const st = (await this.run('git', ['status', '--porcelain', '--untracked-files=no'], { cwd: this.root })).stdout;
      const files = st.split(/\r?\n/).filter((l) => l.trim()).map((l) => l.slice(3));
      return { commit, short: commit.slice(0, 7), branch, date, dirty: files.length > 0, dirtyFiles: files.slice(0, 10) };
    } catch (e) {
      return { commit: null, short: null, branch: null, date: null, dirty: null, dirtyFiles: [], error: String(e?.message ?? e).slice(0, 300) };
    }
  }

  /** May this tree be updated at all? Throws UpdateRefused saying why. */
  async check() {
    const v = await this.version();
    if (!v.commit) throw new UpdateRefused(`this runner is not running from a git checkout (${v.error})`);
    if (v.branch !== BRANCH) throw new UpdateRefused(`the runner's checkout is on ${v.branch === 'HEAD' ? 'a detached HEAD' : `branch ${v.branch}`}, not ${BRANCH}; switch it back by hand`);
    if (v.dirty) throw new UpdateRefused(`the runner's checkout has uncommitted changes (${v.dirtyFiles.join(', ')}${v.dirtyFiles.length >= 10 ? ', …' : ''}); commit or discard them by hand first`);
    return v;
  }

  /**
   * Fetch and fast-forward to origin/main, install, smoke-check; roll back on
   * any failure. Never throws for a failed step: the result says what happened.
   *
   * @param {object} o
   * @param {string} o.from          the commit check() saw
   * @param {(p:{step:string,text:string}) => void} [o.progress]
   * @param {() => Promise<void>} [o.beforeChange]  runs once, just before the tree changes (force: end live sessions)
   * @returns {Promise<{ok:boolean, changed:boolean, from:string, to:string, commits?:number, error?:string, rolledBack?:boolean, rollbackError?:string|null}>}
   */
  async apply({ from, progress = () => {}, beforeChange = async () => {} }) {
    const say = (step, text) => { try { progress({ step, text }); } catch { /* progress is best-effort */ } };
    const short = (c) => String(c).slice(0, 7);
    say('fetch', `Fetching origin/${BRANCH}`);
    let target;
    try {
      await this.git(['fetch', '--quiet', 'origin', BRANCH], { timeoutMs: 180_000 });
      target = await this.git(['rev-parse', `refs/remotes/origin/${BRANCH}`]);
    } catch (e) {
      say('failed', `Fetch failed; nothing changed`);
      return { ok: false, changed: false, from, to: from, error: e.message, rolledBack: false, rollbackError: null };
    }
    if (target === from) { say('done', `Already on ${short(from)}, origin/${BRANCH}'s head`); return { ok: true, changed: false, from, to: from, commits: 0 }; }
    const ff = await this.git(['merge-base', '--is-ancestor', from, target]).then(() => true, () => false);
    if (!ff) {
      const ahead = await this.git(['merge-base', '--is-ancestor', target, from]).then(() => true, () => false);
      const why = ahead ? `this checkout (${short(from)}) already contains origin/${BRANCH} (${short(target)}) and more` : `origin/${BRANCH} (${short(target)}) is not a fast-forward of ${short(from)}`;
      say(ahead ? 'done' : 'failed', `${why}; nothing changed`);
      return ahead ? { ok: true, changed: false, from, to: from, commits: 0 } : { ok: false, changed: false, from, to: from, error: why, rolledBack: false, rollbackError: null };
    }
    const commits = Number(await this.git(['rev-list', '--count', `${from}..${target}`]).catch(() => NaN));
    // What has changed so far, undone in reverse on failure.
    let prev = null; let merged = false;
    try {
      await beforeChange();
      // 1. The target's dependencies, installed beside the live ones (src/deps.mjs):
      //    built from the target's package.json + lockfile read out of git, BEFORE
      //    the checkout moves, in a fresh directory nothing runs from. A failure
      //    here has changed nothing at all.
      const prefix = await this.git(['rev-parse', '--show-prefix'], { cwd: this.dir });
      const blob = async (f) => (await this.run('git', ['show', `${target}:${prefix}${f}`], { cwd: this.root ?? this.dir })).stdout;
      const pkg = await blob('package.json');
      const lock = await blob('package-lock.json');
      const found = await this.deps.findBuilt(lockHash(lock));
      say('npm', found ? `Dependencies unchanged; reusing ${relative(this.dir, found)}` : 'npm ci --omit=dev into a new install directory (the live node_modules is not touched)');
      const built = found ? { path: found } : await this.deps.prepare({ pkg, lock, npmrc: await this.deps.npmrc() });
      // 2. node_modules -> the new install. Repointing a link never touches the
      //    old install; a legacy plain directory that cannot be moved aside
      //    throws here, still before any change.
      prev = await this.deps.point(built.path);
      say('merge', `Moving ${short(from)} → ${short(target)}${Number.isFinite(commits) ? ` (${commits} commit${commits === 1 ? '' : 's'})` : ''}`);
      // The SHA, not the ref: a fetch racing this one cannot change what lands.
      merged = true;
      await this.git(['merge', '--ff-only', '--quiet', target]);
      say('smoke', 'Checking the new code loads and reads this machine\'s config');
      await this.run(this.node, ['--check', 'src/main.mjs'], { cwd: this.dir });
      await this.run(this.node, ['--input-type=module', '-e', SMOKE, ...(this.configPath ? [this.configPath] : [])], { cwd: this.dir, timeoutMs: 120_000 });
      const now = await this.git(['rev-parse', 'HEAD']);
      if (now !== target) throw new Error(`HEAD is ${short(now)} after the merge, expected ${short(target)}`);
    } catch (e) {
      const touched = merged || !!prev;
      const output = e.output ?? null;
      const error = fit(e.message, output);
      say('rollback', `Failed: ${String(e.message).split('\n')[0].slice(0, 200)}. ${touched ? `Rolling back to ${short(from)}` : 'Nothing was changed'}`);
      const problems = [];
      if (prev) { try { await this.deps.restore(prev); } catch (r) { problems.push(`node_modules could not be pointed back (${r.message})`); } }
      if (merged) { try { await this.git(['reset', '--hard', '--quiet', from]); } catch (r) { problems.push(`git reset to ${short(from)} failed (${String(r.message).split('\n')[0]})`); } }
      // Whatever happened above: does the old code's node_modules still work?
      const missing = await this.deps.missing();
      if (missing.length) problems.push(`runner/node_modules is missing ${missing.join(', ')}`);
      const rollbackError = problems.length ? problems.join('; ') : null;
      say('failed', rollbackError
        ? `ROLLBACK FAILED: ${rollbackError}. The runner is still running ${short(from)} from memory, but needs a hand before its next restart: run \`node src/deps.mjs repair\` in runner/ (Windows: runner\\windows\\repair-node-modules.ps1)${merged ? ` and check the checkout is at ${short(from)}` : ''}.`
        : `${merged || prev ? 'Rolled back' : 'Nothing changed'}; still on ${short(from)}; node_modules checked: ${DEPS.join(', ')} import`);
      return { ok: false, changed: false, from, to: from, error, output, rolledBack: !rollbackError, rollbackError };
    }
    say('done', `Updated ${short(from)} → ${short(target)}; restarting`);
    return { ok: true, changed: true, from, to: target, commits };
  }
}
