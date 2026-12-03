/*
 * One person's day, as the History page draws it: the stored trail plus the
 * stops and trips src/trips.ts finds in it.
 *
 * Read-only over People's public surface (`track`, `places`), so it adds no
 * table, no write path and no second copy of anybody's location. Visibility
 * is NOT decided here: the route in routes.ts gates on the `people` surface
 * and `maySeePerson()` before it calls this, exactly as /timeline does.
 */
import { dayRange, TRACK_MAX, type Place, type TrackPoint } from './people.js';
import { segmentTrips, type Segment } from './trips.js';

export interface HistoryDay {
  start_ms: number;
  end_ms: number;
  track: TrackPoint[];
  truncated: boolean;
  /** Moves carry no `path` here: the page slices `track` by time instead. */
  segments: Array<Segment & { path?: never }>;
  totals: { drives: number; distance_m: number; drive_ms: number; top_mps: number | null };
}

export function historyDay(
  people: { track(key: string, fromMs: number, toMs: number, max: number): { track: TrackPoint[]; truncated: boolean }; places(): Place[] },
  key: string, day: string, tz: string, now = Date.now(),
): HistoryDay {
  const { start, end } = dayRange(day, tz);
  const { track, truncated } = people.track(key, start, end, TRACK_MAX);
  const segs = segmentTrips(track, people.places(), Math.min(now, end));
  const segments = segs.map((s) => {
    // "Still there" only means something on a day that has not ended.
    if (s.kind === 'stop') return { ...s, open: s.open && now < end };
    const { path: _drop, ...rest } = s;
    return rest;
  }) as HistoryDay['segments'];
  let drives = 0; let distance = 0; let driveMs = 0; let top: number | null = null;
  for (const s of segs) {
    if (s.kind !== 'drive') continue;
    drives += 1; distance += s.distance_m; driveMs += s.duration_ms;
    if (s.top_mps !== null && (top === null || s.top_mps > top)) top = s.top_mps;
  }
  return { start_ms: start, end_ms: end, track, truncated, segments, totals: { drives, distance_m: distance, drive_ms: driveMs, top_mps: top } };
}
