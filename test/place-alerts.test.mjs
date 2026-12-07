/*
 * Arrival/departure pushes for saved places (src/place-alerts.ts).
 *
 * Asserted, each in both directions where a filter is involved (a filter
 * handed nothing returns nothing and looks like a filter that works):
 *  1. DERIVATION + DEBOUNCE — step(): boot seeds silently, a pass-by under the
 *     dwell says nothing, a return before the leave dwell cancels the leave,
 *     a place-to-place move is a leave then an arrive.
 *  2. BAD DATA — judge(): stale (old, future), implausible, duplicate.
 *  3. PERMISSION — recipients(): visible_to and the people surface, default
 *     off, self only on explicit opt-in, quiet hours.
 *  4. END TO END through the REAL People visit machine, in dry-run (nothing
 *     sent, the would-send is logged) and live against a mock push (payload
 *     carries names, never coordinates), plus a caught-up backlog that sends
 *     nothing.
 *  5. ARRIVED TOGETHER — arrivedWith() at its boundaries, and end to end:
 *     together by proximity suppresses both, other far / already inside /
 *     stale → sent at once, solo then the other later → both told, restart.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

process.env.CASA_LOCATION_MIN_METRES = '25';
process.env.CASA_LOCATION_MIN_SEC = '60';
process.env.CASA_LOCATION_BACKFILL_DAYS = '0';
process.env.CASA_LOCATION_PUSH_HA = 'false';
process.env.CASA_LOCATION_EXIT_MARGIN_M = '50';
process.env.CASA_LOCATION_PLACE_ACCURACY_MAX = '250';
process.env.CASA_LOCATION_MIN_DWELL_SEC = '180';
process.env.CASA_HA_URL = '';
process.env.CASA_HA_TOKEN = '';

const here = dirname(fileURLToPath(import.meta.url));
const { People } = await import('../dist/people.js');
const { PlaceAlerts, alertConfig, step, judge, recipients, inQuiet, alertText, cooldownKey, ALERT_DEFAULTS, arrivedWith, TOGETHER_DEFAULTS } = await import('../dist/place-alerts.js');
const { loadPolicy } = await import('../dist/config.js');
const { canSurface } = await import('../dist/policy.js');

const MIN = 60_000;
const CFG = alertConfig(180);
const obs = (place, arrived, extra = {}) => ({ place_id: place, place_name: place ? place[0].toUpperCase() + place.slice(1) : null, arrived_ms: arrived, last_fix_ms: arrived, implausible: null, ...extra });

// ------------------------------------------------------------------ step ---

test('step: the first observation seeds silently (boot is not an arrival)', () => {
  const r = step('vida', { leave_at: null }, obs('home', 0), 10 * MIN, CFG);
  assert.deepEqual(r.events, []);
  assert.equal(r.track.confirmed, 'home');
});

test('step: an arrival is confirmed only after the dwell', () => {
  let t = { confirmed: null, confirmed_name: null, leave_at: null };
  const o = obs('work', 100 * MIN);
  let r = step('vida', t, o, 100 * MIN + 2 * MIN, CFG);
  assert.deepEqual(r.events, [], 'two minutes in is not yet an arrival');
  r = step('vida', r.track, o, 100 * MIN + 3 * MIN, CFG);
  assert.equal(r.events.length, 1);
  assert.deepEqual({ kind: r.events[0].kind, place: r.events[0].place_id, at: r.events[0].at_ms }, { kind: 'arrive', place: 'work', at: 100 * MIN });
  assert.equal(r.track.confirmed, 'work');
});

test('step: a quick pass-by never fires, and returning before the leave dwell cancels the leave', () => {
  // Driving past a shop: one minute inside, then away again.
  let r = step('devon', { confirmed: null, confirmed_name: null, leave_at: null }, obs('shop', 10 * MIN), 11 * MIN, CFG);
  assert.deepEqual(r.events, []);
  r = step('devon', r.track, obs(null, 11 * MIN), 20 * MIN, CFG);
  assert.deepEqual(r.events, [], 'confirmed was away and is still away: nothing happened');
  // At home, stepping out of the radius for two minutes, then back.
  let h = { confirmed: 'home', confirmed_name: 'Home', leave_at: null };
  r = step('devon', h, obs(null, 30 * MIN), 32 * MIN, CFG);
  assert.deepEqual(r.events, []);
  assert.equal(r.track.leave_at, 30 * MIN);
  r = step('devon', r.track, obs('home', 0), 33 * MIN, CFG);
  assert.deepEqual(r.events, []);
  assert.equal(r.track.leave_at, null, 'the pending departure was cancelled');
  // Positive control: the same exit held for the dwell IS a departure.
  r = step('devon', h, obs(null, 30 * MIN), 33 * MIN, CFG);
  assert.deepEqual(r.events.map((e) => [e.kind, e.place_id, e.at_ms]), [['leave', 'home', 30 * MIN]]);
});

test('step: home → away → work is leave Home (at the first away fix) then arrive Work', () => {
  let r = step('vida', { confirmed: 'home', confirmed_name: 'Home', leave_at: null }, obs(null, 50 * MIN), 51 * MIN, CFG);
  assert.deepEqual(r.events, []);
  // Arrived at work before the leave dwell completed; both fire once work holds.
  r = step('vida', r.track, obs('work', 52 * MIN), 53 * MIN, CFG);
  assert.deepEqual(r.events, []);
  r = step('vida', r.track, obs('work', 52 * MIN), 55 * MIN, CFG);
  assert.deepEqual(r.events.map((e) => [e.kind, e.place_id, e.at_ms]), [['leave', 'home', 50 * MIN], ['arrive', 'work', 52 * MIN]]);
  assert.equal(r.events[0].place_name, 'Home');
});

test('alertConfig: the dwell is never shorter than the visit machine\'s own fold', () => {
  assert.equal(alertConfig(600).arriveDwellMs, 600_000);
  assert.equal(alertConfig(600).leaveDwellMs, 600_000);
  assert.equal(alertConfig(60).arriveDwellMs, ALERT_DEFAULTS.arriveDwellMs);
  assert.equal(alertConfig(Number.NaN).arriveDwellMs, ALERT_DEFAULTS.arriveDwellMs);
});

// ----------------------------------------------------------------- judge ---

test('judge: fresh is sent; old, future, implausible and repeated are not', () => {
  const now = 1_000 * MIN;
  const ev = { person: 'vida', kind: 'arrive', place_id: 'work', place_name: 'Work', at_ms: now - 3 * MIN };
  const none = new Map();
  assert.equal(judge(ev, obs('work', ev.at_ms), now, none, CFG), 'send');
  assert.equal(judge({ ...ev, at_ms: now - 11 * MIN }, obs('work', now - 11 * MIN), now, none, CFG), 'stale');
  assert.equal(judge({ ...ev, at_ms: now + 60 * MIN }, obs('work', now), now, none, CFG), 'stale');
  assert.equal(judge(ev, obs('work', ev.at_ms, { last_fix_ms: now - 60 * MIN }), now, none, CFG), 'stale');
  assert.equal(judge(ev, obs('work', ev.at_ms, { implausible: 'implausible_speed' }), now, none, CFG), 'implausible');
  const sent = new Map([[cooldownKey(ev), now - 5 * MIN]]);
  assert.equal(judge(ev, obs('work', ev.at_ms), now, sent, CFG), 'duplicate');
  // Positive control: past the cooldown, or a different kind, goes out.
  assert.equal(judge(ev, obs('work', ev.at_ms), now + 20 * MIN - 3 * MIN, new Map([[cooldownKey(ev), now - 20 * MIN]]), CFG), 'stale');
  assert.equal(judge(ev, obs('work', ev.at_ms), now, new Map([[cooldownKey(ev), now - 16 * MIN]]), CFG), 'send');
  assert.equal(judge({ ...ev, kind: 'leave' }, obs(null, ev.at_ms), now, sent, CFG), 'send');
});

// ------------------------------------------------------------ recipients ---

test('recipients: the real policy and visible_to decide who may be told, in both directions', () => {
  const policy = loadPolicy(join(here, '..', 'config', 'policy.example.yaml'));
  const viewers = [
    { user: 'devon', role: 'admin', surfaceAllowed: canSurface(policy, 'admin', 'people').allow },
    { user: 'vida', role: 'member', surfaceAllowed: canSurface(policy, 'member', 'people').allow },
    { user: 'guest1', role: 'guest', surfaceAllowed: canSurface(policy, 'guest', 'people').allow },
  ];
  assert.equal(viewers[0].surfaceAllowed, true);
  assert.equal(viewers[1].surfaceAllowed, true);
  const ev = { person: 'vida', kind: 'arrive', place_id: 'work', place_name: 'Work', at_ms: 0 };
  const allOn = () => ({ arrive: true, leave: true });
  // Visible to admin and member: devon and vida pass the permission gate; the guest never does.
  let r = recipients(ev, ['admin', 'member'], viewers, allOn, () => null, 600);
  assert.deepEqual(r.send, ['devon', 'vida']);
  assert.deepEqual(r.skipped, [{ user: 'guest1', why: 'not_allowed' }]);
  // Narrowed to admin: the member is refused even with every toggle on.
  r = recipients(ev, ['admin'], viewers, allOn, () => null, 600);
  assert.deepEqual(r.send, ['devon']);
  assert.ok(r.skipped.some((s) => s.user === 'vida' && s.why === 'not_allowed'));
  // Surface closed to the role: refused even when visible_to lists it.
  r = recipients(ev, ['admin', 'member'], [{ user: 'x', role: 'member', surfaceAllowed: false }], allOn, () => null, 600);
  assert.deepEqual(r.send, []);
});

test('recipients: default off, self only on explicit opt-in, per kind and per place', () => {
  const viewers = [{ user: 'devon', role: 'admin', surfaceAllowed: true }, { user: 'vida', role: 'member', surfaceAllowed: true }];
  const ev = { person: 'vida', kind: 'arrive', place_id: 'work', place_name: 'Work', at_ms: 0 };
  // No preference rows at all: nobody, including Vida about herself.
  let r = recipients(ev, ['admin', 'member'], viewers, () => undefined, () => null, 600);
  assert.deepEqual(r.send, []);
  assert.deepEqual(r.skipped.map((s) => s.why), ['not_enabled', 'not_enabled']);
  // Devon opted into Vida@Work arrivals only.
  const prefs = { 'devon|vida|work': { arrive: true, leave: false } };
  const prefOf = (v, p, pl) => prefs[`${v}|${p}|${pl}`];
  r = recipients(ev, ['admin', 'member'], viewers, prefOf, () => null, 600);
  assert.deepEqual(r.send, ['devon']);
  r = recipients({ ...ev, kind: 'leave' }, ['admin', 'member'], viewers, prefOf, () => null, 600);
  assert.deepEqual(r.send, [], 'leave was not switched on');
  r = recipients({ ...ev, place_id: 'home' }, ['admin', 'member'], viewers, prefOf, () => null, 600);
  assert.deepEqual(r.send, [], 'another place was not switched on');
  // Vida explicitly opts into her own arrivals.
  prefs['vida|vida|work'] = { arrive: true, leave: false };
  r = recipients(ev, ['admin', 'member'], viewers, prefOf, () => null, 600);
  assert.deepEqual(r.send, ['devon', 'vida']);
});

test('quiet hours: wrap midnight, skip only the viewer who set them', () => {
  const q = { start: '22:00', end: '07:00' };
  assert.equal(inQuiet(q, 23 * 60), true);
  assert.equal(inQuiet(q, 3 * 60), true);
  assert.equal(inQuiet(q, 7 * 60), false);
  assert.equal(inQuiet(q, 12 * 60), false);
  assert.equal(inQuiet({ start: '09:00', end: '17:00' }, 12 * 60), true);
  assert.equal(inQuiet({ start: '09:00', end: '09:00' }, 9 * 60), false);
  assert.equal(inQuiet(null, 0), false);
  const viewers = [{ user: 'devon', role: 'admin', surfaceAllowed: true }, { user: 'vida', role: 'member', surfaceAllowed: true }];
  const ev = { person: 'vida', kind: 'leave', place_id: 'home', place_name: 'Home', at_ms: 0 };
  const r = recipients(ev, ['admin', 'member'], viewers, () => ({ arrive: true, leave: true }), (v) => (v === 'devon' ? q : null), 23 * 60);
  assert.deepEqual(r.send, ['vida']);
  assert.deepEqual(r.skipped, [{ user: 'devon', why: 'quiet_hours' }]);
});

test('alertText: names only, and "You" for yourself', () => {
  const ev = { person: 'vida', kind: 'arrive', place_id: 'work', place_name: 'Work', at_ms: 0 };
  assert.equal(alertText(ev, 'Vida', 'devon', '5:42 PM').title, 'Vida arrived at Work');
  assert.equal(alertText({ ...ev, person: 'devon', kind: 'leave', place_name: 'Home' }, 'Devon', 'vida', 'x').title, 'Devon left Home');
  assert.equal(alertText(ev, 'Vida', 'vida', 'x').title, 'You arrived at Work');
});

// ------------------------------------------------------------ end to end ---

const HOME = { lat: 41.5000, lon: -93.6000 };
const WORK = { lat: 41.5500, lon: -93.6500 };
const MID = { lat: 41.5250, lon: -93.6250 };
const ROSTER = [
  { key: 'devon', name: 'Devon', ha_person: 'person.devon', trackers: ['device_tracker.devon_phone'], visible_to: ['admin', 'member'] },
  { key: 'vida', name: 'Vida', ha_person: 'person.vida', trackers: ['device_tracker.vida_phone'], visible_to: ['admin', 'member'] },
];
const fakeHa = () => ({ states: new Map(), onState: () => () => {}, areaOf: () => null, callService() { throw new Error('no HA service may be called'); } });
const dirs = [];
process.on('exit', () => { for (const d of dirs) { try { rmSync(d, { recursive: true, force: true }); } catch { /* temp */ } } });

