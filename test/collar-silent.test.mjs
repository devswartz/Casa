/*
 * A collar's freshness is its DEVICE's report time (battery/charging/status
 * sensor last_reported), never Casa's re-store of an unchanged tracker state.
 * Regression 2026-12-03/05: Miley's Tractive collar stopped at 14:47 while the
 * tracker entity was rewritten every ~30 min with the same position; Casa kept
 * showing "Home".
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.CASA_HA_URL = '';
process.env.CASA_HA_TOKEN = '';
const { People } = await import('../dist/people.js');

const H = 3_600_000, MIN = 60_000;
const HOME = { lat: 41.5, lon: -93.6 };
const ROSTER = [{
  key: 'miley', name: 'Miley', trackers: ['device_tracker.collar'], battery: 'sensor.collar_battery',
  charging: 'binary_sensor.collar_charging', status: 'sensor.collar_status', power_saving: 'binary_sensor.collar_power_saving', visible_to: ['admin'],
}];
const dirs = [];
process.on('exit', () => { for (const d of dirs) { try { rmSync(d, { recursive: true, force: true }); } catch { /* temp */ } } });

function rig() {
  const listeners = new Set();
  const ha = {
    states: new Map(),
    onState(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    areaOf: () => null,
    callService: () => Promise.resolve({ status: 200, body: null }),
  };
  const iso = (ms) => new Date(ms).toISOString();
  const sensor = (id, state, reportedMs) => ha.states.set(id, { entity_id: id, state, attributes: {}, last_updated: iso(reportedMs), last_reported: iso(reportedMs) });
  const tracker = (ms, lat = HOME.lat, lon = HOME.lon) => {
    const s = { entity_id: 'device_tracker.collar', state: 'home', attributes: { latitude: lat, longitude: lon, gps_accuracy: 20 }, last_updated: iso(ms), last_changed: iso(ms) };
    ha.states.set(s.entity_id, s);
    for (const fn of listeners) fn(s);
  };
  const dir = mkdtempSync(join(tmpdir(), 'casa-collar-')); dirs.push(dir);
  const people = new People(dir, ROSTER, ha, () => {});
  people.start();
  people.upsertPlace({ name: 'Home', lat: HOME.lat, lon: HOME.lon, radius_m: 100, icon: 'home' });
  const row = () => people.live().find((p) => p.key === 'miley');
  return { ha, people, sensor, tracker, row };
}

test('fresh: a collar whose sensors reported a minute ago is current at Home', () => {
  const r = rig(); const now = Date.now();
  r.sensor('sensor.collar_battery', '44', now - MIN);
  r.tracker(now - MIN);
  const m = r.row();
  assert.equal(m.stale, false); assert.equal(m.silent, false);
  assert.equal(m.state, 'home'); assert.equal(m.battery, 44);
  assert.ok(Math.abs(m.report_ms - (now - MIN)) < 1000);
});

test('position old: no device report for 3 h is stale (2 h fuse) but not yet silent, and not "held" at Home', () => {
  const r = rig(); const now = Date.now();
  r.sensor('sensor.collar_battery', '44', now - 3 * H);
  r.tracker(now - 3 * H);
  const m = r.row();
  assert.equal(m.stale, true); assert.equal(m.silent, false); assert.equal(m.held, false);
});

test('silent: 13 h with no device report is silent and no longer "home", even though HA keeps rewriting the tracker', () => {
  const r = rig(); const now = Date.now();
  r.sensor('sensor.collar_battery', '44', now - 13 * H);
  r.tracker(now - 13 * H);
  // The Tractive heartbeat: same position, new last_updated, sensors untouched.
  r.tracker(now - 30 * MIN);
  r.tracker(now - MIN);
  const m = r.row();
  assert.equal(m.silent, true); assert.equal(m.stale, true);
  assert.equal(m.state, 'unknown', 'not Home');
  assert.ok(Math.abs(m.last_ms - (now - 13 * H)) < 1000, 'last_ms is the real report, not the heartbeat');
  assert.equal(r.people.track('miley', now - 14 * H, now + MIN, 100).track.length, 1, 'heartbeats were not stored as fixes');
});

test('recovery: a real report (sensors move with the tracker) is stored and clears silent; a moved position is a fix even without sensors', () => {
  const r = rig(); const now = Date.now();
  r.sensor('sensor.collar_battery', '44', now - 13 * H);
  r.tracker(now - 13 * H);
  assert.equal(r.row().silent, true);
  r.sensor('sensor.collar_battery', '43', now - MIN);
  r.tracker(now - MIN);
  const m = r.row();
  assert.equal(m.silent, false); assert.equal(m.stale, false); assert.equal(m.battery, 43);
  assert.equal(m.state, 'home');
});

test('a collar with no sensors configured is judged as before (stored fixes), never marked silent by guesswork', () => {
  const r = rig(); const now = Date.now();
  r.ha.states.delete('sensor.collar_battery');
  r.tracker(now - 13 * H);
  const m = r.row();
  assert.equal(m.report_ms, null); assert.equal(m.silent, false);
});

test('power saving at Home: 3 h of device silence is NOT stale, state stays home, power_saving true', () => {
  const r = rig(); const now = Date.now();
  r.sensor('sensor.collar_battery', '100', now - 3 * H);
  r.sensor('binary_sensor.collar_power_saving', 'on', now - 3 * H);
  r.tracker(now - 3 * H);
  const m = r.row();
  assert.equal(m.power_saving, true); assert.equal(m.stale, false); assert.equal(m.silent, false); assert.equal(m.state, 'home');
});

test('power saving at Home still goes silent after 12 h (watchdog unchanged)', () => {
  const r = rig(); const now = Date.now();
  r.sensor('sensor.collar_battery', '100', now - 13 * H);
  r.sensor('binary_sensor.collar_power_saving', 'on', now - 13 * H);
  r.tracker(now - 13 * H);
  const m = r.row();
  assert.equal(m.silent, true); assert.equal(m.stale, true); assert.equal(m.state, 'unknown');
});

test('NEGATIVE: power saving OFF with 3 h old stamps is still stale', () => {
  const r = rig(); const now = Date.now();
  r.sensor('sensor.collar_battery', '100', now - 3 * H);
  r.sensor('binary_sensor.collar_power_saving', 'off', now - 3 * H);
  r.tracker(now - 3 * H);
  const m = r.row();
  assert.equal(m.power_saving, false); assert.equal(m.stale, true);
});

test('NEGATIVE: power saving ON but tracker not home is still stale', () => {
  const r = rig(); const now = Date.now();
  r.sensor('sensor.collar_battery', '100', now - 3 * H);
  r.sensor('binary_sensor.collar_power_saving', 'on', now - 3 * H);
  r.tracker(now - 3 * H, 41.9, -93.0);
  r.ha.states.get('device_tracker.collar').state = 'not_home';
  const m = r.row();
  assert.equal(m.power_saving, false); assert.equal(m.stale, true);
});
