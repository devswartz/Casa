/*
 * The machine's CPU load, for the Machines card: CPU percent over the last
 * sample (a delta of os.cpus() times, every 30 s; works on Windows, where
 * os.loadavg() is always 0), the 1-minute load average (POSIX), the number
 * of node processes (every 2 min: /proc on Linux, `ps` on macOS, tasklist on
 * Windows), and `hot` once the CPU has stayed above 85% for 5 minutes.
 */
import { readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { cpus as osCpus, loadavg as osLoadavg } from 'node:os';
import { run } from './procguard.mjs';

export const SAMPLE_MS = 30_000;
export const COUNT_MS = 120_000;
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

/** How many node processes run (best effort; null when it cannot tell). */
export async function countNode({ platform = process.platform, exec = run } = {}) {
  try {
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
      return r.code === 0 ? r.stdout.split(/\r?\n/).filter((l) => /^"node\.exe"/i.test(l)).length : null;
    }
    const r = await exec('ps', ['-axo', 'comm='], { timeout: 10_000 });
    return r.code === 0 ? r.stdout.split('\n').filter((l) => /(^|\/)node$/.test(l.trim())).length : null;
  } catch { return null; }
}

export class LoadMonitor {
  constructor({ cpus = osCpus, loadavg = osLoadavg, count = countNode, now = Date.now, platform = process.platform, log = () => {}, onChange = () => {} } = {}) {
    Object.assign(this, { cpus, loadavg, count, now, platform, log, onChange });
    this.prev = null;
    this.cpu = null;
    this.at = null;
    this.hotSince = null;     // first sample of the current run above HOT_PCT
    this.hot = false;
    this.nodeProcs = null;
    this.lastCount = 0;
  }

  async sample() {
    const snap = this.cpus();
    if (this.prev) this.cpu = cpuPercent(this.prev, snap);
    this.prev = snap;
    this.at = this.now();
    if (this.cpu != null && this.cpu > HOT_PCT) this.hotSince ??= this.at;
    else if (this.cpu != null) this.hotSince = null;
    const hot = this.hotSince != null && this.at - this.hotSince >= HOT_MS;
    if (hot !== this.hot) {
      this.hot = hot;
      this.log(hot ? `CPU HOT: above ${HOT_PCT}% for ${Math.round((this.at - this.hotSince) / 60_000)} min` : 'CPU back to normal');
      this.onChange(this.view());
    }
    if (this.now() - this.lastCount >= COUNT_MS) { this.lastCount = this.now(); this.nodeProcs = await this.count({ platform: this.platform }); }
    return this.view();
  }

  start(ms = SAMPLE_MS) {
    this.sample().catch(() => {});
    this.timer = setInterval(() => { this.sample().catch(() => {}); }, ms);
    this.timer.unref?.();
  }

  stop() { clearInterval(this.timer); }

  /** For the hello: { at, cpu (%), load1, cores, nodeProcs, hot, hotSince }. */
  view() {
    const l = this.platform === 'win32' ? null : this.loadavg()[0];
    return { at: this.at, cpu: this.cpu, load1: Number.isFinite(l) ? Math.round(l * 100) / 100 : null, cores: this.cpus().length, nodeProcs: this.nodeProcs, hot: this.hot, hotSince: this.hot ? this.hotSince : null };
  }
}
