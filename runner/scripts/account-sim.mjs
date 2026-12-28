#!/usr/bin/env node
/*
 * Account-picker simulator: a deterministic (seeded) multi-week run of three accounts under a bursty
 * workday load, comparing the OLD picker (the rule of 2026-12-16: urgency from per-account burn hours
 * work 90 / stavro 120 / personal 24, at-risk tiers, work's 1.5x fill bonus) with the CURRENT one
 * (src/accounts.mjs decide).
 *
 *   node scripts/account-sim.mjs [--scenario all|normal|heavy|quiet|today] [--seeds 20] [--weeks 5] [--load 0.9]
 *        [--stints 0] [--forecast] [--json] [--ahead 5] [--session-week 0.01] [--waste-h 24] [--lead 24] [--spread 90] [--spread-h 5]
 *   --scenario: the named load (SCENARIOS); `today` starts from the live numbers of 2026-12-28 12:07Z
 *     and runs the week that follows; without it, --load and --stints are used as given;
 *   --stints p: on each weekday, with probability p, a HEAVY stint at 10:00 (6-10 workers for 3-6 h);
 *   --forecast: run casa's capacity forecast (src/claude-forecast.ts) hourly and score it against the
 *     refusals that follow (needs a Node that runs TypeScript, 22.18+).
 *
 * Model (all shares of each account's OWN week unless said otherwise; units = work's week = 1):
 *   - allowance: work 1, stavro 2, personal 2 (MEASURED 2026-12-16 from casa.db, Dec 1-16: the median
 *     weighted units per point of weekly rise gave 1 : 1.89 : 2.01; Devon confirmed ~2x; `--allow`);
 *   - 5-hour cap: a full 5h window is 10% of work's week (MEASURED: 21 windows, rise of the week over
 *     the rise of the window); stavro and personal have none (live probe, 2026-12-28); a window
 *     starts at the first use after the last one ended, exactly like Anthropic's;
 *   - resets (UTC): work Wed 16:00, stavro Fri 08:00, personal Fri 10:00 (live, 2026-12-16);
 *   - sessions: Poisson arrivals, weekday 09-18 full rate, evenings 0.6, nights (00-08) 0.05,
 *     weekends 0.5, plus bursts (a manager starting 3-6 workers at once); each runs an exponential
 *     time (mean 70 min, capped at 6 h) burning 0.004-0.012 units/h; `load` scales arrivals so the
 *     expected weekly demand is `load` x the total allowance;
 *   - a session is STICKY on its account; when that account hits a real limit (5h window or week
 *     at 100%) the session is moved by the picker ("moved") or, if nothing has room, waits
 *     ("refused" steps, counted in units of demand not served).
 * Metrics per account over every completed week after the first: % of the week used by its target
 * (reset - 24 h) and by its reset, wasted share, 5h-limit hits (a session found its account full;
 * "avoidable" when another account was under its ceilings at that moment, else it is the overload's),
 * max 5h use, picker-forced events (moved + refused picks), `dry` (hours of a week the account stood
 * at its 97% ceiling before its reset); overall: `gap`, the average distance between the weekly use of
 * the accounts without a 5-hour window, `flips`, how often two consecutive sessions given to them went
 * to different ones.
 */
import { decide, deficitOf, policyFromEnv, COST_PRIOR, DEFAULT_POLICY } from '../src/accounts.mjs';

const H = 3_600_000;
const D = 24 * H;
const WEEK = 7 * D;
const STEP = 5 * 60_000;
/** Monday 2026-12-07 00:00 UTC. */
const T0 = Date.UTC(2026, 11, 7);

export const ACCOUNTS = [
  { name: 'work', allowance: 1, cap5: 0.10, resetAt: T0 + 2 * D + 16 * H },
  { name: 'stavro', allowance: 2, cap5: null, resetAt: T0 + 4 * D + 8 * H },
  { name: 'personal', allowance: 2, cap5: null, resetAt: T0 + 4 * D + 10 * H },
];

