/*
 * HEAVY GUARD. A PreToolUse/PostToolUse hook pair on every WORKER session.
 *
 * Why (2026-12-09): node.js used about half the Work PC's CPU, mostly workers
 * of several projects running full test suites, e2e runs, builds and dev
 * servers at once. A machine gets N "heavy slots" (default
 * max(1, floor(cpus/4)); config "heavySlots" / env CASA_RUNNER_HEAVY_SLOTS).
 * A worker's shell command that is a known heavy, long run (test runners,
 * builds, dev servers: classify()) needs a slot. With none free the hook
 * WAITS (up to 90 s, config "heavyWaitSeconds" / env
 * CASA_RUNNER_HEAVY_WAIT_SECONDS) and then denies with a message saying who
 * holds them, so the model can run targeted tests or retry later.
 *
 * A slot is a lock file `slot-<i>.json` under the runner's state dir, created
 * with O_EXCL, so it holds across every session of the runner. One slot per
 * SESSION: a worker that already holds one (say, its dev server in the
 * background) runs further heavy commands on it rather than waiting on itself.
 * Released: at PostToolUse/PostToolUseFailure of a foreground run; for a
 * background run (run_in_background, or one the CLI moved to the background),
 * when its task leaves the session's background tasks; every foreground run
 * at the turn's end; everything at the session's end; and as stale (the
 * runner process that wrote it is gone, or it is older than maxAge).
 *
 * Conservative: only the COMMAND word of each pipeline segment is judged
 * (killguard's tokenizer), so `git commit -m "npm test"` or `grep vitest x`
 * are untouched. git, ls, grep, node scripts and the like never wait.
 */
import { closeSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { tokenize } from './killguard.mjs';

const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);
export const DEFAULT_WAIT_S = 90;
export const MAX_AGE_MS = 3 * 3_600_000;   // a lock this old is stale whatever it says
const WRAPPERS = new Set(['sudo', 'env', 'nohup', 'command', 'exec', 'time', 'nice', 'ionice', 'builtin', 'call', 'start', 'cross-env', 'dotenv', 'xvfb-run', 'caffeinate']);
const clean = (s) => String(s).replace(/^['"]+|['"]+$/g, '');
const base = (s) => clean(s).split(/[\\/]/).pop().toLowerCase().replace(/\.(exe|cmd|ps1|bat|sh|js|mjs|cjs)$/, '');
const isFlag = (a) => /^-/.test(a);
const INFO = /^(-h|--help|-v|-V|--version|help|version|--list|--listtests|--list-tests)$/;

/** Default slots for a machine: max(1, floor(cpus / 4)). */
export const defaultSlots = (n = cpus().length) => Math.max(1, Math.floor((Number(n) || 1) / 4));

/** Slots and wait from env then config: { slots, waitMs }. Bad values are warnings and mean the default. */
export function heavyConfig(env = {}, config = {}, warn = () => {}, cpuCount) {
  const num = (v, from, min) => {
    if (v == null || v === '') return null;
    const n = Number(v);
    if (Number.isFinite(n) && n >= min) return Math.floor(n);
    warn(`${from}=${v} is not a number >= ${min}; using the default`);
    return null;
  };
  const slots = num(env.CASA_RUNNER_HEAVY_SLOTS, 'CASA_RUNNER_HEAVY_SLOTS', 0) ?? num(config.heavySlots, 'config "heavySlots"', 0) ?? defaultSlots(cpuCount);
  const wait = num(env.CASA_RUNNER_HEAVY_WAIT_SECONDS, 'CASA_RUNNER_HEAVY_WAIT_SECONDS', 0) ?? num(config.heavyWaitSeconds, 'config "heavyWaitSeconds"', 0) ?? DEFAULT_WAIT_S;
  return { slots, waitMs: wait * 1000 };
}

// ----------------------------------------------------------- classifier ---

const SCRIPT_TEST = /^(test|tests|t|tst|e2e|ci|cy:run|playwright|cypress)$|^(test|e2e|tests|playwright|cypress)[:\-._]|[:\-._](test|tests|e2e)$/;
const SCRIPT_BUILD = /^(build|compile|bundle|package|dist)$|^build[:\-._]|[:\-._]build$/;
const SCRIPT_DEV = /^(dev|start|serve|preview|storybook|watch)$|^(dev|start|serve|preview|storybook|watch)[:\-._]|[:\-._](dev|serve|preview|watch)$/;
/** A package.json script name's kind, or null. */
export function scriptKind(name) {
  const s = clean(name).toLowerCase();
  if (SCRIPT_TEST.test(s)) return 'test';
  if (SCRIPT_BUILD.test(s)) return 'build';
  if (SCRIPT_DEV.test(s)) return 'dev';
  return null;
}

/** Flags of the package managers that take a value (so the value is not the subcommand). */
const PM_VALUE_FLAGS = new Set(['--prefix', '-c', '--dir', '--filter', '-f', '-w', '--workspace', '--cwd', '--loglevel', '-F']);
const firstWord = (args, valueFlags = PM_VALUE_FLAGS) => {
  for (let k = 0; k < args.length; k++) {
    if (isFlag(args[k])) { if (valueFlags.has(args[k].toLowerCase()) && !args[k].includes('=')) k++; continue; }
    return k;
  }
  return -1;
};

/** Judge one segment's tokens from its command word: { kind, what } or null. */
function judgeWords(seg, depth, opts = {}) {
  let i = 0;
  while (i < seg.length && (/^[A-Za-z_]\w*=/.test(seg[i]) || WRAPPERS.has(base(seg[i])) || /^\$env:\w+=/i.test(seg[i]) || (i > 0 && WRAPPERS.has(base(seg[i - 1])) && isFlag(seg[i])))) i++;
  if (base(seg[i] ?? '') === 'timeout') { i++; while (i < seg.length && (isFlag(seg[i]) || /^\d+[smhd]?$/.test(seg[i]))) i++; }
  if (i >= seg.length) return null;
  const name = base(seg[i]);
  const args = seg.slice(i + 1);
  if (args.some((a) => INFO.test(a))) return null;
  const hit = (kind, n = 1) => ({ kind, what: [seg[i], ...args.slice(0, n)].map(clean).join(' ').slice(0, 80) });
  const sub = (k = 0) => clean(args[k] ?? '').toLowerCase();

  // Nested shells: look inside what they run.
  if (['bash', 'sh', 'zsh', 'dash'].includes(name)) {
    const k = args.findIndex((a) => /^-[a-z]*c[a-z]*$/i.test(a));
    return k >= 0 && args[k + 1] ? classify(args[k + 1], depth + 1, opts) : null;
  }
  if (name === 'cmd') {
    const k = args.findIndex((a) => /^\/{1,2}[ck]$/i.test(a));
    return k >= 0 ? classify(args.slice(k + 1).join(' '), depth + 1, opts) : null;
  }
  if (name === 'powershell' || name === 'pwsh') {
    const k = args.findIndex((a) => /^-c(ommand)?$/i.test(a));
    return k >= 0 ? classify(args.slice(k + 1).join(' '), depth + 1, opts) : null;
  }
  // Runners of another command: judge that command.
  if (['npx', 'pnpx', 'bunx'].includes(name)) { const k = firstWord(args, new Set(['-p', '--package'])); return k >= 0 ? judgeWords(args.slice(k), depth, opts) : null; }
  if (['uv', 'poetry', 'pipenv', 'pdm', 'hatch', 'rye'].includes(name) && sub() === 'run') return judgeWords(args.slice(1).filter((a, k, all) => !(isFlag(a) && k < firstWord(all))), depth, opts);
  if (['python', 'python3', 'py'].includes(name)) {
    const k = args.indexOf('-m');
    return k >= 0 && ['pytest', 'unittest', 'tox', 'nox'].includes(clean(args[k + 1] ?? '').toLowerCase()) ? { kind: 'test', what: `${name} -m ${clean(args[k + 1])}` } : null;
  }
  if (['npm', 'pnpm', 'yarn', 'bun'].includes(name)) {
    const k = firstWord(args);
    if (k < 0) return null;
    const w = clean(args[k]).toLowerCase();
    const rest = args.slice(k + 1);
    if (['test', 't', 'tst', 'e2e'].includes(w) || (name === 'bun' && w === 'test')) return { kind: 'test', what: `${name} ${w}` };
    if (w === 'start') return { kind: 'dev', what: `${name} start` };
    if (['run', 'run-script', 'rum', 'urn'].includes(w)) {
      const j = firstWord(rest);
      const kind = j >= 0 ? scriptKind(rest[j]) : null;
      return kind ? { kind, what: `${name} run ${clean(rest[j])}` } : null;
    }
    if (['exec', 'x', 'dlx'].includes(w)) { const j = firstWord(rest); return j >= 0 ? judgeWords(rest.slice(j), depth, opts) : null; }
    // yarn/pnpm/bun run scripts by bare name; npm does not (npm build is not a script).
    if (name !== 'npm' && !['install', 'i', 'add', 'remove', 'ci', 'link', 'why', 'list', 'ls', 'outdated', 'audit', 'info', 'view', 'config', 'init', 'create', 'publish', 'pack', 'up', 'upgrade', 'update'].includes(w)) {
      const kind = scriptKind(w);
      return kind ? { kind, what: `${name} ${clean(args[k])}` } : null;
    }
    return null;
  }
  if (['vitest', 'jest', 'mocha', 'ava', 'karma', 'jasmine', 'pytest', 'py.test', 'tox', 'nox', 'cargo-nextest', 'phpunit', 'rspec'].includes(name)) {
    if (name === 'vitest' && ['list', 'init'].includes(sub())) return null;
    return hit('test', 0);
  }
  if (name === 'playwright') return sub() === 'test' ? hit('test') : null;
  if (name === 'cypress') return sub() === 'run' ? hit('test') : null;
  if (name === 'wdio') return hit('test', 0);
  if (name === 'vite') return ['', 'dev', 'serve', 'preview'].includes(isFlag(args[0] ?? '') ? '' : sub()) ? hit('dev', 1) : sub() === 'build' ? hit('build') : null;
  if (['next', 'nuxt', 'nuxi', 'astro', 'remix', 'svelte-kit', 'gatsby', 'expo', 'react-scripts', 'vue-cli-service', 'ng', 'ember', 'parcel', 'turbo', 'nx', 'rsbuild', 'rspack', 'webpack', 'tsup'].includes(name)) {
    let w = sub();
    if (['turbo', 'nx'].includes(name) && w === 'run') w = clean(args[1] ?? '').toLowerCase();
    if (name === 'nx' && w.includes(':')) w = w.split(':').pop();
    if (name === 'parcel' && (!w || isFlag(w) || !['build'].includes(w))) return w === 'build' ? hit('build') : hit('dev', 1);
    if (name === 'webpack' && (!w || isFlag(w))) return hit('build', 0);
    if (name === 'tsup') return hit('build', 0);
    const kind = ['dev', 'start', 'serve', 'preview', 'develop', 'watch', 'storybook'].includes(w) ? 'dev'
      : ['build', 'generate', 'export', 'bundle'].includes(w) ? 'build'
        : ['test', 'e2e', 'test:e2e'].includes(w) ? 'test' : scriptKind(w);
    return kind ? hit(kind) : null;
  }
  if (['webpack-dev-server', 'start-storybook', 'storybook', 'nodemon', 'http-server', 'serve', 'live-server', 'browser-sync'].includes(name)) {
    if (name === 'storybook' && sub() === 'build') return hit('build');
    return hit('dev', 1);
  }
  if (name === 'build-storybook') return hit('build', 0);
  if (name === 'cargo') {
    const k = firstWord(args, new Set(['-p', '--package', '--manifest-path', '-j', '--jobs', '--target', '--features', '-F', '--profile', '-Z', '--config', '-C']));
    const w = k >= 0 ? clean(args[k]).toLowerCase() : '';
    if (['test', 't', 'nextest', 'bench'].includes(w)) return { kind: 'test', what: `cargo ${w}` };
    if (['build', 'b', 'run', 'r', 'clippy'].includes(w)) return { kind: w === 'run' || w === 'r' ? 'dev' : 'build', what: `cargo ${w}` };
    return null;
  }
  if (name === 'dotnet') {
    const w = sub();
    if (w === 'test' || w === 'vstest') return hit('test');
    if (['build', 'publish', 'pack', 'msbuild'].includes(w)) return hit('build');
    if (w === 'watch') return hit('dev', 2);
    return null;
  }
  if (name === 'msbuild') return hit('build', 0);
  if (['gradle', 'gradlew', 'mvn', 'mvnw', 'sbt', 'bazel', 'bazelisk', 'ant'].includes(name)) {
    if (!args.length) return null;
    if (['bazel', 'bazelisk'].includes(name) && !['build', 'test', 'run'].includes(sub())) return null;
    const words = args.map((a) => clean(a).toLowerCase());
    return words.some((a) => /test|check|verify|integrationtest|connectedcheck/.test(a)) ? hit('test', 1) : hit('build', 1);
  }
  if (name === 'go') return sub() === 'test' ? hit('test') : null;
  if (name === 'flutter' || name === 'dart') return sub() === 'test' ? hit('test') : null;
  if (name === 'xcodebuild') return hit(args.some((a) => /^test/.test(clean(a))) ? 'test' : 'build', 0);
  if (name === 'swift') return sub() === 'test' ? hit('test') : sub() === 'build' ? hit('build') : null;
  if (name === 'deno') return sub() === 'test' ? hit('test') : (sub() === 'task' && scriptKind(args[1] ?? '')) ? { kind: scriptKind(args[1]), what: `deno task ${clean(args[1])}` } : null;
  return null;
}

/** `casa-lock run ... -- <command>`: the command counts; a machine lock is no way around the slots. */
function underLock(seg) {
  const i = seg.findIndex((t, k) => base(t) === 'casa-lock' && seg[k + 1] === 'run');
  const j = i < 0 ? -1 : seg.indexOf('--', i);
  return j < 0 ? seg : seg.slice(j + 1);
}

/**
 * Is this shell command a known heavy, long run? { kind: 'test'|'build'|'dev'|'media', what } or null.
 * The first heavy segment wins (`cd app && npm test` is npm test). With no
 * test/build/dev hit, the MEDIA pass (classifyMedia) looks further than the
 * command word: a media tool anywhere it runs (xargs/find -exec/parallel), a
 * script whose name says render/encode, one this runner has SEEN start
 * ffmpeg (`opts.learned`, src/memcap.mjs), or whose source mentions ffmpeg
 * (`opts.cwd` + `opts.read`). 2026-12-17: `python3 assemble.py` passed the
 * command-word check while the ffmpeg inside it froze CT105.
 */
export function classify(cmd, depth = 0, opts = {}) {
  if (depth > 4 || typeof cmd !== 'string') return null;
  let pipes;
  try { pipes = tokenize(cmd).map((pipe) => pipe.map(underLock)); } catch { return null; }
  for (const pipe of pipes) for (const seg of pipe) {
    const r = judgeWords(seg, depth, opts);
    if (r) return r.kind === 'test' && targeted(seg) ? { ...r, targeted: true } : r;
  }
  for (const pipe of pipes) for (const seg of pipe) {
    const r = judgeMedia(seg, opts);
    if (r) return r;
  }
  return null;
}

// ---------------------------------------------------------------- media ---

/** Programs whose one run can take many GB (decoded frames, scenes). */
export const MEDIA_TOOLS = new Set(['ffmpeg', 'avconv', 'blender', 'handbrakecli', 'melt', 'gst-launch-1.0', 'x264', 'x265', 'vspipe', 'ffmpeg-normalize', 'demucs', 'whisper']);
/** Runners that execute another program given as an argument. */
const EXECUTORS = new Set(['xargs', 'parallel', 'find', 'watch', 'flock', 'systemd-run', 'chrt', 'taskset', 'stdbuf', 'setsid', 'unbuffer']);
const INTERPRETERS = new Set(['python', 'python3', 'py', 'node', 'bun', 'deno', 'tsx', 'ts-node', 'bash', 'sh', 'zsh', 'ruby', 'perl', 'uv', 'poetry', 'pipenv']);
const SCRIPT_FILE = /\.(py|js|mjs|cjs|ts|mts|sh|bash|rb|pl)$/i;
/** A script's own name that says it renders media (`assemble.py`, `render-cut.mjs`, `make_video.py`). */
const MEDIA_SCRIPT_NAME = /(^|[-_.])(render|assemble|encode|transcode|ffmpeg|video|mux)([-_.\d]|s?$)/i;
/** A script's source that starts a media tool. */
const MEDIA_SOURCE = /\bffmpeg\b|\bmoviepy\b|imageio[-_]ffmpeg|\bblender\b|HandBrakeCLI|\bmelt\b|\bav\.open\(|\bffmpeg-python\b/;
const PEEK_BYTES = 256 * 1024;
const MEDIA_INFO = /^-(version|codecs|formats|encoders|decoders|filters|buildconf|hide_banner)$/i;

/** The first PEEK_BYTES of a file, or null. */
export function peekFile(path) {
  let fd = null;
  try {
    fd = openSync(path, 'r');
    const b = Buffer.alloc(PEEK_BYTES);
    const n = readSync(fd, b, 0, PEEK_BYTES, 0);
    return b.subarray(0, n).toString('utf8');
  } catch { return null; } finally { if (fd != null) try { closeSync(fd); } catch { /* closed */ } }
}

/** A script's basename, lower case (the key of the runner's learned set). */
export const scriptKey = (p) => clean(p).split(/[\\/]/).pop().toLowerCase();

function judgeMedia(seg, { cwd = null, learned = null, read = peekFile } = {}) {
  let i = 0;
  while (i < seg.length && (/^[A-Za-z_]\w*=/.test(seg[i]) || WRAPPERS.has(base(seg[i])) || base(seg[i]) === 'timeout' || (i > 0 && (WRAPPERS.has(base(seg[i - 1])) || base(seg[i - 1]) === 'timeout') && (isFlag(seg[i]) || /^\d+[smhd]?$/.test(seg[i]))))) i++;
  if (i >= seg.length) return null;
  const name = base(seg[i]);
  const args = seg.slice(i + 1);
  if (MEDIA_TOOLS.has(name)) return args.some((a) => INFO.test(a) || MEDIA_INFO.test(a)) ? null : { kind: 'media', what: name };
  if (EXECUTORS.has(name)) {
    const t = args.map(base).find((a) => MEDIA_TOOLS.has(a));
    return t ? { kind: 'media', what: `${name} ${t}` } : null;
  }
  if (!INTERPRETERS.has(name)) {
    // A script run directly (./assemble.py).
    return SCRIPT_FILE.test(clean(seg[i])) ? judgeScript(seg[i], '', { cwd, learned, read }) : null;
  }
  // The interpreter's script: the first argument that is a script file, never what follows -c/-e/-m.
  for (let k = 0; k < args.length; k++) {
    const a = clean(args[k]);
    if (/^-(c|e|m|-eval|-command)$/i.test(a)) return null;
    if (isFlag(a)) continue;
    if (a === 'run' && ['uv', 'poetry', 'pipenv', 'deno', 'bun'].includes(name)) continue;
    if (SCRIPT_FILE.test(a)) return judgeScript(a, name, { cwd, learned, read });
    return null;
  }
  return null;
}

function judgeScript(path, runner, { cwd, learned, read }) {
  const key = scriptKey(path);
  const what = `${runner ? `${runner} ` : ''}${clean(path).split(/[\\/]/).pop()}`.slice(0, 80);
  if (learned?.has?.(key)) return { kind: 'media', what, why: 'seen running a media tool before' };
  if (MEDIA_SCRIPT_NAME.test(key.replace(SCRIPT_FILE, ''))) return { kind: 'media', what, why: 'its name says it renders' };
  if (cwd && read) {
    let src = null;
    try { src = read(isAbsolute(clean(path)) ? clean(path) : resolve(cwd, clean(path))); } catch { src = null; }
    if (src && MEDIA_SOURCE.test(src)) return { kind: 'media', what, why: 'its source starts a media tool' };
  }
  return null;
}

const FILTER_FLAGS = /^(-t|--testnamepattern|--test-name-pattern|-k|--grep|-g|--filter|-run|--run|--match|--spec|--test-file|--testfile|--only|--exact)(=.*)?$/i;
const TEST_FILE = /\.(test|spec|e2e|cy)\.[cm]?[jt]sx?$|_test\.(go|py)$|(^|[\\/])test_[^\\/]*\.py$|\.(py|rs|cs|fs|java|kt|go|[cm]?[jt]sx?)(::\S+)?$/i;
/**
 * A TARGETED test run (one file, or a name filter) is not heavy: it is what a
 * worker is told to do when the machine is busy. A glob (`*`) or `./...` is not targeted.
 */
export function targeted(seg) {
  const toks = seg.map(clean);
  return toks.some((t) => FILTER_FLAGS.test(t))
    || toks.some((t) => !isFlag(t) && !t.includes('*') && !/\.\.\.$/.test(t) && TEST_FILE.test(t) && !/^(vitest|jest|mocha|pytest)(\.\w+)?$/i.test(t.split(/[\\/]/).pop()));
}

// ---------------------------------------------------------------- slots ---

export const pidAlive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
};

/**
 * The machine's heavy slots: lock files `slot-<i>.json` in `dir`.
 * Entry: { sid, owner, what, kind, keys, runner (pid), at }.
 */
export class HeavySlots {
  constructor({ dir, slots = defaultSlots(), maxAgeMs = MAX_AGE_MS, runnerPid = process.pid, alive = pidAlive, now = Date.now, log = () => {} }) {
    this.dir = dir;
    this.slots = slots;
    this.maxAgeMs = maxAgeMs;
    this.runnerPid = runnerPid;
    this.alive = alive;
    this.now = now;
    this.log = log;
    mkdirSync(dir, { recursive: true });
  }

  file(i) { return join(this.dir, `slot-${i}.json`); }

  /** Every held slot, stale ones removed first: [{ i, sid, owner, what, kind, runner, at, keys }]. */
  list() {
    const out = [];
    let names = [];
    try { names = readdirSync(this.dir); } catch { return out; }
    for (const f of names) {
      const m = f.match(/^slot-(\d+)\.json$/);
      if (!m) continue;
      const path = join(this.dir, f);
      let e = null;
      try { e = JSON.parse(readFileSync(path, 'utf8')); } catch { /* being written, or corrupt */ }
      if (!e) {
        let age = 0;
        try { age = this.now() - statSync(path).mtimeMs; } catch { continue; }
        if (age > 30_000) this.drop(path, 'unreadable lock');
        else out.push({ i: +m[1], sid: null, owner: '?', what: '?', at: this.now() });
        continue;
      }
      const stale = e.runner !== this.runnerPid && !this.alive(e.runner) ? `its runner process ${e.runner} is gone`
        : this.now() - (e.at ?? 0) > this.maxAgeMs ? `older than ${Math.round(this.maxAgeMs / 60_000)} min`
          : null;
      if (stale) { this.drop(path, `stale slot ${m[1]} (${e.owner ?? e.sid}: ${e.what}): ${stale}`); continue; }
      out.push({ i: +m[1], ...e });
    }
    return out.sort((a, b) => a.i - b.i);
  }

  drop(path, why) {
    try { unlinkSync(path); this.log(`heavy: released ${why}`); } catch { /* already gone */ }
  }

  /** Take a free slot for `entry`; the slot index, or null when all are held. */
  tryAcquire(entry) {
    const held = new Set(this.list().map((e) => e.i));
    for (let i = 0; i < this.slots; i++) {
      if (held.has(i)) continue;
      try {
        writeFileSync(this.file(i), JSON.stringify({ ...entry, runner: this.runnerPid, at: this.now() }), { flag: 'wx' });
        return i;
      } catch (e) { if (e.code !== 'EEXIST') throw e; }
    }
    return null;
  }

  /** Rewrite a held slot's entry (its keys changed). */
  update(i, entry) {
    let at = this.now();
    try { at = JSON.parse(readFileSync(this.file(i), 'utf8')).at ?? at; } catch { /* keep now */ }
    try { writeFileSync(this.file(i), JSON.stringify({ ...entry, runner: this.runnerPid, at })); } catch { /* best effort */ }
  }

  release(i, why = '') {
    try { unlinkSync(this.file(i)); this.log(`heavy: slot ${i + 1} free${why ? ` (${why})` : ''}`); return true; } catch { return false; }
  }

  /** For the hello: { slots, used, runs: [{ owner, what, kind, since }] }. */
  view() {
    const l = this.list();
    return { slots: this.slots, used: l.length, runs: l.slice(0, 12).map((e) => ({ owner: String(e.owner ?? '').slice(0, 80), what: String(e.what ?? '').slice(0, 80), kind: e.kind ?? null, since: e.at ?? null, background: !!e.background })) };
  }
}

const sleep = (ms, signal) => new Promise((res) => {
  const t = setTimeout(res, ms);
  signal?.addEventListener?.('abort', () => { clearTimeout(t); res(); }, { once: true });
});

/**
 * One session's guard: `pre` (PreToolUse), `post` (PostToolUse and
 * PostToolUseFailure), `bgTasks(ids)` (the session's live background tasks),
 * `turnEnded()`, `ended()`. `owner` labels the session in logs and messages.
 */
export class HeavyGuard {
  constructor({ slots, sid, owner = sid, waitMs = DEFAULT_WAIT_S * 1000, pollMs = 2000, log = () => {}, learned = null, cwd = null }) {
    Object.assign(this, { slots, sid, owner, waitMs, pollMs, log, learned, cwd });
    this.slot = null;       // the index this session holds
    this.keys = new Map();  // tool_use_id -> { what, kind, bg, task }
    this.bgSeen = new Set();
  }

  entry() {
    const list = [...this.keys.values()];
    const first = list[0] ?? {};
    return { sid: this.sid, owner: this.owner, what: list.map((k) => k.what).join(' + ').slice(0, 160), kind: first.kind ?? null, background: list.length > 0 && list.every((k) => k.bg), keys: [...this.keys.keys()] };
  }

  async pre(input = {}, toolUseId, opts = {}) {
    const allow = { continue: true };
    if (!SHELL_TOOLS.has(input.tool_name)) return allow;
    const cmd = input.tool_input?.command;
    const c = classify(cmd, 0, { cwd: input.cwd ?? this.cwd ?? null, learned: this.learned });
    if (!c || c.targeted) return allow;
    const key = input.tool_use_id ?? toolUseId ?? `t${Date.now()}`;
    const rec = { what: c.what, kind: c.kind, bg: !!input.tool_input?.run_in_background, task: null };
    if (this.slot != null) {
      this.keys.set(key, rec);
      this.slots.update(this.slot, this.entry());
      return allow;
    }
    const start = Date.now();
    for (;;) {
      this.keys.set(key, rec);
      let i;
      try { i = this.slots.tryAcquire(this.entry()); } catch (e) { this.keys.delete(key); this.log(`heavy: WARNING slot lock failed (${e.message}); allowing ${c.what}`); return allow; }
      if (i != null) {
        this.slot = i;
        const waited = Date.now() - start;
        this.log(`heavy: slot ${i + 1}/${this.slots.slots} to ${this.owner}: ${c.what}${waited > 1000 ? ` (waited ${Math.round(waited / 1000)} s)` : ''}`);
        return allow;
      }
      this.keys.delete(key);
      if (opts.signal?.aborted || Date.now() - start >= this.waitMs) break;
      await sleep(Math.min(this.pollMs, Math.max(0, this.waitMs - (Date.now() - start))), opts.signal);
    }
    if (opts.signal?.aborted) return allow;
    const held = this.slots.list();
    const who = held.map((e) => `${e.owner}: ${e.what}`).join('; ');
    this.log(`heavy: denied ${this.owner}: ${c.what}; machine busy (${held.length} of ${this.slots.slots}: ${who})`);
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse', permissionDecision: 'deny',
        permissionDecisionReason: `Denied by the casa runner heavy guard: machine busy: ${held.length} heavy run${held.length === 1 ? '' : 's'} in progress (${who || 'unknown owners'}) and this machine allows ${this.slots.slots} at a time; waited ${Math.round(this.waitMs / 1000)} s. \`${c.what}\` is a ${c.kind === 'dev' ? 'dev server' : c.kind === 'build' ? 'full build' : c.kind === 'media' ? 'media render' : 'test/e2e run'}. Run only the targeted tests you need (one file or a name filter), do other work and retry later, or say in your report that it still needs a full run.`,
      },
    };
  }

  /** PostToolUse / PostToolUseFailure. */
  post(input = {}, toolUseId) {
    const key = input.tool_use_id ?? toolUseId;
    const rec = key != null ? this.keys.get(key) : null;
    if (!rec) return { continue: true };
    const r = input.tool_response;
    const task = (r && typeof r === 'object' && (r.backgroundTaskId ?? r.background_task_id ?? r.shellId ?? r.bash_id)) || null;
    if (input.hook_event_name !== 'PostToolUseFailure' && (rec.bg || task)) {
      rec.bg = true;
      rec.task = task ? String(task) : null;
      this.slots.update(this.slot, this.entry());
    } else this.drop(key, 'finished');
    return { continue: true };
  }

  drop(key, why) {
    this.keys.delete(key);
    if (this.slot == null) return;
    if (this.keys.size) { this.slots.update(this.slot, this.entry()); return; }
    this.slots.release(this.slot, `${this.owner} ${why}`);
    this.slot = null;
  }

  /** The session's live background task ids (SDK background_tasks_changed). */
  bgTasks(ids) {
    const live = new Set(ids);
    for (const [k, r] of [...this.keys]) {
      if (!r.bg) continue;
      // A known task: gone once it has left the set (or the set is empty). Unknown: when nothing runs in the background.
      const gone = r.task ? !live.has(r.task) && (this.bgSeen.has(r.task) || live.size === 0) : live.size === 0;
      if (gone) this.drop(k, 'background run ended');
    }
    for (const id of live) this.bgSeen.add(id);
  }

  /** A turn ended: no foreground command can still run. */
  turnEnded() { for (const [k, r] of [...this.keys]) if (!r.bg) this.drop(k, 'turn ended'); }

  ended() {
    if (this.slot == null) return;
    this.keys.clear();
    this.slots.release(this.slot, `${this.owner} session ended`);
    this.slot = null;
  }
}