/* The words are picked by `pick`; `() => 0` always takes a pool's first line
   (the no-repeat rule only bites on the SAME pool twice), so these titles are
   fixed: see src/place-alert-text.ts TEMPLATES. */
function rig(mode, extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'casa-alerts-'));
  dirs.push(dir);
  const people = new People(dir, ROSTER.map((p) => ({ ...p })), fakeHa(), () => {});
  people.upsertPlace({ name: 'Home', lat: HOME.lat, lon: HOME.lon, radius_m: 100, icon: 'home' });
  people.upsertPlace({ name: 'Work', lat: WORK.lat, lon: WORK.lon, radius_m: 150 });
  const sent = [];
  const logs = [];
  const clock = { now: 0 };
  const alerts = new PlaceAlerts({
    dataDir: dir, mode, tz: 'America/Chicago', cfg: alertConfig(180), people,
    viewers: () => [{ user: 'devon', role: 'admin', surfaceAllowed: true }, { user: 'vida', role: 'member', surfaceAllowed: true }],
    push: { configured: () => true, sendToUser: async (user, payload) => { sent.push({ user, payload }); return { sent: 1, failed: 0, pruned: 0, errors: [] }; } },
    log: (m) => logs.push(m),
    now: () => clock.now,
    pick: () => 0,
    ...extra,
  });
  const fix = (person, at, p) => people.ingest({ person, ts_ms: at, lat: p.lat, lon: p.lon, accuracy: 10, source: 'casa:ios' });
  return { people, alerts, sent, logs, clock, fix };
}

