/*
 * Trips — a day of stored fixes, segmented into STOPS and MOVES.
 *
 * Pure and deterministic: points and places in, segments out. No clock is
 * read (the caller passes `now`), no database is touched, nothing is written.
 * The history page and the drive-summary push (src/drive-summary.ts) both
 * call `segmentTrips()`, so what a push says and what the page draws cannot
 * disagree.
 *
 * DERIVED ON READ, like stays and journeys in people.ts: the store is
 * `location_points` and nothing else. A trip holds no fact of its own — its
 * endpoints, duration and route are a slice of the trail — so a table of
 * trips would be a second copy that drifts the day the thresholds move.
 *
 * THE RULES, in order:
 *
 *  1. CLEAN. Drop fixes that are not finite, worse than `maxAccuracyM`, or
 *     reachable from the previous kept fix only at an impossible speed (a
 *     teleport, one bad fix). Equal timestamps keep the first. A fix at
 *     exactly the previous fix's position within `RELAY_MS` is the same GPS
 *     fix relayed by a second source (HA's device_tracker re-reports the
 *     phone's position stamped with HA's own clock, seconds late); it is
 *     dropped, because its late stamp turns the next pair into a phantom
 *     spike (2026-12-03: "top 105 mph" on a 64 mph drive).
 *  2. STOPS are stay points: a run of fixes that all lie within `stopRadiusM`
 *     of the run's first fix and span at least `stopMinMs`. A phone that went
 *     quiet while parked still makes a stop, because the span is measured
 *     between fixes, not counted in fixes. A red light (shorter than
 *     `stopMinMs`) is not a stop and does not split a drive.
 *  3. MOVES are what lies between stops, including the last fix of the stop
 *     before and the first of the stop after, so the distance runs door to
 *     door. A silence longer than `gapMs` ends a move — a hole in the trail is
 *     never drawn or counted as travel.
 *  4. JITTER. A move shorter than `minMoveM` is noise (walking to the
 *     mailbox, GPS wander) and is dropped; the stops either side of it merge
 *     when they are the same place.
 *  5. ENDED. A move is over when a stop follows it, or when the phone has
 *     been silent for `stopMinMs` after its last fix (it stopped reporting
 *     because it stopped moving). Otherwise it is in progress and nothing may
 *     announce it.
 *
 *  6. LABELS. A move's endpoints take the place of the stop they touch: the
 *     move shares its first fix with the stop before and its last with the
 *     stop after, and that fix is the EDGE of the stop (up to `stopRadiusM`
 *     from it), so resolving it alone said "Somewhere" for a drive that
 *     ended 107 m from a 100 m Home while the stop right after it said Home
 *     (incident 2026-12-03, docs/ops/incident-2026-12-03-trip-somewhere.md).
 *     Only an endpoint with no stop beside it (a silence, a drive still
 *     going) is resolved from its own fix. An unsaved spot is named by its
 *     area ("Near Oshkosh, WI", src/area-names.ts), computed here from a
 *     built-in list: no coordinate leaves the server.
 *
 * TOP SPEED is the fastest speed HELD across two consecutive speed samples
 * (the phone's reported speeds and trustworthy pair speeds, in time order):
 * the larger of each adjacent pair's minimum. One bad sample — a Doppler
 * glitch, a pair skewed by a late timestamp — cannot set it on its own.
 *
 * A move is a 'drive' when its top speed (or, failing that, its average)
 * reaches `driveMps`; otherwise a 'walk'. Only drives are pushed.
 */
import { areaOf, type AreaName } from './area-names.js';
import {
  haversineM, MAX_PLAUSIBLE_MPS, pairSpeedMps, reportedSpeedMps, resolvePlace,
  type Place, type TrackPoint,
} from './people.js';

export interface TripOpts {
  stopRadiusM: number;
  stopMinMs: number;
  minMoveM: number;
  gapMs: number;
  maxAccuracyM: number;
  driveMps: number;
}

export const TRIP_DEFAULTS: TripOpts = {
  stopRadiusM: 120,
  stopMinMs: 5 * 60_000,
  minMoveM: 400,
  gapMs: 20 * 60_000,
  maxAccuracyM: 200,
  /** ~15 mph: faster than anybody walks or jogs. */
  driveMps: 6.7,
};

export interface Where {
  place_id: string | null;
  /**
   * The saved place's name; else the area it is in, worked out on this server
   * from the built-in town list ("Near Oshkosh, WI", src/area-names.ts); else
   * 'Somewhere' (only when that list could not be loaded).
   */
  place_name: string;
  /** For an unsaved spot, its area (null at a saved place). `to` is for sentences: "Oshkosh" / "the Oshkosh area". */
  area: AreaName | null;
  lat: number;
  lon: number;
}

