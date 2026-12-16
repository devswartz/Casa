/*
 * The store half of the People feature.
 *
 * No network, no Home Assistant, and NOT ONE real service call: the default
 * fake upstream throws if anything reaches for `callService`. A test script in
 * this repo has twice ended up calling a real lock, and this module is the one
 * that can push a presence fix into HA — where a wrong arrival opens a garage
 * door. One suite below turns the push ON, and it uses a RECORDING fake that
 * still touches nothing; that suite exists because the `casa:*` source guard is
 * the only thing standing between this module and an HA→casa→HA loop.
 *
 * The env has to be set before `dist/people.js` is imported, because config.js
 * reads process.env once at module load and ESM hoists static imports above
 * every statement in the file. Hence the dynamic import.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import Database from 'better-sqlite3';

process.env.CASA_LOCATION_MIN_METRES = '25';
process.env.CASA_LOCATION_MIN_SEC = '60';
process.env.CASA_LOCATION_KEEP_DAYS = '0';
// A backfill would reach for HA's REST recorder. Off everywhere in here.
process.env.CASA_LOCATION_BACKFILL_DAYS = '0';
process.env.CASA_LOCATION_PUSH_HA = 'false';
process.env.CASA_LOCATION_STALE_SEC = '2700';
process.env.CASA_LOCATION_EXIT_MARGIN_M = '50';
process.env.CASA_LOCATION_PLACE_ACCURACY_MAX = '250';
process.env.CASA_LOCATION_MIN_DWELL_SEC = '180';
process.env.CASA_HA_URL = '';
process.env.CASA_HA_TOKEN = '';

const {
  People, loadPeople, haversineM, bearingOf, resolvePlace, shouldStore, thinTrack,
  LocateLimiter, LOCATE_MESSAGE, LOCATE_SERVICE_PREFIX, fixesInVisit, locateServiceOk,
  visitKind, splitJourney, JOURNEY_STOP_MIN_MS,
} = await import('../dist/people.js');
const { env } = await import('../dist/config.js');

const here = dirname(fileURLToPath(import.meta.url));

// ------------------------------------------------------------- scaffolding ---

const HOME = { lat: 41.5000, lon: -93.6000 };
const WORK = { lat: 41.5500, lon: -93.6500 };
const MID = { lat: 41.5250, lon: -93.6250 };
const OFFICE = { lat: 41.5400, lon: -93.6400 };

/** `m` metres due north of `base`. One degree of latitude is 111195 m. */
const north = (base, m) => ({ lat: base.lat + m / 111195, lon: base.lon });

const PEOPLE = [
  { key: 'person_one', name: 'Person One', ha_person: 'person.person_one',
    trackers: ['device_tracker.person_one_router', 'device_tracker.person_one_phone'],
    battery: 'sensor.person_one_phone_battery_level',
    geocode: 'sensor.person_one_phone_geocoded_location',
    visible_to: ['admin', 'member'] },
  { key: 'person_two', name: 'Person Two', ha_person: 'person.person_two',
    trackers: ['device_tracker.person_two_phone'], battery: null, geocode: null,
    visible_to: ['admin', 'member'] },
];

/**
 * Enough of HaClient to drive the subscriber, and nothing that can call out.
 * `states` is written before listeners fire, exactly as ha.ts does it.
 */
function fakeHa({ record = false } = {}) {
  const listeners = new Set();
  return {
    states: new Map(),
    calls: [],
    onState(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    areaOf: () => null,
    callService(domain, service, data) {
      if (!record) throw new Error('a test called an HA service — see hard rule 2');
      this.calls.push({ domain, service, data });
      return Promise.resolve({ status: 200, body: null });
    },
    emit(entity_id, state, attributes = {}, lastUpdated = new Date().toISOString()) {
      const s = { entity_id, state, attributes, last_updated: lastUpdated, last_changed: lastUpdated };
      this.states.set(entity_id, s);
      for (const fn of listeners) fn(s);
    },
    /** Seed a state without notifying, optionally stamped in the past. */
    put(entity_id, state, attributes = {}, lastUpdated = new Date().toISOString()) {
      this.states.set(entity_id, { entity_id, state, attributes,
        last_updated: lastUpdated, last_changed: lastUpdated });
    },
  };
}

const dirs = [];
function store({ seedPlaces = true, ha = fakeHa(), roster = PEOPLE } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'casa-people-'));
  dirs.push(dir);
  const people = new People(dir, roster, ha, () => {});
  if (seedPlaces) {
    people.upsertPlace({ name: 'Home', lat: HOME.lat, lon: HOME.lon, radius_m: 100, icon: 'home' });
    people.upsertPlace({ name: 'Work', lat: WORK.lat, lon: WORK.lon, radius_m: 150 });
  }
  const db = new Database(join(dir, 'casa.db'));
  return { dir, ha, people, db };
}

process.on('exit', () => {
  for (const d of dirs) { try { rmSync(d, { recursive: true, force: true }); } catch { /* temp */ } }
});

/** A fresh temp directory, cleaned up with the rest on exit. */
function scratchFor(tag) {
  const d = mkdtempSync(join(tmpdir(), `casa-people-${tag}-`));
  dirs.push(d);
  return d;
}

const openVisits = (db, person) => db
  .prepare('SELECT * FROM place_visits WHERE person=? AND left_ms IS NULL').all(person);
const allVisits = (db, person) => db
  .prepare('SELECT * FROM place_visits WHERE person=? ORDER BY arrived_ms ASC, id ASC').all(person);
const points = (db, person) => db
  .prepare('SELECT * FROM location_points WHERE person=? ORDER BY ts ASC').all(person);

/**
 * Every invariant the visit chain has to hold, all the time.
 *
 * Asserted after each step of the property test and reused by the targeted
 * ones, because each of these has been violated at least once by a version of
 * this module that looked fine on its own test.
 */
function checkChain(db, person, where = '') {
  const v = allVisits(db, person);
  const tag = `${person}${where ? ` @ ${where}` : ''}`;
  const open = v.filter((r) => r.left_ms === null);
  assert.ok(open.length <= 1, `${tag}: ${open.length} open visits`);
  if (v.length) {
    assert.equal(open.length, 1, `${tag}: ${v.length} visits and none open`);
    assert.equal(v.at(-1).id, open[0].id, `${tag}: the open visit is not the last`);
  }
  for (const r of v) {
    if (r.left_ms !== null) {
      assert.ok(r.left_ms > r.arrived_ms,
        `${tag}: visit ${r.id} has length ${r.left_ms - r.arrived_ms}`);
    }
  }
  for (let i = 0; i < v.length - 1; i++) {
    assert.equal(v[i].left_ms, v[i + 1].arrived_ms,
      `${tag}: visit ${v[i].id} does not meet ${v[i + 1].id}`);
  }
  // Half-open intervals: no stored fix may fall inside two stays at once.
  for (const pt of points(db, person)) {
    const covering = v.filter((r) => pt.ts >= r.arrived_ms
      && (r.left_ms === null || pt.ts < r.left_ms));
    assert.ok(covering.length <= 1, `${tag}: point ${pt.ts} is inside ${covering.length} visits`);
  }
  return v;
}

const T0 = Date.UTC(2026, 10, 20, 8, 0, 0);
const MIN = 60_000;
const HOUR = 3_600_000;

/**
 * A base timestamp `spanMin` minutes ago, for fixtures that are about the
 * PRESENT rather than about a fixed historical day.
 *
 * `one()` now reads a quiet phone with no named place as unreported rather
 * than "away", on the same VISIT_GAP_MS threshold the derivation uses. A
 * fixture pinned to a date eight days in the past is permanently quiet by
 * that rule, so anything asserting on live state has to be anchored to now.
 */
const recent = (spanMin) => Date.now() - spanMin * MIN;

/** Mirrors VISIT_GAP_MS in people.ts, which is module-private by design. */
const VISIT_GAP_MS = 2 * HOUR;

// -------------------------------------------------------------------- pure ---

test('haversine matches known distances', () => {
  // One degree of longitude on the equator, R=6371 km: 111.195 km.
  assert.ok(Math.abs(haversineM(0, 0, 0, 1) - 111_195) < 20);
  assert.ok(Math.abs(haversineM(41, -93, 42, -93) - 111_195) < 20);
  // Shrinks with cos(lat): at 41° a degree of longitude is ~83.9 km.
  assert.ok(Math.abs(haversineM(41, -93, 41, -92) - 83_900) < 400);
  assert.equal(haversineM(41.5, -93.6, 41.5, -93.6), 0);
  // The local scale the throttle actually works at.
  const d = haversineM(HOME.lat, HOME.lon, HOME.lat + 0.00025, HOME.lon);
  assert.ok(d > 25 && d < 30, `expected ~28 m, got ${d}`);
  // And the helper the place tests lean on is accurate to the metre.
  for (const m of [40, 130, 300, 900]) {
    assert.ok(Math.abs(haversineM(HOME.lat, HOME.lon, north(HOME, m).lat, north(HOME, m).lon) - m) < 1);
  }
});

test('bearing lands in the right quadrant', () => {
  assert.equal(bearingOf(0, 0, 1, 0), 'N');
  assert.equal(bearingOf(0, 0, 0, 1), 'E');
  assert.equal(bearingOf(0, 0, -1, 0), 'S');
  assert.equal(bearingOf(0, 0, 0, -1), 'W');
  assert.equal(bearingOf(0, 0, 1, 1), 'NE');
  assert.equal(bearingOf(0, 0, -1, 1), 'SE');
  assert.equal(bearingOf(0, 0, -1, -1), 'SW');
  assert.equal(bearingOf(0, 0, 1, -1), 'NW');
  assert.equal(bearingOf(HOME.lat, HOME.lon, HOME.lat + 1, HOME.lon), 'N');
  assert.equal(bearingOf(HOME.lat, HOME.lon, HOME.lat, HOME.lon - 1), 'W');
});

test('resolvePlace: the smallest radius wins where places overlap', () => {
  const places = [
    { id: 'home', name: 'Home', lat: HOME.lat, lon: HOME.lon, radius_m: 100, icon: null, ha_zone: 'zone.home' },
    { id: 'neighbourhood', name: 'Neighbourhood', lat: HOME.lat, lon: HOME.lon, radius_m: 2000, icon: null, ha_zone: null },
    { id: 'work', name: 'Work', lat: WORK.lat, lon: WORK.lon, radius_m: 150, icon: null, ha_zone: null },
  ];
  // Dead centre of both home and the wrapper: home must win, or every arrival
  // home collapses into a stay in the wrapper and the timeline loses its edge.
  assert.equal(resolvePlace(places, HOME.lat, HOME.lon).id, 'home');
  const near = north(HOME, 300);
  assert.equal(resolvePlace(places, near.lat, near.lon).id, 'neighbourhood');
  assert.equal(resolvePlace(places, WORK.lat, WORK.lon).id, 'work');
  assert.equal(resolvePlace(places, 41.8, -93.9), null);
  assert.equal(resolvePlace([], HOME.lat, HOME.lon), null);
  // Exactly on the boundary counts as inside: enter at `d <= radius_m`.
  const edge = north(HOME, 100);
  assert.equal(resolvePlace([places[0]], edge.lat, edge.lon).id, 'home');
  const justOut = north(HOME, 101);
  assert.equal(resolvePlace([places[0]], justOut.lat, justOut.lon), null);
});

test('shouldStore: all four ways in, and the one way out', () => {
  const prev = { ts: T0, lat: HOME.lat, lon: HOME.lon, accuracy: 5 };
  assert.equal(shouldStore(null, { ts: T0, ...HOME }, 25, 60, false), true);
  // The place changed — even two metres away. This is the branch that matters:
  // an arrival that lands next to the last fix is exactly the point the
  // timeline is built from, and dropping it leaves the previous visit open.
  assert.equal(shouldStore(prev, { ts: T0 + 1000, lat: HOME.lat + 0.00002, lon: HOME.lon },
    25, 60, true), true);
  assert.equal(shouldStore(prev, { ts: T0 + 60_000, ...HOME }, 25, 60, false), true);
  assert.equal(shouldStore(prev, { ts: T0 + 1000, lat: HOME.lat + 0.001, lon: HOME.lon },
    25, 60, false), true);
  assert.equal(shouldStore(prev, { ts: T0 + 1000, lat: HOME.lat + 0.00002, lon: HOME.lon },
    25, 60, false), false);
  assert.equal(shouldStore(prev, { ts: T0 + 59_999, ...HOME }, 25, 60, false), false);
  assert.equal(shouldStore(prev, { ts: T0 + 60_000, ...HOME }, 25, 60, false), true);
  // Distance boundary, both sides of 25 m.
  const p24 = north(prev, 24);
  const p26 = north(prev, 26);
  assert.equal(shouldStore(prev, { ts: T0 + 1000, ...p24 }, 25, 60, false), false);
  assert.equal(shouldStore(prev, { ts: T0 + 1000, ...p26 }, 25, 60, false), true);
});

test('thinTrack keeps the endpoints and the corners', () => {
  const pts = [];
  for (let i = 0; i < 50; i++) pts.push({ ts: T0 + i * 1000, lat: 41.5, lon: -93.6 + i * 0.001, accuracy: 5 });
  for (let i = 0; i < 50; i++) pts.push({ ts: T0 + (50 + i) * 1000, lat: 41.5 + i * 0.001, lon: -93.551 - i * 0.001, accuracy: 5 });
  const apex = pts[49];

  assert.deepEqual(thinTrack(pts, 200), pts, 'under the cap, nothing is touched');
  assert.equal(thinTrack(pts, 0).length, 0);
  assert.deepEqual(thinTrack(pts, 1), [pts[0]]);
  assert.deepEqual(thinTrack(pts, 2), [pts[0], pts[99]]);

  const thin = thinTrack(pts, 5);
  assert.equal(thin.length, 5);
  assert.deepEqual(thin[0], pts[0], 'first point kept');
  assert.deepEqual(thin[4], pts[99], 'last point kept');
  assert.ok(thin.some((p) => p.ts === apex.ts), 'the corner was cut off the track');
  for (let i = 1; i < thin.length; i++) assert.ok(thin[i].ts > thin[i - 1].ts);
  for (const p of thin) assert.ok(pts.some((q) => q.ts === p.ts));
});

// ----------------------------------------------------------- the ha stream ---

test('a tracker with no coordinates never produces a point', () => {
  // A person entity can be driven by a router-based tracker: it reports
  // `home` / `not_home` and nothing else. Treating that as a position would
  // plot the person at 0,0 or teleport them across town on a presence flip.
  const { ha, people, db } = store();
  people.start();
  ha.emit('device_tracker.person_one_router', 'home', { source_type: 'router' });
  assert.equal(points(db, 'person_one').length, 0);
  assert.equal(people.one('person_one').state, 'unknown');
  assert.equal(people.one('person_one').stale, true);

  ha.emit('device_tracker.person_one_phone', 'home',
    { latitude: HOME.lat, longitude: HOME.lon, gps_accuracy: 8, source_type: 'gps' });
  assert.equal(points(db, 'person_one').length, 1);
  assert.equal(people.one('person_one').source, 'ha:device_tracker.person_one_phone');

  ha.emit('device_tracker.person_one_router', 'not_home', { source_type: 'router' });
  assert.equal(points(db, 'person_one').length, 1);
  assert.equal(people.one('person_one').source, 'ha:device_tracker.person_one_phone');
  people.stop();
});

test('a null attribute is not a zero', () => {
  const { ha, people, db } = store();
  people.start();
  // HA sends an explicit null when the platform has nothing to report. The old
  // `lat === 0 && lon === 0` guard let this through as 0,5 — the Gulf of
  // Guinea — which would then anchor the trail and distance-from-home.
  ha.emit('device_tracker.person_one_phone', 'not_home', { latitude: null, longitude: 5 });
  assert.equal(points(db, 'person_one').length, 0, 'a half-null fix is not a fix');
  ha.emit('device_tracker.person_one_phone', 'not_home', { latitude: 5, longitude: null });
  assert.equal(points(db, 'person_one').length, 0);
  ha.emit('device_tracker.person_one_phone', 'not_home', { latitude: 0, longitude: 0 });
  assert.equal(points(db, 'person_one').length, 0, 'null island is not a fix');

  // A null accuracy must stay null, not become a perfect 0 m fix, and a null
  // battery must stay null rather than rendering the phone as flat.
  ha.emit('device_tracker.person_one_phone', 'home',
    { latitude: HOME.lat, longitude: HOME.lon, gps_accuracy: null, battery_level: null });
  const row = points(db, 'person_one').at(-1);
  assert.equal(row.accuracy, null, 'null accuracy stored as a perfect fix');
  assert.equal(row.battery, null, 'null battery stored as 0%');
  assert.equal(people.one('person_one').battery, null);
  people.stop();
});

