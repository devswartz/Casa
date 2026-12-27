/*
 * WORKER PROCESSES: priority and cleanup (incident 2026-12-09: node.js used
 * about half the Work PC's CPU, mostly workers of several projects running
 * full test suites, e2e runs and dev servers at once, some long after their
 * worker had finished).
 *
 *   priority  a worker's Claude Code process is started through the SDK's
 *             `spawnClaudeCodeProcess` and set to a lower priority right
 *             after it starts (os.setPriority: Windows BELOW_NORMAL_PRIORITY_CLASS
 *             or IDLE_PRIORITY_CLASS, Linux/macOS nice 10 or 19). Everything
 *             it starts (shells, test runners, dev servers, browsers)
 *             inherits it. Managers and phone chats keep the SDK's own spawn
 *             at normal priority. Config "workerPriority" / env
 *             CASA_RUNNER_WORKER_PRIORITY = normal | belownormal | low
 *             (default belownormal).
 *   reap      when a worker stops, finishes, fails or is lost, every process
 *             that is its own is killed: the descendants of its Claude Code
 *             process, its process group (POSIX: the CLI is started as a group
 *             leader, so orphans re-parented to init are still found), and
 *             any process whose working directory (Linux) or command line
 *             (Windows, macOS) is inside its worktree. NEVER: the runner, its
 *             ancestors, another live session's process tree, pid 0/1/4.
 *             Windows keeps a dead parent's pid in its children and hands the
 *             pid out again, so there a child counts only if it started after
 *             its parent (2026-12-26: another project's night run hung below
 *             a worker that way). For the same reason `taskkill` gets single
 *             pids, never /T (it follows the pids alone) and never an image
 *             name; POSIX sends SIGTERM, then SIGKILL to what
 *             is left after a grace.
 */
