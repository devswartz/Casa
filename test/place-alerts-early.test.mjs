/*
 * EARLY ARRIVALS (src/place-alerts.ts `earlyArrival()`, Devon 2026-12-07:
 * "I want the same crossing into home to fire the notification, no wait. I
 * don't care about drive-bys"). Kept apart from place-alerts.test.mjs.
 *
 *  1. confidentInside() / earlyArrival() / rearm() / nextDueMs(), pure, both
 *     directions.
 *  2. END TO END through the REAL People visit machine:
 *     - the first confident fix inside fires at once, even at 10 m/s;
 *     - Vida's 2026-12-07 Home arrival (HA fix ±2.9 m, 96 m out) fires at the
 *       crossing, not 3 min later;
 *     - jitter in and out at the edge within a minute fires once;
 *     - a coarse fix inside does not fire, the next good one does;
 *     - a collector ENTRY edge carrying a good fix fires before any point;
 *     - leaves are unchanged (full dwell); a return after a leave fires again;
 *       a drive-by fires once and re-arms only after 3 min confidently out;
 *     - the announced arrival survives a restart (no second push);
 *     - `early: false` is the old 180 s behaviour.
 *  3. A start()ed engine still re-evaluates at a dwell's end without a tick.
 *  4. Push.sendToUser() sends to a user's devices in parallel.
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
const { Push } = await import('../dist/push.js');
const { PlaceAlerts, alertConfig, confidentInside, earlyArrival, rearm, nextDueMs, EARLY_ARRIVAL_DEFAULTS } = await import('../dist/place-alerts.js');

const S = 1000;
const MIN = 60 * S;
const CFG = alertConfig(180);
const E = EARLY_ARRIVAL_DEFAULTS;
const AWAY = { confirmed: null, confirmed_name: null, leave_at: null };
const HOMEOBS = { place_id: 'home', place_name: 'Home', arrived_ms: 0, last_fix_ms: 0, implausible: null };
const ev = (fixes, extra = {}) => ({ place_id: 'home', arrived_ms: 0, exited: false, fixes, ...extra });
const IN = { ts: 0, accuracy: 3, speed: 10, depth_m: 4 };   // just over the line, tight, driving
const edge = (extra = {}) => ({ place_id: 'home', place_name: 'Home', ts: 0, accuracy: 3, depth_m: 4, exited: false, ...extra });
const AWAYOBS = { place_id: null, place_name: null, arrived_ms: -10 * MIN, last_fix_ms: -5 * S, implausible: null };

// ------------------------------------------------------------- pure ---

test('confidentInside: the whole accuracy circle inside the radius, accuracy known and tight', () => {
  assert.equal(confidentInside({ accuracy: 2.9, depth_m: 4 }, 25), true, 'Vida 12-07: 96 m of 100, ±2.9 m');
  assert.equal(confidentInside({ accuracy: 5, depth_m: 5 }, 25), true, 'boundary: depth == accuracy');
  assert.equal(confidentInside({ accuracy: 5, depth_m: 4.9 }, 25), false, 'circle pokes out');
  assert.equal(confidentInside({ accuracy: 30, depth_m: 80 }, 25), false, 'too coarse');
  assert.equal(confidentInside({ accuracy: null, depth_m: 80 }, 25), false, 'unknown accuracy');
  assert.equal(confidentInside({ accuracy: -1, depth_m: 80 }, 25), false, 'invalid accuracy');
  assert.equal(confidentInside({ accuracy: 3, depth_m: -2 }, 25), false, 'outside');
});

test('earlyArrival: one confident fix in the open visit fires at once, at any speed, with the visit\'s arrival time', () => {
  const hit = earlyArrival(AWAY, HOMEOBS, ev([IN]), null, 0, E);
  assert.deepEqual({ ...hit }, { place_id: 'home', place_name: 'Home', at_ms: 0, via: 'fix', evidence_ms: 0, accuracy: 3, depth_m: 4 });
  // From a confirmed other place, too.
  assert.equal(earlyArrival({ confirmed: 'work', confirmed_name: 'Work', leave_at: null }, HOMEOBS, ev([IN]), null, 0, E)?.place_id, 'home');
  // A later confident fix in the same visit fires, still dated at the visit's start.
  const late = earlyArrival(AWAY, HOMEOBS, ev([{ ...IN, accuracy: 40 }, { ...IN, ts: 20 * S, accuracy: 5, depth_m: 50 }]), null, 20 * S, E);
  assert.equal(late?.at_ms, 0);
  assert.equal(late?.evidence_ms, 20 * S);
});

test('earlyArrival: each missing condition says no', () => {
  const no = (why, track, obs, e, ed = null, now = 0) => assert.equal(earlyArrival(track, obs, e, ed, now, E), null, why);
  no('not seeded (boot)', { leave_at: null }, HOMEOBS, ev([IN]));
  no('already confirmed there', { confirmed: 'home', leave_at: null }, HOMEOBS, ev([IN]));
  no('already announced there', { ...AWAY, announced: 'home', announced_ms: -1 }, HOMEOBS, ev([IN]));
  no('implausible opening fix', AWAY, { ...HOMEOBS, implausible: 'too_fast' }, ev([IN]));
  no('no evidence', AWAY, HOMEOBS, null);
  no('evidence for another visit', AWAY, HOMEOBS, ev([IN], { arrived_ms: 5 }));
  no('collector reported an exit', AWAY, HOMEOBS, ev([IN], { exited: true }));
  no('only a coarse fix', AWAY, HOMEOBS, ev([{ ...IN, accuracy: 40, depth_m: 60 }]));
  no('only an edge fix whose circle pokes out', AWAY, HOMEOBS, ev([{ ...IN, accuracy: 6 }]));
  no('a fix from the future', AWAY, HOMEOBS, ev([{ ...IN, ts: 10 * MIN }]));
  no('a departure is never an early arrival', { confirmed: 'home', leave_at: null }, { ...HOMEOBS, place_id: null, place_name: null }, ev([IN]));
});

test('earlyArrival: an entry edge carrying a confident fix fires when it is the freshest word', () => {
  const hit = earlyArrival(AWAY, AWAYOBS, null, edge(), 1 * S, E);
  assert.equal(hit?.via, 'edge');
  assert.equal(hit?.at_ms, 0);
  const no = (why, ed, track = AWAY, obs = AWAYOBS, now = 1 * S) => assert.equal(earlyArrival(track, obs, null, ed, now, E), null, why);
  no('edge fix too coarse', edge({ accuracy: 40 }));
  no('edge fix not inside', edge({ depth_m: 2 }));
  no('edge fix accuracy unknown', edge({ accuracy: null }));
  no('exit reported after it', edge({ exited: true }));
  no('older than edgeMaxAgeMs', edge(), AWAY, AWAYOBS, E.edgeMaxAgeMs + 1);
  no('a stored fix is newer: the visit decides', edge(), AWAY, { ...AWAYOBS, last_fix_ms: 1 });
  no('already used for an announcement', edge(), { ...AWAY, announced_ms: 0 });
  no('already there', edge(), { confirmed: 'home', leave_at: null }, HOMEOBS);
});

test('rearm: only confidently outside for rearmMs re-arms; any sighting back resets the clock', () => {
  const T = { ...AWAY, announced: 'home', announced_name: 'Home', announced_ms: 0, out_since: null };
  assert.equal(rearm(T, AWAYOBS, null, 10 * MIN, E).announced, 'home', 'not confidently outside: kept');
  assert.equal(rearm(T, AWAYOBS, { ts: 0 }, 10 * MIN, E).announced, 'home', 'the announcing fix itself does not count');
  const a = rearm(T, AWAYOBS, { ts: 10 * S }, 20 * S, E);
  assert.equal(a.out_since, 10 * S);
  assert.equal(rearm(a, AWAYOBS, { ts: 10 * S }, 10 * S + E.rearmMs - 1, E).announced, 'home', 'just under rearmMs');
  assert.equal(rearm(a, AWAYOBS, { ts: 10 * S }, 10 * S + E.rearmMs, E).announced, null, 're-armed');
  assert.equal(rearm(a, HOMEOBS, { ts: 50 * S }, 60 * S, E).out_since, null, 'back in the place: clock reset');
  assert.equal(rearm(a, AWAYOBS, null, 60 * S, E).out_since, null, 'in the margin band: clock reset');
});

test('nextDueMs: nothing pending is null; arrivals and departures wait their dwell', () => {
  assert.equal(nextDueMs({ confirmed: 'home', leave_at: null }, HOMEOBS, CFG), null);
  assert.equal(nextDueMs({ leave_at: null }, HOMEOBS, CFG), null, 'not seeded');
  assert.equal(nextDueMs(AWAY, HOMEOBS, CFG), 180 * S);
  assert.equal(nextDueMs({ confirmed: 'home', leave_at: null }, { ...HOMEOBS, place_id: null, place_name: null }, CFG), 180 * S, 'leave: full dwell');
});

// ---------------------------------------------------------- end to end ---

const HOME = { lat: 41.5000, lon: -93.6000 };
const MID = { lat: 41.5250, lon: -93.6250 };
const M_LAT = 1 / 111_195;                                   // one metre north
/* upsertPlace() gives a new place casa's generic radius (150 m here; only HA's
   zone.home sets Home's), so distances below are written as if Home were the
   real 100 m place and shifted out by the difference: north(96) is 4 m
   inside, north(159) 59 m outside, north(250) beyond radius + 50 m margin. */
