/*
 * A route, as a line someone can read: smooth where it was traced, broken
 * where it was not.
 *
 * Pure arithmetic, no DOM and no Leaflet, so all of it is tested in node.
 * map-view.js draws what this returns.
 *
 * THREE STEPS, IN THIS ORDER, and the order matters:
 *
 *  1. DROP LOOSE READINGS. A reading whose own error circle is wider than
 *     LOOSE_M is a cell-tower or wifi guess, not a position on a road, and
 *     drawing a line through it puts a zig-zag in the route. Only readings
 *     in the MIDDLE of a route are dropped. The two ends are kept, because
 *     they are what the start and end markers stand on. A reading with no
 *     error figure at all is kept: an older server or Home Assistant can
 *     leave the field empty, and empty means unknown, not bad.
 *
 *  2. SPLIT AT SILENCES, before anything is thinned. Two consecutive readings
 *     more than GAP_MS apart are a stretch nobody observed, and that stretch
 *     is drawn differently (map-view dashes and fades it). It happens before
 *     step 3 because thinning removes points, and a straight road thinned to
 *     its two ends would look like a silence when it was not. Dropping loose
 *     readings in step 1 CAN open a silence, and that is deliberate: a
 *     stretch covered only by guesses was not traced.
 *
 *  3. THIN, THEN CURVE, each traced run on its own. Douglas–Peucker with a
 *     tolerance in metres removes points that add nothing to the shape, then
 *     a centripetal Catmull–Rom spline passes through EVERY point that is
 *     left. The curve never leaves the readings: it passes through each one,
 *     and between two of them it only rounds the corner the readings already
 *     turn. Centripetal rather than the uniform kind because the uniform kind
 *     loops and overshoots when readings bunch up, which is what a phone
 *     does at a red light. A leg longer than CURVE_MAX_M is drawn straight,
 *     because a curve that long would be a guess at a road.
 *
 * Nothing here snaps to a road, asks a routing service, or adds a position
 * the phone did not report. Location never leaves the house to be drawn.
 */

/*
 * TWO MINUTES. A silence longer than this is drawn as a silence.
 *
 * Why two: casa's own app reports every ~10 s while the phone is moving, and
 * Home Assistant's app every 60 s at best. So on a traced drive consecutive
 * readings are seconds apart, and two minutes is several missed reports in a
 * row, not jitter. At the other end, the slowest thing a phone does is its
 * five-minute significant-change wake-up, and a route stitched from those is
 * a guess every time. Two minutes sits between the two. It is also roughly a
 * mile at driving speed, the scale at which a straight line between two
 * readings stops looking like a road. This is the same number the map has
 * always dashed at (COARSE_MS), kept in one place now.
 */
export const GAP_MS = 2 * 60 * 1000;

/* A reading worse than this is a guess. iOS GPS is 5-20 m outdoors and wifi
   positioning ~65 m; a cell-tower fix is hundreds. */
export const LOOSE_M = 100;

/* How far a point may sit off the thinned line before it is kept. Below a
   pixel at street zoom, so thinning is invisible and only saves work. */
export const SIMPLIFY_M = 4;

/* The longest leg that gets a curve. Longer legs are straight. */
export const CURVE_MAX_M = 400;

const finite = (v) => v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v));
const hasPos = (p) => p && finite(p.lat) && finite(p.lon);

/** Metres on a flat local projection. Fine at city scale, which is all a route is. */
function projector(pts) {
  const lat0 = pts.length ? Number(pts[0].lat) : 0;
  const kx = 111_320 * Math.cos((lat0 * Math.PI) / 180);
  const ky = 110_540;
  return {
    to: (p) => [Number(p.lon) * kx, Number(p.lat) * ky],
    from: ([x, y]) => [y / ky, x / kx],
  };
}

/** Step 1. Readings worth drawing through; the two ends always survive. */
export function goodFixes(pts, looseM = LOOSE_M) {
  const ps = (pts || []).filter(hasPos);
  return ps.filter((p, i) => i === 0 || i === ps.length - 1
    || !finite(p.accuracy) || Number(p.accuracy) <= looseM);
}

/**
 * Step 2. `[{ gap, pts }]`, in order, covering the route end to end.
 *
 * A traced run has two or more readings, each within GAP_MS of the last. A
 * gap piece is exactly two readings, the last one heard before a silence and
 * the first one after it. Consecutive pieces share their end reading, so the
 * drawn route is continuous; only its treatment changes.
 */
export function splitAtGaps(pts, gapMs = GAP_MS) {
  const out = [];
  for (let i = 1; i < pts.length; i++) {
    const gap = Number(pts[i].ts) - Number(pts[i - 1].ts) > gapMs;
    const last = out[out.length - 1];
    if (!gap && last && !last.gap) last.pts.push(pts[i]);
    else out.push({ gap, pts: [pts[i - 1], pts[i]] });
  }
  return out;
}

