/**
 * Keep the machine awake while a session is working (Windows only).
 *
 * 2026-12-02: Home PC went to sleep on its normal power timer in the middle
 * of a chat. While ANY session on this runner is mid-turn (starting, running
 * or waiting on Devon), and for GRACE_MS after the last one stops, the PC
 * must not idle-sleep. Once nothing is working, normal sleep applies again.
 * 2026-12-18: also held (no grace needed) while a manager session is open or
 * resumable here (config keepAwakeManagers, default true): a sleeping PC made
 * Devon's manager there read offline.
 *
 * 2026-12-18 (later): homepc slept 16:38-17:38 under a Game Design worker
 * whose turn had ENDED while its Godot test suite ran as a background task
 * (Bash run_in_background + Monitor): status `idle`, so only the 2 min grace
 * stood between it and sleep. "Working" is now (sessionWork): a turn in
 * progress (no time limit; a long tool call with no output counts), a
 * question waiting, or background tasks still running, plus any harness or
 * ComfyUI job running or queued on this PC (JobWatch). A turn is let go only
 * when it is clearly dead: running, no tool call in flight, no background
 * task, and nothing at all from Claude Code for STALL_MS. That is said in the
 * session and the log, never silent. Long holds are logged hourly and noted
 * in the session every LONG_HOLD_MS, so a hung job stays visible.
 *
 * KeepAwake is the state machine (idle -> busy -> grace -> idle); it is told
 * `update(busy)` whenever a session's status changes and drives an
 * inhibitor `{ acquire(), release() }`. The real inhibitor on Windows is one
 * hidden PowerShell child that calls SetThreadExecutionState(ES_CONTINUOUS |
 * ES_SYSTEM_REQUIRED) (no admin needed; the display may still turn off) and
 * then waits. The runner ends it to release; Windows drops the request with
 * the process. Other platforms get no inhibitor at all.
 *
 * 2026-12-26: homepc slept 2 s after an update's restart began, twice: the
 * runner released its hold on the way out and the idle timer had long run
 * out. So the helper now OUTLIVES the runner: if the runner ends without
 * releasing (an update, a restart, a crash, a kill) the helper holds on for
 * LINGER_MS more and then exits by itself. The next runner takes its own hold
 * meanwhile; if none comes back, the PC may sleep after that. It is started
 * through `cmd /c start /b`: Node on Windows keeps its own children in a job
 * object that kills them the moment node exits, but not their children. Not
 * `detached`: without a console Windows PowerShell exits 0 at once, running
 * nothing (seen on homepc).
 *
 * By hand, for a gap no runner covers (`hold`, default 15 min, max 120):
 *   node src/awake.mjs hold 20
 */
import { spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';

export const GRACE_MS = 2 * 60_000;
/** How long the hold outlives a runner that ended without releasing it: covers a restart, bounded if none follows. */
export const LINGER_MS = 5 * 60_000;
/** A turn with no tool in flight and nothing from Claude Code for this long is dead, not working. */
export const STALL_MS = 30 * 60_000;
/** How often the local harness and ComfyUI are asked whether a job is running. */
export const JOB_POLL_MS = 30_000;
/** A session holding the PC this long is noted in the session (and again each period). */
export const LONG_HOLD_MS = 4 * 3600_000;
/** How often a long hold is repeated in the log. */
export const HOLD_LOG_MS = 3600_000;

export class KeepAwake {
  /**
   * @param {object} o
   * @param {{acquire: () => void, release: () => void, handOver: () => void}} o.inhibitor
   * @param {number} [o.graceMs]
   * @param {(m: string) => void} [o.log]
   * @param {{set: Function, clear: Function}} [o.timers]   (tests)
   */
  constructor(o) {
    this.inhibitor = o.inhibitor;
    this.graceMs = o.graceMs ?? GRACE_MS;
    this.log = o.log ?? ((m) => console.log(`[runner] ${m}`));
    this.timers = o.timers ?? { set: (f, ms) => { const t = setTimeout(f, ms); t.unref?.(); return t; }, clear: (t) => clearTimeout(t) };
    this.now = o.now ?? (() => Date.now());
    this.state = 'idle';
    this.stopped = false;
    this.timer = null;
    this.why = '';          // what holds it now (for the log)
    this.heldAt = null;     // when the current hold began
    this.loggedAt = null;   // the last "still holding" line
  }

  /** One "still holding" line per HOLD_LOG_MS while held, saying what holds it. */
  remind() {
    if (this.state !== 'busy' && this.state !== 'hold') return;
    const now = this.now();
    if (now - (this.loggedAt ?? now) < HOLD_LOG_MS) return;
    this.loggedAt = now;
    const h = Math.round(((now - (this.heldAt ?? now)) / 3600_000) * 10) / 10;
    this.log(`keep-awake: still holding the PC awake (${h} h): ${this.why || (this.state === 'hold' ? 'a manager session is open' : 'a session is working')}`);
  }

  began() { this.heldAt = this.now(); this.loggedAt = this.heldAt; }

  /**
   * `busy`: some session on this runner is mid-turn right now.
   * `hold`: a manager session is open or resumable here (keepAwakeManagers):
   * the PC stays held with nothing running, so a sleeping PC never makes the
   * manager read "offline". The 2 min grace follows the last of either.
   */
  update(busy, hold = false, why = '') {
    if (this.stopped) return;   // sessions still closing must not start a second helper
    this.why = busy ? String(why || '') : '';
    if (busy) {
      if (this.state === 'busy') { this.remind(); return; }
      if (this.state === 'grace' || this.state === 'hold') {
        if (this.timer) this.timers.clear(this.timer);
        this.timer = null;
        this.state = 'busy';
        this.log('keep-awake: working again; still holding the PC awake');
        return;
      }
      this.state = 'busy';
      this.began();
      try { this.inhibitor.acquire(); } catch (e) { this.log(`keep-awake: FAILED to hold the PC awake: ${e?.message ?? e}`); }
      this.log(`keep-awake: ${this.why ? `working (${this.why})` : 'a session is working'}; holding the PC awake (idle sleep blocked, display may sleep)`);
      return;
    }
    if (hold) {
      if (this.state === 'hold') { this.remind(); return; }
      const fresh = this.state === 'idle';
      if (fresh) this.began();
      if (this.timer) this.timers.clear(this.timer);
      this.timer = null;
      this.state = 'hold';
      if (fresh) { try { this.inhibitor.acquire(); } catch (e) { this.log(`keep-awake: FAILED to hold the PC awake: ${e?.message ?? e}`); } }
      this.log('keep-awake: a manager session is open; holding the PC awake so it stays reachable (idle sleep blocked, display may sleep)');
      return;
    }
    if (this.state !== 'busy' && this.state !== 'hold') return;
    this.state = 'grace';
    this.timer = this.timers.set(() => this.expire(), this.graceMs);
    this.log(`keep-awake: nothing working; normal sleep resumes in ${Math.round(this.graceMs / 1000)} s unless work starts again`);
  }

  expire() {
    if (this.state !== 'grace') return;
    this.timer = null;
    this.state = 'idle';
    try { this.inhibitor.release(); } catch { /* already gone */ }
    this.log('keep-awake: released; normal sleep applies again');
  }

  /** The runner is stopping. A hold is left to outlive it (LINGER_MS), so the PC cannot sleep before the next runner is up. */
  stop() {
    if (this.timer) this.timers.clear(this.timer);
    this.timer = null;
    this.stopped = true;
    if (this.state === 'idle') return;
    this.state = 'idle';
    try {
      this.inhibitor.handOver();
      this.log(`keep-awake: runner stopping; the PC stays held for up to ${Math.round(LINGER_MS / 60_000)} min more, for the next runner to take over`);
    } catch (e) { this.log(`keep-awake: FAILED to hold the PC awake across the restart: ${e?.message ?? e}`); }
  }
}

const TURN = ['starting', 'running'];
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * What a session is doing that must keep the PC awake, or null.
 *   {kind: 'waiting'}     a question or approval is waiting for an answer
 *   {kind: 'tool'}        a turn with a tool call in flight (no time limit)
 *   {kind: 'background'}  background tasks it started still run (turn over or not)
 *   {kind: 'turn'}        a turn in progress
 *   {kind: 'stalled'}     a turn that is clearly dead: running, no tool in
 *                         flight, no background task, nothing from Claude Code
 *                         for `stallMs`. Not work: it does not hold the PC.
 * `finished`: its team node is put away (reported, stopped, archived), so
 * background tasks it left running are not work.
 * @param {{status:string, closed?:boolean, asks?:Map, tools?:Set, bg?:Set, lastActivityAt?:number}} s
 */
export function sessionWork(s, { now = Date.now(), stallMs = STALL_MS, finished = false } = {}) {
  if (!s || s.closed) return null;
  const bg = s.bg?.size ?? 0;
  if (s.status === 'waiting' || s.asks?.size) return { kind: 'waiting', what: 'waiting for an answer' };
  if (TURN.includes(s.status)) {
    const tools = s.tools?.size ?? 0;
    if (tools) return { kind: 'tool', what: `a turn with ${plural(tools, 'tool call')} in progress` };
    if (bg) return { kind: 'background', what: `a turn in progress, ${plural(bg, 'background task')}` };
    const quietMs = now - (s.lastActivityAt ?? now);
    if (stallMs > 0 && quietMs >= stallMs) return { kind: 'stalled', quietMs, what: `a turn with no output for ${Math.round(quietMs / 60_000)} min` };
    return { kind: 'turn', what: 'a turn in progress' };
  }
  if (bg && !finished) return { kind: 'background', what: `${plural(bg, 'background task')} still running` };
  return null;
}

/** Harness job states that are work on this PC (queued ones run as soon as they can). */
export const ACTIVE_JOB_STATES = Object.freeze(['queued', 'waiting_gpu', 'running']);
/** An error that means the service is not there at all: nothing of it can be running. */
const ABSENT = /not running on this machine|not installed or has never started/;

/**
 * Is a harness or ComfyUI job running or queued on THIS machine? Polls the
 * local harnessd (GET /v1/lock: GPU/CPU holders, including casa imagegen
 * leases, and waiters; GET /v1/jobs: queued, waiting_gpu or running jobs) and
 * ComfyUI (GET /queue: running or pending prompts, which also covers Devon's
 * own browser tab). `what` is null when idle, else a short description.
 * A service that is not running or not installed holds nothing (its jobs die
 * with it). Any other failure (a timeout, a bad answer) keeps what that
 * source last said: never act on bad data. Each change of a source's error is
 * logged once.
 */
export class JobWatch {
  /**
   * @param {object} o
   * @param {(a: object) => Promise<{status:number, json:any}>} o.harness   harnessCall
   * @param {(a: object) => Promise<{status:number, json:any}>} o.comfy     comfyCall
   * @param {(m: string) => void} [o.log]
   * @param {number} [o.intervalMs]
   */
  constructor(o) {
    this.o = o;
    this.log = o.log ?? ((m) => console.log(`[runner] ${m}`));
    this.intervalMs = o.intervalMs ?? JOB_POLL_MS;
    this.onChange = o.onChange ?? null;
    this.last = { harness: null, comfy: null };
    this.errs = { harness: null, comfy: null };
    this.what = null;
    this.timer = null;
    this.polling = null;
  }

  start() {
    if (this.timer) return;
    this.poll();
    this.timer = setInterval(() => this.poll(), this.intervalMs);
    this.timer.unref?.();
  }

  stop() { if (this.timer) clearInterval(this.timer); this.timer = null; }

  async harnessWork() {
    const call = (path) => this.o.harness({ method: 'GET', path, timeout_ms: 10_000 }).then((r) => {
      if (r?.status !== 200) throw new Error(`harnessd answered HTTP ${r?.status} on ${path}: ${String(r?.json?.reason ?? r?.json?.error ?? '').slice(0, 160)}`);
      return r.json;
    });
    const [lock, jobs] = await Promise.all([call('/v1/lock'), call('/v1/jobs?limit=100')]);
    if (!lock || typeof lock !== 'object' || !Array.isArray(jobs)) throw new Error('harnessd answered something that is not a lock state and a job list');
    const out = [];
    const active = jobs.filter((j) => ACTIVE_JOB_STATES.includes(j?.state));
    for (const j of active.slice(0, 3)) out.push(`harness job ${String(j.id).slice(0, 40)} ${j.state}${j.title ? ` (${String(j.title).slice(0, 60)})` : ''}`);
    if (active.length > 3) out.push(`${active.length - 3} more harness jobs`);
    // Holders the job list does not explain: casa imagegen leases, a running install.
    const known = new Set(active.map((j) => String(j.id)));
    const others = [...(lock.holders ?? []), ...(lock.waiting ?? [])].filter((h) => ![...known].some((id) => String(h?.holder ?? '').includes(id)));
    if (others.length) out.push(`GPU lock: ${others.slice(0, 2).map((h) => String(h?.label ?? h?.holder ?? '?').slice(0, 60)).join(', ')}${others.length > 2 ? ` +${others.length - 2}` : ''}`);
    return out.join(', ') || null;
  }

  async comfyWork() {
    const r = await this.o.comfy({ method: 'GET', path: '/queue' });
    if (r?.status !== 200 || !r.json || typeof r.json !== 'object') throw new Error(`ComfyUI answered HTTP ${r?.status} on /queue`);
    const running = Array.isArray(r.json.queue_running) ? r.json.queue_running.length : 0;
    const pending = Array.isArray(r.json.queue_pending) ? r.json.queue_pending.length : 0;
    if (!running && !pending) return null;
    return `ComfyUI ${running ? `${running} running` : ''}${running && pending ? ', ' : ''}${pending ? `${pending} queued` : ''}`;
  }

  /** One look at both. Concurrent calls share the look in flight. */
  poll() {
    if (this.polling) return this.polling;
    this.polling = (async () => {
      const ask = async (k, f) => {
        try {
          this.last[k] = await f();
          if (this.errs[k]) this.log(`keep-awake: ${k} answering again`);
          this.errs[k] = null;
        } catch (e) {
          const m = String(e?.message ?? e).slice(0, 240);
          const absent = ABSENT.test(m);
          if (m !== this.errs[k]) this.log(`keep-awake: cannot ask ${k} whether a job is running: ${m}${absent ? ' (nothing of it can be running)' : '; keeping what it last said'}`);
          this.errs[k] = m;
          if (absent) this.last[k] = null;
        }
      };
      await Promise.all([ask('harness', () => this.harnessWork()), ask('comfy', () => this.comfyWork())]);
      const what = [this.last.harness, this.last.comfy].filter(Boolean).join('; ') || null;
      if (what !== this.what) {
        this.what = what;
        try { this.onChange?.(what); } catch (e) { this.log(`keep-awake: ${e?.message ?? e}`); }
      }
      return what;
    })().finally(() => { this.polling = null; });
    return this.polling;
  }
}

/**
 * The helper's script. {PARENT} is this runner's pid, {LINGER} seconds. It
 * prints `held <its pid>` once Windows accepted the request, waits for the runner to
 * end, holds for {LINGER} s more and exits. A runner that releases kills it.
 * No stdin: PowerShell itself reads a redirected one.
 */
export const HELPER_PS = String.raw`
$ErrorActionPreference = 'Stop'
$parent = $null
try { $parent = [System.Diagnostics.Process]::GetProcessById({PARENT}); $null = $parent.Handle } catch { }
Add-Type -Namespace CasaRunner -Name Power -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint esFlags);'
# ES_CONTINUOUS (0x80000000) | ES_SYSTEM_REQUIRED (0x1). Not ES_DISPLAY_REQUIRED.
if ([CasaRunner.Power]::SetThreadExecutionState([uint32]2147483649) -eq 0) { [Console]::Out.WriteLine('refused'); exit 3 }
try { [Console]::Out.WriteLine("held $PID") } catch { }
if ($parent) { try { $parent.WaitForExit() } catch { } }
Start-Sleep -Seconds {LINGER}
exit 0
`;

/** PowerShell's -EncodedCommand: base64 of UTF-16LE, so nothing needs quoting. */
export const encodePs = (script) => Buffer.from(script, 'utf16le').toString('base64');

/** The helper's pid once Windows accepted its request, from what it printed. */
const heldPid = (out) => Number(/^held (\d+)\s/m.exec(out)?.[1]) || null;

/** Start one helper; the child returned is the short-lived cmd, whose `close` comes when the helper itself ends (its pipes). cwd is the home folder: a process's cwd cannot be deleted on Windows, and `hold` may run from a worktree. */
function startHelper(sp, pid, lingerMs) {
  const script = HELPER_PS.replace('{PARENT}', String(pid)).replace('{LINGER}', String(Math.round(lingerMs / 1000)));
  return sp('cmd.exe', ['/d', '/c', 'start', '/b', 'powershell.exe', '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodePs(script)],
    { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, cwd: homedir() });
}

/**
 * The Windows inhibitor: a hidden `powershell` child per held period.
 * @param {{spawn?: typeof spawn, log?: (m: string) => void, pid?: number, kill?: (pid: number) => void}} [o]
 */
export function windowsInhibitor(o = {}) {
  const sp = o.spawn ?? spawn;
  const log = o.log ?? ((m) => console.log(`[runner] ${m}`));
  const pid = o.pid ?? process.pid;
  let child = null;   // { pid: the helper's, once held; released }
  const end = o.kill ?? ((p) => process.kill(p));
  const kill = (h) => { try { end(h.pid); } catch { /* gone */ } };
  return {
    acquire() {
      if (child) return;
      const c = startHelper(sp, pid, LINGER_MS);
      const h = { pid: null, released: false };
      child = h;
      let out = '';
      let err = '';
      c.stdout?.on('data', (b) => {
        if (h.pid) return;
        out += b;
        h.pid = heldPid(out);
        if (!h.pid) return;
        if (h.released) kill(h);
        else log(`keep-awake: Windows accepted the request (helper pid ${h.pid})`);
      });
      c.stderr?.on('data', (b) => { err = (err + b).slice(-400); });
      const ended = (why) => { if (child === h) { child = null; log(`keep-awake: helper ${why}; the PC may sleep`); } h.pid = null; };
      c.on('error', (e) => ended(`could not start: ${e.message}`));
      c.on('close', () => ended(`ended unexpectedly${out.includes('refused') ? ' (Windows refused the request)' : ''}${err.trim() ? `: ${err.trim().replace(/\s+/g, ' ')}` : ''}`));
    },
    release() {
      const h = child;
      child = null;
      if (!h) return;
      h.released = true;   // still starting: ended the moment it says its pid
      if (h.pid) kill(h);
    },
    /** The runner is about to end: leave the helper to outlive it; start one if the last had died. */
    handOver() { if (!child) this.acquire(); },
    get held() { return !!child; },
  };
}

/** The keeper for this platform, or null where there is nothing to do. */
export function keepAwakeFor(platform = process.platform, o = {}) {
  if (platform !== 'win32') return null;
  return new KeepAwake({ inhibitor: windowsInhibitor({ log: o.log }), log: o.log });
}

/** `node src/awake.mjs hold [minutes]`: hold this PC awake with no runner involved; returns once Windows accepted it. */
export function holdCli(args, { platform = process.platform, spawn: sp = spawn, out = console.log, pid = process.pid } = {}) {
  const min = args[1] === undefined ? 15 : Number(args[1]);
  if (args[0] !== 'hold' || !(min >= 1 && min <= 120)) { out('usage: node awake.mjs hold [minutes, 1-120]'); return Promise.resolve(64); }
  if (platform !== 'win32') { out('keep-awake is only needed (and only works) on Windows'); return Promise.resolve(1); }
  return new Promise((res) => {
    const c = startHelper(sp, pid, min * 60_000);
    let text = '';
    const see = (b) => {
      text += b;
      const h = heldPid(text);
      if (h) { out(`holding this PC awake for ${min} min (helper pid ${h}; end it early with: taskkill /F /PID ${h})`); res(0); }
    };
    c.stdout.on('data', see);
    c.stderr.on('data', see);
    c.on('error', (e) => { out(`NOT held: ${e.message}`); res(1); });
    c.on('close', () => { if (!heldPid(text)) out(`NOT held: the helper ended: ${text.trim().slice(-400)}`); res(1); });
  });
}

let main = false;
try { main = realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { /* node -e: imported */ }
if (main) process.exit(await holdCli(process.argv.slice(2)));