test('the ordered tracker list wins, and a dead tracker does not block its fallback', () => {
  const { ha, people, db } = store();
  // Both trackers hold real coordinates and both are fresh. `trackers` is
  // ordered, so the router (first) owns the person and the phone's updates are
  // discarded — this is what stops two sources zigzagging the trail once
  // casa:ios goes to the front of the list.
  ha.put('device_tracker.person_one_router', 'home',
    { latitude: HOME.lat, longitude: HOME.lon, gps_accuracy: 30 });
  people.start();
  ha.emit('device_tracker.person_one_phone', 'not_home',
    { latitude: WORK.lat, longitude: WORK.lon, gps_accuracy: 8 });
  const after = points(db, 'person_one');
  assert.ok(after.every((r) => r.source === 'ha:device_tracker.person_one_router'),
    `the phone overtook the first tracker: ${after.map((r) => r.source)}`);
  people.stop();

  // Now the same list where the first tracker has gone quiet: it keeps its
  // coordinates and simply stops updating, which is exactly how a companion
  // app the OS has stopped waking looks. It must not own the person forever.
  const b = store();
  const old = new Date(Date.now() - 3 * HOUR).toISOString();
  b.ha.put('device_tracker.person_one_router', 'home',
    { latitude: HOME.lat, longitude: HOME.lon, gps_accuracy: 30 }, old);
  b.people.start();
  b.ha.emit('device_tracker.person_one_phone', 'not_home',
    { latitude: WORK.lat, longitude: WORK.lon, gps_accuracy: 8 });
  const rows = points(b.db, 'person_one');
  assert.ok(rows.length > 0, 'a stale first tracker blocked every fix from the one behind it');
  assert.equal(rows.at(-1).source, 'ha:device_tracker.person_one_phone');
  b.people.stop();
});

// ------------------------------------------------------------------ ingest ---

test('ingest is idempotent on (person, ts, source), and still derives', () => {
  const { people, db } = store();
  const p = { person: 'person_one', ts_ms: T0, lat: HOME.lat, lon: HOME.lon, accuracy: 5,
    source: 'casa:ios' };
  assert.equal(people.ingest(p).stored, true);
  assert.equal(people.ingest(p).reason, 'throttled');

  // Move on, then replay the original. The throttle lets it through (its
  // predecessor in TIME is nothing) and UNIQUE + OR IGNORE is what saves it —
  // the case that matters when a backfill chunk retries or an iOS client
  // re-POSTs something it never saw the reply to.
  assert.equal(people.ingest({ ...p, ts_ms: T0 + 10 * MIN, lat: MID.lat, lon: MID.lon }).stored, true);
  const replay = people.ingest(p);
  assert.equal(replay.stored, false);
  assert.equal(replay.reason, 'duplicate');
  assert.equal(points(db, 'person_one').length, 2);

  assert.equal(people.ingest({ ...p, source: 'ha:device_tracker.person_one_phone' }).stored, true);
  assert.equal(points(db, 'person_one').length, 3);

  assert.equal(people.ingest({ ...p, person: 'nobody' }).reason, 'unknown person');
  assert.equal(people.ingest({ ...p, ts_ms: T0 + 99 * MIN, lat: NaN }).reason, 'no fix');
  assert.equal(people.ingest({ ...p, ts_ms: T0 + 99 * MIN, lat: 991 }).reason, 'no fix');
  checkChain(db, 'person_one');
});

test('a colliding point still moves the visit it implies', () => {
  // A duplicate used to return before derivation ran, so the same instant
  // re-reported after a place edit left the open visit stale forever.
  const { people, db } = store();
  const src = 'casa:ios';
  people.ingest({ person: 'person_one', ts_ms: T0, lat: MID.lat, lon: MID.lon, source: src });
  people.ingest({ person: 'person_one', ts_ms: T0 + 10 * MIN, lat: HOME.lat, lon: HOME.lon, source: src });
  assert.equal(people.one('person_one').place_id, 'home');

  /*
   * Lose the derived state but keep the points — which is what a failed
   * reconcile rollback, or a hand-repaired database, leaves behind. Replaying
   * the last fix has to rebuild the chain. It is also the only way to reach
   * the derive-on-duplicate path at all: a re-sent fix is 0 m and 0 s from
   * itself, so the distance/time throttle would otherwise always swallow it.
   */
  db.prepare('DELETE FROM place_visits WHERE person=?').run('person_one');
  const fresh = new People(dirs.at(-1), PEOPLE, fakeHa(), () => {});
  const dup = fresh.ingest({ person: 'person_one', ts_ms: T0 + 10 * MIN,
    lat: HOME.lat, lon: HOME.lon, source: src });
  assert.equal(dup.stored, false, 'the row already exists, so nothing was written');
  assert.equal(dup.reason, 'duplicate');
  assert.equal(points(db, 'person_one').length, 2, 'a duplicate must not add a row');
  assert.equal(openVisits(db, 'person_one').length, 1,
    'the visit was never derived, because the row collided');
  assert.equal(openVisits(db, 'person_one')[0].place_id, 'home');
  assert.equal(openVisits(db, 'person_one')[0].arrived_ms, T0 + 10 * MIN);

  // And an open visit that simply disagrees with the latest fix is repaired
  // the same way, without the chain being wiped first.
  db.prepare("UPDATE place_visits SET place_id='work' WHERE person=? AND left_ms IS NULL").run('person_one');
  const repair = new People(dirs.at(-1), PEOPLE, fakeHa(), () => {});
  repair.ingest({ person: 'person_one', ts_ms: T0 + 10 * MIN, lat: HOME.lat, lon: HOME.lon, source: src });
  assert.equal(openVisits(db, 'person_one')[0].place_id, 'home',
    'a stale open visit was left disagreeing with the fix under it');
  checkChain(db, 'person_one');
});

test('a point stamped in the future is refused, and never freezes derivation', () => {
  const { people, db } = store();
  const now = Date.now();
  // Within the five-minute skew tolerance: accepted.
  assert.equal(people.ingest({ person: 'person_one', ts_ms: now + 2 * MIN,
    lat: HOME.lat, lon: HOME.lon, source: 'casa:ios' }).stored, true);
  // Beyond it: refused outright. Clamping instead would still advance
  // `st.last` past every subsequent real fix, which is what froze the machine.
  const far = people.ingest({ person: 'person_one', ts_ms: now + 36 * HOUR,
    lat: WORK.lat, lon: WORK.lon, source: 'casa:ios' });
  assert.equal(far.stored, false);
  assert.equal(far.reason, 'timestamp_in_future');
  assert.equal(points(db, 'person_one').length, 1);

  // Derivation keeps working afterwards — the proof that nothing was adopted.
  assert.equal(people.ingest({ person: 'person_one', ts_ms: now + 20 * MIN,
    lat: WORK.lat, lon: WORK.lon, source: 'casa:ios' }).reason, 'timestamp_in_future');
  assert.equal(people.ingest({ person: 'person_one', ts_ms: now + 4 * MIN,
    lat: WORK.lat, lon: WORK.lon, source: 'casa:ios' }).stored, true);
  assert.equal(people.one('person_one').place_id, 'work');
  assert.equal(people.one('person_one').stale, false);
  checkChain(db, 'person_one');

  // And a future row already in the table — the previous build could write one
  // — must not become the reported position or re-freeze the machine.
  const b = store();
  b.people.ingest({ person: 'person_two', ts_ms: now - 10 * MIN,
    lat: HOME.lat, lon: HOME.lon, source: 'casa:ios' });
  // Somewhere she has never been, so a path that trusts this row is visible.
  const BADCLOCK = { lat: 42.3, lon: -94.1 };
  b.db.prepare(`INSERT INTO location_points (person,ts,lat,lon,accuracy,speed,course,battery,place_id,source)
                VALUES ('person_two',?,?,?,NULL,NULL,NULL,NULL,NULL,'legacy:bad-clock')`)
    .run(now + 10 * 86_400_000, BADCLOCK.lat, BADCLOCK.lon);
  const healed = new People(b.dir, PEOPLE, fakeHa(), () => {});
  const live = healed.one('person_two');
  assert.equal(live.place_id, 'home', 'a future row became the reported position');
  assert.equal(live.source, 'casa:ios');
  // Storing the next fix is not enough — an out-of-order point stores too. The
  // proof is that derivation ADVANCED: the visit chain has to follow him.
  assert.equal(healed.ingest({ person: 'person_two', ts_ms: now - 2 * MIN,
    lat: WORK.lat, lon: WORK.lon, source: 'casa:ios' }).stored, true);
  assert.equal(healed.one('person_two').place_id, 'work',
    'a future row in the table froze derivation on restart');
  assert.deepEqual(checkChain(b.db, 'person_two').map((v) => v.place_id), ['home', 'work']);

  // A place edit re-resolves "the present", and the present is not the row
  // with the broken clock in it. Naming a place around where that row claims
  // she is must not move her there.
  healed.upsertPlace({ name: 'Bogus', lat: BADCLOCK.lat, lon: BADCLOCK.lon, radius_m: 2000 });
  assert.equal(healed.one('person_two').place_id, 'work',
    'a place edit reconciled against a future-stamped row');
  checkChain(b.db, 'person_two');
});

test('an out-of-order point is kept but does not walk the visit machine back', () => {
  const { people, db } = store();
  const src = 'casa:ios';
  people.ingest({ person: 'person_one', ts_ms: T0, lat: HOME.lat, lon: HOME.lon, source: src });
  people.ingest({ person: 'person_one', ts_ms: T0 + 20 * MIN, lat: WORK.lat, lon: WORK.lon, source: src });
  const before = allVisits(db, 'person_one');

  // A chunk that retries, or a companion fix with an older last_updated.
  const late = people.ingest({ person: 'person_one', ts_ms: T0 + 10 * MIN,
    lat: MID.lat, lon: MID.lon, source: src });
  assert.equal(late.stored, true, 'history is still worth keeping');
  assert.equal(points(db, 'person_one').length, 3);
  assert.deepEqual(allVisits(db, 'person_one'), before, 'an older point moved a derived visit');
  assert.equal(people.one('person_one').place_id, 'work', 'an older point became the position');
  // It is resolved geometrically, not against where the person is NOW.
  assert.equal(points(db, 'person_one').find((r) => r.ts === T0 + 10 * MIN).place_id, null);
  checkChain(db, 'person_one');
});

// ------------------------------------------------------------------ visits ---

/** home → away → work → away → home, five minutes a point. */
function walkTheDay(people) {
  const seq = [
    [0, HOME], [5, HOME], [10, HOME],
    /* Still moving at 20: the same spot twice five minutes apart is a stop
       (splitJourney), and this walk is a drive straight through. */
    [15, MID], [20, north(MID, 600)],
    [25, WORK], [30, WORK], [35, WORK],
    [40, MID],
    [45, HOME], [50, HOME],
  ];
  for (const [min, at] of seq) {
    people.ingest({ person: 'person_one', ts_ms: T0 + min * MIN, lat: at.lat, lon: at.lon,
      accuracy: 6, source: 'casa:ios' });
  }
  return seq;
}

test('the visit chain follows home → away → work → away → home', () => {
  const { people, db } = store();
  walkTheDay(people);

  const visits = checkChain(db, 'person_one');
  assert.deepEqual(visits.map((v) => v.place_id), ['home', null, 'work', null, 'home']);
  assert.deepEqual(visits.map((v) => v.arrived_ms - T0),
    [0, 15 * MIN, 25 * MIN, 40 * MIN, 45 * MIN]);
  assert.ok(visits.every((v) => v.gap === 0), 'nothing here is a hole in the data');
  assert.equal(visits.at(-1).left_ms, null);
  for (const v of visits.slice(0, -1)) assert.notEqual(v.left_ms, null);

  const day = people.timeline('person_one', '2026-11-20', 'UTC');
  assert.deepEqual(day.visits.map((v) => v.place_name), ['Home', 'Away', 'Work', 'Away', 'Home']);
  assert.equal(day.visits[0].minutes, 15);
  assert.equal(day.visits[2].minutes, 15);
  assert.equal(day.track.length, 11);
  assert.equal(day.truncated, false);
  // The second person was never anywhere: no points, no visits, no invented
  // position.
  assert.equal(openVisits(db, 'person_two').length, 0);
  assert.equal(people.one('person_two').state, 'unknown');

  const win = people.track('person_one', T0 + 20 * MIN, T0 + 40 * MIN, 5000);
  assert.deepEqual(win.track.map((p) => p.ts - T0), [20 * MIN, 25 * MIN, 30 * MIN, 35 * MIN]);
  assert.equal(win.truncated, false);
  const capped = people.track('person_one', T0, T0 + 60 * MIN, 4);
  assert.equal(capped.truncated, true);
  assert.equal(capped.track.length, 4);
});

test('a day denser than the cap says so instead of quietly thinning', () => {
  /*
   * `timeline()` was dropping `truncated` on the floor, so a dense day drew a
   * simplified track with nothing telling the UI it was simplified. The cap is
   * TRACK_MAX (5000) and is not configurable, so this needs a genuinely dense
   * day — written straight to the table, since what is under test is the read
   * path, not ingest.
   */
  const { people, db } = store();
  const day = Date.UTC(2026, 10, 22, 0, 0);
  const insert = db.prepare(
    `INSERT INTO location_points (person,ts,lat,lon,accuracy,speed,course,battery,place_id,source)
     VALUES ('person_one',?,?,?,8,NULL,NULL,NULL,NULL,'casa:bulk')`,
  );
  db.transaction(() => {
    for (let i = 0; i < 6000; i++) {
      insert.run(day + i * 14_000, 41.2 + (i % 200) * 0.0005, -93.2 + (i % 97) * 0.0005);
    }
  })();

  const dense = people.timeline('person_one', '2026-11-22', 'UTC');
  assert.equal(dense.truncated, true, 'a thinned track must announce itself');
  assert.equal(dense.track.length, 5000, 'the cap is TRACK_MAX, not the row count');
  // Endpoints survive the thinning, which is what makes the shape readable.
  assert.equal(dense.track[0].ts, day);
  assert.equal(dense.track.at(-1).ts, day + 5999 * 14_000);

  // A sparse day on the same data set reports false, so the flag is a real
  // signal rather than always-on.
  const sparse = people.timeline('person_one', '2026-11-20', 'UTC');
  assert.equal(sparse.truncated, false);
  assert.equal(sparse.track.length, 0);
});

test('a nine-hour stay sampled once does not become twelve minutes and a hole', () => {
  /*
   * The regression for the worst bug in this file. HA's recorder does not
   * sample a stationary phone — it records state CHANGES — so a day at the
   * office arrives as a couple of fixes hours apart. The old gap rule closed
   * the open visit on any hole over two hours, so that day came back as
   * "Work, 12 minutes" plus a nine-hour hole attributed to nobody, and because
   * the backfill runs exactly once the corruption was permanent.
   */
  const { people, db } = store();
  const src = 'casa:ios';
  for (const min of [0, 44, 44 + 9 * 60, 44 + 9 * 60 + 44]) {
    people.ingest({ person: 'person_one', ts_ms: T0 + min * MIN,
      lat: WORK.lat, lon: WORK.lon, source: src });
  }
  const visits = checkChain(db, 'person_one');
  assert.equal(visits.length, 1, `nine hours at work became ${visits.length} visits`);
  assert.equal(visits[0].place_id, 'work');
  assert.equal(visits[0].arrived_ms, T0);
  assert.equal(visits[0].left_ms, null);
  assert.equal(visits[0].gap, 0);
  assert.ok(!allVisits(db, 'person_one').some((v) => v.gap === 1),
    'a stay at one place is not a hole in the data');

  const open = people.one('person_one');
  assert.equal(open.place_id, 'work');
  assert.equal(open.since_ms, T0, 'the arrival time is the thing the UI shows');
});

test('a gap the person comes out of somewhere else is recorded as a gap', () => {
  const { people, db } = store();
  const src = 'casa:ios';
  people.ingest({ person: 'person_one', ts_ms: T0, lat: WORK.lat, lon: WORK.lon, source: src });
  people.ingest({ person: 'person_one', ts_ms: T0 + 44 * MIN, lat: WORK.lat, lon: WORK.lon, source: src });
  // Phone silent for nine hours, then reports from home.
  people.ingest({ person: 'person_one', ts_ms: T0 + 44 * MIN + 9 * HOUR,
    lat: HOME.lat, lon: HOME.lon, source: src });

  const visits = checkChain(db, 'person_one');
  assert.deepEqual(visits.map((v) => [v.place_id, v.gap]),
    [['work', 0], [null, 1], ['home', 0]]);
  assert.equal(visits[0].left_ms, T0 + 44 * MIN, 'closed at the last fix actually inside it');
  assert.equal(visits[1].arrived_ms, T0 + 44 * MIN);
  assert.equal(visits[1].left_ms, T0 + 44 * MIN + 9 * HOUR);
  assert.equal(visits[2].arrived_ms, T0 + 44 * MIN + 9 * HOUR);
  // The hole remembers where the silence began, whether or not the stay it
  // follows was long enough to survive on its own.
  assert.equal(visits[1].last_place, 'work');
  assert.equal(visits[1].lat, null, 'a hole has no position to pin');
  assert.equal(visits[0].last_place, null, 'an ordinary stay carries no last_place');

  // And the label never claims "Away": not reporting is not being out.
  const day = people.timeline('person_one', '2026-11-20', 'UTC');
  const hole = day.visits.find((v) => v.gap);
  assert.ok(hole, 'the gap row is missing from the timeline');
  assert.equal(hole.place_name, 'No data');
  assert.equal(hole.place_id, null);

  // A gap of exactly under two hours does not break anything.
  const b = store();
  b.people.ingest({ person: 'person_two', ts_ms: T0, lat: WORK.lat, lon: WORK.lon, source: src });
  b.people.ingest({ person: 'person_two', ts_ms: T0 + 119 * MIN, lat: HOME.lat, lon: HOME.lon, source: src });
  assert.ok(!allVisits(b.db, 'person_two').some((v) => v.gap === 1));
  assert.equal(checkChain(b.db, 'person_two').length, 2);
});

