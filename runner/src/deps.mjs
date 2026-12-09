/*
 * The runner's dependencies, installed so that a live node_modules is never
 * deleted or rewritten in place (incident 2026-12-09, Work PC): `npm ci` in
 * runner/ while the runner ran failed with EPERM unlinking
 * node_modules\@anthropic-ai\claude-agent-sdk-win32-x64\claude.exe, which every
 * live session is running, after it had already emptied most of node_modules;
 * the rollback's `npm ci` failed the same way, leaving ws missing. Renaming a
 * directory that holds a running .exe fails on NTFS too.
 *
 * The layout:
 *
 *   runner/.deps/<lockhash>-<id>/{package.json, package-lock.json, node_modules/}
 *       one complete install per lockfile, built by `npm ci` in its own fresh
 *       directory (nothing runs from it yet, so nothing can lock it), checked
 *       (every dependency imports) and only then marked done (.casa-deps.json).
 *   runner/node_modules  ->  .deps/<…>/node_modules
 *       a directory JUNCTION on Windows (no admin needed), a relative symlink
 *       elsewhere. Moving to another install repoints the link: removing a
 *       junction never touches its target, so a claude.exe still running from
 *       the old install keeps running, and that install is deleted later by
 *       gc() once nothing holds it.
 *
 * Node resolves `runner/node_modules/ws` through the link and then works from
 * the real path (.deps/…/node_modules/ws), where the rest of that complete tree
 * sits; pnpm's whole layout relies on the same junction behaviour on Windows.
 * A lockfile that did not change between two commits reuses its install, so
 * most updates run no npm at all.
 *
 * A plain node_modules DIRECTORY is the old layout ("legacy"): point() moves it
 * aside (node_modules.legacy-<id>) first. If that rename fails because
 * something runs from it, point() throws DepsLocked before anything changed.
 * patchLegacy() is the repair script's fallback for that case.
 *
 * Node builtins only: this must run when node_modules is broken
 * (`node src/deps.mjs ensure|repair|gc`, used by windows/casa-runner.ps1 and
 * windows/repair-node-modules.ps1).
 */
import { createHash } from 'node:crypto';
import * as realFs from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEPS = ['@anthropic-ai/claude-agent-sdk', 'ws', 'zod'];
export const STORE = '.deps';
export const LINK = 'node_modules';
export const MARKER = '.casa-deps.json';
export const LEGACY = 'node_modules.legacy-';
export const NPM_CI = ['ci', '--omit=dev', '--no-audit', '--no-fund'];
const NPM_TIMEOUT_MS = 15 * 60_000;

/**
 * Run by node with cwd = a directory holding node_modules: imports every
 * dependency and prints the ones that fail as JSON. Always exits 0, so the
 * answer is the output, not an exit code.
 */
export const RESOLVE = `
const missing = [];
for (const d of ${JSON.stringify(DEPS)}) { try { await import(d); } catch (e) { missing.push(d + ' (' + (e && e.code || 'error') + ')'); } }
console.log('CASA_DEPS ' + JSON.stringify(missing));
`;

/** The lockfile's identity; CRLF and LF checkouts of the same lockfile agree. */
export function lockHash(text) {
  return createHash('sha256').update(String(text).replace(/\r\n/g, '\n')).digest('hex').slice(0, 12);
}

/** The last n meaningful lines of a command's output. */
export function tailLines(s, n = 40) {
  return String(s ?? '').split(/\r?\n/).map((l) => l.trimEnd()).filter((l) => l.trim()).slice(-n).join('\n');
}

export class DepsError extends Error {
  constructor(message, { output = '', code } = {}) { super(message); this.output = output; this.code = code; }
}
/** The legacy node_modules directory could not be moved aside; nothing was changed. */
export class DepsLocked extends DepsError {}

export class Deps {
  /**
   * @param {object} o
   * @param {string} o.dir     runner/
   * @param {(cmd:string, args:string[], o?:{cwd?:string,timeoutMs?:number}) => Promise<{stdout:string,stderr?:string}>} o.run
   * @param {string} [o.node]  node for the import check
   * @param {object} [o.fs]    node:fs/promises, or a test double
   * @param {string} [o.platform]
   * @param {(m:string) => void} [o.log]
   */
  constructor(o) {
    this.dir = resolve(o.dir);
    this.run = o.run;
    this.node = o.node ?? process.execPath;
    this.fs = o.fs ?? realFs;
    this.platform = o.platform ?? process.platform;
    this.log = o.log ?? (() => {});
    // A closed session's claude.exe can take a few seconds to exit and let go.
    this.renameTries = o.renameTries ?? 5;
    this.renameRetryMs = o.renameRetryMs ?? 1000;
    this.link = join(this.dir, LINK);
    this.store = join(this.dir, STORE);
  }

