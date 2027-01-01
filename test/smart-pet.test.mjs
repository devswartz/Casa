/*
 * A10 low battery and B5 Miley's fence (src/smart-pet.ts + the SmartAlerts
 * engine): fake clock, stale readings, quiet hours (deferral), debounce,
 * once per discharge cycle, fail-closed "can't tell", opt-in per viewer.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.CASA_HA_URL = '';
process.env.CASA_HA_TOKEN = '';
const { batteryLow, rearms, fenceOf, companyOf, ageText, cantTell, PET_DEFAULTS } = await import('../dist/smart-pet.js');
const { SmartAlerts, normOpt, SMART_KINDS } = await import('../dist/smart-alerts.js');
const { smartText } = await import('../dist/smart-alert-text.js');

const MIN = 60_000;
const HOUR = 3_600_000;
const HOME = { id: 'home', name: 'Home', lat: 41.5, lon: -93.6, radius_m: 100, icon: 'home', ha_zone: 'zone.home' };
const M_LAT = 1 / 111_195;
const mLon = (lat) => 1 / (111_320 * Math.cos((lat * Math.PI) / 180));
const at = (north, east = 0) => ({ lat: HOME.lat + north * M_LAT, lon: HOME.lon + east * mLon(HOME.lat) });
const NOON = Date.UTC(2026, 11, 3, 18, 0);   // 12:00 Chicago

const row = (o) => ({ key: 'vida', name: 'Vida', kind: 'person', lat: HOME.lat, lon: HOME.lon, accuracy: 10, last_ms: NOON - MIN, battery: 15, battery_state: 'discharging', paused: null, ...o });

// ------------------------------------------------------------- battery ---

test('batteryLow: fires on a fresh, low, discharging reading; every bad-data case says no', () => {
  assert.deepEqual(batteryLow(row(), 15, NOON, 45 * MIN), { ok: true, pct: 15, notCharging: true });
  assert.equal(batteryLow(row({ battery: 16 }), 15, NOON, 45 * MIN).why, 'above');
  assert.equal(batteryLow(row({ battery_state: 'charging' }), 15, NOON, 45 * MIN).why, 'charging');
  assert.equal(batteryLow(row({ battery_state: 'full' }), 15, NOON, 45 * MIN).why, 'charging');
  assert.equal(batteryLow(row({ last_ms: NOON - 50 * MIN }), 15, NOON, 45 * MIN).why, 'stale', 'a stale reading never alerts');
  assert.equal(batteryLow(row({ last_ms: NOON + 10 * MIN }), 15, NOON, 45 * MIN).why, 'stale', 'future-stamped');
  assert.equal(batteryLow(row({ battery: null }), 15, NOON, 45 * MIN).why, 'no_reading');
  assert.equal(batteryLow(row({ battery: 140 }), 15, NOON, 45 * MIN).why, 'no_reading');
  assert.equal(batteryLow(row({ paused: { since_ms: 1 } }), 15, NOON, 45 * MIN).why, 'paused');
  // Unknown charging state: allowed, but never claims "not charging".
  assert.deepEqual(batteryLow(row({ battery_state: null }), 15, NOON, 45 * MIN), { ok: true, pct: 15, notCharging: false });
});

test('a phone battery reading older than 2 h neither fires nor re-arms, however fresh the fix; a collar is unchanged', () => {
  const oldAt = NOON - 3 * HOUR;
  assert.equal(batteryLow(row({ battery_at: oldAt }), 15, NOON, 45 * MIN).why, 'stale');
  assert.equal(batteryLow(row({ battery_at: null }), 15, NOON, 45 * MIN).why, 'stale', 'no timestamp: unknown age');
  assert.equal(batteryLow(row({ battery_at: NOON - 10 * MIN }), 15, NOON, 45 * MIN).ok, true);
  assert.equal(rearms(row({ battery: 100, battery_at: oldAt }), NOON, 45 * MIN), false);
  assert.equal(rearms(row({ battery: 100, battery_at: NOON - MIN }), NOON, 45 * MIN), true);
  assert.equal(batteryLow(row({ kind: 'tracker', battery_at: oldAt }), 15, NOON, 12 * HOUR).ok, true, 'collar rule untouched');
});

test('batteryLow wording: "Vida\'s phone is at 15%, not charging"; unsure and collar variants make no false claim', () => {
  const t = (w, self = false) => smartText({ kind: 'low_batt', who: 'Vida', ...w }, 0, self).title;
  assert.match(t({ pct: 15, notCharging: true }), /^Vida's phone is at 15%, not charging/);
  assert.doesNotMatch(t({ pct: 15, notCharging: false }), /charging/);
  assert.match(t({ pct: 9, tracker: true, who: 'Miley' }), /^Miley's collar is at 9%/);
  assert.match(t({ pct: 15, notCharging: true }, true), /^Your phone is at 15%, not charging/);
});

test('rearms: charging or well back up ends a cycle; stale readings never do', () => {
  assert.equal(rearms(row({ battery: 80 }), NOON, 45 * MIN), true);
  assert.equal(rearms(row({ battery: 12, battery_state: 'charging' }), NOON, 45 * MIN), true);
  assert.equal(rearms(row({ battery: 18 }), NOON, 45 * MIN), false);
  assert.equal(rearms(row({ battery: 80, last_ms: NOON - 2 * HOUR }), NOON, 45 * MIN), false);
});

test('options: low_batt takes 10/15/20; the pet switches take none', () => {
  assert.ok(SMART_KINDS.includes('low_batt') && SMART_KINDS.includes('pet_left') && SMART_KINDS.includes('pet_alone_out'));
  assert.equal(normOpt('low_batt', '20'), '20');
  assert.equal(normOpt('low_batt', '50'), null);
  assert.equal(normOpt('pet_left', '1'), null);
});

// -------------------------------------------------------------- engine ---

const ROSTER = [
  { key: 'devon', name: 'Devon', visible_to: ['admin', 'member'], ha_person: 'person.devon' },
  { key: 'vida', name: 'Vida', visible_to: ['admin', 'member'], ha_person: 'person.vida' },
  { key: 'miley', name: 'Miley', visible_to: ['admin'], ha_person: null },
];
const dirs = [];
process.on('exit', () => { for (const d of dirs) { try { rmSync(d, { recursive: true, force: true }); } catch { /* temp */ } } });

