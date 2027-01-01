/* Phone health (src/phone-health.ts, docs/heartbeat.md): health with every
   contact, the sparse check-in probe, the evidence-only "offline" judgement
   (shown, never pushed) and the location-off alert. Fake clock, fake APNs, fake People: nothing here needs a network. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';

const H = await import('../dist/phone-health.js');
const C = await import('../dist/collector.js');
const G = await import('../dist/glance.js');

const MIN = 60_000;
const HOUR = 60 * MIN;
// 2026-12-04 14:06 CST (20:06Z): Vida parks.
const T0 = Date.UTC(2026, 11, 4, 20, 6, 0);

const NEW_ENV = {
  heartbeat: 1, app_version: '1.0.2 (81)', authorization: 'always', precise: true,
  low_power: false, background_refresh: 'available', battery_level: 64, battery_state: 'unplugged',
  departure: true, departure_radius: 150, departure_lat: 43.39, departure_lon: -88.26,
  departure_armed_ts: Math.floor((T0 + 2 * MIN) / 1000), geofences: true, collector: 'casa:ios',
};
const OFF_ENV = () => ({ ...NEW_ENV, authorization: 'whenInUse' });
const OLD_ENV = { authorization: 'always', precise: true, battery_state: 'unplugged', departure: true, departure_radius: 150, collector: 'casa:ios' };

function rig(o = {}) {
  const clock = { t: T0 };
  const st = {
    paused: false, fix: T0, contact: T0, held: true,
    devices: o.devices ?? ['tok-v'], apns: o.apns ?? true,
    pushes: [], failNext: 0,
  };
  const people = {
    list: () => [
      { key: 'devon', name: 'Devon Swartz', visible_to: ['admin', 'member'], collector: 'casa' },
      { key: 'vida', name: 'Vida Wolff', visible_to: ['admin', 'member'], collector: 'casa' },
      { key: 'miley', name: 'Miley', visible_to: ['admin', 'member'], collector: null },
    ],
    isPaused: (k) => k === 'vida' && st.paused,
    lastContact: (k) => (k === 'vida' ? st.contact : clock.t),
    presence: (k) => (k === 'vida' ? (st.fix === null ? null : { fix_ts: st.fix, held: st.held }) : { fix_ts: clock.t, held: false }),
  };
  const push = {
    configured: () => st.apns,
    devicesFor: (u) => (u === 'vida' ? st.devices : ['tok-d']),
    async sendToUser(user, payload, opts) {
      st.pushes.push({ user, payload, opts, at: clock.t });
      if (st.failNext > 0) { st.failNext -= 1; return { sent: 0, failed: 1, pruned: 0, errors: ['APNs 500'] }; }
      return { sent: 1, failed: 0, pruned: 0, errors: [] };
    },
  };
  const quiet = { devon: o.quiet ?? null, vida: o.vidaQuiet ?? null };
  const ph = new H.PhoneHealth({
    dataDir: o.dir ?? mkdtempSync(join(tmpdir(), 'casa-phone-')),
    tz: 'America/Chicago', mode: o.mode ?? 'live', people, push,
    // The sparse-probe tests run without the keep-up (its own tests turn it on).
    cfg: { keepUpMs: 0, ...(o.cfg ?? {}) },
    viewers: () => [{ user: 'devon', role: 'admin', surfaceAllowed: true }, { user: 'vida', role: 'member', surfaceAllowed: true }],
    never: o.never, quietOf: (v) => quiet[v] ?? null,
    log: () => {}, now: () => clock.t,
  });
  const contact = (env = NEW_ENV, checkins = []) => { st.contact = clock.t; ph.noteContact('vida', env ? C.parseEnvelope(env) : null, checkins, clock.t); };
  const probes = () => st.pushes.filter((p) => p.payload?.casa?.kind === 'checkin');
  // Every push a person would see (a probe has no alert).
  const alerts = () => st.pushes.filter((p) => p.payload?.aps?.alert);
  return { ph, st, clock, contact, probes, alerts, quiet };
}

/* A phone that reports location is not Always, long enough ago that its fix is old. */
const turnOff = (r) => { r.contact(OFF_ENV()); r.clock.t += 50 * MIN; };

/* Run the loop minute by minute up to `untilMs`. */
async function run(r, untilMs, step = MIN) {
  while (r.clock.t < untilMs) { r.clock.t += step; await r.ph.tick(); }
}