test('a visit that would close degenerately is removed, not written as zero minutes', () => {
  /*
   * `close()` used to clamp with `Math.max(at, arrived_ms)`, which stopped a
   * NEGATIVE length and guaranteed a zero one whenever the visit held a single
   * point. Here the only fix at work is at T0, and the next thing we know is
   * a fix at home five hours later: closing the work visit at its own
   * arrival would write "Work, 0 minutes".
   */
  const { people, db } = store();
  const src = 'casa:ios';
  people.ingest({ person: 'person_one', ts_ms: T0, lat: WORK.lat, lon: WORK.lon, source: src });
  people.ingest({ person: 'person_one', ts_ms: T0 + 5 * HOUR, lat: HOME.lat, lon: HOME.lon, source: src });

  const visits = checkChain(db, 'person_one');
  for (const v of visits) {
    if (v.left_ms !== null) {
      assert.ok(v.left_ms > v.arrived_ms,
        `visit ${v.id} is ${v.left_ms - v.arrived_ms} ms long`);
    }
  }
  // The one-point work stay is gone and the gap row inherited its arrival, so
  // the chain is still gapless and no duration was invented.
  assert.deepEqual(visits.map((v) => [v.place_id, v.gap]), [[null, 1], ['home', 0]]);
  assert.equal(visits[0].arrived_ms, T0);
  // The one-fix stay is not discarded: the hole remembers where he was seen.
  assert.equal(visits[0].last_place, 'work');
  assert.equal(people.timeline('person_one', '2026-11-20', 'UTC').visits.every((v) => v.minutes > 0), true);
});

// -------------------------------------------------------------- hysteresis ---

test('one fix at a place, then silence, does not hand the evening to the away stretch', () => {
  /*
   * THE BUG THIS EXISTS FOR, found on the live database after the first real
   * derive. The companion app reports a BURST of fixes while moving and goes
   * quiet on arrival, so a night at home is normally ONE point: of a person's
   * 401 imported points over ten days, eleven were within 100 m of home.
   *
   * That makes the home stay degenerate to close, and the old handling deleted
   * the row and gave its arrival to the successor — which is the AWAY visit
   * that starts the next morning. The result was
   *
   *     away  2026-11-18 22:00 -> 2026-11-28 04:18   13338 min
   *
   * nine days of continuous "away" for someone who slept at home most nights,
   * with not one gap row in the table.
   */
  const { people, db } = store();
  const src = 'casa:ios';
  const evening = Date.UTC(2026, 10, 20, 18, 4);
  const morning = Date.UTC(2026, 10, 21, 7, 30);
  // Coming home: a couple of fixes on the way, one on arrival, then nothing.
  people.ingest({ person: 'person_one', ts_ms: evening - 34 * MIN, lat: MID.lat, lon: MID.lon, source: src });
  people.ingest({ person: 'person_one', ts_ms: evening, lat: HOME.lat, lon: HOME.lon, source: src });
  people.ingest({ person: 'person_one', ts_ms: morning, lat: MID.lat, lon: MID.lon, source: src });

  const v = checkChain(db, 'person_one');
  assert.deepEqual(v.map((r) => [r.place_id, r.gap]), [[null, 0], [null, 1], [null, 0]]);

  const hole = v[1];
  assert.equal(hole.arrived_ms, evening, 'the hole must begin where he was last seen');
  assert.equal(hole.left_ms, morning);
  assert.equal(hole.last_place, 'home',
    'the one thing we know about that evening — that he was home — was thrown away');
  assert.equal(hole.place_id, null, 'a hole is not a stay, whatever we last saw');
  assert.equal(hole.lat, null, 'a hole has no position to pin on the map');

  // The regression itself: the morning away stretch must begin at the morning
  // fix, not back at the evening arrival it used to inherit.
  assert.equal(v[2].arrived_ms, morning, 'the away stretch swallowed the evening again');
  assert.notEqual(v[2].arrived_ms, evening);
  // And nothing anywhere claims to be a STAY across the silence.
  assert.ok(!v.some((r) => r.gap === 0 && r.arrived_ms <= evening
    && (r.left_ms ?? Infinity) >= morning), 'a stay spans an interval it has no evidence for');

  // What the UI gets: a hole that names what it is and what preceded it.
  const day = people.timeline('person_one', '2026-11-20', 'UTC');
  const shown = day.visits.find((q) => q.gap);
  assert.equal(shown.place_name, 'No data');
  assert.equal(shown.last_place_id, 'home');
  assert.equal(shown.last_place_name, 'Home');
  // An ordinary stay carries neither field, so it cannot be confused for one.
  const stay = day.visits.find((q) => !q.gap);
  assert.equal(stay.last_place_id, null);
  assert.equal(stay.last_place_name, null);
});

test('ten days of sparse real-shaped history does not collapse into one away visit', () => {
  /*
   * The live shape end to end: a morning burst out of the house, a day
   * somewhere, an evening burst back, ONE fix on arrival home, and silence
   * until the next morning. Ten days of it. This is the input that produced
   * the single nine-day "away" row, so the assertions are about what must NOT
   * have happened to it.
   */
  const { people, db } = store();
  const src = 'casa:ios';
  const day0 = Date.UTC(2026, 10, 18, 0, 0);
  for (let d = 0; d < 10; d++) {
    const base = day0 + d * 86_400_000;
    for (const [h, m, at] of [[7, 30, MID], [7, 40, WORK], [12, 0, WORK], [17, 30, MID]]) {
      people.ingest({ person: 'person_one', ts_ms: base + h * HOUR + m * MIN,
        lat: at.lat, lon: at.lon, accuracy: 10, source: src });
    }
    people.ingest({ person: 'person_one', ts_ms: base + 18 * HOUR + 4 * MIN,
      lat: HOME.lat, lon: HOME.lon, accuracy: 10, source: src });
  }

  const v = checkChain(db, 'person_one');
  // Nine nights closed behind him, each recorded as a hole that remembers he
  // was home; the tenth is still open because that is where he is now.
  const nights = v.filter((r) => r.gap === 1 && r.last_place === 'home');
  assert.equal(nights.length, 9, `only ${nights.length} of nine closed nights at home survived`);
  const openNow = v.at(-1);
  assert.equal(openNow.place_id, 'home');
  assert.equal(openNow.left_ms, null);
  assert.equal(openNow.arrived_ms, day0 + 9 * 86_400_000 + 18 * HOUR + 4 * MIN);

  // No CLOSED stay claims more than a day. The open one is excluded on
  // purpose: "home since yesterday evening" is a real ongoing stay, not a
  // span derived from fixes that do not support it.
  for (const r of v) {
    if (r.gap === 1 || r.left_ms === null) continue;
    const span = r.left_ms - r.arrived_ms;
    assert.ok(span < 24 * HOUR,
      `a ${Math.round(span / 3_600_000)}h stay was derived from sparse fixes`);
  }
  assert.ok(!v.some((r) => r.gap === 0 && r.place_id === null
    && (r.left_ms ?? Date.now()) - r.arrived_ms > 2 * 86_400_000),
  'the multi-day away visit is back');

  // The days themselves still read correctly: one stay at work per day, not
  // twelve, which is the behaviour the place-aware gap rule buys.
  assert.equal(v.filter((r) => r.place_id === 'work').length, 10);
  for (const r of v.filter((q) => q.place_id === 'work')) {
    assert.equal(r.left_ms - r.arrived_ms, 4 * HOUR + 20 * MIN);
  }
  // Every night is visible to the UI as a hole, with Home named on it.
  const firstNight = people.timeline('person_one', '2026-11-18', 'UTC').visits.filter((q) => q.gap);
  assert.ok(firstNight.some((q) => q.last_place_name === 'Home'),
    'the night is not visible on the day it started');
});

test('the very first fix of a history gets the same treatment as any other', () => {
  /*
   * The oldest end of the timeline, which is where nobody looks and where the
   * ten-day backfill starts 569 times over. The first point has no
   * predecessor, so `deriveVisit` takes the `!st.visit` branch and simply
   * OPENS a stay — none of the close/gap machinery runs for it. The question
   * is what happens to that stay when the second fix finally arrives hours
   * later, because a lone first fix followed by silence is exactly the shape
   * an import begins with.
   */
  const lone = Date.UTC(2026, 10, 18, 22, 0);
  const next = Date.UTC(2026, 10, 19, 7, 30);

  // (a) The history opens with a single fix AT A PLACE, then silence.
  {
    const { people, db } = store();
    const src = 'casa:ios';
    people.ingest({ person: 'person_one', ts_ms: lone, lat: HOME.lat, lon: HOME.lon, source: src });
    // One stay, open, no duration claimed yet — correct so far.
    const first = checkChain(db, 'person_one');
    assert.deepEqual(first.map((r) => [r.place_id, r.gap]), [['home', 0]]);
    assert.equal(first[0].arrived_ms, lone);

    people.ingest({ person: 'person_one', ts_ms: next, lat: WORK.lat, lon: WORK.lon, source: src });
    const v = checkChain(db, 'person_one');
    // The hole is represented, not absorbed, and it remembers the house.
    assert.deepEqual(v.map((r) => [r.place_id, r.gap]), [[null, 1], ['work', 0]]);
    assert.equal(v[0].arrived_ms, lone, 'the hole must start where the history does');
    assert.equal(v[0].left_ms, next);
    assert.equal(v[0].last_place, 'home');
    // THE REGRESSION: the work stay must not reach back to 22:00 the night
    // before, which is what inheriting the deleted arrival did.
    assert.equal(v[1].arrived_ms, next);
    assert.ok(!v.some((r) => r.gap === 0 && r.arrived_ms <= lone),
      'the first stay of the history claims time it has no evidence for');
    assert.equal(people.one('person_one').since_ms, next);
  }

  // (b) The history opens AWAY — no place to name, same shape otherwise.
  {
    const { people, db } = store();
    const src = 'casa:ios';
    people.ingest({ person: 'person_one', ts_ms: lone, lat: MID.lat, lon: MID.lon, source: src });
    people.ingest({ person: 'person_one', ts_ms: next, lat: HOME.lat, lon: HOME.lon, source: src });
    const v = checkChain(db, 'person_one');
    assert.deepEqual(v.map((r) => [r.place_id, r.gap]), [[null, 1], ['home', 0]]);
    assert.equal(v[0].arrived_ms, lone);
    assert.equal(v[0].left_ms, next);
    assert.equal(v[0].last_place, null, 'there was no named place to have been seen at');
    assert.equal(v[1].arrived_ms, next);
  }

  // (c) And the same first fix followed by a fix in the SAME place after a
  //     long silence is still one stay, not a hole — the place-aware rule has
  //     to apply at the start of a series too.
  {
    const { people, db } = store();
    const src = 'casa:ios';
    people.ingest({ person: 'person_one', ts_ms: lone, lat: HOME.lat, lon: HOME.lon, source: src });
    people.ingest({ person: 'person_one', ts_ms: next, lat: HOME.lat, lon: HOME.lon, source: src });
    const v = checkChain(db, 'person_one');
    assert.deepEqual(v.map((r) => [r.place_id, r.gap]), [['home', 0]]);
    assert.equal(v[0].arrived_ms, lone);
    assert.equal(v[0].left_ms, null);
  }

  // (d) Through the backfill path, which is how this actually arrives: a day
  //     whose only usable row is one fix at home, then the next day's burst.
  {
    const { people, db } = store();
    const iso = (ms) => new Date(ms).toISOString();
    const row = (ms, at) => ({
      entity_id: 'device_tracker.person_one_phone', state: 'home',
      attributes: { source_type: 'gps', latitude: at.lat, longitude: at.lon, gps_accuracy: 14 },
      last_changed: iso(ms), last_updated: iso(ms),
    });
    assert.equal(people.importDay(PEOPLE[0], [[row(lone, HOME)]]), 1);
    assert.equal(people.importDay(PEOPLE[0], [[row(next, WORK), row(next + 20 * MIN, WORK)]]), 2);
    const v = checkChain(db, 'person_one');
    assert.deepEqual(v.map((r) => [r.place_id, r.gap]), [[null, 1], ['work', 0]]);
    assert.equal(v[0].last_place, 'home');
    assert.equal(v[1].arrived_ms, next);
  }
});

test('a database from an earlier build gains the columns it is missing', () => {
  /*
   * `gap` and `last_place` were both added after this branch had already been
   * deployed once, so a database on CT117 predates them. An INSERT naming a
   * column that does not exist fails at RUNTIME, on the first fix of the day,
   * not at boot — which is the worst place to find out. The constructor
   * migrates, and this is the only thing that proves it.
   */
  const dir = mkdtempSync(join(tmpdir(), 'casa-people-old-'));
  dirs.push(dir);
  const old = new Database(join(dir, 'casa.db'));
  old.exec(`
    CREATE TABLE place_visits (
      id         INTEGER PRIMARY KEY,
      person     TEXT    NOT NULL,
      place_id   TEXT,
      arrived_ms INTEGER NOT NULL,
      left_ms    INTEGER,
      lat        REAL,
      lon        REAL,
      source     TEXT    NOT NULL
    );
    INSERT INTO place_visits (person,place_id,arrived_ms,left_ms,lat,lon,source)
      VALUES ('person_one','home',${T0},NULL,${HOME.lat},${HOME.lon},'casa:ios');

    -- location_points has not changed shape, but the old database has rows in
    -- it, and the derivation state is rebuilt from them on the next start.
    CREATE TABLE location_points (
      id        INTEGER PRIMARY KEY,
      person    TEXT    NOT NULL,
      ts        INTEGER NOT NULL,
      lat       REAL    NOT NULL,
      lon       REAL    NOT NULL,
      accuracy  REAL,
      speed     REAL,
      course    REAL,
      battery   INTEGER,
      place_id  TEXT,
      source    TEXT    NOT NULL,
      UNIQUE(person, ts, source)
    );
    INSERT INTO location_points (person,ts,lat,lon,place_id,source)
      VALUES ('person_one',${T0},${HOME.lat},${HOME.lon},'home','casa:ios');
  `);
  const cols = () => old.prepare('PRAGMA table_info(place_visits)').all().map((c) => c.name);
  assert.ok(!cols().includes('gap'));
  assert.ok(!cols().includes('last_place'));

  const people = new People(dir, PEOPLE, fakeHa(), () => {});
  assert.ok(cols().includes('gap'), 'the gap column was never added');
  assert.ok(cols().includes('last_place'), 'the last_place column was never added');
  // The existing row survives and is still an ordinary open stay.
  const kept = old.prepare('SELECT * FROM place_visits').get();
  assert.equal(kept.gap, 0);
  assert.equal(kept.last_place, null);

  // And the writes that need those columns now work against it.
  people.upsertPlace({ name: 'Home', lat: HOME.lat, lon: HOME.lon, radius_m: 100 });
  people.ingest({ person: 'person_one', ts_ms: T0 + 9 * HOUR,
    lat: WORK.lat, lon: WORK.lon, source: 'casa:ios' });
  const v = checkChain(old, 'person_one');
  assert.ok(v.some((r) => r.gap === 1 && r.last_place === 'home'),
    'the migrated database cannot record a hole');
});

