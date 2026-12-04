/*
 * Several Claude subscriptions on one machine, and which one a session
 * runs on (Devon, 2026-12-01).
 *
 * A NEW session picks its account: a new worker with choose() (which may
 * probe first), a new phone session or manager with pickNow() (from what is
 * known, never waiting on a probe). After that it is STICKY: every later
 * launch of it stays on its account (remembered per session here, across
 * restarts) until that account is AT ITS LIMIT, and only then moves to one
 * with room. The transcript is on this machine, so the session carries on
 * under the other token with its whole conversation; the cost is one
 * uncached read of its context, which is why it never moves otherwise
 * (Devon, 2026-12-04: managers and phone sessions used to stay on the
 * default account, so a PC with a personal token still burned through work;
 * a session that hit a limit waited hours for the reset while another
 * account had room; and "I don't want constant switching").
 *
 * Devon's rule (2026-12-02): "I don't
 * entirely mind using up all of a window, but it should be right before it
 * resets, not a day in advance, especially when I have another account with
 * so much available." So, in Auto:
 *
 *   1. USE IT OR LOSE IT. An eligible account whose 7-day window resets within
 *      NEAR_RESET_MS (6 h) and still has room wins, however full it is; if
 *      several do, the earliest reset wins.
 *   2. Otherwise an account at or above WEEK_MAX (97.5%) of its week is left
 *      alone until it is near its reset, and among the rest the one with the
 *      MOST ROOM LEFT (1 - 7-day utilization) wins.
 *   3. If nothing is eligible the worker is REFUSED, with every account's
 *      reason. The default account is used only when its usage is unknown
 *      (stale, not excluded) and nothing else qualifies; never an excluded one.
 *
 * No burn-rate projection: extrapolating a burst of readings minutes apart over
 * a week (live, 2026-12-02: "work 868% projected" right after its reset) sent
 * every worker to an account with 4% left while the other had 89%.
 *
 * Pinned (Devon's choice) is honoured even above WEEK_MAX; only the hard
 * exclusions below refuse it.
 *
 * Exclusions, each shown as a reason, never silent:
 *   - no token file, or a token identical to another account's
 *   - the 5-hour window above FIVE_HOUR_MAX (97.5%) (a worker would be throttled within the hour)
 *   - the 7-day window used up, or the account faulted (paid overage seen,
 *     an account mismatch, a failed probe)
 *   - numbers older than 30 minutes that a probe could not freshen
 *   - (Auto only) at or above WEEK_MAX of the week and not near its reset
 *
 * FRESHNESS. The only usage source a setup-token can read is the
 * rate_limit_event on a model response (`/api/oauth/usage` answers 429 and
 * `/api/oauth/profile` 403 for these tokens). An account nobody is using goes
 * stale, and stale numbers can only be too LOW, which would make an idle
 * account always look best. So a stale account is freshened with the smallest
 * possible turn (Haiku, no tools, no settings, one turn, not persisted),
 * through the same billing gates, at most PROBE_CAP times per hour per account.
 *
 * IDENTITY — A HEURISTIC, NOT PROOF. Claude Code's accountInfo() carries no
 * email or organization for a setup-token (verified on CLI 2.1.332: only
 * tokenSource and apiProvider), so nothing names the account a token belongs
 * to. What does separate two accounts is the instant their 7-day window
 * resets: fixed per account, rolling by exactly 7 days. Each account's reset is
 * recorded as its fingerprint the first time it is seen; a later reading for
 * account A that lands on account B's fingerprint (same weekday and time,
 * modulo whole weeks) is treated as "this token is really B's" and faulted.
 * Two genuinely different accounts can share a reset time by coincidence
 * (about 1 in 168 for hour-aligned resets); `allowSharedReset` on the account
 * in the runner config turns the check off for that account, deliberately.
 * The probe is the first thing to touch a new account, so a swapped token is
 * normally caught on that one tiny turn, before any worker runs on it.
 */
import { createHash } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';