import { execFile, spawn as nodeSpawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { constants as osConstants, setPriority as osSetPriority } from 'node:os';
import { resolve, sep } from 'node:path';

export const PRIORITIES = Object.freeze(['normal', 'belownormal', 'low']);
export const DEFAULT_WORKER_PRIORITY = 'belownormal';

/** The worker priority: env CASA_RUNNER_WORKER_PRIORITY, then config "workerPriority", then belownormal. Unknown = warning + default. */
export function workerPriority(env = {}, config = {}, warn = () => {}) {
  for (const [v, from] of [[env.CASA_RUNNER_WORKER_PRIORITY, 'CASA_RUNNER_WORKER_PRIORITY'], [config.workerPriority, 'config "workerPriority"']]) {
    if (v == null || v === '') continue;
    const m = String(v).trim().toLowerCase().replace(/[\s_-]/g, '');
    if (PRIORITIES.includes(m)) return m;
    warn(`${from}=${v} is not normal|belownormal|low; using ${DEFAULT_WORKER_PRIORITY}`);
    return DEFAULT_WORKER_PRIORITY;
  }
  return DEFAULT_WORKER_PRIORITY;
}

/** os.setPriority's value for a level (libuv maps it to the Windows priority class or a nice value). null = leave alone. */
export function priorityValue(level) {
  const p = osConstants.priority;
  if (level === 'belownormal') return p.PRIORITY_BELOW_NORMAL;   // nice 10 / BELOW_NORMAL_PRIORITY_CLASS
  if (level === 'low') return p.PRIORITY_LOW;                    // nice 19 / IDLE_PRIORITY_CLASS
  return null;
}

/**
 * A `spawnClaudeCodeProcess` for the SDK: spawns exactly as the SDK's own
 * local spawn does (piped stdio, hidden window, its forwarded abort signal),
 * then lowers the process's priority and reports its pid. On POSIX the CLI is
 * its own process group leader (detached) so the whole group can be reaped.
 * stderr is drained (a full pipe would stall the CLI) and its tail logged
 * when the process exits badly.
 */
export function makeSpawner({ level = DEFAULT_WORKER_PRIORITY, onSpawn = () => {}, onExit = () => {}, onProc = () => {}, log = () => {}, spawnFn = nodeSpawn, setPriority = osSetPriority, platform = process.platform, nice = findNice(platform), wrap = null, detach = true } = {}) {
  const value = priorityValue(level);
  return ({ command, args, cwd, env, signal }) => {
    // A memory-cap scope (memcap.mjs wrapSession): `systemd-run --user --scope
    // ... --` in front; it execs, so the pid is still the CLI's.
    let w = null;
    const since = Date.now();   // before the start: nothing it starts can be older
    try { w = wrap ? wrap() : null; } catch (e) { log(`WARNING memory cap wrapper failed (${e.message}); this session runs NOT memory-capped`); }
    if (w) {
      args = [...w.prefix.slice(1), command, ...args];
      command = w.prefix[0];
      env = { ...env, ...w.env };
    }
    // POSIX: through `nice -n N` (it execs: same pid), so every thread and
    // child starts lowered; Linux niceness is per thread, and a setPriority
    // after the start would miss threads the CLI already made.
    const viaNice = platform !== 'win32' && value != null && nice;
    const child = viaNice
      ? spawnFn(nice, ['-n', String(value), command, ...args], { cwd, env, signal, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, detached: true })
      : spawnFn(command, args, { cwd, env, signal, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, ...(platform === 'win32' || !detach ? {} : { detached: true }) });
    let tail = '';
    // What a launch failure's detail needs (session.mjs launchFailure): pid, exit code, stderr tail, spawn error.
    const info = { pid: child.pid ?? null, exitCode: undefined, signal: null, stderr: '', error: null };
    try { onProc(info); } catch { /* bookkeeping only */ }
    child.stderr?.on('data', (d) => { tail = (tail + d.toString('utf8')).slice(-4000); info.stderr = tail; });
    child.stderr?.on('error', () => {});
    child.once?.('error', (e) => { info.error = e; });
    child.once('exit', (code, sig) => {
      info.exitCode = code;
      info.signal = sig ?? null;
      if (code && code !== 0 && tail.trim()) log(`claude process ${child.pid} exited ${code}: ${tail.trim().split('\n').slice(-3).join(' | ').slice(0, 500)}`);
      try { onExit(child.pid, code, sig, Date.now()); } catch { /* bookkeeping only */ }
    });
    if (child.pid && value != null && !viaNice) {
      try { setPriority(child.pid, value); } catch (e) { log(`WARNING could not lower the priority of worker process ${child.pid} (${level}): ${e.message}`); }
    }
    if (child.pid) { try { onSpawn(child.pid, w, since); } catch { /* bookkeeping only */ } }
    return child;
  };
}

/** The `nice` binary on POSIX (null when there is none: then setPriority after the start). */
export function findNice(platform = process.platform) {
  if (platform === 'win32') return null;
  return ['/usr/bin/nice', '/bin/nice'].find((p) => existsSync(p)) ?? null;
}

// ------------------------------------------------------------ processes ---

/**
 * Every process this user can see: [{ pid, ppid, pgid?, cwd?, cmd, started? }]
 * (`started`: ms since 1970, Windows and Linux, null where Windows does not say).
 * Linux reads /proc (cwd included); macOS `ps`; Windows one CIM query.
 */
export async function listProcesses({ platform = process.platform, exec = run } = {}) {
  if (platform === 'linux') return procList();
  if (platform === 'win32') {
    const ps = "Get-CimInstance Win32_Process | ForEach-Object { '{0}\t{1}\t{2}\t{3}' -f $_.ProcessId, $_.ParentProcessId, $(if ($_.CreationDate) { [long][math]::Floor($_.CreationDate.ToFileTimeUtc() / 10000) - 11644473600000 }), ($_.CommandLine -replace '[\\r\\n\\t]', ' ') }";
    const r = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { timeout: 30_000, windowsHide: true, maxBuffer: 32 * 1024 * 1024 });
    if (r.code !== 0) throw new Error(`process list failed: ${r.stderr.trim().slice(0, 200) || `exit ${r.code}`}`);
    const procs = parseTabbed(r.stdout);
    if (!procs.some((p) => p.started != null)) throw new Error(`the process list (${procs.length} entries) has no start times`);
    return procs;
  }
  const r = await exec('ps', ['-axww', '-o', 'pid=,ppid=,pgid=,command='], { timeout: 15_000, maxBuffer: 32 * 1024 * 1024 });
  if (r.code !== 0) throw new Error(`process list failed: ${r.stderr.trim().slice(0, 200) || `exit ${r.code}`}`);
  return r.stdout.split('\n').map((l) => l.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/)).filter(Boolean)
    .map((m) => ({ pid: +m[1], ppid: +m[2], pgid: +m[3], cmd: m[4] }));
}

/** "pid\tppid\tstarted\tcommandline" lines (the Windows query). */
export function parseTabbed(text) {
  return String(text).split(/\r?\n/).map((l) => l.split('\t')).filter((f) => /^\d+$/.test(f[0]?.trim() ?? ''))
    .map((f) => ({ pid: +f[0], ppid: +f[1] || 0, started: +f[2] || null, cmd: (f[3] ?? '').trim() }));
}

