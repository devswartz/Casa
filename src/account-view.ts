/*
 * The Claude list header's view of each SUBSCRIPTION, not each machine.
 *
 * Since runners can hold several accounts (runner/src/accounts.mjs), a
 * machine's usage is not one thing: CT105 carries work and personal, the
 * Work PC work alone. The header shows one chip per account. Its windows come
 * from the freshest reading of that account across EVERY runner that uses it:
 * the stored claude_ratelimits snapshots (keyed by account, written by any
 * runner) plus each runner's latest in-memory reading, newest wins.
 *
 * A reading older than ACCOUNT_STALE_MS is marked stale, never passed off as
 * current; no reading at all is `as_of: null`, never a zero.
 */
import { windowsOf, DEFAULT_SETTINGS, type SnapRow, type UsageSettings } from './usage.js';

/** Older than this, an account's numbers are marked stale (the runner freshens at 30 min). */
export const ACCOUNT_STALE_MS = 30 * 60_000;

type Win = { utilization?: number | null; resetsAt?: number | null } | undefined;
export interface Reading { windows: Record<string, Win>; at: number }

/** The parts of runnerList()'s rows this view reads. */
export interface RunnerLike {
  id: string; machine: string | null; online: boolean;
  fault: { code: string; detail: string } | null;
  features?: string[]; worker_account?: string; routing?: Routing | null;
  accounts: { name: string; token: string | null; token_state?: 'ok' | 'missing' | 'bad' | null; checked: boolean | null; fault: { code: string; detail: string; at: number } | null; limit?: { window: string; until: number } | null; usage: Reading | null }[];
}

export type SnapWithRunner = SnapRow & { runner?: string | null };

/**
 * What a runner's router sees now (runner/src/accounts.mjs AccountBook.routing): the account a new session would start on and each account's pace in plain
 * words (and the demand level, from an older runner). Read-only numbers for the Usage and Machines cards; no warnings. An
 * older runner sends none: null, and nothing is shown.
 */
export type PaceWord = 'on pace' | 'ahead' | 'behind';
export type DemandLevel = 'light' | 'medium' | 'heavy';
/** `next`: the account a new session would start on there now; null when none can, or an older runner. */
export interface Routing { level: DemandLevel | null; next: string | null; accounts: { name: string; pace: number; word: PaceWord; busy: number }[] }

const PACE_WORDS: readonly string[] = ['on pace', 'ahead', 'behind'];
const LEVELS: readonly string[] = ['light', 'medium', 'heavy'];
/** A runner's `routing`, checked; null when absent or malformed (never a guess). */
export function routingOf(x: any, names: readonly string[]): Routing | null {
  if (!x || typeof x !== 'object' || !Array.isArray(x.accounts)) return null;
  const level = LEVELS.includes(x.level) ? (x.level as DemandLevel) : null;
  const accounts = x.accounts
    .filter((a: any) => a && names.includes(String(a.name)) && PACE_WORDS.includes(a.word) && Number.isFinite(a.pace))
    .map((a: any) => ({ name: String(a.name), pace: Math.round(Number(a.pace) * 100) / 100, word: a.word as PaceWord, busy: Number.isFinite(a.busy) ? Math.max(0, Math.round(a.busy)) : 0 }));
  return { level, next: names.includes(x.next) ? String(x.next) : null, accounts };
}

const WEEK_MS = 7 * 86_400_000;
/** Same arithmetic and words as runner/src/accounts.mjs paceOf/paceWord (floor 1/28 of a week, "on pace" within 0.15 of 1). */
export function paceOfWeek(w: { util: number | null; resets: number | null } | null | undefined, now: number): { word: PaceWord; pace: number } | null {
  if (!w || w.util == null || w.resets == null || !Number.isFinite(w.util) || w.resets * 1000 <= now) return null;
  const elapsed = Math.min(1, Math.max(0, 1 - (w.resets * 1000 - now) / WEEK_MS));
  const pace = Math.round((w.util / Math.max(elapsed, 1 / 28)) * 100) / 100;
  return { pace, word: pace > 1.15 ? 'ahead' : pace < 0.85 ? 'behind' : 'on pace' };
}

