/* Keeping a parked phone current (src/phone-health.ts KEEP_UP_MS, Devon
   2026-12-11: "I can't have location appearing as stale." / "It needs to keep
   up."). While someone is held at a place Casa asks for a check-in every
   20 min; an answer while held from a phone that vouches for its geofences is
   a CONFIRMATION ("Still there at 9:40 AM"). Real faults still show: a phone
   that stops answering goes stale / offline exactly as before. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const H = await import('../dist/phone-health.js');
const C = await import('../dist/collector.js');
const { People, HELD_MAX_MS } = await import('../dist/people.js');
const M = await import('../web/assets/map-view.js');

const MIN = 60_000;
const HOUR = 60 * MIN;
const T0 = Date.UTC(2026, 11, 10, 1, 0, 0); // Vida parks at Wolffs, evening

const ENV = {
  heartbeat: 1, app_version: '1.0.2 (103)', authorization: 'always', precise: true,
  low_power: false, background_refresh: 'available', battery_level: 75, battery_state: 'unplugged',
  departure: true, departure_radius: 150, departure_armed_ts: Math.floor(T0 / 1000), geofences: true, collector: 'casa:ios',
};

function rig(o = {}) {
  const clock = { t: T0 };
  const st = { paused: false, fix: T0, contact: T0, held: true, devices: ['tok-v'], pushes: [], answer: o.answer ?? false, env: o.env ?? ENV };
  const people = {
    list: () => [{ key: 'vida', name: 'Vida Wolff', visible_to: ['admin', 'member'], collector: 'casa' }],
    isPaused: () => st.paused,
    lastContact: () => st.contact,
    presence: () => (st.fix === null ? null : { fix_ts: st.fix, held: st.held }),
  };
  let ph;
  const contact = (env = st.env, checkins = []) => { st.contact = clock.t; ph.noteContact('vida', env ? C.parseEnvelope(env) : null, checkins, clock.t); };
  const push = {
    configured: () => true,
    devicesFor: () => st.devices,
    async sendToUser(user, payload, opts) {
      st.pushes.push({ user, payload, opts, at: clock.t });
      // A phone that answers: its check-in arrives a minute later (run()).
      if (st.answer && payload?.casa?.kind === 'checkin') st.owed = payload.casa.ref;
      return { sent: 1, failed: 0, pruned: 0, errors: [] };
    },
  };
  ph = new H.PhoneHealth({
    dataDir: o.dir ?? mkdtempSync(join(tmpdir(), 'casa-keep-')),
    tz: 'America/Chicago', mode: 'live', people, push,
    viewers: () => [{ user: 'devon', role: 'admin', surfaceAllowed: true }],
    quietOf: () => null, log: () => {}, now: () => clock.t, cfg: o.cfg,
  });
  const keeps = () => st.pushes.filter((p) => p.payload?.casa?.kind === 'checkin' && String(p.payload.casa.ref).startsWith('k-'));
  const sched = () => st.pushes.filter((p) => p.payload?.casa?.kind === 'checkin' && !String(p.payload.casa.ref).startsWith('k-'));
  const alerts = () => st.pushes.filter((p) => p.payload?.aps?.alert);
  const answer = () => { if (st.owed && st.answer) { const ref = st.owed; st.owed = null; contact(st.env, [{ ref }]); } };
  return { ph, st, clock, contact, keeps, sched, alerts, answer };
}

async function run(r, untilMs, step = MIN) {
  while (r.clock.t < untilMs) { r.clock.t += step; r.answer(); await r.ph.tick(); }
}

test('a held phone that answers is asked every 20 min, confirmed each time, never probed for offline, never offline', async () => {
  const r = rig({ answer: true });
  r.contact();
  await run(r, T0 + 14 * HOUR);
  const keeps = r.keeps();
  assert.ok(keeps.length >= 40 && keeps.length <= 43, `about three an hour over 14 h, got ${keeps.length}`);
  for (let k = 1; k < keeps.length; k++) assert.ok(keeps[k].at - keeps[k - 1].at >= 20 * MIN, 'never closer than the cadence');
  assert.ok(keeps.every((p) => p.opts?.pushType === 'background' && p.opts?.priority === 5), 'the same silent push as the probe');
  assert.equal(r.sched().length, 0, 'the sparse liveness probe never fires: the phone is never silent');
  const j = r.ph.judgement('vida');
  assert.equal(j.state, 'resting');
  assert.equal(j.offline, false);
  assert.equal(r.alerts().length, 0);
  const c = r.ph.confirmedAt('vida');
  assert.ok(c !== null && r.clock.t - c <= 20 * MIN, 'confirmed within the last 20 min, 14 h after the last fix');
  const h = r.ph.health().people[0];
  assert.equal(h.confirmed_ms, c);
  assert.equal(h.probe.keep_pending, 0);
});

test('unanswered keep-ups are NOT evidence: two then they stop; the sparse probe still decides offline on its usual clock', async () => {
  const r = rig({ answer: false });
  r.contact();
  await run(r, T0 + 2 * HOUR + 59 * MIN);
  assert.deepEqual(r.keeps().map((p) => (p.at - T0) / MIN), [20, 40], 'two keep-ups, then nothing until the phone is heard from');
  assert.equal(r.ph.judgement('vida').offline, false, 'unanswered keep-ups never make anyone offline');
  assert.equal(r.ph.probeOf('vida').pending, 0, 'keep-ups are not pending probes');
  // The sparse probe takes over exactly as before: 3 h, then 3 h more, + grace.
  await run(r, T0 + 6 * HOUR + 9 * MIN);
  assert.equal(r.sched().length, 2);
  assert.equal(r.ph.judgement('vida').offline, false, 'still inside the answer grace');
  await run(r, T0 + 6 * HOUR + 11 * MIN);
  const j = r.ph.judgement('vida');
  assert.equal(j.offline, true, 'a phone that stopped answering is shown offline: the fault stays visible');
  assert.equal(j.since_ms, T0);
  // Heard from again: keep-ups resume, confirmation is fresh.
  r.contact();
  assert.equal(r.ph.judgement('vida').offline, false);
  assert.equal(r.ph.confirmedAt('vida'), r.clock.t);
  r.st.answer = true;
  await run(r, r.clock.t + 21 * MIN);
  assert.equal(r.keeps().length, 3);
});

test('power saving slows keep-ups to hourly: Low Power Mode, background refresh off, battery ≤ 20 % not charging', async () => {
  for (const env of [{ ...ENV, low_power: true }, { ...ENV, background_refresh: 'denied' }, { ...ENV, battery_level: 15 }]) {
    const r = rig({ answer: true, env });
    r.contact();
    await run(r, T0 + 3 * HOUR + 30 * MIN);
    // Hourly from each confirmation (the answer lands a minute after the ask).
    assert.deepEqual(r.keeps().map((p) => (p.at - T0) / MIN), [60, 121, 182], JSON.stringify(env));
  }
  const charging = rig({ answer: true, env: { ...ENV, battery_level: 15, battery_state: 'charging' } });
  charging.contact();
  await run(charging, T0 + 63 * MIN); // 20, 41, 62
  assert.equal(charging.keeps().length, 3, 'charging: the normal 20 min');
  assert.equal(H.savingPower(null, H.PHONE_HEALTH_DEFAULTS), false);
});

test('no keep-up when it cannot or should not be asked: not held, paused, not Always, precise off, geofences down, old build, no device, off', async () => {
  const cases = {
    'not held': (r) => { r.st.held = false; },
    paused: (r) => { r.st.paused = true; },
    'not Always': (r) => { r.st.env = { ...ENV, authorization: 'whenInUse' }; },
    'precise off': (r) => { r.st.env = { ...ENV, precise: false }; },
    'geofences down': (r) => { r.st.env = { ...ENV, geofences: false }; },
    'old build': (r) => { r.st.env = { authorization: 'always', precise: true, departure: true, collector: 'casa:ios' }; },
    'no device': (r) => { r.st.devices = []; },
  };
  for (const [name, set] of Object.entries(cases)) {
    const r = rig({ answer: true });
    set(r);
    r.contact();
    await run(r, T0 + 2 * HOUR);
    assert.equal(r.keeps().length, 0, name);
  }
  const off = rig({ answer: true, cfg: { keepUpMs: 0 } });
  off.contact();
  await run(off, T0 + 2 * HOUR);
  assert.equal(off.keeps().length, 0, 'CASA_KEEP_UP_MIN=0 turns it off');
});

test('a confirmation needs the hold AND a vouching report; it ends with the hold', () => {
  const r = rig();
  r.clock.t = T0 + HOUR;
  r.contact();
  assert.equal(r.ph.confirmedAt('vida'), T0 + HOUR);
  r.clock.t = T0 + 2 * HOUR;
  r.contact({ ...ENV, precise: false });
  assert.equal(r.ph.confirmedAt('vida'), T0 + HOUR, 'precise off: the geofence cannot vouch, so no new confirmation');
  r.st.held = false;
  assert.equal(r.ph.confirmedAt('vida'), null, 'left (or not vouched any more): an old confirmation says nothing');
  r.st.held = true;
  r.st.fix = T0 + 3 * HOUR;
  assert.equal(r.ph.confirmedAt('vida'), null, 'a newer fix supersedes it');
  r.st.paused = true;
  r.clock.t = T0 + 4 * HOUR;
  r.contact();
  assert.equal(r.ph.probeOf('vida').last_confirm_ms, T0 + HOUR, 'paused: nothing is confirmed');
});

test('restart: the confirmation survives (same database)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'casa-keep-rs-'));
  const a = rig({ dir });
  a.clock.t = T0 + 5 * HOUR;
  a.contact();
  a.ph.stop();
  const b = rig({ dir });
  b.clock.t = T0 + 5 * HOUR + MIN;
  assert.equal(b.ph.confirmedAt('vida'), T0 + 5 * HOUR);
  b.ph.stop();
});

test('keepUpDue(): the pure rule', () => {
  const cfg = H.PHONE_HEALTH_DEFAULTS;
  const health = { at_ms: T0, ...C.parseEnvelope(ENV) };
  const probe = { pending: 0, last_sched_ms: null, last_sent_ms: null, last_ref: null, last_answer_ms: null, last_checkin_ms: null, last_error: null, day: [],
    keep_pending: 0, last_keep_ms: null, keep_day: [], last_confirm_ms: T0 };
  const base = { now: T0 + 20 * MIN, casa: true, paused: false, last_fix_ms: T0, last_contact_ms: T0, held: true, health, probe, probe_blocked: null, cfg };
  assert.equal(H.keepUpDue(base, true), true);
  assert.equal(H.keepUpDue({ ...base, now: T0 + 19 * MIN }, true), false, 'inside the cadence');
  assert.equal(H.keepUpDue(base, false), false, 'not held');
  assert.equal(H.keepUpDue({ ...base, probe: { ...probe, pending: 1 } }, true), false, 'the sparse probe owns this silence');
  assert.equal(H.keepUpDue({ ...base, probe: { ...probe, keep_pending: 2 } }, true), false, 'stopped after two unanswered');
  assert.equal(H.keepUpDue({ ...base, probe: { ...probe, keep_day: Array(cfg.keepUpDayMax).fill(T0) } }, true), false, 'daily cap');
  assert.equal(H.keepUpDue({ ...base, probe: { ...probe, last_sent_ms: T0 + 10 * MIN } }, true), false, 'any probe within the cadence counts');
  assert.equal(H.keepUpDue({ ...base, last_fix_ms: T0 + 5 * MIN, probe: { ...probe, last_confirm_ms: null } }, true), false, 'a fix inside the cadence is fresh enough');
  assert.equal(H.reportVouches({ ...health, authorization: null }), true, 'unknown does not contradict');
  assert.equal(H.reportVouches(null), false);
});

// --------------------------------------------- end to end: People + PhoneHealth

const VIDA = { key: 'vida', name: 'Vida Wolff', ha_person: 'person.vida', trackers: [], collector: 'casa', visible_to: ['admin'] };

function store() {
  const dir = mkdtempSync(join(tmpdir(), 'casa-keep-e2e-'));
  const ha = { states: new Map(), onState: () => () => {}, areaOf: () => null, callService() { throw new Error('no HA service'); } };
  const people = new People(dir, [{ ...VIDA }], ha, () => {});
  people.upsertPlace({ name: 'Wolffs', lat: 43.478, lon: -88.227, icon: 'home' });
  const pushes = [];
  const ph = new H.PhoneHealth({
    dataDir: dir, tz: 'America/Chicago', mode: 'live', people,
    push: { configured: () => true, devicesFor: () => ['tok'], async sendToUser(u, payload, opts) { pushes.push({ u, payload, opts }); return { sent: 1, failed: 0, pruned: 0, errors: [] }; } },
    viewers: () => [], quietOf: () => null, log: () => {},
  });
  people.setConfirmSource((k) => ph.confirmedAt(k));
  const contact = (ms = Date.now(), env = ENV) => { people.noteContact('vida', ms); ph.noteContact('vida', C.parseEnvelope(env), [], ms); };
  return { dir, people, ph, pushes, contact, done: () => { ph.stop(); people.stop(); rmSync(dir, { recursive: true, force: true }); } };
}

test('Vida at Wolffs, last fix 14 h old, phone answering: at Wolffs, not stale, "Still there at …" on the card', () => {
  const s = store();
  try {
    const fix = Date.now() - 14 * HOUR;
    s.people.ingest({ person: 'vida', ts_ms: fix, lat: 43.478, lon: -88.227, accuracy: 4, source: 'casa:ios' });
    s.contact(Date.now() - 10 * MIN);
    const v = s.people.one('vida');
    assert.equal(v.held, true);
    assert.equal(v.stale, false, 'a parked, answering phone is never stale');
    assert.equal(v.state, 'Wolffs');
    assert.ok(v.confirmed_ms > fix && Date.now() - v.confirmed_ms < 11 * MIN, 'confirmed ten minutes ago');
    // What the map says about her: at the place, a neutral "still there".
    const row = { ...v, is_me: false, connection: { offline: false, line: null, since_ms: null } };
    assert.equal(M.isRecent(row), true);
    assert.equal(M.staleLine(row), '');
    const f = M.heroFacts(row, [row]);
    assert.match(f.head, /^At Wolffs since /);
    assert.match(f.sub, /^spot from [^·]+ · Still there at \d{1,2}:\d{2}\s?[AP]M$/);
    assert.equal(M.ageOf(row, Date.now()), '', 'no "14h ago" beside a held person');
    // Devon's own row reads the same way ("still there").
    const me = { ...row, is_me: true };
    assert.match(M.miniRow(me, '200 85%', 'V', Date.now(), { people: [me] }), /still there at/);
  } finally { s.done(); }
});

test('the faults still show: silence past the held fuse is stale; an exit ends the hold and its confirmation', () => {
  const s = store();
  try {
    const fix = Date.now() - 14 * HOUR;
    s.people.ingest({ person: 'vida', ts_ms: fix, lat: 43.478, lon: -88.227, accuracy: 4, source: 'casa:ios' });
    s.contact(fix + HOUR);
    const v = s.people.one('vida');
    assert.ok(Date.now() - (fix + HOUR) > HELD_MAX_MS);
    assert.equal(v.stale, true, 'the phone stopped checking in 13 h ago: stale, visibly');
    const row = { ...v, is_me: false };
    assert.match(M.heroFacts(row, [row]).head, /phone hasn’t reported since/);
    assert.equal(M.stillThere(row), '', 'never "still there" on a stale row');
    // Heard from again, then the phone reports leaving.
    s.contact(Date.now() - MIN);
    assert.equal(s.people.one('vida').stale, false);
    s.people.recordCollectorEvents('vida', null, [{ id: 'x1', ts_ms: Date.now() - 1000, kind: 'edge', reason: 'exit', place: 'wolffs', burst: null,
      speed: null, accuracy: null, lat: null, lon: null, radius: null, motion: null, motion_access: null, age_sec: null, unknown_keys: [] }], Date.now());
    const gone = s.people.one('vida');
    assert.equal(gone.held, false);
    assert.equal(gone.confirmed_ms, null, 'left: nothing confirms the old place');
    assert.equal(s.ph.confirmedAt('vida'), null);
  } finally { s.done(); }
});

test('the keep-up runs off the real store: held → asked after 20 min of nothing new; not held → not asked', async () => {
  const s = store();
  try {
    s.people.ingest({ person: 'vida', ts_ms: Date.now() - 2 * HOUR, lat: 43.478, lon: -88.227, accuracy: 4, source: 'casa:ios' });
    s.contact(Date.now() - 30 * MIN);
    await s.ph.tick();
    assert.equal(s.pushes.length, 1);
    assert.match(String(s.pushes[0].payload.casa.ref), /^k-/);
    assert.equal(s.pushes[0].payload.casa.kind, 'checkin', 'the app answers it like any probe (no app change needed)');
    await s.ph.tick();
    assert.equal(s.pushes.length, 1, 'not again inside the cadence');
  } finally { s.done(); }
});

test('spotAge: a held person whose fix is over 2 min old says when the spot is from; a fresh one does not', () => {
  const now = Date.now();
  const held = (ago) => ({ key: 'vida', held: true, place_name: 'YMCA', last_ms: now - ago, stale: false, connection: { offline: false } });
  assert.match(M.spotAge(held(3 * MIN), now), /^spot from \d{1,2}:\d{2}\s?[AP]M$/);
  assert.equal(M.spotAge(held(90_000), now), '');
  assert.equal(M.spotAge({ ...held(3 * MIN), held: false }, now), '', 'only for a held person');
  assert.match(M.heroFacts({ ...held(3 * MIN), is_me: false }, []).sub, /^spot from /);
});