/** The live numbers of 2026-12-28 12:07Z (weekly and 5-hour use, resets), and the week after them. */
export const TODAY = {
  from: Date.UTC(2026, 11, 28, 12), offsetH: -6, weeks: 1, warmup: false,
  accounts: [
    { name: 'work', allowance: 1, cap5: 0.10, resetAt: Date.UTC(2026, 11, 30, 16), used: 0.84, used5: 0.08, reset5: Date.UTC(2026, 11, 28, 15, 50) },
    { name: 'stavro', allowance: 2, cap5: null, resetAt: Date.UTC(2027, 0, 1, 8), used: 0.85 },
    { name: 'personal', allowance: 2, cap5: null, resetAt: Date.UTC(2027, 0, 1, 10), used: 0.04 },
  ],
};
/** Load as a share of the three weekly allowances together. */
export const SCENARIOS = {
  normal: { load: 0.7, stints: 0.2 },
  heavy: { load: 1.0, stints: 0.5 },
  quiet: { load: 0.3 },
  today: { load: 0.7, stints: 0.2, ...TODAY },
};

/** Mulberry32: small, fast, deterministic. */
export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Relative arrival rate at `t` (UTC treated as local: the pattern, not the zone, matters). */
function rateAt(t, offsetH = 0) {
  const d = new Date(t + offsetH * H);
  const h = d.getUTCHours();
  const wd = d.getUTCDay();
  const day = h < 8 ? 0.05 : h < 9 ? 0.5 : h < 18 ? 1 : 0.6;
  return day * (wd === 0 || wd === 6 ? 0.5 : 1);
}
const MEAN_MIN = 70;
const MAX_MIN = 360;
const MEAN_BURN = 0.008;
const BURST_P = 0.08;   // share of arrivals that are a burst of 3-6
const MEAN_BURST = 4.5;

/**
 * The OLD picker, frozen: decide() as it was from 2026-12-16 to 2026-12-28. Gates as now; an account
 * near its 5h cap last; allowance about to be wasted (reset within 24 h) first, then a 5h account more
 * than 2% behind its pace; then the highest urgency = unused week x burn hours / hours to the target,
 * plus the pace deficit with a 5h window, work's x1.5 while its 5h is under 30%.
 */
const OLD_BURN_H = { work: 90, stavro: 120, personal: 24 };
export function oldDecide(evals, { now, policy = null }) {
  const P = { ...DEFAULT_POLICY, ...(policy ?? {}) };
  const has5 = (e) => e.u5 != null || e.r5 != null;
  const live5 = (e) => Number.isFinite(e.r5) && e.r5 > now && Number.isFinite(e.u5);
  const u5Of = (e) => (has5(e) ? (live5(e) ? e.u5 : 0) + (e.reserved ?? 0) : null);
  const ok = evals.filter((e) => e.u7 < (e.resets - now < P.nearResetMs ? P.weekCeilingNearReset : P.weekCeiling) && !(u5Of(e) != null && u5Of(e) >= P.fiveHourCeiling));
  if (!ok.length) throw new Error('no account can take a session');
  const def = (e) => deficitOf(e.u7, e.resets, now, P.targetLeadMs);
  const wasting = (e) => e.resets - now < P.wasteWindowMs && 1 - e.u7 > P.wasteMinUnused;
  const behind = (e) => has5(e) && def(e) > 0.02;
  const warm = (e) => {
    if (!has5(e)) return false;
    const load = Math.max(e.burn ?? 0, ((e.busy ?? 0) + 1) * (e.cost > 0 ? e.cost : COST_PRIOR));
    return u5Of(e) + load * (Math.min(3 * H, live5(e) ? e.r5 - now : Infinity) / H) >= 0.9;
  };
  const roomy = ok.some((e) => !warm(e));
  const S = new Map(ok.map((e) => {
    const p = (Math.max(0, 1 - e.u7) * OLD_BURN_H[e.name]) / Math.max(1, (e.resets - P.targetLeadMs - now) / H) + (has5(e) ? Math.max(0, def(e)) : 0);
    const bonus = e.name === 'work' && has5(e) && u5Of(e) < 0.3 && def(e) >= -0.02 && !ok.some((o) => o !== e && (wasting(o) || behind(o)));
    return [e, { score: bonus ? p * 1.5 : p, risk: wasting(e) ? 2 : behind(e) ? 1 : 0, hot: roomy && warm(e) ? 1 : 0 }];
  }));
  ok.sort((a, b) => S.get(a).hot - S.get(b).hot || S.get(b).risk - S.get(a).risk || S.get(b).score - S.get(a).score || a.resets - b.resets || (a.name < b.name ? -1 : 1));
  return { account: ok[0].name };
}

