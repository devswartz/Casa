/*
 * Machine locks (docs/ops/machine-lock.md): which casa session has a
 * machine's `screen`, its `gpu`, or the whole PC to itself (`quiet`), and who
 * waits for them in what order. One authority for every runner, kept in
 * data/machine-locks.json.
 *
 * Only the holder, Devon or the time limit frees a lock. A file that cannot
 * be read or written refuses requests with the reason; it never starts empty
 * and never grants something it could not save.
 *
 * On the harness's machine `gpu` and `quiet` also take harnessd's GPU lease
 * (docs/image-3d-harness.md §3.3), so agents and harness/image jobs share one
 * line for the card.
 */
import { randomBytes } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';

export const LOCK_NAMES = ['screen', 'gpu', 'quiet'] as const;
export type LockName = (typeof LOCK_NAMES)[number];
export const TTL = { defaultS: 15 * 60, minS: 60, maxS: 2 * 3600 };
export const WAIT_MAX_S = 4 * 3600;
/** One long poll; the caller asks again until it has the lock or its own wait is over. */
export const POLL_MS = 25_000;
/**
 * A waiter that has not asked for this long is gone. Long enough for its
 * runner to restart (an update) and its session to be resumed and ask again;
 * meanwhile it keeps its place but is given nothing.
 */
export const WAITER_GONE_MS = 180_000;
export const TICK_MS = 5_000;
export const LEASE_TTL_S = 120;
const LEASE_RENEW_MS = 30_000;
const ENDED_MAX = 30;

export class LockError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly extra: Record<string, unknown> = {}) { super(message); }
}

export interface Who { sid: string; runner: string; role: string; project: string; title: string | null }
interface Entry extends Who { machine: string; locks: LockName[]; reason: string; since: number }
export interface Hold extends Entry { expires: number }
export interface Waiter extends Entry { id: string; until: number; ttl_s: number }
export interface Ended { machine: string; sid: string; project: string; locks: LockName[]; at: number; why: 'expired' | 'freed'; by: string | null }
interface State { holds: Hold[]; waiters: Waiter[]; ended: Ended[] }

export type LeaseAnswer = { ok: true; granted: boolean; ahead: string | null } | { ok: false; reason: string };
export interface GpuLease {
  /** The runner whose machine harnessd runs on. */
  runner: string;
  acquire(holder: string, ttl_s: number): Promise<LeaseAnswer>;
  release(holder: string): Promise<void>;
}

export interface MachineLockDeps {
  file: string;
  /** Runner ids and their display names. */
  machines: () => { id: string; name: string | null }[];
  gpu?: GpuLease | null;
  changed?: () => void;
  audit?: (what: string, e: { user: string; machine: string; params: Record<string, unknown> }) => void;
  log?: (m: string) => void;
  now?: () => number;
  pollMs?: number;
}

export type AcquireResult =
  | { state: 'held'; already: boolean; hold: HoldView }
  | { state: 'waiting'; machine: string; name: string; locks: LockName[]; position: number; blocked_by: string };
export interface HoldView extends Hold { warning: string | null }

export const conflicts = (a: readonly LockName[], b: readonly LockName[]): boolean =>
  a.includes('quiet') || b.includes('quiet') || a.some((x) => b.includes(x));
const needsGpu = (l: readonly LockName[]) => l.includes('gpu') || l.includes('quiet');
const sid8 = (s: string) => s.slice(0, 8);
const norm = (v: string | null) => String(v ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
const mins = (ms: number) => `${Math.max(1, Math.round(ms / 60_000))} min`;
const EMPTY = (): State => ({ holds: [], waiters: [], ended: [] });

export function parseLocks(v: unknown): LockName[] {
  const raw = Array.isArray(v) ? v : typeof v === 'string' ? v.split(',') : [];
  const got = [...new Set(raw.map((x) => String(x).trim().toLowerCase()).filter(Boolean))];
  if (!got.length) throw new LockError(400, 'bad_request', `which lock? ${LOCK_NAMES.join(', ')} (several at once are fine)`);
  const bad = got.find((x) => !(LOCK_NAMES as readonly string[]).includes(x));
  if (bad) throw new LockError(400, 'unknown_lock', `there is no lock "${bad.slice(0, 40)}"; the locks are ${LOCK_NAMES.join(', ')}`);
  return LOCK_NAMES.filter((x) => got.includes(x));
}

function seconds(v: unknown, what: string, dflt: number, min: number, max: number): number {
  if (v === undefined || v === null || v === '') return dflt;
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max) throw new LockError(400, 'bad_request', `${what} must be ${min} to ${max} seconds`);
  return Math.round(n);
}

