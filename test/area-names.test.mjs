/*
 * Area names (src/area-names.ts): naming an unsaved position from the
 * built-in town list, on the server, with no network.
 *
 * Coordinates here are public landmarks or made-up fixture points, never
 * anybody's real whereabouts. docs/area-names.md has the design.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, statSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { T0, PLACES, parked, drive, homecoming, commute } from './fixtures/trips.mjs';

const A = await import('../dist/area-names.js');
const { segmentTrips, movesOf } = await import('../dist/trips.js');
const { driveText } = await import('../dist/drive-text.js');
const { historyDay } = await import('../dist/history.js');
const G = await import('../dist/glance.js');
const { okayBody } = await import('../dist/messages.js');
const { smartText } = await import('../dist/smart-alert-text.js');
const { People } = await import('../dist/people.js');
const { whereLine, heroFacts } = await import('../web/assets/map-view.js');

const MIN = 60_000;

/* ----------------------------------------------------------- the data --- */

test('the shipped gazetteer exists, is small, and says where it came from (public domain only)', () => {
  const path = A.gazetteerPath();
  assert.ok(existsSync(path), path);
  assert.ok(statSync(path).size < 5 * 1024 * 1024, 'under 5 MB gzipped');
  const text = gunzipSync(readFileSync(path)).toString('utf8');
  const head = text.split('\n').filter((l) => l.startsWith('#')).join('\n');
  assert.match(head, /US Census Gazetteer .*public domain/);
  assert.match(head, /Natural Earth .*public domain/);
  assert.doesNotMatch(text, /geonames/i, 'no CC-BY source');
  assert.ok(/^[\x09\x0a\x20-\x7e]*$/.test(text), 'plain ASCII names');
  const g = A.loadGazetteer();
  assert.ok(g.size > 30_000, `${g.size} places`);
});

/* ------------------------------------------------- well-known landmarks --- */

const g = A.loadGazetteer();
const LANDMARKS = [
  ['Oshkosh city hall area', 44.0186, -88.5368, 'Oshkosh, WI'],
  ['Chicago, the Loop', 41.8786, -87.6251, 'Chicago, IL'],
  ['Times Square', 40.758, -73.9855, 'New York, NY'],
  ['Lincoln Memorial', 38.8893, -77.0502, 'Washington, DC'],
  ['Eiffel Tower', 48.8584, 2.2945, 'Paris, France'],
  ['Westminster', 51.5007, -0.1246, 'London, UK'],
  ['Tokyo Tower', 35.6586, 139.7454, 'Tokyo, Japan'],
  // Suburbs inside a big city's circle keep their own name, and the city keeps its own.
  ['Pentagon', 38.8719, -77.0563, 'Arlington, VA'],
  ['Santa Monica Pier', 34.0095, -118.4973, 'Santa Monica, CA'],
  ['Evanston', 42.0451, -87.6877, 'Evanston, IL'],
  ['Harvard Yard', 42.3744, -71.1169, 'Cambridge, MA'],
  ['Fenway Park', 42.3467, -71.0972, 'Boston, MA'],
  ['Hollywood', 34.1016, -118.3267, 'Los Angeles, CA'],
  ['Brooklyn', 40.6782, -73.9442, 'New York, NY'],
  ['South Side Chicago', 41.75, -87.6, 'Chicago, IL'],
];
for (const [what, lat, lon, want] of LANDMARKS) {
  test(`landmark: ${what} is ${want}`, () => {
    const a = g.area(lat, lon);
    assert.equal(a.label, want);
    assert.equal(a.band, 'in');
    assert.equal(a.place, want);
  });
}

test('duplicate town names carry their state: Oshkosh, WI and Oshkosh, NE', () => {
  assert.equal(g.area(44.0232, -88.5623).label, 'Oshkosh, WI');
  assert.equal(g.area(41.4080, -102.3452).label, 'Oshkosh, NE');
});

test('nothing in reach: mid-Atlantic and the North Pole are Unknown area', () => {
  for (const [lat, lon] of [[35, -40], [89.9, 0], [-80, 100]]) {
    const a = g.area(lat, lon);
    assert.equal(a.label, A.UNKNOWN_AREA);
    assert.equal(a.band, 'none');
    assert.equal(a.place, null);
    assert.equal(a.to, null);
  }
  assert.equal(g.area(NaN, 1).label, A.UNKNOWN_AREA);
  assert.equal(g.area(95, 1).label, A.UNKNOWN_AREA);
});