function rig({ now = NOON, quiet = {}, paused = new Set() } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'casa-pet-'));
  dirs.push(dir);
  const clock = { now };
  const pts = { devon: [], vida: [], miley: [] };
  const extra = { devon: { battery: 80, battery_state: 'discharging' }, vida: { battery: 80, battery_state: 'discharging' }, miley: { battery: 80, battery_state: null } };
  const live = () => ROSTER.map((c) => {
    const l = pts[c.key].filter((p) => p.ts <= clock.now).at(-1);
    return { key: c.key, name: c.name, kind: c.ha_person ? 'person' : 'tracker', lat: l?.lat ?? null, lon: l?.lon ?? null, accuracy: l?.accuracy ?? null, last_ms: l?.ts ?? null, paused: paused.has(c.key) ? { since_ms: 1 } : null, ...extra[c.key] };
  });
  const people = {
    list: () => ROSTER, places: () => [HOME], live,
    track: (k, a, b) => ({ track: pts[k].filter((p) => p.ts >= a && p.ts < b), truncated: false }),
    alertView: (k) => { const l = pts[k].filter((p) => p.ts <= clock.now).at(-1); return l ? { place_id: null, place_name: null, arrived_ms: 0, last_fix_ms: l.ts, implausible: null } : null; },
  };
  const sent = [];
  const smart = new SmartAlerts({
    dataDir: dir, mode: 'live', tz: 'America/Chicago', people, isPaused: (k) => paused.has(k),
    viewers: () => [{ user: 'devon', role: 'admin', surfaceAllowed: true }, { user: 'vida', role: 'member', surfaceAllowed: true }],
    quietOf: (v) => quiet[v] ?? null,
    push: { configured: () => true, sendToUser: async (user, payload) => { sent.push({ user, title: payload.aps.alert.title, body: payload.aps.alert.body }); return { sent: 1, failed: 0, pruned: 0, errors: [] }; } },
    log: () => {}, now: () => clock.now, pick: () => 0,
  });
  return { smart, pts, extra, clock, sent, paused };
}
const fix = (ts, p, acc = 10) => ({ ts, lat: p.lat, lon: p.lon, accuracy: acc, speed: null });

