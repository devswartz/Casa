/*
 * WEEKLY ALLOWANCES: how big each account's week is, relative to the others. Needed only where weeks are
 * added up over accounts (the combined pace, src/pace-summary.ts, and the usage warning, src/claude-forecast.ts).
 *
 * Measured once, here, from casa's own database: every machine's use (claude_usage) against the weekly
 * readings (claude_ratelimits). Until 2026-12-28 each runner measured from its OWN sessions only, while the
 * weekly use rises from every machine's, so each got a different, wrong answer. Those values are ignored.
 *
 * Each INTERVAL is a stretch of one week in which the use rose by MIN_RISE. In it
 *     rise x (the account's week)  =  sum over model generations of  charge x weighted units spent
 * `Weighted units` are tokens x list price; what a generation really charges against the limit is not
 * published and differs (5.6 about 0.55 of its list price, 5.5 as listed), so it is fitted along with the
 * weeks. Without it, accounts running different models cannot be compared.
 *
 * Accounts WITHOUT a 5-hour window are the same plan (Devon, 2026-12-28): they share one value.
 */
import { weighted, weightFor, DEFAULT_WEIGHTS, type Weight } from './usage.js';

const H = 3_600_000;
/** How far back it measures. */
export const MEASURE_MS = 14 * 24 * H;
/** Readings are whole percents: a smaller rise is mostly rounding. */
export const MIN_RISE = 0.05;
/** An interval longer than this says little about whose use moved it. */
export const MAX_SPAN_MS = 24 * H;
/** Fewer intervals than this for a week, or intervals further off the fit than this (median), is no measurement. */
export const MIN_INTERVALS = 8;
export const MAX_MISFIT = 0.25;

/** The fallback, relative: measured 1 : 1.89 : 2.01 (Dec 1-16) and 1 : 1.99 : 1.94 (Dec 14-28), confirmed by Devon. */
export const DEFAULT_WINDOWED = 1;
export const DEFAULT_WINDOWLESS = 2;

/** `estimated`: at least one value is the fallback, not measured or set. */
export interface Allowances { weights: Record<string, number>; estimated: boolean }
export interface Reading7 { ts: number; seven_day_util: number | null; seven_day_resets: number | null }
/** Tokens of one model on one account within the minute starting at `ts`. */
export interface Spent { ts: number; model: string; input: number; output: number; cache_read: number; cache_write: number; cw_1h: number | null; cw_5m: number | null }
/** `windowless`: known to have no 5-hour window. */
export interface AllowanceAccount { name: string; windowless: boolean }
interface Interval { group: string; rise: number; units: Record<string, number> }

/** "claude-opus-5-6" -> "5-6". A model casa has no weight for is a generation of its own. */
function unitsOf(s: Spent, table: readonly Weight[]): { gen: string; wu: number } {
  const w = weightFor(s.model, table);
  return { gen: w ? /\d+(-\d+)*$/.exec(w.model)?.[0] ?? w.model : s.model, wu: weighted(s, w ?? DEFAULT_WEIGHTS[0]!).total };
}

/** One account's intervals; readings and use oldest first. The highest reading of any machine counts, so one that lags adds nothing. */
export function intervalsOf(group: string, readings: Reading7[], spent: Spent[], table: readonly Weight[]): Interval[] {
  const out: Interval[] = [];
  let k = 0; let units: Record<string, number> = {};
  let week = 0; let top = 0; let from: { ts: number; u: number } | null = null;
  for (const r of readings) {
    const u = r.seven_day_util; const resets = r.seven_day_resets;
    if (u == null || resets == null) continue;
    for (; k < spent.length && spent[k]!.ts + 60_000 <= r.ts; k++) {
      const { gen, wu } = unitsOf(spent[k]!, table);
      units[gen] = (units[gen] ?? 0) + wu;
    }
    if (from && resets < week - 300) continue;                                       // a late reading of the week before
    if (!from || resets > week + 300) { week = resets; top = u; from = { ts: r.ts, u }; units = {}; continue; }
    week = Math.max(week, resets);
    if (u <= top) continue;
    top = u;
    const rise = u - from.u;
    const long = r.ts - from.ts > MAX_SPAN_MS;
    if (!long && rise < MIN_RISE - 1e-9) continue;
    if (!long) out.push({ group, rise, units });
    from = { ts: r.ts, u }; units = {};
  }
  return out;
}

/** A x = b by Gauss-Jordan with pivoting; null when singular. */
function solve(A: number[][], b: number[]): number[] | null {
  const n = b.length;
  const M = A.map((r, i) => [...r, b[i]!]);
  for (let i = 0; i < n; i++) {
    let p = i;
    for (let j = i + 1; j < n; j++) if (Math.abs(M[j]![i]!) > Math.abs(M[p]![i]!)) p = j;
    if (Math.abs(M[p]![i]!) < 1e-9) return null;
    [M[i], M[p]] = [M[p]!, M[i]!];
    for (let j = 0; j < n; j++) {
      if (j === i) continue;
      const f = M[j]![i]! / M[i]![i]!;
      for (let c = i; c <= n; c++) M[j]![c]! -= f * M[i]![c]!;
    }
  }
  return M.map((r, i) => r[n]! / r[i]!);
}

