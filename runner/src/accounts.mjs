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
 *      alone until it is near its reset, and among the rest BALANCED
 *      (Devon, 2026-12-04; docs/account-balancing.md): light demand goes to the
 *      account with the LOWEST PACE (weekly utilization over the elapsed share
 *      of its own week: the most spare for its week), kept within a small band
 *      so it does not flip-flop; heavy demand (the preferred account's 5-hour
 *      window cannot carry what runs there plus one more) spreads new sessions
 *      by 5-hour headroom, the account burning its week fastest loaded least.
 *      No reserve, no forecast, no warnings: the policy only routes.
 *   3. NO DEFAULT (Devon, 2026-12-04: "No PC should have a default -
 *      accounts should be picked by availability"). An account whose usage is
 *      unknown is freshened with a probe first (choose(); a new phone session
 *      or manager waits briefly for it, runner.mjs). If no account has KNOWN
 *      room, one whose usage is still unknown (not excluded) is taken by a
 *      neutral rule: the one used LEAST RECENTLY (never used counts as
 *      oldest), then alphabetical. Never by config order, never an excluded
 *      account, never one over WEEK_MAX of a known week.
 *   4. If nothing is eligible the session is REFUSED, with every account's
 *      reason.
 *
 * No burn-rate projection: extrapolating a burst of readings minutes apart over
 * a week (live, 2026-12-02: "work 868% projected" right after its reset) sent
 * every worker to an account with 4% left while the other had 89%.
 *
 * Pinned (Devon's choice) is honoured even above WEEK_MAX; only the hard
 * exclusions below refuse it.
 *
 * Exclusions, each shown as a reason, never silent:
 *   - no token on this machine (a PC may hold only some of the accounts:
 *     that account is simply unavailable there, not an error), or a token
 *     identical to another account's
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
const WHEN_FMT = new Map();   // tz -> Intl.DateTimeFormat (building one per call is slow; the simulator calls decide() millions of times)
export function whenOf(ms, tz = 'America/Chicago') {
  const o = { weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' };
  let f = WHEN_FMT.get(tz);
  if (!f) {
    try { f = new Intl.DateTimeFormat('en-US', { ...o, timeZone: tz }); } catch { f = new Intl.DateTimeFormat('en-US', { ...o, timeZone: 'UTC' }); }
    WHEN_FMT.set(tz, f);
  }
  return f.format(new Date(ms));
}

const inHours = (ms) => (ms < 3_600_000 ? `${Math.max(1, Math.round(ms / 60_000))} min` : `${Math.round(ms / 3_600_000)} h`);

/** Pace: the elapsed share of a week is floored at 6 h (1/28), so a fresh week reads high, never infinite. */
export const PACE_FLOOR = 1 / 28;
/** Hysteresis on pace: the current preferred account keeps new sessions unless another is lower by more than this. */
export const PACE_BAND = 0.05;
/** "on pace" within this of 1.0; above it "ahead" (burning its week fast), below it "behind" (spare). */
export const PACE_WORD_BAND = 0.15;
/** Light demand while the preferred account's 5-hour window can carry what runs there plus one more session within this share of what it can sustain... */
export const FILL_MAX = 0.9;
/** ...and, once heavy, until that drops back under this (hysteresis: no flip-flopping between modes). */
export const FILL_HEAVY_EXIT = 0.75;
/** "medium" from this share (back to light under FILL_MEDIUM_EXIT): shown to Devon, routes like light. */
export const FILL_MEDIUM = 0.6;
export const FILL_MEDIUM_EXIT = 0.5;
/**
 * Share of a 5-hour window one busy session burns per hour, before an account
 * has readings of its own (≈ 6 usage units/h of a ~115-unit window). The SAME
 * prior for every account: work and personal are both Max plans, so nothing
 * tells them apart until their own readings do (AccountBook.costOf).
 */
export const COST_PRIOR = 0.05;
/** Light work leaves an account whose week is this full (and not near its reset) to the others while any has more. */
export const WEEK_LOW = 0.95;
const WEEK_MS = WEEK_S * 1000;
/** costOf: prior weight (in samples) and how many of the newest samples count. */
export const COST_K = 8;
export const COST_SAMPLES = 40;
/** burnOf looks back this far. */
export const BURN_MS = 45 * 60_000;
const H5_MS = 5 * 3_600_000;

/** Devon's pace factor for one account: weekly utilization over the elapsed share of ITS OWN week. 1 = on pace. */
export function paceOf(u7, resets, now) {
  const elapsed = Math.min(1, Math.max(0, 1 - (resets - now) / WEEK_MS));
  return { pace: u7 / Math.max(elapsed, PACE_FLOOR), elapsed };
}
/** 'on pace' | 'ahead' (using its week faster than it lasts) | 'behind' (spare for the time left). */
export const paceWord = (p) => (p > 1 + PACE_WORD_BAND ? 'ahead' : p < 1 - PACE_WORD_BAND ? 'behind' : 'on pace');

/**
 * Everything the router weighs, per account and for the household, from the
 * evaluations (pure; AccountBook.summary shows it, decide() routes on it).
 * Per usable account: pace (week), and the 5-hour picture in shares of a
 * window per hour: `sustain` = what the window can still give per hour until
 * it resets (a window not started: a whole one per 5 h), `load` = what runs
 * there now (the measured burn, or busy sessions x `cost`, whichever is
 * more), `fill` = (load + one more session) / sustain.
 * `prev` = { primary, level } from the last call: the hysteresis memory.
 */
export function assess(evals, { now = Date.now(), prev = {} } = {}) {
  const usable = evals.filter((e) => !e.hard && e.fresh && Number.isFinite(e.u7) && e.u7 < 1 && Number.isFinite(e.resets));
  const info = new Map();
  for (const e of usable) {
    const { pace, elapsed } = paceOf(e.u7, e.resets, now);
    const live5 = Number.isFinite(e.r5) && e.r5 > now;
    const u5 = live5 && Number.isFinite(e.u5) ? e.u5 : 0;
    const hours = live5 ? Math.max(e.r5 - now, 60_000) / 3_600_000 : H5_MS / 3_600_000;
    const sustain = Math.max(0, 1 - u5) / hours;
    const cost = Number.isFinite(e.cost) && e.cost > 0 ? e.cost : COST_PRIOR;
    const busy = Number.isFinite(e.busy) ? e.busy : 0;
    const load = Math.max(Number.isFinite(e.burn) ? e.burn : 0, busy * cost);
    const fill = (load + cost) / Math.max(sustain, 1e-9);
    info.set(e.name, { pace, elapsed, word: paceWord(pace), u5, sustain, cost, busy, load, fill, near: e.resets - now <= NEAR_RESET_MS });
  }
  const I = (e) => info.get(e.name);
  const near = usable.filter((e) => I(e).near).sort((a, b) => a.resets - b.resets);
  const full = usable.filter((e) => !I(e).near && e.u7 >= WEEK_MAX);
  const free = usable.filter((e) => !I(e).near && e.u7 < WEEK_MAX);
  const byPace = (a, b) => I(a).pace - I(b).pace || a.resets - b.resets || (a.name < b.name ? -1 : 1);
  const roomy = free.filter((e) => e.u7 < WEEK_LOW).sort(byPace);
  const low = free.filter((e) => e.u7 >= WEEK_LOW).sort(byPace);
  // Hysteresis: the account that took the last new session stays first unless another is clearly lower on pace.
  const cur = roomy.find((e) => e.name === prev.primary);
  if (cur && roomy[0] !== cur && I(cur).pace - I(roomy[0]).pace <= PACE_BAND) roomy.splice(roomy.indexOf(cur), 1), roomy.unshift(cur);
  const order = [...near, ...roomy, ...low];
  const primary = order[0] ?? null;
  let level = 'light';
  if (primary) {
    const f = I(primary).fill;
    const was = prev.level;
    if (f > (was === 'heavy' ? FILL_HEAVY_EXIT : FILL_MAX)) level = 'heavy';
    else if (f > (was === 'heavy' || was === 'medium' ? FILL_MEDIUM_EXIT : FILL_MEDIUM)) level = 'medium';
  }
  return { usable, info, near, full, free, low, order, primary, level };
}

/**
 * The pure decision, given each account's evaluation (see AccountBook.evaluate):
 * { name, hard, fresh, why, u7?, resets? (ms), u5?, r5? (ms), busy?, burn?, cost? }.
 * The 5-hour fields are optional: without them an account counts as an idle,
 * unstarted window (an older caller routes on the week alone).
 * `lastUsed` (name -> ms) is when a session last started on each account: the
 * neutral tiebreak among accounts whose usage is unknown. `prev` is what the
 * last call returned ({ primary, level }), for hysteresis.
 *
 * The `balanced` policy (docs/account-balancing.md, Devon 2026-12-04):
 *   1. use it or lose it: an account whose week resets within 6 h, earliest first;
 *   2. LIGHT / MEDIUM demand (the preferred account's 5-hour window carries what
 *      runs there plus one more within FILL_MAX of what it can sustain): the
 *      account with the LOWEST pace, i.e. the most spare for its week, kept
 *      within PACE_BAND (no flip-flopping); a week at WEEK_LOW or more is used
 *      only when no other has more;
 *   3. HEAVY demand: water-fill by 5-hour headroom, the account burning its week
 *      fastest (highest pace) loaded least, a window that would run dry before
 *      its reset last;
 *   4. no account with known room: an unknown one, least recently used;
 *   5. nothing: refused with every reason.
 * No reserve, no forecast, no warnings: the policy only routes.
 * Returns { account, reason, level, primary } or throws an Error whose message is the reason.
 */
export function decide(evals, { mode = AUTO, tz, now = Date.now(), lastUsed = {}, prev = {} } = {}) {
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
    if (e.hard) throw new Error(`no account can take a session: ${why(e)}`);
    return { account: e.name, reason: null };   // nothing was chosen, so nothing to explain
  }
  const A = assess(evals, { now, prev });
  const I = (e) => A.info.get(e.name);
  const week = (e) => `${pct(e.u7)} used, ${pct(I(e).elapsed)} of its week gone`;
  const short = (e, heavy) => {
    if (A.near.includes(e)) return `${e.name} ${pct(1 - e.u7)} left, resets ${at(e)}`;
    if (A.full.includes(e)) return `${e.name} at ${pct(e.u7)} of its week (resets ${at(e)})`;
    if (A.free.includes(e)) return heavy ? `${e.name} 5-hour ${pct(I(e).u5)}, ${I(e).busy} busy, ${I(e).word}` : `${e.name} ${week(e)} (${I(e).word})`;
    return why(e);
  };
  const long = (e) => (A.full.includes(e)
    ? `${e.name} is at ${pct(e.u7)} of its week; it resets ${at(e)}, beyond the ${NEAR_RESET_MS / 3_600_000}-hour use-it-or-lose-it window`
    : why(e));
  const vs = (b, heavy) => { const t = evals.filter((e) => e !== b).map((e) => short(e, heavy)); return t.length ? ` vs ${t.join('; ')}` : ''; };
  const out = (b, reason) => ({ account: b.name, reason, level: A.level, primary: A.primary?.name ?? null });
  const b = A.primary;
  if (b && A.level === 'heavy') {
    // Water-fill: the window that would be least full with one more session, a weekly-poor account weighted
    // down; a window that could still carry it to its reset (fill <= 1) before one that would run dry.
    const pool = [...A.near, ...A.free];
    const score = (e) => I(e).fill * Math.max(0.5, Math.min(2, I(e).pace));
    const w = pool.slice().sort((x, y) => (I(x).fill > 1) - (I(y).fill > 1) || score(x) - score(y) || I(x).pace - I(y).pace)[0];
    const many = pool.length > 2 ? 'more than one window' : 'both windows';
    return out(w, `${w.name}: ${pool.length > 1 ? `${many} needed: spreading` : 'its 5-hour window is busy, and no other account has room'} (${w.name} 5-hour ${pct(I(w).u5)}, ${I(w).busy} busy, ${I(w).word} for its week)${vs(w, true)}`);
  }
  if (b && A.near.includes(b)) return out(b, `${b.name}: ${left(b)}, resets ${at(b)} (in ${inHours(b.resets - now)}): use it or lose it${vs(b)}`);
  if (b && A.low.length && A.low.some((e) => e !== b && I(e).pace < I(b).pace)) {
    // A lower pace, but a week nearly used up with days to go: light work leaves its last few percent alone.
    return out(b, `${b.name}: the most room (${week(b)}) while ${A.low.filter((e) => e !== b).map((e) => `${e.name} has ${pct(1 - e.u7)} of its week left until ${at(e)}`).join(' and ')}${vs(b)}`);
  }
  if (b) return out(b, `${b.name}: most spare for its week (${week(b)}: ${I(b).word})${vs(b)}`);
  // Nothing with KNOWN room: an account whose usage is unknown, by the neutral rule.
  const used = (e) => (Number.isFinite(lastUsed?.[e.name]) ? lastUsed[e.name] : 0);
  const unknown = evals.filter((e) => !e.hard && !e.fresh).sort((a, b2) => used(a) - used(b2) || (a.name < b2.name ? -1 : a.name > b2.name ? 1 : 0));
  if (unknown.length) {
    const d = unknown[0];
    const others = evals.filter((e) => e !== d).map(long);
    return { account: d.name, reason: `${d.name}: no account has known room, so the least recently used one whose usage is unknown (${d.name} ${d.why})${others.length ? `; ${others.join('; ')}` : ''}`, level: A.level, primary: null };
  }
  throw new Error(`no account can take a session: ${evals.map(long).join('; ')}`);
}

export class AccountBook {
  /**
   * @param {object} o
   * @param {{name:string, tokenFile:string, allowSharedReset?:boolean}[]} o.accounts
   * @param {(name:string) => string} o.readToken      throws if missing/unreadable
   * @param {string|null} [o.statePath]
   * @param {(name:string) => Promise<object>} [o.probe]   resolves with windows, or throws
   * @param {() => number} [o.now]
   * @param {string} [o.tz]
   * @param {(m:string) => void} [o.log]
   * @param {() => void} [o.changed]                  anything a summary shows changed
   * @param {(name:string) => number} [o.busy]       sessions mid-turn on that account now (demand)
   */
  constructor(o) {
    this.o = o;
    this.names = o.accounts.map((a) => a.name);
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
    this.lastUsed = new Map();   // name -> when a session last started on it (the neutral tiebreak)
    this.tokenSeen = new Map();  // name -> the token hash last looked at (null: none), for tokenChanges()
    this.route = { primary: null, level: 'light' };   // decide()'s hysteresis memory (not persisted: it re-forms in a call or two)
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
    for (const n of this.names) if (Number.isFinite(j.lastUsed?.[n])) this.lastUsed.set(n, j.lastUsed[n]);
  }

  save() {
    if (!this.o.statePath) return;
    const obj = (m) => Object.fromEntries([...m].filter(([k]) => this.names.includes(k)));
    const j = { mode: this.mode, fp: obj(this.fp), snaps: obj(this.snaps), usage: obj(this.usage), faults: obj(this.faults), sessions: Object.fromEntries(this.sessions), lastUsed: obj(this.lastUsed) };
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
    if (!this.names.includes(name)) return;
    this.lastUsed.set(name, this.now());
    if (!sid || this.sessions.get(sid) === name) { this.save(); return; }
    this.sessions.delete(sid);
    this.sessions.set(sid, name);
    while (this.sessions.size > SESSIONS_KEPT) this.sessions.delete(this.sessions.keys().next().value);
    this.save();
  }

  // ----------------------------------------------------------- tokens ---
  /**
   * { ok, hash } or { ok:false, missing?, why }. Never returns or logs the
   * token itself. `missing`: this machine has no token file for the account
   * (a PC may hold only some accounts): unavailable here, not a fault.
   */
  tokenState(name) {
    let t;
    try { t = this.o.readToken(name); } catch (e) {
      if (e?.code === 'ENOENT') return { ok: false, missing: true, why: 'has no token on this PC' };
      return { ok: false, why: `has no usable token (${String(e.message ?? e).slice(0, 120)})` };
    }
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
    s.push({ ts: now, u7: windows.seven_day?.utilization ?? null, r7: r7 ?? null, u5: windows.five_hour?.utilization ?? null, r5: windows.five_hour?.resetsAt ?? null, busy: this.busyOn(name) });
    this.snaps.set(name, s.slice(-300));
    this.save();
    return {};
  }

  /** Sessions mid-turn on `name` now (0 without the runner's callback). */
  busyOn(name) {
    const n = this.o.busy?.(name);
    return Number.isFinite(n) && n > 0 ? n : 0;
  }

  /**
   * The share of `name`'s 5-hour window one busy session burns per hour,
   * LEARNED from its own readings: across each stretch of 15-90 min inside one
   * 5-hour window, the rise in 5-hour utilization per hour per busy session.
   * Shrunk toward COST_PRIOR, the same for every account (both are Max plans:
   * no plan size is hard-coded), so a few readings move it only a little:
   * est = (sum + COST_K x prior) / (n + COST_K), the newest COST_SAMPLES only.
   * Usage outside casa (claude.ai, the phone app) counts in the window too,
   * so it is folded in, as it should be: it is real load on that account.
   */
  costOf(name) {
    const s = (this.snaps.get(name) ?? []).filter((x) => Number.isFinite(x.u5) && Number.isFinite(x.r5));
    const samples = [];
    let j = 0;
    for (let i = 1; i < s.length; i += 1) {
      const a = s[j]; const b = s[i];
      if (Math.abs(b.r5 - a.r5) > SAME_RESET_S) { j = i; continue; }
      const dt = (b.ts - a.ts) / 3_600_000;
      if (dt < 0.25) continue;
      if (dt <= 1.5 && b.u5 >= a.u5) {
        const mid = s.slice(j, i + 1).map((x) => (Number.isFinite(x.busy) ? x.busy : 0));
        const busy = mid.reduce((x, y) => x + y, 0) / mid.length;
        if (busy >= 1) samples.push(Math.min(1, (b.u5 - a.u5) / dt / busy));
      }
      j = i;
    }
    const k = samples.slice(-COST_SAMPLES);
    return { cost: (k.reduce((x, y) => x + y, 0) + COST_K * COST_PRIOR) / (k.length + COST_K), samples: k.length };
  }

  /** `name`'s measured 5-hour burn (share of the window per hour) over the last BURN_MS, or null without two readings 10+ min apart in this window. */
  burnOf(name) {
    const now = this.now();
    const s = (this.snaps.get(name) ?? []).filter((x) => x.ts >= now - BURN_MS && Number.isFinite(x.u5) && Number.isFinite(x.r5));
    const last = s.at(-1);
    if (!last || last.r5 * 1000 <= now) return null;
    const first = s.find((x) => Math.abs(x.r5 - last.r5) <= SAME_RESET_S);
    const dt = (last.ts - first.ts) / 3_600_000;
    return dt >= 1 / 6 ? Math.max(0, last.u5 - first.u5) / dt : null;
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
    const u = this.usage.get(name);
    if (!u || this.now() - u.at > STALE_MS) {
      if (lim) return limited();
      return { name, hard: false, fresh: false, why: u ? `usage unknown for ${Math.round((this.now() - u.at) / 60_000)} min (checks capped at ${PROBE_CAP}/hour)` : this.fp.has(name) ? 'usage never seen' : 'not checked yet (its first usage check has not run; the hourly cap may be reached)' };
    }
    const w = u.windows;
    if ((w.five_hour?.utilization ?? 0) > FIVE_HOUR_MAX) return { name, hard: true, why: `is at ${pct(w.five_hour.utilization)} of its 5-hour window` };
    if ((w.seven_day?.utilization ?? 0) >= 1 || w.seven_day?.status === 'rejected') return { name, hard: true, why: 'has used its whole 7-day window' };
    if (lim) return limited();
    const u7 = w.seven_day?.utilization;
    const r7 = w.seven_day?.resetsAt;
    if (!Number.isFinite(u7) || !Number.isFinite(r7)) return { name, hard: false, fresh: false, why: 'has no 7-day reading yet' };
    if (r7 * 1000 <= this.now()) return { name, hard: false, fresh: false, why: 'has passed its weekly reset since the last reading' };
    const r5 = w.five_hour?.resetsAt;
    return {
      name, hard: false, fresh: true, u7, resets: r7 * 1000, why: `is at ${pct(u7)} of its week`,
      u5: w.five_hour?.utilization ?? null, r5: Number.isFinite(r5) ? r5 * 1000 : null,
      busy: this.busyOn(name), burn: this.burnOf(name), cost: this.costOf(name).cost,
    };
  }

  /** As evaluateNow, freshening a stale or unchecked account first if allowed. */
  async evaluate(name, { probe = true } = {}) {
    if (probe && this.tokenState(name).ok && !this.activeFault(name)) {
      const u = this.usage.get(name);
      const stale = !u || this.now() - u.at > STALE_MS;
      if (stale || !this.fp.has(name)) await this.freshen(name);
    }
    return this.evaluateNow(name);
  }

  /**
   * Probe every account whose numbers are stale (capped per hour as always).
   * Resolves when those probes end, or after `waitMs`, whichever is first;
   * never rejects. Callers that must not wait ignore the promise.
   */
  freshenStale(waitMs = 0) {
    const runs = [];
    for (const n of this.names) {
      const u = this.usage.get(n);
      if ((!u || this.now() - u.at > STALE_MS || !this.fp.has(n)) && this.tokenState(n).ok && !this.activeFault(n)) runs.push(this.freshen(n).catch(() => false));
    }
    if (!runs.length || !(waitMs > 0)) return Promise.resolve();
    let t;
    return Promise.race([Promise.all(runs), new Promise((r) => { t = setTimeout(r, waitMs); t.unref?.(); })]).finally(() => clearTimeout(t));
  }

  /**
   * Every account at start-up, and again whenever its token file appears or
   * changes (Devon, 2026-12-04: a newly configured account sat "not checked
   * yet" and got no work until something happened to launch on it). The
   * first call records each token and probes every stale or unchecked
   * account; later calls probe only an account whose token appeared or
   * changed, its old numbers dropped first (they were another token's).
   * Within the per-hour probe cap, as always. Resolves with the accounts
   * probed; never rejects.
   */
  async checkAccounts() {
    const first = this.tokenSeen.size === 0;
    const changed = [];
    for (const n of this.names) {
      const t = this.tokenState(n);
      const h = t.ok ? t.hash : null;
      const before = this.tokenSeen.get(n) ?? null;
      if (!first && before !== h && h) {
        changed.push(n);
        this.usage.delete(n);
        this.log(`accounts: ${n}'s token ${before ? 'changed' : 'appeared'}; checking its usage`);
      }
      this.tokenSeen.set(n, h);
    }
    const todo = first
      ? this.names.filter((n) => { const u = this.usage.get(n); return (!u || this.now() - u.at > STALE_MS || !this.fp.has(n)) && this.tokenSeen.get(n) && !this.activeFault(n); })
      : changed.filter((n) => !this.activeFault(n));
    const ran = [];
    for (const n of todo) { if (await this.freshen(n)) ran.push(n); }
    if (changed.length) this.o.changed?.();
    return ran;
  }

  /**
   * When NO account can take a session: the one with a usable token whose
   * limit resets first, so the session meets that limit visibly and resumes
   * at the earliest reset. null when no account has a usable token here.
   */
  soonest() {
    const ok = this.names.filter((n) => this.tokenState(n).ok && !this.activeFault(n));
    if (!ok.length) return null;
    const at = (n) => this.limitOf(n)?.resetsAt ?? Infinity;
    return ok.reduce((a, b) => (at(b) < at(a) ? b : a));
  }

  /**
   * The account a session process launched NOW runs on, from what is known
   * now (never waits on a probe): the same rule as choose(). Throws with the
   * reason when no account can take it.
   */
  pickNow() {
    const evals = this.names.length > 1 && this.mode !== AUTO ? [this.evaluateNow(this.mode)] : this.names.map((n) => this.evaluateNow(n));
    return this.decided(evals);
  }

  /** decide() with this book's settings and hysteresis memory, which a pick updates. */
  decided(evals) {
    const r = decide(evals, { mode: this.names.length === 1 ? AUTO : this.mode, tz: this.o.tz, now: this.now(), lastUsed: Object.fromEntries(this.lastUsed), prev: this.route });
    if (r.level) {
      const was = this.route.level;
      this.route = { primary: r.primary ?? this.route.primary, level: r.level };
      if (was !== r.level) this.o.changed?.();
    }
    return { account: r.account, reason: r.reason };
  }

  /**
   * What the router sees now, for casa's Usage and Machines cards (read-only,
   * no warnings): the demand level and each account's pace in words. null with
   * one account or a pin (nothing is being balanced).
   */
  routing() {
    if (this.names.length < 2 || this.mode !== AUTO) return null;
    const A = assess(this.names.map((n) => this.evaluateNow(n)), { now: this.now(), prev: this.route });
    return {
      level: A.usable.length ? A.level : null,
      accounts: A.usable.map((e) => { const i = A.info.get(e.name); return { name: e.name, pace: Math.round(i.pace * 100) / 100, word: i.word, busy: i.busy }; }),
    };
  }

  /** The account a new worker runs on: { account, reason }, or throws with the reason. */
  async choose() {
    const evals = [];
    if (this.names.length === 1) evals.push(await this.evaluate(this.names[0], { probe: false }));
    else if (this.mode !== AUTO) evals.push(await this.evaluate(this.mode));
    else for (const n of this.names) evals.push(await this.evaluate(n));
    return this.decided(evals);
  }

  /**
   * What casa shows: per account, never a token. No default (2026-12-04):
   * `token_state` is 'ok', 'missing' (no token on this PC: unavailable here,
   * not a problem) or 'bad'; `token` stays the words, for an older casa.
   */
  summary() {
    return {
      mode: this.mode,
      routing: this.routing(),
      accounts: this.names.map((name) => {
        const f = this.activeFault(name);
        const t = this.tokenState(name);
        return {
          name, token: t.ok ? 'ok' : t.why, token_state: t.ok ? 'ok' : t.missing ? 'missing' : 'bad',
          usage: this.usage.get(name) ?? null, checked: this.fp.has(name),
          fault: f ? { code: f.code, detail: f.detail, at: f.at } : null,
        };
      }),
    };
  }
}