test('collector: new health keys are parsed, departure coords are read but not kept, old builds are all-null', () => {
  const e = C.parseEnvelope(NEW_ENV);
  assert.equal(e.heartbeat, 1);
  assert.equal(e.app_version, '1.0.2 (81)');
  assert.equal(e.low_power, false);
  assert.equal(e.background_refresh, 'available');
  assert.equal(e.battery_level, 64);
  assert.equal(e.geofences, true);
  assert.equal(e.departure_armed_ms, (T0 + 2 * MIN));
  assert.deepEqual(e.unknown_keys, []);
  assert.equal('departure_lat' in e, false);
  const old = C.parseEnvelope(OLD_ENV);
  assert.equal(old.heartbeat, null);
  assert.equal(old.low_power, null);
  assert.equal(C.parseEnvelope({ battery_level: 140 }).battery_level, null);
  const ev = C.parseEvents([{ id: 'c1', ts: Math.floor(T0 / 1000), kind: 'checkin', reason: 'push', ref: 'abc' }], T0, 5 * MIN, 7 * 24 * HOUR);
  assert.equal(ev.events[0].ref, 'abc');
  assert.deepEqual(ev.events[0].unknown_keys, []);
});

test('resting phone: normal, a probe only after 3 h, answered → still normal, no alert', async () => {
  const r = rig();
  r.contact();
  await run(r, T0 + 3 * HOUR - MIN);
  assert.equal(r.probes().length, 0, 'no probe inside 3 h of silence while resting');
  assert.equal(r.ph.judgement('vida').state, 'resting');
  assert.equal(r.ph.connection('vida').offline, false);
  await run(r, T0 + 3 * HOUR + MIN);
  assert.equal(r.probes().length, 1);
  const p = r.probes()[0];
  assert.deepEqual(p.opts, { pushType: 'background', priority: 5 });
  assert.equal(p.payload.aps['content-available'], 1);
  assert.equal(p.payload.aps.alert, undefined, 'silent: no alert, no sound');
  // The phone answers with a check-in carrying the ref.
  r.clock.t += 20_000;
  r.contact(NEW_ENV, [{ ref: p.payload.casa.ref }]);
  const j = r.ph.judgement('vida');
  assert.equal(j.state, 'resting');
  assert.equal(r.ph.probeOf('vida').pending, 0);
  assert.equal(r.ph.probeOf('vida').last_checkin_ms, r.clock.t);
  await run(r, T0 + 5 * HOUR);
  assert.equal(r.probes().length, 1, 'silence counts from the answer');
  assert.equal(r.alerts().length, 0);
});

test('unanswered probes: offline only after 12 h of silence as well; backs off; shown, never pushed, nor is "back"', async () => {
  const r = rig();
  r.contact();
  await run(r, T0 + 6 * HOUR + 5 * MIN);
  assert.equal(r.probes().length, 2, 'probes at 3 h and 6 h');
  await run(r, T0 + 12 * HOUR - 5 * MIN, 5 * MIN);
  assert.equal(r.ph.judgement('vida').state, 'resting', 'two unanswered probes are not proof');
  assert.ok(r.ph.judgement('vida').reasons.includes('2 check-in probes unanswered'), 'but health says so');
  assert.equal(r.ph.connection('vida').offline, false);
  assert.equal(r.alerts().length, 0);
  await run(r, T0 + 12 * HOUR + 1 * MIN);
  const j = r.ph.judgement('vida');
  assert.equal(j.state, 'offline');
  assert.equal(j.since_ms, T0);
  const c = r.ph.connection('vida');
  assert.deepEqual(c, { offline: true, line: "Vida's phone is offline since yesterday at 2:06 PM", since_ms: T0 });
  assert.equal(r.alerts().length, 0);
  await run(r, T0 + 30 * HOUR, 5 * MIN);
  const times = r.probes().map((p) => Math.round((p.at - T0) / HOUR));
  assert.deepEqual(times, [3, 6, 12, 24], 'backoff 3, 3, 6, 12 h (capped)');
  // Back.
  r.contact();
  await r.ph.tick();
  await run(r, r.clock.t + 10 * MIN);
  assert.equal(r.ph.connection('vida').offline, false);
  assert.equal(r.alerts().length, 0);
});

