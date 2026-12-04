/*
 * Casa Wrapped (src/wrapped.ts, wrapped-text.ts, wrapped-routes.ts,
 * web/assets/wrapped-view.js): fixture history in a real sqlite file, a fake
 * clock, the household time zone, pauses, thin data, year boundaries, the
 * together page's privacy rules, the dog's walks, the cache, the API gates
 * and the page markup.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';

const W = await import('../dist/wrapped.js');
const T = await import('../dist/wrapped-text.js');
const { dayRange } = await import('../dist/people.js');
const V = await import('../web/assets/wrapped-view.js');

const TZ = 'America/Chicago';
const MIN = 60_000;
const HOUR = 3_600_000;
const M_LAT = 1 / 111_195;
const HOME = { id: 'home', name: 'Home', lat: 41.5, lon: -93.6, radius_m: 100, icon: 'home', ha_zone: 'zone.home' };
const WORK = { id: 'work', name: 'Work', lat: 41.5 + 10_000 * M_LAT, lon: -93.6, radius_m: 150, icon: 'work', ha_zone: null };
const GYM = { id: 'ymca', name: 'YMCA', lat: 41.5 - 3000 * M_LAT, lon: -93.6, radius_m: 120, icon: null, ha_zone: null };
const CAFE = { id: 'cafe', name: 'Corner Cafe', lat: 41.5, lon: -93.6 + 0.05, radius_m: 80, icon: null, ha_zone: null };
const PLACES = [HOME, WORK, GYM, CAFE];
/** Thursday 3 Dec 2026, 12:00 in Chicago. */
const NOW = Date.parse('2026-12-03T18:00:00Z');
const D = (iso) => dayRange(iso, TZ);

const at = (o, north) => ({ lat: o.lat + north * M_LAT, lon: o.lon });

function build({ pauses = {}, hidden = [], now = () => NOW, cfg } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'casa-wrapped-'));
  const db = new Database(join(dir, 'casa.db'));
  // Fixture DB: every seed row is its own autocommit insert (thousands per
  // test), and each one fsynced. Fast on a RAM tmpdir, minutes on a loaded
  // overlay disk (CT117 image build). Durability is irrelevant for a throwaway
  // file, so skip the syncs; the tests' assertions are untouched.
  db.pragma('synchronous = OFF');
  db.pragma('journal_mode = MEMORY');
  db.exec(`
    CREATE TABLE location_points (id INTEGER PRIMARY KEY, person TEXT NOT NULL, ts INTEGER NOT NULL, lat REAL NOT NULL, lon REAL NOT NULL,
      accuracy REAL, speed REAL, course REAL, battery INTEGER, place_id TEXT, source TEXT NOT NULL, trigger TEXT, burst INTEGER, UNIQUE(person, ts, source));
    CREATE INDEX location_points_person_ts ON location_points(person, ts DESC);
    CREATE TABLE place_visits (id INTEGER PRIMARY KEY, person TEXT NOT NULL, place_id TEXT, arrived_ms INTEGER NOT NULL, left_ms INTEGER,
      lat REAL, lon REAL, source TEXT NOT NULL, gap INTEGER NOT NULL DEFAULT 0, last_place TEXT);
    CREATE INDEX place_visits_person_arrived ON place_visits(person, arrived_ms DESC);
  `);
  const ip = db.prepare('INSERT OR IGNORE INTO location_points (person,ts,lat,lon,accuracy,source) VALUES (?,?,?,?,10,?)');
  const iv = db.prepare('INSERT INTO place_visits (person,place_id,arrived_ms,left_ms,lat,lon,source,gap,last_place) VALUES (?,?,?,?,?,?,?,?,?)');
  const list = cfg ?? [
    { key: 'devon', name: 'Devon', visible_to: ['admin', 'member'], ha_person: 'person.devon' },
    { key: 'vida', name: 'Vida', visible_to: ['admin', 'member'], ha_person: 'person.vida' },
    { key: 'miley', name: 'Miley', visible_to: ['admin', 'member'], ha_person: null },
  ];
  const people = {
    list: () => list,
    visibleTo: (role) => list.filter((p) => p.visible_to.includes(role)),
    places: () => PLACES,
    pauseWindows: (k, from, to) => (pauses[k] ?? []).map(([a, b]) => [Math.max(a, from), Math.min(b, to)]).filter(([a, b]) => b > a),
  };
  const w = new W.Wrapped({ dataDir: dir, tz: TZ, people, hidden: (k) => hidden.includes(k), now });
  const fx = {
    pt: (p, ts, o, north = 0) => { const c = at(o, north); ip.run(p, ts, c.lat, c.lon, 'casa:ios'); },
    visit: (p, id, a, b, o = null, north = 0, extra = {}) => { const c = o ? at(o, north) : { lat: null, lon: null }; iv.run(p, id, a, b, c.lat, c.lon, 'casa:ios', extra.gap ? 1 : 0, extra.last ?? null); },
    stay(p, o, a, b, step = 30 * MIN, north = 0) { for (let t = a; t <= b; t += step) this.pt(p, t, o, north); },
    drive(p, a, from, to) { const n = Math.ceil(Math.abs(to - from) / 600); for (let i = 0; i <= n; i++) this.pt(p, a + i * MIN, HOME, from + Math.sign(to - from) * Math.min(Math.abs(to - from), i * 600)); },
    /**
     * An ordinary day: home until 08:00, drive to Work (10 km), Work, drive back at 17:00, home.
     * `hotel`: the night is spent far away instead (visit with no saved place).
     */
    day(p, iso, o = {}) {
      const s = D(iso).start; const e = D(iso).end;
      if (o.hotel) this.visit(p, null, s, s + 10 * HOUR, HOME, 100_000);
      else this.visit(p, 'home', s, s + 8 * HOUR + (o.homeExtra ?? 0), HOME);
      if (!o.hotel) this.stay(p, HOME, s + HOUR, s + 7 * HOUR + 55 * MIN, 30 * MIN);
      else this.stay(p, HOME, s + HOUR, s + 7 * HOUR, 60 * MIN, 100_000);
      if (o.hotel) { this.drive(p, s + 10 * HOUR, 100_000, 10_000); }
      else this.drive(p, s + 8 * HOUR, 0, 10_000);
      const t0 = o.hotel ? s + 12 * HOUR : s + 8 * HOUR + 20 * MIN;
      this.visit(p, 'work', t0, s + 17 * HOUR, HOME, 10_000);
      this.stay(p, HOME, t0, s + 16 * HOUR + 55 * MIN, 30 * MIN, 10_000);
      this.drive(p, s + 17 * HOUR, 10_000, 0);
      this.visit(p, 'home', s + 17 * HOUR + 20 * MIN, e, HOME);
      if (!o.noEvening) this.stay(p, HOME, s + 17 * HOUR + 30 * MIN, s + 22 * HOUR, 30 * MIN);
    },
  };
  return { w, fx, db, people, done: () => { w.close(); db.close(); rmSync(dir, { recursive: true, force: true }); } };
}

