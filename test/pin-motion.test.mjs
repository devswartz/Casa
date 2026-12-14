/*
 * Live tracking animation maths (web/assets/pin-motion.js, docs/live-tracking.md).
 * Synthetic coordinates only: a straight drive north from an arbitrary origin.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MOTION, MotionTrack, createMotion, positionAt, coastM, rateFor, steadyFix, velocityOf, distM, toXY, fromXY, normFix,
} from '../web/assets/pin-motion.js';

const O = { lat: 40, lon: -90 };
/** A fix `m` metres north (and `e` east) of the origin at time `ts`. */
const at = (ts, m, o = {}) => ({ ts, ...fromXY(O, { x: o.e || 0, y: m }), accuracy: 3, speed: 18, course: 0, ...o });
const north = (p) => toXY(O, p).y;

test('toXY/fromXY round-trip to the millimetre', () => {
  const p = fromXY(O, { x: 1234.5, y: -987.6 });
  const b = toXY(O, p);
  assert.ok(Math.abs(b.x - 1234.5) < 0.001 && Math.abs(b.y + 987.6) < 0.001);
});

test('positionAt interpolates linearly between fixes', () => {
  const f = [at(0, 0), at(10_000, 200)].map((x) => steadyFix(null, normFix(x)));
  assert.ok(Math.abs(north(positionAt(f, 5_000)) - 100) < 0.01);
  assert.ok(Math.abs(north(positionAt(f, 2_500)) - 50) < 0.01);
  assert.equal(north(positionAt(f, -1)).toFixed(3), '0.000');
});

test('dead reckoning is clamped: decays, stops at DR_MAX_MS, never more than v·τ', () => {
  assert.equal(coastM(20, 0), 0);
  const tau = MOTION.DR_TAU_MS / 1000;
  assert.ok(coastM(20, 1_000) < 20 * 1);              // slower than full speed
  assert.ok(coastM(20, 1e9) <= 20 * tau + 1e-9);     // bounded
  assert.equal(coastM(20, MOTION.DR_MAX_MS), coastM(20, 60_000)); // the clock stops
  const f = [at(0, 0), at(10_000, 180)].map(normFix);
  const fx = []; for (const x of f) fx.push(steadyFix(fx[fx.length - 1], x));
  const p = positionAt(fx, 10_000 + 60_000);
  const ahead = north(p) - 180;
  assert.ok(ahead > 0 && ahead <= 18 * tau + 0.01, `coasted ${ahead} m`);
});

test('no dead reckoning from a coarse fix, a stopped phone, or a still one', () => {
  const mk = (o) => { const a = []; for (const x of [at(0, 0), at(10_000, 180, o)].map(normFix)) a.push(steadyFix(a[a.length - 1], x)); return a; };
  assert.equal(velocityOf(mk({ accuracy: 200 })), null);
  assert.equal(velocityOf(mk({ speed: 0.2 })), null);
  assert.ok(velocityOf(mk({})));
});

test('steadyFix: a parked phone does not drift; real slow movement still shows', () => {
  const a = steadyFix(null, normFix(at(0, 0, { speed: 0 })));
  const b = steadyFix(a, normFix(at(10_000, 6, { speed: 0, e: 4 })));
  assert.equal(b.lat, a.lat); assert.equal(b.lon, a.lon); assert.equal(b.still, true);
  const w = steadyFix(a, normFix(at(10_000, 13, { speed: 1.3 })));
  assert.ok(north(w) > 12.9, 'a walk is not swallowed');
  const nospeed = steadyFix(a, normFix(at(10_000, 40, { speed: null })));
  assert.ok(north(nospeed) > 39, 'a 40 m move with no speed is movement');
});

test('steadyFix: poor accuracy while moving is low-passed, never frozen', () => {
  const a = steadyFix(null, normFix(at(0, 0)));
  const b = steadyFix(a, normFix(at(10_000, 100, { accuracy: 100 })));
  const y = north(b);
  assert.ok(y >= 35 - 0.01 && y < 100, `pulled to ${y}`);
  const good = steadyFix(a, normFix(at(10_000, 100, { accuracy: 5 })));
  assert.ok(Math.abs(north(good) - 100) < 0.01);
});

