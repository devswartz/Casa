/*
 * One-shot rollback guard for a runner update on a Windows PC nobody can reach.
 *
 *   node src/guard.mjs arm [--minutes 10] [--expire 60] [--dir C:\casa-runner\runner] [--log ...\runner.log]
 *   node src/guard.mjs status | disarm
 *
 * The updater (update.mjs) undoes a failure BEFORE the restart. After it, the
 * supervisor starts whatever is on disk for ever, so new code that crashes at
 * startup, hangs or never gets accepted by casa leaves the PC out of reach.
 * Armed by hand from a session on that PC just before the update, this waits
 * for the checkout to move and then for the new runner to be connected:
 *
 *   healthy   the new process logged `connected to casa` (written on casa's
 *             `welcome`, so casa accepted it), is alive and stayed connected
 *             STABLE_MS: exit, nothing changed.
 *   not so within --minutes: `git reset --hard` to the commit it was armed on,
 *             that commit's node_modules (a copy kept since arming: the new
 *             code deletes old installs when it starts), `deps.mjs ensure`,
 *             and the new runner, if one is running, ended by pid. The
 *             supervisor then starts the old code, as after any exit.
 *   no update within --expire: exit, nothing changed.
 *
 * It judges only on evidence. While casa does not answer this PC at all there
 * is no verdict, and the runner gets CASA_BACK_MS once it does. When the log
 * cannot be judged (unreadable, silent, or about another process), the process
 * list and its TCP connection to casa decide, over BLIP_MS, and if those cannot be read either nothing is done. `arm` refuses
 * unless the same checks see the present runner as connected, so an instrument
 * that does not work on this PC is found before the update, not after it.
 *
 * One hidden node process, plus awake.mjs's helper holding the PC awake while
 * it runs. No service, task or admin rights; a reboot or sign-out ends it.
 * Node builtins only, and every module is loaded at the start, so it can run from
 * a copy taken out of git and does not notice the checkout changing under it.
 */
