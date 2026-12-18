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
 * KeepAwake is the state machine (idle -> busy -> grace -> idle); it is told
 * `update(busy)` whenever a session's status changes and drives an
 * inhibitor `{ acquire(), release() }`. The real inhibitor on Windows is one
 * hidden PowerShell child that calls SetThreadExecutionState(ES_CONTINUOUS |
 * ES_SYSTEM_REQUIRED) (no admin needed; the display may still turn off) and
 * then waits. Closing its stdin ends it, and Windows drops the request when
 * the thread that made it exits. It also exits on its own if this runner
 * dies (stdin reaches EOF, and it watches the parent process), so a crash
 * never leaves the PC held awake. Other platforms get no inhibitor at all.
 */
import { spawn } from 'node:child_process';

export const GRACE_MS = 2 * 60_000;

export class KeepAwake {
  /**
   * @param {object} o
   * @param {{acquire: () => void, release: () => void}} o.inhibitor
   * @param {number} [o.graceMs]
   * @param {(m: string) => void} [o.log]
   * @param {{set: Function, clear: Function}} [o.timers]   (tests)
   */
  constructor(o) {
    this.inhibitor = o.inhibitor;
    this.graceMs = o.graceMs ?? GRACE_MS;
    this.log = o.log ?? ((m) => console.log(`[runner] ${m}`));
    this.timers = o.timers ?? { set: (f, ms) => { const t = setTimeout(f, ms); t.unref?.(); return t; }, clear: (t) => clearTimeout(t) };
    this.state = 'idle';
    this.timer = null;
  }

  /**
   * `busy`: some session on this runner is mid-turn right now.
   * `hold`: a manager session is open or resumable here (keepAwakeManagers):
   * the PC stays held with nothing running, so a sleeping PC never makes the
   * manager read "offline". The 2 min grace follows the last of either.
   */
  update(busy, hold = false) {
    if (busy) {
      if (this.state === 'busy') return;
      if (this.state === 'grace' || this.state === 'hold') {
        if (this.timer) this.timers.clear(this.timer);
        this.timer = null;
        this.state = 'busy';
        this.log('keep-awake: working again; still holding the PC awake');
        return;
      }
      this.state = 'busy';
      try { this.inhibitor.acquire(); } catch (e) { this.log(`keep-awake: FAILED to hold the PC awake: ${e?.message ?? e}`); }
      this.log('keep-awake: a session is working; holding the PC awake (idle sleep blocked, display may sleep)');
      return;
    }
    if (hold) {
      if (this.state === 'hold') return;
      const fresh = this.state === 'idle';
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

  /** The runner is stopping: release at once. */
  stop() {
    if (this.timer) this.timers.clear(this.timer);
    this.timer = null;
    if (this.state !== 'idle') { try { this.inhibitor.release(); } catch { /* gone */ } this.log('keep-awake: released (runner stopping)'); }
    this.state = 'idle';
  }
}

/**
 * The helper's script. {PARENT} is this runner's pid. It prints `held` once
 * Windows accepted the request, then waits for stdin to close (the runner
 * releasing, or dying) or the runner's process to exit, whichever is first.
 */
export const HELPER_PS = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -Namespace CasaRunner -Name Power -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint esFlags);'
$parent = $null
try { $parent = [System.Diagnostics.Process]::GetProcessById({PARENT}) } catch { exit 4 }
# ES_CONTINUOUS (0x80000000) | ES_SYSTEM_REQUIRED (0x1). Not ES_DISPLAY_REQUIRED.
if ([CasaRunner.Power]::SetThreadExecutionState([uint32]2147483649) -eq 0) { [Console]::Out.WriteLine('refused'); exit 3 }
[Console]::Out.WriteLine('held')
$line = [Console]::In.ReadLineAsync()
while (-not $line.Wait(10000)) { if ($parent.HasExited) { break } }
[void][CasaRunner.Power]::SetThreadExecutionState([uint32]2147483648)
exit 0
`;

/** PowerShell's -EncodedCommand: base64 of UTF-16LE, so nothing needs quoting. */
export const encodePs = (script) => Buffer.from(script, 'utf16le').toString('base64');

/**
 * The Windows inhibitor: a hidden `powershell` child per held period.
 * @param {{spawn?: typeof spawn, log?: (m: string) => void, pid?: number}} [o]
 */
export function windowsInhibitor(o = {}) {
  const sp = o.spawn ?? spawn;
  const log = o.log ?? ((m) => console.log(`[runner] ${m}`));
  const pid = o.pid ?? process.pid;
  let child = null;
  return {
    acquire() {
      if (child) return;
      const c = sp('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodePs(HELPER_PS.replace('{PARENT}', String(pid)))], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      child = c;
      let out = '';
      let err = '';
      c.stdout?.on('data', (b) => {
        out += b;
        if (out.includes('held')) { log(`keep-awake: Windows accepted the request (helper pid ${c.pid})`); out = ''; }
      });
      c.stderr?.on('data', (b) => { err = (err + b).slice(-400); });
      c.stdin?.on('error', () => { /* helper already gone */ });
      c.on('error', (e) => { log(`keep-awake: helper could not start: ${e.message}`); if (child === c) child = null; });
      c.on('exit', (code) => {
        if (child === c) {
          child = null;
          log(`keep-awake: helper ended unexpectedly (exit ${code}${out.includes('refused') ? ', Windows refused the request' : ''}${err.trim() ? `: ${err.trim().replace(/\s+/g, ' ')}` : ''}); the PC may sleep`);
        }
      });
    },
    release() {
      const c = child;
      child = null;
      if (!c) return;
      try { c.stdin?.end(); } catch { /* gone */ }
      // It exits within moments of EOF; a stuck one is ended outright.
      const t = setTimeout(() => { try { c.kill(); } catch { /* gone */ } }, 5000);
      t.unref?.();
      c.once('exit', () => clearTimeout(t));
    },
    get held() { return !!child; },
  };
}

/** The keeper for this platform, or null where there is nothing to do. */
export function keepAwakeFor(platform = process.platform, o = {}) {
  if (platform !== 'win32') return null;
  return new KeepAwake({ inhibitor: windowsInhibitor({ log: o.log }), log: o.log });
}