const EXTRA = 50;
const north = (m) => ({ lat: HOME.lat + (m + EXTRA) * M_LAT, lon: HOME.lon });
const ROSTER = [
  { key: 'devon', name: 'Devon', ha_person: 'person.devon', trackers: ['device_tracker.devon_phone'], visible_to: ['admin', 'member'] },
  { key: 'vida', name: 'Vida', ha_person: 'person.vida', trackers: ['device_tracker.vida_phone'], visible_to: ['admin', 'member'] },
];
const fakeHa = () => ({ states: new Map(), onState: () => () => {}, areaOf: () => null, callService() { throw new Error('no HA service may be called'); } });
const dirs = [];
process.on('exit', () => { for (const d of dirs) { try { rmSync(d, { recursive: true, force: true }); } catch { /* temp */ } } });

function rig(extra = {}, dir = null) {
  if (!dir) { dir = mkdtempSync(join(tmpdir(), 'casa-early-')); dirs.push(dir); }
  const people = new People(dir, ROSTER.map((p) => ({ ...p })), fakeHa(), () => {});
  if (!people.places().some((p) => p.name === 'Home')) people.upsertPlace({ name: 'Home', lat: HOME.lat, lon: HOME.lon, radius_m: 100, icon: 'home' });
  assert.equal(people.places()[0].radius_m, 100 + EXTRA, 'the shift below assumes this radius');
  const sent = [];
  const logs = [];
  const clock = { now: 0 };
  const alerts = new PlaceAlerts({
    dataDir: dir, mode: 'live', tz: 'America/Chicago', cfg: CFG, people,
    viewers: () => [{ user: 'devon', role: 'admin', surfaceAllowed: true }],
    push: { configured: () => true, sendToUser: async (user, payload) => { sent.push({ user, at: clock.now, title: payload.aps.alert.title }); return { sent: 1, failed: 0, pruned: 0, errors: [] }; } },
    log: (m) => logs.push(m),
    now: () => clock.now,
    pick: () => 0,
    ...extra,
  });
  alerts.setPref('devon', 'vida', 'home', true, true);
  const fix = (at, p, accuracy, speed = null, source = 'casa:ios') => people.ingest({ person: 'vida', ts_ms: at, lat: p.lat, lon: p.lon, accuracy, speed, source });
  /** Store a point at `at` and evaluate at `at` (people.onChange is not wired in tests). */
  const at = async (t, p, accuracy, speed, source) => { r.clock.now = t; if (p) fix(t, p, accuracy, speed, source); return r.alerts.observe('vida'); };
  const r = { dir, people, alerts, sent, logs, clock, fix, at };
  return r;
}