test('long silence (12 h, 24 h, 48 h) pushes nothing to anybody, held or not, while status says offline; location off still pushes', async () => {
  for (const held of [true, false]) {
    for (const h of [12, 24, 48]) {
      const r = rig();
      r.st.held = held;
      r.contact();
      await run(r, T0 + h * HOUR + 5 * MIN, 5 * MIN);
      assert.equal(r.ph.judgement('vida').state, 'offline', `${h} h held=${held}`);
      assert.deepEqual(r.ph.connection('vida'), { offline: true, line: r.ph.connection('vida').line, since_ms: T0 });
      assert.match(r.ph.connection('vida').line, /^Vida's phone is offline since /);
      assert.ok(r.probes().length >= 2, 'the silent check-ins still go');
      assert.ok(r.probes().every((p) => p.opts.pushType === 'background'));
      assert.deepEqual(r.alerts(), [], `${h} h: nobody is told`);
      assert.equal(r.st.pushes.length, r.probes().length, 'nothing but check-ins went out');
      // Positive control, same rig and loop: a different cause still sends.
      r.contact(OFF_ENV());
      r.clock.t += 50 * MIN;
      await r.ph.tick();
      assert.deepEqual(r.alerts().map((p) => [p.user, p.payload.aps.alert.title]), [['devon', "Vida's location is turned off."]]);
    }
  }
  // A build that cannot answer probes, and one that never sent health: nothing either.
  for (const env of [OLD_ENV, null]) {
    const r = rig();
    r.contact(env);
    await run(r, T0 + 48 * HOUR, 10 * MIN);
    assert.deepEqual(r.st.pushes, []);
  }
});

test('what the removed silence alert left in the database is kept and never pushed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'casa-phone-'));
  rig({ dir }).ph.stop();
  const db = new Database(join(dir, 'casa.db'));
  db.exec('CREATE TABLE phone_silent_told (person TEXT PRIMARY KEY, silence_ms INTEGER NOT NULL, told_ms INTEGER NOT NULL)');
  db.prepare("INSERT INTO phone_silent_told VALUES ('vida',1,2)").run();
  // Told "hasn't heard from" before the change; the phone comes back after it.
  db.prepare("INSERT INTO phone_offline_fired VALUES ('vida',?,'devon',1,?)").run(`off-${T0}`, T0);
  const r = rig({ dir });
  r.contact();
  await r.ph.tick();
  assert.deepEqual(r.alerts(), [], 'no "back online" for a silence');
  assert.equal(db.prepare('SELECT sent FROM phone_offline_fired').get().sent, 2, 'settled');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM phone_silent_told').get().n, 1, 'left alone');
  db.close();
});

test('the week that kept alerting (Dec 2026): silences of 2-10 h, answered late, push nothing at all', async () => {
  for (const held of [false, true]) {
    const r = rig();
    r.st.held = held;
    r.contact();
    for (const h of [2.2, 3.5, 5, 7.4, 8.2, 10.1, 2.5, 11.9]) {
      await run(r, r.clock.t + h * HOUR, 5 * MIN);
      assert.equal(r.ph.connection('vida').offline, false, `${h} h`);
      r.contact();
      await r.ph.tick();
    }
    assert.ok(r.probes().length > 8, 'the check-ins did go out, and went unanswered');
    assert.equal(r.alerts().length, 0, 'no offline, no back online');
  }
});

test('not held (unsaved stop, no geofence): first probe after 1 h, offline at 12 h', async () => {
  const r = rig();
  r.st.held = false;
  r.contact();
  await run(r, T0 + 2 * HOUR + 15 * MIN);
  assert.deepEqual(r.probes().map((p) => Math.round((p.at - T0) / MIN)), [60, 120]);
  assert.equal(r.ph.judgement('vida').state, 'quiet');
  await run(r, T0 + 12 * HOUR + 5 * MIN, 5 * MIN);
  assert.equal(r.ph.judgement('vida').state, 'offline');
  assert.equal(r.alerts().length, 0);
});

test('Low Power Mode / background refresh off at the last report: two more unanswered probes needed', async () => {
  for (const env of [{ ...NEW_ENV, low_power: true }, { ...NEW_ENV, background_refresh: 'denied' }]) {
    const r = rig();
    r.contact(env);
    await run(r, T0 + 12 * HOUR + 15 * MIN, 5 * MIN);
    assert.equal(r.probes().length, 3);
    assert.equal(r.ph.judgement('vida').state, 'resting', 'not yet: probes may be withheld');
    await run(r, T0 + 24 * HOUR + 15 * MIN, 5 * MIN);
    assert.equal(r.probes().length, 4);
    assert.equal(r.ph.judgement('vida').state, 'offline');
  }
});