/** One seeded run with `pick(evals, {now}) -> {account}`; returns per-account metrics. */
export function simulate(pick, { seed = 1, weeks = 5, load = 0.9, accounts = ACCOUNTS, stints = 0, forecast = null, onRefuse = null, from = T0, offsetH = 0, warmup = true } = {}) {
  const R = rng(seed);
  const exp = (mean) => -Math.log(1 - R()) * mean;
  const total = accounts.reduce((s, a) => s + a.allowance, 0);
  // Scale arrivals: expected units per week = sum over steps of rate x scale x E[sessions per arrival] x E[duration h] x E[burn].
  let rateSum = 0;
  for (let t = from; t < from + WEEK; t += STEP) rateSum += rateAt(t, offsetH);
  const perArrival = (1 - BURST_P + BURST_P * MEAN_BURST) * (MEAN_MIN / 60) * MEAN_BURN;
  const scale = (load * total) / (rateSum * perArrival);
  const A = accounts.map((a) => ({ ...a, used: (a.used ?? 0) * a.allowance, w5: a.reset5 ?? null, used5: a.cap5 ? (a.used5 ?? 0) * a.cap5 * a.allowance : 0, reset: a.resetAt, cycles: [], at24: null, starts: [], dry: 0, hits5: 0, max5: 0, forced: 0, hits5x: 0, h5: [] }));
  const by = new Map(A.map((a) => [a.name, a]));
  const sessions = [];
  let refused = 0; let unserved = 0; let picks = 0; let demand = 0; let blockedH = 0;
  // Capacity forecast (`forecast` = { fn(list, now) -> { warn }, rateMs, horizonMs }): hourly, on each account's recent burn.
  const hist = [];   // hourly [{ t, used: {name: units used this week so far, cumulative across weeks} }]
  const cum = new Map(accounts.map((a) => [a.name, 0]));
  const warnAt = new Set(); const refusedAt = new Set();   // hour indexes with a warning / with a refused pick
  const end = from + weeks * WEEK;
  const N5 = A.filter((a) => a.cap5 == null);
  let gapSum = 0; let gapN = 0; let flips = 0; let lastN5 = null;
  // What the runner knows besides the readings: sessions busy there, and one session's learned 5h cost.
  const busyOn = (a) => sessions.reduce((n, x) => n + (x.acct === a ? 1 : 0), 0);
  /** AccountBook.burnOf: the 5-hour share burned per hour over the last 45 min of this window, or null. */
  const burnOf = (a, now) => {
    if (a.cap5 == null || !(a.w5 && a.w5 > now)) return null;
    const first = a.h5.find((x) => x.t >= now - 45 * 60_000 && x.w5 === a.w5);
    const dt = first ? (now - first.t) / H : 0;
    return dt >= 1 / 6 ? Math.max(0, a.used5 - first.used5) / (a.cap5 * a.allowance) / dt : null;
  };
  /** Sessions started there in the last 5 min (AccountBook.startedOn). */
  const started = (a, now) => a.starts.reduce((n, t) => n + (t > now - DEFAULT_POLICY.reserveMs ? 1 : 0), 0);
  const evalOf = (a, now) => ({
    name: a.name, hard: false, fresh: true, why: '', busy: busyOn(a), burn: burnOf(a, now), cost: a.cap5 ? MEAN_BURN / (a.cap5 * a.allowance) : null,
    started: started(a, now), reserved: started(a, now) * DEFAULT_POLICY.reservePerSession,
    u7: a.used / a.allowance, resets: a.reset,
    ...(a.cap5 == null ? { u5: null, r5: null } : { u5: a.w5 && a.w5 > now ? a.used5 / (a.cap5 * a.allowance) : 0, r5: a.w5 && a.w5 > now ? a.w5 : null }),
  });
  const full = (a, now) => a.used >= a.allowance - 1e-12 || (a.cap5 != null && a.w5 && a.w5 > now && a.used5 >= a.cap5 * a.allowance - 1e-12);
  /** Room for a session: under the picker's ordinary ceilings (week 97%, 5h 92%). */
  const roomy = (a, now) => a.used / a.allowance < DEFAULT_POLICY.weekCeiling && (a.cap5 == null || !(a.w5 && a.w5 > now) || a.used5 / (a.cap5 * a.allowance) < DEFAULT_POLICY.fiveHourCeiling);
  const choose = (now) => {
    picks++;
    // As AccountBook.choose(): first only accounts under the worker 5h ceiling (85%), else the ordinary 92%.
    const evs = A.map((a) => evalOf(a, now));
    let got = null;
    try { got = by.get(pick(evs, { now, ceiling: DEFAULT_POLICY.workerFiveHourCeiling }).account); } catch { /* none under 85% */ }
    try { got ??= by.get(pick(evs, { now }).account); } catch { refused++; refusedAt.add(Math.floor((now - from) / H)); onRefuse?.(now, evs); return null; }
    got.starts = [...got.starts.filter((t) => t > now - DEFAULT_POLICY.reserveMs), now];
    if (got.cap5 == null) {
      if (lastN5 && lastN5 !== got) flips++;
      lastN5 = got;
    }
    return got;
  };
  for (let now = from; now < end; now += STEP) {
    if (N5.length > 1) { const u = N5.map((a) => a.used / a.allowance); gapSum += Math.max(...u) - Math.min(...u); gapN++; }
    // Weekly resets, metrics for every completed week after the first.
    for (const a of A) {
      if (a.at24 == null && now >= a.reset - D) a.at24 = a.used / a.allowance;
      if (now >= a.reset) {
        if (!warmup || a.reset > from + WEEK) a.cycles.push({ at24: a.at24 ?? a.used / a.allowance, atReset: a.used / a.allowance });
        a.used = 0; a.reset += WEEK; a.at24 = null;
      }
      if (a.used / a.allowance >= DEFAULT_POLICY.weekCeiling && a.reset - now > DEFAULT_POLICY.nearResetMs) a.dry += STEP / H;
      if (a.w5 && now >= a.w5) { a.w5 = null; a.used5 = 0; }
      if (a.cap5 != null) { a.h5.push({ t: now, used5: a.used5, w5: a.w5 }); if (a.h5.length > 12) a.h5.shift(); }
    }
    // Capacity forecast, hourly (as casa's src/claude-forecast.ts: readings and the recent burn).
    if (forecast && (now - from) % H === 0) {
      hist.push({ t: now, cum: new Map(cum) });
      const old = hist.find((h) => h.t >= now - (forecast.rateMs));
      const spanH = (now - old.t) / H;
      if (spanH >= (forecast.minSpanMs ?? 0) / H && spanH > 0) {
        const list = A.map((a) => ({ name: a.name, allowance: a.allowance, left: Math.max(0, DEFAULT_POLICY.weekCeiling - a.used / a.allowance), resets: a.reset, windowed: a.cap5 != null, rate: (cum.get(a.name) - old.cum.get(a.name)) / spanH }));
        const f = forecast.fn(list, now);
        if (f.warn) warnAt.add((now - from) / H);
      }
    }
    // Heavy stints: on a weekday at 10:00, with probability `stints`, a manager runs 6-10 workers for 3-6 h.
    if (stints && (now + offsetH * H - T0) % D === 10 * H && new Date(now + offsetH * H).getUTCDay() % 6 !== 0 && R() < stints) {
      const n = 6 + Math.floor(R() * 5); const len = (3 + R() * 3) * H;
      for (let i = 0; i < n; i++) sessions.push({ until: now + len, burn: MEAN_BURN * (0.5 + R()), acct: choose(now) });
    }
    // Arrivals.
    const lam = rateAt(now, offsetH) * scale;
    let n = 0;
    let k = 0; let p = Math.exp(-lam); let c = p; const u = R();
    while (u > c && k < 50) { k++; p *= lam / k; c += p; }
    for (let i = 0; i < k; i++) n += R() < BURST_P ? 3 + Math.floor(R() * 4) : 1;
    for (let i = 0; i < n; i++) {
      sessions.push({ until: now + Math.min(exp(MEAN_MIN), MAX_MIN) * 60_000, burn: MEAN_BURN * (0.5 + R()), acct: choose(now) });
    }
    // Burn.
    for (let i = sessions.length - 1; i >= 0; i--) {
      const s = sessions[i];
      if (now >= s.until) { sessions.splice(i, 1); continue; }
      demand += s.burn * STEP / H;
      let a = s.acct;
      if (!a || full(a, now)) {
        if (a) {
          // A 5h-limit hit; "avoidable" when another account was under its ceilings at that moment (else it is the overload's, like a refusal).
          if (a.cap5 != null && a.used < a.allowance) { a.hits5++; if (A.some((o) => o !== a && roomy(o, now))) a.hits5x++; }
          a.forced++;
        }
        s.acct = a = choose(now);
        if (!a || full(a, now)) { unserved += s.burn * STEP / H; blockedH += STEP / H; s.acct = null; continue; }
      }
      let amt = s.burn * STEP / H;
      amt = Math.min(amt, a.allowance - a.used);
      if (a.cap5 != null) {
        if (!a.w5 || a.w5 <= now) { a.w5 = now + 5 * H; a.used5 = 0; }
        amt = Math.min(amt, a.cap5 * a.allowance - a.used5);
        a.used5 += amt;
        a.max5 = Math.max(a.max5, a.used5 / (a.cap5 * a.allowance));
      }
      a.used += amt;
      cum.set(a.name, cum.get(a.name) + amt);
      if (amt < s.burn * STEP / H) unserved += s.burn * STEP / H - amt;
    }
  }
  const out = {};
  for (const a of A) {
    const n = a.cycles.length || 1;
    const avg = (f) => a.cycles.reduce((s, c) => s + f(c), 0) / n;
    out[a.name] = { weeks: a.cycles.length, at24: avg((c) => c.at24), atReset: avg((c) => c.atReset), wasted: avg((c) => 1 - c.atReset), hits5: a.hits5, hits5x: a.hits5x, max5: a.max5, forced: a.forced, dry: a.dry / weeks };
  }
  // Forecast score: each refusal EPISODE (a refused hour with none in the 24 h before) was warned if a
  // warning ran unbroken from at least 12 h before it; a warning hour is a FALSE ALARM when no refusal
  // follows within the horizon + 24 h.
  let fc = null;
  if (forecast) {
    const horizonH = forecast.horizonMs / H;
    const episodes = [...refusedAt].sort((a, b) => a - b).filter((h) => ![...Array(24)].some((_, i) => refusedAt.has(h - 1 - i)));
    const leads = episodes.map((h) => { let k = 0; while (warnAt.has(h - 1 - k)) k++; return k; });
    const falseH = [...warnAt].filter((h) => ![...Array(horizonH + 24)].some((_, i) => refusedAt.has(h + i))).length;
    fc = { episodes: episodes.length, warned12: leads.filter((x) => x >= 12).length, leads, warnH: warnAt.size, falseH };
  }
  return { accounts: out, gap: gapN ? gapSum / gapN : 0, flips: flips / Math.max(1, picks), refused, picks, blockedH, unserved: unserved / total / weeks, demand: demand / total / weeks, forecast: fc };
}