test('engine low_batt: once per discharge cycle, only for who switched it on, and again after a charge', async () => {
  const r = rig();
  r.pts.vida.push(fix(NOON - MIN, at(0)));
  r.extra.vida = { battery: 15, battery_state: 'discharging' };
  await r.smart.observe('vida');
  assert.equal(r.sent.length, 0, 'default off');
  r.smart.setOn('devon', 'vida', 'low_batt', null, true);
  await r.smart.observe('vida');
  assert.deepEqual(r.sent.map((s) => `${s.user}: ${s.title}`), ["devon: Vida's phone is at 15%, not charging 🪫"]);
  r.clock.now += 5 * MIN; r.pts.vida.push(fix(r.clock.now - MIN, at(0))); r.extra.vida.battery = 12;
  await r.smart.observe('vida');
  assert.equal(r.sent.length, 1, 'still the same cycle: not again at 12%');
  // Plugged in, then it drains again: a new cycle.
  r.clock.now += 5 * MIN; r.pts.vida.push(fix(r.clock.now - MIN, at(0))); r.extra.vida = { battery: 40, battery_state: 'charging' };
  await r.smart.observe('vida');
  r.clock.now += 5 * MIN; r.pts.vida.push(fix(r.clock.now - MIN, at(0))); r.extra.vida = { battery: 14, battery_state: 'discharging' };
  await r.smart.observe('vida');
  assert.equal(r.sent.length, 2, 'second discharge cycle');
});

test('engine low_batt: never on a stale reading; quiet hours DEFER it until they end', async () => {
  const r = rig({ quiet: { devon: { start: '11:00', end: '13:00' } } });   // noon is quiet
  r.smart.setOn('devon', 'vida', 'low_batt', null, true);
  r.pts.vida.push(fix(NOON - 50 * MIN, at(0)));
  r.extra.vida = { battery: 10, battery_state: 'discharging' };
  await r.smart.observe('vida');
  assert.equal(r.sent.length, 0, 'stale: nothing');
  r.pts.vida.push(fix(NOON - MIN, at(0)));
  await r.smart.observe('vida');
  assert.equal(r.sent.length, 0, 'quiet hours: held');
  await r.smart.observe('vida');
  assert.equal(r.smart.counts.quiet_hours, 0, 'a deferral is not a "handled" quiet-hours skip');
  r.clock.now = NOON + 90 * MIN;                      // 13:30, quiet over
  r.pts.vida.push(fix(r.clock.now - MIN, at(0)));
  await r.smart.observe('vida');
  assert.equal(r.sent.length, 1, 'told after quiet hours');
  assert.match(r.sent[0].title, /10%/);
});

test('engine low_batt: deferred alert is dropped if she plugged in during quiet hours; collar wording; paused = nothing', async () => {
  const r = rig({ quiet: { devon: { start: '11:00', end: '13:00' } } });
  r.smart.setOn('devon', 'vida', 'low_batt', null, true);
  r.smart.setOn('devon', 'miley', 'low_batt', null, true);
  r.pts.vida.push(fix(NOON - MIN, at(0)));
  r.extra.vida = { battery: 10, battery_state: 'discharging' };
  await r.smart.observe('vida');
  r.clock.now = NOON + 90 * MIN;
  r.pts.vida.push(fix(r.clock.now - MIN, at(0)));
  r.extra.vida = { battery: 30, battery_state: 'charging' };
  await r.smart.observe('vida');
  assert.equal(r.sent.length, 0, 'no longer true: not said');
  r.pts.miley.push(fix(r.clock.now - MIN, at(0)));
  r.extra.miley = { battery: 9, battery_state: null };
  await r.smart.observe('miley');
  assert.equal(r.sent.at(-1).title, "Miley's collar is at 9% 🪫");
  const q = rig(); q.smart.setOn('devon', 'vida', 'low_batt', null, true);
  q.pts.vida.push(fix(NOON - MIN, at(0))); q.extra.vida = { battery: 5, battery_state: 'discharging' }; q.paused.add('vida');
  await q.smart.observe('vida');
  assert.equal(q.sent.length, 0, 'paused');
});