test('paused: never probed, never offline, never alerted; a pause during an episode settles silently', async () => {
  const r = rig();
  r.contact();
  r.st.paused = true;
  await run(r, T0 + 20 * HOUR, 5 * MIN);
  assert.equal(r.probes().length, 0);
  assert.equal(r.ph.judgement('vida').state, 'paused');
  assert.equal(r.alerts().length, 0);
  // Location-off episode, then she pauses: no "back online".
  r.st.paused = false;
  turnOff(r);
  await r.ph.tick();
  assert.equal(r.alerts().length, 1);
  r.st.paused = true;
  await r.ph.tick();
  assert.equal(r.alerts().length, 1, 'pause is not "back"');
});

test('old build (no heartbeat): never probed, never offline, health says app needs update', async () => {
  const r = rig();
  r.contact(OLD_ENV);
  await run(r, T0 + 13 * HOUR, 10 * MIN);
  assert.equal(r.probes().length, 0);
  const j = r.ph.judgement('vida');
  assert.equal(j.state, 'unknown');
  assert.equal(j.needs_update, true);
  assert.ok(j.reasons.some((x) => /app needs update/.test(x)));
  assert.equal(r.ph.connection('vida').offline, false);
  assert.equal(r.alerts().length, 0);
  // No envelope at all (HA path / never posted) is the same.
  const r2 = rig();
  r2.contact(null);
  assert.equal(r2.ph.judgement('vida').needs_update, true);
});

test('APNs not configured / no device: no probes, never offline, health says why', async () => {
  for (const o of [{ apns: false }, { devices: [] }]) {
    const r = rig(o);
    r.contact();
    await run(r, T0 + 13 * HOUR, 10 * MIN);
    assert.equal(r.probes().length, 0);
    const j = r.ph.judgement('vida');
    assert.equal(j.offline, false);
    assert.ok(j.reasons.some((x) => /probe not possible/.test(x)), JSON.stringify(j.reasons));
  }
});

test('a failed probe send is not evidence', async () => {
  const r = rig();
  r.st.failNext = 100;
  r.contact();
  await run(r, T0 + 10 * HOUR, 10 * MIN);
  assert.ok(r.probes().length >= 1);
  assert.equal(r.ph.probeOf('vida').pending, 0);
  assert.equal(r.ph.judgement('vida').offline, false);
  assert.match(r.ph.probeOf('vida').last_error, /APNs 500/);
});

test('location permission not Always: offline as "location is turned off", stable episode, but a fresh fix is still live', async () => {
  const r = rig();
  r.contact({ ...NEW_ENV, authorization: 'whenInUse' });
  assert.equal(r.ph.judgement('vida').state, 'live', 'fresh fix (app open) wins');
  r.clock.t += 50 * MIN;
  r.contact({ ...NEW_ENV, authorization: 'whenInUse' }); // later report, same run
  const j = r.ph.judgement('vida');
  assert.equal(j.state, 'location_off');
  assert.equal(j.since_ms, T0, 'dates from the first bad report');
  assert.equal(r.ph.connection('vida').line, "Vida's location is turned off");
  await r.ph.tick();
  r.clock.t += 5 * MIN;
  r.contact({ ...NEW_ENV, authorization: 'whenInUse' });
  await r.ph.tick();
  assert.equal(r.alerts().length, 1, 'once, not once per contact');
  assert.equal(r.alerts()[0].payload.aps.alert.title, "Vida's location is turned off.");
  assert.equal(r.probes().length, 0, 'no probe when the cause is already known');
  r.contact(NEW_ENV);
  await r.ph.tick();
  assert.equal(r.alerts().at(-1).payload.aps.alert.title, "Vida's phone is back online");
});

test('quiet hours DEFER the location-off alert; it is sent when they end if still true', async () => {
  // 23:00–07:00 Chicago. Reported at 23:06 local.
  const r = rig({ quiet: { start: '23:00', end: '07:00' } });
  r.clock.t = T0 + 9 * HOUR;
  turnOff(r);
  await run(r, Date.UTC(2026, 11, 5, 12, 55), 5 * MIN); // 06:55 CST
  assert.equal(r.ph.judgement('vida').state, 'location_off');
  assert.equal(r.alerts().length, 0, 'deferred in quiet hours');
  await run(r, Date.UTC(2026, 11, 5, 13, 5), 5 * MIN); // 07:05 CST
  assert.equal(r.alerts().length, 1);
});