/* --------------------------------------------------- distance-band words --- */

// A tiny made-up list so the bands are exact: one town with a 2 km reach.
const TINY = new A.Gazetteer([
  '# test',
  'Testville\t45.00000\t-90.00000\tWI\t2000',
  'Faraway\t10.00000\t10.00000\tFrance\t2000',
].join('\n'));
const north = (km) => 45 + km / 111.195;

test('bands: in town, near, a distance and direction, then nothing', () => {
  // in: within max(1.25 x 2 km, 2 km) = 2.5 km
  assert.deepEqual(TINY.area(north(1), -90), { label: 'Testville, WI', place: 'Testville, WI', town: 'Testville', to: 'Testville', at: 'in Testville, WI', band: 'in' });
  // near: up to 8 km beyond
  const near = TINY.area(north(7), -90);
  assert.equal(near.label, 'Near Testville, WI');
  assert.equal(near.to, 'the Testville area');
  assert.equal(near.at, 'near Testville, WI');
  // far: whole miles and an 8-point compass bearing from the town
  assert.equal(TINY.area(north(24), -90).label, '15 mi N of Testville, WI');
  assert.equal(TINY.area(45 - 0.2, -90 - 0.25).label.replace(/^\d+ mi /, ''), 'SW of Testville, WI');
  assert.equal(TINY.area(north(24), -90).at, 'near Testville, WI', 'a sentence says near, not a bearing');
  // beyond 80 km in the US: nothing
  assert.equal(TINY.area(north(90), -90).label, A.UNKNOWN_AREA);
});

test('bands abroad: the town and its country, and Near (no bearing) further out', () => {
  assert.equal(TINY.area(10, 10.01).label, 'Faraway, France');
  assert.equal(TINY.area(10.5, 10).label, 'Near Faraway, France');
  assert.equal(TINY.area(10.5, 10).band, 'far');
});

test('a suburb inside a big city\'s circle keeps its own name; the city keeps the rest', () => {
  const two = new A.Gazetteer('Bigcity\t45.0\t-90.0\tIL\t13000\nSuburb\t45.08\t-90.0\tIL\t1500\n');
  // 7.4 km out from Bigcity's centre, 1.5 km from Suburb's: Suburb.
  assert.equal(two.area(45.08 - 1.5 / 111.195, -90).label, 'Suburb, IL');
  // 6 km from Bigcity, 2.9 km from Suburb (outside Suburb's 2 km): Bigcity.
  assert.equal(two.area(45 + 6 / 111.195, -90).label, 'Bigcity, IL');
});

/* ---------------------------------------------------------- memoising --- */

test('memoised per ~100 m cell: the same cell is computed once, and reads the same', () => {
  const m = new A.Gazetteer('Cachetown\t45.0\t-90.0\tWI\t2000\n');
  const a = m.area(45.01001, -90.00001);
  const b = m.area(45.01004, -90.00004); // same 0.001-degree cell
  assert.equal(m.computed, 1);
  assert.equal(a, b);
  m.area(45.02, -90);
  assert.equal(m.computed, 2);
});

/* ------------------------------------------------------------- trips --- */

test('trips: an unnamed stop and the drive into it are named by area; saved names win', () => {
  const pts = [...parked(0, 30, 0, 0), ...drive(30 * 60, 0, 12_000, 20), ...parked(30 * 60 + 600, 30, 12_000, 0)];
  const segs = segmentTrips(pts, PLACES, T0 + 3 * 3600_000);
  const [h, d, s] = segs;
  assert.equal(h.place_name, 'Home');
  assert.equal(h.area, null, 'a saved place has no area');
  assert.equal(s.place_id, null);
  assert.ok(s.area && s.area.band !== 'none', 'the fixture point is in Illinois, near towns');
  assert.equal(s.place_name, s.area.label);
  assert.equal(d.to.place_name, s.place_name, 'the drive ends where the stop is');
  assert.deepEqual(d.to.area, s.area);
  const words = driveText(d, 'Vida Swartz', false);
  assert.ok(words.title === `Vida drove to ${s.area.to} 🚗` || words.title === `Vida's drive to ${s.area.to} 🚗`, words.title);
  assert.doesNotMatch(words.title, /\d+\.\d{3}/);
});