// ---------------------------------------------------------- fence rules ---

const collarTrack = (leave = NOON - 10 * MIN) => [fix(leave - 5 * MIN, at(0)), fix(leave + 2 * MIN, at(400)), fix(leave + 5 * MIN, at(500))];

test('fenceOf: inside, boundary, a departure needs history and two outside fixes', () => {
  const c = (o) => row({ key: 'miley', name: 'Miley', kind: 'tracker', ...o });
  assert.equal(fenceOf(c({ ...at(0), last_ms: NOON - MIN }), [], [], HOME, NOON).state, 'inside');
  assert.equal(fenceOf(c({ ...at(110), last_ms: NOON - MIN, accuracy: 30 }), [], [], HOME, NOON).state, 'boundary');
  const tr = collarTrack();
  const f = fenceOf(c({ ...at(500), last_ms: tr[2].ts }), tr, [], HOME, NOON);
  assert.equal(f.state, 'out'); assert.equal(f.left_ms, tr[0].ts);
  // One outside fix is not a departure.
  const one = fenceOf(c({ ...at(500), last_ms: tr[2].ts }), [tr[0], tr[2]], [], HOME, NOON);
  assert.equal(one.left_ms, null, 'a single outside fix does not fence her out');
  // No inside fix in the history: out, but the departure is unknown.
  assert.equal(fenceOf(c({ ...at(500), last_ms: tr[2].ts }), [tr[1], tr[2]], [], HOME, NOON).left_ms, null);
});

test('fenceOf fails closed and SAYS why: stale collar, rough fix, paused, no Home', () => {
  const c = (o) => row({ key: 'miley', name: 'Miley', kind: 'tracker', ...at(500), ...o });
  const st = fenceOf(c({ last_ms: NOON - 22 * MIN - 45 * MIN }), [], [], HOME, NOON);
  assert.equal(st.state, 'unknown'); assert.equal(st.was_outside, true);
  assert.equal(cantTell(st), "can't tell, collar last seen 1 h 7 min ago");
  assert.equal(cantTell(fenceOf(c({ last_ms: NOON - 50 * MIN }), [], [], HOME, NOON)), "can't tell, collar last seen 50 min ago");
  assert.equal(fenceOf(c({ last_ms: NOON - MIN, accuracy: 400 }), [], [], HOME, NOON).why, 'imprecise');
  assert.equal(fenceOf(c({ last_ms: NOON - MIN, paused: { since_ms: 1 } }), [], [], HOME, NOON).why, 'paused');
  assert.equal(fenceOf(c({ last_ms: NOON - MIN }), [], [], null, NOON).why, 'no_home');
  assert.equal(ageText(22 * MIN), '22 min ago');
});

