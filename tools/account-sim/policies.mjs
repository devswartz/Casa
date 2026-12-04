/**
 * Candidate account-balancing policies, all pure functions of what the runner
 * can observe (see sim.mjs `view`). Each is { name, choose(ctx, s),
 * onLimited(ctx, s), tick?(ctx) } and returns account names (or null: wait).
 *
 *   most-room   today's rule (runner/src/accounts.mjs decide()): use-it-or-lose-it
 *               within 6 h, else the lowest 7-day utilization; moves at limit.
 *   waterfill   spread by 5-hour headroom only (ignores the week).
 *   pace        Devon's pace factor: lowest u7 / elapsed-fraction-of-ITS-week wins
 *               (plus the 6 h use-it-or-lose-it); concentrates, never spreads.
 *   balanced    THE RUNNER'S OWN decide() (runner/src/accounts.mjs), imported, not
 *               re-implemented: lowest pace while the preferred account's 5-hour
 *               window can carry one more session, else water-fill by 5-hour
 *               headroom; no reserve, no forecast (Devon, 2026-12-04). Moves only
 *               at a limit, like the runner. See runnerBalanced().
 *   design      the design doc's proposal (section 5): pace order, each account
 *               takes only what its 5-hour window can SUSTAIN to its reset;
 *               overflow water-filled; a fixed 10% weekly reserve. Kept for
 *               comparison; NOT what the runner does.
 *   design+fc   design, with the reserve and use-it-or-lose-it sized from a
 *               demand FORECAST (hour-of-week profile) instead of fixed numbers.
 *   *+move      also moves at most one running session per tick off an account
 *               whose 5-hour window is projected to run out well before it resets.
 */
import { WEEK, H5 } from './sim.mjs';
import { decide as runnerDecide, FIVE_HOUR_MAX as RUNNER_FIVE_HOUR_MAX } from '../../runner/src/accounts.mjs';

export const FIVE_HOUR_MAX = 0.975;
export const WEEK_MAX = 0.975;
export const NEAR_RESET_MIN = 6 * 60;

/** The default parameter set recommended in docs/account-balancing.md. */
export const DEFAULTS = {
  defaultRate: 6,        // wu/h assumed for a session with no history yet (median active worker)
  margin: 0.10,          // fill an account to 90% of what its 5 h window can sustain
  reserve: 0.10,         // weekly share held back for bursts (~ one 5 h window)
  paceBand: 0.05,        // hysteresis: keep the primary unless another's pace is lower by this
  waitBelowMin: 20,      // a limited session whose 5 h window resets within this waits instead of moving
  moveLeadMin: 45,       // +move: act when the 5 h window would run dry this long before its reset
  moveCooldownMin: 60,   // +move: a session is never moved twice within this
  ratioW5: 10,           // estimated weekly / 5-hour capacity (calibrated 9.6 work, ~11 personal)
};

const has5 = (a) => !a.limited && a.u5 <= FIVE_HOUR_MAX;
const has7 = (a) => !a.limited && a.u7 < 1;
const ok = (a) => has5(a) && has7(a);
export const elapsed = (a) => Math.min(1, Math.max(0, 1 - a.resetIn / WEEK));
/** Devon's on-pace factor: 1 = exactly on pace, >1 burning ahead of the week, <1 spare. */
export const paceOf = (a) => a.u7 / Math.max(elapsed(a), 1 / 28);   // floor: the first 6 h of a week
/** Global pace: combined weekly use over combined "should have used by now". */
export function globalPace(accounts, W) {
  let used = 0, due = 0;
  for (const a of accounts) { const w = W?.[a.name] ?? 1; used += a.u7 * w; due += elapsed(a) * w; }
  return due > 0 ? used / Math.max(due, 1e-9) : 0;
}

// ---------------------------------------------------------------- old ---
export function mostRoom() {
  const pick = (ctx, except) => {
    const u = ctx.accounts.filter((a) => a.name !== except && ok(a));
    const near = u.filter((a) => a.resetIn <= NEAR_RESET_MIN).sort((a, b) => a.resetIn - b.resetIn);
    if (near.length) return near[0].name;
    const roomy = u.filter((a) => a.u7 < WEEK_MAX).sort((a, b) => a.u7 - b.u7 || a.resetIn - b.resetIn);
    return roomy[0]?.name ?? null;
  };
  return { name: 'most-room (today)', choose: (ctx) => pick(ctx), onLimited: (ctx, s) => pick(ctx, s.account) };
}

