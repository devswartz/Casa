/*
 * MEMORY CAPS. Every Claude session this runner starts, and every known
 * memory-heavy command a worker runs, gets its own systemd --user scope with
 * MemoryMax (and MemoryHigh) and MemorySwapMax=0.
 *
 * Why (2026-12-17, /home/agent/homelab/docs/ct105-ffmpeg-oom.md): a worker
 * ran `python3 assemble.py`, whose single ffmpeg grew to 11.6 GB, filled
 * CT105's swap and stalled the runner's event loop for 40 minutes; casa saw
 * ct105 as "offline". The worker relaunched it twice within seconds. The heavy
 * guard judged only the command word, so it never saw the ffmpeg.
 *
 *   session scope  `casa-sess-<sid8>-<id>.scope`: the session's Claude Code
 *                  process is started as `systemd-run --user --scope ... --
 *                  <claude>` (the same pid: systemd-run execs). Everything the
 *                  session starts, at any depth (python -> ffmpeg), is inside
 *                  it. OOMPolicy=continue: the kernel kills the biggest process
 *                  in the scope (the ffmpeg), never the whole session.
 *                  Workers: caps.worker; managers and phone chats: caps.manager.
 *   job scope      `casa-job-<sid8>-<id>.scope`: a worker's Bash command that
 *                  classifies as one of `jobKinds` (default: media, see
 *                  heavy.mjs classify) or that starts with the opt-in prefix
 *                  `casa-capped ` is rewritten (PreToolUse updatedInput) to run
 *                  in its own scope with caps.job. It ends alone; its session
 *                  goes on.
 *   stall watch    MemoryHigh with no swap does NOT "throttle then die": the
 *                  job sits throttled just under High for minutes (measured on
 *                  CT105 2026-12-17: 64 MB scope, PSI full ~68 %, never reached
 *                  Max). So a scope whose memory PSI "full avg10" stays at or
 *                  above stallPct for stallSeconds while it is at its High is
 *                  killed (job: the scope; session: its biggest process) and
 *                  reported exactly like a cap kill.
 *   reported       a kill (memory.events oom_kill, read live: a killed scope
 *                  unloads at once, so systemd's Result is gone) is told to the
 *                  session that ran it: PostToolUse additionalContext
 *                  "killed: memory cap N GB (peak P GB)", a note on its stream,
 *                  and an alert casa pushes once (load.memory.alert).
 *   retry stop     the same command (hash) cap-killed twice in one session: a
 *                  third run is denied, saying why.
 *   pressure       MemAvailable below pressureAvailPct of RAM, or memory PSI
 *                  full avg10 at or above pressurePsi: load.memory.pressure,
 *                  sent at once, so casa shows "degraded: memory pressure"
 *                  rather than "offline" if the link then goes quiet.
 *   cleanup        scopes leave casa-runner.service's cgroup, so a runner
 *                  restart no longer kills them. They are tracked by UNIT
 *                  NAME: stopped at a session's end, and every casa-sess-* /
 *                  casa-job-* unit whose session is not live in this runner
 *                  process is stopped at start-up (before any session starts)
 *                  and by every janitor pass.
 *
 * Only on Linux with a working systemd --user (probed at start: a real scope
 * whose memory.max must read back). Anywhere else (Windows, macOS, a box
 * without user systemd) NOTHING is capped and that is said: a WARNING in
 * runner.log and `memory.capped false` + `why` on the Machines card.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { freemem as osFreemem, totalmem as osTotalmem } from 'node:os';
import { dirname, join } from 'node:path';
import { MEDIA_TOOLS, classify, scriptKey } from './heavy.mjs';
import { run } from './procguard.mjs';

export const GiB = 1024 ** 3;
export const OPT_IN = 'casa-capped';
export const POLL_MS = 5000;
export const KILLS_BEFORE_DENY = 2;
const SHELL_TOOLS = new Set(['Bash']);
const UNIT_RE = /^casa-(sess|job)-([0-9a-f]{8})-[0-9a-z]+\.scope$/i;

// --------------------------------------------------------------- config ---

/**
 * A size: a number is GB; a string "6G", "6GB", "6144M", "512MiB", "40%" (of
 * RAM). "off"/0 = none (only for `high`). Returns bytes, null for none, or
 * undefined when it cannot be read.
 */
export function parseSize(v, total = osTotalmem()) {
  if (v == null || v === '') return undefined;
  if (v === 0 || v === false || /^(off|none|0)$/i.test(String(v).trim())) return null;
  if (typeof v === 'number') return Number.isFinite(v) && v > 0 ? Math.round(v * GiB) : undefined;
  const s = String(v).trim();
  let m = s.match(/^(\d+(?:\.\d+)?)\s*%$/);
  if (m) return +m[1] > 0 && +m[1] <= 100 ? Math.round((+m[1] / 100) * total) : undefined;
  m = s.match(/^(\d+(?:\.\d+)?)\s*([kmgt])?i?b?$/i);
  if (!m) return undefined;
  const mult = { k: 1024, m: 1024 ** 2, g: GiB, t: 1024 ** 4 }[(m[2] ?? 'g').toLowerCase()];
  const n = Math.round(+m[1] * mult);
  return n > 0 ? n : undefined;
}

