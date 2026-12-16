/*
 * One combined weekly pace for all Claude accounts: "ramp up, on pace or ease off".
 *
 * Each account is judged against ITS OWN week: the share of the way from its
 * week start to its target (reset minus TARGET_LEAD_H, we aim to run dry a day
 * before each reset) it should have used by now. The accounts are then combined
 * weighted by allowance (work 1, stavro 2, personal 2 work-weeks, measured ~1:2:2; the runner does
 * not send them, so casa uses these fallback defaults and labels the result "estimated"). An account that resets soon with unused allowance is named
 * ("use it now") and is never averaged away. The forecast's warning comes
 * from the runner as is. An account with no fresh reading makes the verdict
 * "no data": never a guess.
 */
import type { AccountView } from './account-view.js';
import type { Forecast } from './claude-forecast.js';

export const WEEK_MS = 7 * 86_400_000;
export const TARGET_LEAD_MS = 24 * 3_600_000;
export const PACE_BAND = 0.08;
/** Fallback allowances (work-weeks), measured ~1:2:2 (1:1.89:2.01). Used only when the runner sends none; then "estimated". */
export const ALLOWANCE_DEFAULT: Record<string, number> = { work: 1, stavro: 2, personal: 2 };
/** A weekly reading at/above this cannot fall before its reset, so it stays valid until then. */
export const FULL_UTIL = 0.97;
/** An old reading from the current week window still counts for the verdict while younger than this. */
export const OLD_OK_MS = 12 * 3_600_000;
const SOON_MS = 2 * 86_400_000;
const SOON_UNUSED = 0.15;

export interface Allowances { weights: Record<string, number>; estimated: boolean }

/**
 * The runner's measured `accounts.allowances` (relative, work = 1), read defensively: either
 * { name: number | { value|allowance|weight, default?, samples? } } or an array of { name, ... }.
 * Any account without a measured number, or flagged default, makes the card say "estimated".
 * The first runner sending a usable one wins; none: the defaults, estimated.
 */
export function allowancesOf(xs: unknown[]): Allowances {
  for (const x of xs) {
    if (!x || typeof x !== 'object') continue;
    const entries: [string, any][] = Array.isArray(x) ? x.filter((e) => e && typeof e.name === 'string').map((e) => [e.name, e]) : Object.entries(x as object);
    const weights: Record<string, number> = {};
    let estimated = false;
    for (const [name, v] of entries) {
      const n = typeof v === 'number' ? v : v && typeof v === 'object' ? [v.value, v.allowance, v.weight, v.relative].find((y) => typeof y === 'number') : undefined;
      if (typeof n === 'number' && Number.isFinite(n) && n > 0) {
        weights[name] = n;
        if (v && typeof v === 'object' && (v.default === true || v.is_default === true || v.estimated === true)) estimated = true;
      }
    }
    if (Object.keys(weights).length) return { weights, estimated };
  }
  return { weights: ALLOWANCE_DEFAULT, estimated: true };
}

export interface PaceAccount {
  name: string; ok: boolean; why: string | null; weight: number;
  used: number | null; expected: number | null; gap: number | null;   // fractions of that account's week; gap = used - expected
  resets: number | null; full: boolean; age_ms: number | null; dry_by: number | null; word: 'ahead' | 'behind' | 'on pace' | null; use_now: boolean;
}
export interface PaceSummary {
  verdict: 'ramp' | 'ok' | 'ease' | 'nodata'; label: string; line: string;
  estimated: boolean; gap_pts: number | null; per_day_pts: number | null; forecast_warn: boolean; accounts: PaceAccount[];
}

const pct = (x: number) => Math.round(x * 100);
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const dayName = (t: number) => new Date(t).toLocaleString('en-US', { weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'America/New_York' }).replace(',', '');

