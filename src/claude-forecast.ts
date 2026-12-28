/*
 * The ONE usage warning: will all Claude accounts TOGETHER run out of room?
 *
 * casa works it out itself, from every runner's readings (src/account-view.ts, claude_ratelimits), so
 * there is one answer whatever the number and versions of the runners. (Until 2026-12-28 each runner
 * sent its own forecast and casa pushed one alert per runner; a runner's `forecast` is now ignored.)
 *
 * An account is one of:
 *   ok       a current reading, and a machine that can use it: its remaining week counts;
 *   out      no connected machine can use it (no token, bad token, fault): counts for nothing;
 *   unknown  no current reading, or no machine connected: never counted as spare capacity, but never
 *            the reason for an alert either.
 * It warns when no account has room now, or when the demand of the last 72 h outruns what is left within
 * HORIZON_MS, resets included; and only if that holds even when every unknown account has the most it
 * could have. One full account with room elsewhere is therefore never a warning.
 */
import type { AccountView } from './account-view.js';

const H = 3_600_000;
const WEEK_MS = 7 * 24 * H;
/** Demand is what all accounts burned over this long; under MIN_SPAN_MS of history there is no demand figure. */
export const RATE_MS = 72 * H;
export const MIN_SPAN_MS = 24 * H;
/** How far ahead it looks. */
export const HORIZON_MS = 72 * H;
/** The runner's ceilings (runner/src/accounts.mjs WEEK_CEILING, FIVE_HOUR_CEILING): no new session above them. */
export const WEEK_CEILING = 0.97;
export const FIVE_HOUR_CEILING = 0.92;
/** The most of its week an account with a 5-hour window can burn per hour (a full window is about 10% of a week). */
export const WINDOWED_PER_H = 0.02;
/** Going short by this many hours of demand inside the horizon is a warning; less is a blip. */
export const SHORT_H = 6;
/** The warning must hold this long before a push, and pushes are at least this far apart. */
export const HOLD_MS = 10 * 60_000;
export const PUSH_GAP_MS = 12 * H;
/** An unread account is named on the card once its last reading is this old (younger: the card shows its age). */
const NAMED_MS = 12 * H;

/** One account as the walk sees it. `left`: share of its week under the ceiling. `rate`: work-weeks burned per hour. */
export interface Capacity { name: string; allowance: number; left: number; resets: number | null; windowed: boolean; rate: number; blockedUntil?: number | null }
export interface Walk { warn: boolean; why: 'now' | 'demand' | null; at: number | null; relief: { name: string; at: number } | null }

/** Demand against capacity, hour by hour, using the week that resets soonest first. Pure. */
export function walk(list: Capacity[], now: number): Walk {
  const none: Walk = { warn: false, why: null, at: null, relief: null };
  if (!list.length) return none;
  const A = list.map((a) => ({ ...a, left: Math.max(0, a.left) * a.allowance, resets: a.resets ?? Infinity }));
  const blocked = (a: Capacity, t: number) => a.blockedUntil != null && a.blockedUntil > t;
  /** The first account to have room again after `t`. */
  const relief = (t: number) => list.filter((a) => a.allowance > 0).map((a) => ({ name: a.name, at: a.left > 0 && a.blockedUntil ? a.blockedUntil : Math.max(a.resets ?? 0, a.blockedUntil ?? 0) }))
    .filter((r) => r.at > t).sort((x, y) => x.at - y.at)[0] ?? null;
  if (A.every((a) => a.left <= 0 || blocked(a, now))) return { warn: true, why: 'now', at: now, relief: relief(now) };
  const demand = list.reduce((s, a) => s + a.rate, 0);
  if (!(demand > 0)) return none;
  let short = 0; let first: number | null = null;
  for (let t = now; t < now + HORIZON_MS; t += H) {
    for (const a of A) if (a.resets <= t) { a.left = WEEK_CEILING * a.allowance; a.resets += WEEK_MS; }
    let need = demand;
    for (const a of [...A].sort((x, y) => x.resets - y.resets)) {
      if (blocked(a, t)) continue;
      const use = Math.min(need, a.left, a.windowed ? WINDOWED_PER_H * a.allowance : Infinity);
      a.left -= use; need -= use;
    }
    if (need > demand * 1e-6) { first ??= t; short += need / demand; }
  }
  return short >= SHORT_H ? { warn: true, why: 'demand', at: first, relief: relief(first!) } : none;
}

export interface WeekSnap { ts: number; seven_day_util: number | null; seven_day_resets: number | null }

/**
 * Share of its week an account burned in `snaps` (oldest first): only rises over the highest value seen
 * in the same week, so machines reporting out of step count nothing twice; a new week starts from 0.
 */