const toRow = (u: Reading, runner: string): SnapWithRunner => ({
  ts: u.at, runner,
  five_hour_util: u.windows?.five_hour?.utilization ?? null, five_hour_resets: u.windows?.five_hour?.resetsAt ?? null,
  seven_day_util: u.windows?.seven_day?.utilization ?? null, seven_day_resets: u.windows?.seven_day?.resetsAt ?? null,
});

/**
 * One entry per account any runner is configured for, sorted by name.
 * `snaps(account)` is that account's stored history, oldest first.
 */
export function accountsView(runners: RunnerLike[], snaps: (account: string) => SnapWithRunner[], now = Date.now(),
  settings: Pick<UsageSettings, 'pace_floor_pct' | 'pace_red_pct'> = DEFAULT_SETTINGS) {
  const names = [...new Set(runners.flatMap((r) => r.accounts.map((a) => a.name)))].sort();
  return names.map((name) => {
    const rows = [...snaps(name)];
    const stored = rows.reduce((m, x) => Math.max(m, x.ts), 0);
    // A runner's own reading that casa has not stored yet (an `accounts`
    // frame is not persisted) still counts: newest wins.
    for (const r of runners) {
      const u = r.accounts.find((a) => a.name === name)?.usage;
      if (u?.windows && Number.isFinite(u.at) && u.at > stored) rows.push(toRow(u, r.id));
    }
    rows.sort((a, b) => a.ts - b.ts);
    const newest = rows.at(-1) ?? null;
    const limits = windowsOf(rows, now, settings);
    const as_of = newest?.ts ?? null;
    const using = runners.filter((r) => r.accounts.some((a) => a.name === name));
    const machines = using.map((r) => {
      const a = r.accounts.find((x) => x.name === name)!;
      return {
        runner: r.id, machine: r.machine ?? r.id, online: r.online,
        token: a.token, token_state: a.token_state ?? null, checked: a.checked, fault: a.fault, limit: a.limit ?? null, runner_fault: r.fault,
        // Where this machine sends NEW sessions (auto = by availability, or Devon's pin); only meaningful with several accounts.
        multi: r.accounts.length > 1, worker_account: r.worker_account ?? 'auto',
      };
    });
    const problems: string[] = [];
    for (const m of machines) {
      // No token on this PC is not a problem: that account is just unavailable there.
      if (m.token && m.token !== 'ok' && m.token_state !== 'missing') problems.push(`${m.machine}: token ${m.token}`);
      if (m.fault) problems.push(`${m.machine}: ${m.fault.code}: ${m.fault.detail}`);
      if (m.runner_fault) problems.push(`${m.machine}: ${m.runner_fault.code}: ${m.runner_fault.detail}`);
    }
    // Its pace for its own week, from the SAME 7-day reading the card shows (not a runner's routing
    // snapshot: that is computed from the runner's own, possibly older, reading, so ct105 and the Work PC
    // sent Personal x0.08 and x0.15 for one 13% reading that is really x0.22).
    const pace = paceOfWeek(limits.seven_day, now);
    return {
      name, limits, as_of,
      pace,
      from: newest ? (using.find((r) => r.id === newest.runner)?.machine ?? newest.runner ?? null) : null,
      stale: as_of == null || now - as_of > ACCOUNT_STALE_MS,
      online: machines.some((m) => m.online),
      machines, problems,
    };
  });
}
export type AccountView = ReturnType<typeof accountsView>[number];

/** A runner's accounts as words ("work or personal"): it picks one per session by availability. */
export const accountWords = (r: { accounts: { name: string }[] } | null | undefined): string => (r?.accounts ?? []).map((a) => a.name).join(' or ');

/** Whether a move from `src` to `dst` may land on another account: `dst` shares none of `src`'s. */
export const otherAccount = (src: { accounts: { name: string }[] } | null | undefined, dst: { accounts: { name: string }[] }): boolean =>
  !dst.accounts.some((a) => (src?.accounts ?? []).some((b) => b.name === a.name));