const ARRIVE = 'Home sweet home! Vida is at Home 🏠';
/* By event kind, not by title: the no-repeat rule varies the words. */
const told = (r, kind) => r.alerts.recent.filter((e) => e.verdict === 'send' && e.kind === kind);
const arrivals = (r) => told(r, 'arrive');
const leaves = (r) => told(r, 'leave');

test('end to end: the first confident fix inside fires AT ONCE, while still moving at 10 m/s', async () => {
  const r = rig();
  const T = Date.now() - 20 * MIN;
  await r.at(T - 10 * MIN, MID, 5, 12);                       // seeds away
  await r.at(T - 10 * S, north(159), 4, 10);                 // 59 m outside, driving
  assert.equal(r.sent.length, 0);
  await r.at(T, north(65), 3, 10);                           // first fix inside, 10 m/s
  assert.deepEqual(r.sent.map((s) => [s.title, s.at - T]), [[ARRIVE, 0]], 'pushed on that fix, no dwell, no speed test');
  assert.equal(r.alerts.stats().early_arrivals, 1);
  assert.ok(r.logs.some((m) => /early arrival vida at Home 0 s after the first fix inside \(fix, ±3 m, 35 m inside\)/.test(m)), r.logs.join('\n'));
  await r.at(T + 20 * S, north(10), 3, 1.75);
  await r.at(T + 4 * MIN, null);                              // the dwell confirms it: not told twice
  await r.at(T + 30 * MIN, null);
  assert.equal(r.sent.length, 1);
});

