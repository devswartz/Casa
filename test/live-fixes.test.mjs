/*
 * The server half of live tracking (docs/live-tracking.md): the relay-free
 * live fixes and heading on /api/v1/people rows, and when they are withheld.
 * Synthetic coordinates only.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.CASA_LOCATION_MIN_METRES = '0';
process.env.CASA_LOCATION_MIN_SEC = '0';
process.env.CASA_LOCATION_KEEP_DAYS = '0';
process.env.CASA_LOCATION_BACKFILL_DAYS = '0';
process.env.CASA_LOCATION_PUSH_HA = 'false';
process.env.CASA_LOCATION_STALE_SEC = '2700';
process.env.CASA_HA_URL = '';
process.env.CASA_HA_TOKEN = '';

const { People, liveFixes, liveHeading, LIVE_FIXES_MS, LIVE_FIXES_MAX, LIVE_RELAY_MS } = await import('../dist/people.js');

const BASE = { lat: 41.5, lon: -93.6 };
const north = (m) => ({ lat: BASE.lat + m / 111195, lon: BASE.lon });
const east = (m, n = 0) => ({ lat: BASE.lat + n / 111195, lon: BASE.lon + m / (111195 * Math.cos((BASE.lat * Math.PI) / 180)) });

const ios = (ts, m, o = {}) => ({ ts, ...north(m), accuracy: 3, speed: 18, course: 0, source: 'casa:ios', ...o });
const ha = (ts, pos, o = {}) => ({ ts, ...pos, accuracy: 3, speed: null, course: null, source: 'ha:device_tracker.phone', ...o });

test('liveFixes drops the HA relay of the phone\'s own fix, keeps HA\'s own readings', () => {
  const rows = [ios(0, 0), ios(11_000, 200), ha(11_800, north(200)), ha(21_000, north(380)), ios(22_000, 400)];
  const out = liveFixes(rows);
  assert.deepEqual(out.map((f) => f.ts), [0, 11_000, 21_000, 22_000]);
  assert.equal(out[1].speed, 18, 'the newest fix at 11 s still carries the phone\'s speed');
});

test('liveFixes: a relay older than RELAY_MS is a real return, not a copy', () => {
  const out = liveFixes([ios(0, 0, { speed: 0 }), ha(LIVE_RELAY_MS + 1, north(0))]);
  assert.equal(out.length, 2);
});

test('liveFixes: an HA fix older than the newest casa fix cannot be the live position', () => {
  const out = liveFixes([ios(10_000, 100), ha(5_000, north(30)), ios(20_000, 300)]);
  // Sorted, the HA row is BEFORE the casa row at 10 s, so it stays as history; nothing after the newest casa fix is older than it.
  assert.deepEqual(out.map((f) => f.ts), [5_000, 10_000, 20_000]);
  const interleaved = liveFixes([ios(10_000, 100), ha(10_000, north(30))]);
  assert.deepEqual(interleaved.map((f) => f.source ?? 'x'), ['x'], 'one per timestamp, the casa one');
  assert.equal(interleaved[0].lat, north(100).lat);
});

test('liveFixes normalises: invalid course and speed become null, capped length', () => {
  const out = liveFixes([ios(0, 0, { course: -1, speed: -1 })]);
  assert.equal(out[0].course, null);
  assert.equal(out[0].speed, null);
  const many = Array.from({ length: 40 }, (_, i) => ios(i * 1000, i * 10));
  assert.equal(liveFixes(many).length, LIVE_FIXES_MAX);
  assert.equal(liveFixes(many).at(-1).ts, 39_000, 'the newest are kept');
});

test('liveHeading: the phone\'s course while moving, else the last real displacement, else null', () => {
  assert.equal(liveHeading(liveFixes([ios(0, 0), ios(11_000, 200, { course: 87.5 })])), 87.5);
  const derived = liveHeading(liveFixes([ios(0, 0, { course: null, speed: null }), { ts: 11_000, ...east(200), accuracy: 3, speed: null, course: null, source: 'casa:ios' }]));
  assert.ok(Math.abs(derived - 90) < 0.5, `derived ${derived}`);
  assert.equal(liveHeading(liveFixes([ios(0, 0, { speed: 0 }), ios(11_000, 2, { speed: 0.2 })])), null, 'stopped');
  assert.equal(liveHeading(liveFixes([ios(0, 0, { speed: null, course: null }), ios(11_000, 2, { speed: null, course: null })])), null, 'jitter is not a heading');
  assert.equal(liveHeading([]), null);
});

function store() {
  const dir = mkdtempSync(join(tmpdir(), 'casa-livefix-'));
  const fakeHa = { states: new Map(), onState: () => () => {}, areaOf: () => null, callService() { throw new Error('no HA calls in tests'); } };
  const roster = [{ key: 'person_one', name: 'Person One', ha_person: 'person.person_one', trackers: [], battery: null, geocode: null, visible_to: ['admin'] }];
  const people = new People(dir, roster, fakeHa, () => {});
  return { people, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test('/people rows carry relay-free live fixes and a heading while moving', () => {
  const { people, done } = store();
  try {
    const t = Date.now() - 30_000;
    people.ingest({ person: 'person_one', ts_ms: t, ...north(0), accuracy: 3, speed: 18, course: 0, source: 'casa:ios' });
    people.ingest({ person: 'person_one', ts_ms: t + 11_000, ...north(200), accuracy: 3, speed: 18, course: 0, source: 'casa:ios' });
    people.ingest({ person: 'person_one', ts_ms: t + 11_800, ...north(200), accuracy: 3, source: 'ha:device_tracker.phone' });
    const row = people.one('person_one');
    assert.deepEqual(row.live_fixes.map((f) => f.ts), [t, t + 11_000]);
    assert.equal(row.heading_deg, 0);
    assert.equal(row.speed_mps, 18, 'the relay no longer hides the reported speed');
    assert.equal(row.speed_src, 'reported');
    // Window: a fix more than LIVE_FIXES_MS older than NOW is not sent.
    people.ingest({ person: 'person_one', ts_ms: t + 11_000 + LIVE_FIXES_MS - 40_000, ...north(2000), accuracy: 3, speed: 18, course: 0, source: 'casa:ios' });
    const later = people.one('person_one');
    assert.ok(later.live_fixes.length >= 1 && later.live_fixes.every((f) => Date.now() - f.ts <= LIVE_FIXES_MS));
  } finally { done(); }
});

test('paused: no live fixes, no heading — the position stays the pre-pause one', () => {
  const { people, done } = store();
  try {
    const t = Date.now() - 20_000;
    people.ingest({ person: 'person_one', ts_ms: t, ...north(0), accuracy: 3, speed: 18, course: 0, source: 'casa:ios' });
    people.ingest({ person: 'person_one', ts_ms: t + 11_000, ...north(200), accuracy: 3, speed: 18, course: 0, source: 'casa:ios' });
    assert.equal(people.one('person_one').live_fixes.length, 2, 'positive control: fixes are sent before the pause');
    people.pause('person_one', null, 'person_one');
    const row = people.one('person_one');
    assert.deepEqual(row.live_fixes, []);
    assert.equal(row.heading_deg, null);
  } finally { done(); }
});

test('stale: an old fix sends no live fixes', () => {
  const { people, done } = store();
  try {
    const t = Date.now() - 3 * 3600_000;
    people.ingest({ person: 'person_one', ts_ms: t, ...north(0), accuracy: 3, speed: 18, course: 0, source: 'casa:ios' });
    people.ingest({ person: 'person_one', ts_ms: t + 11_000, ...north(200), accuracy: 3, speed: 18, course: 0, source: 'casa:ios' });
    const row = people.one('person_one');
    assert.equal(row.stale, true);
    assert.deepEqual(row.live_fixes, []);
  } finally { done(); }
});

test('live_fixes are windowed on now, not on the newest fix: a parked phone replays nothing', () => {
  const { people, done } = store();
  try {
    const t = Date.now() - 150_000;
    people.ingest({ person: 'person_one', ts_ms: t - 20_000, ...north(0), accuracy: 3, speed: 18, course: 0, source: 'casa:ios' });
    people.ingest({ person: 'person_one', ts_ms: t, ...north(200), accuracy: 3, speed: 18, course: 0, source: 'casa:ios' });
    const row = people.one('person_one');
    assert.deepEqual(row.live_fixes, [], 'newest fix is 150 s old: nothing inside the last 120 s');
    const t2 = Date.now() - 10_000;
    people.ingest({ person: 'person_one', ts_ms: t2, ...north(400), accuracy: 3, speed: 18, course: 0, source: 'casa:ios' });
    assert.ok(people.one('person_one').live_fixes.length >= 1, 'positive control: a fresh fix is sent');
  } finally { done(); }
});

test('late HA relay: same lat/lon/accuracy as an earlier casa:ios fix, 48 min late, is refused; new coords are kept', () => {
  const { people, done } = store();
  try {
    const t = Date.now() - 3 * 3600_000;
    const key = 'person_one';
    assert.equal(people.ingest({ person: key, ts_ms: t, ...north(0), accuracy: 3, speed: 5, course: 0, source: 'casa:ios' }).stored, true);
    const late = people.ingest({ person: key, ts_ms: t + 48 * 60_000, ...north(0), accuracy: 3, source: 'ha:device_tracker.phone' });
    assert.equal(late.stored, false);
    assert.equal(late.reason, 'late_relay');
    // Different accuracy, or different coordinates: real HA readings, kept.
    assert.equal(people.ingest({ person: key, ts_ms: t + 50 * 60_000, ...north(0), accuracy: 9, source: 'ha:device_tracker.phone' }).stored, true);
    assert.equal(people.ingest({ person: key, ts_ms: t + 52 * 60_000, ...north(500), accuracy: 3, source: 'ha:device_tracker.phone' }).stored, true);
    // Outside the 6 h window it is no longer a relay (a casa fix 8 h ago, same coords).
    const t0 = Date.now() - 8 * 3600_000;
    people.ingest({ person: key, ts_ms: t0, ...north(900), accuracy: 3, source: 'casa:ios' });
    assert.equal(people.ingest({ person: key, ts_ms: Date.now() - 60_000 * 5, ...north(900), accuracy: 3, source: 'ha:device_tracker.phone' }).stored, true, 'positive control: a copy beyond the window is kept');
  } finally { done(); }
});

test('track() skips an already-stored late HA relay but keeps the row', () => {
  const { people, done } = store();
  try {
    const t = Date.now() - 4 * 3600_000;
    const key = 'person_one';
    people.ingest({ person: key, ts_ms: t, ...north(0), accuracy: 3, source: 'casa:ios' });
    people.db.prepare(
      `INSERT INTO location_points (person,ts,lat,lon,accuracy,source) VALUES (?,?,?,?,?,?)`,
    ).run(key, t + 48 * 60_000, north(0).lat, north(0).lon, 3, 'ha:device_tracker.phone');
    people.db.prepare(
      `INSERT INTO location_points (person,ts,lat,lon,accuracy,source) VALUES (?,?,?,?,?,?)`,
    ).run(key, t + 60 * 60_000, north(300).lat, north(300).lon, 3, 'ha:device_tracker.phone');
    const { track } = people.track(key, t - 1000, Date.now(), 100);
    assert.deepEqual(track.map((p) => p.ts), [t, t + 60 * 60_000]);
    assert.equal(people.db.prepare('SELECT COUNT(*) n FROM location_points').get().n, 3);
  } finally { done(); }
});
