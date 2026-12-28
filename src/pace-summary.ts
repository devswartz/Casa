/*
 * One combined weekly pace for all Claude accounts: "ramp up, on pace or ease off".
 *
 * DEFINITIONS (the card shows exactly these):
 *  - an account's expected share = elapsed fraction of ITS week, measured to its target
 *    (reset minus TARGET_LEAD_MS: we aim to run dry a day before each reset);
 *  - PACE % = 100 * used / expected. 100 = exactly on pace, over = ahead (ease off), under =
 *    behind (ramp up). Early in a week (expected < MIN_EXPECTED) a ratio is meaningless:
 *    pace is null, shown as "–", and the word is "on pace";
 *  - combined pace = 100 * (weighted used) / (weighted expected), weights = allowances
 *    (work 1, stavro 2, personal 2, measured ~1:2:2; else these defaults, marked "estimated").
 *    THE headline number. Verdict from it ONLY: > 100+PACE_BAND ease, < 100-PACE_BAND ramp, else on pace;
 *  - bar width is proportional to the account's allowance (weight / max weight), the fill is
 *    the used share of that account's own allowance.
 *
 * NO CONTRADICTIONS (rule): the headline is about the TOTAL and nothing else changes it. The
 * capacity forecast is a separate chip (forecast_warn/forecast_text), never part of the verdict.
 * The card NEVER advises switching to or using an account: switching is automatic (the runner's
 * picker chooses an account for every new session). The one optional line, `status`,
 * only reports what casa is already doing: "New sessions going to Stavro (resets in 33h)". It is
 * the picker's own answer (`accounts.routing.next`, runner/src/accounts.mjs); the rules are not
 * repeated here. None (one account, a pin, an older runner, nothing usable): no line. `uncounted`
 * names the accounts the capacity forecast could not count, with the reason.
 * An account with no fresh reading makes the verdict "no data": never a guess.
 */
import type { AccountView } from './account-view.js';
import type { Forecast } from './claude-forecast.js';

export const WEEK_MS = 7 * 86_400_000;
export const TARGET_LEAD_MS = 24 * 3_600_000;
export const PACE_BAND = 0.08;   // pace within 100% +- 8 points counts as on pace
/** Below this expected share (early in a week) used/expected is noise: no ratio is shown. */
export const MIN_EXPECTED = 0.05;
/** Fallback allowances (work-weeks), measured ~1:2:2 (1:1.89:2.01). Used only when the runner sends none; then "estimated". */
export const ALLOWANCE_DEFAULT: Record<string, number> = { work: 1, stavro: 2, personal: 2 };
/** A weekly reading at/above this cannot fall before its reset, so it stays valid until then. */
export const FULL_UTIL = 0.97;
/** An old reading from the current week window still counts for the verdict while younger than this. */
export const OLD_OK_MS = 12 * 3_600_000;

export interface Allowances { weights: Record<string, number>; estimated: boolean }

/**
 * The runner's measured `accounts.allowances` (relative, work = 1), read defensively: either
 * { name: number | { value|allowance|weight, default?, samples? } } or an array of { name, ... }.
 * Any account without a measured number, or flagged default, makes the card say "estimated".
 * The first runner sending a usable one wins; none: the defaults, estimated.
 */
export function allowancesOf(xs: unknown[]): Allowances {
  for (const sent of xs) {
    // The runner's shape is { ref, accounts: [{ name, allowance, source }] }.
    const x: any = Array.isArray((sent as any)?.accounts) ? (sent as any).accounts : sent;
    if (!x || typeof x !== 'object') continue;
    const entries: [string, any][] = Array.isArray(x) ? x.filter((e) => e && typeof e.name === 'string').map((e) => [e.name, e]) : Object.entries(x as object);
    const weights: Record<string, number> = {};
    let estimated = false;
    for (const [name, v] of entries) {
      const n = typeof v === 'number' ? v : v && typeof v === 'object' ? [v.value, v.allowance, v.weight, v.relative].find((y) => typeof y === 'number') : undefined;
      if (typeof n === 'number' && Number.isFinite(n) && n > 0) {
        weights[name] = n;
        if (v && typeof v === 'object' && (v.default === true || v.is_default === true || v.estimated === true || v.source === 'default')) estimated = true;
      }
    }
    if (Object.keys(weights).length) return { weights, estimated };
  }
  return { weights: ALLOWANCE_DEFAULT, estimated: true };
}