test('the alert switch is per viewer, default on; turning it off stops it', async () => {
  const r = rig();
  assert.equal(r.ph.alertOn('devon', 'vida'), true);
  r.ph.setAlert('devon', 'vida', false);
  assert.equal(r.ph.alertOn('devon', 'vida'), false);
  turnOff(r);
  await r.ph.tick();
  assert.equal(r.ph.judgement('vida').state, 'location_off');
  assert.equal(r.alerts().length, 0);
});

test('a user on the never list gets nothing about any phone, their own included, whatever the switches say; owed "back online" too', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'casa-phone-'));
  const never = new Set(['vida']);
  // About their own phone: Devon is still told, Vida is not.
  const r = rig({ never });
  r.ph.setAlert('vida', 'vida', true); r.ph.setAlert('vida', 'devon', true);
  assert.equal(r.ph.alertOn('vida', 'devon'), false);
  assert.equal(r.ph.alertOn('devon', 'vida'), true);
  turnOff(r); await r.ph.tick();
  r.contact(); await r.ph.tick();
  assert.equal(r.alerts().length, 2, 'Devon: location off, then back');
  assert.ok(r.alerts().every((p) => p.user === 'devon'));
  // Told before the setting existed, back after it: settled without a push.
  const db = new Database(join(dir, 'casa.db'));
  const o = rig({ dir, never });
  db.prepare("INSERT INTO phone_offline_fired VALUES ('devon','loc-1','vida',1,?)").run(T0);
  o.contact(); await o.ph.tick();
  assert.equal(o.alerts().length, 0);
  assert.equal(db.prepare('SELECT sent FROM phone_offline_fired').get().sent, 2);
  // The same owed row without the setting IS sent: the control.
  db.prepare('UPDATE phone_offline_fired SET sent=1').run(); db.close(); o.ph.stop();
  const c = rig({ dir });
  c.contact(); await c.ph.tick();
  assert.deepEqual(c.alerts().map((p) => [p.user, p.payload.aps.alert.title]), [['vida', "Devon's phone is back online"]]);
});

test('dry-run mode logs instead of sending alerts (probes still go)', async () => {
  const r = rig({ mode: 'dry-run' });
  r.contact();
  await run(r, T0 + 13 * HOUR, 5 * MIN);
  assert.equal(r.ph.counts.alerts_would_send, 0, 'silence is not even a dry-run alert');
  assert.ok(r.probes().length >= 2);
  turnOff(r);
  await r.ph.tick();
  assert.equal(r.alerts().length, 0);
  assert.equal(r.ph.counts.alerts_would_send, 1);
});

test('on-demand probe (Map opened): after 30 min silence, rate limited, never counts towards offline', async () => {
  const r = rig();
  r.contact();
  r.clock.t += 20 * MIN;
  assert.equal(await r.ph.demand('vida'), false, 'too soon');
  r.clock.t += 15 * MIN;
  assert.equal(await r.ph.demand('vida'), true);
  assert.equal(await r.ph.demand('vida'), false, 'one per 30 min');
  r.clock.t += 31 * MIN;
  assert.equal(await r.ph.demand('vida'), true);
  assert.equal(r.ph.probeOf('vida').pending, 0);
  r.clock.t += 20 * MIN;
  assert.equal(r.ph.judgement('vida').offline, false);
  // Old build: never.
  const o = rig();
  o.contact(OLD_ENV);
  o.clock.t += 2 * HOUR;
  assert.equal(await o.ph.demand('vida'), false);
});

test('daily probe cap', async () => {
  const r = rig();
  r.contact();
  for (let k = 0; k < 30; k++) { r.clock.t += 31 * MIN; await r.ph.demand('vida'); }
  assert.ok(r.probes().filter((p) => p.at > r.clock.t - 24 * HOUR).length <= H.PHONE_HEALTH_DEFAULTS.probeDayMax);
});

test('restart: health and probe state survive (same database)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'casa-phone-'));
  const r = rig({ dir });
  r.contact();
  await run(r, T0 + 12 * HOUR + 15 * MIN, 5 * MIN);
  assert.equal(r.ph.judgement('vida').state, 'offline');
  r.ph.stop();
  const r2 = rig({ dir });
  r2.clock.t = r.clock.t; r2.st.contact = r.st.contact; r2.st.fix = r.st.fix;
  assert.equal(r2.ph.judgement('vida').state, 'offline');
  assert.equal(r2.ph.healthOf('vida').app_version, '1.0.2 (81)');
  await r2.ph.tick();
  assert.equal(r2.alerts().length, 0);
  turnOff(r2);
  await r2.ph.tick();
  assert.equal(r2.alerts().length, 1);
  r2.ph.stop();
  const r3 = rig({ dir });
  r3.clock.t = r2.clock.t; r3.st.contact = r2.st.contact; r3.st.fix = r2.st.fix;
  await r3.ph.tick();
  assert.equal(r3.alerts().length, 0, 'already told before the restart');
});

