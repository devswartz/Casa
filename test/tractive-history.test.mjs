/*
 * Miley's full track from the Tractive cloud (src/tractive-history.ts),
 * against a MOCK Tractive API and a real People store. Regression 2026-12-09:
 * the 7.5-minute drive home fell between two of HA's ~10-minute collar
 * updates, so casa had no point for it, while the cloud had one every ~150 s.
 * Coordinates are synthetic (the repo is public).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.CASA_HA_URL = '';
process.env.CASA_HA_TOKEN = '';
const { People } = await import('../dist/people.js');
const { TractiveHistory, parsePositions, trackerIdOf, TRACTIVE_SOURCE, OVERLAP_MS, MAX_LOOKBACK_MS } = await import('../dist/tractive-history.js');

const MIN = 60_000;
const HOME = { lat: 41.5, lon: -93.6 };
const AWAY = { lat: 41.54, lon: -93.63 };
const ROSTER = [{ key: 'miley', name: 'Miley', trackers: ['device_tracker.tracker_abcdefgh'], visible_to: ['admin'] }];
const dirs = [];
process.on('exit', () => { for (const d of dirs) { try { rmSync(d, { recursive: true, force: true }); } catch { /* temp */ } } });

function store() {
  const ha = { states: new Map(), onState: () => () => {}, areaOf: () => null, callService: () => Promise.resolve({ status: 200, body: null }) };
  const dir = mkdtempSync(join(tmpdir(), 'casa-tractive-')); dirs.push(dir);
  const people = new People(dir, ROSTER, ha, () => {});
  people.start();
  people.upsertPlace({ name: 'Home', lat: HOME.lat, lon: HOME.lon, radius_m: 100, icon: 'home' });
  return people;
}

/* A drive from AWAY to HOME, one fix every 150 s, like the collar's cloud track. */
function drive(startS, n = 5) {
  return Array.from({ length: n }, (_, i) => ({
    time: startS + i * 150,
    latlong: [AWAY.lat + (HOME.lat - AWAY.lat) * i / (n - 1), AWAY.lon + (HOME.lon - AWAY.lon) * i / (n - 1)],
    pos_uncertainty: 2, speed: i === n - 1 ? 2.8 : 18, course: 0, sensor_used: 'GPS',
  }));
}

function mockApi(segments, { authStatus = 200, posStatus = 200 } = {}) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init });
    if (url.endsWith('auth/token')) {
      return { ok: authStatus === 200, status: authStatus, json: async () => ({ access_token: 'tok', user_id: 'u1', expires_at: Date.now() / 1000 + 86400 }) };
    }
    return { ok: posStatus === 200, status: posStatus, json: async () => segments };
  };
  return { fetch, calls };
}

const CFG = { email: 'e@example.invalid', password: 'pw-secret', tracker: 'ABCDEFGH', pet: 'miley', intervalMs: 10 * MIN };

test('trackerIdOf reads the id out of the Tractive device_tracker entity', () => {
  assert.equal(trackerIdOf('device_tracker.tracker_myxphexp'), 'MYXPHEXP');
  assert.equal(trackerIdOf('device_tracker.devons_iphone'), null);
  assert.equal(trackerIdOf(undefined), null);
});

test('parsePositions flattens segments, sorts, and skips unusable fixes', () => {
  const f = parsePositions([[{ time: 20, latlong: [1, 2], pos_uncertainty: 30 }, { time: 10, latlong: [3, 4], pos_uncertainty: -1, speed: null }],
    [{ time: 30, latlong: [0, 0] }, { time: 40 }, { latlong: [1, 1] }, { time: 50, latlong: [95, 1] }]]);
  assert.deepEqual(f.map((x) => x.ts_ms), [10_000, 20_000]);
  assert.equal(f[0].accuracy, null, 'a negative uncertainty is unknown, never a perfect fix');
  assert.equal(f[1].accuracy, 30);
});

test('a drive that HA never saw is stored from the cloud, with real fix times and its own source', async () => {
  const people = store();
  const now = Date.now();
  const startS = Math.floor((now - 30 * MIN) / 1000);
  // HA saw the collar at AWAY before the drive and at HOME after it: nothing between.
  people.ingest({ person: 'miley', ts_ms: startS * 1000 - 9 * MIN, lat: AWAY.lat, lon: AWAY.lon, accuracy: 2, source: 'ha:device_tracker.tracker_abcdefgh' });
  people.ingest({ person: 'miley', ts_ms: (startS + 610) * 1000, lat: HOME.lat, lon: HOME.lon, accuracy: 1, source: 'ha:device_tracker.tracker_abcdefgh' });
  const api = mockApi([drive(startS)]);
  const th = new TractiveHistory({ cfg: CFG, people, log: () => {}, fetch: api.fetch, now: () => now });
  const s = await th.poll();
  assert.equal(s.last_error, null);
  assert.equal(s.last_fetched, 5);
  assert.equal(s.last_stored, 5);
  const track = people.track('miley', startS * 1000 - 10 * MIN, now, 5000).track;
  const cloud = track.filter((p) => p.ts >= startS * 1000 && p.ts <= (startS + 600) * 1000);
  assert.equal(cloud.length, 5, 'every drive fix is on the trail');
  assert.deepEqual(cloud.map((p) => p.ts), drive(startS).map((d) => d.time * 1000));

  // The request: the tracker, the window, and the auth headers; never the password in a URL.
  const pos = api.calls.find((c) => c.url.includes('/positions'));
  assert.match(pos.url, /tracker\/ABCDEFGH\/positions\?time_from=\d+&time_to=\d+&format=json_segments/);
  assert.equal(pos.init.headers.authorization, 'Bearer tok');
  assert.ok(!api.calls.some((c) => c.url.includes('pw-secret')));
  const from = Number(/time_from=(\d+)/.exec(pos.url)[1]) * 1000;
  assert.ok(Math.abs(from - (now - MAX_LOOKBACK_MS)) < 2000, 'first run looks back a day');

  // A second poll re-reads only from just before the newest cloud fix, and stores nothing twice.
  const again = await th.poll();
  assert.equal(again.last_stored, 0, 'the overlap is free');
  const pos2 = api.calls.filter((c) => c.url.includes('/positions')).at(-1);
  const from2 = Number(/time_from=(\d+)/.exec(pos2.url)[1]) * 1000;
  assert.equal(from2, Math.floor(((startS + 600) * 1000 - OVERLAP_MS) / 1000) * 1000);
  assert.equal(api.calls.filter((c) => c.url.endsWith('auth/token')).length, 1, 'the token is reused');
  assert.equal(people.presence('miley', TRACTIVE_SOURCE).fix_ts, (startS + 600) * 1000);
});