export interface StopSeg extends Where {
  kind: 'stop';
  start_ms: number;
  end_ms: number;
  dwell_ms: number;
  /** The last segment of the window: they may still be there. */
  open: boolean;
}

export interface MoveSeg {
  kind: 'drive' | 'walk';
  start_ms: number;
  end_ms: number;
  from: Where;
  to: Where;
  distance_m: number;
  duration_ms: number;
  /** distance / duration, or null when the move took no measurable time. */
  avg_mps: number | null;
  /** The fastest the data supports (phone-reported or a trustworthy pair), or null. */
  top_mps: number | null;
  points: number;
  /** False while it may still be going on; see rule 5. */
  ended: boolean;
  /** The route, for drawing: [ts, lat, lon]. */
  path: Array<[number, number, number]>;
}

export type Segment = StopSeg | MoveSeg;

export const SOMEWHERE = 'Somewhere';

/** Rule 1: an identical position this soon after the previous fix is a relay of it, not a new fix. */
export const RELAY_MS = 60_000;

const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);

/** Rule 1. Sorted, deduplicated, accuracy-filtered, teleports removed. */
export function cleanFixes(points: readonly TrackPoint[], o: TripOpts = TRIP_DEFAULTS): TrackPoint[] {
  const sorted = points
    .filter((p) => finite(p.ts) && finite(p.lat) && finite(p.lon) && Math.abs(p.lat) <= 90 && Math.abs(p.lon) <= 180)
    .filter((p) => !finite(p.accuracy) || p.accuracy <= o.maxAccuracyM)
    .slice()
    .sort((a, b) => a.ts - b.ts);
  const out: TrackPoint[] = [];
  for (const p of sorted) {
    const prev = out[out.length - 1];
    if (prev && p.ts === prev.ts) continue;
    if (prev && p.lat === prev.lat && p.lon === prev.lon && p.ts - prev.ts <= RELAY_MS) continue;
    if (prev) {
      const dt = (p.ts - prev.ts) / 1000;
      const m = haversineM(prev.lat, prev.lon, p.lat, p.lon);
      if (dt > 0 && m / dt > MAX_PLAUSIBLE_MPS) continue;
    }
    out.push(p);
  }
  return out;
}

function whereOf(places: readonly Place[], lat: number, lon: number): Where {
  const pl = resolvePlace(places as Place[], lat, lon);
  if (pl) return { place_id: pl.id, place_name: pl.name, area: null, lat, lon };
  const area = areaOf(lat, lon);
  return { place_id: null, place_name: area?.label ?? SOMEWHERE, area, lat, lon };
}

function centroid(pts: readonly TrackPoint[]): { lat: number; lon: number } {
  let lat = 0; let lon = 0;
  for (const p of pts) { lat += p.lat; lon += p.lon; }
  return { lat: lat / pts.length, lon: lon / pts.length };
}

/**
 * The fastest speed the move HELD: every speed sample in time order (pair
 * speed into a fix, then the fix's reported speed), and the largest minimum
 * of two neighbouring samples. A lone sample stands only when it is all
 * there is.
 */
export function heldTopMps(pts: readonly TrackPoint[]): number | null {
  const samples: number[] = [];
  for (let i = 0; i < pts.length; i++) {
    const pair = i > 0 ? pairSpeedMps(pts[i - 1]!, pts[i]!) : null;
    if (pair !== null) samples.push(pair);
    const rep = reportedSpeedMps(pts[i]!);
    if (rep !== null) samples.push(rep);
  }
  if (samples.length === 0) return null;
  if (samples.length === 1) return samples[0]!;
  let top = -Infinity;
  for (let k = 1; k < samples.length; k++) top = Math.max(top, Math.min(samples[k - 1]!, samples[k]!));
  return top;
}

function moveOf(pts: TrackPoint[], places: readonly Place[], o: TripOpts, ended: boolean): MoveSeg {
  let dist = 0;
  for (let i = 1; i < pts.length; i++) dist += haversineM(pts[i - 1]!.lat, pts[i - 1]!.lon, pts[i]!.lat, pts[i]!.lon);
  let top = heldTopMps(pts);
  const a = pts[0]!;
  const b = pts[pts.length - 1]!;
  const dur = b.ts - a.ts;
  const avg = dur > 0 ? dist / (dur / 1000) : null;
  // A reported speed below the average is not a top speed worth showing.
  if (top !== null && avg !== null && top < avg) top = avg;
  const fast = (top ?? avg ?? 0) >= o.driveMps;
  return {
    kind: fast ? 'drive' : 'walk',
    start_ms: a.ts,
    end_ms: b.ts,
    from: whereOf(places, a.lat, a.lon),
    to: whereOf(places, b.lat, b.lon),
    distance_m: dist,
    duration_ms: dur,
    avg_mps: avg,
    top_mps: top,
    points: pts.length,
    ended,
    path: pts.map((p) => [p.ts, p.lat, p.lon]),
  };
}