export const STALE_MS = 30 * 60_000;
export const PROBE_CAP = 2;
export const PROBE_WINDOW_MS = 60 * 60_000;
export const FIVE_HOUR_MAX = 0.975;
export const WEEK_S = 7 * 86_400;
/** Two reset instants within this many seconds (modulo whole weeks) are "the same account". */
export const SAME_RESET_S = 300;
/** A 7-day window resetting this soon is "use it or lose it": it wins while it has room. */
export const NEAR_RESET_MS = 6 * 3_600_000;
/** Auto leaves an account alone at or above this share of its week, unless it is near its reset. */
export const WEEK_MAX = 0.975;
export const ACCOUNT_NAME = /^[a-z0-9][a-z0-9-]{0,30}$/;
export const AUTO = 'auto';
/** How many sessions' accounts are remembered. */
export const SESSIONS_KEPT = 2000;

const sha = (s) => createHash('sha256').update(String(s)).digest('hex').slice(0, 16);
const pct = (x) => `${Math.round(x * 100)}%`;

/** Does reset instant `a` (seconds) fall on fingerprint `b`, allowing whole-week rolls? */
export function sameReset(a, b, tol = SAME_RESET_S) {
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
  const d = (((a - b) % WEEK_S) + WEEK_S) % WEEK_S;
  return d <= tol || WEEK_S - d <= tol;
}