test('rateFor: 1× on target, faster behind, slower ahead, bounded, never backwards', () => {
  assert.equal(rateFor(0), 1);
  assert.ok(rateFor(4_000) > 1 && rateFor(1e9) === MOTION.RATE_MAX);
  assert.ok(rateFor(-4_000) < 1 && rateFor(-1e9) === MOTION.RATE_MIN);
  assert.ok(MOTION.RATE_MIN > 0);
});

/** Drive at `v` m/s; the phone takes a fix every `fixMs` and uploads every `upMs`. */
function simulate({ v = 18, fixMs = 11_000, upMs = 30_000, dur = 300_000, lossAt = null } = {}) {
  const t0 = 1_000_000;
  const all = [];
  for (let t = 0; t <= dur; t += fixMs) all.push(at(t0 + t, (v * t) / 1000));
  const tr = new MotionTrack();
  const frames = [];
  let sent = 0;
  for (let now = t0; now <= t0 + dur; now += 16) {
    if ((now - t0) % upMs < 16 && !(lossAt && now - t0 >= lossAt[0] && now - t0 < lossAt[1])) {
      const batch = all.filter((f) => f.ts <= now + 800 && f.ts > sent);
      if (batch.length) { sent = batch[batch.length - 1].ts; tr.push(all.filter((f) => f.ts <= sent && f.ts > sent - 120_000), { now: now + 800 }); }
    }
    const p = tr.frame(now);
    if (p) frames.push({ now, y: north(p), x: toXY(O, p).x });
  }
  return { frames, tr };
}

for (const [name, cfg] of [['12 s fixes pushed one by one', { fixMs: 12_000, upMs: 12_000 }], ['11 s fixes uploaded every 30 s', {}]]) {
  test(`playback is smooth: ${name}`, () => {
    const { frames } = simulate(cfg);
    let maxStep = 0, back = 0;
    for (let i = 1; i < frames.length; i++) {
      const d = frames[i].y - frames[i - 1].y;
      maxStep = Math.max(maxStep, Math.abs(d));
      if (d < -0.01) back++;
    }
    // 18 m/s at 60 fps is 0.3 m a frame; the rate cap allows 1.8× that.
    assert.ok(maxStep <= 18 * MOTION.RATE_MAX * 0.016 + 0.05, `max per-frame step ${maxStep.toFixed(2)} m`);
    assert.equal(back, 0, 'never moves backwards');
    // After warm-up it is truly moving most of the time (no stop-and-go).
    const late = frames.filter((f) => f.now > frames[0].now + 120_000);
    let still = 0;
    for (let i = 1; i < late.length; i++) if (late[i].y - late[i - 1].y < 0.01) still++;
    assert.ok(still / late.length < 0.1, `stalled ${(100 * still / late.length).toFixed(1)}% of frames`);
    for (const f of frames) assert.ok(Math.abs(f.x) < 0.5, 'stays on the road');
  });
}

test('a late upload: coasts a little, stops, then slides on with no teleport', () => {
  const { frames } = simulate({ lossAt: [150_000, 200_000] });
  let maxStep = 0;
  for (let i = 1; i < frames.length; i++) maxStep = Math.max(maxStep, Math.abs(frames[i].y - frames[i - 1].y));
  assert.ok(maxStep < 1.5, `max per-frame step ${maxStep.toFixed(2)} m`);
});

test('correction: a fix that disagrees with the coast slides the pin over, no jump', () => {
  const tr = new MotionTrack();
  const t0 = 0;
  tr.push([at(t0, 0), at(t0 + 10_000, 180)], { now: t0 + 10_000 });
  let now = t0 + 10_000;
  for (; now < t0 + 18_000; now += 16) tr.frame(now);
  const before = tr.shown;
  // The car turned east instead of carrying on north.
  tr.push([at(t0 + 20_000, 180, { e: 150, course: 90 })], { now });
  const first = tr.frame(now + 16);
  assert.ok(distM(before, first) < 2, `jumped ${distM(before, first).toFixed(1)} m`);
  for (let i = 0; i < 400; i++) tr.frame(now + 32 + i * 16);
  assert.ok(Math.hypot(tr.off.x, tr.off.y) < 1, 'the offset decays away');
});