/** A picker from a decide()-shaped function and a policy; `ceiling` (the worker pass) overrides the 5h ceiling. */
export const pickWith = (fn, policy = null) => (evals, { now, ceiling }) => fn(evals, { now, policy: { ...DEFAULT_POLICY, ...(policy ?? {}), ...(ceiling ? { fiveHourCeiling: ceiling } : {}) } });

/** Many seeds, averaged. */
export function compare(pickers, { seeds = 20, ...o } = {}) {
  const res = {};
  for (const [label, pick] of Object.entries(pickers)) {
    const runs = Array.from({ length: seeds }, (_, i) => simulate(pick, { ...o, seed: 1000 + i }));
    const acc = {};
    for (const name of Object.keys(runs[0].accounts)) {
      const m = (k) => runs.reduce((s, r) => s + r.accounts[name][k], 0) / runs.length;
      acc[name] = { at24: m('at24'), atReset: m('atReset'), wasted: m('wasted'), hits5: m('hits5'), hits5x: m('hits5x'), max5: Math.max(...runs.map((r) => r.accounts[name].max5)), forced: m('forced'), dry: m('dry') };
    }
    const avg = (f) => runs.reduce((s, r) => s + f(r), 0) / runs.length;
    res[label] = { demand: avg((r) => r.demand), accounts: acc, gap: avg((r) => r.gap), flips: avg((r) => r.flips), refused: avg((r) => r.refused), blockedH: avg((r) => r.blockedH), hits5: avg((r) => Object.values(r.accounts).reduce((s, a) => s + a.hits5, 0)), hits5x: avg((r) => Object.values(r.accounts).reduce((s, a) => s + a.hits5x, 0)), unserved: avg((r) => r.unserved) };
    if (runs[0].forecast) {
      const sum = (k) => runs.reduce((s, r) => s + r.forecast[k], 0);
      const leads = runs.flatMap((r) => r.forecast.leads).sort((a, b) => a - b);
      res[label].forecast = { episodes: sum('episodes'), warned12h: sum('warned12'), medianLeadH: leads.length ? leads[Math.floor(leads.length / 2)] : null, warnHours: sum('warnH'), falseAlarmHours: sum('falseH') };
    }
  }
  return res;
}