/** "Fri 04:00" — a reset's weekday and time (24 h), in Devon's time zone. */
export function whenOf(ms, tz = 'America/Chicago') {
  const o = { weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' };
  try { return new Date(ms).toLocaleString('en-US', { ...o, timeZone: tz }); } catch { return new Date(ms).toLocaleString('en-US', { ...o, timeZone: 'UTC' }); }
}

const inHours = (ms) => (ms < 3_600_000 ? `${Math.max(1, Math.round(ms / 60_000))} min` : `${Math.round(ms / 3_600_000)} h`);

/**
 * The pure decision, given each account's evaluation (see AccountBook.evaluate):
 * { name, hard, fresh, why, u7?, resets? (ms) }.
 * Returns { account, reason } or throws an Error whose message is the reason.
 */
export function decide(evals, { def, mode = AUTO, tz, now = Date.now() } = {}) {
  const byName = new Map(evals.map((e) => [e.name, e]));
  const why = (e) => `${e.name} ${e.why}`;
  const at = (e) => whenOf(e.resets, tz);
  const left = (e) => `${pct(1 - e.u7)} of its week left`;
  if (mode !== AUTO) {
    const e = byName.get(mode);
    if (!e) throw new Error(`new workers are pinned to ${mode}, which this machine does not have`);
    if (e.hard) throw new Error(`new workers are pinned to ${mode}, but ${e.name} ${e.why}`);
    return { account: e.name, reason: `${e.name}: pinned by Devon${e.fresh ? `; ${left(e)}, resets ${at(e)}` : ''}` };
  }
  if (evals.length === 1) {
    const e = evals[0];
    if (e.hard) throw new Error(`no account can take a worker: ${why(e)}`);
    return { account: e.name, reason: null };   // nothing was chosen, so nothing to explain
  }
  const usable = evals.filter((e) => !e.hard && e.fresh && Number.isFinite(e.u7) && e.u7 < 1 && Number.isFinite(e.resets));
  const near = usable.filter((e) => e.resets - now <= NEAR_RESET_MS).sort((a, b) => a.resets - b.resets);
  const full = usable.filter((e) => !near.includes(e) && e.u7 >= WEEK_MAX);
  const roomy = usable.filter((e) => !near.includes(e) && e.u7 < WEEK_MAX).sort((a, b) => a.u7 - b.u7 || a.resets - b.resets);
  const short = (e) => {
    if (near.includes(e)) return `${e.name} ${pct(1 - e.u7)} left, resets ${at(e)}`;
    if (full.includes(e)) return `${e.name} at ${pct(e.u7)} of its week (resets ${at(e)})`;
    if (roomy.includes(e)) return `${e.name} ${pct(1 - e.u7)} left (resets ${at(e)})`;
    return why(e);
  };
  const long = (e) => (full.includes(e)
    ? `${e.name} is at ${pct(e.u7)} of its week; it resets ${at(e)}, beyond the ${NEAR_RESET_MS / 3_600_000}-hour use-it-or-lose-it window`
    : why(e));
  const vs = (b) => { const t = evals.filter((e) => e !== b).map(short); return t.length ? ` vs ${t.join('; ')}` : ''; };
  if (near.length) {
    const b = near[0];
    return { account: b.name, reason: `${b.name}: ${left(b)}, resets ${at(b)} (in ${inHours(b.resets - now)}): use it or lose it${vs(b)}` };
  }
  if (roomy.length) {
    const b = roomy[0];
    return { account: b.name, reason: `${b.name}: ${left(b)} (resets ${at(b)})${vs(b)}` };
  }
  const d = byName.get(def);
  if (d && !d.hard && !d.fresh) {
    const others = evals.filter((e) => e !== d).map(long);
    return { account: d.name, reason: `${d.name} (the default): ${others.join('; ')}; ${d.name}'s own usage is unknown too` };
  }
  throw new Error(`no account can take a worker: ${evals.map(long).join('; ')}`);
}

export class AccountBook {
  /**
   * @param {object} o
   * @param {{name:string, tokenFile:string, allowSharedReset?:boolean}[]} o.accounts
   * @param {string} o.def                             the runner's default account
   * @param {(name:string) => string} o.readToken      throws if missing/unreadable
   * @param {string|null} [o.statePath]
   * @param {(name:string) => Promise<object>} [o.probe]   resolves with windows, or throws
   * @param {() => number} [o.now]
   * @param {string} [o.tz]
   * @param {(m:string) => void} [o.log]
   * @param {() => void} [o.changed]                  anything a summary shows changed
   */
  constructor(o) {
    this.o = o;
    this.names = o.accounts.map((a) => a.name);
    this.def = o.def;
    this.now = o.now ?? Date.now;
    this.log = o.log ?? (() => {});
    this.mode = AUTO;
    this.usage = new Map();      // name -> { windows, at }
    this.snaps = new Map();      // name -> [{ ts, u7, r7, u5 }]
    this.fp = new Map();         // name -> { r7, seen }
    this.faults = new Map();     // name -> { code, detail, at, until?, tokenHash? }
    this.probes = new Map();     // name -> [ts]
    this.inflight = new Map();   // name -> Promise
    this.sessions = new Map();   // sid -> the account its last process ran on (sticky)
    this.load();
  }

  // ------------------------------------------------------------ state ---
  load() {
    if (!this.o.statePath) return;
    let j;
    try { j = JSON.parse(readFileSync(this.o.statePath, 'utf8')); } catch { return; }
    if (j.mode === AUTO || this.names.includes(j.mode)) this.mode = j.mode;
    for (const n of this.names) {
      if (j.fp?.[n]) this.fp.set(n, j.fp[n]);
      if (Array.isArray(j.snaps?.[n])) this.snaps.set(n, j.snaps[n]);
      if (j.usage?.[n]) this.usage.set(n, j.usage[n]);
      if (j.faults?.[n]) this.faults.set(n, j.faults[n]);
    }
    for (const [sid, n] of Object.entries(j.sessions ?? {})) if (this.names.includes(n)) this.sessions.set(sid, n);
  }

  save() {
    if (!this.o.statePath) return;
    const obj = (m) => Object.fromEntries([...m].filter(([k]) => this.names.includes(k)));
    const j = { mode: this.mode, fp: obj(this.fp), snaps: obj(this.snaps), usage: obj(this.usage), faults: obj(this.faults), sessions: Object.fromEntries(this.sessions) };
    try {
      const tmp = `${this.o.statePath}.tmp`;
      writeFileSync(tmp, JSON.stringify(j), { mode: 0o600 });
      renameSync(tmp, this.o.statePath);
    } catch (e) { this.log(`accounts: state not saved: ${e.message}`); }
  }

  setMode(mode) {
    if (mode !== AUTO && !this.names.includes(mode)) throw new Error(`unknown account ${mode}; this machine has ${this.names.join(', ')}`);
    this.mode = mode;
    this.save();
    this.o.changed?.();
    return this.summary();
  }

  /** The account `sid` last ran on, or null. */
  sessionAccount(sid) { return this.sessions.get(sid) ?? null; }

  /** Remember the account `sid` runs on (the newest SESSIONS_KEPT are kept). */
  setSessionAccount(sid, name) {
    if (!sid || !this.names.includes(name) || this.sessions.get(sid) === name) return;
    this.sessions.delete(sid);
    this.sessions.set(sid, name);
    while (this.sessions.size > SESSIONS_KEPT) this.sessions.delete(this.sessions.keys().next().value);
    this.save();
  }

  // ----------------------------------------------------------- tokens ---
  /** { ok, hash } or { ok:false, why }. Never returns or logs the token itself. */
  tokenState(name) {
    let t;
    try { t = this.o.readToken(name); } catch (e) { return { ok: false, why: `has no usable token (${String(e.message ?? e).slice(0, 120)})` }; }
    const hash = sha(t);
    for (const other of this.names) {
      if (other === name) continue;
      let u;
      try { u = this.o.readToken(other); } catch { continue; }
      if (sha(u) === hash) return { ok: false, why: `has the same token as ${other}; one of the two token files is wrong` };
    }
    return { ok: true, hash };
  }

  // ----------------------------------------------------------- faults ---
  fault(name, code, detail, { until = null, tokenBound = false } = {}) {
    const f = { code, detail: String(detail).slice(0, 300), at: this.now(), ...(until ? { until } : {}) };
    if (tokenBound) { const t = this.tokenState(name); if (t.ok) f.tokenHash = t.hash; }
    this.faults.set(name, f);
    this.save();
    this.log(`accounts: ${name} FAULT ${code}: ${f.detail}`);
    this.o.changed?.();
  }

  /** The account's fault, if still in force. A token-bound fault clears when the token file changes. */
  activeFault(name) {
    const f = this.faults.get(name);
    if (!f) return null;
    const expired = (f.until && this.now() >= f.until) || (f.tokenHash && this.tokenState(name).hash !== f.tokenHash);
    if (expired) { this.faults.delete(name); this.save(); return null; }
    return f;
  }

  // ------------------------------------------------------------ usage ---
  /**
   * A reading for `name` (from a session's rate_limit_event or a probe).
   * Returns { mismatch: otherName } when it carries another account's
   * fingerprint — the caller faults the session; the reading is NOT recorded.
   */
  note(name, windows) {
    if (!this.names.includes(name) || !windows) return {};
    const now = this.now();
    const r7 = windows.seven_day?.resetsAt;
    const acct = this.o.accounts.find((a) => a.name === name);
    if (Number.isFinite(r7) && !acct?.allowSharedReset) {
      const mine = this.fp.get(name);
      for (const other of this.names) {
        if (other === name) continue;
        const theirs = this.fp.get(other);
        if (theirs && sameReset(r7, theirs.r7) && !(mine && sameReset(r7, mine.r7))) {
          const detail = `a session on ${name} reported ${other}'s weekly reset (${new Date(r7 * 1000).toISOString()}): the ${name} token looks like ${other}'s. Check the ${name} token file; this clears when it changes.`;
          this.fault(name, 'account_mismatch', detail, { tokenBound: true });
          return { mismatch: other, detail };
        }
      }
      if (!mine || !sameReset(r7, mine.r7)) {
        if (mine) this.log(`accounts: ${name}'s weekly reset moved from ${mine.r7} to ${r7}`);
        this.fp.set(name, { r7, seen: now });
        this.o.changed?.();   // "checked" changed; plain readings reach casa as usage frames
      }
    }
    this.usage.set(name, { windows, at: now });
    const s = (this.snaps.get(name) ?? []).filter((x) => x.ts >= now - 8 * 86_400_000);
    s.push({ ts: now, u7: windows.seven_day?.utilization ?? null, r7: r7 ?? null, u5: windows.five_hour?.utilization ?? null });
    this.snaps.set(name, s.slice(-300));
    this.save();
    return {};
  }

  // ----------------------------------------------------------- probes ---
  probesInHour(name) {
    const now = this.now();
    const p = (this.probes.get(name) ?? []).filter((t) => t >= now - PROBE_WINDOW_MS);
    this.probes.set(name, p);
    return p.length;
  }

  /** Freshen one account with one tiny turn. Resolves true on fresh numbers; never throws. */
  async freshen(name) {
    if (this.inflight.has(name)) return this.inflight.get(name);
    if (!this.o.probe || this.probesInHour(name) >= PROBE_CAP) return false;
    this.probes.get(name).push(this.now());
    const run = (async () => {
      try {
        const windows = await this.o.probe(name);
        const r = this.note(name, windows);
        return !r.mismatch;
      } catch (e) {
        this.fault(name, 'probe_failed', `the usage check failed: ${String(e?.message ?? e).slice(0, 200)}`, { until: this.now() + PROBE_WINDOW_MS / PROBE_CAP, tokenBound: true });
        return false;
      } finally { this.inflight.delete(name); }
    })();
    this.inflight.set(name, run);
    return run;
  }

  // --------------------------------------------------------- decision ---
  /**
   * The window `name` is at its limit in, by its latest reading however old:
   * { key, resetsAt (ms) } while that window has not reset yet, else null.
   * A stale reading may undercount usage, but a window that REFUSED turns
   * stays refused until its reset, so this needs no freshness.
   */
  limitOf(name) {
    const w = this.usage.get(name)?.windows ?? {};
    const now = this.now();
    let out = null;
    for (const key of ['five_hour', 'seven_day']) {
      const x = w[key];
      if (!x || !Number.isFinite(x.resetsAt) || x.resetsAt * 1000 <= now) continue;
      const max = key === 'five_hour' ? FIVE_HOUR_MAX : 1;
      if (x.status === 'rejected' || (x.utilization ?? 0) >= max) {
        if (!out || x.resetsAt * 1000 > out.resetsAt) out = { key, resetsAt: x.resetsAt * 1000 };
      }
    }
    return out;
  }

  /** Is `name` unable to take a turn now (excluded, no token, or a window at its limit)? */
  atLimit(name) {
    return !!this.limitOf(name) || this.evaluateNow(name).hard === true;
  }

  /**
   * A turn of `name` ended on its usage limit (`resetsAt` in seconds, `type`
   * the window). Recorded as a refusal on that window, so routing sees it even
   * if the rejected rate_limit_event never arrived.
   */
  noteLimit(name, { resetsAt, type } = {}) {
    if (!this.names.includes(name) || !Number.isFinite(resetsAt)) return;
    const key = type === 'seven_day' || type === 'seven_day_opus' || type === 'seven_day_sonnet' ? 'seven_day' : 'five_hour';
    const u = this.usage.get(name) ?? { windows: {}, at: this.now() };
    const prev = u.windows[key] ?? {};
    this.usage.set(name, { ...u, windows: { ...u.windows, [key]: { ...prev, utilization: Math.max(prev.utilization ?? 0, 1), resetsAt, status: 'rejected' } } });
    this.save();
    this.o.changed?.();
  }

  /** Everything the router needs to know about one account, from what is known now (no probe). */
  evaluateNow(name) {
    const tok = this.tokenState(name);
    if (!tok.ok) return { name, hard: true, why: tok.why };
    const f = this.activeFault(name);
    if (f) return { name, hard: true, why: `is excluded: ${f.detail}` };
    const lim = this.limitOf(name);
    const limited = () => ({ name, hard: true, why: `is at its ${lim.key === 'five_hour' ? '5-hour' : '7-day'} limit until ${whenOf(lim.resetsAt, this.o.tz)}` });
    if (name !== this.def && !this.fp.has(name)) return { name, hard: true, why: 'has not been checked yet (its first usage check has not run; the hourly cap may be reached)' };
    const u = this.usage.get(name);
    if (!u || this.now() - u.at > STALE_MS) {
      if (lim) return limited();
      return { name, hard: false, fresh: false, why: u ? `usage unknown for ${Math.round((this.now() - u.at) / 60_000)} min (checks capped at ${PROBE_CAP}/hour)` : 'usage never seen' };
    }
    const w = u.windows;
    if ((w.five_hour?.utilization ?? 0) > FIVE_HOUR_MAX) return { name, hard: true, why: `is at ${pct(w.five_hour.utilization)} of its 5-hour window` };
    if ((w.seven_day?.utilization ?? 0) >= 1 || w.seven_day?.status === 'rejected') return { name, hard: true, why: 'has used its whole 7-day window' };
    if (lim) return limited();
    const u7 = w.seven_day?.utilization;
    const r7 = w.seven_day?.resetsAt;
    if (!Number.isFinite(u7) || !Number.isFinite(r7)) return { name, hard: false, fresh: false, why: 'has no 7-day reading yet' };
    if (r7 * 1000 <= this.now()) return { name, hard: false, fresh: false, why: 'has passed its weekly reset since the last reading' };
    return { name, hard: false, fresh: true, u7, resets: r7 * 1000, why: `is at ${pct(u7)} of its week` };
  }

  /** As evaluateNow, freshening a stale or unchecked account first if allowed. */
  async evaluate(name, { probe = true } = {}) {
    if (probe && this.tokenState(name).ok && !this.activeFault(name)) {
      const u = this.usage.get(name);
      const stale = !u || this.now() - u.at > STALE_MS;
      const verified = name === this.def || this.fp.has(name);
      if (stale || !verified) await this.freshen(name);
    }
    return this.evaluateNow(name);
  }

  /** Probe, in the background, every account whose numbers are stale (capped per hour as always). */
  freshenStale() {
    for (const n of this.names) {
      const u = this.usage.get(n);
      if ((!u || this.now() - u.at > STALE_MS) && this.tokenState(n).ok && !this.activeFault(n)) this.freshen(n).catch(() => {});
    }
  }

  /**
   * The account a session process launched NOW runs on, from what is known
   * now (never waits on a probe): the same rule as choose(). Throws with the
   * reason when no account can take it.
   */
  pickNow() {
    const evals = this.names.length > 1 && this.mode !== AUTO ? [this.evaluateNow(this.mode)] : this.names.map((n) => this.evaluateNow(n));
    return decide(evals, { def: this.def, mode: this.names.length === 1 ? AUTO : this.mode, tz: this.o.tz, now: this.now() });
  }

  /** The account a new worker runs on: { account, reason }, or throws with the reason. */
  async choose() {
    const evals = [];
    if (this.names.length === 1) evals.push(await this.evaluate(this.names[0], { probe: false }));
    else if (this.mode !== AUTO) evals.push(await this.evaluate(this.mode, { probe: this.mode !== this.def }));
    else for (const n of this.names) evals.push(await this.evaluate(n));
    return decide(evals, { def: this.def, mode: this.names.length === 1 ? AUTO : this.mode, tz: this.o.tz, now: this.now() });
  }

  /** What casa shows: per account, never a token. */
  summary() {
    return {
      mode: this.mode,
      default: this.def,
      accounts: this.names.map((name) => {
        const f = this.activeFault(name);
        const t = this.tokenState(name);
        return {
          name, default: name === this.def, token: t.ok ? 'ok' : t.why,
          usage: this.usage.get(name) ?? null, checked: this.fp.has(name),
          fault: f ? { code: f.code, detail: f.detail, at: f.at } : null,
        };
      }),
    };
  }
}