/** "8 GB", "7.6 GB", "512 MB". */
export function fmtSize(b) {
  if (!Number.isFinite(b)) return '?';
  if (b >= GiB) { const g = b / GiB; return `${g >= 10 || Number.isInteger(Math.round(g * 10) / 10) && g % 1 < 0.05 ? Math.round(g) : Math.round(g * 10) / 10} GB`; }
  return `${Math.round(b / 1024 ** 2)} MB`;
}

const round01 = (b) => Math.round(b / (GiB / 10)) * (GiB / 10);

/**
 * The caps, from env then config "memoryCaps", then the defaults:
 *   worker  max 40 % of RAM, high max - 2 GB (0.8 x max when max is under 4 GB)
 *   manager the worker's (managers and phone chats)
 *   job     max 30 % of RAM, no high (a job dies at once at its Max: see the stall note above)
 * "enabled": false (or env CASA_RUNNER_MEMCAP=off) turns it all off, visibly.
 */
export function memcapConfig(env = {}, config = {}, { totalmem = osTotalmem(), warn = () => {} } = {}) {
  const c = config.memoryCaps && typeof config.memoryCaps === 'object' ? config.memoryCaps : {};
  const e = String(env.CASA_RUNNER_MEMCAP ?? '').trim().toLowerCase();
  let enabled = c.enabled !== false;
  if (e) {
    if (['off', '0', 'false', 'no'].includes(e)) enabled = false;
    else if (['on', '1', 'true', 'yes'].includes(e)) enabled = true;
    else warn(`CASA_RUNNER_MEMCAP=${env.CASA_RUNNER_MEMCAP} is not on|off; ignored`);
  }
  const size = (v, what, fallback) => {
    const b = parseSize(v, totalmem);
    if (b === undefined) { if (v != null && v !== '') warn(`config memoryCaps.${what}=${JSON.stringify(v)} is not a size ("6G", "6144M", "40%"); using the default`); return fallback; }
    return b;
  };
  const pair = (o, what, defMax, defHigh) => {
    o = o && typeof o === 'object' ? o : {};
    const max = size(o.max, `${what}.max`, null) ?? defMax;
    let high = size(o.high, `${what}.high`, undefined);
    if (high === undefined) high = typeof defHigh === 'function' ? defHigh(max) : defHigh;
    if (high != null && high >= max) { warn(`memoryCaps.${what}.high (${fmtSize(high)}) is not below its max (${fmtSize(max)}); no MemoryHigh`); high = null; }
    return { max, high };
  };
  const defHigh = (max) => (max >= 4 * GiB ? max - 2 * GiB : round01(max * 0.8));
  const worker = pair(c.worker, 'worker', round01(totalmem * 0.4), defHigh);
  const manager = pair(c.manager, 'manager', worker.max, c.manager?.max != null ? defHigh : worker.high);
  const job = pair(c.job, 'job', round01(totalmem * 0.3), null);
  const num = (v, what, def, min, max) => {
    if (v == null) return def;
    const n = Number(v);
    if (Number.isFinite(n) && n >= min && n <= max) return n;
    warn(`memoryCaps.${what}=${JSON.stringify(v)} is not a number from ${min} to ${max}; using ${def}`);
    return def;
  };
  const kinds = Array.isArray(c.jobKinds) ? c.jobKinds.map((k) => String(k).toLowerCase()).filter((k) => ['media', 'test', 'build', 'dev'].includes(k)) : ['media'];
  return {
    enabled, worker, manager, job, jobKinds: new Set(kinds),
    stallPct: num(c.stallPct, 'stallPct', 50, 1, 100),
    stallMs: num(c.stallSeconds, 'stallSeconds', 20, 1, 3600) * 1000,
    pressureAvailPct: num(c.pressureAvailPct, 'pressureAvailPct', 10, 0, 100),
    pressurePsi: num(c.pressurePsi, 'pressurePsi', 20, 1, 100),
    totalmem,
  };
}

/** systemd-run's properties for a cap (`policy` continue: the kernel kills the biggest process inside, not the scope). */
export function scopeProps({ max, high }) {
  return ['-p', `MemoryMax=${max}`, ...(high ? ['-p', `MemoryHigh=${high}`] : []), '-p', 'MemorySwapMax=0', '-p', 'OOMPolicy=continue'];
}

