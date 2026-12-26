/*
 * The machine's CPU load, for the Machines card: CPU percent over the last
 * sample (a delta of os.cpus() times, every 30 s; works on Windows, where
 * os.loadavg() is always 0), the 1-minute load average (POSIX), the number
 * of node processes (every 2 min: /proc on Linux, `ps` on macOS, tasklist on
 * Windows, where each count starts a process: there every 10 min, and every
 * 2 min only while the CPU is hot or a session started or ended), and `hot` once the CPU has stayed above 85% for 5 minutes.
 */
import { readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { cpus as osCpus, loadavg as osLoadavg } from 'node:os';
import { run } from './procguard.mjs';

export const SAMPLE_MS = 30_000;
export const COUNT_MS = 120_000;
export const COUNT_IDLE_WIN_MS = 600_000;
export const HOT_PCT = 85;
export const HOT_MS = 5 * 60_000;

/** Busy percent between two os.cpus() snapshots (null when nothing elapsed). */
export function cpuPercent(a, b) {
  let busy = 0;
  let total = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const x = a[i].times;
    const y = b[i].times;
    const t = (y.user - x.user) + (y.nice - x.nice) + (y.sys - x.sys) + (y.irq - x.irq) + (y.idle - x.idle);
    busy += t - (y.idle - x.idle);
    total += t;
  }
  return total > 0 ? Math.max(0, Math.min(100, Math.round((busy / total) * 100))) : null;
}

/** How many node processes run. Throws (with the reason) when it cannot tell. */
export async function countNode({ platform = process.platform, exec = run } = {}) {
  {
    if (platform === 'linux') {
      let n = 0;
      for (const d of readdirSync('/proc')) {
        if (!/^\d+$/.test(d)) continue;
        // Not /proc/<pid>/comm: node names its main thread "MainThread". The executable, else argv[0].
        let exe = '';
        try { exe = readlinkSync(`/proc/${d}/exe`); } catch { try { exe = readFileSync(`/proc/${d}/cmdline`, 'utf8').split('\0')[0]; } catch { /* gone */ } }
        if (/(^|\/)(node|nodejs)$/.test(exe.replace(/ \(deleted\)$/, ''))) n++;
      }
      return n;
    }
    if (platform === 'win32') {
      const r = await exec('tasklist', ['/FI', 'IMAGENAME eq node.exe', '/FO', 'CSV', '/NH'], { timeout: 15_000, windowsHide: true });
      if (r.code !== 0) throw new Error(`tasklist exited ${r.code}${r.timedOut ? ' (timed out)' : ''}: ${String(r.stderr || r.stdout || '').trim().slice(0, 120)}`);
      return r.stdout.split(/\r?\n/).filter((l) => /^"node\.exe"/i.test(l)).length;
    }
    const r = await exec('ps', ['-axo', 'comm='], { timeout: 10_000 });
    if (r.code !== 0) throw new Error(`ps exited ${r.code}: ${String(r.stderr || '').trim().slice(0, 120)}`);
    return r.stdout.split('\n').filter((l) => /(^|\/)node$/.test(l.trim())).length;
  }
}

export class LoadMonitor {
  constructor({ cpus = osCpus, loadavg = osLoadavg, count = countNode, now = Date.now, platform = process.platform, log = () => {}, onChange = () => {}, onSample = () => {} } = {}) {
    Object.assign(this, { cpus, loadavg, count, now, platform, log, onChange, onSample });
    this.errors = {};
    this.prev = null;
    this.cpu = null;
    this.at = null;
    this.hotSince = null;     // first sample of the current run above HOT_PCT
    this.hot = false;
    this.nodeProcs = null;
    this.lastCount = 0;
    this.countAt = null;      // when nodeProcs was counted
    this.touched = false;     // a session started or ended since the last count
  }

  /** A session started or ended: the node count changed, so the next count does not wait for the idle interval. */
  touch() { this.touched = true; }

  async sample() {
    try {
      const snap = this.cpus();
      if (!Array.isArray(snap) || !snap.length) throw new Error('os.cpus() returned nothing');
      if (this.prev) {
        this.cpu = cpuPercent(this.prev, snap);
        if (this.cpu == null) throw new Error('no CPU time elapsed between samples');
      }
      this.prev = snap;
      delete this.errors.cpu;
    } catch (e) { this.cpu = null; this.errors.cpu = e.message; }
    this.at = this.now();
    if (this.cpu != null && this.cpu > HOT_PCT) this.hotSince ??= this.at;
    else if (this.cpu != null) this.hotSince = null;
    const hot = this.hotSince != null && this.at - this.hotSince >= HOT_MS;
    if (hot !== this.hot) {
      this.hot = hot;
      this.log(hot ? `CPU HOT: above ${HOT_PCT}% for ${Math.round((this.at - this.hotSince) / 60_000)} min` : 'CPU back to normal');
      this.onChange(this.view());
    }
    const every = this.platform === 'win32' && !this.hot && !this.touched && !this.errors.nodeProcs ? COUNT_IDLE_WIN_MS : COUNT_MS;
    if (this.now() - this.lastCount >= every) {
      this.lastCount = this.now();
      this.touched = false;
      try { this.nodeProcs = await this.count({ platform: this.platform }); this.countAt = this.lastCount; delete this.errors.nodeProcs; } catch (e) { this.nodeProcs = null; this.errors.nodeProcs = e.message; }
    }
    // Every sample is pushed (the runner sends it to casa), so the card never shows an old reading.
    try { this.onSample(this.view()); } catch { /* the next sample sends it */ }
    return this.view();
  }

  start(ms = SAMPLE_MS) {
    this.sample().catch(() => {});
    this.timer = setInterval(() => { this.sample().catch(() => {}); }, ms);
    this.timer.unref?.();
  }

  stop() { clearInterval(this.timer); }

  /**
   * For the hello and `disk` frames: { at, cpu (%), load1, cores, nodeProcs, nodeProcsAt, hot, hotSince, errors }.
   * `errors.cpu` / `errors.nodeProcs` / `errors.load1` say why a number is missing; a null number with no
   * error is still being measured. load1 is null on Windows (no load average there): `noLoadAvg` says so.
   */
  view() {
    const errors = { ...this.errors };
    let load1 = null;
    if (this.platform !== 'win32') {
      try { const l = this.loadavg()[0]; if (Number.isFinite(l)) load1 = Math.round(l * 100) / 100; else errors.load1 = 'os.loadavg() gave no number'; } catch (e) { errors.load1 = e.message; }
    }
    let cores = null;
    try { cores = this.cpus().length || null; } catch { /* cpu error already recorded */ }
    return { at: this.at, cpu: this.cpu, load1, noLoadAvg: this.platform === 'win32', cores, nodeProcs: this.nodeProcs, nodeProcsAt: this.countAt, hot: this.hot, hotSince: this.hot ? this.hotSince : null, errors };
  }
}
