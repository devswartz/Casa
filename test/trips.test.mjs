/*
 * Stops and trips from a day of fixes (src/trips.ts), the drive-summary
 * words (src/drive-text.ts) and gates (src/drive-summary.ts).
 * Fixtures in test/fixtures/trips.mjs; nobody's real coordinates.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { T0, at, PLACES, commute, parked, drive } from './fixtures/trips.mjs';

const { segmentTrips, cleanFixes, movesOf, SOMEWHERE } = await import('../dist/trips.js');
const { driveText, miles, minutes } = await import('../dist/drive-text.js');
const { driveRecipients, announceable } = await import('../dist/drive-summary.js');

const MIN = 60_000;
const kinds = (segs) => segs.map((s) => s.kind).join(',');

test('commute: home stop, ONE drive (red light and a teleport do not split it), work stop', () => {
  const { points } = commute();
  const segs = segmentTrips(points, PLACES, T0 + 200 * MIN);
  assert.equal(kinds(segs), 'stop,drive,stop');
  const [h, d, w] = segs;
  assert.equal(h.place_name, 'Home');
  assert.equal(w.place_name, 'Work');
  assert.equal(d.from.place_name, 'Home');
  assert.equal(d.to.place_name, 'Work');
  assert.ok(Math.abs(d.distance_m - 20_000) < 400, `distance ${d.distance_m}`);
  assert.ok(d.duration_ms > 13 * MIN && d.duration_ms < 17 * MIN, `duration ${d.duration_ms / MIN} min`);
  assert.ok(Math.abs(d.top_mps - 25) < 0.5, `top ${d.top_mps}`);
  assert.ok(d.avg_mps > 18 && d.avg_mps < 25, `avg ${d.avg_mps}`);
  assert.equal(d.ended, true);
  assert.equal(w.open, true, 'the last stop is where they still are');
  assert.ok(h.dwell_ms >= 28 * MIN);
});

test('deterministic: the same input gives the same segments, in any input order', () => {
  const { points } = commute();
  const a = segmentTrips(points, PLACES, T0 + 200 * MIN);
  const shuffled = points.slice().reverse();
  const b = segmentTrips(shuffled, PLACES, T0 + 200 * MIN);
  assert.deepEqual(a, b);
});

test('cleanFixes drops a teleport, inaccurate fixes, NaN and duplicate timestamps', () => {
  const pts = [at(0, 0, 0), at(0, 5, 5), at(10, 100, 0), at(20, 0, 30_000), at(30, 300, 0, { accuracy: 900 }), at(40, 400, 0), { ts: T0 + 50_000, lat: NaN, lon: 1 }];
  const out = cleanFixes(pts);
  assert.deepEqual(out.map((p) => (p.ts - T0) / 1000), [0, 10, 40]);
});

test('jitter while parked all day is one stop and no trips', () => {
  const segs = segmentTrips(parked(0, 300, 0, 0), PLACES, T0 + 301 * MIN);
  assert.equal(kinds(segs), 'stop');
  assert.equal(segs[0].place_name, 'Home');
  assert.equal(movesOf(segs).length, 0);
});

test('a walk to the mailbox (under minMoveM) is noise: the two home stops merge', () => {
  const pts = [...parked(0, 20, 0, 0), at(20 * 60 + 30, 60, 60), at(20 * 60 + 60, 110, 110), at(20 * 60 + 90, 60, 60), ...parked(22 * 60, 20, 0, 0)];
  const segs = segmentTrips(pts, PLACES, T0 + 60 * MIN);
  assert.equal(kinds(segs), 'stop');
  assert.ok(segs[0].dwell_ms > 40 * MIN);
});

test('an unnamed stop is Somewhere; a slow move is a walk, not a drive', () => {
  const pts = [...parked(0, 10, 5_000, 5_000), ...drive(10 * 60, 5_000, 6_000, 1.4, 30, 5_000), ...parked(10 * 60 + 750, 10, 6_000, 5_000)];
  const segs = segmentTrips(pts, PLACES, T0 + 60 * MIN);
  assert.equal(kinds(segs), 'stop,walk,stop');
  assert.equal(segs[0].place_name, SOMEWHERE);
  assert.equal(segs[0].place_id, null);
});

test('a silence longer than gapMs is never counted as travel', () => {
  // Drive, then the phone says nothing for an hour and reappears 30 km away.
  const pts = [...parked(0, 10, 0, 0), ...drive(10 * 60, 0, 6_000, 25), at(3 * 3600, 36_000, 0), at(3 * 3600 + 60, 36_100, 0)];
  const moves = movesOf(segmentTrips(pts, PLACES, T0 + 4 * 3600_000));
  assert.ok(moves.every((m) => m.distance_m < 7_000), moves.map((m) => m.distance_m).join(','));
  assert.ok(moves.every((m) => m.duration_ms < 20 * MIN));
});

test('a drive with no stop after it is in progress until the phone has been quiet stopMinMs', () => {
  const pts = [...parked(0, 10, 0, 0), ...drive(10 * 60, 0, 8_000, 25)];
  const last = pts[pts.length - 1].ts;
  let d = movesOf(segmentTrips(pts, PLACES, last + 60_000))[0];
  assert.equal(d.ended, false, 'one minute later it may still be moving');
  d = movesOf(segmentTrips(pts, PLACES, last + 6 * MIN))[0];
  assert.equal(d.ended, true, 'quiet for six minutes: parked');
});

test('no reported speed: top comes from trustworthy pairs; never below the average', () => {
  const pts = [...parked(0, 10, 0, 0), ...drive(10 * 60, 0, 8_000, 20, 15).map((p) => ({ ...p, speed: null })), ...parked(10 * 60 + 420, 10, 8_000, 0)];
  const d = movesOf(segmentTrips(pts, PLACES, T0 + 60 * MIN))[0];
  assert.ok(d.top_mps !== null && Math.abs(d.top_mps - 20) < 1, String(d.top_mps));
  assert.ok(d.top_mps >= d.avg_mps);
});

test('empty input is empty output', () => {
  assert.deepEqual(segmentTrips([], PLACES, T0), []);
});

/* --------------------------------------------------------------- words --- */

