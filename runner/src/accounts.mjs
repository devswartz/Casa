/*
 * Several Claude subscriptions on one machine, and which one a new WORKER
 * runs on (Devon, 2026-12-01).
 *
 * Managers and phone sessions always run on the runner's default account.
 * Each worker is a fresh Claude Code process with an empty context, so moving
 * it to another account costs nothing; the router below picks, per worker,
 * the account that will WASTE the most quota at its next weekly reset:
 *
 *     projected = 7-day utilization now + burn rate × time until that reset
 *
 * lowest wins. Absolute utilization is the wrong measure because the accounts
 * reset on different days: an account at 60% that resets tomorrow has more
 * use-it-or-lose-it quota than one at 30% that resets in six days.
 *
 * Exclusions, each shown as a reason, never silent:
 *   - no token file, or a token identical to another account's
 *   - the 5-hour window above 90% (a worker would be throttled within the hour)
 *   - the 7-day window used up, or the account faulted (paid overage seen,
 *     an account mismatch, a failed probe)
 *   - numbers older than 30 minutes that a probe could not freshen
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
export const FIVE_HOUR_MAX = 0.9;
export const WEEK_S = 7 * 86_400;
/** Two reset instants within this many seconds (modulo whole weeks) are "the same account". */
export const SAME_RESET_S = 300;
/** Recent burn: snapshots this far back, in the current window. */
export const BURN_LOOKBACK_MS = 6 * 3_600_000;
export const ACCOUNT_NAME = /^[a-z0-9][a-z0-9-]{0,30}$/;
export const AUTO = 'auto';

const sha = (s) => createHash('sha256').update(String(s)).digest('hex').slice(0, 16);
const pct = (x) => `${Math.round(x * 100)}%`;

/** Does reset instant `a` (seconds) fall on fingerprint `b`, allowing whole-week rolls? */
export function sameReset(a, b, tol = SAME_RESET_S) {
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
  const d = (((a - b) % WEEK_S) + WEEK_S) % WEEK_S;
  return d <= tol || WEEK_S - d <= tol;
}

/**
 * The 7-day utilization this account is projected to reach at its reset.
 * `snaps`: [{ ts (ms), u7 (0..1), r7 (seconds) }], any order.
 * Burn rate: the recent slope (two+ snapshots in this window, 10+ min apart,
 * within the last 6 h); else the average since the window opened once it is a
 * day old; else none yet (projection = current use, and the reason says so).
 */
export function projectWeek(snaps, now = Date.now()) {
  const s = (snaps ?? []).filter((x) => Number.isFinite(x?.u7) && Number.isFinite(x?.r7)).sort((a, b) => a.ts - b.ts);
  const last = s.at(-1);
  if (!last) return null;
  const resetsMs = last.r7 * 1000;
  if (resetsMs <= now) return { util: 0, resets: null, projected: null, rate: null, how: 'the window has reset since the last reading' };
  const win = s.filter((x) => sameReset(x.r7, last.r7, 60) && Math.abs(x.r7 - last.r7) < WEEK_S / 2 && x.ts >= now - BURN_LOOKBACK_MS);
  let rate = 0;   // utilization per ms
  let how = 'no burn rate yet';
  if (win.length >= 2 && win.at(-1).ts - win[0].ts >= 10 * 60_000) {
    rate = Math.max(0, (win.at(-1).u7 - win[0].u7) / (win.at(-1).ts - win[0].ts));
    how = 'recent burn';
  } else {
    const elapsed = now - (resetsMs - WEEK_S * 1000);
    if (elapsed >= 86_400_000) { rate = last.u7 / elapsed; how = 'average burn this week'; }
  }
  return { util: last.u7, resets: resetsMs, projected: last.u7 + rate * (resetsMs - now), rate, how };
}

/** "Fri" — the weekday of a reset, in Devon's time zone. */
export function dayOf(ms, tz = 'America/Chicago') {
  try { return new Date(ms).toLocaleDateString('en-US', { weekday: 'short', timeZone: tz }); } catch { return new Date(ms).toUTCString().slice(0, 3); }
}

/**
 * The pure decision, given each account's evaluation (see AccountBook.evaluate).
 * Returns { account, reason } or throws an Error whose message is the reason.
 */