test('ten days of away-only fixes do not merge into one away stretch', () => {
  /*
   * THE DEFECT THIS EXISTS FOR, measured on the live re-derive: 0 gap rows,
   * and one OPEN `away` row 238 hours long — 9.9 days, with an 18-hour silence
   * inside it — for someone who slept at home every night. The phone had
   * simply never reported a home-resolving fix, so every stored fix for the
   * whole import resolved away, and `null === null` read as "same place" and
   * bridged every hole.
   *
   * Away is not a place. Two unnamed sightings eighteen hours apart are
   * evidence of nothing about the interval between them.
   */
  const { people, db } = store();
  const src = 'casa:ios';
  // Ends eighteen hours ago, so the live reading is exercised too.
  const end = Date.now() - 18 * HOUR;
  const start = end - 10 * 86_400_000;
  const stamps = [];
  for (let d = 0; d < 10; d++) {
    const base = start + d * 86_400_000;
    // Two bursts a day, hours of silence between and around them. Every fix
    // is far from any named place.
    for (const [h, m] of [[8, 0], [8, 6], [8, 13], [16, 30], [16, 38]]) {
      const ts = base + h * HOUR + m * MIN;
      if (ts > end) continue;
      stamps.push(ts);
      people.ingest({ person: 'person_one', ts_ms: ts,
        lat: 42.1 + d * 0.01 + m * 0.001, lon: -94.2 - m * 0.001,
        accuracy: 12, source: src });
    }
  }
  // One last fix, then the phone goes quiet for eighteen hours — the state the
  // live reading has to describe without inventing a whereabouts.
  stamps.push(end);
  people.ingest({ person: 'person_one', ts_ms: end, lat: 42.2, lon: -94.3,
    accuracy: 12, source: src });

  const v = checkChain(db, 'person_one');
  assert.ok(v.length > 30, `ten days of bursts collapsed into ${v.length} rows`);
  /*
   * Every CLOSED away row is bounded by the burst it was observed in. The open
   * one is excluded on purpose: a stored row claims nothing past its own
   * arrival, and what the open row MEANS right now is `one()`'s business —
   * asserted at the bottom of this test, where it has to come back as a hole
   * rather than as "away since yesterday".
   */
  for (const r of v) {
    if (r.gap === 1 || r.left_ms === null) continue;
    const span = r.left_ms - r.arrived_ms;
    assert.ok(span <= VISIT_GAP_MS,
      `an away stretch claims ${Math.round(span / 3_600_000)}h with no evidence`);
  }
  assert.ok(!v.some((r) => r.gap === 0 && r.left_ms !== null
    && r.left_ms - r.arrived_ms > 12 * HOUR), 'the multi-day away row is back');

  // Each silence past the threshold is a hole, and holes here name no place
  // because there never was one — which is the honest answer.
  const holes = v.filter((r) => r.gap === 1);
  assert.ok(holes.length >= 19, `only ${holes.length} of the silences were recorded as holes`);
  for (const h of holes) {
    assert.equal(h.place_id, null);
    assert.equal(h.last_place, null, 'there was no named place to have been seen at');
    assert.ok(h.left_ms - h.arrived_ms > VISIT_GAP_MS);
  }
  // No silence longer than the threshold is left inside a stay.
  for (let i = 1; i < stamps.length; i++) {
    if (stamps[i] - stamps[i - 1] <= VISIT_GAP_MS) continue;
    const covering = v.find((r) => r.arrived_ms <= stamps[i - 1]
      && (r.left_ms ?? Infinity) >= stamps[i] && r.gap === 0);
    assert.ok(!covering, `a stay still spans the silence at ${new Date(stamps[i]).toISOString()}`);
  }

  // And the live reading: eighteen hours of nothing is not a whereabouts.
  const live = people.one('person_one');
  assert.equal(live.gap, true, 'a phone silent for eighteen hours still reads as located');
  assert.equal(live.state, 'unknown', 'it must not assert "away since yesterday"');
  assert.equal(live.place_id, null);
  assert.equal(live.since_ms, stamps.at(-1), '"since" must date the silence, not the away row');
  assert.equal(live.last_ms, stamps.at(-1));
  assert.equal(live.stale, true);
  // The last known position is still worth having — "last seen 3 mi NW".
  assert.ok(live.lat !== null && live.distance_m > 0 && live.bearing !== null);
});

test('a named place still bridges its silence, and a quiet phone there still reads as there', () => {
  /*
   * The other half of the asymmetry, and the reason the fix above cannot be
   * "break the stay at every gap". "At Work at 09:00 and at Work at 17:00" is
   * good evidence of having been at Work in between; that is what makes a
   * sparse workday derive as one stay rather than twelve fragments.
   */
  const { people, db } = store();
  const src = 'casa:ios';
  const end = Date.now() - 18 * HOUR;
  // Two fixes at Work, nine hours apart, and nothing else.
  people.ingest({ person: 'person_one', ts_ms: end - 9 * HOUR,
    lat: WORK.lat, lon: WORK.lon, accuracy: 10, source: src });
  people.ingest({ person: 'person_one', ts_ms: end,
    lat: WORK.lat, lon: WORK.lon, accuracy: 10, source: src });

  const v = checkChain(db, 'person_one');
  assert.equal(v.length, 1, `a named place failed to bridge its silence: ${v.length} rows`);
  assert.equal(v[0].place_id, 'work');
  assert.equal(v[0].gap, 0);
  assert.equal(v[0].arrived_ms, end - 9 * HOUR);
  assert.equal(v[0].left_ms, null);

  // And quiet at a named place is still a position: the place bridges the
  // silence at read time for exactly the reason it does at derive time.
  const live = people.one('person_one');
  assert.equal(live.gap, false, 'a named place must not be downgraded to a hole');
  assert.equal(live.state, 'Work');
  assert.equal(live.place_id, 'work');
  assert.equal(live.since_ms, end - 9 * HOUR, 'the arrival at Work is the honest "since"');
  assert.equal(live.stale, true, 'not fresh, but still a whereabouts');

  // A recent away fix is plain "away" — the downgrade is about silence, not
  // about being away.
  const b = store();
  b.people.ingest({ person: 'person_one', ts_ms: Date.now() - 3 * MIN,
    lat: MID.lat, lon: MID.lon, accuracy: 10, source: src });
  const fresh = b.people.one('person_one');
  assert.equal(fresh.gap, false);
  assert.equal(fresh.state, 'away');
  assert.equal(fresh.stale, false);

  /*
   * `stale` and `gap` are two different fuses and must not be collapsed into
   * one. An away fix an hour old is past CASA_LOCATION_STALE_SEC (45 min) but
   * nowhere near VISIT_GAP_MS (2 h): the reading is not fresh, but the phone
   * is reporting and "away" is still what it said. Downgrading that to "no
   * data" would make the Home tab go blank every time someone drives for an
   * hour.
   */
  const c = store();
  c.people.ingest({ person: 'person_one', ts_ms: Date.now() - 70 * MIN,
    lat: MID.lat, lon: MID.lon, accuracy: 10, source: src });
  const hourOld = c.people.one('person_one');
  assert.equal(hourOld.stale, true, 'an hour-old fix is not fresh');
  assert.equal(hourOld.gap, false, 'an hour-old fix is not a hole — the fuses differ');
  assert.equal(hourOld.state, 'away');

  /*
   * And when it IS a hole, "since" dates the silence, not the away row it
   * interrupted. Two fixes nineteen hours ago opened one away stretch; the
   * silence began at the SECOND of them, which is the only number a UI can
   * honestly put after "no data since".
   */
  const d = store();
  const firstFix = Date.now() - 19 * HOUR;
  const lastFix = Date.now() - 18 * HOUR - 30 * MIN;
  d.people.ingest({ person: 'person_one', ts_ms: firstFix, lat: MID.lat, lon: MID.lon, source: src });
  d.people.ingest({ person: 'person_one', ts_ms: lastFix,
    lat: MID.lat + 0.02, lon: MID.lon, source: src });
  const row = openVisits(d.db, 'person_one')[0];
  assert.equal(row.place_id, null);
  assert.equal(row.arrived_ms, firstFix, 'the fixture needs an away row older than its last fix');
  const quiet = d.people.one('person_one');
  assert.equal(quiet.gap, true);
  assert.equal(quiet.since_ms, lastFix,
    '"since" must date the silence, not the arrival of the away row under it');
  assert.notEqual(quiet.since_ms, row.arrived_ms);
  assert.equal(quiet.last_ms, lastFix);
});

test('a short stay after a gap does not reopen the gap row', () => {
  /*
   * The dwell fold reopens the previous stay when a blip interrupts it. A gap
   * row is not a stay — it is a statement that nothing was reported — so
   * extending one forward over fixes we actually have would relabel real
   * observations as missing data. Here the stay after the hole is 60 seconds
   * long and the row before it is the hole, and both are `place_id IS NULL`,
   * which is exactly the shape the fold matches on.
   */
  const { people, db } = store();
  const src = 'casa:ios';
  const far = north(HOME, 900);
  people.ingest({ person: 'person_one', ts_ms: T0, lat: WORK.lat, lon: WORK.lon, source: src });
  people.ingest({ person: 'person_one', ts_ms: T0 + 44 * MIN, lat: WORK.lat, lon: WORK.lon, source: src });
  const back = T0 + 44 * MIN + 9 * HOUR;
  people.ingest({ person: 'person_one', ts_ms: back, lat: HOME.lat, lon: HOME.lon, source: src });
  const hole = allVisits(db, 'person_one').find((v) => v.gap === 1);
  assert.ok(hole, 'the fixture needs a gap row');

  // 60 seconds at home, then away — a fold candidate whose neighbour is the gap.
  people.ingest({ person: 'person_one', ts_ms: back + 60_000,
    lat: far.lat, lon: far.lon, accuracy: 8, source: src });

  const visits = checkChain(db, 'person_one');
  assert.deepEqual(visits.map((v) => [v.place_id, v.gap]),
    [['work', 0], [null, 1], ['home', 0], [null, 0]]);
  const still = visits.find((v) => v.id === hole.id);
  assert.equal(still.left_ms, hole.left_ms, 'the gap row was extended over real fixes');
  assert.equal(still.gap, 1);
});

test('a motionless phone at a boundary produces one visit, not twenty', () => {
  /*
   * Before hysteresis this exact input produced twenty visits in six and a
   * half minutes — each a real row, each closing and opening a stay, and the
   * day was unreadable. ENTER at the radius, LEAVE only past radius + margin.
   *
   * The geometry is DERIVED from the two constants rather than written out,
   * because every place is now one radius (`CASA_PLACE_RADIUS_M`) and the
   * literal 90/130/200 metres this test used to carry were three numbers
   * that silently stopped meaning inside / in-the-margin / out the day that
   * radius changed. What is under test is the hysteresis, not the arithmetic.
   */
  const { people, db } = store();
  const R = env.placeRadiusM;
  const M = env.locationExitMarginM;
  const inside = north(HOME, Math.round(R * 0.6));
  const outside = north(HOME, Math.round(R + M * 0.6));   // past R, inside R+M
  for (let i = 0; i < 20; i++) {
    const at = i % 2 ? outside : inside;
    people.ingest({ person: 'person_one', ts_ms: T0 + i * 70_000,
      lat: at.lat, lon: at.lon, accuracy: 10, source: 'casa:ios' });
  }
  // Every one of those points was stored — the trail wants them.
  assert.equal(points(db, 'person_one').length, 20);
  const visits = checkChain(db, 'person_one');
  assert.equal(visits.length, 1, `boundary jitter produced ${visits.length} visits`);
  assert.equal(visits[0].place_id, 'home');

  // Past the margin is a real departure: R+0.6M is inside R+M, R+M+50 is not.
  const far = north(HOME, R + M + 50);
  people.ingest({ person: 'person_one', ts_ms: T0 + 40 * MIN,
    lat: far.lat, lon: far.lon, accuracy: 10, source: 'casa:ios' });
  const after = checkChain(db, 'person_one');
  assert.equal(after.length, 2);
  assert.equal(after[1].place_id, null);
});

test('a fix firmly inside a new place beats the margin of the one it is leaving', () => {
  /*
   * Hysteresis holds a person in a place until they are clearly out of it,
   * which must not pin them to the drive when they step next door. The shed
   * sits 130 m north of home: that is inside home's 100+50 m exit margin AND
   * dead centre of the shed's own 60 m radius, so the firm ENTER has to win.
   */
  const { people, db } = store();
  const shed = north(HOME, 130);
  people.upsertPlace({ name: 'Shed', lat: shed.lat, lon: shed.lon, radius_m: 60 });
  const src = 'casa:ios';
  people.ingest({ person: 'person_one', ts_ms: T0, lat: HOME.lat, lon: HOME.lon, accuracy: 8, source: src });
  const moved = people.ingest({ person: 'person_one', ts_ms: T0 + 5 * MIN,
    lat: shed.lat, lon: shed.lon, accuracy: 8, source: src });
  assert.equal(moved.place_id, 'shed', 'the exit margin swallowed a real arrival');
  const visits = checkChain(db, 'person_one');
  assert.deepEqual(visits.map((v) => v.place_id), ['home', 'shed']);
  assert.equal(people.one('person_one').state, 'Shed');
});

test('a fix too coarse to place anything is stored but does not move the person', () => {
  const { people, db } = store();
  const src = 'casa:ios';
  people.ingest({ person: 'person_one', ts_ms: T0, lat: HOME.lat, lon: HOME.lon, accuracy: 10, source: src });
  const far = north(HOME, 900);
  // 400 m of accuracy cannot tell which side of a 100 m boundary it is on.
  const coarse = people.ingest({ person: 'person_one', ts_ms: T0 + 5 * MIN,
    lat: far.lat, lon: far.lon, accuracy: 400, source: src });
  assert.equal(coarse.stored, true, 'the trail still wants the point');
  assert.equal(coarse.place_id, 'home', 'a 400 m fix moved the person');
  assert.equal(checkChain(db, 'person_one').length, 1);

  // The same coordinates with a believable accuracy are a real departure.
  people.ingest({ person: 'person_one', ts_ms: T0 + 10 * MIN,
    lat: far.lat, lon: far.lon, accuracy: 15, source: src });
  const visits = checkChain(db, 'person_one');
  assert.equal(visits.length, 2);
  assert.equal(visits[1].place_id, null);
  // An unknown accuracy is trusted — it is the companion app's normal state.
  const b = store();
  b.people.ingest({ person: 'person_one', ts_ms: T0, lat: HOME.lat, lon: HOME.lon, source: src });
  b.people.ingest({ person: 'person_one', ts_ms: T0 + 10 * MIN, lat: far.lat, lon: far.lon, source: src });
  assert.equal(checkChain(b.db, 'person_one').length, 2);
});

test('a blip too short to be a stay is folded back into the stay it interrupted', () => {
  const { people, db } = store();
  const src = 'casa:ios';
  const far = north(HOME, 400);
  people.ingest({ person: 'person_one', ts_ms: T0, lat: HOME.lat, lon: HOME.lon, accuracy: 8, source: src });
  people.ingest({ person: 'person_one', ts_ms: T0 + 120_000, lat: HOME.lat, lon: HOME.lon, accuracy: 8, source: src });
  // One bad fix 400 m out, with good reported accuracy so hysteresis lets it
  // through, then straight back home 60 seconds later.
  people.ingest({ person: 'person_one', ts_ms: T0 + 180_000, lat: far.lat, lon: far.lon, accuracy: 8, source: src });
  assert.equal(checkChain(db, 'person_one').length, 2, 'the blip opened a stay, as it must');
  people.ingest({ person: 'person_one', ts_ms: T0 + 240_000, lat: HOME.lat, lon: HOME.lon, accuracy: 8, source: src });

  const visits = checkChain(db, 'person_one');
  assert.equal(visits.length, 1, `a 60-second blip left ${visits.length} visits behind`);
  assert.equal(visits[0].place_id, 'home');
  assert.equal(visits[0].arrived_ms, T0, 'folding must not lose the original arrival');
  assert.equal(visits[0].left_ms, null);
  // The blip's own point is re-stamped so the rows agree with the visit.
  assert.equal(points(db, 'person_one').find((r) => r.ts === T0 + 180_000).place_id, 'home');

  // It cuts the other way too: clipping the corner of the Work geofence on the
  // drive past it is a 60-second place visit between two away stretches, and
  // "Work, 1 minute" in the middle of a commute is noise by the same rule.
  const b = store();
  b.people.ingest({ person: 'person_one', ts_ms: T0, lat: HOME.lat, lon: HOME.lon, source: src });
  b.people.ingest({ person: 'person_one', ts_ms: T0 + 10 * MIN, lat: MID.lat, lon: MID.lon, source: src });
  b.people.ingest({ person: 'person_one', ts_ms: T0 + 11 * MIN, lat: WORK.lat, lon: WORK.lon, source: src });
  b.people.ingest({ person: 'person_one', ts_ms: T0 + 12 * MIN, lat: MID.lat, lon: MID.lon, source: src });
  assert.deepEqual(checkChain(b.db, 'person_one').map((v) => v.place_id), ['home', null]);
  assert.equal(openVisits(b.db, 'person_one')[0].arrived_ms, T0 + 10 * MIN,
    'folding the clipped corner must give the commute its arrival back');

  // A stay that outlasts the dwell threshold is a real stay and is kept.
  const c = store();
  c.people.ingest({ person: 'person_one', ts_ms: T0, lat: HOME.lat, lon: HOME.lon, source: src });
  c.people.ingest({ person: 'person_one', ts_ms: T0 + 10 * MIN, lat: MID.lat, lon: MID.lon, source: src });
  c.people.ingest({ person: 'person_one', ts_ms: T0 + 20 * MIN, lat: WORK.lat, lon: WORK.lon, source: src });
  c.people.ingest({ person: 'person_one', ts_ms: T0 + 30 * MIN, lat: MID.lat, lon: MID.lon, source: src });
  assert.deepEqual(checkChain(c.db, 'person_one').map((v) => v.place_id),
    ['home', null, 'work', null]);
});

