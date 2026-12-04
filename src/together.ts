/**
 * TOGETHER / APART (B7): how much of the week two people spent together, and
 * the "couple marker" when both are within ~100 m right now.
 *
 * DERIVED ON READ from the tracks both already share; nothing is stored. Pure:
 * no clock, no database, no People.
 *
 * Rules:
 *  - TOGETHER at an instant = both have a usable position and are either at
 *    the same SAVED place or within `togetherM` of each other.
 *  - A position is the newest fix at or before the instant, believed for
 *    `freshMs` anywhere, or for `heldMaxMs` if it sits in a saved place (a
 *    phone at rest sends nothing; the place bridges the silence, the same rule
 *    as People's HELD). Beyond that, or coarser than `maxAccuracyM`, there is
 *    NO position and the instant is neither together nor apart: it is not
 *    counted at all. Unknown never becomes "together".
 *  - PAUSE respected: an instant inside EITHER person's pause window is
 *    skipped, so paused time is excluded from every figure (as in the recap).
 *  - An EVENING OUT TOGETHER is a run of together-and-not-at-Home time that
 *    spends at least `eveningMinMs` between `eveningFrom` and midnight local,
 *    counted once per local day.
 */
import { FUTURE_TOLERANCE_MS, haversineM, resolvePlace, type Place, type TrackPoint } from './people.js';

const MIN = 60_000;
const HOUR = 3_600_000;
const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);

export interface TogetherCfg {
  togetherM: number;
  stepMs: number;
  freshMs: number;
  heldMaxMs: number;
  maxAccuracyM: number;
  /** Minutes after local midnight when an evening starts (17:00). */
  eveningFrom: number;
  eveningMinMs: number;
}
export const TOGETHER_DEFAULTS: TogetherCfg = {
  togetherM: 100, stepMs: 5 * MIN, freshMs: 15 * MIN, heldMaxMs: 12 * HOUR, maxAccuracyM: 250, eveningFrom: 17 * 60, eveningMinMs: 45 * MIN,
};

export interface TogetherWeek {
  /** Instants both were known and together, in hours. */
  together_h: number;
  /** ...of which both at Home. */
  home_h: number;
  /** ...of which away from Home. */
  out_h: number;
  /** Local evenings with at least `eveningMinMs` out together. */
  evenings_out: number;
  /** Hours in the window with BOTH positions known and neither person paused: what the figures are out of. */
  known_h: number;
}

interface Pos { lat: number; lon: number; place_id: string | null }

/** Where this person is believed to be at `t`, or null. `fixes` sorted by ts. */
export function positionAt(fixes: readonly TrackPoint[], t: number, places: readonly Place[], cfg: TogetherCfg = TOGETHER_DEFAULTS): Pos | null {
  let lo = 0; let hi = fixes.length - 1; let at = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (fixes[mid]!.ts <= t) { at = mid; lo = mid + 1; } else hi = mid - 1;
  }
  // Skip back over unusable fixes (too coarse) to the newest good one.
  while (at >= 0 && !(finite(fixes[at]!.lat) && finite(fixes[at]!.lon) && (!finite(fixes[at]!.accuracy) || fixes[at]!.accuracy! <= cfg.maxAccuracyM))) at--;
  if (at < 0) return null;
  const f = fixes[at]!;
  const age = t - f.ts;
  const pl = resolvePlace(places as Place[], f.lat, f.lon);
  if (pl && age <= cfg.heldMaxMs) return { lat: pl.lat, lon: pl.lon, place_id: pl.id };
  if (age <= cfg.freshMs) return { lat: f.lat, lon: f.lon, place_id: null };
  return null;
}

const together = (a: Pos, b: Pos, cfg: TogetherCfg): boolean =>
  (a.place_id !== null && a.place_id === b.place_id) || haversineM(a.lat, a.lon, b.lat, b.lon) <= cfg.togetherM;

const inWindow = (t: number, windows: ReadonlyArray<readonly [number, number]>): boolean => windows.some(([a, b]) => t >= a && t < b);

export interface TogetherIn {
  a: readonly TrackPoint[];
  b: readonly TrackPoint[];
  /** Pause windows of each, clipped or not. */
  pausesA?: ReadonlyArray<readonly [number, number]>;
  pausesB?: ReadonlyArray<readonly [number, number]>;
  from: number;
  to: number;
  places: readonly Place[];
  homeId: string | null;
  tz: string;
  cfg?: Partial<TogetherCfg>;
}