/** The command hash a retry is recognised by (whitespace-insensitive). */
export const commandKey = (cmd) => createHash('sha1').update(String(cmd).trim().replace(/\s+/g, ' ')).digest('hex').slice(0, 12);

const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

/**
 * Can this machine run capped scopes? { ok, why, runtimeDir, slice }. Linux
 * only; the user bus must exist and a real probe scope's memory.max must read
 * back as set (a cgroup tree without the memory controller would accept the
 * property and enforce nothing).
 */
export async function probeScopes({ platform = process.platform, env = process.env, exec = run, uid = process.getuid?.() ?? null, exists = existsSync } = {}) {
  if (platform !== 'linux') return { ok: false, why: `${platform === 'win32' ? 'Windows' : platform === 'darwin' ? 'macOS' : platform} has no systemd scopes` };
  const runtimeDir = env.XDG_RUNTIME_DIR || (uid != null ? `/run/user/${uid}` : null);
  if (!runtimeDir || !exists(join(runtimeDir, 'bus'))) return { ok: false, why: `no systemd --user bus (${runtimeDir ? `${runtimeDir}/bus missing` : 'no XDG_RUNTIME_DIR'}; enable linger for this user)` };
  const want = 256 * 1024 * 1024;
  const r = await exec('systemd-run', ['--user', '--scope', '--quiet', '--collect', `--unit=casa-probe-${process.pid}-${Date.now().toString(36)}`, '-p', `MemoryMax=${want}`, '-p', 'MemorySwapMax=0', '--',
    'sh', '-c', 'p=$(cut -d: -f3 /proc/self/cgroup); echo "$p"; cat "/sys/fs/cgroup$p/memory.max"; cat "/sys/fs/cgroup$p/memory.swap.max"'],
  { timeout: 20_000, env: { ...env, XDG_RUNTIME_DIR: runtimeDir } });
  if (r.code !== 0) return { ok: false, why: `systemd-run --user --scope failed: ${String(r.stderr || r.stdout || `exit ${r.code}`).trim().slice(0, 200)}` };
  const [path, max, swap] = r.stdout.trim().split('\n').map((x) => x.trim());
  if (!path?.startsWith('/') || Number(max) !== want) return { ok: false, why: `a probe scope's memory.max reads "${max ?? ''}", not ${want}: the memory controller is not delegated to systemd --user, so a cap would not be enforced` };
  if (swap !== '0') return { ok: false, why: `a probe scope's memory.swap.max reads "${swap ?? ''}", not 0` };
  return { ok: true, why: null, runtimeDir, slice: dirname(path) };
}

// ------------------------------------------------------- machine memory ---

/** { availPct, psiFull } now; null fields when unknown (with `error`). */
export function readPressure({ platform = process.platform, read = (p) => readFileSync(p, 'utf8'), totalmem = osTotalmem, freemem = osFreemem } = {}) {
  const out = { availPct: null, psiFull: null, error: null };
  try {
    if (platform === 'linux') {
      const mi = read('/proc/meminfo');
      const kb = (k) => { const m = mi.match(new RegExp(`^${k}:\\s+(\\d+)`, 'm')); return m ? +m[1] : null; };
      const t = kb('MemTotal');
      const a = kb('MemAvailable');
      if (t && a != null) out.availPct = Math.round((a / t) * 1000) / 10;
      try { const m = read('/proc/pressure/memory').match(/^full .*?avg10=([\d.]+)/m); if (m) out.psiFull = +m[1]; } catch { /* no PSI on this kernel */ }
    } else {
      out.availPct = Math.round((freemem() / totalmem()) * 1000) / 10;
    }
  } catch (e) { out.error = e.message; }
  return out;
}

// ----------------------------------------------------------- the caps ---

/**
 * The runner's memory caps (one per runner). `emit(sid, event)` reaches a
 * session's stream; `onChange()` resends the load view (pressure changed, a
 * kill). `exec`, `read`, `list`, `kill` and `now` are injectable for tests.
 */
export class MemCaps {
  constructor({ config, stateDir = null, log = () => {}, emit = () => {}, onChange = () => {}, exec = run, read = (p) => readFileSync(p, 'utf8'), readDir = readdirSync, kill = process.kill.bind(process), now = Date.now, platform = process.platform, env = process.env, probe = probeScopes, cgroupRoot = '/sys/fs/cgroup', pressure = readPressure }) {
    Object.assign(this, { cfg: config, stateDir, log, emit, onChange, exec, read, readDir, kill, now, platform, env, probeFn: probe, cgroupRoot, pressureFn: pressure });
    this.status = { capped: false, why: config.enabled ? 'not probed yet' : 'turned off (memoryCaps.enabled false or CASA_RUNNER_MEMCAP=off)' };
    this.units = new Map();      // unit -> { unit, sid, kind, role, owner, cap, key, what, started, oom, stallSince, killedAt }
    this.kills = [];             // recent kills: { at, sid, unit, kind, owner, what, key, max, peak, why, claimed }
    this.learned = new Set();    // script basenames seen starting a media tool (heavy.mjs classify)
    this.pressure = { state: 'unknown', availPct: null, psiFull: null, since: null, okRuns: 0 };
    this.alertV = null;
    this.seq = 0;
  }