const DAYS = ['2026-11-15', '2026-11-16', '2026-11-17', '2026-11-18', '2026-11-19', '2026-11-20', '2026-11-21', '2026-11-22', '2026-11-23', '2026-11-24'];
function household(h, { days = DAYS } = {}) {
  for (const d of days) { h.fx.day('devon', d); h.fx.day('vida', d); }
}

// ------------------------------------------------------------------ periods --

test('periods: year and month run local midnight to local midnight, not UTC', () => {
  const y = W.parsePeriod(2026, undefined, NOW, TZ);
  assert.equal(y.from, Date.parse('2026-01-01T06:00:00Z'), 'Chicago 1 Jan 00:00 is 06:00Z');
  assert.equal(y.to, Date.parse('2027-01-01T06:00:00Z'));
  assert.equal(y.upto, NOW, 'a running year is cut at now');
  assert.equal(y.partial, true);
  assert.equal(y.label, '2026');
  const past = W.parsePeriod('2025', '', NOW, TZ);
  assert.equal(past.partial, false);
  assert.equal(past.upto, past.to);
  const m = W.parsePeriod(2026, 3, NOW, TZ);
  assert.equal(m.kind, 'month');
  assert.equal(m.label, 'March 2026');
  assert.equal(m.from, Date.parse('2026-03-01T06:00:00Z'));
  assert.equal(m.to, Date.parse('2026-04-01T05:00:00Z'), 'DST began on 8 Mar: the month ends at 05:00Z');
  const dec = W.parsePeriod(2026, 12, NOW, TZ);
  assert.equal(dec.to, Date.parse('2027-01-01T06:00:00Z'), 'December rolls into the next year');
  assert.equal(W.parsePeriod(undefined, undefined, NOW, TZ).year, 2026, 'defaults to this year');
  assert.match(W.parsePeriod(2027, undefined, NOW, TZ), /not happened/);
  assert.match(W.parsePeriod(2026, 13, NOW, TZ), /1 to 12/);
  assert.match(W.parsePeriod('abc', undefined, NOW, TZ), /four-digit/);
  // 05:30Z on 1 Jan 2027 is still 31 Dec 2026 23:30 in Chicago: the year is 2026.
  assert.equal(W.parsePeriod(undefined, undefined, Date.parse('2027-01-01T05:30:00Z'), TZ).year, 2026);
  assert.equal(W.parsePeriod(undefined, undefined, Date.parse('2027-01-01T06:30:00Z'), TZ).year, 2027);
});

test('periods: daysOf counts local days across DST (23 h and 25 h days are one day each)', () => {
  const mar = W.daysOf(D('2026-03-01').start, D('2026-04-01').start, TZ);
  assert.equal(mar.length, 31);
  assert.equal(mar[7].end - mar[7].start, 23 * HOUR, '8 Mar 2026 springs forward');
  const nov = W.daysOf(D('2026-11-01').start, D('2026-12-01').start, TZ);
  assert.equal(nov.length, 30);
  assert.equal(nov[0].end - nov[0].start, 25 * HOUR, '1 Nov 2026 falls back');
  assert.deepEqual(W.monthChunks(D('2026-01-01').start, D('2027-01-01').start, TZ).length, 12);
});

// -------------------------------------------------------------- thin data --