export function table(res) {
  const pc = (x) => `${(x * 100).toFixed(1)}%`;
  const rows = ['| picker | account | used by target (reset-24h) | used by reset | wasted | 5h-limit hits (avoidable) | max 5h | forced moves | hours dry a week |', '|---|---|---|---|---|---|---|---|---|'];
  for (const [label, r] of Object.entries(res)) {
    for (const [n, a] of Object.entries(r.accounts)) rows.push(`| ${label} | ${n} | ${pc(a.at24)} | ${pc(a.atReset)} | ${pc(a.wasted)} | ${a.hits5.toFixed(1)} (${a.hits5x.toFixed(1)}) | ${a.max5 > 0 ? pc(a.max5) : '-'} | ${a.forced.toFixed(1)} | ${a.dry.toFixed(1)} |`);
    rows.push(`| ${label} | (all) | demand ${pc(r.demand)} of the allowance | unserved ${pc(r.unserved)} | blocks: ${r.refused.toFixed(1)} refused picks, ${r.blockedH.toFixed(1)} session-h waiting | ${r.hits5.toFixed(1)} (${r.hits5x.toFixed(1)}) | gap ${pc(r.gap)} | flips ${pc(r.flips)} |`);
  }
  return rows.join('\n');
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
  const env = {};
  for (const [k, v] of Object.entries({ ahead: 'WINDOWED_AHEAD', 'session-week': 'SESSION_WEEK', 'waste-h': 'WASTE_H', lead: 'TARGET_LEAD_H', spread: 'SPREAD_5H', 'spread-h': 'SPREAD_H' })) if (arg(k)) env[`CASA_ACCOUNT_${v}`] = arg(k);
  const policy = policyFromEnv(env, (m) => console.error(m));
  let forecast = null;
  if (process.argv.includes('--forecast')) {
    const F = await import('../../src/claude-forecast.ts');
    forecast = { fn: (list, now) => F.walk(list, now), rateMs: F.RATE_MS, horizonMs: F.HORIZON_MS, minSpanMs: F.MIN_SPAN_MS };
  }
  const base = { seeds: Number(arg('seeds', 20)), weeks: Number(arg('weeks', 5)), load: Number(arg('load', 0.9)), stints: Number(arg('stints', 0)), forecast };
  const want = arg('scenario');
  if (want && want !== 'all' && !SCENARIOS[want]) throw new Error(`--scenario ${want}: want all, ${Object.keys(SCENARIOS).join(', ')}`);
  const runs = want ? Object.entries(SCENARIOS).filter(([n]) => want === 'all' || n === want) : [['custom', {}]];
  for (const [name, sc] of runs) {
    const o = { ...base, ...sc };
    const res = compare({ old: pickWith(oldDecide), new: pickWith(decide, policy) }, o);
    if (process.argv.includes('--json')) { console.log(JSON.stringify({ scenario: name, ...res }, null, 1)); continue; }
    console.log(`\n${name}: seeds ${o.seeds}, weeks ${o.weeks}, load ${o.load}, stints ${o.stints}\n${table(res)}`);
    for (const [l, r] of Object.entries(res)) if (r.forecast) console.log(`${l} forecast: ${JSON.stringify(r.forecast)}`);
  }
}