  /** Same path? Case-blind on Windows, where C:\ and c:\ are one directory. */
  same(a, b) {
    const n = (p) => (this.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p));
    return n(a) === n(b);
  }

  /** What runner/node_modules is: {kind: 'link'|'dir'|'missing'|'other', target?} (target: the install dir, absolute). */
  async state() {
    let st;
    try { st = await this.fs.lstat(this.link); } catch (e) { if (e.code === 'ENOENT') return { kind: 'missing' }; throw e; }
    if (st.isSymbolicLink()) {
      const t = resolve(this.dir, await this.fs.readlink(this.link));
      return { kind: 'link', target: dirname(t) };
    }
    return { kind: st.isDirectory() ? 'dir' : 'other' };
  }

  /** The dependencies that do NOT import from `cwd` (default runner/): [] when all is well. */
  async missing(cwd = this.dir) {
    let out;
    try { out = (await this.run(this.node, ['--input-type=module', '-e', RESOLVE], { cwd, timeoutMs: 120_000 })).stdout; } catch (e) { return [`the import check itself failed: ${String(e.message).split('\n')[0]}`]; }
    const m = /CASA_DEPS (\[.*\])/.exec(String(out));
    if (!m) return ['the import check printed nothing'];
    return JSON.parse(m[1]);
  }

  async readMarker(install) {
    try { return JSON.parse(await this.fs.readFile(join(install, MARKER), 'utf8')); } catch { return null; }
  }

  /** A finished, still-complete install for this lockfile hash, or null. */
  async findBuilt(hash) {
    let names = [];
    try { names = await this.fs.readdir(this.store); } catch { return null; }
    for (const n of names.filter((x) => x.startsWith(`${hash}-`)).sort().reverse()) {
      const p = join(this.store, n);
      if ((await this.readMarker(p))?.hash !== hash) continue;
      if ((await this.missing(p)).length === 0) return p;
    }
    return null;
  }

  /**
   * An install for this package.json + lockfile: an existing complete one, or
   * a new one built by `npm ci` in a fresh directory. Throws DepsError (with
   * npm's last 40 lines in .output) and leaves runner/node_modules alone.
   * @returns {Promise<{path:string, hash:string, reused:boolean}>}
   */
  async prepare({ pkg, lock, npmrc = null, fresh = false }) {
    const hash = lockHash(lock);
    if (!fresh) {
      const found = await this.findBuilt(hash);
      if (found) return { path: found, hash, reused: true };
    }
    const path = join(this.store, `${hash}-${Date.now().toString(36)}`);
    await this.fs.mkdir(path, { recursive: true });
    await this.fs.writeFile(join(path, 'package.json'), pkg);
    await this.fs.writeFile(join(path, 'package-lock.json'), lock);
    if (npmrc != null) await this.fs.writeFile(join(path, '.npmrc'), npmrc);
    try {
      await this.run('npm', NPM_CI, { cwd: path, timeoutMs: NPM_TIMEOUT_MS });
    } catch (e) {
      await this.fs.rm(path, { recursive: true, force: true }).catch(() => {});
      const output = tailLines(e.output ?? e.message, 40);
      throw new DepsError(`npm ci failed in ${relative(this.dir, path)} (exit ${e.exitCode ?? '?'}); the live node_modules was not touched`, { output });
    }
    const miss = await this.missing(path);
    if (miss.length) {
      await this.fs.rm(path, { recursive: true, force: true }).catch(() => {});
      throw new DepsError(`npm ci finished but ${miss.join(', ')} do not import from the new install; the live node_modules was not touched`);
    }
    await this.fs.writeFile(join(path, MARKER), JSON.stringify({ hash, built: new Date().toISOString() }) + '\n');
    return { path, hash, reused: false };
  }

  /** prepare() from the package.json and lockfile on disk in runner/. */
  async prepareFromDisk(o = {}) {
    const rd = (f) => this.fs.readFile(join(this.dir, f), 'utf8');
    return this.prepare({ pkg: await rd('package.json'), lock: await rd('package-lock.json'), npmrc: await rd('.npmrc').catch(() => null), ...o });
  }

  /** The repo's .npmrc in runner/, if any (copied into each install dir). */
  async npmrc() { return this.fs.readFile(join(this.dir, '.npmrc'), 'utf8').catch(() => null); }

  async removeLink() {
    try { await this.fs.unlink(this.link); } catch (e) {
      // Windows: a junction is a directory reparse point; rmdir removes the link, never its target.
      if (['EPERM', 'EISDIR', 'EACCES'].includes(e.code)) await this.fs.rmdir(this.link); else throw e;
    }
  }

  async makeLink(install) {
    const target = join(install, 'node_modules');
    if (this.platform === 'win32') return this.fs.symlink(target, this.link, 'junction');
    // POSIX: build the new link beside it and rename over the old: atomic.
    const tmp = join(this.dir, `.node_modules.tmp-${Date.now().toString(36)}`);
    await this.fs.symlink(relative(this.dir, target), tmp, 'dir');
    await this.fs.rename(tmp, this.link);
  }

  /**
   * Make runner/node_modules point at `install`. Returns what it was, for
   * restore(). A legacy directory is moved aside first; if that fails
   * (Windows: a running claude.exe inside it) this throws DepsLocked and
   * nothing has changed.
   */
  async point(install) {
    const prev = await this.state();
    if (prev.kind === 'link' && this.same(prev.target, install)) return prev;
    if (prev.kind === 'dir') {
      const aside = join(this.dir, `${LEGACY}${Date.now().toString(36)}`);
      try {
        for (let i = 1; ; i++) {
          try { await this.fs.rename(this.link, aside); break; } catch (e) {
            if (i >= this.renameTries || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) throw e;
            await new Promise((r) => setTimeout(r, this.renameRetryMs));
          }
        }
      } catch (e) {
        throw new DepsLocked(`runner/node_modules is a plain directory (the old layout) and could not be moved aside (${e.code ?? e.message}): something is running from it, usually a session's claude.exe. Nothing was changed. It is converted at the runner's next restart, or run runner/windows/repair-node-modules.ps1 (Windows) / node src/deps.mjs repair`);
      }
      prev.aside = aside;
    } else if (prev.kind === 'other') {
      throw new DepsLocked('runner/node_modules is neither a directory nor a link; nothing was changed');
    }
    try {
      if (prev.kind === 'link' && this.platform === 'win32') await this.removeLink();
      await this.makeLink(install);
    } catch (e) {
      await this.restore(prev).catch(() => {});
      throw new DepsError(`could not point node_modules at ${relative(this.dir, install)}: ${e.message}`);
    }
    return prev;
  }

  /** Undo point(): back to the previous link, or the legacy directory moved back. */
  async restore(prev) {
    const now = await this.state();
    if (prev.kind === 'link') {
      if (now.kind === 'link' && this.same(now.target, prev.target)) return;
      if (now.kind === 'link' && this.platform === 'win32') await this.removeLink();
      return this.makeLink(prev.target);
    }
    if (prev.kind === 'dir' && prev.aside) {
      if (now.kind === 'link') await this.removeLink();
      return this.fs.rename(prev.aside, this.link);
    }
    if (prev.kind === 'missing' && now.kind === 'link') return this.removeLink();
  }

  /**
   * Delete every install but the one node_modules points at, and old legacy
   * directories. Best-effort: anything still held (a claude.exe) stays and is
   * tried again next time. The marker goes first, so a half-deleted install
   * is never reused. An unmarked install younger than an hour may be a build
   * in progress (the repair script, while the runner starts) and is left.
   */
  async gc({ now = Date.now() } = {}) {
    const cur = await this.state();
    const removed = [], kept = [];
    const zap = async (p) => {
      try { await this.fs.rm(join(p, MARKER), { force: true }); await this.fs.rm(p, { recursive: true, force: true, maxRetries: 2 }); removed.push(relative(this.dir, p)); } catch (e) { kept.push(`${relative(this.dir, p)} (${e.code ?? e.message})`); }
    };
    let names = [];
    try { names = await this.fs.readdir(this.store); } catch { /* no store yet */ }
    for (const n of names) {
      const p = join(this.store, n);
      if (cur.kind === 'link' && this.same(cur.target, p)) continue;
      if (!(await this.readMarker(p))) {
        const age = now - ((await this.fs.stat(p).catch(() => null))?.mtimeMs ?? 0);
        if (age < 3600_000) { kept.push(`${relative(this.dir, p)} (being built?)`); continue; }
      }
      await zap(p);
    }
    for (const n of await this.fs.readdir(this.dir).catch(() => [])) {
      if (n.startsWith(LEGACY) || n.startsWith('.node_modules.tmp-')) await zap(join(this.dir, n));
    }
    return { removed, kept };
  }

  /**
   * The supervisor's start-up check, with the runner stopped: node_modules is
   * a link to a complete install of THIS lockfile, or is made one. Never
   * deletes a working legacy directory it cannot replace.
   * @returns {Promise<{ok:boolean, changed:boolean, text:string}>}
   */
  async ensure({ fresh = false } = {}) {
    const lock = await this.fs.readFile(join(this.dir, 'package-lock.json'), 'utf8');
    const hash = lockHash(lock);
    const st = await this.state();
    if (!fresh && st.kind === 'link' && (await this.readMarker(st.target))?.hash === hash && (await this.missing()).length === 0) {
      return { ok: true, changed: false, text: `node_modules -> ${relative(this.dir, st.target)} is current` };
    }
    const built = await this.prepareFromDisk({ fresh });
    await this.point(built.path);
    const miss = await this.missing();
    if (miss.length) return { ok: false, changed: true, text: `node_modules -> ${relative(this.dir, built.path)}, but ${miss.join(', ')} still do not import from runner/` };
    return { ok: true, changed: true, text: `node_modules -> ${relative(this.dir, built.path)} (${built.reused ? 'existing install reused' : 'new install'}${st.kind === 'dir' ? '; the old plain node_modules directory was moved aside' : ''})` };
  }

  /**
   * The repair script's fallback when a legacy node_modules directory cannot
   * be moved (a session's claude.exe runs from it): fill it in from a
   * complete install, one top-level package at a time. Each package that can
   * be moved aside is replaced by a junction into the install; a package that
   * is held stays as it is (it is the running claude.exe's own package, from
   * the same lockfile). The directory itself stays until the next restart.
   * @returns {Promise<{linked:string[], held:string[]}>}
   */
  async patchLegacy(install) {
    const src = join(install, 'node_modules');
    const aside = join(this.dir, `${LEGACY}${Date.now().toString(36)}`);
    const names = [];
    for (const n of await this.fs.readdir(src)) {
      if (n.startsWith('.')) continue;
      if (n.startsWith('@')) for (const m of await this.fs.readdir(join(src, n))) names.push(`${n}/${m}`);
      else names.push(n);
    }
    const linked = [], held = [];
    for (const n of names) {
      const at = join(this.link, ...n.split('/'));
      let st = null;
      try { st = await this.fs.lstat(at); } catch { /* absent */ }
      try {
        if (st?.isSymbolicLink()) { try { await this.fs.unlink(at); } catch { await this.fs.rmdir(at); } }
        else if (st) { await this.fs.mkdir(dirname(join(aside, ...n.split('/'))), { recursive: true }); await this.fs.rename(at, join(aside, ...n.split('/'))); }
        await this.fs.mkdir(dirname(at), { recursive: true });
        await this.fs.symlink(this.platform === 'win32' ? join(src, ...n.split('/')) : relative(dirname(at), join(src, ...n.split('/'))), at, this.platform === 'win32' ? 'junction' : 'dir');
        linked.push(n);
      } catch (e) {
        // Held: say whether it is the version the lockfile wants (its package.json may be gone too).
        const ver = async (d) => { try { return JSON.parse(await this.fs.readFile(join(d, 'package.json'), 'utf8')).version ?? '?'; } catch { return null; } };
        const want = await ver(join(src, ...n.split('/'))); const have = await ver(at);
        held.push(`${n} (${e.code ?? e.message}${want && have !== want ? `; it is ${have ?? 'of unknown version'}, the lockfile wants ${want}` : ''})`);
      }
    }
    return { linked, held };
  }

  /**
   * repair: a fresh install, then the link; if a legacy directory cannot be
   * moved, patchLegacy() instead. Says exactly what it did and what is left.
   */
  async repair() {
    const lines = [];
    const built = await this.prepareFromDisk({ fresh: true });
    lines.push(`built a fresh install in ${relative(this.dir, built.path)} (npm ci, verified)`);
    try {
      const prev = await this.point(built.path);
      lines.push(prev.kind === 'dir' ? `moved the old node_modules directory aside to ${relative(this.dir, prev.aside)} and made node_modules a junction to the new install` : `node_modules now points at the new install (was ${prev.kind === 'link' ? relative(this.dir, prev.target) : prev.kind})`);
    } catch (e) {
      if (!(e instanceof DepsLocked) || (await this.state()).kind !== 'dir') throw e;
      lines.push('node_modules is the old plain directory and is in use (a running claude.exe), so it cannot be replaced while that session lives; filling it in from the new install instead');
      const p = await this.patchLegacy(built.path);
      lines.push(`linked ${p.linked.length} package(s) into it from the new install${p.held.length ? `; left in place because in use: ${p.held.join(', ')}` : ''}`);
      lines.push('the runner\'s next restart (the supervisor) converts it to the junction layout once nothing runs from it');
    }
    const miss = await this.missing();
    lines.push(miss.length ? `STILL BROKEN: ${miss.join(', ')} do not import from runner/` : `checked: ${DEPS.join(', ')} all import from runner/`);
    return { ok: miss.length === 0, text: lines.join('\n') };
  }
}