test('thin data fails visibly with the number of days, never a card of zeros', async () => {
  const h = build();
  try {
    household(h, { days: ['2026-11-30', '2026-12-01', '2026-12-02'] });
    const r = await h.w.forPerson('devon', 'admin', 2026);
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'Not enough history yet: 3 days');
    assert.equal(r.days, 3);
    assert.equal(r.needed, 7);
    const t = await h.w.together('devon', 'vida', 'admin', 2026);
    assert.equal(t.ok, false);
    assert.equal(t.reason, 'Not enough history yet: 3 days');
    const none = await h.w.forPerson('devon', 'admin', 2025);
    assert.equal(none.ok, false);
    assert.equal(none.reason, 'Not enough history yet: 0 days');
    assert.equal(T.thinReason(1), 'Not enough history yet: 1 day', 'singular');
    // A month needs 3 days.
    // A month needs 3 days: December has Dec 1 and Dec 2 only.
    const mo = await h.w.forPerson('devon', 'admin', 2026, 12);
    assert.equal(mo.ok, false);
    assert.equal(mo.reason, 'Not enough history yet: 2 days');
    assert.equal(mo.needed, 3);
    household(h, { days: ['2026-11-28'] });
    assert.equal((await h.w.forPerson('devon', 'admin', 2026, 11)).ok, false, 'one day in November is thin too');
  } finally { h.done(); }
});

// ------------------------------------------------------------------ solo --

test('me: miles, trips, time at home, top places, busiest day, longest drive — from the fixture', async () => {
  const h = build();
  try {
    household(h);
    const r = await h.w.forPerson('devon', 'admin', 2026);
    assert.equal(r.ok, true);
    assert.equal(r.scope, 'me');
    assert.equal(r.person.key, 'devon');
    assert.equal(r.stats.trips, 20, 'two drives a day for ten days');
    assert.ok(Math.abs(r.stats.miles - 20 * 6.214) < 20 * 6.214 * 0.06, `miles ≈ 124: ${r.stats.miles}`);
    assert.equal(r.stats.days_with_data, 10);
    assert.ok(r.stats.home_h > 10 * 14, `home hours ${r.stats.home_h}`);
    assert.equal(r.top_places[0].id, 'work');
    assert.equal(r.top_places[0].visits, 10);
    assert.equal(r.top_places[0].kind, 'work');
    assert.ok(!r.top_places.some((p) => p.id === 'home'), 'Home is not a "top place"');
    assert.equal(r.longest_drive.from, 'Home');
    assert.equal(r.longest_drive.to, 'Work');
    assert.ok(r.longest_drive.miles > 5.5 && r.longest_drive.miles < 7);
    assert.equal(r.busiest.trips, 2);
    assert.equal(r.busiest.day, '2026-11-15', 'ties go to the earliest day');
    assert.equal(r.period.label, '2026');
    assert.equal(r.chart.unit, 'month');
    assert.equal(r.chart.bars.length, 12, 'a bar for every month so far (Jan..Dec)');
    assert.equal(r.chart.bars.find((b) => b.key === '2026-11').trips, 20);
    assert.equal(r.chart.bars.find((b) => b.key === '2026-03').trips, 0);
    assert.deepEqual(r.years, [2026]);
    assert.ok(r.facts.length >= 4);
    assert.ok(r.facts.every((f) => !/\b(only|again|still)\b/i.test(f)), 'fun-text tone: nothing says only/again/still');
    assert.ok(r.facts.some((f) => /^You drove/.test(f)));
    assert.ok(r.heat.total > 100, 'every stored fix is on the heat-map');
    assert.ok(r.heat.cells.length > 5 && r.heat.bbox && r.heat.focus);
    assert.ok(r.heat.places.some((p) => p.id === 'home'));
    assert.equal(r.nights.away, 0);
    assert.equal(r.walks.count, 0, 'the dog has no data: a visible "none found", not a missing field');
    assert.match(r.walks.reason, /collar/);
    // The month view is the same machinery on a slice.
    const m = await h.w.forPerson('devon', 'admin', 2026, 11);
    assert.equal(m.ok, true);
    assert.equal(m.chart.unit, 'day');
    assert.equal(m.chart.bars.length, 30, 'every day of November');
    assert.equal(m.stats.trips, 20);
    const dec = await h.w.forPerson('devon', 'admin', 2026, 12);
    assert.equal(dec.ok, false, 'December has no data');
  } finally { h.done(); }
});

test('me: nights away (03:00 local), paused and silent nights are unknown, not away', async () => {
  const pauses = { devon: [[D('2026-11-19').start, D('2026-11-19').start + 6 * HOUR]] };
  const h = build({ pauses });
  try {
    household(h, { days: DAYS.filter((d) => !['2026-11-18', '2026-11-19', '2026-11-20', '2026-11-21'].includes(d)) });
    h.fx.day('devon', '2026-11-18', { hotel: true });      // night of the 18th: away (visit with no saved place)
    h.fx.day('devon', '2026-11-19', { hotel: true });      // 03:00 on the 19th is inside Devon's pause: unknown
    h.fx.day('devon', '2026-11-20', { hotel: true });
    h.fx.day('devon', '2026-11-21', { hotel: true });
    // A silent night: a gap row that last saw him at Work does not say "away".
    h.fx.visit('devon', null, D('2026-11-23').start + HOUR, D('2026-11-23').start + 5 * HOUR, null, 0, { gap: true, last: 'work' });
    const r = await h.w.forPerson('devon', 'admin', 2026);
    assert.equal(r.ok, true);
    assert.equal(r.nights.away, 3, 'the 18th, 20th and 21st; the paused 19th is unknown');
    assert.equal(r.nights.longest_stretch, 2, '20th and 21st in a row');
    assert.ok(r.facts.some((f) => /3 nights away from home/.test(f)));
    assert.ok(r.facts.some((f) => /longest stretch was 2 nights/.test(f)));
  } finally { h.done(); }
});

