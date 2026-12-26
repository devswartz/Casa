/*
 * How many processes this runner starts, by command name.
 *
 * Why: on Work PC a third-party kernel driver leaks ~9 KB of nonpaged memory
 * per process START, so each git or PowerShell call costs memory until Windows
 * restarts. The count makes that load visible without special tools (README
 * "Process spawn load").
 *
 * node publishes every asynchronous child process it creates on the
 * `child_process` diagnostics channel, so nothing has to be counted at the
 * call sites, and what a dependency starts (the Claude SDK's own git calls)
 * counts too. NOT seen: synchronous starts, spawnSync and the like (none are used while
 * the runner runs; test/spawns.test.mjs checks), and what a started process starts
 * itself (git's helpers, a session's shells).
 */
import dc from 'node:diagnostics_channel';

const MINUTE = 60_000;
const KEEP = 60;           // minutes
const MAX_NAMES = 60;      // distinct names per minute; the rest count as "other"

const base = (s) => String(s ?? '').split(/[\\/]/).pop().toLowerCase().replace(/\.(exe|cmd|bat)$/, '') || '?';

/** "git worktree list", "powershell", "claude": the command, and for git its subcommand. Never a path or an argument value. */
export function spawnName(file, args = []) {
  const name = base(file);
  if (name !== 'git') return name;
  const a = args.map(String);
  let i = 0;
  while (i < a.length && a[i].startsWith('-')) i += a[i] === '-c' || a[i] === '-C' ? 2 : 1;
  const sub = a[i];
  if (!/^[a-z][a-z-]*$/.test(sub ?? '')) return 'git';
  return sub === 'worktree' && /^[a-z]+$/.test(a[i + 1] ?? '') ? `git worktree ${a[i + 1]}` : `git ${sub}`;
}

export class SpawnCounter {
  constructor({ now = Date.now } = {}) {
    this.now = now;
    this.since = null;
    this.buckets = new Map();   // minute -> Map(name -> count)
    this.onMessage = ({ process: child }) => {
      // Published while the ChildProcess is being made; its pid and command are set right after.
      queueMicrotask(() => { if (child?.pid) this.add(spawnName(child.spawnfile, (child.spawnargs ?? []).slice(1))); });
    };
  }

  start() {
    if (this.since != null) return this;
    this.since = this.now();
    dc.subscribe('child_process', this.onMessage);
    return this;
  }

  stop() { dc.unsubscribe('child_process', this.onMessage); this.since = null; }

  add(name) {
    const m = Math.floor(this.now() / MINUTE);
    let b = this.buckets.get(m);
    if (!b) {
      this.buckets.set(m, b = new Map());
      for (const k of this.buckets.keys()) if (k <= m - KEEP) this.buckets.delete(k);
    }
    const key = b.has(name) || b.size < MAX_NAMES ? name : 'other';
    b.set(key, (b.get(key) ?? 0) + 1);
  }

  /** Starts in the last `minutes` (the current minute included): { minutes, total, by } with `by` sorted, most first. */
  window(minutes) {
    const from = Math.floor(this.now() / MINUTE) - minutes;
    const sum = new Map();
    for (const [m, b] of this.buckets) if (m > from) for (const [k, n] of b) sum.set(k, (sum.get(k) ?? 0) + n);
    const by = Object.fromEntries([...sum].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])));
    return { minutes, total: Object.values(by).reduce((a, n) => a + n, 0), by };
  }

  /** For the hello and `disk` frames. `since`: counting began then, so a window reaching further back is not full yet. */
  view() { return { since: this.since, last10: this.window(10), last60: this.window(60) }; }

  /** One line for the log, or null when nothing started. */
  line(minutes = 10) {
    const w = this.window(minutes);
    return w.total ? `process starts in the last ${minutes} min: ${w.total} (${Object.entries(w.by).map(([k, n]) => `${k} ${n}`).join(', ')})` : null;
  }
}

/** This process's counter: started by the first Runner. */
export const spawnCounter = new SpawnCounter();
