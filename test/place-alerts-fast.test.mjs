/*
 * Place-alert LATENCY (src/place-alerts.ts): the fast arrival path and the
 * exact-time dwell timer. Kept apart from place-alerts.test.mjs on purpose.
 *
 *  1. fastArrivalOk(): fires only for a stopped, tight, firmly-inside arrival
 *     past the fast dwell — and each missing condition switches it off.
 *  2. nextDueMs(): the moment the pending change becomes decidable.
 *  3. END TO END through the real People visit machine: stopped at Home with
 *     good fixes is pushed after 60 s; still moving, or a coarse fix, waits the
 *     full 180 s dwell.
 *  4. A start()ed engine re-evaluates at the dwell's end without a tick.
 */
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.CASA_LOCATION_MIN_METRES = '25';
process.env.CASA_LOCATION_MIN_SEC = '60';
process.env.CASA_LOCATION_BACKFILL_DAYS = '0';
process.env.CASA_LOCATION_PUSH_HA = 'false';
process.env.CASA_LOCATION_EXIT_MARGIN_M = '50';
process.env.CASA_LOCATION_PLACE_ACCURACY_MAX = '250';
process.env.CASA_LOCATION_MIN_DWELL_SEC = '180';
process.env.CASA_HA_URL = '';
process.env.CASA_HA_TOKEN = '';

const { People } = await import('../dist/people.js');
const { PlaceAlerts, alertConfig, fastArrivalOk, nextDueMs, FAST_ARRIVAL_DEFAULTS } = await import('../dist/place-alerts.js');

const S = 1000;
const MIN = 60 * S;
const CFG = alertConfig(180);
const F = FAST_ARRIVAL_DEFAULTS;
const AWAY = { confirmed: null, confirmed_name: null, leave_at: null };
const HOMEOBS = { place_id: 'home', place_name: 'Home', arrived_ms: 0, last_fix_ms: 20 * S, implausible: null };
const ev = (fixes, extra = {}) => ({ place_id: 'home', arrived_ms: 0, exited: false, fixes, ...extra });
const GOOD = [
  { ts: 0, accuracy: 5, speed: 8, depth_m: 10 },        // driving in over the boundary
  { ts: 20 * S, accuracy: 5, speed: 0, depth_m: 60 },   // parked
];

// ------------------------------------------------------- fastArrivalOk ---

test('fastArrivalOk: stopped, tight and firmly inside, past the fast dwell — yes', () => {
  assert.equal(fastArrivalOk(AWAY, HOMEOBS, ev(GOOD), 60 * S, F), true);
});

test('fastArrivalOk: each missing condition switches it off', () => {
  const no = (why, track, obs, e, now = 60 * S) => assert.equal(fastArrivalOk(track, obs, e, now, F), false, why);
  no('before the fast dwell', AWAY, HOMEOBS, ev(GOOD), 59 * S);
  no('not seeded (boot)', { leave_at: null }, HOMEOBS, ev(GOOD));
  no('already confirmed there', { confirmed: 'home', leave_at: null }, HOMEOBS, ev(GOOD));
  no('a departure is never fast', { confirmed: 'home', leave_at: null }, { ...HOMEOBS, place_id: null, place_name: null }, ev(GOOD));
  no('implausible opening fix', AWAY, { ...HOMEOBS, implausible: 'too_fast' }, ev(GOOD));
  no('no evidence', AWAY, HOMEOBS, null);
  no('evidence for another visit', AWAY, HOMEOBS, ev(GOOD, { arrived_ms: 5 }));
  no('collector reported an exit', AWAY, HOMEOBS, ev(GOOD, { exited: true }));
  no('one fix only', AWAY, HOMEOBS, ev([{ ts: 0, accuracy: 5, speed: 0, depth_m: 60 }]));
  no('still moving', AWAY, HOMEOBS, ev([GOOD[0], { ...GOOD[1], speed: 3 }]));
  no('speed unknown', AWAY, HOMEOBS, ev([GOOD[0], { ...GOOD[1], speed: null }]));
  no('a coarse fix anywhere in the visit', AWAY, HOMEOBS, ev([{ ...GOOD[0], accuracy: 40 }, GOOD[1]]));
  no('accuracy unknown', AWAY, HOMEOBS, ev([{ ...GOOD[0], accuracy: null }, GOOD[1]]));
  no('a fix outside the radius (exit margin)', AWAY, HOMEOBS, ev([{ ...GOOD[0], depth_m: -5 }, GOOD[1]]));
  no('newest not firmly inside (depth < accuracy)', AWAY, HOMEOBS, ev([GOOD[0], { ...GOOD[1], depth_m: 3 }]));
  no('newest fix too old', AWAY, HOMEOBS, ev(GOOD), 20 * S + F.maxFixAgeMs + 1);
  no('newest fix from the future', AWAY, HOMEOBS, ev([GOOD[0], { ...GOOD[1], ts: 10 * MIN }]));
});