  get active() { return !!this.status.capped; }

  async start() {
    if (this.cfg.enabled) {
      let p;
      try { p = await this.probeFn({ platform: this.platform, env: this.env, exec: this.exec }); } catch (e) { p = { ok: false, why: e.message }; }
      this.status = p.ok ? { capped: true, why: null, runtimeDir: p.runtimeDir, slice: p.slice } : { capped: false, why: p.why };
    }
    const c = this.cfg;
    if (this.active) {
      this.log(`memory caps ON: workers ${this.capText(c.worker)}, managers/phone ${this.capText(c.manager)}, jobs (${[...c.jobKinds].join(', ')} and "${OPT_IN} ...") ${this.capText(c.job)}; no swap; stall kill at PSI full >= ${c.stallPct}% for ${c.stallMs / 1000} s`);
      if (this.stateDir) try { mkdirSync(join(this.stateDir, 'jobs'), { recursive: true }); } catch (e) { this.log(`WARNING memory caps: ${e.message}`); }
      await this.sweep('runner start', () => false);
    } else this.log(`WARNING memory caps OFF: ${this.status.why}. Sessions and their jobs on this machine run NOT memory-capped.`);
    this.tick();
    this.timer = setInterval(() => this.tick(), POLL_MS);
    this.timer.unref?.();
  }

  stop() { clearInterval(this.timer); }

  capText(c) { return `${c.high ? `High ${fmtSize(c.high)} / ` : ''}Max ${fmtSize(c.max)}`; }

  unitName(kind, sid) { return `casa-${kind}-${String(sid).replace(/-/g, '').slice(0, 8).toLowerCase()}-${this.now().toString(36)}${(this.seq++).toString(36)}.scope`; }

  cg(unit) { return join(this.cgroupRoot, this.status.slice ?? '', unit); }

  /**
   * The wrapper for a session's Claude Code process, or null (not capped):
   * { unit, prefix: [systemd-run, ...args, '--'], env }.
   */
  wrapSession(sid, role, owner) {
    if (!this.active) return null;
    const cap = role === 'worker' ? this.cfg.worker : this.cfg.manager;
    const unit = this.unitName('sess', sid);
    this.units.set(unit, { unit, sid, kind: 'sess', role, owner, cap, key: null, what: 'the session', started: this.now(), oom: 0, stallSince: null, pid: null });
    return { unit, prefix: ['systemd-run', '--user', '--scope', '--quiet', `--unit=${unit}`, ...scopeProps(cap), '--'], env: { XDG_RUNTIME_DIR: this.status.runtimeDir } };
  }

  /** The session's Claude Code pid (its scope's process to spare in a stall kill) and its OOM score: preferred by the kernel over the runner. */
  sessionPid(unit, pid, role) {
    const u = this.units.get(unit);
    if (u) u.pid = pid;
    if (this.platform === 'linux' && pid) {
      try { writeFileSync(`/proc/${pid}/oom_score_adj`, role === 'worker' ? '500' : '200'); } catch { /* best effort: the scope's cap is what matters */ }
    }
  }

  /** A Bash command rewritten to run in its own job scope: { unit, command }, or null. */
  wrapJob(sid, cmd, { owner = '', what = '', key = commandKey(cmd) } = {}) {
    if (!this.active || !this.stateDir) return null;
    const unit = this.unitName('job', sid);
    const script = join(this.stateDir, 'jobs', `${unit}.sh`);
    const done = join(this.stateDir, 'jobs', `${unit}.done`);
    // The wrapper records the scope's memory.events and peak as it exits (a killed scope's files vanish with it).
    const body = [
      `# casa runner job scope ${unit} (${owner}): src/memcap.mjs`,
      '__casa_cg="/sys/fs/cgroup$(cut -d: -f3 /proc/self/cgroup 2>/dev/null)"',
      `trap '__casa_rc=$?; { cat "$__casa_cg/memory.events"; echo "peak $(cat "$__casa_cg/memory.peak" 2>/dev/null)"; echo "rc $__casa_rc"; } > ${shq(done)} 2>/dev/null; rm -f ${shq(script)}' EXIT`,
      cmd,
      '',
    ].join('\n');
    try { writeFileSync(script, body, { mode: 0o600 }); } catch (e) { this.log(`WARNING memory caps: could not write ${script}: ${e.message}; ${what || 'the command'} runs uncapped by a job scope`); return null; }
    this.units.set(unit, { unit, sid, kind: 'job', owner, cap: this.cfg.job, key, what, started: this.now(), oom: 0, stallSince: null, done });
    const command = `XDG_RUNTIME_DIR=${shq(this.status.runtimeDir)} systemd-run --user --scope --quiet --unit=${unit} ${scopeProps(this.cfg.job).map((a) => (a === '-p' ? a : shq(a))).join(' ')} -- bash ${shq(script)}`;
    this.log(`memory caps: job scope ${unit} for ${owner}: ${what || cmd.slice(0, 80)} (${this.capText(this.cfg.job)})`);
    return { unit, command };
  }