/** Linux: start times are clock ticks (1/100 s) since boot. This process knows both of its own, which dates the rest (a container's boot time may be another clock). */
function procList() {
  const out = [];
  const ticks = (stat) => +stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
  const zero = Date.now() - process.uptime() * 1000 - ticks(readFileSync('/proc/self/stat', 'utf8')) * 10;
  for (const d of readdirSync('/proc')) {
    if (!/^\d+$/.test(d)) continue;
    try {
      const stat = readFileSync(`/proc/${d}/stat`, 'utf8');
      const f = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      let cwd = null;
      try { cwd = readlinkSync(`/proc/${d}/cwd`); } catch { /* another user's, or gone */ }
      let cmd = '';
      try { cmd = readFileSync(`/proc/${d}/cmdline`, 'utf8').replace(/\0+$/, '').replace(/\0/g, ' '); } catch { /* gone */ }
      out.push({ pid: +d, ppid: +f[1], pgid: +f[2], started: Math.round(zero + f[19] * 10), cwd, cmd });
    } catch { /* exited meanwhile */ }
  }
  return out;
}

/**
 * Every descendant of `roots` (not the roots themselves) in a process list.
 * By parent pid alone: on Windows that can be too many (a reused pid), which
 * is right for what must be spared. For what may be killed pass `timed`: a
 * child then counts only if it started no earlier than its parent, and not at
 * all when either time is unknown. `since`/`until`: when a root that has
 * exited (so is not in the list) was started and seen gone.
 */
export function descendants(procs, roots, { timed = false, since = null, until = null } = {}) {
  const start = timed ? new Map(procs.map((p) => [p.pid, p.started ?? null])) : null;
  const real = (p) => {
    if (!timed) return true;
    const gone = !start.has(p.ppid);
    const from = gone ? since : start.get(p.ppid);
    return p.started != null && from != null && p.started >= from && !(gone && until != null && p.started > until);
  };
  const kids = new Map();
  for (const p of procs) { if (!real(p)) continue; if (!kids.has(p.ppid)) kids.set(p.ppid, []); kids.get(p.ppid).push(p.pid); }
  const out = new Set();
  const stack = [...roots];
  while (stack.length) {
    for (const c of kids.get(stack.pop()) ?? []) if (!out.has(c) && !roots.includes(c)) { out.add(c); stack.push(c); }
  }
  return out;
}

/**
 * A pid and all its ancestors in a process list (this runner's by default):
 * what must never be killed. Throws when the list does not hold the pid
 * itself: that list is not the machine's, and nothing may be decided from it.
 */
export function ancestorsIn(procs, pid = process.pid, ppid = process.ppid) {
  const parent = new Map(procs.map((p) => [p.pid, p.ppid]));
  if (!parent.has(pid)) throw new Error(`the process list (${procs.length} entries) does not hold this runner (pid ${pid})`);
  const out = [pid];
  // A parent that has exited is not in the list: the chain ends there.
  for (let cur = ppid; cur > 0 && !out.includes(cur) && out.length < 40; cur = parent.get(cur) ?? 0) out.push(cur);
  return out;
}

