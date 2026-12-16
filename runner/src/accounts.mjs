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
 * In Auto, USE IT OR LOSE IT (Devon, 2026-12-09). Replaced the steady pace line
 * of 2026-12-07, which sent new sessions to personal whenever work was "ahead of
 * its week". The two accounts reset at different times (work Wed 10:00, personal
 * Fri 04:00 Chicago), and what is unused at a reset is lost:
 *
 *   1. PRESSURE. For each account, pressureOf() = unused share of its week /
 *      share of its week still to run (1 = on pace to be used up exactly at its
 *      reset). The account with the HIGHER pressure takes the new session:
 *      Devon's Thursday example, personal 75% used resetting in 16 h vs work 50%
 *      used resetting in 6 days -> personal, work conserved.
 *   2. WORK'S 5-HOUR WINDOW, a soft preference (Devon: "a healthy chunk of the 5
 *      hour to be filled on the work account always"; personal on Ultra has no
 *      5-hour window): while work's 5-hour use is under FILL_FLOOR (30%) and its
 *      own pressure is at least FILL_MIN_PRESSURE (0.7), its pressure counts
 *      FILL_BONUS (1.5x): near-ties go to work, a clearly higher other still wins.
 *      NEVER GLOBAL (Devon, 2026-12-10): the bonus is off while another eligible
 *      account resets within WASTE_WINDOW_MS (24 h) with more than WASTE_MIN_UNUSED
 *      (2%) unused; then the true pressures decide and the soon-to-reset allowance
 *      is not wasted (work 1.14x with an empty 5h vs personal 9% unused in 9 h
 *      1.68x: personal, not work's 1.71x with the bonus).
 *   3. HARD GATES: an account's 5-hour window under FIVE_HOUR_CEILING (92%) and
 *      its week under WEEK_CEILING (97%; WEEK_CEILING_NEAR_RESET 99.5% within
 *      NEAR_RESET_CEILING_MS, 12 h, of its own reset). Sessions started on an account in the
 *      last RESERVE_MS (5 min) count RESERVE_PER_SESSION (1.5%) each of extra
 *      5-hour use, because readings lag behind a burst of starts. Nothing under
 *      the gates with known numbers: an unknown one (below), else refused with
 *      every reason. Everything is env-configurable (policyFromEnv).
 *      An account with no 5-hour window (null or absent: Ultra) has no 5-hour
 *      limit; that is not "unknown" and never needs a probe.
 *   3. NO DEFAULT (Devon, 2026-12-04: "No PC should have a default -
 *      accounts should be picked by availability"). An account whose usage is
 *      unknown is freshened with a probe first (choose(); a new phone session
 *      or manager waits briefly for it, runner.mjs). If no account has KNOWN
 *      room, one whose usage is still unknown (not excluded) is taken by a
 *      neutral rule: the one used LEAST RECENTLY (never used counts as
 *      oldest), then alphabetical. Never by config order, never an excluded
 *      account.
 *   4. If nothing is eligible the session is REFUSED, with every account's
 *      reason.
 *
 * No burn-rate projection: extrapolating a burst of readings minutes apart over
 * a week (live, 2026-12-02: "work 868% projected" right after its reset) sent
 * every worker to an account with 4% left while the other had 89%.
 *
 * Pinned (Devon's choice) is honoured whatever the pace; only the hard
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
/** A ceiling, to a tenth of a percent when it has one (99.5%). */
const pctC = (x) => `${Math.round(x * 1000) / 10}%`;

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

/**
 * The fill-first account (Devon, 2026-12-09: "I want a healthy chunk of the 5 hour to be filled on the
 * work account always. That account should fill first, since there is no 5 hour on personal; personal
 * should work as overflow and be the backup once work is full."). Another name on a box means no fill
 * account there: new sessions go to the account with the most room.
 */
export const FILL_ACCOUNT = 'work';
/** Work takes new sessions while its 5-hour window (plus the reservation) is under this... */
export const FIVE_HOUR_CEILING = 0.92;
/** ...and its week under this. Every account must be under both to count as having room. */
export const WEEK_CEILING = 0.97;
/** Each session started on an account in the last RESERVE_MS counts as this much extra 5-hour use (readings lag behind starts). */
export const RESERVE_PER_SESSION = 0.015;
export const RESERVE_MS = 5 * 60_000;
/** Work's soft preference: while its 5-hour window is under FILL_FLOOR and its own pressure at least FILL_MIN_PRESSURE... */
export const FILL_FLOOR = 0.30;
export const FILL_MIN_PRESSURE = 0.7;
/** ...its pressure counts FILL_BONUS times in the comparison: near-ties go to work, a clearly higher other still wins. */
export const FILL_BONUS = 1.5;
/**
 * Never let a soon-to-reset allowance go to waste (Devon, 2026-12-10: "resets are different per
 * account; if personal is near its reset with unused allowance, use personal and conserve work";
 * the work-fills-first preference must NOT apply globally). While another eligible account resets
 * within WASTE_WINDOW_MS with more than WASTE_MIN_UNUSED of its week unused, work's FILL_BONUS is
 * off: the accounts are compared on their true pressure alone.
 */
export const WASTE_WINDOW_MS = 24 * 3_600_000;
export const WASTE_MIN_UNUSED = 0.02;
/** Within NEAR_RESET_CEILING_MS of its own weekly reset an account's week ceiling rises to WEEK_CEILING_NEAR_RESET: the last of it is used, not lost. */
export const NEAR_RESET_CEILING_MS = 12 * 3_600_000;
export const WEEK_CEILING_NEAR_RESET = 0.995;
/**
 * A NEW WORKER prefers an account whose 5-hour window is under this (2026-12-10): a worker
 * runs for an hour or more, so one started at 91 % would meet the limit mid-task. Only a
 * preference: with no account under it, the ordinary ceilings decide (a refused worker is a
 * stop too). Phone sessions and managers keep FIVE_HOUR_CEILING.
 */
export const WORKER_FIVE_HOUR_CEILING = 0.85;
export const DEFAULT_POLICY = Object.freeze({
  workerFiveHourCeiling: WORKER_FIVE_HOUR_CEILING,
  fill: FILL_ACCOUNT, fiveHourCeiling: FIVE_HOUR_CEILING, weekCeiling: WEEK_CEILING,
  fillFloor: FILL_FLOOR, fillBonus: FILL_BONUS, fillMinPressure: FILL_MIN_PRESSURE,
  reservePerSession: RESERVE_PER_SESSION, reserveMs: RESERVE_MS,
  wasteWindowMs: WASTE_WINDOW_MS, wasteMinUnused: WASTE_MIN_UNUSED,
  nearResetMs: NEAR_RESET_CEILING_MS, weekCeilingNearReset: WEEK_CEILING_NEAR_RESET,
});

/**
 * The policy from the runner's environment, each value optional:
 *   CASA_ACCOUNT_FILL            the fill-first account (default work)
 *   CASA_ACCOUNT_5H_CEILING      0.92 or 92 (percent)
 *   CASA_ACCOUNT_WORKER_5H_CEILING  a new worker's preferred 5h ceiling (0.85 or 85)
 *   CASA_ACCOUNT_WEEK_CEILING    0.97 or 97
 *   CASA_ACCOUNT_RESERVE         per session started, 0.015 or 1.5
 *   CASA_ACCOUNT_RESERVE_MIN     how long a start counts, minutes (5)
 *   CASA_ACCOUNT_5H_FLOOR        work's soft preference while its 5h is under this (0.30 or 30)
 *   CASA_ACCOUNT_FILL_BONUS      ...its pressure counts this many times (1.5)
 *   CASA_ACCOUNT_FILL_MIN_PRESSURE ...if its own pressure is at least this (0.7)
 *   CASA_ACCOUNT_WASTE_H         ...and no other account resets within this many hours (24)
 *   CASA_ACCOUNT_WASTE_MIN_UNUSED   with more than this of its week unused (0.02 or 2)
 *   CASA_ACCOUNT_NEAR_RESET_H    within this many hours of its weekly reset (12) an account's
 *   CASA_ACCOUNT_WEEK_CEILING_NEAR_RESET  week ceiling is this instead (0.995 or 99.5)
 * A value that does not parse is ignored with a log line (never a silent 0).
 */
export function policyFromEnv(env = process.env, log = () => {}) {
  const p = { ...DEFAULT_POLICY };
  const share = (k, key, max = 1) => {
    const raw = env[k];
    if (raw == null || raw === '') return;
    let v = Number(raw);
    if (Number.isFinite(v) && v > 1) v /= 100;
    if (!Number.isFinite(v) || v < 0 || v > max) { log(`accounts: ${k}=${raw} ignored (want a share 0-1 or a percent)`); return; }
    p[key] = v;
  };
  share('CASA_ACCOUNT_5H_CEILING', 'fiveHourCeiling');
  share('CASA_ACCOUNT_WORKER_5H_CEILING', 'workerFiveHourCeiling');
  share('CASA_ACCOUNT_WEEK_CEILING', 'weekCeiling');
  share('CASA_ACCOUNT_RESERVE', 'reservePerSession', 0.5);
  share('CASA_ACCOUNT_5H_FLOOR', 'fillFloor');
  share('CASA_ACCOUNT_WASTE_MIN_UNUSED', 'wasteMinUnused');
  share('CASA_ACCOUNT_WEEK_CEILING_NEAR_RESET', 'weekCeilingNearReset');
  const num = (k, key, lo, hi) => {
    const raw = env[k];
    if (raw == null || raw === '') return;
    const v = Number(raw);
    if (Number.isFinite(v) && v >= lo && v <= hi) p[key] = v; else log(`accounts: ${k}=${raw} ignored (want ${lo}-${hi})`);
  };
  num('CASA_ACCOUNT_FILL_BONUS', 'fillBonus', 1, 10);
  num('CASA_ACCOUNT_FILL_MIN_PRESSURE', 'fillMinPressure', 0, 10);
  const hours = (k, key) => {
    const raw = env[k];
    if (raw == null || raw === '') return;
    const v = Number(raw);
    if (Number.isFinite(v) && v >= 0 && v <= 168) p[key] = v * 3_600_000; else log(`accounts: ${k}=${raw} ignored (want hours 0-168)`);
  };
  hours('CASA_ACCOUNT_WASTE_H', 'wasteWindowMs');
  hours('CASA_ACCOUNT_NEAR_RESET_H', 'nearResetMs');
  const m = env.CASA_ACCOUNT_RESERVE_MIN;
  if (m != null && m !== '') {
    const v = Number(m);
    if (Number.isFinite(v) && v >= 0 && v <= 120) p.reserveMs = v * 60_000; else log(`accounts: CASA_ACCOUNT_RESERVE_MIN=${m} ignored`);
  }
  if (env.CASA_ACCOUNT_FILL != null && env.CASA_ACCOUNT_FILL !== '') {
    if (ACCOUNT_NAME.test(env.CASA_ACCOUNT_FILL)) p.fill = env.CASA_ACCOUNT_FILL; else log(`accounts: CASA_ACCOUNT_FILL=${env.CASA_ACCOUNT_FILL} ignored`);
  }
  return p;
}

/** The shortest time left counted in a pressure (1 h): a week minutes from its reset reads high, never infinite. */
export const PRESSURE_FLOOR = 1 / 168;
/**
 * Devon's weekly PRESSURE (2026-12-09): the unused share of an account's week over the share of
 * its week still to run. 1 = on pace to be used up exactly at its reset; above 1 it must be burned
 * faster than steady to be fully used (use it or lose it); below 1 it is being spent faster than
 * its week allows. Each account by ITS OWN reset.
 */
export function pressureOf(u7, resets, now) {
  const left = Math.min(1, Math.max(0, (resets - now) / WEEK_MS));
  return Math.max(0, 1 - u7) / Math.max(left, PRESSURE_FLOOR);
}
/** "16 h", "2 d 4 h", "40 min". */
export function dur(ms) {
  const m = Math.max(0, Math.round(ms / 60_000));
  if (m < 90) return `${m} min`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h} h` : `${Math.floor(h / 24)} d${h % 24 ? ` ${h % 24} h` : ''}`;
}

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
 * USE IT OR LOSE IT (Devon, 2026-12-09; docs/ops/no-default-account.md), `policy`
 * defaulting to DEFAULT_POLICY (AccountBook passes policyFromEnv):
 *   1. eligible: known numbers, 5-hour use plus `reserved` under `fiveHourCeiling`,
 *      week under `weekCeiling`;
 *      (`weekCeilingNearReset` instead within `nearResetMs` of its own weekly reset);
 *   2. among the eligible, the highest pressureOf() (unused week / week left), work's
 *      times `fillBonus` while its 5-hour use is under `fillFloor` and its pressure is
 *      at least `fillMinPressure`, UNLESS another eligible account resets within
 *      `wasteWindowMs` with more than `wasteMinUnused` unused (it would be wasted);
 *      ties: the earlier weekly reset, then the name;
 *   3. none eligible: an account whose usage is unknown (its probe already tried),
 *      least recently used, then alphabetical, said plainly;
 *   4. nothing: refused with every reason.
 * Returns { account, reason, level: null, primary } or throws an Error whose message is the reason.
 */
export function decide(evals, { mode = AUTO, tz, now = Date.now(), lastUsed = {}, policy = null } = {}) {
  const byName = new Map(evals.map((e) => [e.name, e]));
  const P = { ...DEFAULT_POLICY, ...(policy ?? {}) };
  const fill = P.fill;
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
  // USE IT OR LOSE IT (Devon, 2026-12-09): the account whose unused week must be burned fastest to be
  // used by its own reset takes the session; work gets a soft bonus while its 5-hour window is nearly
  // empty (that window is use-it-or-lose-it too, and personal has none). Hard gates: the ceilings.
  const usable = (e) => !e.hard && e.fresh && Number.isFinite(e.u7) && e.u7 < 1 && Number.isFinite(e.resets);
  const has5 = (e) => e.u5 != null || e.r5 != null;   // Ultra: no 5-hour window at all
  const live5 = (e) => Number.isFinite(e.r5) && e.r5 > now && Number.isFinite(e.u5);
  const res = (e) => (Number.isFinite(e.reserved) && e.reserved > 0 ? e.reserved : 0);
  /** 5-hour use including sessions just started here (the reservation); null without a 5-hour window. */
  const u5Of = (e) => (has5(e) ? (live5(e) ? e.u5 : 0) + res(e) : null);
  const just = (e) => (res(e) ? `, counting ${pct(res(e))} just started` : '');
  /** The account's week ceiling: raised near ITS OWN reset so the last of the allowance is used, not lost. */
  const ceil7 = (e) => (e.resets - now < P.nearResetMs ? Math.max(P.weekCeiling, P.weekCeilingNearReset) : P.weekCeiling);
  /** Why a known account is over a ceiling, or null when it is under both. */
  const over = (e) => (e.u7 >= ceil7(e) ? `${e.name}'s week is nearly used (${pct(e.u7)}, ceiling ${pctC(ceil7(e))})`
    : u5Of(e) != null && u5Of(e) >= P.fiveHourCeiling ? `${e.name}'s 5h window is full (${pct(u5Of(e))}${just(e)}, ceiling ${pct(P.fiveHourCeiling)})` : null);
  const eligible = (e) => usable(e) && !over(e);
  const whyOut = (e) => (e.hard ? `${e.name} ${e.why}` : !usable(e) ? `${e.name}'s usage is unknown (${e.why})` : over(e));
  const out = (e, reason) => ({ account: e.name, reason, level: null, primary: e.name });
  const ok = evals.filter(eligible);
  if (ok.length) {
    /** Would this account's unused week be lost at a reset that is close (use it or lose it, never wasted)? */
    const wasting = (e) => e.resets - now < P.wasteWindowMs && 1 - e.u7 > P.wasteMinUnused;
    const sc = new Map(ok.map((e) => {
      const p = pressureOf(e.u7, e.resets, now);
      const u5 = u5Of(e);
      const wants = e.name === fill && u5 != null && u5 < P.fillFloor && p >= P.fillMinPressure;
      // Work's fill preference is never global: off while another account would waste allowance at its near reset.
      const off = wants && ok.some((o) => o !== e && wasting(o));
      const bonus = wants && !off ? P.fillBonus : 1;
      return [e.name, { p, bonus, off, score: p * bonus }];
    }));
    const S = (e) => sc.get(e.name);
    ok.sort((a, b2) => S(b2).score - S(a).score || a.resets - b2.resets || (a.name < b2.name ? -1 : 1));
    const w = ok[0];
    const rest = evals.filter((e) => e !== w);
    const raised = (e) => (e.u7 >= P.weekCeiling ? `, its ceiling raised to ${pctC(ceil7(e))} this close to its reset` : '');
    const weekWords = (e) => `its week resets in ${dur(e.resets - now)} with ${pct(1 - e.u7)} unused${raised(e)}`;
    if (ok.length === 1) {
      // The only account under its ceilings: say why each other one is not.
      const whys = rest.map(whyOut).filter(Boolean);
      return out(w, whys.length ? `${w.name}: ${whys.join('; ')}, so ${w.name} (${weekWords(w)})` : `${w.name}: ${weekWords(w)}`);
    }
    const r = ok[1];
    const pw = (e) => S(e).p.toFixed(2);
    if (S(r).off && wasting(w) && S(r).p * P.fillBonus > S(w).p) {
      // The bonus would have sent this to work: say why it did not.
      return out(w, `${w.name}: resets in ${dur(w.resets - now)} with ${pct(1 - w.u7)} unused, wasting it otherwise${raised(w)}; ${r.name} conserved (needs ${pw(w)}x pace vs ${r.name} ${pw(r)}x, its 5h fill preference set aside)`);
    }
    if (S(w).bonus > 1 && S(w).p < S(r).p) {
      const u5 = u5Of(w);
      return out(w, `${w.name}: its 5h window is ${u5 < 0.005 ? 'empty' : `only ${pct(u5)} used`} and its week is on pace, so ${w.name} fills it first (needs ${pw(w)}x pace vs ${r.name} ${pw(r)}x)`);
    }
    return out(w, `${w.name}: ${weekWords(w)} (${r.name} conserved: ${pct(1 - r.u7)} unused, resets in ${dur(r.resets - now)}; needs ${pw(w)}x pace vs ${pw(r)}x)`);
  }
  // No account under its ceilings with known numbers: an unknown one (its probe already tried), least recently used, said plainly.
  const used = (e) => (Number.isFinite(lastUsed?.[e.name]) ? lastUsed[e.name] : 0);
  const unknown = evals.filter((e) => !e.hard && !e.fresh).sort((a, b2) => used(a) - used(b2) || (a.name < b2.name ? -1 : a.name > b2.name ? 1 : 0));
  if (unknown.length) {
    const d = unknown[0];
    const rest = evals.filter((e) => e !== d).map((e) => (usable(e) ? whyOut(e) : why(e)));
    return { account: d.name, reason: `${d.name}: no account has known room, so the least recently used one whose usage is unknown (${d.name} ${d.why})${rest.length ? `; ${rest.join('; ')}` : ''}`, level: null, primary: null };
  }
  throw new Error(`no account can take a session: ${evals.map(whyOut).join('; ')}`);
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
    this.policy = { ...DEFAULT_POLICY, ...(o.policy ?? policyFromEnv(process.env, this.log)) };
    this.starts = new Map();     // name -> [ms] new sessions started on it lately: the reservation (in memory only)
    this.refused5 = new Map();   // name -> ms: a 5-hour refusal on a fiveHourLimit:false account, until its reset (in memory only)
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
      if (j.usage?.[n]) this.usage.set(n, { ...j.usage[n], windows: this.strip5(n, j.usage[n].windows) });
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
    this.reserve(name);   // a session new to this account: load its readings do not show yet
    this.sessions.delete(sid);
    this.sessions.set(sid, name);
    while (this.sessions.size > SESSIONS_KEPT) this.sessions.delete(this.sessions.keys().next().value);
    this.save();
  }

  /** Count one new session on `name` as extra 5-hour use for the next policy.reserveMs. */
  reserve(name) {
    const now = this.now();
    const k = (this.starts.get(name) ?? []).filter((t) => t > now - this.policy.reserveMs);
    k.push(now);
    this.starts.set(name, k);
  }

  /** The 5-hour share reserved on `name` by sessions started there lately (0 with none). */
  reservedOn(name) {
    const now = this.now();
    const n = (this.starts.get(name) ?? []).filter((t) => t > now - this.policy.reserveMs).length;
    return n * this.policy.reservePerSession;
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
   * An account configured with `"fiveHourLimit": false` has NO 5-hour window as far as routing goes
   * (Devon, 2026-12-14: stavro works like personal on Ultra, which reports none): the five_hour
   * reading is dropped wherever one enters (probe, rate_limit_event, saved state, a turn's limit),
   * so it is never gated, excluded, reserved against, filled or shown.
   */
  noFiveHour(name) { return this.o.accounts.find((a) => a.name === name)?.fiveHourLimit === false; }
  /** `windows` without its five_hour entry when `name` has no 5-hour limit; the same object otherwise. */
  strip5(name, windows) {
    if (!windows || !this.noFiveHour(name) || !('five_hour' in windows)) return windows;
    const { five_hour: _drop, ...rest } = windows;
    return rest;
  }

  /**
   * A reading for `name` (from a session's rate_limit_event or a probe).
   * Returns { mismatch: otherName } when it carries another account's
   * fingerprint — the caller faults the session; the reading is NOT recorded.
   */
  note(name, windows) {
    if (!this.names.includes(name) || !windows) return {};
    windows = this.strip5(name, windows);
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
    // A 5-hour refusal on an account configured without a 5-hour window (noteLimit).
    const r5 = this.refused5.get(name);
    if (Number.isFinite(r5) && r5 > now && (!out || r5 > out.resetsAt)) out = { key: 'five_hour', resetsAt: r5 };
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
    if (key === 'five_hour' && this.noFiveHour(name)) {
      // A turn REFUSED on a 5-hour window proves the account has one, whatever the config says
      // (2026-12-16: stavro, configured fiveHourLimit:false, hit its 5-hour limit and 12 sessions
      // waited an hour on it while work had room). Count the refusal until its reset, so the
      // sessions fail over, and say the config is wrong.
      this.refused5.set(name, resetsAt * 1000);
      this.log(`accounts: ${name} hit a 5-hour limit though it is configured "fiveHourLimit": false; counted as at its limit until its reset. Remove that flag from ${name} in the runner config.`);
      this.o.changed?.();
      return;
    }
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
      busy: this.busyOn(name), burn: this.burnOf(name), cost: this.costOf(name).cost, reserved: this.reservedOn(name),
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
  pickNow({ failover = false } = {}) {
    // A session already running that is at its limit (failover) is carried on
    // by availability even under a pin (Devon, 2026-12-10: workers must not
    // stop at a limit): the pin chooses where NEW sessions start, it does not
    // park a running one until its account resets while another has room.
    if (failover && this.names.length > 1 && this.mode !== AUTO) {
      const r = decide(this.names.map((n) => this.evaluateNow(n)), { mode: AUTO, tz: this.o.tz, now: this.now(), lastUsed: Object.fromEntries(this.lastUsed), policy: this.policy });
      return { account: r.account, reason: r.account === this.mode ? r.reason : `pinned to ${this.mode}, which is at its limit, so carried on by availability: ${r.reason ?? r.account}` };
    }
    const evals = this.names.length > 1 && this.mode !== AUTO ? [this.evaluateNow(this.mode)] : this.names.map((n) => this.evaluateNow(n));
    return this.decided(evals);
  }

  /** decide() with this book's settings and hysteresis memory, which a pick updates. */
  decided(evals, policy = this.policy) {
    const r = decide(evals, { mode: this.names.length === 1 ? AUTO : this.mode, tz: this.o.tz, now: this.now(), lastUsed: Object.fromEntries(this.lastUsed), policy });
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
      level: null,   // the fill-first policy (decide) routes on the 5-hour and weekly ceilings, not on demand
      policy: { rule: 'use-it-or-lose-it', fill: this.policy.fill, five_hour_ceiling: this.policy.fiveHourCeiling, week_ceiling: this.policy.weekCeiling, five_hour_floor: this.policy.fillFloor, fill_bonus: this.policy.fillBonus, waste_window_h: this.policy.wasteWindowMs / 3_600_000, waste_min_unused: this.policy.wasteMinUnused, near_reset_h: this.policy.nearResetMs / 3_600_000, week_ceiling_near_reset: this.policy.weekCeilingNearReset },
      accounts: A.usable.map((e) => { const i = A.info.get(e.name); return { name: e.name, pace: Math.round(i.pace * 100) / 100, word: i.word, busy: i.busy, pressure: Math.round(pressureOf(e.u7, e.resets, this.now()) * 100) / 100 }; }),
    };
  }

  /** The account a new worker runs on: { account, reason }, or throws with the reason. */
  async choose() {
    const evals = [];
    if (this.names.length === 1) evals.push(await this.evaluate(this.names[0], { probe: false }));
    else if (this.mode !== AUTO) evals.push(await this.evaluate(this.mode));
    else for (const n of this.names) evals.push(await this.evaluate(n));
    // A worker runs long: first only accounts with 5-hour headroom (WORKER_FIVE_HOUR_CEILING), else the ordinary ceilings.
    const strict = Math.min(this.policy.fiveHourCeiling, this.policy.workerFiveHourCeiling ?? this.policy.fiveHourCeiling);
    if (evals.length > 1 && this.mode === AUTO && strict < this.policy.fiveHourCeiling) {
      try {
        return this.decided(evals, { ...this.policy, fiveHourCeiling: strict });
      } catch { /* none under the worker ceiling: the ordinary rule below */ }
    }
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