const median = (xs: number[]): number => [...xs].sort((a, b) => a - b)[xs.length >> 1] ?? Infinity;

/**
 * The week of each group in units of the most used generation, and each generation's charge relative to it.
 * Reweighted least squares, so an odd interval (use casa never saw) counts little; a generation with little
 * use stays near its list price. Groups with too few intervals are left out; null when nothing fits.
 */
export function fitWeeks(all: Interval[]): { weeks: Record<string, number>; charge: Record<string, number>; misfit: number } | null {
  const count = (g: string) => all.filter((x) => x.group === g).length;
  const list = all.filter((x) => count(x.group) >= MIN_INTERVALS);
  const groups = [...new Set(list.map((x) => x.group))];
  const total: Record<string, number> = {};
  for (const x of list) for (const [g, wu] of Object.entries(x.units)) total[g] = (total[g] ?? 0) + wu;
  const gens = Object.keys(total).filter((g) => total[g]! > 0).sort((a, b) => total[b]! - total[a]!);
  const base = gens.shift();
  if (!base) return null;
  const X = list.map((x) => [...groups.map((g) => (g === x.group ? x.rise : 0)), ...gens.map((g) => -(x.units[g] ?? 0))]);
  const y = list.map((x) => x.units[base] ?? 0);
  const size = Object.values(total).reduce((a, b) => a + b, 0) / list.length;
  const n = groups.length + gens.length;
  let w = list.map(() => 1); let s: number[] = []; let off: number[] = [];
  for (let round = 0; round < 40; round++) {
    const A = Array.from({ length: n }, (_, i) => Array.from({ length: n }, (_, j) => X.reduce((q, r, k) => q + w[k]! * r[i]! * r[j]!, 0)));
    const b = Array.from({ length: n }, (_, i) => X.reduce((q, r, k) => q + w[k]! * r[i]! * y[k]!, 0));
    for (let i = groups.length; i < n; i++) { A[i]![i]! += size * size; b[i]! += size * size; }   // charge = 1, worth one interval
    const got = solve(A, b);
    if (!got || !got.every((v) => Number.isFinite(v) && v > 0)) return null;
    s = got;
    off = X.map((r, k) => Math.abs(y[k]! - r.reduce((q, v, i) => q + v * s[i]!, 0)) / (list[k]!.rise * s[groups.indexOf(list[k]!.group)]!));
    w = off.map((e) => 1 / Math.max(0.05, e));
  }
  return {
    weeks: Object.fromEntries(groups.map((g, i) => [g, s[i]!])),
    charge: { [base]: 1, ...Object.fromEntries(gens.map((g, i) => [g, s[groups.length + i]!])) },
    misfit: median(off),
  };
}

const SHARED = '(no 5-hour window)';

/**
 * Every account's allowance: Devon's override (`set`), else measured, else the fallback. Relative to the first
 * account that has a 5-hour window (work). `readings` and `spent` cover MEASURE_MS, oldest first.
 */
export function measureAllowances(accounts: AllowanceAccount[], readings: (name: string) => Reading7[], spent: (name: string) => Spent[],
  table: readonly Weight[] = DEFAULT_WEIGHTS, set: Record<string, number> = {}): Allowances {
  const groupOf = (a: AllowanceAccount) => (a.windowless ? SHARED : a.name);
  const ref = accounts.find((a) => !a.windowless);
  const fit = ref ? fitWeeks(accounts.flatMap((a) => intervalsOf(groupOf(a), readings(a.name), spent(a.name), table))) : null;
  const unit = fit && fit.misfit <= MAX_MISFIT ? fit.weeks[groupOf(ref!)] : undefined;
  const weights: Record<string, number> = {};
  let estimated = false;
  for (const a of accounts) {
    const week = unit ? fit!.weeks[groupOf(a)] : undefined;
    if (set[a.name] != null) weights[a.name] = set[a.name]!;
    else if (week != null) weights[a.name] = Math.round((week / unit!) * 100) / 100;
    else { weights[a.name] = a.windowless ? DEFAULT_WINDOWLESS : DEFAULT_WINDOWED; estimated = true; }
  }
  return { weights, estimated };
}

/** Devon's override, CASA_CLAUDE_ALLOWANCE in casa's environment: "work=1,stavro=2,personal=2" (any subset; relative to work). */
export function allowanceOverride(raw: string | undefined, log: (m: string) => void = () => {}): Record<string, number> {
  const out: Record<string, number> = {};
  for (const part of (raw ?? '').split(',').map((x) => x.trim()).filter(Boolean)) {
    const [name, v] = part.split('=').map((x) => x.trim());
    const n = Number(v);
    if (name && v && n >= 0.01 && n <= 100) out[name] = n;
    else log(`claude: CASA_CLAUDE_ALLOWANCE part "${part}" ignored (want name=number, 0.01-100)`);
  }
  return out;
}