// ----------------------------------------------------------- nextDueMs ---

test('nextDueMs: nothing pending is null; arrivals and departures wait their dwell; fast evidence brings it forward', () => {
  assert.equal(nextDueMs({ confirmed: 'home', leave_at: null }, HOMEOBS, null, 0, CFG, F), null);
  assert.equal(nextDueMs({ leave_at: null }, HOMEOBS, null, 0, CFG, F), null, 'not seeded');
  assert.equal(nextDueMs(AWAY, HOMEOBS, null, 10 * S, CFG, F), 180 * S);
  assert.equal(nextDueMs({ confirmed: 'home', leave_at: null }, { ...HOMEOBS, place_id: null, place_name: null }, ev(GOOD), 10 * S, CFG, F), 180 * S, 'leave: full dwell');
  assert.equal(nextDueMs(AWAY, HOMEOBS, ev(GOOD), 25 * S, CFG, F), 60 * S, 'stopped at 20 s: decidable at 60 s');
  assert.equal(nextDueMs(AWAY, HOMEOBS, ev(GOOD), 25 * S, CFG, null), 180 * S, 'fast path off');
  assert.equal(nextDueMs(AWAY, HOMEOBS, ev([GOOD[0], { ...GOOD[1], speed: 4 }]), 25 * S, CFG, F), 180 * S, 'moving: full dwell');
});

// ---------------------------------------------------------- end to end ---

const HOME = { lat: 41.5000, lon: -93.6000 };
const MID = { lat: 41.5250, lon: -93.6250 };
const ROSTER = [
  { key: 'devon', name: 'Devon', ha_person: 'person.devon', trackers: ['device_tracker.devon_phone'], visible_to: ['admin', 'member'] },
  { key: 'vida', name: 'Vida', ha_person: 'person.vida', trackers: ['device_tracker.vida_phone'], visible_to: ['admin', 'member'] },
];
const fakeHa = () => ({ states: new Map(), onState: () => () => {}, areaOf: () => null, callService() { throw new Error('no HA service may be called'); } });
const dirs = [];
process.on('exit', () => { for (const d of dirs) { try { rmSync(d, { recursive: true, force: true }); } catch { /* temp */ } } });

function rig(extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'casa-fast-'));
  dirs.push(dir);
  const people = new People(dir, ROSTER.map((p) => ({ ...p })), fakeHa(), () => {});
  people.upsertPlace({ name: 'Home', lat: HOME.lat, lon: HOME.lon, radius_m: 100, icon: 'home' });
  const sent = [];
  const logs = [];
  const clock = { now: 0 };
  const alerts = new PlaceAlerts({
    dataDir: dir, mode: 'live', tz: 'America/Chicago', cfg: CFG, people,
    viewers: () => [{ user: 'devon', role: 'admin', surfaceAllowed: true }],
    push: { configured: () => true, sendToUser: async (user, payload) => { sent.push({ user, at: clock.now, payload }); return { sent: 1, failed: 0, pruned: 0, errors: [] }; } },
    log: (m) => logs.push(m),
    now: () => clock.now,
    pick: () => 0,
    ...extra,
  });
  alerts.setPref('devon', 'vida', 'home', true, false);
  const fix = (at, p, accuracy, speed) => people.ingest({ person: 'vida', ts_ms: at, lat: p.lat, lon: p.lon, accuracy, speed, source: 'casa:ios' });
  return { people, alerts, sent, logs, clock, fix };
}

/** Away (seeded), then in over the boundary at T, then a second fix at T+20 s. */
async function driveHome(r, T, second) {
  r.clock.now = T - 5 * MIN; r.fix(T - 5 * MIN, MID, 5, 12); await r.alerts.observe('vida');   // seeds away
  r.clock.now = T; r.fix(T, { lat: HOME.lat + 0.0008, lon: HOME.lon }, 5, 8); await r.alerts.observe('vida');
  r.clock.now = T + 20 * S; r.fix(T + 20 * S, { lat: HOME.lat + 0.0001, lon: HOME.lon + 0.0004 }, second.accuracy, second.speed); await r.alerts.observe('vida');
}