  /** A scope's live counters, or null when its cgroup is gone. */
  readScope(u) {
    const dir = this.cg(u.unit);
    let events;
    try { events = this.read(join(dir, 'memory.events')); } catch { return null; }
    const ev = (k) => { const m = events.match(new RegExp(`^${k} (\\d+)`, 'm')); return m ? +m[1] : 0; };
    const num = (f) => { try { const n = Number(this.read(join(dir, f)).trim()); return Number.isFinite(n) ? n : null; } catch { return null; } };
    let psiFull = null;
    try { const m = this.read(join(dir, 'memory.pressure')).match(/^full .*?avg10=([\d.]+)/m); if (m) psiFull = +m[1]; } catch { /* none */ }
    return { oom: ev('oom_kill'), high: ev('high'), current: num('memory.current'), peak: num('memory.peak'), psiFull };
  }

  /** A finished job's record (its wrapper wrote it on exit): { oom, peak, rc } or null. */
  readDone(u) {
    if (!u.done) return null;
    let t;
    try { t = this.read(u.done); } catch { return null; }
    try { unlinkSync(u.done); } catch { /* gone */ }
    const g = (k) => { const m = t.match(new RegExp(`^${k} (\\d+)`, 'm')); return m ? +m[1] : null; };
    return { oom: g('oom_kill') ?? 0, peak: g('peak'), rc: g('rc') };
  }

  /** Check one scope now: a new oom_kill is a kill; a stall at High is killed. */
  check(u) {
    const s = this.readScope(u);
    if (!s) {
      if (u.kind === 'job') {
        const d = this.readDone(u);
        if (d && d.oom > u.oom) this.killed(u, { peak: d.peak, why: 'cap' });
        else if (d && u.killedAt == null && d.rc === 137 && u.stalled) this.killed(u, { peak: d.peak, why: 'stall' });
        if (d || this.now() - u.started > 10_000) this.units.delete(u.unit);
      }
      return null;
    }
    u.peak = s.peak ?? u.peak;
    if (s.oom > u.oom) { const n = s.oom - u.oom; u.oom = s.oom; this.killed(u, { peak: s.peak, why: 'cap', n }); }
    // The stall watch: at its High, and the scope spends >= stallPct of its time stalled on memory.
    const atHigh = u.cap.high && s.current != null && s.current >= u.cap.high * 0.9;
    if (atHigh && s.psiFull != null && s.psiFull >= this.cfg.stallPct) {
      u.stallSince ??= this.now();
      if (this.now() - u.stallSince >= this.cfg.stallMs) { u.stallSince = null; this.stallKill(u, s); }
    } else u.stallSince = null;
    return s;
  }

  /** Kill a scope stuck at its MemoryHigh: a job whole; a session's biggest process (never its Claude Code process). */
  stallKill(u, s) {
    if (u.kind === 'job') {
      u.stalled = true;
      this.exec('systemctl', ['--user', 'kill', '--signal=SIGKILL', u.unit], { timeout: 10_000, env: { ...this.env, XDG_RUNTIME_DIR: this.status.runtimeDir } }).catch(() => {});
      this.killed(u, { peak: s.peak, why: 'stall' });
      return;
    }
    let best = null;
    try {
      for (const p of this.read(join(this.cg(u.unit), 'cgroup.procs')).split('\n').map(Number).filter((x) => x > 1 && x !== u.pid && x !== process.pid)) {
        let rss = 0;
        try { const m = this.read(`/proc/${p}/status`).match(/^VmRSS:\s+(\d+)/m); rss = m ? +m[1] : 0; } catch { continue; }
        if (!best || rss > best.rss) best = { pid: p, rss };
      }
    } catch { /* scope gone */ }
    if (!best) return;
    let name = '';
    try { name = this.read(`/proc/${best.pid}/comm`).trim(); } catch { /* gone */ }
    try { this.kill(best.pid, 'SIGKILL'); } catch { return; }
    this.killed(u, { peak: s.peak, why: 'stall', victim: `${name || 'pid'} ${best.pid}` });
  }

