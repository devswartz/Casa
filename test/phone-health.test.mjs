/* Phone health (src/phone-health.ts, docs/heartbeat.md): health with every
   contact, the sparse check-in probe, the evidence-only "offline" judgement and
   its alert. Fake clock, fake APNs, fake People: nothing here needs a network. */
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
  // The viewer alerts ("Vida's phone has gone offline") vs the person's own
  // "Casa hasn't heard from your phone" push (kind phone_silent).
  const alerts = () => st.pushes.filter((p) => p.payload?.aps?.alert && p.payload?.casa?.kind !== 'phone_silent');
  const selfs = () => st.pushes.filter((p) => p.payload?.casa?.kind === 'phone_silent');
  return { ph, st, clock, contact, probes, alerts, selfs, quiet };
}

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

test('unanswered probes: offline only after 12 h of silence as well; backs off; alert once; back online once', async () => {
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
  const a = r.alerts();
  assert.equal(a.length, 1, 'Devon told once; Vida never told about herself');
  assert.equal(a[0].user, 'devon');
  assert.equal(a[0].payload.aps.alert.title, "Casa hasn't heard from Vida's phone since yesterday at 2:06 PM.");
  await run(r, T0 + 30 * HOUR, 5 * MIN);
  assert.equal(r.alerts().length, 1, 'once per episode');
  const times = r.probes().map((p) => Math.round((p.at - T0) / HOUR));
  assert.deepEqual(times, [3, 6, 12, 24], 'backoff 3, 3, 6, 12 h (capped)');
  // Back.
  r.contact();
  await r.ph.tick();
  const b = r.alerts();
  assert.equal(b.length, 2);
  assert.equal(b[1].payload.aps.alert.title, "Vida's phone is back online");
  await run(r, r.clock.t + 10 * MIN);
  assert.equal(r.alerts().length, 2, 'back said once');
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
    assert.equal(r.selfs().length, 0);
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
  assert.equal(r.alerts().length, 1);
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
  // Offline episode, then she pauses: no "back online".
  r.st.paused = false;
  r.st.contact = r.clock.t; r.st.fix = r.clock.t;
  const start = r.clock.t;
  await run(r, start + 12 * HOUR + 15 * MIN, 5 * MIN);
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
  // ...but Vida herself IS told her phone went silent (the 2026-12-05 gap):
  // silence alone, no probes needed.
  assert.equal(r.selfs().length, 1);
  assert.equal(r.selfs()[0].user, 'vida');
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

test('quiet hours DEFER the offline alert; it is sent when they end if still true', async () => {
  // 23:00–07:00 Chicago. Park at 14:06 local → offline at 02:06 local.
  const r = rig({ quiet: { start: '23:00', end: '07:00' } });
  r.contact();
  await run(r, T0 + 13 * HOUR, 5 * MIN); // 03:06 CST
  assert.equal(r.ph.judgement('vida').state, 'offline');
  assert.equal(r.alerts().length, 0, 'deferred in quiet hours');
  await run(r, Date.UTC(2026, 11, 5, 13, 5), 5 * MIN); // 07:05 CST
  assert.equal(r.alerts().length, 1);
});

test('the alert switch is per viewer, default on; turning it off stops it', async () => {
  const r = rig();
  assert.equal(r.ph.alertOn('devon', 'vida'), true);
  r.ph.setAlert('devon', 'vida', false);
  assert.equal(r.ph.alertOn('devon', 'vida'), false);
  r.contact();
  await run(r, T0 + 13 * HOUR, 5 * MIN);
  assert.equal(r.ph.judgement('vida').state, 'offline');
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
  r.contact();
  await run(r, T0 + 40 * HOUR, 5 * MIN);
  r.contact(); await r.ph.tick();
  assert.equal(r.alerts().length, 2, 'Devon: offline, then back');
  assert.ok([...r.alerts(), ...r.selfs()].every((p) => p.user === 'devon'));
  assert.ok(r.probes().some((p) => p.user === 'vida'), 'the silent check-ins still go');
  // Told before the setting existed, back after it: settled without a push.
  const db = new Database(join(dir, 'casa.db'));
  const o = rig({ dir, never });
  db.prepare("INSERT INTO phone_offline_fired VALUES ('devon','off-1','vida',1,?)").run(T0);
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
  assert.equal(r.alerts().length, 0);
  assert.equal(r.ph.counts.alerts_would_send, 2, 'to Devon, and to Vida about their own phone');
  assert.ok(r.probes().length >= 2);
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
  assert.equal(r2.alerts().length, 0, 'already told before the restart');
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

/* ---- "Casa hasn't heard from your phone": told to the person themself ----
   (2026-12-07, docs/investigations/devon-ha-tracker-unavailable-2026-12-07.md) */

test('self silent: one push to the person after 12 h, held or not; once per silence', async () => {
  for (const held of [false, true]) {
    const r = rig();
    r.st.held = held;
    r.contact(OLD_ENV); // the build that wedged on Dec 5 sent no heartbeat
    await run(r, T0 + 12 * HOUR - 5 * MIN, 5 * MIN);
    assert.equal(r.selfs().length, 0, 'not before 12 h');
    await run(r, T0 + 12 * HOUR + 5 * MIN);
    assert.equal(r.selfs().length, 1);
    const s = r.selfs()[0];
    assert.equal(s.user, 'vida', 'the owner of the phone, who can fix it');
    assert.equal(s.payload.aps.alert.title, "Casa hasn't heard from your phone since yesterday at 2:06 PM. Open CasaHub to fix it.");
    assert.equal(s.payload.casa_url, 'casa://map');
    await run(r, T0 + 80 * HOUR, 10 * MIN);
    assert.equal(r.selfs().length, 1, 'once, no reminders');
    assert.equal(r.ph.health().people.find((p) => p.person === 'vida').self_told_ms, s.at);
    // Heard from: the silence is over; a new silence starts a new count.
    r.contact(OLD_ENV);
    const back = r.clock.t;
    await run(r, back + 12 * HOUR - 5 * MIN, 5 * MIN);
    assert.equal(r.selfs().length, 1);
    await run(r, back + 12 * HOUR + 5 * MIN);
    assert.equal(r.selfs().length, 2, 'a new silence is told again');
  }
});

test('self silent: paused, quiet hours, mode off/dry-run, own switch off, never-set-up, failed push', async () => {
  // Paused: chose silence.
  let r = rig(); r.st.held = false; r.contact(); r.st.paused = true;
  await run(r, T0 + 14 * HOUR, 5 * MIN);
  assert.equal(r.selfs().length, 0);
  // Quiet hours defer, then tell once they end (still silent).
  r = rig({ vidaQuiet: { start: '23:00', end: '07:00' } }); r.st.held = false; r.contact();
  await run(r, T0 + 16 * HOUR, 5 * MIN); // 06:06 CST
  assert.equal(r.selfs().length, 0);
  await run(r, T0 + 17 * HOUR, 5 * MIN); // past 07:00 CST
  assert.equal(r.selfs().length, 1);
  // Mode off / dry-run: nothing sent.
  for (const mode of ['off', 'dry-run']) {
    r = rig({ mode }); r.st.held = false; r.contact();
    await run(r, T0 + 14 * HOUR, 5 * MIN);
    assert.equal(r.selfs().length, 0, mode);
  }
  // Their own switch for themselves.
  r = rig(); r.st.held = false; r.contact(); r.ph.setAlert('vida', 'vida', false);
  await run(r, T0 + 14 * HOUR, 5 * MIN);
  assert.equal(r.selfs().length, 0);
  // Never heard from at all: nothing went silent.
  r = rig(); r.st.held = false; r.st.contact = null; r.st.fix = null;
  await run(r, T0 + 14 * HOUR, 5 * MIN);
  assert.equal(r.selfs().length, 0);
  // A failed send is visible and not retried every minute.
  r = rig(); r.st.held = false; r.contact();
  await run(r, T0 + 12 * HOUR - 2 * MIN, MIN);
  r.st.failNext = 2; // the one to Devon, then the one to Vida
  await run(r, T0 + 14 * HOUR);
  assert.equal(r.selfs().length, 1);
  assert.match(r.ph.health().last_error, /vida \(self\): APNs 500/);
});

test('selfSilentDue(): the pure rule', () => {
  const cfg = H.PHONE_HEALTH_DEFAULTS;
  assert.equal(H.SILENT_MS, 12 * HOUR);
  const b = { now: T0 + 12 * HOUR, casa: true, paused: false, last_contact_ms: T0, last_fix_ms: T0, cfg };
  assert.equal(H.selfSilentDue(b), true);
  assert.equal(H.selfSilentDue({ ...b, now: b.now - 1 }), false);
  assert.equal(H.selfSilentDue({ ...b, last_contact_ms: T0 + HOUR }), false);
  assert.equal(H.selfSilentDue({ ...b, casa: false }), false);
  assert.equal(H.selfSilentDue({ ...b, paused: true }), false);
  assert.equal(H.selfSilentDue({ ...b, last_contact_ms: null, last_fix_ms: null }), false);
});