const norm = (p, win) => { const s = resolve(String(p)); return win ? s.toLowerCase().replace(/\//g, '\\') : s; };
/** Is `p` the directory `dir` or inside it? */
export function inside(p, dir, win = process.platform === 'win32') {
  if (!p || !dir) return false;
  const a = norm(p, win);
  const b = norm(dir, win).replace(/[\\/]+$/, '');
  return a === b || a.startsWith(b + (win ? '\\' : sep));
}
/** Does a command line mention the directory (either slash form, any case on Windows)? */
export function mentions(cmd, dir, win = process.platform === 'win32') {
  if (!cmd || !dir) return false;
  const d = String(dir).replace(/[\\/]+$/, '');
  if (d.length < 8) return false;   // never match a root-ish path
  const c = win ? cmd.toLowerCase() : cmd;
  const forms = [d, d.replace(/\\/g, '/'), d.replace(/\//g, '\\')].map((x) => (win ? x.toLowerCase() : x));
  return forms.some((f) => { const k = c.indexOf(f); return k >= 0 && !/[\w.-]/.test(c[k + f.length] ?? ''); });
}

/**
 * Which processes belong to one worker: descendants of its Claude Code pid
 * (and the pid itself when `self`), members of its process group, and any
 * process whose cwd is inside its worktree or whose command line names it.
 * Minus everything protected: `protect` pids, their ancestors' entries are
 * the caller's (`protect` may be a function of the list: ancestorsIn), and the whole tree under each `others` pid.
 * `since`/`until`: when the pid's process was started and (if it has) exited.
 * `ended`: when the work in `dir`/`dirs` ended. A process found there by its
 * folder that started later (or at an unknown time) is someone else's and is
 * not a victim. Returns the victims as a Set of pids.
 */
export function pickVictims(procs, { pid = null, self = false, dir = null, dirs = [], protect = [], others = [], pidMatch = null, since = null, until = null, ended = null, platform = process.platform } = {}) {
  const win = platform === 'win32';
  // The pid now belongs to something else (it exited and was reused): not ours, nor its children.
  const cur = pid ? procs.find((p) => p.pid === pid) : null;
  if (cur && ((pidMatch && !pidMatch.test(cur.cmd ?? '')) || (until != null && cur.started > until))) pid = null;
  if (typeof others === 'function') others = others(procs);
  if (typeof protect === 'function') protect = protect(procs);
  dirs = [...dirs, dir].filter(Boolean);
  const guard = new Set([0, 1, 4, ...protect, ...others, ...descendants(procs, others)]);
  const out = new Set();
  if (pid) {
    for (const d of descendants(procs, [pid], { timed: win, since, until })) out.add(d);
    if (self && (cur || !win)) out.add(pid);   // Windows: gone from the list, so the pid is free for anyone
    if (!win) for (const p of procs) if (p.pgid === pid && (self || p.pid !== pid)) out.add(p.pid);
  }
  if (dirs.length) {
    const hits = procs.filter((p) => (ended == null || (p.started != null && p.started <= ended)) && dirs.some((d) => (p.cwd && inside(p.cwd, d, win)) || mentions(p.cmd, d, win))).map((p) => p.pid);
    for (const h of hits) out.add(h);
    for (const d of descendants(procs, hits, { timed: win })) out.add(d);
  }
  if (pid && !self) out.delete(pid);
  for (const g of guard) out.delete(g);
  return out;
}

/**
 * Kill one worker's processes (see pickVictims). Never throws: returns
 * { killed: [pids], errors: [..] }. POSIX: SIGTERM, then SIGKILL after `graceMs`.
 * Windows: `taskkill /F /PID` for each victim, oldest (parents) first, then
 * once more from a new list for what they started meanwhile.
 */
export async function reapWorker({ pid = null, self = false, dir = null, dirs = [], protect = [], others = [], pidMatch = null, since = null, until = null, ended = null, platform = process.platform, list = listProcesses, kill = process.kill.bind(process), exec = run, graceMs = 1500, log = () => {} } = {}) {
  const res = { killed: [], errors: [] };
  if (!pid && !dir && !dirs.length) return res;
  let procs;
  try { procs = await list({ platform, exec }); } catch (e) { res.errors.push(e.message); log(`reap: ${e.message}`); return res; }
  const pick = (ps) => pickVictims(ps, { pid, self, dir, dirs, protect, others, pidMatch, since, until, ended, platform });
  let victims;
  try { victims = pick(procs); } catch (e) { res.errors.push(e.message); log(`reap: nothing killed: ${e.message}`); return res; }
  if (!victims.size) return res;
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const what = [...victims].slice(0, 8).map((v) => `${v} ${String(byPid.get(v)?.cmd ?? '').slice(0, 60)}`).join('; ');
  if (platform === 'win32') {
    const end = async (pids, from) => {
      for (const t of [...pids].sort((a, b) => (from.get(a)?.started ?? 0) - (from.get(b)?.started ?? 0))) {
        const r = await exec('taskkill', ['/F', '/PID', String(t)], { timeout: 20_000, windowsHide: true });
        if (r.code === 0 || /not found/i.test(r.stderr + r.stdout)) res.killed.push(t);
        else res.errors.push(`taskkill ${t}: ${(r.stderr || r.stdout).trim().slice(0, 150)}`);
      }
    };
    await end(victims, byPid);
    try {
      const now = await list({ platform, exec, fresh: true });
      const here = new Set(now.map((p) => p.pid));
      // The ones just ended stay in the picture: their children are found through them.
      const late = [...pick([...now, ...procs.filter((p) => victims.has(p.pid) && !here.has(p.pid))])].filter((v) => here.has(v) && !victims.has(v));
      await end(late, new Map(now.map((p) => [p.pid, p])));
    } catch (e) { res.errors.push(`second look: ${e.message}`); }
  } else {
    for (const v of victims) { try { kill(v, 'SIGTERM'); res.killed.push(v); } catch (e) { if (e.code !== 'ESRCH') res.errors.push(`kill ${v}: ${e.code ?? e.message}`); } }
    if (res.killed.length) {
      await new Promise((r) => setTimeout(r, graceMs));
      for (const v of res.killed) { try { kill(v, 0); kill(v, 'SIGKILL'); } catch { /* gone */ } }
    }
  }
  log(`reap: killed ${res.killed.length} process(es) of ${[pid && `pid ${pid}`, dir, ...dirs].filter(Boolean).join(', ')}${what ? ` (${what}${victims.size > 8 ? ', ...' : ''})` : ''}${res.errors.length ? `; errors: ${res.errors.slice(0, 3).join('; ')}` : ''}`);
  return res;
}

export function run(cmd, args, opts = {}) {
  return new Promise((res) => {
    execFile(cmd, args, { encoding: 'utf8', ...opts }, (err, stdout, stderr) => {
      res({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout: stdout ?? '', stderr: stderr ?? (err ? err.message : '') });
    });
  });
}