test('a place driven past is not a visit, however the drive is shaped', () => {
  /*
   * THE COLLECTOR'S BUG, and the reason it was invisible until now.
   *
   * `foldNoise` folded a sub-dwell visit only when the rows on either side of
   * it were the SAME place. At the companion app's sampling — a parked phone
   * about every 44 minutes — driving past a place was simply never observed,
   * so the other shapes never arose. casa's own collector reports every 30
   * seconds while moving, and then every shop, school and gym with a saved
   * place would grow an arrival and a departure in the timeline. Devon's
   * first week would have read as visits to places he drove past, and the
   * natural conclusion would have been that the collector was wrong.
   *
   * Four shapes, measured against the code before the fix: the first two
   * each left an invented visit behind, and the last two must keep behaving
   * exactly as they did.
   *
   * `away` here means a fix that resolves to no named place. The drive out is
   * five minutes long so the away row it starts is a real stay by the time
   * the first place is clipped — otherwise this would be testing the fold
   * twice over.
   */
  const AWAY = { lat: 41.5350, lon: -93.6350 };
  const seed = () => {
    const s = store();
    s.people.upsertPlace({ name: 'Office', lat: OFFICE.lat, lon: OFFICE.lon });
    return s;
  };
  const src = 'casa:ios';
  const drive = (s, seq) => {
    for (const [sec, at] of seq) {
      s.people.ingest({ person: 'person_one', ts_ms: T0 + sec * 1000,
        lat: at.lat, lon: at.lon, accuracy: 10, source: src });
    }
    return checkChain(s.db, 'person_one');
  };

  // 1. Two places clipped in a row, which the same-place fold could never
  //    reach: each one's neighbour was the OTHER place.
  const a = drive(seed(), [[0, MID], [300, MID], [330, WORK], [360, OFFICE], [390, AWAY]]);
  assert.deepEqual(a.map((v) => v.place_id), [null],
    `driving past two places left ${a.length} rows`);
  assert.equal(a[0].arrived_ms, T0, 'the drive lost its own start');
  assert.equal(a[0].left_ms, null);

  // 2. A place clipped on the way HOME. The arrival home must keep its own
  //    instant: the twenty seconds at the shop belonged to the drive, and
  //    back-dating the arrival is the same lie in the other direction.
  const b = drive(seed(), [[0, MID], [300, MID], [330, WORK], [360, HOME]]);
  assert.deepEqual(b.map((v) => v.place_id), [null, 'home']);
  assert.equal(b[1].arrived_ms, T0 + 360_000, 'the arrival home was back-dated');
  assert.equal(b[0].left_ms, T0 + 360_000, 'the chain has a hole in it');

  // 3. THE SAME TRACE WITH A REAL STOP yields exactly one visit to the place.
  //    This is the half that says the fix is a threshold and not a deletion.
  const c = drive(seed(), [[0, MID], [300, MID], [330, WORK], [1530, WORK], [1560, AWAY]]);
  assert.deepEqual(c.map((v) => v.place_id), [null, 'work', null]);
  assert.equal(c[1].left_ms - c[1].arrived_ms, 1_230_000, 'the 20-minute stop lost its length');

  // 4. And a short AWAY row between two named places is NOT noise. It is
  //    leaving one place and arriving at another, and folding it would merge
  //    two stays and claim nobody travelled between them.
  const d = drive(seed(), [[0, HOME], [600, HOME], [630, AWAY], [660, WORK], [1000, WORK]]);
  assert.deepEqual(d.map((v) => v.place_id), ['home', null, 'work']);
  assert.equal(d[1].left_ms - d[1].arrived_ms, 30_000);
});

// --------------------------------------------------- live place edits (app) ---

test('naming a place around the current point back-dates the arrival', () => {
  const { people, db } = store();
  // Anchored to now: see `recent`.
  const base = recent(55);
  const seq = [
    [0, HOME], [10, HOME],
    [20, MID],
    [31, OFFICE], [40, OFFICE], [50, OFFICE],
  ];
  for (const [min, at] of seq) {
    people.ingest({ person: 'person_one', ts_ms: base + min * MIN, lat: at.lat, lon: at.lon,
      accuracy: 8, source: 'casa:ios' });
  }
  assert.equal(people.one('person_one').state, 'away');
  assert.equal(openVisits(db, 'person_one')[0].arrived_ms, base + 20 * MIN);

  const saved = people.savePlace({ name: 'Office', lat: OFFICE.lat, lon: OFFICE.lon, radius_m: 80 });
  assert.equal(saved.place.id, 'office');
  const p1 = saved.people.find((p) => p.key === 'person_one');
  assert.equal(p1.place_id, 'office');
  assert.equal(p1.state, 'Office');
  assert.equal(p1.since_ms, base + 31 * MIN, 'arrival was not back-dated to the first office point');

  const visits = checkChain(db, 'person_one');
  assert.deepEqual(visits.map((v) => v.place_id), ['home', null, 'office']);
  assert.equal(visits[1].left_ms, base + 31 * MIN);
  assert.equal(visits[1].arrived_ms, base + 20 * MIN, 'the drive was swallowed by the new stay');
  assert.deepEqual(points(db, 'person_one').map((r) => r.place_id),
    ['home', 'home', null, 'office', 'office', 'office']);
});

test('a place around a stay with no earlier evidence keeps the arrival it had', () => {
  /*
   * The walk-back's other end. Here EVERY point of the open away stay falls
   * inside the new place, so there is no fix saying when it began — the run
   * reaches the oldest point available. Splitting then would invent an arrival;
   * relabelling the row keeps the one real number we have.
   */
  const { people, db } = store();
  const src = 'casa:ios';
  for (const min of [0, 15, 30]) {
    people.ingest({ person: 'person_one', ts_ms: T0 + min * MIN, lat: MID.lat, lon: MID.lon, source: src });
  }
  /*
   * The second person ingests AFTER the first, and that is not incidental.
   * `place_visits` has an INTEGER PRIMARY KEY with no AUTOINCREMENT, so
   * SQLite assigns max(rowid)+1 among the rows that still exist — delete the
   * highest row and the next insert gets its id straight back. With the first
   * person's visit as the newest row, a delete-and-reinsert is invisible to an
   * id check; with the second person's row above it, the id is proof the row
   * was relabelled rather than replaced.
   */
  people.ingest({ person: 'person_two', ts_ms: T0, lat: HOME.lat, lon: HOME.lon, source: src });
  const before = openVisits(db, 'person_one')[0];
  assert.ok(db.prepare('SELECT MAX(id) m FROM place_visits').get().m > before.id,
    'the fixture must not leave the first person’s visit as the highest rowid');
  assert.equal(before.place_id, null);
  assert.equal(before.arrived_ms, T0);

  people.upsertPlace({ name: 'Lot', lat: MID.lat, lon: MID.lon, radius_m: 120 });
  const visits = checkChain(db, 'person_one');
  assert.equal(visits.length, 1, 'relabelling must not add a row');
  assert.equal(visits[0].id, before.id,
    'the row should have been relabelled in place, not replaced');
  assert.equal(visits[0].place_id, 'lot');
  assert.equal(visits[0].arrived_ms, T0);
  assert.equal(people.one('person_one').since_ms, T0);
  checkChain(db, 'person_two');
});

test('deleting a place puts the person back on an away visit, keeping the arrival', () => {
  const { people, db } = store();
  // Anchored to now: see `recent`.
  const base = recent(50);
  people.upsertPlace({ name: 'Office', lat: OFFICE.lat, lon: OFFICE.lon, radius_m: 80 });
  const src = 'casa:ios';
  people.ingest({ person: 'person_one', ts_ms: base, lat: MID.lat, lon: MID.lon, source: src });
  people.ingest({ person: 'person_one', ts_ms: base + 31 * MIN, lat: OFFICE.lat, lon: OFFICE.lon, source: src });
  people.ingest({ person: 'person_one', ts_ms: base + 45 * MIN, lat: OFFICE.lat, lon: OFFICE.lon, source: src });
  assert.equal(people.one('person_one').place_id, 'office');

  const gone = people.removePlace('office');
  assert.equal(gone.deleted, true);
  const p1 = gone.people.find((p) => p.key === 'person_one');
  assert.equal(p1.place_id, null);
  assert.equal(p1.state, 'away');
  // He has not moved, so the stay keeps its arrival instead of being closed
  // and reopened at the same instant — which would leave a 0-minute row.
  assert.equal(p1.since_ms, base + 31 * MIN);
  checkChain(db, 'person_one');

  // A mirrored HA zone refuses to go: HA owns its zones.
  const seeded = store();
  seeded.db.prepare("UPDATE places SET ha_zone='zone.home' WHERE id='home'").run();
  assert.equal(new People(seeded.dir, PEOPLE, fakeHa(), () => {}).deletePlace('home'), false);
  assert.equal(seeded.people.deletePlace('nosuchplace'), false);
});

test('shrinking a radius past the current point behaves like a delete', () => {
  /*
   * A geofence can still change size — `upsertPlace` normalises every write
   * to `CASA_PLACE_RADIUS_M`, so a row written under one value and saved
   * again under another is exactly that — and when it does, the visits it
   * resolved have to be reclassified. That reclassification is the subject
   * here, and it is the expensive path: `reconcileAll` relabels and merges
   * rows across the whole table.
   *
   * The caller no longer chooses, so the test moves the CONSTANT rather than
   * passing a radius. That is not a trick to make an assertion pass: it is
   * the only remaining way a place's size changes, and this is what it looks
   * like when it does. Restored at the end, because `env` is shared.
   */
  const { people, db } = store();
  const was = env.placeRadiusM;
  try {
    // Anchored to now: see `recent`.
    const base = recent(25);
    const near = north(HOME, 300);
    const src = 'casa:ios';
    env.placeRadiusM = 400;
    people.upsertPlace({ id: 'home', name: 'Home', lat: HOME.lat, lon: HOME.lon });
    people.ingest({ person: 'person_one', ts_ms: base, lat: near.lat, lon: near.lon, source: src });
    people.ingest({ person: 'person_one', ts_ms: base + 20 * MIN, lat: near.lat, lon: near.lon, source: src });
    assert.equal(people.one('person_one').place_id, 'home');

    env.placeRadiusM = 100;
    people.upsertPlace({ id: 'home', name: 'Home', lat: HOME.lat, lon: HOME.lon });
    assert.equal(people.places().find((p) => p.id === 'home').radius_m, 100,
      'the save is what normalises a row — not a migration');
    assert.equal(people.one('person_one').place_id, null);
    assert.equal(people.one('person_one').since_ms, base, 'he did not move, so the arrival stands');
    checkChain(db, 'person_one');

    env.placeRadiusM = 400;
    people.upsertPlace({ id: 'home', name: 'Home', lat: HOME.lat, lon: HOME.lon });
    assert.equal(people.one('person_one').place_id, 'home');
    assert.equal(people.one('person_one').since_ms, base);
    checkChain(db, 'person_one');
  } finally {
    env.placeRadiusM = was;
  }
});

test('a failed derivation takes the point row with it', () => {
  /*
   * The row and the visit it implies are one change. A point stored with no
   * visit — or a closed visit whose replacement never inserted — is the state
   * nothing downstream can recover from, so `ingest()` is one transaction.
   *
   * Forcing the second half to fail is the only way to prove that: a trigger
   * aborts the visit insert, and the point must not survive it.
   */
  const { people, db } = store();
  const src = 'casa:ios';
  people.ingest({ person: 'person_one', ts_ms: T0, lat: HOME.lat, lon: HOME.lon, source: src });
  assert.equal(points(db, 'person_one').length, 1);

  db.exec(`CREATE TRIGGER no_visits BEFORE INSERT ON place_visits
           BEGIN SELECT RAISE(ABORT, 'injected failure'); END`);
  assert.throws(() => people.ingest({ person: 'person_one', ts_ms: T0 + 30 * MIN,
    lat: WORK.lat, lon: WORK.lon, source: src }), /injected failure/);
  assert.equal(points(db, 'person_one').length, 1,
    'the point survived a derivation that rolled back');
  checkChain(db, 'person_one');

  // And the module recovers: commit() drops the derived state on a rollback,
  // so the next fix is derived from the rows that actually survived.
  db.exec('DROP TRIGGER no_visits');
  assert.equal(people.ingest({ person: 'person_one', ts_ms: T0 + 30 * MIN,
    lat: WORK.lat, lon: WORK.lon, source: src }).stored, true);
  assert.deepEqual(checkChain(db, 'person_one').map((v) => v.place_id), ['home', 'work']);
});

// ------------------------------------------------------------------ chaos ----

/** Deterministic PRNG, so a failure is reproducible from the printed seed. */
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('the chain invariants hold after every step of randomised traffic', () => {
  /*
   * The targeted tests above each pin one transition. This one is the net
   * underneath them: ordinary fixes, boundary jitter, coarse fixes, two-hour
   * holes, out-of-order and future stamps, and place edits interleaved — with
   * every invariant re-checked after every single step, for both people.
   *
   * Several of the bugs this file has had were only reachable by a SEQUENCE
   * (a place edit landing on a visit that a gap had just opened), which is
   * exactly what a per-transition test cannot reach.
   */
  for (const seed of [1, 7, 20261128, 99991]) {
    const r = rng(seed);
    const { people, db } = store();
    const spots = [HOME, WORK, MID, OFFICE, north(HOME, 95), north(HOME, 135),
      north(HOME, 600), north(WORK, 140), { lat: 42.3, lon: -94.1 }];
    let t = Date.now() - 20 * 86_400_000;
    let steps = 0;

    for (let i = 0; i < 160; i++) {
      const who = r() < 0.5 ? 'person_one' : 'person_two';
      const at = spots[Math.floor(r() * spots.length)];
      // Mostly minutes, sometimes a hole big enough to trip the gap rule.
      t += r() < 0.12 ? (2 + Math.floor(r() * 10)) * HOUR : (1 + Math.floor(r() * 50)) * MIN;
      const skew = r() < 0.06 ? (r() < 0.5 ? -40 * MIN : 60 * MIN) : 0;
      const accuracy = r() < 0.15 ? 50 + Math.floor(r() * 500) : 5 + Math.floor(r() * 25);
      people.ingest({ person: who, ts_ms: t + skew, lat: at.lat, lon: at.lon,
        accuracy, source: r() < 0.5 ? 'casa:ios' : 'ha:device_tracker.person_one_phone' });
      steps++;
      checkChain(db, 'person_one', `seed ${seed} step ${steps}`);
      checkChain(db, 'person_two', `seed ${seed} step ${steps}`);

      if (r() < 0.1) {
        const pick = r();
        if (pick < 0.4) {
          people.upsertPlace({ name: `Spot ${i}`, lat: at.lat, lon: at.lon,
            radius_m: 40 + Math.floor(r() * 900) });
        } else if (pick < 0.7) {
          people.upsertPlace({ id: 'home', name: 'Home', lat: HOME.lat, lon: HOME.lon,
            radius_m: 30 + Math.floor(r() * 700) });
        } else {
          const ids = people.places().map((q) => q.id).filter((q) => q !== 'home');
          if (ids.length) people.deletePlace(ids[Math.floor(r() * ids.length)]);
        }
        steps++;
        checkChain(db, 'person_one', `seed ${seed} step ${steps} (place edit)`);
        checkChain(db, 'person_two', `seed ${seed} step ${steps} (place edit)`);
      }
    }
    // The run has to have actually exercised something.
    assert.ok(points(db, 'person_one').length > 20, `seed ${seed}: too few points to mean anything`);
    assert.ok(allVisits(db, 'person_one').length > 5, `seed ${seed}: too few visits`);
    assert.ok(allVisits(db, 'person_one').some((v) => v.gap === 1), `seed ${seed}: no gap row was ever written`);
  }
});

// --------------------------------------------------------------- retention ---

test('retention keeps the open visit however old, and the straddling one whole', () => {
  const { people, db } = store();
  const now = Date.now();
  const day = 86_400_000;
  const src = 'casa:ios';
  const at = (daysAgo, extraMs = 0) => now - daysAgo * day + extraMs;
  // Two fixes per stay, so none of them is a one-point visit, and each stay in
  // a different place so the gap rule closes the one before it.
  for (const [daysAgo, place] of [[12, HOME], [10, WORK], [5, HOME]]) {
    people.ingest({ person: 'person_one', ts_ms: at(daysAgo), lat: place.lat, lon: place.lon, source: src });
    people.ingest({ person: 'person_one', ts_ms: at(daysAgo, HOUR), lat: place.lat, lon: place.lon, source: src });
  }
  const before = checkChain(db, 'person_one');
  const open = before.at(-1);
  assert.equal(open.left_ms, null);
  assert.equal(open.arrived_ms, at(5), 'the open visit must be the five-day-old one');
  const straddling = before.find((v) => v.left_ms !== null && v.left_ms > at(6) && v.arrived_ms < at(6));
  assert.ok(straddling, 'the fixture needs a visit spanning the cutoff');

  // 0 means forever, and must not be mistaken for "delete everything".
  assert.deepEqual(people.purge(0), { points: 0, visits: 0 });
  assert.equal(points(db, 'person_one').length, 6);

  const res = people.purge(6);
  assert.equal(res.points, 4, 'the four fixes older than six days should go');
  assert.equal(points(db, 'person_one').length, 2);
  for (const r of points(db, 'person_one')) assert.ok(r.ts >= at(6));

  // The open visit survives on merit: it is five days older than the cutoff,
  // so keying this on arrived_ms instead of left_ms would have taken it.
  const after = checkChain(db, 'person_one');
  assert.equal(openVisits(db, 'person_one').length, 1);
  assert.equal(openVisits(db, 'person_one')[0].arrived_ms, at(5));
  // The straddling visit is kept WHOLE — arrival older than the window and all.
  const kept = after.find((v) => v.id === straddling.id);
  assert.ok(kept, 'a visit spanning the cutoff was deleted');
  assert.equal(kept.arrived_ms, straddling.arrived_ms);
  assert.ok(kept.arrived_ms < at(6), 'its arrival should still predate the window');
  assert.equal(res.visits, before.length - after.length);
  assert.ok(res.visits > 0, 'nothing was reclaimed, so the test proves nothing');
});