  /** Record a kill and say it: the session's stream, runner.log, and the alert casa pushes once. */
  killed(u, { peak = null, why = 'cap', victim = null } = {}) {
    u.killedAt = this.now();
    const k = { at: this.now(), sid: u.sid, unit: u.unit, kind: u.kind, owner: u.owner, what: u.what, key: u.key, max: u.cap.max, high: u.cap.high, peak, why, victim, claimed: false };
    this.kills.push(k);
    if (this.kills.length > 50) this.kills.splice(0, this.kills.length - 50);
    const text = this.killText(k);
    this.log(`memory caps: ${u.owner || u.sid.slice(0, 8)}: ${text} [${u.unit}]`);
    try { this.emit(u.sid, { k: 'note', level: 'warn', text: `Memory: ${text}` }); } catch { /* bookkeeping only */ }
    this.alertV = { id: `mem-${String(u.sid).slice(0, 8)}-${u.key ?? u.unit}`, level: 'warn', at: k.at, text: `${u.owner || 'A session'}: ${text}`.slice(0, 400) };
    try { this.onChange(); } catch { /* the next sample sends it */ }
    return k;
  }

  killText(k) {
    const head = k.why === 'stall'
      ? `killed: memory cap ${fmtSize(k.max)} (stalled at MemoryHigh ${fmtSize(k.high)} for ${Math.round(this.cfg.stallMs / 1000)} s${k.peak ? `, peak ${fmtSize(k.peak)}` : ''})`
      : `killed: memory cap ${fmtSize(k.max)} (peak ${k.peak ? fmtSize(k.peak) : 'unknown'})`;
    return `${head}${k.victim ? `: ${k.victim}` : ''}${k.what && k.what !== 'the session' ? ` running ${k.what}` : ''}`;
  }

  /** Kills of a session not yet told to it (PostToolUse claims them). */
  unclaimed(sid) { return this.kills.filter((k) => k.sid === sid && !k.claimed); }

  /** Check a session's scopes now (PostToolUse: before the 5 s poll). */
  checkSession(sid) { for (const u of [...this.units.values()]) if (u.sid === sid) this.check(u); }

  /** The poll: every scope, the machine's pressure, and what runs media under a session. */
  tick() {
    for (const u of [...this.units.values()]) {
      try { this.check(u); if (u.kind === 'sess') this.learn(u); } catch (e) { this.log(`memory caps: check ${u.unit} failed: ${e.message}`); }
    }
    this.samplePressure();
  }