/** The saved file, checked whole: one bad entry makes it unreadable, since a dropped hold would be a stolen lock. */
function parseState(text: string): State {
  const s = JSON.parse(text) as State;
  const str = (...v: unknown[]) => v.every((x) => typeof x === 'string' && x !== '');
  const entry = (e: Entry) => !!e && str(e.sid, e.runner, e.machine, e.project) && Array.isArray(e.locks) && e.locks.length > 0 && e.locks.every((l) => LOCK_NAMES.includes(l)) && Number.isFinite(e.since);
  if (!s || ![s.holds, s.waiters, s.ended].every(Array.isArray)) throw new Error('not a machine-locks file');
  if (!s.holds.every((h) => entry(h) && Number.isFinite(h.expires))) throw new Error('a damaged holder entry');
  if (!s.waiters.every((w) => entry(w) && str(w.id) && Number.isFinite(w.until) && Number.isFinite(w.ttl_s))) throw new Error('a damaged waiter entry');
  return { holds: s.holds, waiters: s.waiters, ended: s.ended };
}

export class MachineLocks {
  private s: State = EMPTY();
  private loaded = false;
  problem: string | null = null;
  /** Waiter id -> last time it asked, and how many requests are open for it now. */
  private seen = new Map<string, { at: number; open: number }>();
  private wake = new Set<() => void>();
  private chain = new Map<string, Promise<void>>();
  /** Lease holders we asked harnessd for -> when it last said yes (0: in its line, or it could not be asked). */
  private leases = new Map<string, number>();
  /** Per lease holder: harnessd's answer in words, when it is not a plain yes. */
  private leaseNote = new Map<string, string>();
  private dropLease = new Set<string>();
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly d: MachineLockDeps) { this.load(); }

  private now() { return (this.d.now ?? Date.now)(); }

  start(): void {
    if (this.timer) return;
    const tick = () => { void this.tick().catch((e) => { if (!(e instanceof LockError)) this.d.log?.(`machine locks: ${(e as Error).message}`); }); };
    this.timer = setInterval(tick, TICK_MS);
    this.timer.unref?.();
    tick();
  }
  stop(): void { if (this.timer) clearInterval(this.timer); this.timer = null; this.ring(); }

  // ------------------------------------------------------------- file ---
  private load(): void {
    try {
      let text: string | null = null;
      try { text = readFileSync(this.d.file, 'utf8'); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
      this.s = text === null ? EMPTY() : parseState(text);
      // The line survives a casa restart: everyone in it has the usual time to ask again.
      for (const w of this.s.waiters) this.seen.set(w.id, { at: this.now(), open: 0 });
      this.loaded = true;
      this.problem = null;
    } catch (e) {
      const m = `casa cannot read its lock file (${this.d.file}): ${(e as Error).message}. No lock is given until that file is repaired or removed`;
      if (m !== this.problem) this.d.log?.(m);
      this.problem = m;
    }
  }

  private ready(): void {
    if (!this.loaded) this.load();
    if (!this.loaded) throw new LockError(503, 'locks_unavailable', this.problem!);
  }

  /** Change the state and save it, or leave it as it was and refuse. */
  private commit(fn: (s: State) => void): void {
    const next = structuredClone(this.s);
    fn(next);
    next.ended = next.ended.slice(-ENDED_MAX);
    const tmp = `${this.d.file}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify(next, null, 1));
      renameSync(tmp, this.d.file);
    } catch (e) {
      const m = `casa cannot save its lock file (${this.d.file}): ${(e as Error).message}. Nothing was changed`;
      if (m !== this.problem) this.d.log?.(m);
      this.problem = m;
      throw new LockError(503, 'locks_unavailable', m);
    }
    this.problem = null;
    this.s = next;
    this.d.changed?.();
    this.ring();
  }
  private ring(): void { const w = [...this.wake]; this.wake.clear(); for (const f of w) f(); }

  // ------------------------------------------------------------ names ---
  machine(name: unknown, own: string): string {
    const all = this.d.machines();
    const want = typeof name === 'string' && name.trim() ? norm(name) : norm(own);
    const hit = all.find((m) => norm(m.id) === want) ?? all.find((m) => m.name && norm(m.name) === want);
    if (!hit) throw new LockError(404, 'unknown_machine', `casa knows no machine "${String(name).slice(0, 60)}"; machines: ${all.map((m) => (m.name ? `${m.id} (${m.name})` : m.id)).join(', ')}`);
    return hit.id;
  }
  private label(id: string): string { return this.d.machines().find((m) => m.id === id)?.name ?? id; }
  private who(e: Entry): string { return `${e.project}${e.title && e.title !== e.project ? ` · ${e.title}` : ''} (${sid8(e.sid)})`; }
  private holderText(h: Hold): string { return `${h.locks.join(' + ')} held by ${this.who(h)} for "${h.reason}", until released or ${mins(h.expires - this.now())} from now`; }

  // ------------------------------------------------------ harness lease ---
  private leased(e: Pick<Entry, 'machine' | 'locks'>): boolean { return !!this.d.gpu && this.d.gpu.runner === e.machine && needsGpu(e.locks); }
  private leaseId(e: Entry): string { return `imagegen:machine-lock ${e.project.slice(0, 60)}/${sid8(e.sid)}`; }

  private async askLease(e: Entry): Promise<LeaseAnswer> {
    const id = this.leaseId(e);
    const r = await this.d.gpu!.acquire(id, LEASE_TTL_S).catch((x): LeaseAnswer => ({ ok: false, reason: String((x as Error)?.message ?? x) }));
    this.leases.set(id, r.ok && r.granted ? this.now() : 0);
    if (r.ok && r.granted) this.leaseNote.delete(id);
    else this.leaseNote.set(id, r.ok ? `the GPU is busy with ${r.ahead ?? 'a harness job'}` : `the harness could not be asked (${r.reason}), so its own jobs are not held back`);
    return r;
  }
  private endLease(e: Entry): void { const id = this.leaseId(e); if (this.leases.delete(id)) this.dropLease.add(id); this.leaseNote.delete(id); }

  // ------------------------------------------------------------- engine ---
  /** Time limits and waiters that went away. */
  private sweep(): void {
    const now = this.now();
    const over = this.s.holds.filter((h) => h.expires <= now);
    const gone = this.s.waiters.filter((w) => { const x = this.seen.get(w.id); return !x || (!x.open && (now > w.until || now - x.at > WAITER_GONE_MS)); });
    if (!over.length && !gone.length) return;
    this.commit((s) => {
      s.holds = s.holds.filter((h) => h.expires > now);
      s.waiters = s.waiters.filter((w) => !gone.some((g) => g.id === w.id));
      for (const h of over) s.ended.push({ machine: h.machine, sid: h.sid, project: h.project, locks: h.locks, at: h.expires, why: 'expired', by: null });
    });
    for (const h of over) { this.endLease(h); this.d.audit?.('expired', { user: `runner:${h.runner}/${sid8(h.sid)}`, machine: h.machine, params: { locks: h.locks, project: h.project } }); }
    for (const w of gone) { this.endLease(w); this.seen.delete(w.id); }
  }

  /** Give what can be given on this machine. One at a time per machine. */
  private pump(machine: string): Promise<void> {
    const p = (this.chain.get(machine) ?? Promise.resolve()).catch(() => {}).then(() => this.pumpNow(machine));
    this.chain.set(machine, p);
    return p;
  }

  private async pumpNow(machine: string): Promise<void> {
    if (this.d.gpu?.runner === machine) {
      for (const id of [...this.dropLease]) { this.dropLease.delete(id); await this.d.gpu.release(id).catch((e) => this.d.log?.(`machine locks: GPU lease ${id} not returned (it ends by itself in ${LEASE_TTL_S} s): ${(e as Error).message}`)); }
    }
    this.sweep();
    for (const { id } of this.s.waiters.filter((w) => w.machine === machine)) {
      const free = () => {
        const line = this.s.waiters.filter((w) => w.machine === machine);
        const i = line.findIndex((w) => w.id === id);
        const w = line[i];
        return w && ![...this.s.holds.filter((h) => h.machine === machine), ...line.slice(0, i)].some((o) => conflicts(o.locks, w.locks)) ? w : null;
      };
      // Given only to somebody who is asking right now, never to a session that may be dead.
      const asking = () => (this.seen.get(id)?.open ?? 0) > 0;
      let w = free();
      if (!w || !asking()) continue;
      if (this.leased(w)) {
        const r = await this.askLease(w);
        const still = free();
        if (!still) { if (!this.s.waiters.some((x) => x.id === id) && !this.s.holds.some((h) => this.leaseId(h) === this.leaseId(w!))) { this.endLease(w); void this.pump(machine).catch(() => {}); } continue; }
        w = still;
        if ((r.ok && !r.granted) || !asking()) { this.ring(); continue; }
      }
      const { id: _id, until: _u, ttl_s, ...e } = w;
      const now = this.now();
      this.commit((s) => {
        s.waiters = s.waiters.filter((x) => x.id !== id);
        s.holds.push({ ...e, since: now, expires: now + ttl_s * 1000 });
      });
      this.d.audit?.('acquired', { user: `runner:${e.runner}/${sid8(e.sid)}`, machine, params: { locks: e.locks, project: e.project, reason: e.reason, ttl_s } });
    }
  }

  /** Every TICK_MS: limits, dead waiters, harness leases, and the line. */
  async tick(): Promise<void> {
    if (!this.loaded) this.load();
    if (!this.loaded) return;
    if (this.problem) this.commit(() => {});   // the last save failed: does it work again?
    this.sweep();
    const now = this.now();
    for (const h of this.s.holds.filter((x) => this.leased(x) && now - (this.leases.get(this.leaseId(x)) ?? 0) >= LEASE_RENEW_MS)) {
      const before = this.leaseNote.get(this.leaseId(h)) ?? null;
      await this.askLease(h);
      if (!this.s.holds.some((x) => x.sid === h.sid && x.machine === h.machine)) this.endLease(h);
      else if ((this.leaseNote.get(this.leaseId(h)) ?? null) !== before) this.d.changed?.();
    }
    const busy = new Set(this.s.waiters.map((w) => w.machine));
    if (this.dropLease.size && this.d.gpu) busy.add(this.d.gpu.runner);
    for (const m of busy) await this.pump(m);
  }

  // ------------------------------------------------------------ actions ---
  /**
   * One poll: held, or still waiting after at most POLL_MS (ask again with
   * what is left of the wait). `wait_s` 0 or a wait that ends during this
   * poll: 409 busy, and out of the line. `gone` = the caller hung up.
   */
  async acquire(who: Who, a: { machine?: unknown; locks?: unknown; reason?: unknown; ttl_s?: unknown; wait_s?: unknown }, gone?: AbortSignal): Promise<AcquireResult> {
    this.ready();
    const machine = this.machine(a.machine, who.runner);
    const locks = parseLocks(a.locks);
    const reason = typeof a.reason === 'string' ? a.reason.replace(/\s+/g, ' ').trim().slice(0, 200) : '';
    if (!reason) throw new LockError(400, 'bad_request', 'a reason is required: the others see it while they wait');
    const ttl_s = seconds(a.ttl_s, 'ttl_s', TTL.defaultS, TTL.minS, TTL.maxS);
    const wait_s = seconds(a.wait_s, 'wait_s', 0, 0, WAIT_MAX_S);
    this.sweep();

    const mine = this.held(who.sid, machine);
    if (mine) {
      if (!locks.every((l) => mine.locks.includes(l))) {
        throw new LockError(409, 'holds_other', `you already hold ${mine.locks.join(' + ')} on ${this.label(machine)}. Release it first, then ask for everything you need in one request (${[...new Set([...mine.locks, ...locks])].join(',')}).`);
      }
      return { state: 'held', already: true, hold: this.extend(mine, ttl_s) };
    }

    const start = this.now();
    let w = this.s.waiters.find((x) => x.sid === who.sid && x.machine === machine);
    if (w && w.locks.join() !== locks.join()) { this.leave(w); w = undefined; }   // another request: to the back of the line
    const id = w?.id ?? randomBytes(6).toString('hex');
    if (!w) this.commit((s) => { s.waiters.push({ ...who, id, machine, locks, reason, since: start, until: start + wait_s * 1000, ttl_s }); });
    else { w.until = start + wait_s * 1000; w.ttl_s = ttl_s; w.reason = reason; }
    const seen = this.seen.get(id) ?? { at: start, open: 0 };
    this.seen.set(id, seen);
    seen.open++; seen.at = start;

    const pollMs = this.d.pollMs ?? POLL_MS;
    const real = Date.now() + Math.min(wait_s * 1000, pollMs);
    let shut = false;
    const close = () => { if (!shut) { shut = true; seen.open--; seen.at = this.now(); } };
    gone?.addEventListener('abort', () => { close(); this.ring(); }, { once: true });
    if (gone?.aborted) close();
    try {
      await this.pump(machine);
      for (;;) {
        const h = this.held(who.sid, machine);
        if (h) return { state: 'held', already: false, hold: this.view(h) };
        const me = this.s.waiters.find((x) => x.id === id);
        if (!me) throw new LockError(409, 'withdrawn', `your request for ${locks.join(' + ')} on ${this.label(machine)} was taken out of the line`);
        const left = real - Date.now();
        if (left <= 0 || shut) {
          const at = this.place(me);
          if (wait_s * 1000 <= pollMs && !shut) {
            this.leave(me);
            throw new LockError(409, 'busy', `${locks.join(' + ')} on ${this.label(machine)} is not free${wait_s ? ` after waiting` : ''}: ${at.blocked_by}. Nothing was taken${wait_s ? ', and you are out of the line' : '; give a wait to stand in line'}.`, { position: at.position });
          }
          return { state: 'waiting', machine, name: this.label(machine), locks, ...at };
        }
        await new Promise<void>((done) => {
          const t = setTimeout(() => { this.wake.delete(f); done(); }, left);
          const f = () => { clearTimeout(t); done(); };
          this.wake.add(f);
        });
      }
    } finally { close(); if (!this.s.waiters.some((x) => x.id === id)) this.seen.delete(id); }
  }

  renew(who: Who, a: { machine?: unknown; ttl_s?: unknown }): HoldView {
    this.ready();
    const machine = this.machine(a.machine, who.runner);
    const ttl_s = seconds(a.ttl_s, 'ttl_s', TTL.defaultS, TTL.minS, TTL.maxS);
    this.sweep();
    const h = this.held(who.sid, machine);
    if (!h) throw this.notHeld(who.sid, machine);
    return this.extend(h, ttl_s);
  }

  /** The holder gives it back, or a waiter leaves the line. */
  async release(who: Who, a: { machine?: unknown }): Promise<{ machine: string; name: string; released: LockName[]; left_line: boolean }> {
    this.ready();
    const machine = this.machine(a.machine, who.runner);
    this.sweep();
    const h = this.held(who.sid, machine);
    const w = this.s.waiters.find((x) => x.sid === who.sid && x.machine === machine);
    if (!h && !w) throw this.notHeld(who.sid, machine);
    this.commit((s) => {
      s.holds = s.holds.filter((x) => !(x.sid === who.sid && x.machine === machine));
      s.waiters = s.waiters.filter((x) => !(x.sid === who.sid && x.machine === machine));
    });
    if (h) { this.endLease(h); this.d.audit?.('released', { user: `runner:${who.runner}/${sid8(who.sid)}`, machine, params: { locks: h.locks } }); }
    else if (w) this.endLease(w);
    // The next in line is served in the background: a slow harness must not hold up the one who leaves.
    void this.pump(machine).catch((e) => this.d.log?.(`machine locks: ${(e as Error).message}`));
    return { machine, name: this.label(machine), released: h?.locks ?? [], left_line: !h };
  }

  /** Devon takes a lock back. The old holder is told at its next renew or release. */
  free(machineName: unknown, sid: unknown, by: string): Ended {
    this.ready();
    const machine = this.machine(machineName, '');
    this.sweep();
    const h = typeof sid === 'string' ? this.held(sid, machine) : undefined;
    if (!h) throw new LockError(409, 'not_held', `that session no longer holds anything on ${this.label(machine)}`);
    const end: Ended = { machine, sid: h.sid, project: h.project, locks: h.locks, at: this.now(), why: 'freed', by };
    this.commit((s) => { s.holds = s.holds.filter((x) => !(x.sid === h.sid && x.machine === machine)); s.ended.push(end); });
    this.endLease(h);
    void this.pump(machine).catch((e) => this.d.log?.(`machine locks: ${(e as Error).message}`));
    return end;
  }

  // -------------------------------------------------------------- views ---
  private held(sid: string, machine: string): Hold | undefined { return this.s.holds.find((h) => h.sid === sid && h.machine === machine); }
  private view(h: Hold): HoldView { return { ...h, warning: this.leased(h) ? this.leaseNote.get(this.leaseId(h)) ?? null : null }; }
  private extend(h: Hold, ttl_s: number): HoldView {
    // Never shorter than it was: `casa-lock run` inside a longer hold must not cut it.
    const expires = Math.max(h.expires, this.now() + ttl_s * 1000);
    this.commit((s) => { s.holds.find((x) => x.sid === h.sid && x.machine === h.machine)!.expires = expires; });
    return this.view({ ...h, expires });
  }
  private leave(w: Waiter): void {
    this.commit((s) => { s.waiters = s.waiters.filter((x) => x.id !== w.id); });
    this.endLease(w);
    void this.pump(w.machine).catch(() => {});
  }
  private place(w: Waiter): { position: number; blocked_by: string } {
    const line = this.s.waiters.filter((x) => x.machine === w.machine);
    const i = line.findIndex((x) => x.id === w.id);
    const h = this.s.holds.filter((x) => x.machine === w.machine && conflicts(x.locks, w.locks));
    const ahead = line.slice(0, i).filter((x) => conflicts(x.locks, w.locks));
    const why = [...h.map((x) => this.holderText(x)), ...(ahead.length ? [`ahead in line: ${ahead.map((x) => `${this.who(x)} for ${x.locks.join(' + ')}`).join('; ')}`] : [])];
    return { position: ahead.length + 1, blocked_by: why.join('; ') || (this.leased(w) ? this.leaseNote.get(this.leaseId(w)) : null) || 'being given now' };
  }
  private notHeld(sid: string, machine: string): LockError {
    const e = [...this.s.ended].reverse().find((x) => x.sid === sid && x.machine === machine);
    const now = this.s.holds.filter((h) => h.machine === machine).map((h) => this.holderText(h));
    const past = e ? `: your ${e.locks.join(' + ')} ${e.why === 'expired' ? 'reached its time limit' : `was freed by ${e.by}`} ${mins(this.now() - e.at)} ago` : '';
    return new LockError(409, 'not_held', `you hold no lock on ${this.label(machine)}${past}. ${now.length ? `Now: ${now.join('; ')}` : 'Nobody holds one there now'}.`, { ended: e ?? null });
  }

  /** Why this session may not queue a GPU job through casa on `runner`: it would wait for its own lock. */
  gpuJobProblem(sid: string, runner: string): string | null {
    const h = this.d.gpu?.runner === runner ? this.held(sid, runner) : undefined;
    return h && h.expires > this.now() && needsGpu(h.locks)
      ? `you hold ${h.locks.join(' + ')} on ${this.label(runner)}, so this job would wait for your own lock. Harness and image jobs stand in line for the GPU by themselves: release the lock (casa-lock release --machine ${runner}), then send the job` : null;
  }

  /** Everything, for the agents' status, Devon's page and the overview. */
  status(only?: string): { problem: string | null; machines: { machine: string; name: string; holds: HoldView[]; waiting: (Waiter & { position: number; blocked_by: string })[] }[] } {
    const now = this.now();
    const ids = [...new Set([...this.s.holds, ...this.s.waiters].map((x) => x.machine))].filter((m) => !only || m === only);
    return {
      problem: this.problem,
      machines: ids.map((m) => ({
        machine: m, name: this.label(m),
        holds: this.s.holds.filter((h) => h.machine === m && h.expires > now).map((h) => this.view(h)),
        waiting: this.s.waiters.filter((w) => w.machine === m).map((w) => ({ ...w, ...this.place(w) })),
      })).filter((m) => m.holds.length || m.waiting.length),
    };
  }
}
