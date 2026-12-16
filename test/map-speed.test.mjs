/*
 * Distance between the household and drive speeds on the Map tab.
 * The rule under test: a number is shown only when the data can support it,
 * and otherwise NOTHING is shown (and, for distance, a plain "no recent
 * location" line). Coordinates are a fixture's, not anybody's.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  apartHtml, apartLine, dropSpikes, liveSpeedMps, mapHandleHtml, memberRow, pairSpeedMps,
  peopleMph, speedFacts, tripCardHtml, tripNav, tripRows, tripSpeeds,
} from '../web/assets/map-view.js';
import { liveSpeed, pairSpeedMps as srvPair, reportedSpeedMps, splitJourney } from '../dist/people.js';

const NOW = 1_800_000_000_000;
const LAT = 41.0, LON = -90.0;
const M_PER_DEG_LAT = 111_194.9;
/** A fix `north` metres north of the origin at `sec` seconds. */
const fx = (sec, north, extra = {}) => ({
  ts: NOW + sec * 1000, lat: LAT + north / M_PER_DEG_LAT, lon: LON, accuracy: 5, ...extra,
});
const person = (key, name, over = {}) => ({
  key, name, kind: 'person', locate: true, state: 'away', place_id: null, place_name: null,
  lat: LAT, lon: LON, accuracy: 5, distance_m: 5000, last_ms: NOW - 60_000, stale: false,
  gap: false, battery: 80, speed_mps: null, ...over,
});

/* ------------------------------------------------------------ pair speed */

test('pairSpeedMps: 300 m in 20 s is 15 m/s', () => {
  const v = pairSpeedMps(fx(0, 0), fx(20, 300));
  assert.ok(Math.abs(v - 15) < 0.05, String(v));
});

test('pairSpeedMps refuses jitter, too-close, too-far and impossible pairs', () => {
  assert.equal(pairSpeedMps(fx(0, 0, { accuracy: 30 }), fx(10, 40, { accuracy: 30 })), null, 'inside error radii');
  assert.equal(pairSpeedMps(fx(0, 0), fx(1, 500)), null, 'one second apart');
  assert.equal(pairSpeedMps(fx(0, 0), fx(600, 9000)), null, 'ten minutes apart is a guess');
  assert.equal(pairSpeedMps(fx(10, 0), fx(0, 100)), null, 'out of order');
  assert.equal(pairSpeedMps(fx(0, 0), fx(10, 5000)), null, '500 m/s is a teleport');
});

test('server pairSpeedMps agrees with the browser copy', () => {
  const a = fx(0, 0), b = fx(20, 300);
  assert.ok(Math.abs(srvPair(a, b) - pairSpeedMps(a, b)) < 0.05);
  assert.equal(srvPair(fx(0, 0), fx(10, 5000)), null);
});

/* ------------------------------------------------------------ live speed */

test('liveSpeed: reported speed wins, derived is the fallback', () => {
  const rep = liveSpeed([fx(0, 300, { speed: 20 }), fx(-20, 0)], NOW);
  assert.deepEqual(rep, { mps: 20, src: 'reported' });
  const der = liveSpeed([fx(0, 300), fx(-20, 0)], NOW + 5000);
  assert.equal(der.src, 'derived');
  assert.ok(Math.abs(der.mps - 15) < 0.05);
});

test('liveSpeed: stale newest fix gives nothing', () => {
  assert.equal(liveSpeed([fx(0, 300, { speed: 20 })], NOW + 200_000), null);
});

test('liveSpeed: invalid reported speed (-1, NaN, 500) is not used', () => {
  assert.equal(reportedSpeedMps({ speed: -1 }), null);
  assert.equal(reportedSpeedMps({ speed: NaN }), null);
  assert.equal(reportedSpeedMps({ speed: 500 }), null);
  assert.equal(liveSpeed([fx(0, 0, { speed: -1 })], NOW), null, 'nothing to derive from with a single fix');
});

test('liveSpeed: an outlier older fix is skipped for the next trustworthy one', () => {
  const r = liveSpeed([fx(0, 300), fx(-10, 90000), fx(-20, 0)], NOW);
  assert.equal(r.src, 'derived');
  assert.ok(Math.abs(r.mps - 15) < 0.05);
});

test('liveSpeed: a parked phone with only jitter gives nothing, not 0', () => {
  assert.equal(liveSpeed([fx(0, 8, { accuracy: 20 }), fx(-30, 0, { accuracy: 20 })], NOW), null);
});