test('HA-path members are n/a; health() lists casa members with technical detail', () => {
  const r = rig();
  r.contact({ ...NEW_ENV, low_power: true, background_refresh: 'denied', precise: false });
  assert.equal(r.ph.judgement('miley').state, 'n/a');
  const h = r.ph.health();
  const v = h.people.find((p) => p.person === 'vida');
  assert.equal(v.state, 'live');
  assert.equal(v.health.low_power, true);
  assert.ok(v.reasons.some((x) => /Low Power/.test(x)));
  assert.ok(v.reasons.some((x) => /background app refresh is denied/.test(x)));
  assert.ok(v.reasons.some((x) => /precise/.test(x)));
  assert.equal(h.people.some((p) => p.person === 'miley'), false);
  // None of it reaches the user-facing connection.
  assert.deepEqual(r.ph.connection('vida'), { offline: false, line: null, since_ms: null });
});

test('judge(): the pure precedence', () => {
  const base = {
    now: T0 + 13 * HOUR, casa: true, paused: false, last_fix_ms: T0, last_contact_ms: T0, held: true,
    health: { at_ms: T0, heartbeat: 1, authorization: 'always' },
    probe: { pending: 0, last_sched_ms: null, day: [] }, probe_blocked: null, cfg: H.PHONE_HEALTH_DEFAULTS,
  };
  assert.equal(H.judge(base).state, 'resting');
  assert.equal(H.judge({ ...base, held: false }).state, 'quiet');
  assert.equal(H.judge({ ...base, casa: false }).state, 'n/a');
  assert.equal(H.judge({ ...base, last_fix_ms: base.now - MIN }).state, 'live');
  assert.equal(H.judge({ ...base, probe: { pending: 2, last_sched_ms: base.now - 11 * MIN, day: [] } }).state, 'offline');
  for (const held of [true, false]) assert.equal(H.judge({ ...base, held, now: T0 + 12 * HOUR - 1, probe: { pending: 4, last_sched_ms: T0 + 8 * HOUR, day: [] } }).offline, false, 'not before 12 h');
  assert.equal(H.judge({ ...base, last_contact_ms: base.now - HOUR, probe: { pending: 2, last_sched_ms: base.now - 11 * MIN, day: [] } }).offline, false);
  assert.equal(H.judge({ ...base, probe: { pending: 1, last_sched_ms: base.now - 11 * MIN, day: [] } }).state, 'resting');
  assert.equal(H.judge({ ...base, health: { ...base.health, heartbeat: null }, probe: { pending: 5, last_sched_ms: 0, day: [] } }).state, 'unknown');
  assert.equal(H.judge({ ...base, paused: true, health: { ...base.health, authorization: 'denied' } }).state, 'paused');
  assert.equal(H.offlineLine('Vida', { offline: false }, () => ''), null);
});

test('glance: an offline phone reads as the one plain line, never for yourself or when paused', () => {
  const clock = (ms) => new Date(ms).toISOString().slice(11, 16);
  const x = { key: 'vida', name: 'Vida Wolff', kind: 'person', state: 'away', place_id: null, place_name: null, since_ms: T0, last_ms: T0, battery: 60, stale: false, held: true, gap: false, paused: null };
  const off = G.glanceItem(x, { isMe: false, now: T0 + 7 * HOUR, clock, eta: null, offline: "Vida's phone is offline since 2:06 PM" });
  assert.equal(off.line, "Vida's phone is offline since 2:06 PM");
  assert.equal(off.state, 'offline');
  assert.equal(off.stale, true);
  assert.equal(off.say_where, "Vida's phone is offline since 2:06 PM.");
  const normal = G.glanceItem(x, { isMe: false, now: T0 + 7 * HOUR, clock, eta: null });
  assert.notEqual(normal.state, 'offline');
  assert.equal(G.glanceItem(x, { isMe: true, now: T0, clock, eta: null, offline: 'x' }).state, 'away');
  assert.equal(G.glanceItem({ ...x, paused: { until_ms: null } }, { isMe: false, now: T0, clock, eta: null, offline: 'x' }).state, 'paused');
});