test('me: new places are first-ever visits — not the starting set, not earlier years, not Home', async () => {
  const h = build();
  try {
    household(h);
    // Devon's history begins on the 14th with the YMCA, so the YMCA is the starting set even when he goes again on the 27th.
    const at12 = (iso, a, b, id, o) => h.fx.visit('devon', id, D(iso).start + a * HOUR, D(iso).start + b * HOUR, o);
    at12('2026-11-14', 12, 13, 'ymca', GYM);
    at12('2026-11-27', 12, 13, 'ymca', GYM);
    // Corner Cafe on the 26th is a real first, visited twice.
    at12('2026-11-26', 12, 13, 'cafe', CAFE);
    at12('2026-11-26', 14, 15, 'cafe', CAFE);
    h.fx.stay('devon', HOME, D('2026-11-26').start + 11 * HOUR, D('2026-11-27').start + 15 * HOUR, 6 * HOUR);
    const r = await h.w.forPerson('devon', 'admin', 2026);
    assert.deepEqual(r.new_places.map((p) => p.id), ['cafe']);
    assert.equal(r.stats.new_places, 1);
    assert.ok(r.facts.some((f) => /brand new place: Corner Cafe/.test(f)));
    assert.equal(r.top_places.find((p) => p.id === 'cafe').visits, 2);
  } finally { h.done(); }
});

test('visits: overlapping rows are clipped, so nobody is in two places at once (and together never tops 24 h a day)', async () => {
  const h = build();
  try {
    household(h);
    // A stray Work row that overlaps the whole of 17 Nov for both of them.
    for (const p of ['devon', 'vida']) h.fx.visit(p, 'work', D('2026-11-17').start, D('2026-11-18').start, WORK);
    const t = await h.w.together('devon', 'vida', 'admin', 2026);
    assert.ok(t.most_together_day.ms <= 24 * HOUR, `${t.most_together_day.ms}`);
    const r = await h.w.forPerson('devon', 'admin', 2026, 11);
    const total = r.stats.home_h + r.top_places.reduce((n, x) => n + x.dwell_ms / HOUR, 0);
    assert.ok(total <= 10 * 24 + 0.01, `${total} h of visits in 10 days of data`);
  } finally { h.done(); }
});

test('pause: paused time is cut from visits, drives and the heat-map', async () => {
  const pause = [D('2026-11-16').start + 7 * HOUR + 50 * MIN, D('2026-11-16').start + 8 * HOUR + 18 * MIN];   // the morning drive
  const h = build({ pauses: { vida: [pause] } });
  try {
    household(h);
    const d = await h.w.forPerson('devon', 'admin', 2026);
    const v = await h.w.forPerson('vida', 'admin', 2026);
    assert.equal(d.stats.trips, 20);
    assert.equal(v.stats.trips, 19, 'the paused morning drive is not counted');
    assert.ok(v.stats.miles < d.stats.miles - 5, 'and neither are its miles');
    assert.ok(v.heat.total < d.heat.total, 'fixes inside the pause are not on the heat-map');
    assert.ok(v.stats.home_h < d.stats.home_h, 'home hours lose the paused minutes');
    assert.ok(Math.abs((d.stats.home_h - v.stats.home_h) * 60 - 10) < 1, 'ten paused minutes of the home visit (07:50–08:00) are gone');
  } finally { h.done(); }
});

// ------------------------------------------------------------ year boundary --

test('year boundary: 23:30 on 31 Dec is last year, 00:20 on 1 Jan is this year (household tz, not UTC)', async () => {
  const h = build();
  try {
    household(h);
    // 31 Dec 2025 23:30 local = 2026-01-01T05:30Z; a drive north of 2 km.
    const dec31 = D('2025-12-31').start;
    for (const d of ['2025-12-25', '2025-12-26', '2025-12-27', '2025-12-28', '2025-12-29', '2025-12-30']) h.fx.day('devon', d);
    h.fx.stay('devon', HOME, dec31 + 20 * HOUR, dec31 + 23 * HOUR + 10 * MIN, 30 * MIN);
    h.fx.drive('devon', dec31 + 23 * HOUR + 30 * MIN, 0, 2000);
    h.fx.stay('devon', HOME, dec31 + 23 * HOUR + 50 * MIN, dec31 + 23 * HOUR + 59 * MIN, 3 * MIN, 2000);
    const jan1 = D('2026-01-01').start;
    h.fx.stay('devon', HOME, jan1 + 5 * MIN, jan1 + 14 * MIN, 3 * MIN, 2000);
    h.fx.drive('devon', jan1 + 20 * MIN, 2000, 0);
    h.fx.stay('devon', HOME, jan1 + 40 * MIN, jan1 + 50 * MIN, 5 * MIN);
    const y25 = await h.w.forPerson('devon', 'admin', 2025);
    const y26 = await h.w.forPerson('devon', 'admin', 2026);
    assert.equal(y25.ok, true, '2025 has 7 days with fixes: 25..31 Dec');
    assert.equal(y25.stats.trips, 13, 'six ordinary days ×2 plus the 23:30 drive');
    assert.equal(y26.stats.trips, 21, '2026: 20 ordinary plus the 00:20 drive on 1 Jan, and not the 23:30 one');
    assert.deepEqual(y26.years, [2025, 2026]);
    assert.equal(y25.period.partial, false);
  } catch (err) { throw err; } finally { h.done(); }
});

