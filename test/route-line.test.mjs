/*
 * The route line: what the Map draws between a person's readings.
 *
 * The property that matters most is HONESTY, and it is tested before
 * prettiness. A coverage hole must come out as a gap piece however the line
 * is smoothed or thinned, because Devon reads these routes to check where
 * tracking dropped out. A smooth line across a silence would look like a road
 * nobody observed.
 *
 * Coordinates are synthetic: a fixture origin used across the suite, not
 * anybody's.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CURVE_MAX_M, GAP_MS, LOOSE_M, goodFixes, routeLine, simplify, smooth, splitAtGaps,
} from '../web/assets/route-line.js';

const O = { lat: 41.5, lon: -93.6 };
const MPD_LAT = 111_195;
const MPD_LON = MPD_LAT * Math.cos((O.lat * Math.PI) / 180);
const S = 1000;
const T0 = Date.UTC(2026, 10, 20, 14, 0, 0);
/** A reading `e` metres east and `n` metres north of the origin, at `t` seconds. */
const at = (t, e, n, accuracy = 8) => ({
  ts: T0 + t * S, lat: O.lat + n / MPD_LAT, lon: O.lon + e / MPD_LON, accuracy,
});
const metres = ([la, lo], [lb, mb]) => Math.hypot((lb - la) * MPD_LAT, (mb - lo) * MPD_LON);

/** Distance from point p to the segment a-b, in metres. */
function offSegment(p, a, b) {
  const P = [p[1] * MPD_LON, p[0] * MPD_LAT], A = [a[1] * MPD_LON, a[0] * MPD_LAT], B = [b[1] * MPD_LON, b[0] * MPD_LAT];
  const dx = B[0] - A[0], dy = B[1] - A[1];
  const t = Math.max(0, Math.min(1, ((P[0] - A[0]) * dx + (P[1] - A[1]) * dy) / (dx * dx + dy * dy || 1)));
  return Math.hypot(P[0] - (A[0] + t * dx), P[1] - (A[1] + t * dy));
}

/* =============================================================== silences */

test('the gap threshold is two minutes, and it is the one the map dashes at', () => {
  assert.equal(GAP_MS, 2 * 60 * 1000);
});

test('a silence longer than two minutes becomes its own gap piece', () => {
  // 10-second reports, then 6 minutes of nothing (a tunnel, a phone that
  // slept), then 10-second reports again.
  const pts = [at(0, 0, 0), at(10, 150, 0), at(20, 300, 0),
    at(380, 3000, 0), at(390, 3150, 0), at(400, 3300, 0)];
  const pieces = splitAtGaps(pts);
  assert.deepEqual(pieces.map((p) => p.gap), [false, true, false]);
  assert.equal(pieces[0].pts.length, 3);
  // The gap piece is exactly the last reading before and the first after.
  assert.deepEqual(pieces[1].pts.map((p) => p.ts), [T0 + 20 * S, T0 + 380 * S]);
  // And the pieces join end to end: the route stays continuous, only its
  // treatment changes.
  assert.equal(pieces[0].pts.at(-1), pieces[1].pts[0]);
  assert.equal(pieces[1].pts.at(-1), pieces[2].pts[0]);
});

test('exactly two minutes is still traced; a second more is not', () => {
  assert.deepEqual(splitAtGaps([at(0, 0, 0), at(120, 500, 0)]).map((p) => p.gap), [false]);
  assert.deepEqual(splitAtGaps([at(0, 0, 0), at(121, 500, 0)]).map((p) => p.gap), [true]);
});

test('A SILENCE SURVIVES SMOOTHING AND THINNING, however dense either side is', () => {
  /* The property Devon is relying on. Two dense straight stretches either
     side of an eight-minute hole: thinning would happily reduce each straight
     run to its two ends, and a curve would happily join them. Neither is
     allowed to swallow the hole. */
  const before = Array.from({ length: 30 }, (_, i) => at(i * 10, i * 120, 0));
  const after = Array.from({ length: 30 }, (_, i) => at(800 + i * 10, 6000 + i * 120, 400));
  const line = routeLine([...before, ...after]);
  assert.deepEqual(line.pieces.map((p) => p.gap), [false, true, false]);
  assert.equal(line.gap, true);
  const hole = line.pieces[1].line;
  assert.equal(hole.length, 2, 'a gap is a straight line between two real readings, nothing added');
  assert.ok(metres(hole[0], [before.at(-1).lat, before.at(-1).lon]) < 0.01);
  assert.ok(metres(hole[1], [after[0].lat, after[0].lon]) < 0.01);
});

test('thinning cannot create a silence that was not there', () => {
  // A long straight road at 10 s, which Douglas–Peucker reduces to its two
  // ends — still one traced run, because silences are judged before thinning.
  const road = Array.from({ length: 60 }, (_, i) => at(i * 10, i * 200, 0));
  const line = routeLine(road);
  assert.deepEqual(line.pieces.map((p) => p.gap), [false]);
  assert.equal(line.gap, false);
});