test('driveText: the headline Devon asked for, and You for yourself', () => {
  const d = { start_ms: T0, distance_m: 12.4 * 1609.344, duration_ms: 21 * MIN, top_mps: 61 / 2.2369363, to: { place_id: null, place_name: SOMEWHERE } };
  const w = driveText(d, 'Vida Swartz', false);
  assert.match(w.title, /^Vida/);
  assert.equal(w.body, '12.4 mi in 21 min, top speed 61 mph');
  assert.match(driveText(d, 'Vida Swartz', true).title, /^(You|Your)\b/);
  const home = driveText({ ...d, to: { place_id: 'home', place_name: 'Home' } }, 'Vida', false);
  assert.match(home.title, /Home/);
  assert.equal(driveText({ ...d, top_mps: null }, 'Vida', false).body, '12.4 mi in 21 min', 'no top speed when the data has none');
  assert.equal(driveText(d, 'Vida', false).title, driveText(d, 'Vida', false).title, 'same drive, same words');
  assert.doesNotMatch(JSON.stringify(w), /\d+\.\d{3,}/, 'no coordinates');
  assert.equal(miles(160_934), '100 mi');
  assert.equal(minutes(65 * MIN), '1 h 5 min');
});

/* --------------------------------------------------------------- gates --- */

test('driveRecipients: permission, default off, quiet hours', () => {
  const viewers = [
    { user: 'devon', role: 'admin', surfaceAllowed: true },
    { user: 'vida', role: 'member', surfaceAllowed: true },
    { user: 'guest', role: 'guest', surfaceAllowed: false },
  ];
  const on = new Set(['devon|vida', 'guest|vida']);
  const r = driveRecipients('vida', ['admin', 'member'], viewers, (v, p) => on.has(`${v}|${p}`), () => null, 600);
  assert.deepEqual(r.send, ['devon']);
  assert.deepEqual(r.skipped, [{ user: 'vida', why: 'not_enabled' }, { user: 'guest', why: 'not_allowed' }]);
  const q = driveRecipients('vida', ['admin', 'member'], viewers, (v, p) => on.has(`${v}|${p}`), () => ({ start: '22:00', end: '07:00' }), 23 * 60);
  assert.deepEqual(q.send, []);
  assert.equal(q.skipped[0].why, 'quiet_hours');
});

test('announceable: ended drives within maxAge only; never walks, never in-progress, never old', () => {
  const now = T0 + 100 * MIN;
  const m = (o) => ({ kind: 'drive', ended: true, start_ms: now - 30 * MIN, end_ms: now - 5 * MIN, ...o });
  const out = announceable([m({}), m({ kind: 'walk' }), m({ ended: false }), m({ end_ms: now - 60 * MIN }), m({ end_ms: now + MIN })], now, 20 * MIN);
  assert.equal(out.length, 1);
});