test('liveSpeedMps: only at driving speed, only when recent', () => {
  const p = person('d', 'Devon', { speed_mps: 20, last_ms: NOW - 30_000 });
  assert.equal(liveSpeedMps(p, NOW), 20);
  assert.equal(liveSpeedMps({ ...p, speed_mps: 3 }, NOW), null, 'walking pace');
  assert.equal(liveSpeedMps(p, NOW + 300_000), null, 'aged out while the page was open');
  assert.equal(liveSpeedMps({ ...p, stale: true }, NOW), null);
  assert.equal(liveSpeedMps({ ...p, speed_mps: null }, NOW), null);
  assert.equal(peopleMph(20), '45 mph');
});

test('the live card shows the speed, a parked card does not', () => {
  const st = { people: [person('d', 'Devon', { speed_mps: 20 })], key: 'd', day: '2026-12-02', now: NOW };
  assert.match(mapHandleHtml(st), /45 mph/);
  assert.match(memberRow(st.people[0], 100, 'D', NOW, st), /45 mph/);
  st.people[0].speed_mps = 1;
  assert.doesNotMatch(mapHandleHtml(st), /mph/);
});

/* ------------------------------------------------------------ trip speed */

/** 20 fixes, 15 s apart, 15 m/s (225 m per step). */
const drive = (n = 20, step = 225, dt = 15) => Array.from({ length: n }, (_, i) => fx(i * dt, i * step));

test('tripSpeeds: steady 15 m/s drive averages and tops out at 15 m/s', () => {
  const s = tripSpeeds(drive());
  assert.ok(Math.abs(s.avg - 15) < 0.1);
  assert.ok(Math.abs(s.top - 15) < 0.1);
  assert.equal(speedFacts(s), 'avg 34 mph · top 34 mph');
});

test('tripSpeeds: the phone’s own speed is the top when it has one', () => {
  const pts = drive().map((p, i) => (i === 10 ? { ...p, speed: 31 } : p));
  assert.equal(tripSpeeds(pts).top, 31);
});

test('tripSpeeds: a single wild fix is dropped, not reported as top speed', () => {
  const pts = drive();
  pts[8] = fx(8 * 15, 8 * 225 + 3000);               // 3 km sideways for one reading
  const s = tripSpeeds(pts);
  assert.ok(s.top < 20, `top ${s.top}`);
  assert.equal(dropSpikes(pts).length, pts.length - 1);
});

test('tripSpeeds: an implausible reported speed is ignored', () => {
  const pts = drive().map((p, i) => (i === 3 ? { ...p, speed: 900 } : p));
  assert.ok(tripSpeeds(pts).top < 20);
});

test('tripSpeeds: a mostly-dashed route has no average (coverage), and nothing if nothing else', () => {
  const sparse = [fx(0, 0), fx(15, 225), fx(30, 450), fx(1800, 20000), fx(1815, 20225)];
  const s = tripSpeeds(sparse);
  assert.equal(s.avg, null);
  const two = tripSpeeds([fx(0, 0), fx(1800, 20000)]);
  assert.equal(two, null);
  assert.equal(speedFacts(two), '');
});

test('tripSpeeds: a thinned track only trusts the phone’s own readings', () => {
  assert.equal(tripSpeeds(drive(), { truncated: true }), null);
  const withRep = drive().map((p) => ({ ...p, speed: 14 }));
  assert.deepEqual(tripSpeeds(withRep, { truncated: true }), { avg: null, top: 14 });
});

test('tripSpeeds: fewer than two fixes is nothing', () => {
  assert.equal(tripSpeeds([]), null);
  assert.equal(tripSpeeds([fx(0, 0)]), null);
});

test('the trip card carries average and top beside distance, and omits them when unsupported', () => {
  const v = { id: 1, arrived_ms: NOW, left_ms: NOW + 285_000, place_id: null, kind: 'journey', lat: LAT, lon: LON };
  const rows = tripRows([v], drive(), NOW + 300_000);
  assert.match(tripCardHtml(tripNav(rows, rows[0].key), NOW + 300_000), /avg 34 mph · top 34 mph/);
  const bare = tripRows([v], [fx(0, 0), fx(285, 4000)], NOW + 300_000);
  assert.doesNotMatch(tripCardHtml(tripNav(bare, bare[0].key), NOW + 300_000), /mph/);
});

/*
 * 2026-12-16, Vida's card: "From Wolffs · 7:46 AM – 8:50 AM · 11 mi · 1h 4m ·
 * top 64 mph · The only trip · rough route". The shape of the real fixes: a
 * fix every ~11 s for 15 minutes at 40-64 mph, then parked somewhere unsaved
 * (fixes +1, +4, +9 min), then HA relaying the parked fix 40 min later. One
 * away row covered all of it. The server now cuts the row where it parked.
 */