// ----------------------------------------------------------- waterfill ---
export function waterfill(p = DEFAULTS, opt = {}) {
  const F = (a) => opt.F?.[a.name] ?? 100;
  const load = (a) => a.load.reduce((x, s) => x + (s.rate ?? p.defaultRate), 0);
  // projected 5 h fill at the window's end if one more session joins
  const fill = (a) => a.u5 + ((load(a) + p.defaultRate) * ((a.win5Left ?? H5) / 60)) / F(a);
  const pick = (ctx, except) => {
    const u = ctx.accounts.filter((a) => a.name !== except && ok(a) && (a.u7 < WEEK_MAX || a.resetIn <= NEAR_RESET_MIN));
    u.sort((a, b) => fill(a) - fill(b) || a.u7 - b.u7);
    return u[0]?.name ?? null;
  };
  return { name: 'waterfill (5h only)', choose: (ctx) => pick(ctx), onLimited: (ctx, s) => pick(ctx, s.account) };
}

// ---------------------------------------------------------------- pace ---
export function pace(p = DEFAULTS) {
  const pick = (ctx, except) => {
    const u = ctx.accounts.filter((a) => a.name !== except && ok(a));
    const near = u.filter((a) => a.resetIn <= NEAR_RESET_MIN).sort((a, b) => a.resetIn - b.resetIn);
    if (near.length) return near[0].name;
    u.sort((a, b) => paceOf(a) - paceOf(b) || a.resetIn - b.resetIn);
    return u[0]?.name ?? null;
  };
  return {
    name: 'pace (lowest pace factor)', choose: (ctx) => pick(ctx),
    onLimited: (ctx, s) => {
      const me = ctx.accounts.find((a) => a.name === s.account);
      if (me && me.u7 < 1 && me.win5Left != null && me.win5Left <= p.waitBelowMin) return null;
      return pick(ctx, s.account);
    },
  };
}

// ---------------------------------------------- balanced (the runner) ---
/**
 * The runner's decide(), fed the simulator's view the way AccountBook feeds it
 * evaluateNow(): every account fresh (the simulator sees every reading), hard
 * when limited or past the 5-hour gate, `busy` = its running sessions, `burn`
 * and `cost` in shares of ITS 5-hour window per hour. The runner LEARNS cost
 * from readings (one shared prior until then); `learned: true` gives the
 * converged value (defaultRate / F), `learned: false` the prior alone with no
 * measured burn (a runner with no readings yet).
 *
 * @param {object} p      DEFAULTS (defaultRate only)
 * @param {object} [opt]
 * @param {Record<string,number>} [opt.F]   true-ish 5 h capacity per account, wu (what the runner converges to)
 * @param {boolean} [opt.learned=true]
 * @param {Function} [opt.decide]           the decide() to run (default: the runner's)
 */
export function runnerBalanced(p = DEFAULTS, opt = {}) {
  const decide = opt.decide ?? runnerDecide;
  const learned = opt.learned ?? true;
  const F = (a) => opt.F?.[a.name] ?? 100;
  let prev = {};
  const evalsOf = (ctx, except) => ctx.accounts.map((a) => {
    const name = a.name;
    if (name === except) return { name, hard: true, why: 'is at its limit (this session\'s own account)' };
    if (a.limited) return { name, hard: true, why: 'is at its limit' };
    if (a.u5 > RUNNER_FIVE_HOUR_MAX) return { name, hard: true, why: `is at ${Math.round(a.u5 * 100)}% of its 5-hour window` };
    if (a.u7 >= 1) return { name, hard: true, why: 'has used its whole 7-day window' };
    const known = a.load.filter((s) => s.rate != null);
    return {
      name, hard: false, fresh: true, u7: a.u7, resets: (ctx.t + a.resetIn) * 60_000, why: `is at ${Math.round(a.u7 * 100)}% of its week`,
      u5: a.u5, r5: a.win5Left == null ? null : (ctx.t + a.win5Left) * 60_000, busy: a.sessions,
      ...(learned ? { cost: p.defaultRate / F(a), burn: known.length ? known.reduce((x, s) => x + s.rate, 0) / F(a) : null } : {}),
    };
  });
  const pick = (ctx, except) => {
    try {
      const r = decide(evalsOf(ctx, except), { now: ctx.t * 60_000, prev, tz: 'UTC' });
      if (r.level) prev = { primary: r.primary ?? prev.primary, level: r.level };
      return r.account;
    } catch { return null; }
  };
  return { name: `balanced (runner decide${learned ? '' : ', prior only'})`, choose: (ctx) => pick(ctx), onLimited: (ctx, s) => pick(ctx, s.account) };
}

// ------------------------------------------------- design (doc section 5) ---
/**
 * @param {object} p      parameters (DEFAULTS)
 * @param {object} [opt]
 * @param {Record<string,number>} [opt.F]   estimated 5 h capacity per account, wu (the runner learns it)
 * @param {(t:number)=>number} [opt.forecast]  expected household demand, wu/h, at minute t
 * @param {boolean} [opt.move]  planned moves off a window that is about to run dry
 */