/** Vida's commute: home, a few away fixes, work. All in the last half hour. */
async function commute(r, T0) {
  r.clock.now = T0; r.fix('vida', T0, HOME); await r.alerts.observe('vida');           // seeds at home
  r.clock.now = T0 + 1 * MIN; r.fix('vida', T0 + 1 * MIN, MID); await r.alerts.observe('vida');
  r.clock.now = T0 + 3 * MIN; r.fix('vida', T0 + 3 * MIN, MID); r.fix('vida', T0 + 3 * MIN + 30_000, { lat: MID.lat + 0.01, lon: MID.lon });
  await r.alerts.observe('vida');
  r.clock.now = T0 + 5 * MIN; r.fix('vida', T0 + 5 * MIN, WORK); await r.alerts.observe('vida');
  r.clock.now = T0 + 9 * MIN; await r.alerts.tick();                                    // phone quiet at work; the tick completes the dwell
}

test('end to end, DRY RUN: derives "Vida left Home" and "Vida arrived at Work", sends nothing, logs the would-send', async () => {
  const r = rig('dry-run');
  r.alerts.setPref('devon', 'vida', 'home', false, true);
  r.alerts.setPref('devon', 'vida', 'work', true, false);
  await commute(r, Date.now() - 30 * MIN);
  assert.equal(r.sent.length, 0, 'dry run never reaches the push channel');
  const would = r.logs.filter((m) => m.includes('DRY RUN'));
  assert.deepEqual(would, [
    'place-alerts DRY RUN: would push to devon: "Vida left Home — safe travels 🚗" (' + would[0].split('" (')[1],
    'place-alerts DRY RUN: would push to devon: "Vida clocked in at Work 💼" (' + would[1].split('" (')[1],
  ]);
  assert.equal(r.alerts.counts.would_send, 2);
  // Vida did not opt in about herself: not in either.
  assert.ok(!would.some((m) => m.includes('to vida')));
});