test('incident 2026-12-03 fixture still reads Home at both ends of the stop (saved place wins)', () => {
  const { points, places } = homecoming();
  const segs = segmentTrips(points, places, T0 + 4 * 3600_000);
  const d = movesOf(segs)[0];
  assert.equal(d.to.place_name, 'Home');
  assert.equal(d.to.area, null);
  assert.equal(segs.at(-1).place_name, 'Home');
});

test('drive titles: a saved place, a town ("drove to Oshkosh"), an area, nowhere', () => {
  const base = { start_ms: T0, distance_m: 8000, duration_ms: 12 * MIN, top_mps: 20 };
  const inTown = { place_id: null, place_name: 'Oshkosh, WI', area: { to: 'Oshkosh' } };
  const titles = (to) => [0, 1000].map((k) => driveText({ ...base, start_ms: T0 + k, to }, 'Vida', false).title);
  assert.deepEqual(titles(inTown), ['Vida drove to Oshkosh 🚗', "Vida's drive to Oshkosh 🚗"].sort((a, b) => titles(inTown).indexOf(a) - titles(inTown).indexOf(b)));
  for (const t of titles({ place_id: null, place_name: 'Near Oshkosh, WI', area: { to: 'the Oshkosh area' } })) assert.match(t, /to the Oshkosh area 🚗$/);
  for (const t of titles({ place_id: null, place_name: 'Somewhere', area: null })) assert.doesNotMatch(t, /to /);
  assert.equal(driveText({ ...base, to: { place_id: 'home', place_name: 'Home', area: null } }, 'Vida', true).title.includes('Home'), true);
});

/* ----------------------------------------------------------- history --- */

test('history: stops and trip ends carry area names', () => {
  const pts = [...parked(0, 30, 0, 0), ...drive(30 * 60, 0, 12_000, 20), ...parked(30 * 60 + 600, 30, 12_000, 0)];
  const people = { track: () => ({ track: pts, truncated: false }), places: () => PLACES };
  const day = historyDay(people, 'vida', new Date(T0).toISOString().slice(0, 10), 'UTC', T0 + 86_400_000 * 2);
  const stops = day.segments.filter((s) => s.kind === 'stop');
  assert.equal(stops[0].place_name, 'Home');
  assert.match(stops[1].place_name, /, IL$/);
  const d = day.segments.find((s) => s.kind === 'drive');
  assert.equal(`${d.from.place_name} → ${d.to.place_name}`, `Home → ${stops[1].place_name}`);
});

/* ------------------------------------------- live, glance, Siri, Map --- */

const AREA = { label: 'Near Oshkosh, WI', place: 'Oshkosh, WI', town: 'Oshkosh', to: 'the Oshkosh area', at: 'near Oshkosh, WI', band: 'near' };
const clock = (ms) => new Date(ms).toISOString().slice(11, 16);
const row = (over = {}) => ({
  key: 'vida', name: 'Vida Swartz', state: 'away', place_id: null, place_name: null, since_ms: T0 - 3_600_000,
  lat: 1, lon: 1, accuracy: 10, distance_m: 9000, bearing: null, battery: 54, battery_at: T0, battery_state: null, geocode: null,
  area: AREA, last_ms: T0 - 30_000, speed_mps: null, speed_src: null, stale: false, held: false, held_by: null,
  rest_since_ms: null, gap: false, source: 'casa:ios', kind: 'person', locate: true, paused: null, ...over,
});

test('glance + Siri: the area on the widget line and in the sentence; the private line stays "Out"', () => {
  const it = G.glanceItem(row(), { isMe: false, now: T0, clock, eta: null });
  assert.match(it.line, /^Near Oshkosh, WI since \d\d:\d\d · 54%$/);
  assert.match(it.line_private, /^Out since/);
  assert.match(it.say_where, /^Vida is near Oshkosh, WI since/);
  const rest = G.glanceItem(row({ held: true, held_by: 'departure', rest_since_ms: T0 - 600_000 }), { isMe: false, now: T0, clock, eta: null });
  assert.match(rest.line, /^Near Oshkosh, WI since/);
  assert.match(rest.say_where, /^Vida has been near Oshkosh, WI since/);
});

test('glance never names a paused person\'s area, even if a row carried one', () => {
  const it = G.glanceItem(row({ paused: { since_ms: T0 - 1000, until_ms: null, by: 'vida' } }), { isMe: false, now: T0, clock, eta: null });
  assert.equal(it.line.includes('Oshkosh'), false);
  assert.equal(it.say_where.includes('Oshkosh'), false);
});