import { execFile, spawn } from 'node:child_process';
import { appendFileSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { copyFile, cp, readFile, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { windowsInhibitor } from './awake.mjs';
import { Deps, MARKER, lockHash } from './deps.mjs';
import { findRepo } from './repofiles.mjs';

const MIN = 60_000;
export const POLL_MS = 10_000;
/** Connected this long without a break is healthy: past the resume of its workers (15 s) and a crash soon after. */
export const STABLE_MS = 2 * MIN;
/** A drop shorter than this is a blip, not a failure. */
export const BLIP_MS = MIN;
/** The supervisor's heartbeat writes every minute; a log silent for longer says nothing about now. */
export const FRESH_MS = 3 * MIN;
/** After the deadline, how long to go on when it cannot be decided (casa down, nothing readable). */
export const UNDECIDED_MS = 120 * MIN;
/** Once casa answers again, the time for a runner to get back to it (link.mjs waits up to 60 s between tries). */
export const CASA_BACK_MS = 2 * MIN;
/** How long the old code gets to connect after a rollback. */
export const RETURN_MS = 15 * MIN;

// ------------------------------------------------------------ evidence ---

/** What runner.log says about the latest run: {run: {at, pid, up, since, ended, why}|null, lastAt, url}. */
export function parseLog(text) {
  let run = null; let lastAt = null; let url = null;
  for (const line of String(text).split(/\r?\n/)) {
    const m = /^\uFEFF?(\d{4}-\S+) (.*)$/.exec(line);
    const at = m ? Date.parse(m[1]) : NaN;
    if (Number.isNaN(at)) continue;
    lastAt = at;
    const s = m[2];
    if (s === 'supervisor: starting the runner') { run = { at, pid: null, up: false, since: null, ended: false, why: 'it logged nothing' }; continue; }
    const pid = /^\[runner\] pid (\d+), node /.exec(s);
    if (pid) {
      if (!run || run.pid) run = { at, up: false, since: null, ended: false };
      run.pid = Number(pid[1]); run.why = 'it never connected';
      continue;
    }
    const up = /^\[runner\] connected to casa at (\S+) as /.exec(s);
    if (up) { url = up[1]; run ??= { at, pid: null, ended: false }; run.up = true; run.since = at; run.why = null; continue; }
    if (!run) continue;
    if (/^\[runner\] (link down|casa REFUSED|casa unreachable|casa rejected)/.test(s)) { run.up = false; run.why = s.slice(9, 300); }
    else if (/^\[runner\] FATAL /.test(s)) { run.up = false; run.why = s.slice(9, 300); }
    else if (/^supervisor: the runner (exited|updated itself)/.test(s) || /^\[runner\] process exit: code/.test(s)) {
      run.up = false; run.ended = true;
      if (!run.why?.startsWith('FATAL')) run.why = s.slice(0, 300);
    }
  }
  return { run, lastAt, url };
}

const norm = (p) => String(p ?? '').replace(/\//g, '\\').toLowerCase();

/**
 * The runner started by the supervisor of `dir` (or, with no dir, by the only
 * supervisor there is): a node.exe running that checkout's main.mjs whose
 * parent is a powershell running that checkout's casa-runner.ps1. Anything
 * less is not it. Windows hands pids out again, so a node older than that
 * powershell is not its child (as in procguard.mjs). {pid, startedAt, dir} |
 * null; startedAt is null when either start time is unknown: then it may be
 * looked at, not ended. Throws when two fit.
 */
export function findRunner(procs, dir = null) {
  const sups = new Map();
  for (const p of procs) {
    const d = /^powershell\.exe$/i.test(p.name) && /([a-z]:[\\/][^":]*?)[\\/]windows[\\/]casa-runner\.ps1/i.exec(p.cmd ?? '')?.[1];
    if (d && (!dir || norm(d) === norm(dir))) sups.set(p.pid, { dir: d, start: p.start ?? null });
  }
  const hits = procs.filter((p) => /^node\.exe$/i.test(p.name) && sups.has(p.ppid) && !(p.start != null && p.start < sups.get(p.ppid).start) && norm(p.cmd).includes(`${norm(sups.get(p.ppid).dir)}\\src\\main.mjs`));
  if (hits.length > 1) throw new Error(`more than one runner fits (pids ${hits.map((p) => p.pid).join(', ')})${dir ? '' : '; say which with --dir'}`);
  if (!hits.length) return null;
  const sup = sups.get(hits[0].ppid);
  return { pid: hits[0].pid, startedAt: sup.start == null ? null : hits[0].start ?? null, dir: sup.dir };
}

/** node and powershell processes, and the pids with an open TCP connection to `port` (null: could not be asked). */
const PROCS_PS = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$p = @(Get-CimInstance Win32_Process -Filter 'Name=''node.exe'' OR Name=''powershell.exe''' | ForEach-Object { @{ pid = [int]$_.ProcessId; ppid = [int]$_.ParentProcessId; name = $_.Name; cmd = $_.CommandLine; start = $(if ($_.CreationDate) { ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() }) } })
$c = $null
try { $c = @(Get-NetTCPConnection -State Established -ErrorAction Stop | Where-Object { $_.RemotePort -eq {PORT} } | ForEach-Object { [int]$_.OwningProcess }) } catch { }
@{ procs = $p; conns = $c } | ConvertTo-Json -Depth 4 -Compress
`;

export async function windowsProcs(port, exec = run) {
  const { stdout } = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', PROCS_PS.replace('{PORT}', String(Number(port)))], { timeoutMs: 45_000 });
  const r = JSON.parse(stdout);
  if (!r.procs?.some((p) => p.pid === process.pid)) throw new Error('the process list does not even contain this guard');
  return r;
}

const httpUrl = (ws) => { const u = new URL(ws); u.protocol = u.protocol === 'ws:' ? 'http:' : 'https:'; u.pathname = '/'; u.search = ''; return u; };
export const portOf = (ws) => { const u = new URL(ws); return Number(u.port) || (u.protocol === 'ws:' ? 80 : 443); };

/** Does casa answer this PC? 5xx is the proxy speaking for a casa that is not there (link.mjs). */
export async function casaAnswers(ws) {
  try { const r = await fetch(httpUrl(ws), { redirect: 'manual', signal: AbortSignal.timeout(15_000) }); await r.body?.cancel(); return r.status < 500; } catch { return false; }
}

/** The checked-out commit, from git's own files (no process start per poll). Throws when unreadable. */
export function headOf(dir) {
  const r = findRepo(dir);
  if (!r) throw new Error(`cannot read the git checkout at ${dir}`);
  const rd = (f) => readFileSync(f, 'utf8').trim();
  const head = rd(join(r.gitDir, 'HEAD'));
  const ref = /^ref: (.+)$/.exec(head)?.[1];
  let sha = head;
  if (ref) {
    try { sha = rd(join(r.common, ref)); } catch (e) {
      if (e.code !== 'ENOENT') throw e;
      sha = rd(join(r.common, 'packed-refs')).split(/\r?\n/).find((l) => l.endsWith(` ${ref}`))?.split(' ')[0];
    }
  }
  if (!/^[0-9a-f]{40,64}$/.test(sha ?? '')) throw new Error(`HEAD of ${dir} is not a commit`);
  return sha;
}

/** This process's environment without what would point git at another repository than `cwd`'s. */
const cleanEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|OBJECT_DIRECTORY|NAMESPACE)$/i.test(k)));

function run(cmd, args, { cwd, timeoutMs = 120_000 } = {}) {
  return new Promise((res, rej) => execFile(cmd, args, { cwd, env: cleanEnv(), timeout: timeoutMs, windowsHide: true, maxBuffer: 32 << 20 }, (err, stdout, stderr) => {
    if (!err) return res({ stdout: String(stdout), stderr: String(stderr) });
    rej(Object.assign(new Error(`${args[0] === '-NoProfile' ? 'process list' : [cmd, ...args].join(' ').slice(0, 120)}: ${(String(stderr).trim() || String(stdout).trim() || err.message).slice(-600)}`), { exitCode: err.code }));
  }));
}

/** runner.log with the file it was last rotated into (all of them for `arm`: the connect line may be weeks old). Throws when the live one is unreadable. */
async function readLog(file, back = 1) {
  const parts = [];
  for (let i = back; i >= 1; i--) parts.push(await readFile(`${file}.${i}`, 'utf8').catch(() => ''));
  parts.push(await readFile(file, 'utf8').catch((e) => { if (e.code === 'ENOENT') return ''; throw e; }));   // just rotated away
  return parts.join('\n');
}

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const short = (c) => String(c).slice(0, 7);

// --------------------------------------------------------------- guard ---

export class Guard {
  /**
   * @param {object} s   what `arm` recorded: {dir, prev, pid, url, windowMs, expireMs}
   * @param {object} io  {now, log, readLog, head, procs, reach, alive, kill, git, deps: () => Promise<string>, armed: () => boolean}
   */
  constructor(s, io) {
    this.s = { stableMs: STABLE_MS, ...s };
    this.io = io;
    this.start = this.lastTick = io.now();
    this.prevAt = this.start;  // last seen on the armed commit: only a run begun after this is the new code
    this.changedAt = null;     // the checkout moved
    this.badSince = null;      // the process list shows no connected runner since
    this.holdUntil = 0;        // no verdict before this
    this.casaDown = false;     // casa did not answer at the last look
    this.rolled = null;        // {at, killed}
    this.said = null;
  }

  /** Log a condition once, not at every poll. */
  note(m) { if (m !== this.said) { this.said = m; this.io.log(m); } }

  async look() {
    let l;
    try { l = parseLog(await this.io.readLog()); } catch (e) { return { up: false, clear: false, why: `runner.log is unreadable (${e.message})` }; }
    const r = l.run;
    const quiet = this.io.now() - (l.lastAt ?? 0);
    if (!r || quiet > FRESH_MS) return { up: false, clear: false, run: r, why: r ? `runner.log has been silent for ${Math.round(quiet / MIN)} min` : 'runner.log names no run' };
    const live = !!r.pid && !r.ended && this.io.alive(r.pid);
    return { up: r.up && live, clear: true, run: r, live, why: r.up && !live ? 'its process is gone' : r.why };
  }

  /** One look. Returns the closing line when the guard is finished, else null. */
  async tick() {
    const { io, s } = this;
    const now = io.now();
    const gap = now - this.lastTick;
    this.lastTick = now;
    // Asleep or frozen: that time was not the new runner's to use.
    if (gap > MIN + 45_000 && this.changedAt) { this.changedAt += gap; this.holdUntil = now + 2 * MIN; io.log(`no look for ${Math.round(gap / MIN)} min (the PC slept?); that time is not counted`); }
    if (this.rolled) return this.returning(now);
    if (!io.armed()) return 'disarmed; nothing was changed';
    let head;
    try { head = io.head(); } catch (e) {
      if (now - (this.changedAt ?? this.start + s.expireMs) > s.windowMs + UNDECIDED_MS) return `gave up: ${e.message}; nothing was changed`;
      this.note(`waiting: ${e.message}`); return null;
    }
    if (head === s.prev) {
      this.prevAt = now; this.badSince = null;
      if (this.changedAt) { this.changedAt = null; io.log(`the checkout is back on ${short(s.prev)} (the updater undid it); waiting for an update again`); }
      return now - this.start > s.expireMs ? `expired: no update in ${Math.round(s.expireMs / MIN)} min; nothing was changed` : null;
    }
    if (!this.changedAt) { this.changedAt = this.lastUp = now; io.log(`the checkout moved ${short(s.prev)} -> ${short(head)}; the new runner has ${Math.round(s.windowMs / 6000) / 10} min to connect to casa`); }

    const v = await this.look();
    const deadline = this.changedAt + s.windowMs;
    // Not by pid: the old code may have been restarted since arming, and a pid can come back.
    const isNew = v.run?.at >= this.prevAt;
    if (v.up) {
      this.lastUp = now; this.badSince = null;
      if (isNew && now - v.run.since >= s.stableMs) return `healthy: ${short(head)} (pid ${v.run.pid}) has been connected to casa for ${Math.round((now - v.run.since) / 1000)} s; nothing was changed`;
    }
    if (now > deadline + UNDECIDED_MS) return `gave up: no verdict in ${Math.round((now - this.changedAt) / MIN)} min (last: ${this.said ?? v.why ?? (isNew ? 'it kept dropping the link' : 'the old runner never restarted')}); nothing was changed`;
    if (v.up) return null;
    // Asked during the window too: casa coming back just before the deadline must not cost a good runner.
    if (!await io.reach()) { this.casaDown = true; this.badSince = null; this.note('casa does not answer this PC at all, so the new code cannot be judged; waiting for casa'); return null; }
    if (this.casaDown) { this.casaDown = false; this.holdUntil = io.now() + CASA_BACK_MS; this.note(`casa answers again; the runner gets at least ${CASA_BACK_MS / MIN} min to reconnect`); }
    if (now < deadline || now < this.holdUntil || now - this.lastUp < Math.min(BLIP_MS, s.windowMs)) return null;

    let seen = null; let runner = null;
    try { seen = await io.procs(); runner = findRunner(seen.procs, s.dir); } catch (e) { seen = null; this.note(`the process list cannot be used: ${e.message}`); }
    // The log is about another process than the one running: it does not describe now.
    const clear = v.clear && !(seen && v.live && runner?.pid !== v.run.pid) && !(runner && (v.run.ended || (v.run.pid && v.run.pid !== runner.pid)));
    if (!clear) {
      const since = this.badSince; this.badSince = null;
      if (!seen) { this.note(`${v.why}, and the process list cannot be read either: not acting on that`); return null; }
      if (runner && !seen.conns) { this.note(`${v.why}, and the runner's connections cannot be read: not acting on that`); return null; }
      if (runner && seen.conns.includes(runner.pid)) { this.note(`${v.why}, but the runner (pid ${runner.pid}) has a connection to casa: leaving it alone`); return null; }
      // One look may fall between two connections or two starts.
      this.badSince = since ?? now;
      if (now - this.badSince < Math.min(BLIP_MS, s.windowMs)) return null;
    }
    if ((await this.look()).up) return null;   // it connected while we asked
    return this.rollback(head, clear ? v.why : `${v.why}; ${runner ? `pid ${runner.pid} has no connection to casa` : 'no runner is running'}`);
  }

  async rollback(head, why) {
    const { io, s } = this;
    io.log(`NOT healthy: ${short(head)} is not connected to casa: ${why}. Rolling back to ${short(s.prev)}`);
    try {
      if (!await io.git(['merge-base', '--is-ancestor', s.prev, head]).then(() => true, (e) => { if (e.exitCode === 1) return false; throw e; })) return `NOT rolled back: ${short(head)} does not build on ${short(s.prev)}, so this is not the update it was armed for; nothing was changed`;
      const diff = (await io.git(['diff', '--binary', 'HEAD'])).stdout;
      if (diff.trim()) { io.saveDiff(diff); io.log('the checkout had uncommitted changes; saved as guard.diff beside this log'); }
      // git moves HEAD last: if it is there, the files are too, whatever it said (a timeout).
      await io.git(['reset', '--hard', '--quiet', s.prev]).catch((e) => { if (io.head() !== s.prev) throw e; });
    } catch (e) { io.log(`rollback failed, trying again: ${e.message}`); return null; }
    const at = io.now();
    io.log(`the checkout is on ${short(s.prev)} again`);
    this.rolled = { at, killed: null };
    try { io.log(`node_modules: ${await io.deps()}`); } catch (e) { io.log(`node_modules could not be put back here (${e.message}); the supervisor tries again when it starts the runner`); }
    await this.endNew();
    return null;
  }

  /** End the runner that still has the new code loaded: identified, and started before the checkout was back. */
  async endNew() {
    const { io, s, rolled } = this;
    if (rolled.killed != null) return;
    let r;
    try { r = findRunner((await io.procs()).procs, s.dir); } catch (e) { this.note(`cannot identify the new runner, so not ending any process yet: ${e.message}`); return; }
    if (!r) { rolled.killed = 0; io.log('no runner is running; the supervisor starts the old code at its next try (up to 5 min)'); return; }
    if (!r.startedAt) { this.note(`cannot tell for certain when pid ${r.pid} and its supervisor started, so not ending it`); return; }
    if (r.startedAt > rolled.at) { rolled.killed = 0; io.log(`the supervisor has started the old code already (pid ${r.pid})`); return; }
    try { io.kill(r.pid); rolled.killed = r.pid; io.log(`ended the new runner (pid ${r.pid}, ${s.dir}\\src\\main.mjs); the supervisor starts the old code`); } catch (e) { this.note(`could not end pid ${r.pid}: ${e.message}`); }
  }

  async returning(now) {
    await this.endNew();
    const v = await this.look();
    if (v.up && v.run.at >= this.rolled.at - 1000) return `ROLLED BACK: ${short(this.s.prev)} (pid ${v.run.pid}) is connected to casa again`;
    if (this.rolled.killed == null) return now - this.rolled.at > UNDECIDED_MS ? `ROLLED BACK to ${short(this.s.prev)}, but the new runner could not be ended and may still be running (${this.said}); the old code starts when it ends` : null;
    if (now - (this.rolled.killedAt ??= now) > RETURN_MS) return `ROLLED BACK to ${short(this.s.prev)}, but it has not connected in ${RETURN_MS / MIN} min either: ${v.why}`;
    return null;
  }
}

// ----------------------------------------------------------------- CLI ---

/** The copies of node_modules, one folder per arming: a disarmed guard still ending deletes only its own. */
const keepsOf = (dir) => join(dir, '.deps-guard');

/**
 * node_modules of the armed commit: its install if it is still whole, else the
 * copy; then the supervisor's own check. The new code may be starting at this
 * very moment and delete what is not linked (Deps.gc), so the copy stays where
 * it is and this is repeated until the check passes. Without a marker, an
 * install counts as being built and gc leaves it alone: the marker comes last.
 */
export async function putDepsBack({ dir, hash, keep }, tries = 3) {
  const d = new Deps({ dir, run });
  for (let i = 1; ; i++) {
    try {
      let at = await d.findBuilt(hash);
      if (!at) {
        at = join(d.store, `${hash}-${Date.now().toString(36)}`);
        await cp(keep, at, { recursive: true, verbatimSymlinks: true, filter: (f) => basename(f) !== MARKER });
        await copyFile(join(keep, MARKER), join(at, MARKER));
      }
      await d.point(at);
      const { stdout } = await run(process.execPath, [join(dir, 'src', 'deps.mjs'), 'ensure'], { cwd: dir, timeoutMs: 16 * MIN });
      return stdout.trim().split(/\r?\n/)[0];
    } catch (e) { if (i >= tries) throw e; }
  }
}

/** Is this pid a guard? By its command line: after a reboot the recorded pid may be anybody's. */
const isGuard = async (pid) => alive(pid) && (await windowsProcs(443)).procs.some((p) => p.pid === pid && /guard\.mjs"? watch /i.test(p.cmd ?? ''));

async function arm(o, files, out) {
  const old = readState(files.state);
  if (old && await isGuard(old.guard)) throw new Error(`a guard is already armed (pid ${old.guard}); disarm it first`);
  const l = parseLog(await readLog(files.log, 5));
  if (!l.url) throw new Error(`${files.log} has no "connected to casa" line, so the guard could not tell a healthy runner`);
  const { procs, conns } = await windowsProcs(portOf(l.url));
  const r = findRunner(procs, o.dir);
  if (!r) throw new Error('no runner started by casa-runner.ps1 was found');
  const no = [];
  if (!l.run?.up || l.run.pid !== r.pid) no.push(`runner.log does not say that the running runner (pid ${r.pid}) is connected (it says: pid ${l.run?.pid}, ${l.run?.why ?? 'connected'})`);
  if (Date.now() - l.lastAt > FRESH_MS) no.push('runner.log has been silent for more than 3 min');
  if (!conns?.includes(r.pid)) no.push(`the runner's TCP connection to casa ${conns ? 'was not found' : 'cannot be read'}`);
  if (!await casaAnswers(l.url)) no.push(`casa does not answer this process at ${httpUrl(l.url)}`);
  const git = async (...a) => (await run('git', a, { cwd: r.dir })).stdout.trim();
  const prev = headOf(r.dir);
  if (await git('rev-parse', 'HEAD') !== prev) no.push('git and the .git files disagree about HEAD');
  if (await git('status', '--porcelain', '--untracked-files=no')) no.push('the checkout has uncommitted changes');
  const d = new Deps({ dir: r.dir, run });
  const st = await d.state();
  const hash = lockHash(await readFile(join(r.dir, 'package-lock.json'), 'utf8'));
  if (st.kind !== 'link' || (await d.readMarker(st.target))?.hash !== hash) no.push('node_modules is not a finished install of the current lockfile (node src/deps.mjs ensure)');
  if (no.length) throw new Error(no.join('; '));
  await rm(keepsOf(r.dir), { recursive: true, force: true });
  const keep = join(keepsOf(r.dir), Date.now().toString(36));
  const drop = () => rm(keep, { recursive: true, force: true });
  try {
    await cp(st.target, keep, { recursive: true, verbatimSymlinks: true });
  } catch (e) { await drop().catch(() => {}); throw new Error(`could not copy node_modules: ${e.message}`); }

  // CASA_GUARD_TEST: shorter times for a trial with a fake runner.
  const s = { dir: r.dir, prev, pid: r.pid, hash, keep, url: l.url, log: files.log, windowMs: o.minutes * MIN, expireMs: o.expire * MIN, ...JSON.parse(process.env.CASA_GUARD_TEST ?? '{}') };
  // detached: not in this node's job object, so it outlives the session. cwd: a process's folder cannot be deleted.
  const c = spawn(process.execPath, [fileURLToPath(import.meta.url), 'watch', files.state], { detached: true, stdio: 'ignore', windowsHide: true, cwd: homedir() });
  await new Promise((res, rej) => { c.once('spawn', res); c.once('error', rej); });
  c.unref();
  writeFileSync(files.state, JSON.stringify({ ...s, guard: c.pid }, null, 1));
  for (let i = 0; i < 240; i++) {
    await new Promise((res) => setTimeout(res, 500));
    const now = readState(files.state);
    if (now?.ready) { out(`ARMED (pid ${c.pid}) on ${short(prev)}: ${now.ready}. Log: ${files.guardLog}`); return 0; }
    if (!alive(c.pid)) break;
  }
  try { process.kill(c.pid); } catch { /* gone */ }
  rmSync(files.state, { force: true });
  await drop();
  throw new Error(`the guard process did not come up; see ${files.guardLog}`);
}

const readState = (f) => { try { return JSON.parse(readFileSync(f, 'utf8')); } catch { return null; } };
const filesOf = (log) => ({ log, state: join(dirname(log), 'guard.json'), guardLog: join(dirname(log), 'guard.log'), diff: join(dirname(log), 'guard.diff') });

async function watch(stateFile) {
  let s = null;
  for (let i = 0; i < 40 && s?.guard !== process.pid; i++) { await new Promise((r) => setTimeout(r, 250)); s = readState(stateFile); }
  if (s?.guard !== process.pid) return 1;
  const files = filesOf(s.log);
  const log = (m) => { try { appendFileSync(files.guardLog, `${new Date().toISOString()} ${m}\n`); } catch { /* the log must not end the guard */ } };
  process.on('uncaughtException', (e) => { log(`guard FAILED and ended: ${e?.stack ?? e}`); process.exit(1); });
  process.on('unhandledRejection', (e) => { log(`guard FAILED and ended: ${e?.stack ?? e}`); process.exit(1); });
  // The PC stays awake while this process lives (awake.mjs: the helper watches its pid).
  let held = false;
  const awake = windowsInhibitor({ log: (m) => { log(m); if (/accepted the request/.test(m)) held = true; } });
  awake.acquire();
  for (let i = 0; i < 40 && !held; i++) await new Promise((r) => setTimeout(r, 500));
  // The same look from THIS process: it has no console and no session, unlike the one that ran `arm`.
  try {
    const { procs, conns } = await windowsProcs(portOf(s.url));
    if (findRunner(procs, s.dir)?.pid !== s.pid || !conns?.includes(s.pid)) throw new Error(`it does not show the runner (pid ${s.pid}) connected`);
  } catch (e) { log(`NOT armed: the guard cannot use the process list: ${e.message}`); return 1; }
  const ready = `${Math.round(s.windowMs / 6000) / 10} min for the new runner to connect; expires in ${Math.round(s.expireMs / MIN)} min if no update comes; the PC is ${held ? 'held awake' : 'NOT held awake'}`;
  log(`armed on ${short(s.prev)} in ${s.dir}, runner pid ${s.pid}: ${ready}`);
  writeFileSync(stateFile, JSON.stringify({ ...s, ready }, null, 1));

  const g = new Guard(s, {
    now: Date.now, log, alive,
    armed: () => { try { return JSON.parse(readFileSync(stateFile, 'utf8')).guard === process.pid; } catch (e) { return e.code !== 'ENOENT'; } },
    readLog: () => readLog(s.log),
    head: () => headOf(s.dir),
    procs: () => windowsProcs(portOf(s.url)),
    reach: () => casaAnswers(s.url),
    kill: (pid) => process.kill(pid),
    git: (args) => run('git', args, { cwd: s.dir }),
    saveDiff: (t) => writeFileSync(files.diff, t),
    deps: () => putDepsBack(s),
  });
  for (let end = null; !end;) {
    await new Promise((r) => setTimeout(r, s.pollMs ?? POLL_MS));
    try { end = await g.tick(); } catch (e) { g.note(`look failed: ${e?.stack ?? e}`); }
    if (end) log(end);
  }
  if (readState(stateFile)?.guard === process.pid) rmSync(stateFile, { force: true });
  await rm(s.keep, { recursive: true, force: true }).catch((e) => log(`could not delete ${s.keep}: ${e.message}`));
  return 0;
}

export async function cli(argv, out = console.log) {
  const usage = 'usage: node guard.mjs arm [--minutes 10] [--expire 60] [--dir <runner folder>] [--log <runner.log>] | status | disarm';
  let a;
  try { a = parseArgs({ args: argv, allowPositionals: true, options: { minutes: { type: 'string', default: '10' }, expire: { type: 'string', default: '60' }, dir: { type: 'string' }, log: { type: 'string' } } }); } catch (e) { out(`${e.message}\n${usage}`); return 64; }
  const [cmd, arg] = a.positionals;
  const o = { minutes: Number(a.values.minutes), expire: Number(a.values.expire), dir: a.values.dir ? resolve(a.values.dir) : null };
  if (!['arm', 'status', 'disarm', 'watch'].includes(cmd) || !(o.minutes >= 3 && o.minutes <= 60) || !(o.expire >= 5 && o.expire <= 240)) { out(usage); return 64; }
  if (process.platform !== 'win32') { out('the guard is for a runner under the Windows supervisor (casa-runner.ps1)'); return 1; }
  if (cmd === 'watch') return watch(arg);
  const files = filesOf(resolve(a.values.log ?? join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'casa-runner', 'runner.log')));
  const s = readState(files.state);
  try {
    if (cmd === 'arm') return await arm(o, files, out);
    if (cmd === 'disarm') { rmSync(files.state, { force: true }); out(s ? `disarmed; the guard (pid ${s.guard}) ends at its next look, within ${POLL_MS / 1000} s` : 'no guard was armed'); return 0; }
    const tail = (() => { try { return readFileSync(files.guardLog, 'utf8').trim().split('\n').slice(-8).join('\n'); } catch { return '(no guard.log)'; } })();
    out(`${s?.ready && await isGuard(s.guard) ? `ARMED (pid ${s.guard}) on ${short(s.prev)}: ${s.ready}` : `not armed${s ? ` (its process ${s.guard} is gone: a reboot, sign-out or kill)` : ''}`}\n${tail}`);
    return 0;
  } catch (e) { out(`${cmd === 'arm' ? 'NOT ARMED' : 'failed'}: ${e.message}`); return 1; }
}

let main = false;
try { main = realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { /* node -e: imported */ }
if (main) process.exit(await cli(process.argv.slice(2)));