/** A Deps for the CLI: npm.cmd through a shell on Windows (constant arguments), npm's output kept for errors. */
async function cliDeps(dir) {
  const { exec, execFile } = await import('node:child_process');
  const run = (cmd, args, { cwd, timeoutMs = 120_000 } = {}) => new Promise((res, rej) => {
    const done = (err, stdout, stderr) => {
      if (!err) return res({ stdout: String(stdout), stderr: String(stderr) });
      const e = new Error(`${cmd === process.execPath ? 'node' : cmd} ${args[0]}: ${tailLines(stderr, 6) || err.message}`);
      e.exitCode = err.code; e.output = tailLines(stderr, 40) || tailLines(stdout, 40);
      rej(e);
    };
    const o = { cwd, timeout: timeoutMs, maxBuffer: 32 << 20, windowsHide: true };
    if (process.platform === 'win32' && cmd === 'npm') exec(['npm', ...args].join(' '), o, done);
    else execFile(cmd, args, o, done);
  });
  return new Deps({ dir, run });
}

const SELF = fileURLToPath(import.meta.url);
const ME = (p) => (process.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p));
if (process.argv[1] && ME(process.argv[1]) === ME(SELF)) {
  const cmd = process.argv[2] ?? 'ensure';
  const dir = resolve(dirname(SELF), '..');
  const say = (m) => console.log(`[deps] ${m}`);
  try {
    const d = await cliDeps(dir);
    if (cmd === 'ensure') { const r = await d.ensure(); say(r.text); const g = await d.gc(); if (g.removed.length || g.kept.length) say(`gc: removed ${g.removed.length}${g.kept.length ? `; still held: ${g.kept.join(', ')}` : ''}`); process.exitCode = r.ok ? 0 : 1; }
    else if (cmd === 'repair') { const r = await d.repair(); for (const l of r.text.split('\n')) say(l); process.exitCode = r.ok ? 0 : 1; }
    else if (cmd === 'gc') { const g = await d.gc(); say(`gc: removed ${g.removed.join(', ') || 'nothing'}${g.kept.length ? `; still held: ${g.kept.join(', ')}` : ''}`); }
    else if (cmd === 'check') { const m = await d.missing(); say(m.length ? `MISSING: ${m.join(', ')}` : `ok: ${DEPS.join(', ')} import`); process.exitCode = m.length ? 1 : 0; }
    else { console.error('usage: node src/deps.mjs ensure|repair|gc|check'); process.exitCode = 64; }
  } catch (e) {
    say(`FAILED: ${e.message}`);
    if (e.output) for (const l of String(e.output).split('\n')) say(`[npm] ${l}`);
    process.exitCode = 1;
  }
}