/* ======================================================== loose readings */

test('a loose reading in the middle is dropped; the two ends never are', () => {
  const pts = [at(0, 0, 0, 900), at(10, 100, 0), at(20, 200, 0, 1400), at(30, 300, 0), at(40, 400, 0, 500)];
  const good = goodFixes(pts);
  assert.deepEqual(good.map((p) => p.ts - T0), [0, 10 * S, 30 * S, 40 * S]);
  assert.equal(LOOSE_M, 100);
});

test('an unknown accuracy is kept: empty means unknown, not bad', () => {
  const pts = [at(0, 0, 0), { ...at(10, 100, 0), accuracy: null }, { ...at(20, 200, 0), accuracy: undefined }, at(30, 300, 0)];
  assert.equal(goodFixes(pts).length, 4);
});

test('readings without a position are never drawn through', () => {
  const pts = [at(0, 0, 0), { ts: T0 + 10 * S, lat: null, lon: null, accuracy: 5 }, at(20, 200, 0)];
  assert.equal(goodFixes(pts).length, 2);
  assert.equal(routeLine([{ ts: T0, lat: null, lon: null }]), null);
  assert.equal(routeLine([at(0, 0, 0)]), null, 'one reading is not a line');
});

test('a stretch covered only by loose readings is drawn as a silence', () => {
  // Every reading for five minutes was a cell-tower guess. They are dropped,
  // which leaves a five-minute hole — and the hole is shown, not papered over.
  const pts = [at(0, 0, 0), at(10, 100, 0),
    ...Array.from({ length: 30 }, (_, i) => at(20 + i * 10, 200 + i * 50, 300, 1500)),
    at(330, 1800, 0), at(340, 1900, 0)];
  assert.ok(routeLine(pts).gap);
});

/* ============================================================== the curve */

test('the curve passes through every reading it was given, exactly', () => {
  const pts = [at(0, 0, 0), at(10, 60, 20), at(20, 110, 70), at(30, 130, 140), at(40, 120, 210), at(50, 160, 260)];
  const out = smooth(pts);
  let k = 0;
  for (const p of pts) {
    while (k < out.length && !(out[k][0] === p.lat && out[k][1] === p.lon)) k++;
    assert.ok(k < out.length, `reading at ${p.ts - T0} ms is not on the line, in order`);
  }
  assert.ok(out.length > pts.length, 'nothing was curved');
});

test('the curve rounds corners without wandering off the readings', () => {
  /* A hard zig-zag at street scale, the worst shape for a spline. Centripetal
     Catmull-Rom keeps every sample close to the leg it belongs to; the
     uniform kind overshoots here. */
  const pts = [at(0, 0, 0), at(10, 80, 80), at(20, 160, 0), at(30, 240, 80), at(40, 320, 0)];
  const out = smooth(pts);
  const xy = pts.map((p) => [p.lat, p.lon]);
  for (const q of out) {
    const near = Math.min(...xy.slice(1).map((b, i) => offSegment(q, xy[i], b)));
    assert.ok(near < 25, `a sample sits ${near.toFixed(1)} m off the readings`);
  }
});

test('a leg longer than the curve limit is drawn straight', () => {
  const pts = [at(0, 0, 0), at(10, 100, 50), at(60, 100 + CURVE_MAX_M + 300, 700), at(70, 600 + CURVE_MAX_M, 760)];
  const out = smooth(pts);
  const i1 = out.findIndex((q) => q[0] === pts[1].lat && q[1] === pts[1].lon);
  const i2 = out.findIndex((q) => q[0] === pts[2].lat && q[1] === pts[2].lon);
  assert.equal(i2 - i1, 1, 'samples were invented along a long leg');
});

test('two readings are a straight line, with nothing added', () => {
  assert.equal(smooth([at(0, 0, 0), at(10, 100, 0)]).length, 2);
});

test('thinning keeps the corners and the ends, and drops the straight middle', () => {
  const L = [...Array.from({ length: 20 }, (_, i) => at(i * 10, i * 50, 0)),
    ...Array.from({ length: 20 }, (_, i) => at(200 + i * 10, 950, (i + 1) * 50))];
  const thin = simplify(L, 4);
  assert.equal(thin[0], L[0]);
  assert.equal(thin.at(-1), L.at(-1));
  assert.ok(thin.includes(L[19]), 'the corner was thinned away');
  assert.ok(thin.length <= 4, `${thin.length} points kept on two straight lines`);
});

test('a dense day stays cheap to draw', () => {
  // An hour at one reading a second, gently curving: thousands of readings in,
  // a few thousand vertices out at most.
  const pts = Array.from({ length: 3600 }, (_, i) => at(i, i * 12, Math.sin(i / 200) * 400));
  const line = routeLine(pts);
  const n = line.pieces.reduce((a, p) => a + p.line.length, 0);
  assert.ok(n < 6000, `${n} vertices`);
  assert.equal(line.gap, false);
});