/** The week's time together. Pure. */
export function togetherWeek(i: TogetherIn): TogetherWeek {
  const cfg = { ...TOGETHER_DEFAULTS, ...(i.cfg ?? {}) };
  const A = i.a.slice().sort((x, y) => x.ts - y.ts);
  const B = i.b.slice().sort((x, y) => x.ts - y.ts);
  const fmt = new Intl.DateTimeFormat('en-GB', { timeZone: i.tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const local = (ms: number) => {
    const p = fmt.formatToParts(new Date(ms));
    const g = (t: string) => p.find((x) => x.type === t)?.value ?? '';
    return { day: `${g('year')}-${g('month')}-${g('day')}`, minute: Number(g('hour')) * 60 + Number(g('minute')) };
  };
  let known = 0; let tog = 0; let home = 0; let out = 0;
  const eveningMs = new Map<string, number>();
  for (let t = i.from; t < i.to; t += cfg.stepMs) {
    if (inWindow(t, i.pausesA ?? []) || inWindow(t, i.pausesB ?? [])) continue;
    const pa = positionAt(A, t, i.places, cfg); const pb = positionAt(B, t, i.places, cfg);
    if (!pa || !pb) continue;
    known += cfg.stepMs;
    if (!together(pa, pb, cfg)) continue;
    tog += cfg.stepMs;
    if (i.homeId !== null && pa.place_id === i.homeId && pb.place_id === i.homeId) { home += cfg.stepMs; continue; }
    out += cfg.stepMs;
    const l = local(t);
    if (l.minute >= cfg.eveningFrom) eveningMs.set(l.day, (eveningMs.get(l.day) ?? 0) + cfg.stepMs);
  }
  return {
    together_h: tog / HOUR, home_h: home / HOUR, out_h: out / HOUR, known_h: known / HOUR,
    evenings_out: [...eveningMs.values()].filter((ms) => ms >= cfg.eveningMinMs).length,
  };
}

// ------------------------------------------------------------- couple ---

export interface CoupleRow {
  key: string; name: string; kind: string;
  lat: number | null; lon: number | null; accuracy: number | null; last_ms: number | null;
  paused?: unknown;
}
export interface Couple {
  keys: [string, string];
  distance_m: number;
  /** Where to draw the single couple marker. */
  lat: number;
  lon: number;
}

/**
 * The couple marker: exactly two people (not trackers), both with a fresh, usable
 * fix and not paused, within `togetherM`. Otherwise null, always: a stale pin
 * is never "together".
 */
export function coupleOf(rows: readonly CoupleRow[], now: number, staleMs: number, cfg: TogetherCfg = TOGETHER_DEFAULTS): Couple | null {
  const ppl = rows.filter((r) => r.kind === 'person');
  if (ppl.length !== 2) return null;
  for (const r of ppl) {
    if (r.paused || !finite(r.lat) || !finite(r.lon) || !finite(r.last_ms)) return null;
    if (r.last_ms > now + FUTURE_TOLERANCE_MS || now - r.last_ms > staleMs) return null;
    if (!finite(r.accuracy) || r.accuracy > 100) return null;
  }
  const [a, b] = ppl as [CoupleRow, CoupleRow];
  const d = haversineM(a.lat!, a.lon!, b.lat!, b.lon!);
  if (d > cfg.togetherM) return null;
  return { keys: [a.key, b.key], distance_m: Math.round(d), lat: (a.lat! + b.lat!) / 2, lon: (a.lon! + b.lon!) / 2 };
}

/**
 * When the current stretch together began (5 minute resolution), looking back
 * at most `lookbackMs`; null when they are not together at `now` on the
 * history, and the lookback limit when it reaches back that far. Pure.
 */
export function togetherSince(a: readonly TrackPoint[], b: readonly TrackPoint[], now: number, lookbackMs: number, places: readonly Place[],
  pauses: ReadonlyArray<readonly [number, number]> = [], cfg: TogetherCfg = TOGETHER_DEFAULTS): number | null {
  const A = a.slice().sort((x, y) => x.ts - y.ts); const B = b.slice().sort((x, y) => x.ts - y.ts);
  let since: number | null = null;
  for (let t = now; t >= now - lookbackMs; t -= cfg.stepMs) {
    if (inWindow(t, pauses)) break;
    const pa = positionAt(A, t, places, cfg); const pb = positionAt(B, t, places, cfg);
    if (!pa || !pb || !together(pa, pb, cfg)) break;
    since = t;
  }
  return since;
}