/** One account against its own week and target. */
export function paceAccount(a: Pick<AccountView, 'name' | 'limits' | 'stale' | 'as_of'>, now: number, weights: Record<string, number> = ALLOWANCE_DEFAULT): PaceAccount {
  const w = a.limits?.seven_day;
  const weight = weights[a.name] ?? 1;
  const bad = (why: string): PaceAccount => ({ name: a.name, ok: false, why, weight, used: null, expected: null, gap: null, resets: null, full: false, age_ms: null, dry_by: null, word: null, use_now: false });
  if (a.as_of == null) return bad('no reading yet');
  const age = Math.max(0, now - a.as_of);
  if (!w || (w as any).absent || w.util == null || !Number.isFinite(w.util) || w.resets == null) return bad('no weekly reading');
  const resets = w.resets * 1000;
  if (resets <= now) return bad('week just reset, waiting for a reading');
  // Usage cannot fall before the reset: a full reading is as good as new until then. Any other old reading
  // from the current window is used (and labelled with its age) while under OLD_OK_MS.
  const full = w.util >= FULL_UTIL;
  if (a.stale && !full && age > OLD_OK_MS) return bad(`reading is ${Math.round(age / 3_600_000)}h old`);
  const target = resets - TARGET_LEAD_MS;
  const start = resets - WEEK_MS;
  const expected = Math.min(1, Math.max(0, (now - start) / (target - start)));
  const used = Math.min(1, Math.max(0, w.util));
  const gap = used - expected;
  const word = gap > PACE_BAND ? 'ahead' : gap < -PACE_BAND ? 'behind' : 'on pace';
  return { name: a.name, ok: true, why: null, weight, used, expected, gap, resets, full, age_ms: a.stale && !full ? age : null, dry_by: target, word, use_now: resets - now <= SOON_MS && 1 - used >= SOON_UNUSED };
}

export function paceSummary(accounts: Pick<AccountView, 'name' | 'limits' | 'stale' | 'as_of'>[], forecast: Forecast | null | undefined, now = Date.now(), al: Allowances = { weights: ALLOWANCE_DEFAULT, estimated: true }): PaceSummary {
  const rows = accounts.map((a) => paceAccount(a, now, al.weights));
  const nodata = (line: string): PaceSummary => ({ verdict: 'nodata', label: 'No data', line, estimated: al.estimated, gap_pts: null, per_day_pts: null, forecast_warn: false, accounts: rows });
  if (!rows.length) return nodata('No data: no Claude account has reported yet.');
  const missing = rows.filter((r) => !r.ok);
  if (missing.length) return nodata(`No data: ${missing.map((r) => `${cap(r.name)} (${r.why})`).join(', ')}.`);
  const total = rows.reduce((s, r) => s + r.weight, 0);
  const gap = rows.reduce((s, r) => s + r.weight * r.gap!, 0) / total;
  const warn = forecast?.warn === true;
  const verdict = gap < -PACE_BAND && !warn ? 'ramp' : gap > PACE_BAND || warn ? 'ease' : 'ok';
  const label = verdict === 'ramp' ? 'Ramp up' : verdict === 'ease' ? 'Ease off' : 'On pace';
  // Days left to the weighted target, for "room per day".
  const daysLeft = Math.max(1 / 24, rows.reduce((s, r) => s + r.weight * (r.dry_by! - now), 0) / total / 86_400_000);
  const perDay = gap < 0 ? Math.round((-gap * 100) / daysLeft) : null;
  const behind = rows.filter((r) => r.word === 'behind').sort((a, b) => a.gap! - b.gap!);
  const ahead = rows.filter((r) => r.word === 'ahead').sort((a, b) => b.gap! - a.gap!);
  const useNow = rows.filter((r) => r.use_now);
  const named = (r: PaceAccount) => `${cap(r.name)} ${r.word}${r.word === 'ahead' ? `, resets ${dayName(r.resets!)}` : ''}`;
  const parts: string[] = [];
  const g = Math.abs(Math.round(gap * 100));
  if (verdict === 'ramp') parts.push(`Behind pace by ${g}%: room to ramp up ~${perDay}% of the week's total per day`);
  else if (verdict === 'ease') parts.push(warn && gap <= PACE_BAND ? (forecast?.text ? 'Capacity warning: expect limits' : 'Capacity warning') : `Ahead of pace by ${g}%: ease off`);
  else parts.push('On pace');
  const who = [...ahead, ...behind].map(named);
  if (who.length) parts.push(who.join('; '));
  for (const r of useNow) parts.push(`${cap(r.name)} resets ${dayName(r.resets!)} with ${pct(1 - r.used!)}% unused: use it now`);
  return { verdict, label, line: parts.join('. '), estimated: al.estimated, gap_pts: Math.round(gap * 100), per_day_pts: perDay, forecast_warn: warn, accounts: rows };
}