  /**
   * A media tool (ffmpeg) running under a session outside a job scope: the
   * script that started it is LEARNED, so its next run gets a job scope
   * (heavy.mjs classify reads `learned`).
   */
  learn(u) {
    if (this.platform !== 'linux') return;
    let pids;
    try { pids = this.read(join(this.cg(u.unit), 'cgroup.procs')).split('\n').map(Number).filter((x) => x > 1); } catch { return; }
    for (const p of pids) {
      let comm = '';
      try { comm = this.read(`/proc/${p}/comm`).trim().toLowerCase(); } catch { continue; }
      if (!MEDIA_TOOLS.has(comm)) continue;
      // Up the tree to the first interpreter running a script.
      let cur = p;
      for (let depth = 0; depth < 6; depth++) {
        let stat;
        try { stat = this.read(`/proc/${cur}/stat`); } catch { break; }
        const ppid = +stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1];
        if (!ppid || ppid === u.pid || ppid <= 1) break;
        let argv = [];
        try { argv = this.read(`/proc/${ppid}/cmdline`).split('\0').filter(Boolean); } catch { break; }
        const script = argv.slice(1).find((a) => !a.startsWith('-') && /\.(py|js|mjs|cjs|ts|sh|rb|pl)$/i.test(a));
        if (script) {
          const key = scriptKey(script);
          if (!this.learned.has(key)) {
            this.learned.add(key);
            this.log(`memory caps: learned ${key} as a media script (${comm} ${p} under it, ${u.owner || u.sid.slice(0, 8)}); its next runs get a job scope`);
          }
          break;
        }
        cur = ppid;
      }
    }
  }

  samplePressure() {
    const r = this.pressureFn({ platform: this.platform });
    const p = this.pressure;
    p.availPct = r.availPct;
    p.psiFull = r.psiFull;
    p.error = r.error;
    if (r.availPct == null && r.psiFull == null) { p.state = 'unknown'; return; }
    const hot = (r.availPct != null && r.availPct < this.cfg.pressureAvailPct) || (r.psiFull != null && r.psiFull >= this.cfg.pressurePsi);
    const was = p.state;
    if (hot) { p.okRuns = 0; if (p.state !== 'pressure') { p.state = 'pressure'; p.since = this.now(); } }
    else if (p.state === 'pressure') { if (++p.okRuns >= 3) { p.state = 'ok'; p.since = null; } }
    else p.state = 'ok';
    if (was !== p.state && (was === 'pressure' || p.state === 'pressure')) {
      this.log(p.state === 'pressure' ? `MEMORY PRESSURE: ${r.availPct ?? '?'}% available, PSI full ${r.psiFull ?? '?'}%` : 'memory pressure over');
      try { this.onChange(); } catch { /* next sample */ }
    }
  }

  /** A session ended: its scopes are stopped (what the reaper missed goes with them). */
  sessionEnded(sid) {
    const mine = [...this.units.values()].filter((u) => u.sid === sid);
    for (const u of mine) { try { this.check(u); } catch { /* gone */ } }
    const live = mine.filter((u) => this.units.has(u.unit)).map((u) => u.unit);
    for (const u of mine) this.units.delete(u.unit);
    if (live.length) return this.stopUnits(live, `session ${String(sid).slice(0, 8)} ended`);
    return Promise.resolve();
  }

  stopUnits(units, why) {
    const env = { ...this.env, XDG_RUNTIME_DIR: this.status.runtimeDir };
    return this.exec('systemctl', ['--user', 'stop', '--no-block', ...units], { timeout: 20_000, env }).then((r) => {
      if (r.code !== 0 && !/not loaded|not found/i.test(r.stderr)) this.log(`memory caps: stopping ${units.join(' ')} failed: ${String(r.stderr).trim().slice(0, 200)}`);
      else this.log(`memory caps: stopped ${units.length} scope(s) (${why}): ${units.join(' ')}`);
      return this.exec('systemctl', ['--user', 'reset-failed', ...units], { timeout: 10_000, env });
    }).catch(() => {});
  }

  /**
   * Every casa-sess-* / casa-job-* unit whose session is not live in this
   * runner process (`isLive(sid8)`): stopped. Runs at start-up (nothing is
   * live: the last process's sessions are all gone or orphaned) and with
   * every janitor pass. Returns the units stopped.
   */
  async sweep(reason, isLive = () => false) {
    if (!this.active) return [];
    const env = { ...this.env, XDG_RUNTIME_DIR: this.status.runtimeDir };
    const r = await this.exec('systemctl', ['--user', 'list-units', '--all', '--plain', '--no-legend', '--type=scope', 'casa-sess-*', 'casa-job-*'], { timeout: 20_000, env });
    if (r.code !== 0) { this.log(`memory caps: listing scopes failed (${reason}): ${String(r.stderr).trim().slice(0, 200)}`); return []; }
    const known = new Set([...this.units.keys()]);
    const stale = r.stdout.split('\n').map((l) => l.trim().split(/\s+/)[0]).filter((n) => UNIT_RE.test(n ?? ''))
      .filter((n) => !known.has(n) || !isLive(n.match(UNIT_RE)[2]));
    for (const n of stale) this.units.delete(n);
    if (stale.length) await this.stopUnits(stale, `${reason}: no live session`);
    // Job scripts whose scope is gone.
    if (this.stateDir) {
      try {
        for (const f of this.readDir(join(this.stateDir, 'jobs'))) {
          const unit = f.replace(/\.(sh|done)$/, '');
          if (!this.units.has(unit)) try { unlinkSync(join(this.stateDir, 'jobs', f)); } catch { /* gone */ }
        }
      } catch { /* none */ }
    }
    return stale;
  }

  /** For the load view (the Machines card): caps, scopes, kills, pressure, the open alert. */
  view() {
    const c = this.cfg;
    const p = this.pressure;
    return {
      capped: this.active, why: this.active ? null : this.status.why,
      caps: this.active ? { worker: { ...c.worker }, manager: { ...c.manager }, job: { ...c.job } } : null,
      scopes: [...this.units.values()].filter((u) => u.kind === 'job').length + [...this.units.values()].filter((u) => u.kind === 'sess').length,
      jobs: [...this.units.values()].filter((u) => u.kind === 'job').slice(0, 6).map((u) => ({ owner: String(u.owner ?? '').slice(0, 80), what: String(u.what ?? '').slice(0, 80), since: u.started })),
      kills: this.kills.slice(-5).map((k) => ({ at: k.at, owner: String(k.owner ?? '').slice(0, 80), text: this.killText(k).slice(0, 200) })),
      learned: [...this.learned].slice(0, 12),
      pressure: { state: p.state, availPct: p.availPct, psiFull: p.psiFull, since: p.since },
      alert: this.alertV,
    };
  }
}

// --------------------------------------------------- one session's hook ---

/**
 * One session's memory hook: PreToolUse (deny a third cap-killed run; wrap a
 * media command or `casa-capped ...` in a job scope) and PostToolUse(Failure)
 * (tell the model about a kill).
 */
