/*
 * B7 together / apart (src/together.ts, Fun.recap().together, Fun.couple) and
 * A12 shared recap wording (src/fun-text.ts). Fake clocks; pause excluded;
 * unknown is never together.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.CASA_HA_URL = '';
const { togetherWeek, positionAt, coupleOf, togetherSince, TOGETHER_DEFAULTS } = await import('../dist/together.js');
const { togetherLine, recapPush } = await import('../dist/fun-text.js');

const MIN = 60_000; const HOUR = 3_600_000; const DAY = 24 * HOUR;
const HOME = { id: 'home', name: 'Home', lat: 41.5, lon: -93.6, radius_m: 100, icon: 'home', ha_zone: 'zone.home' };
const BAR = { id: 'bar', name: 'Bistro', lat: 41.52, lon: -93.62, radius_m: 80, icon: 'food', ha_zone: null };
const PLACES = [HOME, BAR];
const M = 1 / 111_195;
const off = (o, n, e = 0) => ({ lat: o.lat + n * M, lon: o.lon + e * M / Math.cos((o.lat * Math.PI) / 180) });
const fx = (ts, p, accuracy = 10) => ({ ts, lat: p.lat, lon: p.lon, accuracy, speed: null });
// Local midnight in Chicago for 2026-12-01 (CST, UTC-6).
const D0 = Date.UTC(2026, 11, 1, 6, 0);
const at = (day, h, m = 0) => D0 + day * DAY + h * HOUR + m * MIN;
const base = { places: PLACES, homeId: 'home', tz: 'America/Chicago' };

/** Both silent at Home all of day 0 (held by the place), then out together at the bistro 18:00-20:00 on day 1. */
function tracks() {
  const a = [fx(at(0, 0), HOME)]; const b = [fx(at(0, 0), off(HOME, 20))];
  for (let t = at(1, 18); t <= at(1, 20); t += 10 * MIN) { a.push(fx(t, off(BAR, 5))); b.push(fx(t, off(BAR, 30, 10))); }
  a.push(fx(at(1, 20, 30), HOME)); b.push(fx(at(1, 20, 30), HOME));
  return { a, b };
}

test('togetherWeek: hours together at home, an evening out together; the evening is counted once', () => {
  const { a, b } = tracks();
  const w = togetherWeek({ ...base, a, b, from: at(0, 0), to: at(2, 0) });
  assert.equal(w.evenings_out, 1);
  assert.ok(Math.abs(w.out_h - 2.5) < 0.2, `out ${w.out_h}`);        // fresh window (15 min) after the last bistro fix
  // A silent phone at Home is believed for 12 h (People's HELD rule), then unknown: 12 h on day 0 + 3.5 h after the bistro.
  assert.ok(Math.abs(w.home_h - 15.5) < 0.3, `home ${w.home_h}`);
  assert.equal(togetherLine(w), `1 evening out together, ${Math.round(w.home_h)} h together at home`);
});

test('togetherWeek: PAUSE excluded: a paused stretch counts as nothing, for either person', () => {
  const { a, b } = tracks();
  const all = togetherWeek({ ...base, a, b, from: at(0, 0), to: at(2, 0) });
  const p = togetherWeek({ ...base, a, b, from: at(0, 0), to: at(2, 0), pausesB: [[at(0, 0), at(1, 0)]] });
  assert.ok(Math.abs((all.together_h - p.together_h) - 12) < 0.1, `the paused day (12 h believed) is not counted: ${all.together_h} vs ${p.together_h}`);
  assert.ok(p.home_h < 4, `only the 3.5 h after the bistro remain: ${p.home_h}`);
  assert.ok(Math.abs((all.known_h - p.known_h) - 12) < 0.1);
  const evening = togetherWeek({ ...base, a, b, from: at(0, 0), to: at(2, 0), pausesA: [[at(1, 17), at(1, 21)]] });
  assert.equal(evening.evenings_out, 0, 'paused through the evening: no evening out');
});

test('togetherWeek: apart, stale and rough data are never "together"', () => {
  const far = { a: [fx(at(1, 18), BAR)], b: [fx(at(1, 18), HOME)] };
  assert.equal(togetherWeek({ ...base, ...far, from: at(1, 18), to: at(1, 20) }).together_h, 0, 'different places');
  // Same coarse area but one fix is 5 hours old and not at a saved place: no position, nothing counted.
  const old = { a: [fx(at(1, 12), off(BAR, 500)), fx(at(1, 17, 55), off(BAR, 510))], b: [fx(at(1, 12), off(BAR, 500))] };
  const w = togetherWeek({ ...base, ...old, from: at(1, 17), to: at(1, 20) });
  assert.ok(w.known_h < 0.5, `unknown is not counted (${w.known_h})`);
  assert.equal(w.evenings_out, 0);
  const rough = { a: [fx(at(1, 18), off(BAR, 500), 900)], b: [fx(at(1, 18), off(BAR, 500), 900)] };
  assert.equal(togetherWeek({ ...base, ...rough, from: at(1, 18), to: at(1, 19) }).known_h, 0);
});