test('companyOf: near, far, and every unknown (stale, paused, rough, borderline, nobody)', () => {
  const collar = row({ key: 'miley', name: 'Miley', kind: 'tracker', ...at(500), last_ms: NOON - MIN });
  const ph = (o) => row({ ...at(500, 20), last_ms: NOON - MIN, ...o });
  const C = (phones) => companyOf(collar, phones, NOON, PET_DEFAULTS);
  assert.deepEqual(C([ph({}), ph({ key: 'devon', name: 'Devon', ...at(0) })]), { kind: 'with', who: ['Vida'] });
  assert.deepEqual(C([ph(at(0)), ph({ key: 'devon', name: 'Devon', ...at(0) })]), { kind: 'alone' });
  assert.match(C([ph({ ...at(0), last_ms: NOON - 40 * 60 * 1000 - 10 * MIN })]).why, /Vida's phone last seen 50 min ago/);
  assert.match(C([ph({ ...at(0), paused: { since_ms: 1 } })]).why, /not sharing/);
  assert.match(C([ph({ ...at(0), accuracy: 500 })]).why, /too rough/);
  assert.equal(C([ph(at(500, 90))]).kind, 'unknown', 'about 90 m with 10+10 m error is not clearly far');
  assert.equal(C([]).kind, 'unknown');
  assert.equal(C([ph({ ...at(500, 120) })]).kind, 'alone', '120 m, clearly past 75 + error');
  // One phone near wins over another that is stale.
  assert.equal(C([ph({}), ph({ key: 'devon', name: 'Devon', last_ms: NOON - 2 * HOUR })]).kind, 'with');
});

// ---------------------------------------------------- fence, the engine ---

function leave(r, { leaveAt = NOON - 10 * MIN, phones = 'far' } = {}) {
  for (const p of collarTrack(leaveAt)) r.pts.miley.push(p);
  if (phones === 'far') for (const k of ['devon', 'vida']) r.pts[k].push(fix(NOON - MIN, at(0)));
  if (phones === 'vida-with') { r.pts.vida.push(fix(NOON - MIN, at(500, 30))); r.pts.devon.push(fix(NOON - MIN, at(0))); }
}

test('engine pet_left: "Miley left Home" once, within minutes of the departure, default off, own switch only', async () => {
  const r = rig();
  leave(r);
  await r.smart.observe('miley');
  assert.equal(r.sent.length, 0, 'default off');
  r.smart.setOn('devon', 'miley', 'pet_left', null, true);
  await r.smart.observe('miley');
  assert.deepEqual(r.sent.map((s) => `${s.user}: ${s.title}`), ['devon: Miley left Home 🐾']);
  await r.smart.observe('miley');
  assert.equal(r.sent.length, 1, 'once');
});

test('engine pet_left: not on one outside fix, not when the departure is old, not on a stale collar, not in quiet hours', async () => {
  const one = rig(); one.smart.setOn('devon', 'miley', 'pet_left', null, true);
  one.pts.miley.push(fix(NOON - 8 * MIN, at(0)), fix(NOON - 5 * MIN, at(500)));
  await one.smart.observe('miley');
  assert.equal(one.sent.length, 0, 'debounce: one outside fix');
  const old = rig(); old.smart.setOn('devon', 'miley', 'pet_left', null, true);
  leave(old, { leaveAt: NOON - 40 * MIN }); old.pts.miley.push(fix(NOON - MIN, at(520)));
  await old.smart.observe('miley');
  assert.equal(old.sent.length, 0, 'she left 40 min ago: not a nudge now');
  const stale = rig({ now: NOON + 50 * MIN }); stale.smart.setOn('devon', 'miley', 'pet_left', null, true);
  leave(stale);
  await stale.smart.observe('miley');
  assert.equal(stale.sent.length, 0, 'stale collar: nothing');
  const q = rig({ quiet: { devon: { start: '11:00', end: '13:00' } } }); q.smart.setOn('devon', 'miley', 'pet_left', null, true);
  leave(q);
  await q.smart.observe('miley');
  assert.equal(q.sent.length, 0, 'quiet hours');
});

test('engine pet_alone_out: with Vida = no alert; alone = alert after the debounce, once; both phones needed fresh', async () => {
  const w = rig(); w.smart.setOn('devon', 'miley', 'pet_alone_out', null, true);
  leave(w, { phones: 'vida-with' });
  await w.smart.observe('miley'); w.clock.now += 5 * MIN; await w.smart.observe('miley');
  assert.equal(w.sent.length, 0, 'with Vida on a walk');

  const r = rig(); r.smart.setOn('devon', 'miley', 'pet_alone_out', null, true);
  leave(r);
  await r.smart.observe('miley');
  assert.equal(r.sent.length, 0, 'debounce: first sighting');
  r.clock.now += 2 * MIN; for (const k of ['devon', 'vida', 'miley']) r.pts[k].push(fix(r.clock.now - 10_000, k === 'miley' ? at(520) : at(0)));
  await r.smart.observe('miley');
  assert.equal(r.sent.length, 0, 'two minutes is under the three-minute debounce');
  r.clock.now += 2 * MIN; for (const k of ['devon', 'vida', 'miley']) r.pts[k].push(fix(r.clock.now - 10_000, k === 'miley' ? at(540) : at(0)));
  await r.smart.observe('miley');
  assert.deepEqual(r.sent.map((s) => `${s.user}: ${s.title}`), ['devon: Miley left Home without Devon or Vida 🐕']);
  r.clock.now += MIN; r.pts.miley.push(fix(r.clock.now - 5_000, at(560)));
  await r.smart.observe('miley');
  assert.equal(r.sent.length, 1, 'once per departure');
});

test('engine pet_alone_out: walking-with then lagging phone resets the debounce (no alert on a flicker)', async () => {
  const r = rig(); r.smart.setOn('devon', 'miley', 'pet_alone_out', null, true);
  leave(r);
  await r.smart.observe('miley');                                   // alone, starts the clock
  r.clock.now += 2 * MIN; r.pts.vida.push(fix(r.clock.now - 5_000, at(500, 20))); r.pts.miley.push(fix(r.clock.now - 5_000, at(500)));
  await r.smart.observe('miley');                                   // Vida's phone caught up: with her
  r.clock.now += 2 * MIN; r.pts.vida.push(fix(r.clock.now - 5_000, at(0))); r.pts.devon.push(fix(r.clock.now - 5_000, at(0))); r.pts.miley.push(fix(r.clock.now - 5_000, at(520)));
  await r.smart.observe('miley');                                   // alone again, clock restarts
  assert.equal(r.sent.length, 0);
});

test('engine pet_alone_out: a silent phone pushes nothing however long; a rough one and a stale collar still say "can\'t tell", once', async () => {
  for (const quiet of [HOUR, 12 * HOUR, 24 * HOUR, 48 * HOUR]) {
    const r = rig(); r.smart.setOn('devon', 'miley', 'pet_alone_out', null, true);
    leave(r, { phones: 'none' });
    r.pts.devon.push(fix(NOON - MIN, at(0)));
    r.pts.vida.push(fix(NOON - quiet, at(0)));                      // Vida's phone is silent
    await r.smart.observe('miley');
    r.clock.now += 4 * MIN; r.pts.miley.push(fix(r.clock.now - 5_000, at(530))); r.pts.devon.push(fix(r.clock.now - 5_000, at(0)));
    await r.smart.observe('miley');
    assert.equal(r.sent.length, 0, `silent ${quiet / HOUR} h`);
  }
  // Positive control: the same walk with Vida's phone reporting, but too roughly to judge.
  const r = rig(); r.smart.setOn('devon', 'miley', 'pet_alone_out', null, true);
  leave(r, { phones: 'none' });
  const rough = (ts) => ({ ...fix(ts, at(0)), accuracy: 5000 });
  r.pts.devon.push(fix(NOON - MIN, at(0)));
  r.pts.vida.push(rough(NOON - MIN));
  await r.smart.observe('miley');
  r.clock.now += 4 * MIN; r.pts.miley.push(fix(r.clock.now - 5_000, at(530))); r.pts.devon.push(fix(r.clock.now - 5_000, at(0))); r.pts.vida.push(rough(r.clock.now - 5_000));
  await r.smart.observe('miley');
  assert.equal(r.sent.length, 1);
  assert.match(r.sent[0].title, /^Can't tell where Miley is: Vida's phone location is too rough/);
  assert.doesNotMatch(r.sent[0].title, /without/);

  const s = rig(); s.smart.setOn('devon', 'miley', 'pet_alone_out', null, true);
  s.pts.miley.push(...collarTrack(NOON - 90 * MIN));                // last seen outside ~85 min ago
  await s.smart.observe('miley');
  assert.equal(s.sent.length, 1);
  assert.match(s.sent[0].title, /^Can't tell where Miley is: collar last seen 1 h 25 min ago/);
  await s.smart.observe('miley');
  assert.equal(s.sent.length, 1, 'once');
  // A collar last seen INSIDE Home that goes quiet is not news.
  const h = rig(); h.smart.setOn('devon', 'miley', 'pet_alone_out', null, true);
  h.pts.miley.push(fix(NOON - 3 * HOUR, at(0)));
  await h.smart.observe('miley');
  assert.equal(h.sent.length, 0);
});

test('engine pet alerts: another viewer without the switch hears nothing; Vida (member) cannot hear about Miley (admin-only)', async () => {
  const r = rig();
  r.smart.setOn('devon', 'miley', 'pet_left', null, true);
  r.smart.setOn('vida', 'miley', 'pet_left', null, true);
  leave(r);
  await r.smart.observe('miley');
  assert.deepEqual(r.sent.map((s) => s.user), ['devon']);
});

// ------------------------------------------- silent collar watchdog ---

const { silentSince, staleFor, COLLAR_SILENT_MS, COLLAR_POSITION_OLD_MS } = await import('../dist/smart-pet.js');

test('silentSince: 12 h with no real report is silent even at Home; a phone, a paused or odd collar is not judged', () => {
  const c = (o) => ({ kind: 'tracker', last_ms: NOON - 13 * HOUR, paused: null, ...o });
  assert.equal(COLLAR_SILENT_MS, 12 * HOUR);
  assert.ok(COLLAR_POSITION_OLD_MS < COLLAR_SILENT_MS);
  assert.equal(silentSince(c(), NOON), NOON - 13 * HOUR, 'returns the last real report (the episode key)');
  assert.equal(silentSince(c({ last_ms: NOON - 11 * HOUR }), NOON), null, 'an idle collar may go 11 h');
  assert.equal(silentSince(c({ kind: 'person' }), NOON), null);
  assert.equal(silentSince(c({ paused: { since_ms: 1 } }), NOON), null);
  assert.equal(silentSince(c({ last_ms: null }), NOON), null);
  assert.equal(silentSince(c({ last_ms: NOON + 10 * MIN }), NOON), null, 'future-stamped is unknown, not silent');
  assert.equal(staleFor({ kind: 'tracker' }, 45 * MIN), 12 * HOUR);
  assert.equal(staleFor({ kind: 'person' }, 45 * MIN), 45 * MIN);
});

test('engine: a collar silent 12 h at Home is said once (plain words), not again, and re-arms after it reports and falls silent again', async () => {
  const r = rig();
  r.smart.setOn('devon', 'miley', 'pet_alone_out', null, true);
  r.pts.miley.push(fix(NOON - 13 * HOUR, at(0)));
  await r.smart.observe('miley');
  assert.equal(r.sent.length, 1);
  assert.match(r.sent[0].title, /^Can't tell where Miley is: the collar hasn't reported since \w{3} /);
  assert.doesNotMatch(r.sent[0].title, /Home|safe/);
  r.clock.now += 30 * MIN; await r.smart.observe('miley');
  assert.equal(r.sent.length, 1, 'no spam while still silent');
  // She reports again (fresh), then goes silent 13 h later: a new episode.
  r.clock.now += MIN; r.pts.miley.push(fix(r.clock.now, at(0)));
  await r.smart.observe('miley');
  assert.equal(r.sent.length, 1, 'reporting: nothing');
  r.clock.now += 13 * HOUR; await r.smart.observe('miley');
  assert.equal(r.sent.length, 2, 're-armed');
});

test('engine: an idle collar 3 h quiet is NOT the silent alert; and its low battery (<=20%) is told once on its last real reading', async () => {
  const r = rig();
  r.smart.setOn('devon', 'miley', 'pet_alone_out', null, true);
  r.smart.setOn('devon', 'miley', 'low_batt', null, true); r.smart.setOpt('devon', 'miley', 'low_batt', '20');
  r.pts.miley.push(fix(NOON - 3 * HOUR, at(0)));
  r.extra.miley = { battery: 18, battery_state: null };
  await r.smart.observe('miley');
  assert.deepEqual(r.sent.map((s) => s.title), ["Miley's collar is at 18% 🪫"]);
  r.clock.now += HOUR; await r.smart.observe('miley');
  assert.equal(r.sent.length, 1, 'once per discharge cycle');
});