export function balanced(p = DEFAULTS, opt = {}) {
  const F = (a) => opt.F?.[a.name] ?? 100;
  const W = (a) => F(a) * p.ratioW5;
  const load = (a) => a.load.reduce((x, s) => x + (s.rate ?? p.defaultRate), 0);   // wu/h
  /** wu/h this account's 5 h window can sustain until it resets (a fresh window: F per 5 h). */
  const sustain = (a) => ((1 - a.u5) * F(a)) / ((a.win5Left ?? H5) / 60);
  const fc = opt.forecast;
  const demandUntil = (t0, t1) => {
    let x = 0;
    for (let t = t0; t < t1; t += 60) x += fc(t) * Math.min(60, t1 - t) / 60;
    return x;
  };
  /** Weekly share to hold back on account a (fraction of its week). */
  const reserveOf = (ctx, a) => {
    if (a.resetIn <= NEAR_RESET_MIN) return 0;
    if (!fc) return p.reserve;
    // Forecast: the part of expected demand before a's reset that ONE account's 5 h window
    // cannot carry (the heavy overflow) needs a second account; hold that much back here.
    let over = 0;
    const one = F(a) / 5;
    for (let t = ctx.t; t < ctx.t + a.resetIn; t += 60) over += Math.max(0, fc(t) - one * (1 - p.margin));
    const others = Math.max(1, ctx.accounts.length - 1);
    return Math.min(0.5, over / others / W(a));
  };
  /** Use it or lose it: spare that the forecast says nobody will spend before the reset. */
  const urgent = (ctx, a) => {
    if (a.resetIn <= NEAR_RESET_MIN) return true;
    if (!fc) return false;
    const spare = (1 - a.u7) * W(a);
    // if a took EVERY expected wu until its reset (capped by what its 5 h windows can carry), would it still have some left?
    const carry = Math.min(demandUntil(ctx.t, ctx.t + a.resetIn), (a.resetIn / H5 + 1) * F(a));
    return spare > carry * 0.9;
  };
  let primary = null;
  const order = (ctx, except) => {
    const u = ctx.accounts.filter((a) => a.name !== except && ok(a));
    const urg = u.filter((a) => urgent(ctx, a)).sort((a, b) => a.resetIn - b.resetIn);
    const free = u.filter((a) => !urg.includes(a) && 1 - a.u7 > reserveOf(ctx, a));
    const held = u.filter((a) => !urg.includes(a) && !free.includes(a));
    free.sort((a, b) => paceOf(a) - paceOf(b) || a.resetIn - b.resetIn);
    // hysteresis: keep the current primary unless another is clearly lower on pace
    if (primary && free.length > 1 && free[0].name !== primary) {
      const cur = free.find((a) => a.name === primary);
      if (cur && paceOf(cur) - paceOf(free[0]) < p.paceBand) { free.splice(free.indexOf(cur), 1); free.unshift(cur); }
    }
    if (free[0]) primary = free[0].name;
    held.sort((a, b) => (1 - b.u7) - (1 - a.u7));
    return { list: [...urg, ...free, ...held], all: u };
  };
  const pick = (ctx, except, rate) => {
    const { list, all } = order(ctx, except);
    const r = rate ?? p.defaultRate;
    for (const a of list) if (load(a) + r <= sustain(a) * (1 - p.margin)) return a.name;
    // HEAVY: nobody can sustain one more session alone. Water-fill: the account whose 5 h
    // window would be least full, weighting a weekly-poor account down (pace > 1).
    const score = (a) => (load(a) + r) / Math.max(1e-6, sustain(a)) * Math.max(0.5, Math.min(2, paceOf(a)));
    all.sort((a, b) => score(a) - score(b));
    return all[0]?.name ?? null;
  };
  const pol = {
    name: `design${fc ? '+fc' : ''}${opt.move ? '+move' : ''}`,
    choose: (ctx) => pick(ctx),
    onLimited: (ctx, s) => {
      const me = ctx.accounts.find((a) => a.name === s.account);
      if (me && me.u7 < 1 && me.win5Left != null && me.win5Left <= p.waitBelowMin) return null;
      const mine = me?.load.find((x) => x.id === s.id);
      return pick(ctx, s.account, mine?.rate);
    },
  };
  if (opt.move) {
    pol.tick = (ctx) => {
      for (const a of ctx.accounts) {
        if (!a.load.length || a.win5Left == null) continue;
        const L = load(a);
        const dryIn = ((1 - a.u5) * F(a)) / Math.max(L, 1e-6) * 60;   // minutes
        if (dryIn >= a.win5Left - p.moveLeadMin) continue;
        const cand = a.load.filter((s) => ctx.t - s.lastMove >= p.moveCooldownMin).sort((x, y) => x.moves - y.moves || (y.rate ?? 0) - (x.rate ?? 0));
        for (const s of cand) {
          const r = s.rate ?? p.defaultRate;
          const to = ctx.accounts.filter((b) => b.name !== a.name && ok(b) && load(b) + r <= sustain(b) * (1 - p.margin))
            .sort((x, y) => paceOf(x) - paceOf(y))[0];
          if (to) return [{ id: s.id, to: to.name }];
        }
      }
      return [];
    };
  }
  return pol;
}