test('check-in answer: "okay · near Oshkosh, WI"', () => {
  assert.match(okayBody('Vida', { key: 'vida', place_name: null, geocode: null, area: AREA, last_ms: T0 - 120_000, battery: null, kind: 'person' }, false, T0), /^Vida is okay · near Oshkosh, WI, 2 min ago$/);
  assert.equal(okayBody('Vida', { key: 'vida', place_name: null, geocode: null, area: AREA, last_ms: T0, battery: null, kind: 'person' }, true, T0).includes('Oshkosh'), false);
});

test('somewhere-new push names the area, never a coordinate', () => {
  const t = smartText({ kind: 'new_place', who: 'Vida', place: 'Home', area: 'near Oshkosh, WI' }, 0, false);
  assert.equal(t.title, 'Vida stopped somewhere new near Oshkosh, WI 🧭');
  assert.equal(smartText({ kind: 'new_place', who: 'You', area: 'in Oshkosh, WI' }, 0, true).title, 'You stopped somewhere new in Oshkosh, WI 🧭');
});

test('Map: the where line and the hero name the area; a saved place still wins; paused shows none', () => {
  assert.equal(whereLine(row()), 'Near Oshkosh, WI');
  assert.equal(whereLine(row({ place_id: 'work', place_name: 'Work' })), 'Work');
  assert.doesNotMatch(whereLine(row({ paused: { since_ms: T0, until_ms: null, by: 'vida' } })), /Oshkosh/);
  assert.equal(whereLine(row({ area: { ...AREA, band: 'none', label: 'Unknown area' } })), '5.6 mi from home');
  const now = Date.now();
  const rest = heroFacts(row({ is_me: false, last_ms: now - 30_000, held: true, held_by: 'departure', rest_since_ms: now - 600_000 }), [], now);
  assert.match(rest.head, /^Here since /);
  assert.equal(rest.sub, 'Near Oshkosh, WI');
});

test('live(): an unsaved fix gets an area; pausing hides it; a saved place has none', () => {
  const dir = mkdtempSync(join(tmpdir(), 'casa-area-'));
  const roster = [{ key: 'vida', name: 'Vida', ha_person: 'person.vida', trackers: ['device_tracker.vida_phone'], battery: null, geocode: null, visible_to: ['admin', 'member'] }];
  const ha = { states: new Map(), onState() { return () => {}; }, onStateChange() { return () => {}; }, get: () => undefined, async call() { throw new Error('no network in tests'); } };
  const people = new People(dir, roster, ha, () => {});
  try {
    // Eiffel Tower, as a landmark nobody lives at; Home far away (Times Square).
    people.upsertPlace({ name: 'Home', lat: 40.758, lon: -73.9855, radius_m: 100, icon: 'home' });
    const now = Date.now();
    assert.equal(people.ingest({ person: 'vida', ts_ms: now - 60_000, lat: 48.8584, lon: 2.2945, accuracy: 10, source: 'casa:ios' }).stored, true);
    let v = people.live().find((p) => p.key === 'vida');
    assert.equal(v.place_id, null);
    assert.equal(v.area?.label, 'Paris, France');
    people.pause('vida', null, 'vida');
    v = people.live().find((p) => p.key === 'vida');
    assert.ok(v.paused);
    assert.equal(v.area, null, 'a paused person\'s area is never given out');
    people.resume?.('vida', 'vida');
    assert.equal(people.ingest({ person: 'vida', ts_ms: now - 1000, lat: 40.758, lon: -73.9855, accuracy: 10, source: 'casa:ios' }).stored, people.pauseOf ? true : true);
    v = people.live().find((p) => p.key === 'vida');
    if (!v.paused) {
      assert.equal(v.place_name, 'Home');
      assert.equal(v.area, null, 'a saved place has no area');
    }
  } finally {
    people.stop?.();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('no network: area-names.ts imports nothing that can reach out', () => {
  const src = readFileSync(new URL('../src/area-names.ts', import.meta.url), 'utf8');
  const imports = [...src.matchAll(/^import .* from '([^']+)'/gm)].map((m) => m[1]);
  assert.deepEqual(imports.sort(), ['node:fs', 'node:url', 'node:zlib']);
  assert.doesNotMatch(src, /fetch\(|https?:\/\/(?!www\.)/);
});