test('togetherWeek: a short stop out together is not an evening; 100 m is the line', () => {
  const a = []; const b = [];
  const spot = off(HOME, 900);   // not a saved place: only fresh fixes count
  for (let t = at(2, 18); t <= at(2, 18, 20); t += 5 * MIN) { a.push(fx(t, spot)); b.push(fx(t, off(spot, 0, 60))); }
  assert.equal(togetherWeek({ ...base, a, b, from: at(2, 17), to: at(2, 22) }).evenings_out, 0, '20 min is not an evening out');
  const apart = []; const bb = [];
  for (let t = at(2, 18); t <= at(2, 20); t += 5 * MIN) { apart.push(fx(t, off(HOME, 600))); bb.push(fx(t, off(HOME, 600, 160))); }
  assert.equal(togetherWeek({ ...base, a: apart, b: bb, from: at(2, 18), to: at(2, 20) }).together_h, 0, '160 m apart');
  assert.equal(positionAt([], at(1, 1), PLACES), null);
});

test('togetherLine and the shared recap wording: no winners, no names, no ranking', () => {
  assert.equal(togetherLine({ evenings_out: 3, home_h: 41.2, out_h: 9 }), '3 evenings out together, 41 h together at home');
  assert.equal(togetherLine({ evenings_out: 0, home_h: 0, out_h: 0.2 }), null);
  const p = recapPush({ miles: 263.4, top_place: 'Hy-Vee', together: '3 evenings out together, 41 h together at home' });
  assert.equal(p.title, 'Your week together 🗓️');
  assert.equal(p.body, 'Together this week: 263 miles, 3 evenings out together, 41 h together at home, favourite spot: Hy-Vee');
  assert.doesNotMatch(JSON.stringify(p), /warrior|homebody|winner|most |explorer/i);
  assert.match(recapPush({ miles: 0, top_place: null }).body, /quiet week/i);
});

// -------------------------------------------------------------- couple ---

const NOW = at(3, 19);
const row = (key, p, o = {}) => ({ key, name: key, kind: 'person', lat: p.lat, lon: p.lon, accuracy: 10, last_ms: NOW - MIN, paused: null, ...o });

test('coupleOf: within ~100 m on fresh unpaused fixes; every other case is null', () => {
  const a = row('devon', off(BAR, 0)); const b = row('vida', off(BAR, 60));
  const c = coupleOf([a, b], NOW, 45 * MIN);
  assert.deepEqual(c.keys, ['devon', 'vida']); assert.equal(c.distance_m, 60);
  assert.equal(coupleOf([a, row('vida', off(BAR, 150))], NOW, 45 * MIN), null, 'apart');
  assert.equal(coupleOf([a, { ...b, last_ms: NOW - 50 * MIN }], NOW, 45 * MIN), null, 'stale');
  assert.equal(coupleOf([a, { ...b, paused: { since_ms: 1 } }], NOW, 45 * MIN), null, 'paused');
  assert.equal(coupleOf([a, { ...b, accuracy: 400 }], NOW, 45 * MIN), null, 'rough');
  assert.equal(coupleOf([a, { ...b, last_ms: NOW + HOUR }], NOW, 45 * MIN), null, 'future');
  assert.equal(coupleOf([a], NOW, 45 * MIN), null, 'one person');
  assert.equal(coupleOf([a, b, row('miley', off(BAR, 0), { kind: 'tracker' })], NOW, 45 * MIN).keys.length, 2, 'a collar is not a third person');
  assert.equal(coupleOf([a, b, row('x', off(BAR, 0))], NOW, 45 * MIN), null, 'three people: no couple');
});

test('togetherSince: back to when they met, stopping at the first apart or paused instant', () => {
  const a = [fx(NOW - 3 * HOUR, off(BAR, 1000)), fx(NOW - 100 * MIN, off(BAR, 0))];
  const b = [fx(NOW - 3 * HOUR, off(BAR, 2000)), fx(NOW - 100 * MIN, off(BAR, 50))];
  for (let t = NOW - 90 * MIN; t <= NOW; t += 10 * MIN) { a.push(fx(t, off(BAR, 0))); b.push(fx(t, off(BAR, 40))); }
  const s = togetherSince(a, b, NOW, 12 * HOUR, PLACES);
  assert.ok(s !== null && NOW - s >= 95 * MIN && NOW - s <= 105 * MIN, `since ${(NOW - s) / MIN} min ago`);
  assert.equal(togetherSince(a, b, NOW, 12 * HOUR, PLACES, [[NOW - 30 * MIN, NOW - 20 * MIN]]) !== null, true);
  assert.ok(togetherSince(a, b, NOW, 12 * HOUR, PLACES, [[NOW - 30 * MIN, NOW - 20 * MIN]]) > NOW - 20 * MIN - 1, 'a pause cuts the stretch');
  assert.equal(togetherSince([fx(NOW - MIN, off(BAR, 0))], [fx(NOW - MIN, off(BAR, 500))], NOW, HOUR, PLACES), null);
  assert.equal(TOGETHER_DEFAULTS.togetherM, 100);
});