export function decide(evals, { def, mode = AUTO, tz } = {}) {
  const byName = new Map(evals.map((e) => [e.name, e]));
  const why = (e) => `${e.name} ${e.why}`;
  if (mode !== AUTO) {
    const e = byName.get(mode);
    if (!e) throw new Error(`new workers are pinned to ${mode}, which this machine does not have`);
    if (e.hard) throw new Error(`new workers are pinned to ${mode}, but ${e.name} ${e.why}`);
    return { account: e.name, reason: `${e.name}: pinned by Devon${e.fresh ? `; ${pct(e.projected)} projected at ${dayOf(e.resets, tz)} reset` : ''}` };
  }
  if (evals.length === 1) {
    const e = evals[0];
    if (e.hard) throw new Error(`no account can take a worker: ${why(e)}`);
    return { account: e.name, reason: null };   // nothing was chosen, so nothing to explain
  }
  const ok = evals.filter((e) => !e.hard && e.fresh && Number.isFinite(e.projected)).sort((a, b) => a.projected - b.projected);
  const others = (best) => evals.filter((e) => e !== best).map((e) => (!e.hard && e.fresh && Number.isFinite(e.projected) ? `${e.name} ${pct(e.projected)}` : why(e)));
  if (ok.length) {
    const b = ok[0];
    const tail = others(b);
    return { account: b.name, reason: `${b.name}: ${pct(b.projected)} projected at ${dayOf(b.resets, tz)} reset${tail.length ? ` vs ${tail.join('; ')}` : ''}${b.how === 'no burn rate yet' ? ' (no burn rate yet)' : ''}` };
  }
  const d = byName.get(def);
  if (d && !d.hard) {
    const unknown = evals.filter((e) => e !== d).map(why);
    return { account: d.name, reason: `${d.name} (the default): ${unknown.join('; ')}${d.fresh ? '' : `; ${d.name}'s own usage is unknown too`}` };
  }
  throw new Error(`no account can take a worker: ${evals.map(why).join('; ')}`);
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
  }

  save() {
    if (!this.o.statePath) return;
    const obj = (m) => Object.fromEntries([...m].filter(([k]) => this.names.includes(k)));
    const j = { mode: this.mode, fp: obj(this.fp), snaps: obj(this.snaps), usage: obj(this.usage), faults: obj(this.faults) };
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
  /** Everything the router needs to know about one account, freshening it first if allowed. */
  async evaluate(name, { probe = true } = {}) {
    const tok = this.tokenState(name);
    if (!tok.ok) return { name, hard: true, why: tok.why };
    let f = this.activeFault(name);
    if (f) return { name, hard: true, why: `is excluded: ${f.detail}` };
    const stale = () => { const u = this.usage.get(name); return !u || this.now() - u.at > STALE_MS; };
    const verified = name === this.def || this.fp.has(name);
    if ((stale() || !verified) && probe) {
      await this.freshen(name);
      f = this.activeFault(name);
      if (f) return { name, hard: true, why: `is excluded: ${f.detail}` };
    }
    if (!verified && !this.fp.has(name)) return { name, hard: true, why: 'has not been checked yet (its first usage check has not run; the hourly cap may be reached)' };
    if (stale()) {
      const u = this.usage.get(name);
      return { name, hard: false, fresh: false, why: u ? `usage unknown for ${Math.round((this.now() - u.at) / 60_000)} min (checks capped at ${PROBE_CAP}/hour)` : 'usage never seen' };
    }
    const w = this.usage.get(name).windows;
    if ((w.five_hour?.utilization ?? 0) > FIVE_HOUR_MAX) return { name, hard: true, why: `is at ${pct(w.five_hour.utilization)} of its 5-hour window` };
    if ((w.seven_day?.utilization ?? 0) >= 1 || w.seven_day?.status === 'rejected') return { name, hard: true, why: 'has used its whole 7-day window' };
    const p = projectWeek(this.snaps.get(name), this.now());
    if (!p || p.projected == null) return { name, hard: false, fresh: false, why: p?.how ?? 'no 7-day reading yet' };
    return { name, hard: false, fresh: true, projected: p.projected, resets: p.resets, how: p.how, why: `${pct(p.projected)} projected` };
  }

  /** The account a new worker runs on: { account, reason }, or throws with the reason. */
  async choose() {
    const evals = [];
    if (this.names.length === 1) evals.push(await this.evaluate(this.names[0], { probe: false }));
    else if (this.mode !== AUTO) evals.push(await this.evaluate(this.mode, { probe: this.mode !== this.def }));
    else for (const n of this.names) evals.push(await this.evaluate(n));
    return decide(evals, { def: this.def, mode: this.names.length === 1 ? AUTO : this.mode, tz: this.o.tz });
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