// --------------------------------------------------------------- together --

test('together: only shared data; hide-my-stats makes it a refusal; no per-person split', async () => {
  const h = build({ hidden: [] });
  try {
    household(h);
    // The two spend the evenings at home (both are home 17:20→midnight: ~6.7 h a day).
    const r = await h.w.together('devon', 'vida', 'admin', 2026);
    assert.equal(r.ok, true);
    assert.equal(r.scope, 'together');
    assert.equal(r.person, null);
    assert.deepEqual(r.with.map((p) => p.key), ['devon', 'vida']);
    assert.ok(r.stats.together_home_h > 10 * 14, `together at home ${r.stats.together_home_h}`);
    assert.ok(r.stats.together_out_h > 10 * 7, 'and together at Work (both there 08:20–17:00)');
    assert.equal(r.stats.joint_drives, 20, 'every drive was side by side');
    assert.ok(Math.abs(r.stats.household_miles - 2 * r.stats.joint_miles) < 1);
    assert.equal(r.top_places[0].id, 'work');
    assert.ok(r.facts.some((f) => /^You two spent \d+ h .*together at home/.test(f)), r.facts.join(' | '));
    assert.equal(r.person, null);
    const body = JSON.stringify(r);
    for (const k of ['"drive_m"', '"moves"', '"spans"', '"home_h"', '"walk_miles"']) assert.ok(!body.includes(k), `no ${k} in the together payload`);
    assert.ok(r.longest_drive === null || r.longest_drive.label);
    assert.equal(r.busiest, null, 'no per-person busiest day on the shared page');
    assert.ok(r.most_together_day && r.most_together_day.ms >= HOUR);
    // Hide-my-stats: refused with the reason, for either person.
    for (const hidden of [['vida'], ['devon']]) {
      const g = build({ hidden });
      try {
        household(g);
        await assert.rejects(g.w.together('devon', 'vida', 'admin', 2026), (e) => e.status === 403 && /hidden/.test(e.message));
        const own = await g.w.forPerson(hidden[0], 'admin', 2026);
        assert.equal(own.ok, true, 'their own page still works');
        assert.match(own.note, /hidden/);
      } finally { g.done(); }
    }
  } finally { h.done(); }
});

test('together: a night is "together" only when both were away at the same place; paused time is not together', async () => {
  const pause = [D('2026-11-22').start, D('2026-11-22').start + 23 * HOUR];
  const h = build({ pauses: { vida: [pause] } });
  try {
    const keep = DAYS.filter((d) => !['2026-11-18', '2026-11-19', '2026-11-22'].includes(d));
    household(h, { days: keep });
    h.fx.day('devon', '2026-11-18', { hotel: true }); h.fx.day('vida', '2026-11-18', { hotel: true });   // both away
    h.fx.day('devon', '2026-11-19', { hotel: true }); h.fx.day('vida', '2026-11-19');                     // only Devon
    h.fx.day('devon', '2026-11-22'); h.fx.day('vida', '2026-11-22');                                     // Vida paused all day
    const r = await h.w.together('devon', 'vida', 'admin', 2026);
    assert.equal(r.nights.away, 1, 'one night both were away');
    assert.ok(r.facts.some((f) => /1 night away together/.test(f)));
    const unpausedRef = build();
    try {
      household(unpausedRef, { days: keep });
      unpausedRef.fx.day('devon', '2026-11-18', { hotel: true }); unpausedRef.fx.day('vida', '2026-11-18', { hotel: true });
      unpausedRef.fx.day('devon', '2026-11-19', { hotel: true }); unpausedRef.fx.day('vida', '2026-11-19');
      unpausedRef.fx.day('devon', '2026-11-22'); unpausedRef.fx.day('vida', '2026-11-22');
      const u = await unpausedRef.w.together('devon', 'vida', 'admin', 2026);
      assert.ok(u.stats.together_h > r.stats.together_h + 10, 'a paused day adds nothing to time together');
      assert.ok(u.stats.joint_drives > r.stats.joint_drives, 'nor drives');
    } finally { unpausedRef.done(); }
  } finally { h.done(); }
});

test('together: the heat-map holds only cells both have been to', async () => {
  const h = build();
  try {
    household(h);
    for (let t = 0; t < 12; t++) h.fx.pt('devon', D('2026-11-24').start + 12 * HOUR + t * 5 * MIN, GYM, 0);   // only Devon at the YMCA
    for (let t = 0; t < 12; t++) h.fx.pt('vida', D('2026-11-24').start + 12 * HOUR + t * 5 * MIN, CAFE, 0);   // only Vida at the cafe
    const t = await h.w.together('devon', 'vida', 'admin', 2026);
    const near = (p, c) => Math.abs(c.lat - p.lat) < 0.003 && Math.abs(c.lon - p.lon) < 0.004;
    assert.ok(t.heat.cells.some((c) => near(HOME, c)));
    assert.ok(t.heat.cells.some((c) => near(WORK, c)));
    assert.ok(!t.heat.cells.some((c) => near(GYM, c)), 'a place only one of them went is not shown');
    assert.ok(!t.heat.cells.some((c) => near(CAFE, c)));
    const me = await h.w.forPerson('devon', 'admin', 2026);
    assert.ok(me.heat.cells.some((c) => near(GYM, c)), 'but it is on their own page');
  } finally { h.done(); }
});