export class MemGuard {
  constructor({ caps, sid, owner = sid, cwd = null, worker = true }) {
    Object.assign(this, { caps, sid, owner, cwd, worker });
    this.inflight = new Map();   // tool_use_id -> { key, unit, started }
    this.counts = new Map();     // command key -> cap kills in this session
    this.toldUncapped = false;
  }

  deny(reason) { return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } }; }

  pre(input = {}, toolUseId) {
    if (!SHELL_TOOLS.has(input.tool_name) || typeof input.tool_input?.command !== 'string') return { continue: true };
    let cmd = input.tool_input.command;
    const optIn = new RegExp(`^\\s*${OPT_IN}(\\s+|$)`).test(cmd);
    if (optIn) cmd = cmd.replace(new RegExp(`^\\s*${OPT_IN}\\s*`), '');
    const key = commandKey(cmd);
    const n = this.counts.get(key) ?? 0;
    if (n >= KILLS_BEFORE_DENY) {
      const last = [...this.caps.kills].reverse().find((k) => k.sid === this.sid && k.key === key);
      this.caps.log(`memory caps: denied a run #${n + 1} of a twice cap-killed command (${this.owner}): ${cmd.slice(0, 100)}`);
      return this.deny(`Denied by the casa runner memory cap: this exact command was killed for memory ${n} times in this session (${last ? this.caps.killText(last) : 'killed: memory cap'}). Running it again will be killed again. Make it use less memory first (for ffmpeg: render each clip separately and concatenate with the concat demuxer, bound looped inputs with -t, cap threads with -threads 2 / -filter_complex_threads 2), or say in your report that it needs more memory than this machine's cap.`);
    }
    const id = input.tool_use_id ?? toolUseId ?? `t${this.caps.now()}`;
    const rec = { key, unit: null, started: this.caps.now() };
    this.inflight.set(id, rec);
    const c = this.worker ? classify(cmd, 0, { cwd: input.cwd ?? this.cwd, learned: this.caps.learned }) : null;
    const wanted = optIn || (c && !c.targeted && this.caps.cfg.jobKinds.has(c.kind));
    if (wanted && this.caps.active) {
      const j = this.caps.wrapJob(this.sid, cmd, { owner: this.owner, what: c?.what ?? cmd.slice(0, 80), key });
      if (j) {
        rec.unit = j.unit;
        return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', updatedInput: { ...input.tool_input, command: j.command } } };
      }
    }
    if (wanted && !this.caps.active) {
      const note = `casa runner: \`${c?.what ?? 'this command'}\` runs NOT memory-capped on this machine (${this.caps.status.why}). Keep its memory bounded yourself.`;
      const first = !this.toldUncapped;
      this.toldUncapped = true;
      const out = { hookEventName: 'PreToolUse', ...(first ? { additionalContext: note } : {}) };
      if (optIn) return { hookSpecificOutput: { ...out, permissionDecision: 'allow', updatedInput: { ...input.tool_input, command: cmd } } };
      return first ? { hookSpecificOutput: out } : { continue: true };
    }
    if (optIn) return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', updatedInput: { ...input.tool_input, command: cmd } } };
    return { continue: true };
  }

  /** PostToolUse / PostToolUseFailure: every kill not yet told to this session, as additionalContext. */
  post(input = {}, toolUseId) {
    const id = input.tool_use_id ?? toolUseId;
    const rec = id != null ? this.inflight.get(id) : null;
    if (rec) this.inflight.delete(id);
    try { this.caps.checkSession(this.sid); } catch { /* the poll catches it */ }
    const kills = this.caps.unclaimed(this.sid);
    if (!kills.length) return { continue: true };
    const lines = [];
    for (const k of kills) {
      k.claimed = true;
      // A session-scope kill while this command ran is this command's (no job scope to say so).
      const key = k.key ?? (rec && k.kind === 'sess' && k.at >= rec.started ? rec.key : null);
      let tail = '';
      if (key) {
        const n = (this.counts.get(key) ?? 0) + 1;
        this.counts.set(key, n);
        tail = n >= KILLS_BEFORE_DENY ? ` This command has now been killed ${n} times in this session: a further run of it will be refused.` : ' Retrying it unchanged will be killed again.';
      }
      lines.push(`[casa runner] ${this.caps.killText(k)}.${tail}`);
    }
    lines.push('Reduce its memory (for ffmpeg: one clip per pass, then the concat demuxer; -t on looped inputs; -threads 2), or report that it needs more than this machine allows.');
    return { hookSpecificOutput: { hookEventName: input.hook_event_name === 'PostToolUseFailure' ? 'PostToolUseFailure' : 'PostToolUse', additionalContext: lines.join(' ') } };
  }

  /** The session ended: forget its in-flight runs. */
  ended() { this.inflight.clear(); }
}

export const _test = { UNIT_RE };