test('end to end: Vida, 2026-12-07 — the HA fix at 96 m ±2.9 m fires at the crossing, not 3 min later', async () => {
  const r = rig();
  const T = Date.now() - 20 * MIN;                           // stands for 21:31:12.335
  await r.at(T - 10 * MIN, MID, 5, 15);
  await r.at(T - 8 * S, north(159), 4.1, 10.3);
  await r.at(T, north(96), 2.9, null, 'ha:device_tracker.vida_phone');
  assert.deepEqual(r.sent.map((s) => s.at - T), [0]);
  await r.at(T + 3 * S, north(65), 3.3, 10.8);
  await r.at(T + 22 * S, north(10), 3.4, 1.75);
  await r.at(T + 180 * S + 50, null);
  assert.equal(r.sent.length, 1, 'the 180 s dwell no longer sends anything for it');
});

test('end to end: jitter in and out at the edge within a minute fires only once', async () => {
  const r = rig();
  const T = Date.now() - 30 * MIN;
  await r.at(T - 10 * MIN, MID, 5, 12);
  const path = [[0, 97], [10, 104], [20, 98], [30, 106], [40, 96], [50, 103], [60, 97]];
  for (const [s, m] of path) await r.at(T + s * S, north(m), 2, 0.5);
  assert.equal(arrivals(r).length, 1, 'one arrival');
  // Sitting just outside the radius (inside radius + margin) for a long time
  // is not "confidently outside": still no second alert, and no leave.
  for (let s = 90; s <= 20 * 60; s += 90) await r.at(T + s * S, north(s % 180 === 0 ? 120 : 98), 3, 0);
  assert.equal(r.sent.length, 1, 'one alert in all: no re-arrival, no leave');
});

test('end to end: a coarse fix inside does not fire; the next good one does', async () => {
  const r = rig();
  const T = Date.now() - 20 * MIN;
  await r.at(T - 10 * MIN, MID, 5, 12);
  await r.at(T, north(80), 60, 8);                           // inside by centre, ±60 m
  assert.equal(r.sent.length, 0, 'not confident: nothing yet');
  await r.at(T + 15 * S, north(90), 15, 6);                  // ±15 m but 10 m inside: circle pokes out
  assert.equal(r.sent.length, 0);
  await r.at(T + 30 * S, north(50), 8, 4);                   // good
  assert.deepEqual(r.sent.map((s) => s.at - T), [30 * S]);
  await r.at(T + 5 * MIN, null);
  assert.equal(r.sent.length, 1);
});