// ---------------------------------------------------------------- surfaces ---

/*
 * Not everyone on the map carries a phone.
 *
 * The dog's Tractive collar is the first member with no `person` entity, a
 * percentage on `sensor.<id>_battery` rather than `_battery_level`, and
 * charging as a binary_sensor. Each of those broke a different assumption
 * that had only ever met a companion app, and the `_battery_level` →
 * `_battery_state` derivation was the dangerous one: it was a no-op on this
 * id, so it read the PERCENTAGE back as a battery state and reported "62".
 */
test('a tracker with no person entity still places, and charging is a word', () => {
  const COLLAR = [{
    key: 'dog', name: 'Dog',
    trackers: ['device_tracker.collar'],
    battery: 'sensor.collar_battery',
    charging: 'binary_sensor.collar_charging',
    geocode: null,
    visible_to: ['admin', 'member'],
  }];
  const ha = fakeHa();
  const { people } = store({ ha, roster: COLLAR });

  ha.put('sensor.collar_battery', '62');
  people.ingest({ person: 'dog', ts_ms: Date.now(), lat: HOME.lat, lon: HOME.lon,
    accuracy: 30, source: 'ha:device_tracker.collar' });

  let d = people.one('dog');
  assert.equal(d.state, 'home', 'a member with no person entity must still resolve a place');
  assert.equal(d.battery, 62);
  // The bug: `sensor.collar_battery` does not end in `_battery_level`, so the
  // derivation returned the percentage entity's own state as a battery state.
  assert.equal(d.battery_state, null, 'a percentage leaked into battery_state');

  ha.put('binary_sensor.collar_charging', 'off');
  assert.equal(people.one('dog').battery_state, null, '`off` is not a state worth reporting');
  ha.put('binary_sensor.collar_charging', 'on');
  d = people.one('dog');
  assert.equal(d.battery_state, 'charging', '`on` has to become the word the UI looks for');
  assert.equal(people.live().length, 1);
  assert.deepEqual(people.visibleTo('member').map((p) => p.key), ['dog']);
});

test('visibility, battery and geocode read only what exists', () => {
  const { ha, people } = store();
  assert.deepEqual(people.visibleTo('admin').map((p) => p.key), ['person_one', 'person_two']);
  assert.deepEqual(people.visibleTo('member').map((p) => p.key), ['person_one', 'person_two']);
  assert.deepEqual(people.visibleTo('guest'), []);
  assert.equal(people.one('nobody'), null);

  people.ingest({ person: 'person_one', ts_ms: Date.now(), lat: WORK.lat, lon: WORK.lon,
    accuracy: 12, source: 'casa:ios' });
  let p1 = people.one('person_one');
  assert.equal(p1.battery, null);
  assert.equal(p1.geocode, null);
  assert.equal(p1.battery_state, null);
  assert.equal(p1.state, 'Work');
  assert.equal(p1.stale, false);
  assert.ok(p1.distance_m > 0);
  assert.equal(p1.bearing, 'NW');

  ha.put('sensor.person_one_phone_battery_level', '64');
  ha.put('sensor.person_one_phone_battery_state', 'Charging');
  ha.put('sensor.person_one_phone_geocoded_location', '12 Example Street');
  p1 = people.one('person_one');
  assert.equal(p1.battery, 64);
  assert.equal(p1.battery_state, 'Charging');
  assert.equal(p1.geocode, '12 Example Street');

  ha.put('sensor.person_one_phone_geocoded_location', 'unavailable');
  assert.equal(people.one('person_one').geocode, null);
  // A battery entity that exists but reads `unknown` must not become 0%.
  ha.put('sensor.person_one_phone_battery_level', 'unknown');
  assert.equal(people.one('person_one').battery, null);

  // The second person names neither entity. A companion app with its sensors
  // switched off at the app level leaves them `disabled_by: integration`, so
  // they are absent from the state machine entirely.
  people.ingest({ person: 'person_two', ts_ms: Date.now(), lat: HOME.lat, lon: HOME.lon, source: 'casa:ios' });
  const p2 = people.one('person_two');
  assert.equal(p2.battery, null);
  assert.equal(p2.battery_state, null);
  assert.equal(p2.geocode, null);
  assert.equal(p2.state, 'home');

  assert.equal(people.live().length, 2);
  const stats = people.stats();
  assert.equal(stats.points, 2);
  assert.equal(stats.backfilled, false);
  assert.ok(stats.oldest_ms > 0);
});

test('a visit that straddles midnight reports per-day minutes, not its whole length', () => {
  const { people } = store();
  const src = 'casa:ios';
  // Home from 21:00 on the 20th until 02:00 on the 21st, UTC.
  const start = Date.UTC(2026, 10, 20, 21, 0);
  for (const h of [0, 1, 2, 3, 4]) {
    people.ingest({ person: 'person_one', ts_ms: start + h * HOUR, lat: HOME.lat, lon: HOME.lon, source: src });
  }
  people.ingest({ person: 'person_one', ts_ms: start + 5 * HOUR, lat: WORK.lat, lon: WORK.lon, source: src });

  const first = people.timeline('person_one', '2026-11-20', 'UTC');
  const second = people.timeline('person_one', '2026-11-21', 'UTC');
  const h20 = first.visits.find((v) => v.place_id === 'home');
  const h21 = second.visits.find((v) => v.place_id === 'home');
  // The row appears on both days, with its real arrival time on both...
  assert.equal(h20.arrived_ms, start);
  assert.equal(h21.arrived_ms, start);
  // ...but three hours of it belong to the 20th and two to the 21st. Unclipped
  // this read "Home, 300 minutes" on a 1440-minute day.
  assert.equal(h20.minutes, 180);
  assert.equal(h21.minutes, 120);
  assert.ok(first.visits.every((v) => v.minutes <= 1440));
  assert.ok(second.visits.every((v) => v.minutes <= 1440));
});

test('timeline buckets by the local day, across both DST changeovers', () => {
  const { people } = store();
  const src = 'casa:ios';
  // 23:30 and 00:30 US Central on 2026-11-20/21 are both the 21st in UTC.
  const late = Date.UTC(2026, 10, 21, 5, 30);
  const after = Date.UTC(2026, 10, 21, 6, 30);
  people.ingest({ person: 'person_one', ts_ms: late, lat: HOME.lat, lon: HOME.lon, source: src });
  people.ingest({ person: 'person_one', ts_ms: after, lat: WORK.lat, lon: WORK.lon, source: src });

  const central = 'America/Chicago';
  assert.equal(people.timeline('person_one', '2026-11-20', central).track.length, 1,
    'the 23:30 point belongs to the 20th locally');
  assert.equal(people.timeline('person_one', '2026-11-21', central).track.length, 1);
  assert.equal(people.timeline('person_one', '2026-11-21', 'UTC').track.length, 2);
  assert.deepEqual(people.timeline('person_one', 'yesterday', central),
    { visits: [], track: [], truncated: false });
  assert.deepEqual(people.timeline('nobody', '2026-11-20', central),
    { visits: [], track: [], truncated: false });

  /*
   * The DST days themselves. `dayRange` is private, so measure it through the
   * only thing that can see it: a point one millisecond inside each end of the
   * local day must be in that day, and one millisecond outside must not. That
   * pins both edges, which together pin the length.
   *
   * A fixed −06:00 offset — the thing this replaced — gets 2026-03-08 and
   * 2026-11-01 wrong by an hour at one end.
   */
  const edges = (dayISO, tz, expectStartUtc, expectEndUtc) => {
    const s = store();
    const inAtStart = Date.parse(expectStartUtc) + 1;
    const beforeStart = Date.parse(expectStartUtc) - 1;
    const inAtEnd = Date.parse(expectEndUtc) - 1;
    const afterEnd = Date.parse(expectEndUtc) + 1;
    for (const [i, ts] of [beforeStart, inAtStart, inAtEnd, afterEnd].entries()) {
      s.people.ingest({ person: 'person_one', ts_ms: ts,
        lat: HOME.lat + i * 0.5, lon: HOME.lon, source: `casa:probe${i}` });
    }
    const got = s.people.timeline('person_one', dayISO, tz).track.map((p) => p.ts);
    assert.deepEqual(got, [inAtStart, inAtEnd], `${tz} ${dayISO} boundaries`);
    return Date.parse(expectEndUtc) - Date.parse(expectStartUtc);
  };

  // Spring forward: a 23-hour local day.
  assert.equal(edges('2026-03-08', central, '2026-03-08T06:00:00Z', '2026-03-09T05:00:00Z'), 23 * HOUR);
  // Fall back: a 25-hour local day.
  assert.equal(edges('2026-11-01', central, '2026-11-01T05:00:00Z', '2026-11-02T06:00:00Z'), 25 * HOUR);
  // An ordinary day, for contrast.
  assert.equal(edges('2026-06-10', central, '2026-06-10T05:00:00Z', '2026-06-11T05:00:00Z'), 24 * HOUR);

  /*
   * Why the offset is solved TWICE. For America/Chicago, midnight UTC lands at
   * 18:00 the previous local day, which is never on the far side of a 02:00
   * transition — so a single pass happens to be right and no Chicago date can
   * tell the two apart. In a zone where UTC midnight and local midnight fall
   * on OPPOSITE sides of the changeover, a single pass is an hour out, and
   * these two dates are where that shows.
   */
  const nz = 'Pacific/Auckland';
  assert.equal(edges('2026-04-05', nz, '2026-04-04T11:00:00Z', '2026-04-05T12:00:00Z'), 25 * HOUR);
  assert.equal(edges('2026-09-27', nz, '2026-09-26T12:00:00Z', '2026-09-27T11:00:00Z'), 23 * HOUR);
});

// ------------------------------------------------------- push back into HA ---

test('only casa-sourced fixes are ever pushed back into HA', () => {
  /*
   * The source guard had ZERO coverage, and it is the only thing preventing a
   * feedback loop: a point that came FROM HA, pushed back INTO HA, changes a
   * tracker state, which the subscriber ingests, which pushes again. The flag
   * is default-off for a different reason — rule 1, a wrong arrival here opens
   * a garage door — so this suite has to turn it on to test the guard at all.
   *
   * The fake records; it calls nothing. `device_tracker.see` is still the only
   * service name this module is allowed to name, and that is asserted below.
   */
  const ha = fakeHa({ record: true });
  const { people } = store({ ha });
  const was = env.locationPushHa;
  env.locationPushHa = true;
  try {
    people.ingest({ person: 'person_one', ts_ms: T0, lat: HOME.lat, lon: HOME.lon,
      accuracy: 9, battery: 77, source: 'ha:device_tracker.person_one_phone' });
    assert.deepEqual(ha.calls, [], 'a point that came from HA was pushed back into HA');

    people.ingest({ person: 'person_one', ts_ms: T0 + 30 * MIN, lat: WORK.lat, lon: WORK.lon,
      accuracy: 9, battery: 77, source: 'casa:ios' });
    assert.equal(ha.calls.length, 1);
    const call = ha.calls[0];
    assert.equal(call.domain, 'device_tracker');
    assert.equal(call.service, 'see', 'no other HA service may be named from this module');
    assert.equal(call.data.dev_id, 'casa_person_one');
    assert.deepEqual(call.data.gps, [WORK.lat, WORK.lon]);
    assert.equal(call.data.gps_accuracy, 9);
    assert.equal(call.data.battery, 77);

    // A throttled point is not a fix anyone needs to hear about twice.
    people.ingest({ person: 'person_one', ts_ms: T0 + 30 * MIN + 1000, lat: WORK.lat, lon: WORK.lon,
      source: 'casa:ios' });
    assert.equal(ha.calls.length, 1, 'a throttled point was pushed');

    // And with the flag back off, nothing is pushed at all.
    env.locationPushHa = false;
    people.ingest({ person: 'person_one', ts_ms: T0 + 90 * MIN, lat: MID.lat, lon: MID.lon,
      source: 'casa:ios' });
    assert.equal(ha.calls.length, 1, 'the flag is not actually gating the push');
  } finally {
    env.locationPushHa = was;
  }
});

// ---------------------------------------------------------------- backfill ---

test('one day of recorder history imports as ordinary points', () => {
  /*
   * `importDay` is the only part of the backfill that is not HTTP, and this is
   * the shape the live recorder actually returns for
   * /api/history/period/...&minimal_response=false: one array per entity, each
   * row carrying entity_id, last_updated and the full attribute dictionary.
   * TypeScript's `private` is compile-time only, so the test can drive it
   * directly rather than standing up a fake HTTP server.
   */
  const { people, db } = store();
  const base = Date.now() - 3 * 86_400_000;
  const iso = (ms) => new Date(ms).toISOString();
  const row = (ms, at, extra = {}) => ({
    entity_id: 'device_tracker.person_one_phone',
    state: 'not_home',
    attributes: {
      source_type: 'gps', latitude: at.lat, longitude: at.lon,
      gps_accuracy: 12, battery_level: 81, friendly_name: "Person One's Phone",
      ...extra,
    },
    last_changed: iso(ms),
    last_updated: iso(ms),
  });

  const payload = [[
    row(base, HOME),
    row(base + 44 * MIN, HOME),
    row(base + 2 * HOUR, WORK),
    // A row with no coordinates at all — the recorder keeps these.
    { entity_id: 'device_tracker.person_one_phone', state: 'not_home',
      attributes: { source_type: 'router' }, last_updated: iso(base + 3 * HOUR) },
    // A row with no timestamp. Dating it `now` would stack three days of
    // trail onto this minute, so it is dropped instead.
    { entity_id: 'device_tracker.person_one_phone', state: 'home',
      attributes: { latitude: HOME.lat, longitude: HOME.lon } },
    row(base + 4 * HOUR, HOME, { gps_accuracy: null, battery_level: null }),
  ]];

  const n = people.importDay(PEOPLE[0], payload);
  assert.equal(n, 4, 'four of the six rows are usable fixes');
  const rows = points(db, 'person_one');
  assert.equal(rows.length, 4);
  assert.deepEqual(rows.map((r) => r.ts - base), [0, 44 * MIN, 2 * HOUR, 4 * HOUR]);
  assert.ok(rows.every((r) => r.source === 'ha:device_tracker.person_one_phone'));
  assert.equal(rows[0].battery, 81);
  assert.equal(rows[0].accuracy, 12);
  assert.equal(rows[3].battery, null, 'a null battery_level became 0%');
  assert.equal(rows[3].accuracy, null, 'a null gps_accuracy became a perfect fix');
  // Fed through the same ingest(), so the visits are derived identically.
  const visits = checkChain(db, 'person_one');
  assert.deepEqual(visits.map((v) => v.place_id), ['home', 'work', 'home']);

  // Re-running the same day is free: UNIQUE(person, ts, source).
  assert.equal(people.importDay(PEOPLE[0], payload), 0);
  assert.equal(points(db, 'person_one').length, 4);

  // Only ONE tracker's series is used per person per day, in `trackers` order.
  const b = store();
  const twin = [
    [{ entity_id: 'device_tracker.person_one_router', state: 'home',
       attributes: { latitude: HOME.lat, longitude: HOME.lon },
       last_updated: iso(base) }],
    [row(base + MIN, WORK)],
  ];
  assert.equal(b.people.importDay(PEOPLE[0], twin), 1);
  assert.equal(points(b.db, 'person_one')[0].source, 'ha:device_tracker.person_one_router',
    'splicing two phones into one day draws a sawtooth between them');

  // Nothing usable at all is 0, not a throw.
  assert.equal(b.people.importDay(PEOPLE[1], []), 0);
  assert.equal(b.people.importDay(PEOPLE[1], [[]]), 0);
});

// ------------------------------------------------------------------ config ---