test('end to end, LIVE (mock push): payload names person and place, never coordinates; stats count it', async () => {
  const r = rig('live');
  r.alerts.setPref('devon', 'vida', 'work', true, true);
  r.alerts.setPref('vida', 'vida', 'work', true, false); // explicit self opt-in
  await commute(r, Date.now() - 30 * MIN);
  assert.deepEqual(r.sent.map((s) => [s.user, s.payload.aps.alert.title]), [['devon', 'Vida clocked in at Work 💼'], ['vida', 'You made it to Work 🎉']]);
  const wire = JSON.stringify(r.sent);
  for (const n of [HOME.lat, HOME.lon, WORK.lat, WORK.lon, MID.lat, MID.lon]) assert.ok(!wire.includes(String(n)), `coordinate ${n} leaked into a push`);
  assert.equal(r.alerts.stats().sent, 2);
  assert.equal(r.alerts.stats().failed, 0);
});

test('end to end: a caught-up backlog (an hour old) sends NOTHING and leaves the state current', async () => {
  const r = rig('live');
  r.alerts.setPref('devon', 'vida', 'home', true, true);
  r.alerts.setPref('devon', 'vida', 'work', true, true);
  const T0 = Date.now() - 90 * MIN;
  // Seed at home with a live observation, then the stream goes offline.
  r.clock.now = T0; r.fix('vida', T0, HOME); await r.alerts.observe('vida');
  // An hour later the phone drains its backlog: away, then work, all old.
  r.fix('vida', T0 + 1 * MIN, MID); r.fix('vida', T0 + 4 * MIN, { lat: MID.lat + 0.01, lon: MID.lon }); r.fix('vida', T0 + 10 * MIN, WORK);
  r.clock.now = T0 + 70 * MIN;
  await r.alerts.observe('vida');
  assert.equal(r.sent.length, 0);
  assert.equal(r.alerts.counts.stale, 2, 'both the leave and the arrive were judged stale');
  // And the state moved on: a fresh trip home later is a normal pair of events.
  const T1 = Date.now() - 20 * MIN;
  r.clock.now = T1; r.fix('vida', T1, MID); await r.alerts.observe('vida');
  r.clock.now = T1 + 4 * MIN; r.fix('vida', T1 + 4 * MIN, HOME); await r.alerts.observe('vida');
  r.clock.now = T1 + 8 * MIN; await r.alerts.observe('vida');
  assert.deepEqual(r.sent.map((s) => s.payload.aps.alert.title), ['Vida wrapped up at Work 🎉', 'Home sweet home! Vida is at Home 🏠']);
});

test('end to end: a delivery failure is counted and surfaced, not swallowed', async () => {
  const r = rig('live');
  r.alerts.setPref('devon', 'vida', 'work', true, false);
  // Swap the mock for a failing one.
  r.alerts.deps.push.sendToUser = async () => ({ sent: 0, failed: 1, pruned: 0, errors: ['no device registered for devon'] });
  await commute(r, Date.now() - 30 * MIN);
  const s = r.alerts.stats();
  assert.equal(s.failed, 1);
  assert.match(s.last_error, /no device registered for devon/);
  assert.match(r.alerts.viewerStatus('devon').error, /no device registered/);
  assert.ok(r.logs.some((m) => m.includes('delivery FAILED')));
});