export function burned(snaps: WeekSnap[]): number {
  let sum = 0; let top: number | null = null; let week = 0;
  for (const s of snaps) {
    const u = s.seven_day_util; const r = s.seven_day_resets;
    if (u == null || r == null || !Number.isFinite(u) || !Number.isFinite(r)) continue;
    if (top != null && r < week - 300) continue;                       // a late reading of the week before
    if (top != null && r > week + 300) top = 0;                        // a new week
    if (top != null && u > top) sum += u - top;
    top = Math.max(top ?? u, u); week = Math.max(week, r);
  }
  return sum;
}

export interface Forecast {
  warn: boolean; why: 'now' | 'demand' | null; text: string | null;
  runs_out_at: number | null; relief: { name: string; at: number } | null;
  /** Accounts left out of the sum, each with the reason (shown on the pace card). */
  uncounted: { name: string; why: string }[];
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** `accounts` from accountsView(); `snaps(name)` the stored readings of the last RATE_MS; `weights` allowances (work = 1). */
export function capacityForecast(accounts: AccountView[], snaps: (name: string) => WeekSnap[], weights: Record<string, number>, now: number): Forecast {
  const uncounted: Forecast['uncounted'] = [];
  const out = new Set<string>();
  const rows = new Map(accounts.map((a) => [a.name, snaps(a.name)]));
  const firstTs = Math.min(...[...rows.values()].flatMap((r) => (r.length ? [r[0]!.ts] : [])));
  const span = now - firstTs;
  const list = accounts.map((a): Capacity => {
    const allowance = weights[a.name] ?? 1;
    const rate = span >= MIN_SPAN_MS ? (burned(rows.get(a.name)!) * allowance) / (span / H) : 0;
    const base = { name: a.name, allowance, windowed: !!a.limits?.five_hour && !(a.limits.five_hour as { absent?: true }).absent, rate };
    const on = a.machines.filter((m) => m.online);
    // A failed usage check says nothing about the account: unknown, not out.
    const failed = (m: (typeof on)[number]) => m.fault?.code === 'probe_failed';
    const usable = on.filter((m) => (!m.fault || failed(m)) && !m.runner_fault && (m.token_state == null || m.token_state === 'ok'));
    if (on.length && !usable.length) {
      const m = on.find((x) => x.fault) ?? on.find((x) => x.runner_fault) ?? on[0]!;
      const f = m.fault ?? m.runner_fault;
      uncounted.push({ name: a.name, why: f ? f.detail || f.code : on.every((x) => x.token_state === 'missing') ? 'no token on any connected machine' : `token ${m.token ?? 'not usable'}` });
      out.add(a.name);
      return { ...base, left: 0, resets: null };
    }
    const w = a.limits?.seven_day;
    const resets = w?.resets != null ? w.resets * 1000 : null;
    const read = w?.util != null && resets != null && resets > now;
    // Use only rises within a week: an old reading of the running week is the LEAST used, so this is the MOST left.
    const left = read ? WEEK_CEILING - w!.util! : WEEK_CEILING;
    if (!read) uncounted.push({ name: a.name, why: a.as_of == null ? 'no reading yet' : 'its week reset, no reading since' });
    else if (usable.length && usable.every(failed)) uncounted.push({ name: a.name, why: usable[0]!.fault!.detail });
    else if (left > 0 && now - a.as_of! > NAMED_MS) uncounted.push({ name: a.name, why: `last read ${Math.round((now - a.as_of!) / H)} h ago` });
    const f5 = a.limits?.five_hour;
    const full5 = f5?.util != null && f5.resets != null && f5.util >= FIVE_HOUR_CEILING ? f5.resets * 1000 : 0;
    const refused = Math.max(0, ...usable.map((m) => m.limit?.until ?? 0));   // a machine's turn was refused there
    const until = Math.max(full5, refused);
    return { ...base, left, resets: read ? resets : null, blockedUntil: until > now ? until : null };
  });
  const w = walk(list, now);
  const faults = accounts.filter((a) => out.has(a.name)).map((a) => `${cap(a.name)}: ${uncounted.find((u) => u.name === a.name)!.why}`);
  const text = !w.warn ? null : [
    w.why === 'now' ? 'No Claude account has room now.' : `At the pace of the last days, all accounts together run out ${untilWords(w.at, now)}.`,
    w.relief ? `${cap(w.relief.name)} has room again ${untilWords(w.relief.at, now)}.` : null,
    faults.length ? `Not usable: ${faults.join('; ').slice(0, 200)}.` : null,
  ].filter(Boolean).join(' ');
  return { warn: w.warn, why: w.why, text, runs_out_at: w.at, relief: w.relief, uncounted };
}

/** "in ~3 days" / "in ~10 hours" / "now" for the time until `at`. */
export function untilWords(at: number | null, now: number): string {
  if (at == null || at <= now) return 'now';
  const h = (at - now) / H;
  if (h < 36) return `in ~${Math.max(1, Math.round(h))} ${Math.round(h) <= 1 ? 'hour' : 'hours'}`;
  return `in ~${Math.round(h / 24)} days`;
}