test('a drive that parks somewhere unsaved: the card shows the drive, not the parking', () => {
  const MPS = 25;
  const pts = [];
  for (let s = 0; s <= 900; s += 11) pts.push(fx(s, s * MPS, { accuracy: 2, speed: s > 300 && s < 340 ? 28.6 : MPS }));
  for (const [s, dn] of [[960, 0], [1140, 15], [1440, 5], [3840, 15]]) pts.push(fx(s, 900 * MPS + dn, { accuracy: 7, speed: null }));
  const home = { id: 1, arrived_ms: NOW - 3_600_000, left_ms: NOW, place_id: 'wolffs', place_name: 'Wolffs', kind: 'stay', lat: LAT, lon: LON };
  const row = { id: 2, arrived_ms: NOW, left_ms: NOW + 3_840_000, place_id: null, place_name: 'Away', kind: 'journey',
    lat: LAT, lon: LON, minutes: 64, gap: false, area_name: null };
  const at = NOW + 4_000_000;
  const card = (visits) => { const rows = tripRows(visits, pts, at); const k = rows.find((r) => r.kind === 'journey').key; return tripCardHtml(tripNav(rows, k), at); };

  // Before: the whole row was the trip.
  const before = card([home, row]);
  assert.match(before, /1h 4m/);
  assert.match(before, /rough route/, 'the 40-minute parked silence was drawn as a dashed leg');
  assert.doesNotMatch(before, /avg/, 'too little of the row was moving for an average');

  // After: the server's split.
  const parts = splitJourney(row, pts);
  assert.deepEqual(parts.map((p) => p.kind), ['journey', 'stay']);
  const after = card([home, ...parts]);
  assert.match(after, /From Wolffs/);
  assert.match(after, /16 min/);
  assert.match(after, /avg 5\d mph · top 64 mph/);
  assert.match(after, /The only trip/);
  assert.doesNotMatch(after, /rough route/);
});

/* ---------------------------------------------------------- the household */

test('apartLine: both recent gives a straight-line distance and its age', () => {
  const d = person('d', 'Devon Swartz', { is_me: true, lat: LAT, lon: LON, last_ms: NOW - 60_000 });
  const v = person('v', 'Vida Swartz', { lat: LAT + 6800 / M_PER_DEG_LAT, lon: LON, last_ms: NOW - 5 * 60_000 });
  const l = apartLine([d, v], NOW);
  assert.equal(l.ok, true);
  assert.equal(l.text, 'Vida is 4.2 mi away');
  assert.match(l.sub, /straight line · 5 min ago/);
  assert.match(apartHtml([d, v], NOW), /Vida is 4\.2 mi away/);
});

test('apartLine: from the other seat, and with no seat at all', () => {
  const d = person('d', 'Devon Swartz', { lat: LAT, lon: LON });
  const v = person('v', 'Vida Swartz', { is_me: true, lat: LAT + 100 / M_PER_DEG_LAT, lon: LON });
  assert.equal(apartLine([d, v], NOW).text, 'Devon is 330 ft away');
  assert.match(apartLine([d, { ...v, is_me: false }], NOW).text, /Devon and Vida are 330 ft apart/);
});

test('apartLine: an old position is a visible "no recent location", never a distance', () => {
  const d = person('d', 'Devon Swartz', { is_me: true });
  const v = person('v', 'Vida Swartz', { stale: true, last_ms: NOW - 3 * 3_600_000 });
  const l = apartLine([d, v], NOW);
  assert.equal(l.ok, false);
  assert.equal(l.text, 'No recent location for Vida');
  assert.match(l.sub, /Vida 3h ago/);
  const none = person('v', 'Vida Swartz', { lat: null, lon: null, last_ms: null, stale: true });
  assert.equal(apartLine([d, none], NOW).text, 'No recent location for Vida');
  assert.match(apartLine([{ ...d, stale: true }, v], NOW).text, /Devon or Vida/);
});

test('apartLine: privacy — somebody the server did not send is not mentioned at all', () => {
  const d = person('d', 'Devon Swartz', { is_me: true });
  assert.equal(apartLine([d], NOW), null);
  assert.equal(apartHtml([d], NOW), '');
  const dog = person('m', 'Miley', { kind: 'tracker' });
  assert.equal(apartLine([d, dog], NOW), null, 'a dog is not a second person');
});