// ------------------------------------------------------------------- walks --

test('Miley: a collar walk at walking pace with a phone beside it is a walk; alone or in a car is not', async () => {
  const h = build();
  try {
    household(h);
    const walk = (p, day, startMin, north0 = 0) => {
      const s = D(day).start + 19 * HOUR + startMin * MIN;
      for (let i = 0; i <= 25; i++) h.fx.pt(p, s + i * MIN, HOME, north0 + Math.min(1500, i * 60));
      for (let i = 26; i <= 40; i += 3) h.fx.pt(p, s + i * MIN, HOME, north0 + 1500);
    };
    for (const d of ['2026-11-16', '2026-11-17', '2026-11-18']) { walk('miley', d, 0); walk('devon', d, 0); }
    walk('miley', '2026-11-19', 0); walk('devon', '2026-11-19', 0); walk('vida', '2026-11-19', 0);   // all three
    walk('miley', '2026-11-20', 0);                                                                // the dog alone
    walk('devon', '2026-11-21', 0);                                                                // a person alone
    // The collar in the car: a drive, never a walk.
    h.fx.drive('miley', D('2026-11-22').start + 19 * HOUR, 0, 8000);
    h.fx.drive('devon', D('2026-11-22').start + 19 * HOUR, 0, 8000);
    const r = await h.w.forPerson('devon', 'admin', 2026);
    assert.equal(r.walks.dog, 'Miley');
    assert.equal(r.walks.count, 4, 'four walks with Devon along');
    assert.ok(r.walks.miles > 3 && r.walks.miles < 4.5, `4 walks of about 0.9 mi: ${r.walks.miles}`);
    assert.ok(r.facts.some((f) => /You and Miley went on 4 walks/.test(f)));
    const t = await h.w.together('devon', 'vida', 'admin', 2026);
    assert.equal(t.walks.count, 1, 'only the walk BOTH were on is on the shared page');
    assert.ok(t.facts.some((f) => /walked Miley together 1 time,/.test(f)));
    const v = await h.w.forPerson('vida', 'admin', 2026);
    assert.equal(v.walks.count, 1, "Vida's own page counts her own walk and nothing of Devon's");
    // A role that cannot see the collar gets no walks section at all.
    const blind = build({ cfg: [
      { key: 'devon', name: 'Devon', visible_to: ['admin', 'member'], ha_person: 'person.devon' },
      { key: 'miley', name: 'Miley', visible_to: ['admin'], ha_person: null },
    ] });
    try {
      household(blind);
      const b = await blind.w.forPerson('devon', 'member', 2026);
      assert.equal(b.walks, null);
    } finally { blind.done(); }
  } finally { h.done(); }
});

test('matchWalks / jointDrives: pace, overlap and place are all required', () => {
  const mv = (kind, s, e, m, la = 0, lo = 0) => ({ kind, s, e, m, fl: 41.5 + la, fo: -93.6 + lo, tl: 41.5 + la, to: -93.6 + lo, from: 'Home', dest: 'Home', top: null });
  const c = mv('walk', 0, 20 * MIN, 1200);
  assert.equal(W.matchWalks([c], [[mv('walk', 0, 20 * MIN, 1200)]]).count, 1);
  assert.equal(W.matchWalks([c], [[mv('walk', 15 * MIN, 40 * MIN, 1200)]]).count, 0, 'under half overlapping');
  assert.equal(W.matchWalks([c], [[mv('walk', 0, 20 * MIN, 1200, 0.05)]]).count, 0, 'five km away');
  assert.equal(W.matchWalks([c], [[mv('drive', 0, 20 * MIN, 1200)]]).count, 0, 'a drive is not a walk');
  assert.equal(W.matchWalks([mv('walk', 0, 20 * MIN, 5000)], [[mv('walk', 0, 20 * MIN, 5000)]]).count, 0, '4 m/s is a run, not a dog walk');
  assert.equal(W.matchWalks([mv('walk', 0, 4 * MIN, 400)], [[mv('walk', 0, 4 * MIN, 400)]]).count, 0, 'under 8 minutes');
  const a = [mv('drive', 0, 20 * MIN, 9000)];
  assert.equal(W.jointDrives(a, [mv('drive', MIN, 21 * MIN, 9000)]).count, 1);
  assert.equal(W.jointDrives(a, [mv('drive', 0, 20 * MIN, 9000, 0.2)]).count, 0, 'different places');
  assert.equal(W.jointDrives(a, [mv('drive', 19 * MIN, 40 * MIN, 9000)]).count, 0, 'barely overlapping');
});

test('longestStretch counts consecutive local days only', () => {
  const n = (day, away = true) => ({ day, away });
  assert.equal(W.longestStretch([]), 0);
  assert.equal(W.longestStretch([n('2026-03-07'), n('2026-03-08'), n('2026-03-09')]), 3, 'across the spring-forward');
  assert.equal(W.longestStretch([n('2026-03-07'), n('2026-03-09')]), 1, 'a missing day breaks it');
  assert.equal(W.longestStretch([n('2026-12-31'), n('2027-01-01'), n('2027-01-02', false), n('2027-01-03')]), 2);
});