test('the shipped people.yaml is valid and names the GPS trackers', () => {
  /*
   * Real config if it is here, the committed example otherwise — the same rule
   * test/policy.test.mjs uses, and for the same reason: a deployment's own
   * people.yaml names a household's phones, so it is not committed, and the
   * image build on the box therefore validates exactly what ships while a
   * clone validates the example.
   *
   * Which means what is asserted here is the CONTRACT and not an inventory of
   * ids. Every tracker is named explicitly and is a `device_tracker` — the
   * mapping never defers to `person.*`, because a person entity can be driven
   * by a presence-only tracker and discovery would then build a map with no
   * points on it and no error anywhere. And a reading nobody turned on is
   * spelled `null` rather than named, so a permanently absent entity is never
   * mistaken for a missing one. Both shapes have to be present: one person who
   * names battery and geocode, one who names neither.
   *
   * `ha_person` is OPTIONAL, and that is the contract rather than a loophole:
   * the dog's collar has no `person` entity and inventing one would put a
   * dead id in the file. When a member does name one it still has to be a
   * person entity, because a `device_tracker` there would read as the mapping
   * deferring to presence — the exact thing this file exists to prevent.
   */
  const cfgPath = ['people.yaml', 'people.example.yaml']
    .map((n) => join(here, '..', 'config', n)).find((f) => existsSync(f));
  assert.ok(cfgPath, 'neither config/people.yaml nor config/people.example.yaml exists');
  const cfg = loadPeople(cfgPath);
  assert.ok(cfg.length >= 2, `a family map needs more than one person: ${cfg.length}`);
  assert.equal(new Set(cfg.map((p) => p.key)).size, cfg.length, 'duplicate person key');

  for (const p of cfg) {
    assert.match(p.key, /^[a-z0-9_]+$/, `${p.key}: a key is a lowercase slug`);
    assert.ok(p.name, `${p.key}: no display name`);
    if (p.ha_person != null) {
      assert.match(p.ha_person, /^person\./, `${p.key}: ha_person is not a person entity`);
    }
    assert.ok(Array.isArray(p.trackers) && p.trackers.length,
      `${p.key}: no tracker named, so this person can never be placed`);
    for (const t of p.trackers) {
      assert.match(t, /^device_tracker\./, `${p.key}: ${t} is not a tracker`);
      assert.notEqual(t, p.ha_person, `${p.key}: the mapping must name trackers, not person.*`);
    }
    for (const k of ['battery', 'geocode']) {
      assert.ok(p[k] === null || /^sensor\./.test(p[k]),
        `${p.key}: ${k} must be a sensor entity or null, not ${JSON.stringify(p[k])}`);
    }
    // Charging is the one field that may legitimately be a binary_sensor: a
    // collar reports it as one. Absent is fine; a wrong domain is not.
    assert.ok(p.charging == null || /^(binary_)?sensor\./.test(p.charging),
      `${p.key}: charging must be a sensor entity or null, not ${JSON.stringify(p.charging)}`);
  }
  // The read-what-exists path and the nothing-to-read path both have to be
  // represented, or the live-surface test above is covering a shape nothing
  // ships. See `visibility, battery and geocode read only what exists`.
  assert.ok(cfg.some((p) => p.battery && p.geocode),
    'nobody names a battery and a geocode entity');
  assert.ok(cfg.some((p) => p.battery === null && p.geocode === null),
    'nobody names neither, so the absent-entity path is untested against real config');

  for (const p of cfg) assert.deepEqual(p.visible_to, ['admin', 'member']);

  /*
   * `collector` decides whether this member's own phone is allowed to be the
   * source, and it is the switch that ships casa's collector dark — the
   * mint route refuses unless it says `casa`. `loadPeople()` IGNORES unknown
   * fields, so without this assertion `collector: cassa` would pass the image
   * build, the member would silently never switch over, and the symptom would
   * be "the app isn't reporting": an absence read as a pass, which is the
   * failure this household has been bitten by repeatedly.
   */
  for (const p of cfg) {
    assert.ok(p.collector === undefined || p.collector === null
      || p.collector === 'ha' || p.collector === 'casa',
      `${p.key}: collector must be ha or casa, not ${JSON.stringify(p.collector)}`);
  }
  const typo = join(scratchFor('collector'), 'people.yaml');
  writeFileSync(typo, 'people:\n  - key: a\n    name: A\n    trackers: [device_tracker.a]\n'
    + '    visible_to: [admin]\n    collector: cassa\n');
  assert.throws(() => loadPeople(typo), /collector must be ha or casa/);
  // The two spellings that are allowed, and the absence that means `ha`.
  for (const line of ['    collector: casa\n', '    collector: ha\n', '    collector: null\n', '']) {
    const ok = join(scratchFor('collector-ok'), 'people.yaml');
    writeFileSync(ok, 'people:\n  - key: a\n    name: A\n    trackers: [device_tracker.a]\n'
      + `    visible_to: [admin]\n${line}`);
    assert.equal(loadPeople(ok).length, 1, `collector line ${JSON.stringify(line)} failed the loader`);
  }

  // An absent file disables the surface; a malformed one that EXISTS throws.
  assert.deepEqual(loadPeople(join(here, 'no-such-people.yaml')), []);
  const scratch = mkdtempSync(join(tmpdir(), 'casa-people-cfg-'));
  dirs.push(scratch);
  const bad = join(scratch, 'people.yaml');
  writeFileSync(bad, 'people:\n  - key: PersonOne\n    name: Person One\n');
  assert.throws(() => loadPeople(bad), /trackers must list/);
  // The key is wrong too — uppercase — and both problems are reported at once
  // so a typo'd file does not take three restarts to fix.
  assert.throws(() => loadPeople(bad), /key must be/);
});

test('a non-numeric env value falls back instead of silently disabling a throttle', async () => {
  /*
   * `CASA_LOCATION_MIN_METRES='25m'` used to produce NaN, and NaN makes every
   * comparison false — so the throttle stopped storing anything but place
   * changes, with nothing in the log. A fresh module registry is needed
   * because config.js reads process.env once, at import.
   */
  const before = { ...process.env };
  process.env.CASA_LOCATION_MIN_METRES = '25m';
  process.env.CASA_LOCATION_MIN_SEC = 'sixty';
  const warned = [];
  const realWarn = console.warn;
  console.warn = (m) => warned.push(String(m));
  try {
    const fresh = await import(`../dist/config.js?typo=${Date.now()}`);
    assert.equal(fresh.env.locationMinMetres, 25, 'a typo must not become NaN');
    assert.equal(fresh.env.locationMinSec, 60);
    assert.ok(warned.some((m) => m.includes('25m')), 'the typo was not reported');
    assert.ok(warned.some((m) => m.includes('sixty')));
  } finally {
    console.warn = realWarn;
    process.env.CASA_LOCATION_MIN_METRES = before.CASA_LOCATION_MIN_METRES;
    process.env.CASA_LOCATION_MIN_SEC = before.CASA_LOCATION_MIN_SEC;
  }
});

test('a cold boot seeds zones once HA\'s cache arrives, not before', async () => {
  // THE BUG THIS EXISTS FOR, found on the first real deploy. `ha.start()` only
  // opens a websocket; the state cache is filled by the get_states reply a few
  // hundred milliseconds later. Seeding places synchronously in start() read an
  // empty map, logged "seeded 0 place(s)", and marked itself done — so with no
  // Home to resolve against, all 569 backfilled points became ONE
  // undifferentiated away stretch per person, and the marker meant it would
  // never repair itself.
  const { ha, people, db } = store({ seedPlaces: false });
  assert.equal(ha.states.size, 0, 'the cache must be empty when start() runs, as it is on a cold boot');

  people.start();
  assert.equal(db.prepare('select count(*) as n from places').get().n, 0,
    'nothing to seed from yet, so nothing should have been seeded');

  // The get_states reply lands.
  ha.put('zone.home', '1',
    { latitude: HOME.lat, longitude: HOME.lon, radius: 100, friendly_name: 'Home' });

  const deadline = Date.now() + 5000;
  while (db.prepare('select count(*) as n from places').get().n === 0 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50));
  }

  const rows = db.prepare('select id, name, radius_m, ha_zone from places').all();
  assert.equal(rows.length, 1, 'the zone never got seeded once the cache arrived');
  assert.equal(rows[0].ha_zone, 'zone.home');
  assert.equal(rows[0].radius_m, 100);
  people.stop();
});

/* ===========================================================================
 * STAYS, JOURNEYS AND HOLES — derived on read.
 *
 * This is the part of the feature that can silently become a lie, so it is
 * tested both ways round. The rule that matters is NOT "an away row is a
 * trip": it is "an away row with fixes that MOVED is a trip". The inverse
 * once cost ten days of real history, merged into a single open away row 238
 * hours long for somebody who slept at home every one of those nights.
 * ======================================================================== */

/** A visit row, as `toVisit` shapes one. */
const vis = (over = {}) => ({
  id: 1, person: 'person_one', place_id: null, place_name: 'Away',
  arrived_ms: T0, left_ms: T0 + 30 * MIN, minutes: 30,
  lat: HOME.lat, lon: HOME.lon, gap: false,
  last_place_id: null, last_place_name: null, kind: 'stay', ...over,
});
/** A fix inside that row, `m` metres north of HOME. */
const fix = (atMin, m) => ({ ts: T0 + atMin * MIN, ...north(HOME, m), accuracy: 10 });

test('A SILENCE IS NEVER A JOURNEY — a gap row cannot be promoted, ever', () => {
  // Whatever its duration, and whatever is handed to it as evidence. The
  // store writes a hole with lat/lon NULL deliberately, so BOTH guards are
  // asserted: the flag, and the missing position.
  for (const minutes of [1, 30, 240, 14_280 /* 238 hours, the real bug */]) {
    const hole = vis({
      gap: true, lat: null, lon: null, place_id: null,
      left_ms: T0 + minutes * MIN, minutes,
    });
    assert.equal(visitKind(hole, []), 'gap', `${minutes} min of silence`);
    // Even with two far-apart fixes wrongly attributed to it.
    assert.equal(visitKind(hole, [fix(0, 0), fix(20, 5000)]), 'gap',
      `${minutes} min of silence, with fixes handed to it`);
  }
});

test('a row with no coordinates is never a journey, gap flag or not', () => {
  // The structural guard, independent of the flag: nothing without a position
  // is evidence of travel.
  const nowhere = vis({ lat: null, lon: null, gap: false });
  assert.equal(visitKind(nowhere, [fix(0, 0), fix(20, 5000)]), 'stay');
  assert.notEqual(visitKind(nowhere, [fix(0, 0), fix(20, 5000)]), 'journey');
});

test('a named place is a stay, however far its fixes wandered', () => {
  const stay = vis({ place_id: 'home', place_name: 'Home' });
  assert.equal(visitKind(stay, [fix(0, 0), fix(20, 9000)]), 'stay');
});

test('an away row is promoted only on fixes that moved', () => {
  // One fix is not two points, so there is no distance to measure.
  assert.equal(visitKind(vis(), [fix(0, 0)]), 'stay', 'one fix');
  assert.equal(visitKind(vis(), []), 'stay', 'no fixes at all');
  // Two fixes that stayed inside one place radius: a phone drifting in a car
  // park is not a drive.
  assert.equal(visitKind(vis(), [fix(0, 0), fix(20, env.placeRadiusM - 20)]), 'stay',
    'inside one radius');
  // Two fixes 3 km apart: travel, evidenced.
  assert.equal(visitKind(vis(), [fix(0, 0), fix(20, 3000)]), 'journey');
  // Exactly AT the radius is not past it — the threshold is strict, on the
  // side that under-claims.
  assert.equal(visitKind(vis(), [fix(0, 0), fix(20, env.placeRadiusM)]), 'stay', 'at the radius');
});

test('the journey threshold is the one place radius, not a second number', () => {
  const pts = [fix(0, 0), fix(20, 300)];
  assert.equal(visitKind(vis(), pts, 150), 'journey');
  assert.equal(visitKind(vis(), pts, 400), 'stay');
});

test('fixesIn takes the row window, and an open row runs to now', () => {
  const track = [fix(-10, 10), fix(5, 20), fix(25, 30), fix(45, 40)];
  const closed = vis({ arrived_ms: T0, left_ms: T0 + 30 * MIN });
  assert.deepEqual(fixesInVisit(track, closed, T0 + 60 * MIN).map((t) => t.ts),
    [T0 + 5 * MIN, T0 + 25 * MIN]);
  const open = vis({ arrived_ms: T0, left_ms: null });
  assert.equal(fixesInVisit(track, open, T0 + 60 * MIN).length, 3);
  // A coordinate-less point is not evidence and never counts as a fix.
  assert.equal(fixesInVisit([{ ts: T0 + MIN, lat: null, lon: null }], open, T0 + MIN).length, 0);
});

test('timeline labels every row, and the day reads as stays and journeys', () => {
  const { people } = store();
  // home → away → work → away → home, the same walk the chain test uses.
  walkTheDay(people);
  const day = people.timeline('person_one', '2026-11-20', 'UTC');
  /*
   * The whole point of the shape: the two away stretches are JOURNEYS,
   * because their fixes moved three kilometres, and the three place rows are
   * stays. That is the day Devon asked for — Home · To Work · Work · To Home
   * — and it is derived, with no table behind it.
   */
  assert.deepEqual(day.visits.map((v) => v.kind),
    ['stay', 'journey', 'stay', 'journey', 'stay']);
  for (const v of day.visits) {
    assert.ok(['stay', 'journey', 'gap'].includes(v.kind), `kind was ${v.kind}`);
    if (v.place_id) assert.equal(v.kind, 'stay', 'a place is never a trip');
  }
});

test('a day of holes labels every hole a hole and promotes none of them', () => {
  const { people } = store();
  const src = 'casa:ios';
  const far = north(HOME, 5000);
  // Two sightings three days apart, in two very different places. Everything
  // between them is silence, which the store writes as holes — and not one of
  // them may become a trip, however far apart the sightings were.
  people.ingest({ person: 'person_one', ts_ms: T0, lat: HOME.lat, lon: HOME.lon, source: src });
  people.ingest({ person: 'person_one', ts_ms: T0 + 6 * HOUR, lat: far.lat, lon: far.lon, source: src });
  people.ingest({ person: 'person_one', ts_ms: T0 + 20 * HOUR, lat: HOME.lat, lon: HOME.lon, source: src });
  const day = people.timeline('person_one', '2026-11-20', 'UTC');
  const holes = day.visits.filter((v) => v.gap);
  assert.ok(holes.length >= 1, 'the silences should have produced holes');
  for (const h of holes) {
    assert.equal(h.kind, 'gap');
    assert.equal(h.lat, null, 'a hole has no position, and that is what protects it');
  }
  assert.equal(day.visits.filter((v) => v.kind === 'journey' && v.gap).length, 0);
});

/* ===========================================================================
 * ONE RADIUS
 * ======================================================================== */

test('every place written through upsertPlace comes back at the one radius', () => {
  const { people } = store({ seedPlaces: false });
  for (const asked of [undefined, 25, 100, 400, 20_000]) {
    const saved = people.upsertPlace({
      name: `P${asked}`, lat: HOME.lat, lon: HOME.lon, radius_m: asked,
    });
    assert.equal(saved.radius_m, env.placeRadiusM,
      `a caller asking for ${asked} got ${saved.radius_m}`);
  }
  // And again on an edit, which is the path an existing oversized row takes.
  const edited = people.upsertPlace({
    id: 'p400', name: 'P400', lat: HOME.lat, lon: HOME.lon, radius_m: 9999,
  });
  assert.equal(edited.radius_m, env.placeRadiusM);
});

/* ===========================================================================
 * ASKING A PHONE TO REPORT
 *
 * NOT ONE REAL SERVICE CALL anywhere in here: the default fake upstream
 * throws if anything reaches `callService`, and the suites that expect a call
 * use the recording fake, which touches nothing. Hard rule 2, and this is the
 * route that makes it tempting.
 * ======================================================================== */

const ROSTER_LOCATE = [
  { key: 'person_one', name: 'Person One', ha_person: 'person.person_one',
    trackers: ['device_tracker.person_one_phone'],
    locate: 'notify.mobile_app_person_one_iphone', visible_to: ['admin', 'member'] },
  { key: 'person_two', name: 'Person Two', ha_person: 'person.person_two',
    trackers: ['device_tracker.person_two_phone'], locate: null,
    visible_to: ['admin', 'member'] },
  // No ha_person and no locate: the collar.
  { key: 'pet', name: 'Pet', trackers: ['device_tracker.pet_collar'],
    visible_to: ['admin', 'member'] },
];

test('kind is tracker exactly when there is no person entity, and locate is a boolean', () => {
  const { people } = store({ roster: ROSTER_LOCATE, ha: fakeHa({ record: true }) });
  const by = new Map(people.live().map((p) => [p.key, p]));
  assert.equal(by.get('person_one').kind, 'person');
  assert.equal(by.get('person_two').kind, 'person');
  assert.equal(by.get('pet').kind, 'tracker');
  // A boolean, never the service name: nothing in the browser ever learns
  // what HA calls anybody's phone.
  assert.equal(by.get('person_one').locate, true);
  assert.equal(by.get('person_two').locate, false);
  assert.equal(by.get('pet').locate, false);
  for (const p of people.live()) {
    assert.equal(typeof p.locate, 'boolean');
    assert.ok(!JSON.stringify(p).includes('notify.'), `${p.key} leaked a service name`);
  }
});