test('the server wires it: constructed, fed by people.onChange, started, in /api/v1/health, routes registered', () => {
  const src = readFileSync(join(here, '..', 'src', 'server.ts'), 'utf8');
  assert.match(src, /new PlaceAlerts\(/);
  assert.match(src, /people\.onChange\(\(person\) => \{ void placeAlerts\.observe\(person\)/);
  assert.match(src, /placeAlerts\.start\(\)/);
  assert.match(src, /place_alerts: placeAlerts\.stats\(\)/);
  assert.match(src, /registerPlaceAlertRoutes\(app/);
});

test('settings page: every toggle starts off, "You" is listed last, problems are shown not hidden', async () => {
  const { alertsHtml } = await import('../web/assets/alerts-view.js');
  const base = { mode: 'live', devices: 1, me: 'vida', people: [{ key: 'vida', name: 'Vida', self: true }, { key: 'devon', name: 'Devon', self: false }],
    places: [{ id: 'home', name: 'Home' }, { id: 'work', name: 'Work' }], prefs: [], quiet: null, status: null };
  const h = alertsHtml(base);
  assert.equal((h.match(/type="checkbox"/g) || []).length, 8);
  assert.equal((h.match(/ checked/g) || []).length, 0, 'default off');
  assert.ok(h.indexOf('<b>Devon</b>') < h.indexOf('<b>You</b>'), 'others first, yourself last');
  // Positive control: a stored preference shows as checked.
  const on = alertsHtml({ ...base, prefs: [{ person: 'devon', place_id: 'work', arrive: true, leave: false }] });
  assert.equal((on.match(/ checked/g) || []).length, 1);
  assert.match(alertsHtml({ ...base, devices: 0 }), /no phone registered/);
  assert.match(alertsHtml({ ...base, mode: 'dry-run' }), /Dry run/);
  assert.match(alertsHtml({ ...base, status: { at: 0, error: 'APNs 403' } }), /Last delivery failed.*APNs 403/);
  assert.doesNotMatch(h, /Last delivery failed|Dry run|no phone registered/);
});

test('the web app wires the page inside the Map tab: bell + Places row, #map/alerts, no More link, old deep links kept', () => {
  const app = readFileSync(join(here, '..', 'web', 'assets', 'app.js'), 'utf8');
  const map = readFileSync(join(here, '..', 'web', 'assets', 'map-view.js'), 'utf8');
  assert.doesNotMatch(app, /\['alerts', 'Place alerts'/, 'the More link is gone');
  assert.doesNotMatch(app, /UNDER_MORE = new Set\(\[[^\]]*'alerts'/);
  assert.match(app, /if \(route === 'alerts'\) \{ route = 'map\/alerts'/, '#alerts and casa://alerts redirect into the Map tab');
  assert.match(app, /panel === 'alerts'\) renderAlerts\(\)/);
  assert.match(app, /\/\^\\\/\(claude\|map\|alerts(\|docs)?\)/, 'a path deep link still lands');
  assert.equal((map.match(/data-map-alerts="1"/g) || []).length, 2, 'the bell and the Places-sheet row');
  assert.match(map, /go\('map\/alerts'\)/);
  assert.match(readFileSync(join(here, '..', 'web', 'index.html'), 'utf8'), /id="view-alerts"/);
  // Nothing but the people surface is needed: the Map tab is gated by it, and so is the API.
  assert.match(app, /k === 'map' && allowed\.has\('people'\)/);
  assert.equal(readFileSync(join(here, '..', 'src', 'place-alerts-routes.ts'), 'utf8').includes("'apps'"), false);
});

test('store: prefs and quiet hours round-trip; all-off deletes the row; the engine uses the stored quiet hours', async () => {
  const r = rig('live');
  assert.deepEqual(r.alerts.prefs('devon'), []);
  r.alerts.setPref('devon', 'vida', 'work', true, false);
  assert.deepEqual(r.alerts.prefs('devon'), [{ viewer: 'devon', person: 'vida', place_id: 'work', arrive: true, leave: false }]);
  r.alerts.setPref('devon', 'vida', 'work', false, false);
  assert.deepEqual(r.alerts.prefs('devon'), []);
  assert.equal(r.alerts.quiet('devon'), null);
  // Quiet for the four hours around the run (house time), so this cannot flake at midnight.
  const hm = (ms) => new Intl.DateTimeFormat('en-GB', { timeZone: 'America/Chicago', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(ms));
  const q = { start: hm(Date.now() - 120 * MIN), end: hm(Date.now() + 120 * MIN) };
  r.alerts.setQuiet('devon', q);
  assert.deepEqual(r.alerts.quiet('devon'), q);
  // Inside quiet hours: the event is derived, Devon is skipped as quiet_hours, nothing is sent.
  r.alerts.setPref('devon', 'vida', 'work', true, false);
  await commute(r, Date.now() - 30 * MIN);
  assert.equal(r.sent.length, 0);
  assert.ok(r.alerts.recent.some((e) => e.skipped.some((s) => s.user === 'devon' && s.why === 'quiet_hours')));
  r.alerts.setQuiet('devon', null);
  assert.equal(r.alerts.quiet('devon'), null);
});

test('API: own settings only; a person the role cannot see is a 404; bad bodies are 400; closed surface is 404', async () => {
  const { default: Fastify } = await import('fastify');
  const { registerPlaceAlertRoutes } = await import('../dist/place-alerts-routes.js');
  const r = rig('dry-run');
  // vida is visible only to admin in this roster variant.
  const people = { visibleTo: (role) => ROSTER.filter((c) => (c.key === 'vida' ? role === 'admin' : true)).map((c) => ({ ...c })), places: () => r.people.places() };
  const audited = [];
  const mk = (principal, open = true) => {
    const app = Fastify();
    app.addHook('preHandler', (req, _rep, done) => { req.principal = principal; done(); });
    registerPlaceAlertRoutes(app, { alerts: r.alerts, people, audit: { log: (e) => audited.push(e) }, surfaceAllowed: () => open, devicesFor: () => 0 });
    return app;
  };
  const member = mk({ user: 'devon2', role: 'member', device: null });
  const admin = mk({ user: 'devon', role: 'admin', device: null });
  let res = await member.inject({ method: 'PUT', url: '/api/v1/place-alerts/prefs', payload: { person: 'vida', place_id: 'work', arrive: true, leave: false } });
  assert.equal(res.statusCode, 404, 'member cannot subscribe to a person they cannot see');
  res = await admin.inject({ method: 'PUT', url: '/api/v1/place-alerts/prefs', payload: { person: 'vida', place_id: 'work', arrive: true, leave: false } });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json().prefs, [{ person: 'vida', place_id: 'work', arrive: true, leave: false }]);
  assert.equal(audited.length, 1);
  res = await admin.inject({ method: 'PUT', url: '/api/v1/place-alerts/prefs', payload: { person: 'vida', place_id: 'nowhere', arrive: true, leave: false } });
  assert.equal(res.statusCode, 404);
  res = await admin.inject({ method: 'PUT', url: '/api/v1/place-alerts/prefs', payload: { person: 'vida', place_id: 'work', arrive: 'yes', leave: false } });
  assert.equal(res.statusCode, 400);
  res = await admin.inject({ method: 'PUT', url: '/api/v1/place-alerts/quiet', payload: { start: '22:00', end: '7am' } });
  assert.equal(res.statusCode, 400);
  res = await admin.inject({ method: 'PUT', url: '/api/v1/place-alerts/quiet', payload: { start: '22:00', end: '07:00' } });
  assert.deepEqual(res.json().quiet, { start: '22:00', end: '07:00' });
  res = await member.inject({ method: 'GET', url: '/api/v1/place-alerts' });
  assert.deepEqual(res.json().people.map((p) => p.key), ['devon'], 'the member is offered only who they can see');
  assert.deepEqual(res.json().prefs, [], 'and never sees the admin\'s preferences');
  res = await admin.inject({ method: 'POST', url: '/api/v1/place-alerts/test' });
  assert.equal(res.json().dry_run, true, 'dry run: the test push is logged, not sent');
  assert.equal(r.sent.length, 0);
  const closed = mk({ user: 'devon', role: 'admin', device: null }, false);
  assert.equal((await closed.inject({ method: 'GET', url: '/api/v1/place-alerts' })).statusCode, 404);
});

// ------------------------------------------------------- arrived together ---

test('arrivedWith: crossed in together, nearby and fresh → together; already inside, far, stale, paused, unknown → not', () => {
  const now = 1_000 * MIN;
  const T = TOGETHER_DEFAULTS;
  assert.deepEqual(T, { nearM: 150, freshMs: 2 * MIN, crossMs: 3 * MIN, rememberMs: 10 * MIN });
  const ev = { person: 'devon', kind: 'arrive', place_id: 'home', place_name: 'Home', at_ms: now - 3 * MIN };
  const geo = { lat: 41.5, lon: -93.6, radius_m: 100 };
  const north = (m) => 41.5 + m / 111_195; // metres north of the centre
  const other = (o = {}) => ({ person: 'vida', obs: null, fix: null, paused: false, ...o });
  const inside = (arrived, extra = {}) => ({ place_id: 'home', place_name: 'Home', arrived_ms: arrived, last_fix_ms: now - 30_000, implausible: null, ...extra });
  // Crossed into the same place: after A, or up to crossMs before A (inclusive boundary).
  assert.deepEqual(arrivedWith(ev, [other({ obs: inside(ev.at_ms + 30_000) })], geo, now, CFG), { person: 'vida', why: 'crossed_in' });
  assert.deepEqual(arrivedWith(ev, [other({ obs: inside(ev.at_ms - 3 * MIN) })], geo, now, CFG), { person: 'vida', why: 'crossed_in' });
  // One millisecond earlier than that is "already there": not together.
  assert.equal(arrivedWith(ev, [other({ obs: inside(ev.at_ms - 3 * MIN - 1) })], geo, now, CFG), null);
  assert.equal(arrivedWith(ev, [other({ obs: inside(ev.at_ms - 60 * MIN) })], geo, now, CFG), null);
  // Inside but the data is stale or implausible: not believed.
  assert.equal(arrivedWith(ev, [other({ obs: inside(ev.at_ms, { last_fix_ms: now - 60 * MIN }) })], geo, now, CFG), null);
  assert.equal(arrivedWith(ev, [other({ obs: inside(ev.at_ms, { implausible: 'implausible_speed' }) })], geo, now, CFG), null);
  // Outside the place: within nearM of the edge and fresh → together (boundary inclusive).
  const fix = (m, age, acc = 10) => ({ ts: now - age, lat: north(m), lon: -93.6, accuracy: acc });
  assert.deepEqual(arrivedWith(ev, [other({ fix: fix(200, 30_000) })], geo, now, CFG), { person: 'vida', why: 'nearby' });
  assert.deepEqual(arrivedWith(ev, [other({ fix: fix(249, 2 * MIN) })], geo, now, CFG), { person: 'vida', why: 'nearby' });
  assert.equal(arrivedWith(ev, [other({ fix: fix(252, 30_000) })], geo, now, CFG), null, 'just past radius + nearM is far');
  assert.equal(arrivedWith(ev, [other({ fix: fix(5_000, 30_000) })], geo, now, CFG), null, 'far');
  assert.equal(arrivedWith(ev, [other({ fix: fix(200, 2 * MIN + 1) })], geo, now, CFG), null, 'stale by 1 ms');
  assert.equal(arrivedWith(ev, [other({ fix: fix(200, 30_000, 400) })], geo, now, CFG), null, 'too coarse to say');
  assert.equal(arrivedWith(ev, [other({ fix: fix(200, 30_000), paused: true })], geo, now, CFG), null, 'paused is unknown');
  assert.equal(arrivedWith(ev, [other({ fix: fix(200, 30_000) })], null, now, CFG), null, 'no place geometry');
  assert.equal(arrivedWith(ev, [other()], geo, now, CFG), null, 'nothing known');
  assert.equal(arrivedWith({ ...ev, kind: 'leave' }, [other({ fix: fix(200, 30_000) })], geo, now, CFG), null, 'leaves are never touched');
  assert.equal(arrivedWith(ev, [other({ person: 'devon', fix: fix(200, 30_000) })], geo, now, CFG), null, 'never yourself');
  // Somewhere else entirely (another place) with a far fix: not together.
  assert.equal(arrivedWith(ev, [other({ obs: { ...inside(ev.at_ms), place_id: 'work' }, fix: fix(5_000, 10_000) })], geo, now, CFG), null);
});

const step2 = async (r, t, fixes) => { r.clock.now = t; for (const [who, p, at] of fixes) r.fix(who, at ?? t, p); await r.alerts.tick(); };
const NEAR_HOME = { lat: HOME.lat + 200 / 111_195, lon: HOME.lon }; // 100 m outside Home's 100 m radius
const bothWatch = (r) => { r.alerts.setPref('devon', 'vida', 'home', true, true); r.alerts.setPref('vida', 'devon', 'home', true, true); };
const titles = (r) => r.sent.map((s) => [s.user, s.payload.aps.alert.title]);

test('together, end to end: Devon arrives with Vida parked just outside → NEITHER arrival is pushed; leaves still are', async () => {
  const r = rig('live');
  bothWatch(r);
  const T0 = Date.now() - 60 * MIN;
  await step2(r, T0, [['devon', MID], ['vida', MID]]);                         // both seed away
  await step2(r, T0 + 5 * MIN, [['devon', HOME], ['vida', NEAR_HOME]]);
  await step2(r, T0 + 8 * MIN, [['vida', NEAR_HOME]]);                        // Vida still on the street, fresh
  await step2(r, T0 + 9 * MIN, []);                                            // Devon's arrival confirmed now
  assert.deepEqual(titles(r), [], 'Devon\'s arrival was suppressed at once, no delay');
  assert.ok(r.logs.some((m) => /devon arrive Home not sent \(arrived together with vida, nearby\)/.test(m)));
  // Vida walks in shortly after: her own arrival is suppressed too.
  await step2(r, T0 + 10 * MIN, [['vida', HOME]]);
  await step2(r, T0 + 14 * MIN, []);
  assert.deepEqual(titles(r), []);
  assert.equal(r.alerts.counts.together, 2);
  assert.deepEqual(r.alerts.recent.filter((e) => e.verdict === 'together').map((e) => e.person).sort(), ['devon', 'vida']);
});

test('together, end to end: both cross in within moments of each other → neither is pushed', async () => {
  const r = rig('live');
  bothWatch(r);
  const T0 = Date.now() - 60 * MIN;
  await step2(r, T0, [['devon', MID], ['vida', MID]]);
  await step2(r, T0 + 5 * MIN, [['devon', HOME], ['vida', HOME, T0 + 5 * MIN - 10_000]]);
  await step2(r, T0 + 9 * MIN, []);
  await step2(r, T0 + 10 * MIN, []);
  assert.deepEqual(titles(r), []);
  assert.equal(r.alerts.counts.together, 2);
});

test('together, NO WAIT (2026-12-07): when her phone only reports a minute later, his arrival has already gone out', async () => {
  // Arrivals are announced on the first confident fix inside, with no dwell
  // to wait for her phone in. At that instant she was far: sent. Her own
  // arrival a minute later finds him "crossed in" moments before: together.
  const r = rig('live');
  bothWatch(r);
  const T0 = Date.now() - 60 * MIN;
  await step2(r, T0, [['devon', MID], ['vida', MID]]);
  await step2(r, T0 + 5 * MIN, [['devon', HOME], ['vida', MID, T0 + 5 * MIN]]);
  assert.deepEqual(titles(r), [['vida', 'Home sweet home! Devon is at Home 🏠']]);
  await step2(r, T0 + 6 * MIN, [['vida', HOME]]);
  await step2(r, T0 + 10 * MIN, []);
  assert.deepEqual(titles(r), [['vida', 'Home sweet home! Devon is at Home 🏠']]);
  assert.equal(r.alerts.counts.together, 1);
});

test('not together: the other is far → the arrival is pushed immediately', async () => {
  const r = rig('live');
  bothWatch(r);
  const T0 = Date.now() - 60 * MIN;
  await step2(r, T0, [['devon', MID], ['vida', WORK]]);
  await step2(r, T0 + 5 * MIN, [['devon', HOME], ['vida', WORK]]);
  await step2(r, T0 + 8 * MIN, [['vida', WORK]]);
  await step2(r, T0 + 9 * MIN, []);
  assert.deepEqual(titles(r), [['vida', 'Home sweet home! Devon is at Home 🏠']], 'sent on the tick that confirmed it');
  assert.equal(r.alerts.counts.together, 0);
});

test('not together: the other is already inside → the arrival is pushed immediately', async () => {
  const r = rig('live');
  bothWatch(r);
  const T0 = Date.now() - 60 * MIN;
  await step2(r, T0, [['devon', MID], ['vida', HOME]]);                        // Vida home all along
  await step2(r, T0 + 20 * MIN, [['devon', HOME], ['vida', HOME]]);
  await step2(r, T0 + 24 * MIN, []);
  assert.deepEqual(titles(r), [['vida', 'Home sweet home! Devon is at Home 🏠']]);
});

test('not together: the other\'s position near the place is stale → pushed (unknown never suppresses)', async () => {
  const r = rig('live');
  bothWatch(r);
  const T0 = Date.now() - 60 * MIN;
  await step2(r, T0, [['devon', MID], ['vida', MID]]);
  await step2(r, T0 + 1 * MIN, [['vida', NEAR_HOME]]);                        // Vida's last word, 4 min before Devon arrives
  await step2(r, T0 + 5 * MIN, [['devon', HOME]]);
  await step2(r, T0 + 9 * MIN, []);
  assert.deepEqual(titles(r), [['vida', 'Home sweet home! Devon is at Home 🏠']]);
  assert.equal(r.alerts.counts.together, 0);
});

test('solo, then the other arrives later: both are told', async () => {
  const r = rig('live');
  bothWatch(r);
  const T0 = Date.now() - 80 * MIN;
  await step2(r, T0, [['devon', MID], ['vida', WORK]]);
  await step2(r, T0 + 5 * MIN, [['devon', HOME], ['vida', WORK]]);
  await step2(r, T0 + 9 * MIN, []);
  await step2(r, T0 + 30 * MIN, [['vida', MID]]);
  await step2(r, T0 + 40 * MIN, [['vida', HOME]]);
  await step2(r, T0 + 44 * MIN, []);
  assert.deepEqual(titles(r), [['vida', 'Home sweet home! Devon is at Home 🏠'], ['devon', 'Vida just rolled into Home 🏠']]); // no-repeat rule picks the next line
});

test('pets are never "together": a pet beside you does not suppress your arrival, and a pet\'s arrival is never suppressed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'casa-alerts-'));
  dirs.push(dir);
  const roster = [ROSTER[0], { key: 'miley', name: 'Miley', ha_person: null, trackers: ['device_tracker.miley'], visible_to: ['admin', 'member'] }];
  const people = new People(dir, roster.map((p) => ({ ...p })), fakeHa(), () => {});
  people.upsertPlace({ name: 'Home', lat: HOME.lat, lon: HOME.lon, radius_m: 100, icon: 'home' });
  const sent = [];
  const clock = { now: 0 };
  const alerts = new PlaceAlerts({
    dataDir: dir, mode: 'live', tz: 'America/Chicago', cfg: alertConfig(180), people,
    viewers: () => [{ user: 'devon', role: 'admin', surfaceAllowed: true }, { user: 'vida', role: 'member', surfaceAllowed: true }],
    push: { configured: () => true, sendToUser: async (user, payload) => { sent.push({ user, payload }); return { sent: 1, failed: 0, pruned: 0, errors: [] }; } },
    log: () => {}, now: () => clock.now, pick: () => 0,
  });
  alerts.setPref('vida', 'devon', 'home', true, false);
  alerts.setPref('vida', 'miley', 'home', true, false);
  const r = { clock, alerts, fix: (person, at, p) => people.ingest({ person, ts_ms: at, lat: p.lat, lon: p.lon, accuracy: 10, source: 'casa:ios' }) };
  const T0 = Date.now() - 60 * MIN;
  await step2(r, T0, [['devon', MID], ['miley', MID]]);
  await step2(r, T0 + 5 * MIN, [['devon', HOME], ['miley', HOME]]);
  await step2(r, T0 + 9 * MIN, []);
  assert.equal(sent.length, 2, 'both told: ' + JSON.stringify(sent.map((s) => s.payload.aps.alert.title)));
  assert.equal(alerts.counts.together, 0);
  alerts.stop();
});

test('restart: the "remember for the partner" memory is in-process; after a restart the partner\'s later arrival FAILS TOWARD SENDING', async () => {
  const r = rig('live');
  bothWatch(r);
  const T0 = Date.now() - 60 * MIN;
  await step2(r, T0, [['devon', MID], ['vida', MID]]);
  await step2(r, T0 + 5 * MIN, [['devon', HOME], ['vida', NEAR_HOME]]);
  await step2(r, T0 + 8 * MIN, [['vida', NEAR_HOME]]);
  await step2(r, T0 + 9 * MIN, []);
  assert.equal(r.alerts.counts.together, 1);
  // Deploy: a new engine on the same database (prefs and tracks persist).
  const again = new PlaceAlerts({ ...r.alerts.deps });
  r.alerts = again;
  // Vida walks in 5 min after Devon: not "crossed in" by the rule, and the memory is gone → she is announced.
  await step2(r, T0 + 10 * MIN, [['vida', HOME]]);
  await step2(r, T0 + 14 * MIN, []);
  assert.deepEqual(titles(r), [['devon', 'Home sweet home! Vida is at Home 🏠']]);
  // Positive control: without the restart the same sequence is suppressed (first together test above).
});