test('failures are visible and store nothing; unconfigured is said, not silently skipped', async () => {
  const people = store();
  const now = Date.now();
  const bad = new TractiveHistory({ cfg: CFG, people, log: () => {}, fetch: mockApi([], { authStatus: 401 }).fetch, now: () => now });
  const s = await bad.poll();
  assert.match(s.last_error, /Tractive answered 401 for auth\/token/);
  assert.equal(s.last_ok_ms, null);
  assert.ok(!s.last_error.includes('pw-secret'));

  const down = new TractiveHistory({ cfg: CFG, people, log: () => {}, fetch: mockApi([], { posStatus: 503 }).fetch, now: () => now });
  const d = await down.poll();
  assert.match(d.last_error, /Tractive answered 503 for tracker\/<tracker>\/positions/);
  assert.equal(people.presence('miley'), null, 'nothing stored');

  const off = new TractiveHistory({ cfg: { ...CFG, password: '' }, people, log: () => {}, fetch: async () => { throw new Error('must not be called'); } });
  assert.equal(off.status().configured, false);
  const o = await off.poll();
  assert.equal(o.last_error, null);
  assert.equal(o.last_ok_ms, null);
});

/* ---- adaptive interval and rate-limit backoff ---- */
function adaptive({ saving, posStatus = 200, cfg = {}, live } = {}) {
  const people = { ingest: () => ({ stored: false }), presence: () => null,
    live: live ?? (() => [{ key: 'miley', power_saving: saving }]) };
  const t = { now: 1_000_000_000_000 };
  const api = mockApi([], { posStatus });
  const th = new TractiveHistory({ cfg: { ...CFG, ...cfg }, people, log: () => {}, fetch: api.fetch, now: () => t.now });
  return { th, t, api };
}

test('interval: 2 min while out, 10 min while home / power saving, slow when unknown', () => {
  assert.equal(adaptive({ saving: false }).th.nextDelayMs(), 2 * MIN);
  assert.equal(adaptive({ saving: true }).th.nextDelayMs(), 10 * MIN);
  assert.equal(adaptive({ live: () => [] }).th.nextDelayMs(), 10 * MIN, 'no reading: never speed up');
  assert.equal(adaptive({ live: () => { throw new Error('x'); } }).th.nextDelayMs(), 10 * MIN);
  assert.equal(adaptive({ saving: false, cfg: { activeMs: 3 * MIN, idleMs: 15 * MIN } }).th.nextDelayMs(), 3 * MIN);
  assert.equal(adaptive({ saving: true, cfg: { activeMs: 3 * MIN, idleMs: 15 * MIN } }).th.nextDelayMs(), 15 * MIN);
});

test('a healthy poll schedules the next one and says so in the status', async () => {
  const { th, t } = adaptive({ saving: false });
  th.start();
  const s = await th.poll();
  assert.equal(s.mode, 'active');
  assert.equal(s.next_poll_ms, 2 * MIN);
  assert.equal(s.next_poll_at, t.now + 2 * MIN);
  assert.equal(s.backoff, 0);
  th.stop();
});

test('429 / 5xx back off 10, 20, 40, 60, 60 min and a good poll resets; the token is reused', async () => {
  const { th, api } = adaptive({ saving: false, posStatus: 429 });
  th.start();
  const gaps = [];
  for (let i = 0; i < 5; i++) { const s = await th.poll(); gaps.push(s.next_poll_ms / MIN); assert.equal(s.backoff, i + 1); assert.match(s.last_error, /answered 429/); }
  assert.deepEqual(gaps, [10, 20, 40, 60, 60]);
  assert.equal(api.calls.filter((c) => c.url.endsWith('auth/token')).length, 1, 'no re-sign-in while the token is good');
  th.stop();

  const ok = adaptive({ saving: false });
  ok.th.start();
  ok.th.st = { ...ok.th.st, backoff: 3 };
  assert.equal((await ok.th.poll()).backoff, 0);
  assert.equal(ok.th.status().next_poll_ms, 2 * MIN);
  ok.th.stop();
});

test('a 503 backs off too; a 401 does not (it is a sign-in problem, not load)', async () => {
  const s5 = adaptive({ saving: true, posStatus: 503 });
  s5.th.start();
  assert.equal((await s5.th.poll()).next_poll_ms, 10 * MIN);
  s5.th.stop();
  const s4 = adaptive({ saving: false, posStatus: 404 });
  s4.th.start();
  const r = await s4.th.poll();
  assert.equal(r.backoff, 0);
  assert.equal(r.next_poll_ms, 2 * MIN);
  s4.th.stop();
});