test('end to end: with no confident fix at all, the dwell still confirms the arrival (fallback)', async () => {
  const r = rig();
  const T = Date.now() - 20 * MIN;
  await r.at(T - 10 * MIN, MID, 5, 12);
  await r.at(T, north(40), 60, 0);
  await r.at(T + 179 * S, null);
  assert.equal(r.sent.length, 0);
  await r.at(T + 180 * S, null);
  assert.equal(r.sent.length, 1);
  assert.equal(r.alerts.stats().early_arrivals, 0);
});

test('end to end: a collector ENTRY edge with a good fix fires before any point inside lands, once', async () => {
  const r = rig();
  const T = Date.now() - 20 * MIN;
  await r.at(T - 10 * MIN, MID, 5, 12);
  await r.at(T - 8 * S, north(159), 4, 10);
  const heard = [];
  r.people.onEntryEdge((p) => heard.push(p));
  const p = north(96);
  r.clock.now = T + 200;
  r.people.recordCollectorEvents('vida', 'device:x', [{ id: 'e1', ts_ms: T, kind: 'edge', reason: 'ignored_moving', burst: null, speed: 9.5, accuracy: 2.9, lat: p.lat, lon: p.lon, radius: null, place: 'home', motion: null, motion_access: null, age_sec: null, unknown_keys: [] }], T + 200);
  assert.deepEqual(heard, ['vida'], 'the entry edge is announced to listeners');
  await r.alerts.observe('vida');
  assert.deepEqual(r.sent.map((s) => [s.title, s.at - T]), [[ARRIVE, 200]]);
  assert.ok(r.logs.some((m) => /early arrival vida at Home .*\(edge, ±3 m, 4 m inside\)/.test(m)));
  await r.at(T + 3 * S, north(65), 3.3, 10.8);               // the first point inside: no second push
  await r.at(T + 5 * MIN, null);                              // nor at the dwell
  assert.equal(r.sent.length, 1);
});

test('end to end: an edge whose fix is outside, or an exit edge, fires nothing', async () => {
  const r = rig();
  const T = Date.now() - 20 * MIN;
  await r.at(T - 10 * MIN, MID, 5, 12);
  const out = north(130);
  r.clock.now = T;
  r.people.recordCollectorEvents('vida', null, [
    { id: 'e1', ts_ms: T - 1, kind: 'edge', reason: 'ignored_outside', burst: null, speed: 3, accuracy: 10, lat: out.lat, lon: out.lon, radius: null, place: 'home', motion: null, motion_access: null, age_sec: null, unknown_keys: [] },
  ], T);
  await r.alerts.observe('vida');
  assert.equal(r.sent.length, 0);
});

test('end to end: LEAVE is unchanged — the full 180 s dwell, and returning before it says nothing', async () => {
  const r = rig();
  const T = Date.now() - 40 * MIN;
  await r.at(T, north(10), 5, 0);                             // seeds at Home
  await r.at(T + 1 * MIN, north(400), 5, 12);                  // out
  await r.at(T + 1 * MIN + 179 * S, null);
  assert.equal(r.sent.length, 0, 'not before the leave dwell');
  await r.at(T + 1 * MIN + 180 * S, null);
  assert.deepEqual(r.sent.map((s) => s.title), ['Vida left Home — safe travels 🚗']);
  // Back home after the leave: a NEW arrival, told at once.
  await r.at(T + 10 * MIN, north(20), 5, 6);
  assert.equal(arrivals(r).length, 1);
  // A quick pop out and back (under the leave dwell): nothing at all.
  await r.at(T + 20 * MIN, north(400), 5, 12);
  await r.at(T + 21 * MIN, north(20), 5, 1);
  await r.at(T + 30 * MIN, null);
  assert.equal(r.sent.length, 2);
});