export interface PaceAccount {
  name: string; ok: boolean; why: string | null; weight: number;
  used: number | null; expected: number | null; gap: number | null;   // fractions of that account's week; gap = used - expected
  pace_pct: number | null; width: number; resets: number | null; resets_in_h: number | null; full: boolean; age_ms: number | null; dry_by: number | null; word: 'ahead' | 'behind' | 'on pace' | null;
}
export interface PaceSummary {
  verdict: 'ramp' | 'ok' | 'ease' | 'nodata'; label: string;
  /** The one number: "112% of pace" (100% = exactly on pace). Null for no data. */
  detail: string | null;
  /** What casa is already doing, in a few words, only when true (see the rule above). Never advice. */
  status: string | null;
  /** Everything as one sentence (screen readers, tooltips). */
  line: string;
  estimated: boolean; pace_pct: number | null; used_pts: number | null; expected_pts: number | null;
  forecast_warn: boolean; forecast_text: string | null; uncounted: string | null; accounts: PaceAccount[];
}

const pct = (x: number) => Math.round(x * 100);
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const hoursLeft = (ms: number) => { const h = Math.max(0, ms / 3_600_000); return h < 36 ? `${Math.round(h)}h` : `${Math.round(h / 24)}d`; };

/** One account against its own week and target. */
export function paceAccount(a: Pick<AccountView, 'name' | 'limits' | 'stale' | 'as_of'>, now: number, weights: Record<string, number> = ALLOWANCE_DEFAULT): PaceAccount {
  const w = a.limits?.seven_day;
  const weight = weights[a.name] ?? 1;
  const bad = (why: string): PaceAccount => ({ name: a.name, ok: false, why, weight, used: null, expected: null, gap: null, pace_pct: null, width: 0, resets: null, resets_in_h: null, full: false, age_ms: null, dry_by: null, word: null });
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
  const pace = expected < MIN_EXPECTED ? null : used / expected;
  const word = pace === null ? 'on pace' : pace > 1 + PACE_BAND ? 'ahead' : pace < 1 - PACE_BAND ? 'behind' : 'on pace';
  return { name: a.name, ok: true, why: null, weight, used, expected, gap, pace_pct: pace === null ? null : Math.round(pace * 100), width: 0, resets, resets_in_h: Math.round((resets - now) / 3_600_000), full, age_ms: a.stale && !full ? age : null, dry_by: target, word };
}

/** "New sessions going to Stavro (resets in 33h)": the runner's own answer (`routing.next`); null without one. */
export function goingTo(routing: unknown, rows: PaceAccount[], now: number): string | null {
  const next = (routing as { next?: unknown } | null)?.next;
  const row = rows.find((r) => r.name === next);
  if (!row || row.resets == null) return null;
  return `New sessions going to ${cap(row.name)} (resets in ${hoursLeft(row.resets - now)})`;
}

export function paceSummary(accounts: Pick<AccountView, 'name' | 'limits' | 'stale' | 'as_of'>[], forecast: Forecast | null | undefined, now = Date.now(), al: Allowances = { weights: ALLOWANCE_DEFAULT, estimated: true }, routing: unknown = null): PaceSummary {
  const rows = accounts.map((a) => paceAccount(a, now, al.weights));
  const warn = forecast?.warn === true;
  const capacity = (skip: string[] = []) => {
    const u = (forecast?.uncounted ?? []).filter((x) => !skip.includes(x.name));
    return { forecast_warn: warn, forecast_text: warn ? forecast?.text ?? null : null, uncounted: u.length ? `Not counted: ${u.map((x) => `${cap(x.name)} (${x.why})`).join(', ')}` : null };
  };
  const nodata = (line: string, named: string[] = []): PaceSummary => ({ verdict: 'nodata', label: 'No data', detail: null, status: null, line, estimated: al.estimated, pace_pct: null, used_pts: null, expected_pts: null, ...capacity(named), accounts: rows });
  if (!rows.length) return nodata('No data: no Claude account has reported yet.');
  const missing = rows.filter((r) => !r.ok);
  if (missing.length) return nodata(`No data: ${missing.map((r) => `${cap(r.name)} (${r.why})`).join(', ')}.`, missing.map((r) => r.name));
  const total = rows.reduce((s, r) => s + r.weight, 0);
  const used = rows.reduce((s, r) => s + r.weight * r.used!, 0) / total;
  const expected = rows.reduce((s, r) => s + r.weight * r.expected!, 0) / total;
  const ratio = expected < MIN_EXPECTED ? null : used / expected;
  const pts = ratio === null ? null : Math.round(ratio * 100);
  const verdict = ratio === null ? 'ok' : ratio < 1 - PACE_BAND ? 'ramp' : ratio > 1 + PACE_BAND ? 'ease' : 'ok';
  const label = verdict === 'ramp' ? 'Ramp up' : verdict === 'ease' ? 'Ease off' : 'On pace';
  const detail = pts === null ? 'too early to tell' : `${pts}% of pace`;
  const maxW = Math.max(...rows.map((r) => r.weight));
  for (const r of rows) r.width = r.weight / maxW;
  const status = goingTo(routing, rows, now);
  return { verdict, label, detail, status, line: [`${label}: ${detail}`, status].filter(Boolean).join('. '), estimated: al.estimated, pace_pct: pts, used_pts: pct(used), expected_pts: pct(expected), ...capacity(), accounts: rows };
}