/**
 * Segment one window of fixes. `now` decides only whether the final move has
 * ended (rule 5); pass the window's end for a past day.
 */
export function segmentTrips(
  points: readonly TrackPoint[],
  places: readonly Place[],
  now: number,
  opts: Partial<TripOpts> = {},
): Segment[] {
  const o = { ...TRIP_DEFAULTS, ...opts };
  const pts = cleanFixes(points, o);
  const n = pts.length;
  if (n === 0) return [];

  /* Rule 2: stay points, as [from, to] index ranges. */
  const stops: Array<[number, number]> = [];
  let i = 0;
  while (i < n) {
    const a = pts[i]!;
    let j = i + 1;
    while (j < n && haversineM(a.lat, a.lon, pts[j]!.lat, pts[j]!.lon) <= o.stopRadiusM
      && pts[j]!.ts - pts[j - 1]!.ts <= Math.max(o.gapMs, 6 * 3_600_000)) j++;
    const last = j - 1;
    if (last > i && pts[last]!.ts - a.ts >= o.stopMinMs) { stops.push([i, last]); i = j; } else i++;
  }

  /* Rules 3–5: walk stops and the stretches between them. */
  const raw: Segment[] = [];
  const pushStop = (lo: number, hi: number) => {
    const c = centroid(pts.slice(lo, hi + 1));
    const w = whereOf(places, c.lat, c.lon);
    raw.push({ kind: 'stop', ...w, start_ms: pts[lo]!.ts, end_ms: pts[hi]!.ts, dwell_ms: pts[hi]!.ts - pts[lo]!.ts, open: false });
  };
  const pushMoves = (lo: number, hi: number, endedByStop: boolean) => {
    // Split at silences (rule 3).
    let s = lo;
    for (let k = lo + 1; k <= hi + 1; k++) {
      const brk = k > hi || pts[k]!.ts - pts[k - 1]!.ts > o.gapMs;
      if (!brk) continue;
      const piece = pts.slice(s, k);
      const isLast = k > hi;
      const ended = !isLast || endedByStop || now - piece[piece.length - 1]!.ts >= o.stopMinMs;
      if (piece.length >= 2) raw.push(moveOf(piece, places, o, ended));
      s = k;
    }
  };

  let cursor = 0;
  for (const [lo, hi] of stops) {
    // Between the previous stop's last fix (cursor-1) and this stop's first.
    const from = cursor === 0 ? 0 : cursor - 1;
    if (lo > from) pushMoves(from, lo, true);
    pushStop(lo, hi);
    cursor = hi + 1;
  }
  const tailFrom = cursor === 0 ? 0 : cursor - 1;
  if (n - 1 > tailFrom) pushMoves(tailFrom, n - 1, false);

  /* Rule 4: drop jitter, merge the stops it separated when they are one place. */
  const out: Segment[] = [];
  for (const seg of raw) {
    if (seg.kind !== 'stop' && seg.distance_m < o.minMoveM) continue;
    const prev = out[out.length - 1];
    if (seg.kind === 'stop' && prev?.kind === 'stop') {
      const same = (prev.place_id !== null && prev.place_id === seg.place_id)
        || haversineM(prev.lat, prev.lon, seg.lat, seg.lon) <= o.stopRadiusM * 1.5;
      if (same) {
        prev.end_ms = seg.end_ms;
        prev.dwell_ms = prev.end_ms - prev.start_ms;
        continue;
      }
    }
    out.push(seg);
  }
  /* Rule 6: an endpoint that is a stop's edge fix is at that stop's place. */
  for (let k = 0; k < out.length; k++) {
    const m = out[k]!;
    if (m.kind === 'stop') continue;
    const before = out[k - 1];
    const after = out[k + 1];
    if (before?.kind === 'stop' && before.end_ms === m.start_ms) m.from = { ...m.from, place_id: before.place_id, place_name: before.place_name, area: before.area };
    if (after?.kind === 'stop' && after.start_ms === m.end_ms) m.to = { ...m.to, place_id: after.place_id, place_name: after.place_name, area: after.area };
  }
  const tail = out[out.length - 1];
  if (tail?.kind === 'stop') tail.open = tail.end_ms === pts[n - 1]!.ts;
  return out;
}

/** The moves only, oldest first. */
export const movesOf = (segs: readonly Segment[]): MoveSeg[] =>
  segs.filter((s): s is MoveSeg => s.kind !== 'stop');