test('end to end: parked at Home with tight fixes is pushed at 60 s, not 180 s', async () => {
  const r = rig();
  const T = Date.now() - 10 * MIN;
  await driveHome(r, T, { accuracy: 5, speed: 0 });
  r.clock.now = T + 59 * S; await r.alerts.observe('vida');
  assert.equal(r.sent.length, 0, 'nothing before the fast dwell');
  r.clock.now = T + 60 * S; await r.alerts.observe('vida');
  assert.equal(r.sent.length, 1);
  assert.match(r.sent[0].payload.aps.alert.title, /Vida/);
  assert.equal(r.alerts.stats().fast_arrivals, 1);
  assert.ok(r.logs.some((m) => m.startsWith('place-alerts: fast arrival vida at Home after 60 s')));
  r.clock.now = T + 4 * MIN; await r.alerts.observe('vida');
  assert.equal(r.sent.length, 1, 'confirmed once: the full dwell does not fire it again');
});

test('end to end: still moving, or a coarse fix, waits the full dwell', async () => {
  for (const second of [{ accuracy: 5, speed: 4 }, { accuracy: 40, speed: 0 }]) {
    const r = rig();
    const T = Date.now() - 10 * MIN;
    await driveHome(r, T, second);
    r.clock.now = T + 90 * S; await r.alerts.observe('vida');
    assert.equal(r.sent.length, 0, `no fast path for ${JSON.stringify(second)}`);
    r.clock.now = T + 180 * S; await r.alerts.observe('vida');
    assert.equal(r.sent.length, 1, 'the normal dwell still confirms it');
    assert.equal(r.alerts.stats().fast_arrivals, 0);
  }
});

test('end to end: fast: false keeps the old 180 s behaviour', async () => {
  const r = rig({ fast: false });
  const T = Date.now() - 10 * MIN;
  await driveHome(r, T, { accuracy: 5, speed: 0 });
  r.clock.now = T + 90 * S; await r.alerts.observe('vida');
  assert.equal(r.sent.length, 0);
  r.clock.now = T + 180 * S; await r.alerts.observe('vida');
  assert.equal(r.sent.length, 1);
});

test('end to end: a fast-path arrival still goes through "arrived together" (riding home together: no push)', async () => {
  const r = rig();
  const T = Date.now() - 10 * MIN;
  const both = (at, p, acc, spd) => { for (const person of ['devon', 'vida']) r.people.ingest({ person, ts_ms: at, lat: p.lat, lon: p.lon, accuracy: acc, speed: spd, source: 'casa:ios' }); };
  r.clock.now = T - 5 * MIN; both(T - 5 * MIN, MID, 5, 12); await r.alerts.observe('vida'); await r.alerts.observe('devon');
  r.clock.now = T; both(T, { lat: HOME.lat + 0.0008, lon: HOME.lon }, 5, 8);
  r.clock.now = T + 20 * S; both(T + 20 * S, { lat: HOME.lat + 0.0001, lon: HOME.lon + 0.0004 }, 5, 0);
  r.clock.now = T + 60 * S; await r.alerts.observe('vida'); await r.alerts.observe('devon');
  assert.equal(r.alerts.stats().fast_arrivals, 2, 'both confirmed by the fast path');
  assert.equal(r.sent.length, 0, 'arrived together: neither arrival is pushed');
  assert.ok(r.alerts.counts.together >= 1);
});

// --------------------------------------------------------------- timer ---

test('a start()ed engine re-evaluates when the dwell ends, without waiting for a tick', async () => {
  const r = rig({ fast: false });
  const T = Date.now() - 10 * MIN;
  r.clock.now = T - 5 * MIN; r.fix(T - 5 * MIN, MID, 5, 12); await r.alerts.observe('vida');
  mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  try {
    r.alerts.start(60 * MIN);              // a tick an hour away: only the due timer can fire in time
    await new Promise((res) => setImmediate(res));
    r.clock.now = T; r.fix(T, HOME, 5, 0); await r.alerts.observe('vida');
    r.clock.now = T + 180 * S;
    mock.timers.tick(180 * S + 100);
    for (let i = 0; i < 20 && r.sent.length === 0; i++) await new Promise((res) => setImmediate(res));
    assert.equal(r.sent.length, 1, 'the due timer confirmed the arrival at the end of the dwell');
  } finally {
    r.alerts.stop();
    mock.timers.reset();
  }
});