// ------------------------------------------------------------------- cache --

test('cache: a second read does no work; new data redoes only the day it landed in', async () => {
  let now = NOW;
  const h = build({ now: () => now });
  try {
    household(h);
    const a = await h.w.forPerson('devon', 'admin', 2026);
    const after1 = { ...h.w.work };
    assert.ok(after1.days >= 10);
    const b = await h.w.forPerson('devon', 'admin', 2026);
    assert.deepEqual(h.w.work, after1, 'nothing recomputed');
    assert.deepEqual(b, a);
    // A new fix today (3 Dec 12:00 local = NOW): today's day, the person result and one month of heat are redone; the 10 old days are not.
    h.fx.pt('devon', NOW - 5 * MIN, HOME, 0);
    h.fx.pt('devon', NOW - 3 * MIN, HOME, 0);
    h.fx.pt('devon', NOW - 1 * MIN, HOME, 0);
    const c = await h.w.forPerson('devon', 'admin', 2026);
    assert.equal(h.w.work.people, after1.people + 1);
    assert.equal(h.w.work.days, after1.days + 1, 'only today');
    assert.equal(h.w.work.heat, after1.heat + 1, 'only December');
    assert.equal(c.stats.days_with_data, a.stats.days_with_data + 1);
    // Another person's data never invalidates this person's.
    const w0 = { ...h.w.work };
    h.fx.pt('vida', NOW - 2 * MIN, HOME, 0);
    await h.w.forPerson('devon', 'admin', 2026);
    assert.deepEqual(h.w.work, w0);
    // A backfilled fix in the past redoes that one day.
    h.fx.pt('devon', D('2026-11-16').start + 22 * HOUR + 30 * MIN, HOME, 0);
    await h.w.forPerson('devon', 'admin', 2026);
    assert.equal(h.w.work.days, w0.days + 1);
    // A day later the running year re-reads (the clock is part of the signature).
    now += 25 * HOUR;
    await h.w.forPerson('devon', 'admin', 2026);
    assert.ok(h.w.work.people > w0.people + 1);
    // Concurrent reads share one computation.
    const before = h.w.work.people;
    now += 10 * MIN;
    await Promise.all([h.w.forPerson('devon', 'admin', 2026), h.w.forPerson('devon', 'admin', 2026), h.w.forPerson('devon', 'admin', 2026)]);
    assert.equal(h.w.work.people, before + 2, 'Devon and the collar, each once');
  } finally { h.done(); }
});

test('event loop: a year of data is read in pages that yield', async () => {
  const h = build();
  try {
    household(h);
    let ticks = 0;
    const timer = setInterval(() => { ticks++; }, 0);
    await h.w.forPerson('devon', 'admin', 2026);
    clearInterval(timer);
    assert.ok(ticks >= 1, 'timers ran while Wrapped computed');
  } finally { h.done(); }
});

// ------------------------------------------------------------------- words --

test('words: hours, miles and the thin message', () => {
  assert.equal(T.hoursWord(41 * HOUR), '41 h');
  assert.equal(T.hoursWord(40 * MIN), '40 min');
  assert.equal(T.hoursWord(3 * HOUR + 20 * MIN), '3 h 20 min');
  assert.equal(T.hoursWord(143 * HOUR), '143 h (about 6 days)');
  assert.equal(T.milesWord(1234.5), '1,235');
  assert.equal(T.milesWord(12.04), '12');
  assert.equal(T.milesWord(0.4), '0.4');
  assert.deepEqual(T.togetherFacts({ together_ms: 41 * HOUR, together_home_ms: 41 * HOUR, joint_miles: 0, joint_drives: 0, household_miles: 0, nights_away_together: 0, top_place: null, most_together_day: null, new_places: [], walks_together: null, dog: null }),
    ['You two spent 41 h together at home 🏡']);
  assert.deepEqual(T.soloFacts({ miles: 0, trips: 0, walk_miles: 0, home_ms: 0, nights_away: 0, longest_away_nights: 0, new_places: [], top_place: null, busiest: null, longest_drive: null, walks_with_dog: null, dog: null }), [], 'a missing stat is simply not mentioned');
});

// ------------------------------------------------------------------ routes --