test('stationary: a parked phone with jitter never moves the pin', () => {
  const tr = new MotionTrack();
  const fixes = [];
  for (let i = 0; i < 10; i++) fixes.push(at(i * 30_000, (i % 3) * 4, { speed: 0, e: (i % 2) * 5, accuracy: 8 }));
  tr.push(fixes.slice(0, 1), { now: 0 });
  const p0 = tr.frame(0);
  for (let i = 1; i < 10; i++) { tr.push(fixes.slice(0, i + 1), { now: i * 30_000 }); for (let k = 0; k < 50; k++) tr.frame(i * 30_000 + k * 16); }
  assert.ok(distM(p0, tr.shown) < 0.01, `drifted ${distM(p0, tr.shown)} m`);
  assert.equal(tr.active(10 * 30_000), false, 'nothing to animate: the loop may sleep');
});

test('reduced motion: the pin sits on the newest fix, no coasting', () => {
  const tr = new MotionTrack();
  tr.push([at(0, 0), at(10_000, 180)], { now: 10_000, reduced: true });
  assert.ok(Math.abs(north(tr.frame(20_000)) - 180) < 0.01);
  tr.push([at(20_000, 360)], { now: 20_000, reduced: true });
  assert.ok(Math.abs(north(tr.frame(20_016)) - 360) < 0.01);
  assert.equal(tr.active(20_016), false);
});

test('a new place after a long silence snaps instead of sliding across town', () => {
  const tr = new MotionTrack();
  tr.push([at(0, 0, { speed: 0 })], { now: 0 });
  tr.frame(0);
  tr.push([at(3_600_000, 20_000, { speed: 0 })], { now: 3_600_000 });
  assert.ok(Math.abs(north(tr.frame(3_600_016)) - 20_000) < 0.01);
});

test('hidden tab: a long frame gap re-syncs with a slide, not a fast-forward burst', () => {
  const tr = new MotionTrack();
  tr.push([at(0, 0), at(11_000, 200), at(22_000, 400)], { now: 22_000 });
  tr.frame(22_000);
  const p = tr.frame(22_000 + 60_000); // tab was hidden a minute
  assert.ok(distM(p, tr.shown) < 0.01);
  const next = tr.frame(22_000 + 60_016);
  assert.ok(distM(p, next) < 2);
});

test('createMotion keeps one track per person and forgets departed ones', () => {
  const m = createMotion();
  m.push('a', [at(0, 0)], { now: 0 });
  m.push('b', [at(0, 0)], { now: 0 });
  m.keep(new Set(['a']));
  assert.deepEqual([...m.tracks.keys()], ['a']);
  assert.ok(m.frame('a', 16));
  assert.equal(m.frame('b', 16), null);
});

test('fallback: a person with no live fixes is drawn exactly at the row position', () => {
  const tr = new MotionTrack();
  const p = at(0, 50);
  tr.push([], { now: 5, fallback: { lat: p.lat, lon: p.lon, last_ms: 0, accuracy: 5 } });
  assert.ok(Math.abs(north(tr.frame(10)) - 50) < 0.01);
});

test('a parked loop woken by a new fix does not pay off seconds of correction in one frame', () => {
  const tr = new MotionTrack();
  tr.push([at(0, 0), at(12_000, 180)], { now: 12_000 });
  let now = 12_000;
  for (; now < 30_000; now += 16) tr.frame(now); // coasts, reaches the ceiling, would sleep
  now += 9_000; // asleep (no frames) until the next fix lands
  const before = tr.shown;
  tr.push([at(24_000, 360, { e: 60 })], { now });
  const p = tr.frame(now);
  assert.ok(distM(before, p) < 1, `jumped ${distM(before, p).toFixed(2)} m`);
});

test('first load with a newest fix older than LAG_MAX_MS sits on it: no replay of the arrival', () => {
  const t0 = 1_000_000;
  const list = [0, 10, 20, 30, 40].map((s) => at(t0 + s * 1000, s * 18));
  const newest = list[list.length - 1];
  const now = newest.ts + 150_000; // 2.5 min after the last fix (Vida at the YMCA)
  const tr = new MotionTrack();
  tr.push(list, { now });
  assert.equal(tr.vt, newest.ts, 'display time starts at the newest fix');
  assert.ok(Math.abs(north(tr.frame(now)) - north(newest)) < 1, 'pin is on the newest fix from the first frame');
  assert.ok(Math.abs(north(tr.frame(now + 5_000)) - north(newest)) < 1, 'and stays there');
  // Positive control: a fresh newest fix still starts playback behind it.
  const live = new MotionTrack();
  live.push(list, { now: newest.ts + 2_000 });
  assert.ok(live.vt < newest.ts, 'a live drive still plays back behind the newest fix');
});