test('end to end: a drive-by alerts once (accepted), sends no leave, and re-arms only after 3 min confidently outside', async () => {
  const r = rig();
  const T = Date.now() - 50 * MIN;
  await r.at(T - 10 * MIN, MID, 5, 12);
  await r.at(T, north(60), 4, 12);                            // through Home at speed
  await r.at(T + 10 * S, north(200), 4, 12);                  // out the far side (beyond radius + 50)
  assert.equal(arrivals(r).length, 1, 'the drive-by alerts: Devon accepts it');
  await r.at(T + 2 * MIN, north(400), 5, 12);
  await r.at(T + 2 * MIN + 30 * S, north(70), 4, 5);           // U-turn back in at 2.5 min: not re-armed
  assert.equal(arrivals(r).length, 1);
  await r.at(T + 3 * MIN, north(400), 5, 12);
  await r.at(T + 6 * MIN + 30 * S, north(800), 5, 12);         // 3.5 min confidently outside
  await r.at(T + 9 * MIN, north(30), 4, 3);                   // re-armed, but inside judge()'s 15 min cooldown
  assert.equal(arrivals(r).length, 1);
  assert.equal(r.alerts.counts.duplicate, 1, 'held back by the existing per-(person, place, kind) cooldown, visibly');
  await r.at(T + 12 * MIN, north(800), 5, 12);
  await r.at(T + 16 * MIN, north(800), 5, 12);
  await r.at(T + 20 * MIN, north(30), 4, 3);                  // a real arrival after the cooldown: told
  assert.equal(arrivals(r).length, 2);
  assert.equal(leaves(r).length, 0, 'no leave for a stay that was never confirmed');
});

test('end to end: the announced arrival survives a restart — no second push from the dwell', async () => {
  const r = rig();
  const T = Date.now() - 20 * MIN;
  await r.at(T - 10 * MIN, MID, 5, 12);
  await r.at(T, north(50), 4, 8);
  assert.equal(r.sent.length, 1);
  r.alerts.stop();
  const r2 = rig({}, r.dir);
  await r2.at(T + 4 * MIN, null);
  assert.equal(r2.sent.length, 0);
});

test('end to end: early: false keeps the old 180 s behaviour', async () => {
  const r = rig({ early: false });
  const T = Date.now() - 20 * MIN;
  await r.at(T - 10 * MIN, MID, 5, 12);
  await r.at(T, north(50), 4, 0);
  await r.at(T + 90 * S, null);
  assert.equal(r.sent.length, 0);
  await r.at(T + 180 * S, null);
  assert.equal(r.sent.length, 1);
});

// --------------------------------------------------------------- timer ---

test('a start()ed engine re-evaluates when the dwell ends, without waiting for a tick', async () => {
  const r = rig({ early: false });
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

// ---------------------------------------------------------------- push ---

test('Push.sendToUser: all of a user\'s devices in parallel, each result tallied', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'casa-push-'));
  dirs.push(dir);
  const push = new Push(dir);
  for (const t of ['aaaaaaaa1', 'bbbbbbbb2', 'cccccccc3', 'dddddddd4']) push.register('devon', t);
  push.configured = () => true;
  let inFlight = 0; let peak = 0;
  push.send = async (token) => {
    inFlight += 1; peak = Math.max(peak, inFlight);
    await new Promise((res) => setTimeout(res, 20));
    inFlight -= 1;
    if (token.startsWith('bbbb')) return { status: 410, body: '{"reason":"Unregistered"}' };
    if (token.startsWith('cccc')) return { status: 500, body: 'oops' };
    if (token.startsWith('dddd')) throw new Error('socket hang up');
    return { status: 200, body: '' };
  };
  const r = await push.sendToUser('devon', { aps: {} });
  assert.equal(peak, 4, 'all four in flight at once');
  assert.deepEqual({ sent: r.sent, failed: r.failed, pruned: r.pruned }, { sent: 1, failed: 2, pruned: 1 });
  assert.equal(r.errors.length, 2);
  assert.deepEqual(push.devicesFor('devon').sort(), ['aaaaaaaa1', 'cccccccc3', 'dddddddd4'], 'the dead token was pruned');
});