test('a locate value that is not a mobile_app notify service fails the config', () => {
  const dir = mkdtempSync(join(tmpdir(), 'casa-locate-'));
  dirs.push(dir);
  const write = (locate) => {
    const f = join(dir, 'people.yaml');
    writeFileSync(f, `people:\n  - key: a\n    name: A\n    trackers: [device_tracker.a]\n`
      + `    visible_to: [admin]\n    locate: ${locate}\n`);
    return f;
  };
  // The shapes somebody would actually reach for, and the shapes an attacker
  // would. None of them boots.
  for (const bad of ['lock.front_door', 'notify.persistent_notification', 'script.anything',
    '"notify.mobile_app_x; lock.unlock"', '"notify.mobile_app_"', '"NOTIFY.MOBILE_APP_X"',
    '"../notify.mobile_app_x"', '12']) {
    assert.throws(() => loadPeople(write(bad)), /locate must be a notify\.mobile_app_/,
      `${bad} was accepted`);
  }
  // Absent and null both mean "nothing to ask", and both are fine.
  assert.equal(loadPeople(write('null'))[0].locate, null);
  assert.equal(loadPeople(write('notify.mobile_app_someones_iphone'))[0].locate,
    'notify.mobile_app_someones_iphone');
  // And the predicate the route leans on agrees, on its own.
  assert.equal(locateServiceOk('notify.mobile_app_x'), true);
  assert.equal(locateServiceOk('notify.mobile_app_'), false);
  assert.equal(locateServiceOk('lock.front_door'), false);
  assert.equal(locateServiceOk(null), false);
  assert.equal(locateServiceOk(undefined), false);
  assert.ok(LOCATE_SERVICE_PREFIX.startsWith('notify.'));
});

test('requestLocation calls the configured notify service, and only that', async () => {
  const ha = fakeHa({ record: true });
  const { people } = store({ roster: ROSTER_LOCATE, ha });
  const r = await people.requestLocation('person_one');
  assert.equal(r.ok, true);
  assert.equal(ha.calls.length, 1);
  // notify.mobile_app_x → domain `notify`, service `mobile_app_x`.
  assert.deepEqual(ha.calls[0], {
    domain: 'notify',
    service: 'mobile_app_person_one_iphone',
    data: { message: LOCATE_MESSAGE },
  });
  assert.equal(LOCATE_MESSAGE, 'request_location_update');
  // Nothing actuable is reachable through it, and nothing names an entity.
  assert.ok(!JSON.stringify(ha.calls[0]).includes('entity_id'));
  assert.ok(!/^(lock|cover|alarm_control_panel|switch|script)$/.test(ha.calls[0].domain));
});

test('a member with no locate channel is refused, and NOTHING is called', async () => {
  const ha = fakeHa({ record: true });
  const { people } = store({ roster: ROSTER_LOCATE, ha });
  for (const key of ['person_two', 'pet', 'nobody']) {
    const r = await people.requestLocation(key);
    assert.equal(r.ok, false, key);
    assert.equal(r.reason, 'no_channel', key);
  }
  assert.equal(ha.calls.length, 0, 'a refusal must not reach the upstream');
});

test('a locate service that is not notify.mobile_app_* is refused at the call site too', async () => {
  // The belt to loadPeople's braces: a store built by hand, or a config that
  // changed under a running process, must still not produce the call.
  const ha = fakeHa({ record: true });
  const { people } = store({
    ha,
    roster: [{ key: 'a', name: 'A', ha_person: 'person.a', trackers: ['device_tracker.a'],
      locate: 'lock.front_door', visible_to: ['admin'] }],
  });
  const r = await people.requestLocation('a');
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'refused');
  assert.equal(ha.calls.length, 0, 'IT CALLED A LOCK');
  // And the boolean the API hands the browser says there is nothing to ask.
  assert.equal(people.live()[0].locate, false);
});

test('the rate limiter: a floor per phone, a floor per household, a cap per hour', () => {
  // 60 s per phone, 20 s across the household, 3/hour here so the cap is
  // reachable without a loop of twenty.
  const lim = new LocateLimiter(60, 20, 3);
  const t = 1_700_000_000_000;

  // First ask: allowed, and it reports when the next one may happen.
  const a = lim.check('one', t);
  assert.equal(a.ok, true);
  assert.equal(a.next_allowed_ms, t + 60_000);
  lim.took('one', t);

  // The SAME phone, inside its own minute: refused, with a time.
  const again = lim.check('one', t + 30_000);
  assert.equal(again.ok, false);
  assert.equal(again.reason, 'rate_limited');
  assert.equal(again.next_allowed_ms, t + 60_000);

  // A DIFFERENT phone, one second later: refused by the household floor,
  // which the per-phone floor alone would have allowed. This is the case a
  // single limit misses — a fast thumb down a list of three.
  const other = lim.check('two', t + 1_000);
  assert.equal(other.ok, false);
  assert.equal(other.next_allowed_ms, t + 20_000);
  // Past the household floor, it goes through.
  assert.equal(lim.check('two', t + 21_000).ok, true);

  // A CHECK THAT IS NOT TAKEN SPENDS NOTHING — a request that dies on a
  // prefix check or an upstream refusal must not cost anybody their budget.
  assert.equal(lim.usedThisHour('two', t + 21_000), 0);

  // The hourly cap, counted over a ROLLING hour rather than a bucket.
  lim.took('one', t + 10 * 60_000);
  lim.took('one', t + 20 * 60_000);
  assert.equal(lim.usedThisHour('one', t + 20 * 60_000), 3);
  const capped = lim.check('one', t + 30 * 60_000);
  assert.equal(capped.ok, false);
  assert.equal(capped.reason, 'rate_limited');
  // The next slot is when the OLDEST of the three falls out of the window.
  assert.equal(capped.next_allowed_ms, t + 3_600_000);
  assert.equal(lim.check('one', t + 3_600_001).ok, true, 'the window never empties');
});

test('a rate-limited request makes no call at all', async () => {
  const ha = fakeHa({ record: true });
  const { people } = store({ roster: ROSTER_LOCATE, ha });
  const t = Date.now();
  assert.equal((await people.requestLocation('person_one', t)).ok, true);
  const second = await people.requestLocation('person_one', t + 1_000);
  assert.equal(second.ok, false);
  assert.equal(second.reason, 'rate_limited');
  assert.ok(second.next_allowed_ms > t);
  assert.equal(ha.calls.length, 1, 'the refused request still reached the upstream');
});

// ------------------------------------------- stationary silence (held gap) ---

function nightShape(next, { speed, nextAfterMin = 5 * 60, at = HOME, prior = MID } = {}) {
  const { people } = store();
  const t0 = Date.UTC(2026, 11, 5, 15, 0);
  people.ingest({ person: 'person_one', ts_ms: t0 - 20 * MIN, lat: prior.lat, lon: prior.lon, source: 'casa:ios' });
  people.ingest({ person: 'person_one', ts_ms: t0, lat: at.lat, lon: at.lon, speed, source: 'casa:ios' });
  people.ingest({ person: 'person_one', ts_ms: t0 + nextAfterMin * MIN, lat: next.lat, lon: next.lon, source: 'casa:ios' });
  return people.timeline('person_one', '2026-12-05', 'UTC').visits.find((q) => q.gap);
}

test('held gap: silence at a saved place, next fix nearby, is called by the place', () => {
  const g = nightShape(north(HOME, 300), { speed: 0 });
  assert.ok(g, 'the hole is still stored as a hole');
  assert.equal(g.gap, true);
  assert.equal(g.held_name, 'Home');
  assert.equal(g.held_place_id, 'home');
  // Where the silence was spent, so tapping the row can show it on the map.
  assert.equal(g.held_lat, HOME.lat);
  assert.equal(g.held_lon, HOME.lon);
});

test('held gap: unsaved spot is named by the town from the offline gazetteer', () => {
  const g = nightShape(north(MID, 300), { at: MID });
  assert.ok(g);
  assert.ok(g.held_name && g.held_name !== 'No data' && g.held_name !== 'Unknown area', `got ${g.held_name}`);
  assert.equal(g.held_place_id, null);
  assert.equal(g.held_lat, MID.lat);
  assert.equal(g.held_lon, MID.lon);
});

test('held gap: stays UNKNOWN when the next fix is far, the last fix was fast, or it was too long', () => {
  assert.equal(nightShape(WORK, { speed: 0 }).held_name, null, 'resurfaced far away: they travelled unreported');
  assert.equal(nightShape(north(HOME, 300), { speed: 25, prior: HOME }).held_name, null, 'went quiet mid-drive (no drive row before it)');
  assert.equal(nightShape(north(HOME, 300), { speed: 0, nextAfterMin: 13 * 60 }).held_name, null, 'over 12 h reads stale');
});

test('held gap: a hole with no later fix (the live tail) is never held', () => {
  const { people } = store();
  const t0 = Date.UTC(2026, 11, 5, 15, 0);
  people.ingest({ person: 'person_one', ts_ms: t0, lat: HOME.lat, lon: HOME.lon, speed: 0, source: 'casa:ios' });
  const day = people.timeline('person_one', '2026-12-05', 'UTC').visits;
  assert.ok(day.every((q) => q.held_name === null && q.held_lat === null && q.held_lon === null));
});

test('held gap: GPS jitter and drive arrivals — 502 m apart still reads as stayed; 2 km does not', () => {
  assert.equal(nightShape(north(HOME, 502), { speed: 0 }).held_name, 'Home', '502 m failed the old 500 m rule');
  assert.equal(nightShape(north(HOME, 1400), { speed: 0 }).held_name, 'Home');
  assert.equal(nightShape(north(HOME, 2000), { speed: 0 }).held_name, null, 'resurfaced a few km away stays unknown');
});

test('held gap: a drive that ends at the silence does not need a slow last fix', () => {
  const shape = (next) => {
    const { people } = store();
    const t0 = Date.UTC(2026, 11, 5, 15, 0);
    // a real drive row: several fixes MID -> HOME, the arrival fix still at 25 m/s
    for (const [m, f] of [[-12, 0], [-9, 0.3], [-6, 0.6], [-3, 0.9]]) {
      people.ingest({ person: 'person_one', ts_ms: t0 + m * MIN, lat: MID.lat + (HOME.lat - MID.lat) * f,
        lon: MID.lon + (HOME.lon - MID.lon) * f, speed: 25, source: 'casa:ios' });
    }
    people.ingest({ person: 'person_one', ts_ms: t0, lat: HOME.lat, lon: HOME.lon, speed: 25, source: 'casa:ios' });
    people.ingest({ person: 'person_one', ts_ms: t0 + 5 * 60 * MIN, lat: next.lat, lon: next.lon, source: 'casa:ios' });
    const day = people.timeline('person_one', '2026-12-05', 'UTC').visits;
    const i = day.findIndex((q) => q.gap);
    return { gap: day[i], before: day[i - 1] };
  };
  const a = shape(north(HOME, 300));
  assert.equal(a.before?.kind, 'journey');
  assert.equal(a.gap.held_name, 'Home');
  assert.equal(shape(north(HOME, 2000)).gap.held_name, null, 'resurfacing a few km away stays unknown');
});

/* ---------------------------------------- a journey that parks somewhere ---
 *
 * 2026-12-16, Vida: "From Wolffs · 7:46 AM – 8:50 AM · 11 mi · 1h 4m · top
 * 64 mph · rough route". The real fixes: 15 minutes of driving at 40-64 mph
 * with a fix every ~11 s, then the phone parked at an UNSAVED spot (fixes at
 * +1, +4 and +9 min, all within ~40 m), then an HA relay of the parked fix
 * stamped 40 min later. Nothing closes an away row at an unsaved place, so the
 * whole 64 minutes was one journey. The pattern below is that shape on
 * made-up coordinates.
 */
const east = (base, m) => ({ lat: base.lat, lon: base.lon + m / (111195 * Math.cos(base.lat * Math.PI / 180)) });
const S = 1000;

/** Drive east from `from` for `driveS` seconds at `mps`, a fix every 11 s; then park. */
function parkedDrive(t0, from = HOME, { driveS = 15 * 60, mps = 25, park = [60, 240, 540, 2940] } = {}) {
  const pts = [];
  let s = 0;
  for (; s <= driveS; s += 11) pts.push({ ts: t0 + s * S, ...east(from, s * mps), accuracy: 2, speed: mps });
  const end = east(from, driveS * mps);
  park.forEach((p, i) => pts.push({ ts: t0 + (driveS + p) * S, ...north(end, (i % 2) * 20), accuracy: 7, speed: i < 2 ? 0 : null }));
  return pts;
}

const awayRow = (pts, left = pts.at(-1).ts) => ({
  id: 485, person: 'person_one', place_id: null, place_name: 'Away',
  arrived_ms: pts[0].ts, left_ms: left, minutes: Math.round((left - pts[0].ts) / MIN),
  lat: pts[0].lat, lon: pts[0].lon, gap: false, last_place_id: null, last_place_name: null,
  held_name: null, held_place_id: null, held_lat: null, held_lon: null, area_name: null, kind: 'journey',
});

test('splitJourney: a drive that parks somewhere unsaved ends where it parked', () => {
  const pts = parkedDrive(T0);
  const v = awayRow(pts);
  assert.equal(visitKind(v, pts), 'journey');
  const parts = splitJourney(v, pts);
  assert.deepEqual(parts.map((p) => p.kind), ['journey', 'stay']);
  const [drive, parked] = parts;
  assert.equal(drive.arrived_ms, v.arrived_ms);
  // The drive runs to the stop's first fix (door to door: the first parked
  // fix, a minute after the wheels stopped), never to the late relay.
  assert.equal(drive.left_ms - drive.arrived_ms, 16 * MIN);
  assert.equal(parked.arrived_ms, drive.left_ms);
  assert.equal(parked.left_ms, v.left_ms, 'the stored row\'s end is kept: nothing is invented or dropped');
  assert.equal(drive.minutes + parked.minutes, v.minutes);
  assert.equal(parked.place_id, null);
  assert.ok(Math.abs(parked.lon - pts.at(-1).lon) < 0.001, 'the stay sits where the phone parked');
  assert.ok(parts.every((p) => p.id === v.id), 'every piece is a slice of the stored row');
});

test('splitJourney: an open row that parks stays open as a stay', () => {
  const pts = parkedDrive(T0, HOME, { park: [60, 240, 540] });
  const parts = splitJourney(awayRow(pts, null), pts);
  assert.deepEqual(parts.map((p) => p.kind), ['journey', 'stay']);
  assert.equal(parts[1].left_ms, null);
  assert.notEqual(parts[0].left_ms, null, 'the drive itself is over');
});

test('splitJourney: a stop in the middle makes two drives; a red light makes none', () => {
  const first = parkedDrive(T0, HOME, { driveS: 600, park: [60, 300, 600] });
  const again = parkedDrive(first.at(-1).ts + 60 * S, first.at(-1), { driveS: 600, park: [] });
  const pts = [...first, ...again];
  const parts = splitJourney(awayRow(pts), pts);
  assert.deepEqual(parts.map((p) => p.kind), ['journey', 'stay', 'journey']);
  assert.equal(parts[2].left_ms, pts.at(-1).ts);

  // Two minutes held at a light: under JOURNEY_STOP_MIN_MS, so one drive.
  const light = parkedDrive(T0, HOME, { driveS: 600, park: [30, 60, 90, 120] });
  const go = parkedDrive(light.at(-1).ts + 11 * S, light.at(-1), { driveS: 600, park: [] });
  const pts2 = [...light, ...go];
  assert.ok(120 * S < JOURNEY_STOP_MIN_MS);
  assert.deepEqual(splitJourney(awayRow(pts2), pts2).map((p) => p.kind), ['journey']);
});

test('splitJourney: a drive with no stop in it comes back untouched', () => {
  const pts = parkedDrive(T0, HOME, { park: [] });
  const v = awayRow(pts);
  assert.deepEqual(splitJourney(v, pts), [v]);
  // Only journeys are ever cut.
  assert.deepEqual(splitJourney({ ...v, kind: 'stay' }, pts), [{ ...v, kind: 'stay' }]);
});

test('timeline: leaving Home and parking somewhere unsaved is a trip, then a stay', () => {
  const { people } = store();
  const t0 = T0 + 10 * MIN;
  people.ingest({ person: 'person_one', ts_ms: T0, ...HOME, accuracy: 6, source: 'casa:ios' });
  people.ingest({ person: 'person_one', ts_ms: T0 + 5 * MIN, ...HOME, accuracy: 6, source: 'casa:ios' });
  // A minute apart so the store keeps them (CASA_LOCATION_MIN_SEC=60 here).
  for (const p of parkedDrive(t0, HOME, { driveS: 15 * 60, park: [] }).filter((_, i) => i % 6 === 0)) {
    people.ingest({ person: 'person_one', ts_ms: p.ts, lat: p.lat, lon: p.lon, accuracy: 6, speed: 25, source: 'casa:ios' });
  }
  const end = east(HOME, 15 * 60 * 25);
  for (const m of [16, 19, 24, 64]) {
    people.ingest({ person: 'person_one', ts_ms: t0 + m * MIN, ...end, accuracy: 7, speed: 0, source: 'casa:ios' });
  }
  const day = people.timeline('person_one', '2026-11-20', 'UTC');
  const kinds = day.visits.map((v) => `${v.kind}:${v.place_id ?? '-'}`);
  assert.deepEqual(kinds, ['stay:home', 'journey:-', 'stay:-'], kinds.join(' '));
  const trip = day.visits[1];
  assert.ok(trip.minutes >= 14 && trip.minutes <= 16, `the trip is ${trip.minutes} min, not the parking`);
  assert.ok(day.visits[2].minutes >= 40, 'the parked time is a stay');
});