/** Step 3a. Douglas–Peucker, tolerance in metres, ends always kept. */
export function simplify(pts, tolM = SIMPLIFY_M) {
  if (pts.length <= 2) return pts.slice();
  const P = projector(pts);
  const xy = pts.map(P.to);
  const keep = new Uint8Array(pts.length);
  keep[0] = 1; keep[pts.length - 1] = 1;
  const stack = [[0, pts.length - 1]];
  while (stack.length) {
    const [lo, hi] = stack.pop();
    if (hi - lo < 2) continue;
    const [ax, ay] = xy[lo], [bx, by] = xy[hi];
    const dx = bx - ax, dy = by - ay;
    const len2 = dx * dx + dy * dy;
    let best = -1, idx = -1;
    for (let i = lo + 1; i < hi; i++) {
      const [px, py] = xy[i];
      const t = len2 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2)) : 0;
      const d = Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
      if (d > best) { best = d; idx = i; }
    }
    if (best > tolM) {
      keep[idx] = 1;
      stack.push([lo, idx], [idx, hi]);
    }
  }
  return pts.filter((_, i) => keep[i]);
}

/* One point of a centripetal Catmull–Rom segment, Barry–Goldman form. */
function crPoint(p0, p1, p2, p3, t) {
  const knot = (a, b) => Math.max(1e-6, Math.sqrt(Math.hypot(b[0] - a[0], b[1] - a[1])));
  const t0 = 0, t1 = t0 + knot(p0, p1), t2 = t1 + knot(p1, p2), t3 = t2 + knot(p2, p3);
  const u = t1 + (t2 - t1) * t;
  const lerp = (a, b, ta, tb) => {
    const w = (u - ta) / (tb - ta);
    return [a[0] + (b[0] - a[0]) * w, a[1] + (b[1] - a[1]) * w];
  };
  const a1 = lerp(p0, p1, t0, t1), a2 = lerp(p1, p2, t1, t2), a3 = lerp(p2, p3, t2, t3);
  const b1 = lerp(a1, a2, t0, t2), b2 = lerp(a2, a3, t1, t3);
  return lerp(b1, b2, t1, t2);
}

/**
 * Step 3b. A smooth line through every given reading, as `[[lat, lon], …]`.
 *
 * Every input reading appears in the output exactly, in order. Between two of
 * them the curve is sampled about every `stepM` metres, capped per leg so a
 * long day cannot become tens of thousands of vertices.
 */
export function smooth(pts, { stepM = 12, maxM = CURVE_MAX_M } = {}) {
  if (pts.length < 3) return pts.map((p) => [Number(p.lat), Number(p.lon)]);
  const P = projector(pts);
  const xy = pts.map(P.to);
  const n = xy.length;
  /* The ends are extended by reflection rather than repeated, so the first
     and last legs curve as naturally as the middle ones. */
  const at = (i) => (i < 0 ? [2 * xy[0][0] - xy[1][0], 2 * xy[0][1] - xy[1][1]]
    : i >= n ? [2 * xy[n - 1][0] - xy[n - 2][0], 2 * xy[n - 1][1] - xy[n - 2][1]]
      : xy[i]);
  const exact = (p) => [Number(p.lat), Number(p.lon)];
  /* The readings themselves go in as given rather than through the
     projection and back, so "passes through every reading" is exact. */
  const out = [exact(pts[0])];
  for (let i = 0; i < n - 1; i++) {
    const a = xy[i], b = xy[i + 1];
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (len > 0 && len <= maxM) {
      const steps = Math.min(16, Math.max(2, Math.ceil(len / stepM)));
      for (let s = 1; s < steps; s++) out.push(P.from(crPoint(at(i - 1), a, b, at(i + 2), s / steps)));
    }
    out.push(exact(pts[i + 1]));
  }
  return out;
}

/**
 * The whole pipeline: what map-view draws for one journey.
 *
 * `{ pieces: [{ gap, line }], start, end, gap }` where `line` is
 * `[[lat, lon], …]`, `start`/`end` are the first and last readings kept, and
 * `gap` says whether any piece is a silence. Null when there is not enough to
 * draw a line at all.
 */
export function routeLine(pts, opts = {}) {
  const good = goodFixes(pts, opts.looseM);
  if (good.length < 2) return null;
  const pieces = splitAtGaps(good, opts.gapMs).map((piece) => ({
    gap: piece.gap,
    line: piece.gap
      ? piece.pts.map((p) => [Number(p.lat), Number(p.lon)])
      : smooth(simplify(piece.pts, opts.tolM), opts),
  }));
  const ll = (p) => [Number(p.lat), Number(p.lon)];
  return { pieces, start: ll(good[0]), end: ll(good[good.length - 1]), gap: pieces.some((p) => p.gap) };
}