test('routes: own page only, together for the two, gates and refusals', async () => {
  const { default: Fastify } = await import('fastify');
  const { registerWrappedRoutes } = await import('../dist/wrapped-routes.js');
  const h = build({ hidden: [] });
  try {
    household(h);
    const mk = (principal, { open = true, w = h.w, people = h.people } = {}) => {
      const app = Fastify();
      app.addHook('preHandler', (req, _rep, done) => { req.principal = principal; done(); });
      registerWrappedRoutes(app, { wrapped: w, people, surfaceAllowed: () => open });
      return app;
    };
    const devon = mk({ user: 'devon', role: 'admin', device: 'd' });
    let r = await devon.inject({ method: 'GET', url: '/api/v1/wrapped' });
    assert.equal(r.statusCode, 200);
    assert.equal(r.json().person.key, 'devon', 'default scope is me');
    r = await devon.inject({ method: 'GET', url: '/api/v1/wrapped?scope=me&person=vida&key=vida' });
    assert.equal(r.json().person.key, 'devon', 'there is no way to ask for another person');
    r = await devon.inject({ method: 'GET', url: '/api/v1/wrapped?scope=together&year=2026&month=11' });
    assert.equal(r.statusCode, 200);
    assert.equal(r.json().scope, 'together');
    r = await devon.inject({ method: 'GET', url: '/api/v1/wrapped?scope=nope' });
    assert.equal(r.statusCode, 400);
    r = await devon.inject({ method: 'GET', url: '/api/v1/wrapped?year=2031' });
    assert.equal(r.statusCode, 400);
    assert.match(r.json().error, /not happened/);
    r = await devon.inject({ method: 'GET', url: '/api/v1/wrapped?year=2025' });
    assert.equal(r.statusCode, 200);
    assert.equal(r.json().ok, false, 'thin is a visible 200 answer, not an error');
    assert.match(r.json().reason, /Not enough history yet/);
    assert.equal((await mk({ user: 'devon', role: 'admin', device: 'd' }, { open: false }).inject({ method: 'GET', url: '/api/v1/wrapped' })).statusCode, 404, 'the people surface gates it');
    assert.equal((await mk({ user: 'nobody', role: 'admin', device: 'd' }).inject({ method: 'GET', url: '/api/v1/wrapped' })).statusCode, 400, 'not on the map');
    assert.equal((await mk({ user: 'miley', role: 'admin', device: 'd' }).inject({ method: 'GET', url: '/api/v1/wrapped' })).statusCode, 400, 'the collar has no Wrapped');
    // A hidden partner turns Together into a 403 with the reason.
    const hid = build({ hidden: ['vida'] });
    try {
      household(hid);
      const r2 = await mk({ user: 'devon', role: 'admin', device: 'd' }, { w: hid.w }).inject({ method: 'GET', url: '/api/v1/wrapped?scope=together' });
      assert.equal(r2.statusCode, 403);
      assert.match(r2.json().error, /hidden/);
    } finally { hid.done(); }
    // A role that cannot see the partner cannot have Together.
    const solo = build({ cfg: [
      { key: 'devon', name: 'Devon', visible_to: ['admin', 'member'], ha_person: 'person.devon' },
      { key: 'vida', name: 'Vida', visible_to: ['admin'], ha_person: 'person.vida' },
    ] });
    try {
      household(solo);
      const r3 = await mk({ user: 'devon', role: 'member', device: 'd' }, { w: solo.w, people: solo.people }).inject({ method: 'GET', url: '/api/v1/wrapped?scope=together' });
      assert.equal(r3.statusCode, 403);
    } finally { solo.done(); }
  } finally { h.done(); }
});

// -------------------------------------------------------------------- page --

test('page: cards, summary, thin and error states, heat-map projection', async () => {
  const h = build();
  try {
    household(h);
    const me = await h.w.forPerson('devon', 'admin', 2026);
    const cards = V.cardsOf(me);
    assert.ok(cards.length >= 5);
    assert.equal(cards[0].id, 'hero');
    assert.ok(cards.some((c) => c.id === 'heat'));
    assert.ok(cards.some((c) => c.id === 'months'));
    const html = V.wrappedHtml({ data: me, scope: 'me', year: 2026, month: null, loading: false, error: null });
    assert.match(html, /Casa Wrapped/);
    assert.match(html, /wr-card/);
    assert.match(html, /wr-summary/);
    assert.match(html, /data-wr-scope="together"/);
    assert.match(html, /<canvas[^>]*data-wr-heat/);
    assert.ok(!/undefined|NaN|\[object/.test(html), 'no leaked placeholders');
    const thin = V.wrappedHtml({ data: { ok: false, reason: 'Not enough history yet: 3 days', days: 3, needed: 7, scope: 'me', period: me.period, years: [2026] }, scope: 'me', year: 2026, month: null });
    assert.match(thin, /Not enough history yet: 3 days/);
    assert.ok(!/wr-card/.test(thin), 'no cards of zeros');
    const bad = V.wrappedHtml({ data: null, scope: 'me', year: 2026, month: null, error: 'HTTP 500' });
    assert.match(bad, /Could not load/);
    assert.match(bad, /Retry/);
    const p = V.projectHeat(me.heat, 'town', 300, 200);
    assert.ok(p.dots.length > 0 && p.dots.every((d) => d.x >= 0 && d.x <= 300 && d.y >= 0 && d.y <= 200), 'every dot lands inside the canvas');
    const all = V.projectHeat(me.heat, 'all', 300, 200);
    assert.ok(all.dots.length >= p.dots.length);
    assert.deepEqual(V.projectHeat({ cells: [], bbox: null }, 'town', 300, 200).dots, []);
    const tog = await h.w.together('devon', 'vida', 'admin', 2026);
    assert.match(V.wrappedHtml({ data: tog, scope: 'together', year: 2026, month: null }), /together/i);
    assert.equal(V.parseWrappedRoute('map/wrapped/together/2026/11').scope, 'together');
    assert.deepEqual(V.parseWrappedRoute('map/wrapped'), { scope: 'me', year: null, month: null });
    assert.deepEqual(V.parseWrappedRoute('map/wrapped/me/2025'), { scope: 'me', year: 2025, month: null });
    assert.deepEqual(V.parseWrappedRoute('map/wrapped/junk/99999/99'), { scope: 'me', year: null, month: null });
  } finally { h.done(); }
});
