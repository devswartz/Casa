/*
 * Smart alerts (src/smart-alerts.ts): arriving soon, hasn't left, somewhere
 * new, phone gone quiet / back online, late.
 *
 * Asserted, each in both directions (a filter handed nothing returns nothing
 * and looks like a filter that works):
 *  1. ETA — etaTo(): approach vs driving past vs moving away vs a highway
 *     that never comes near, stale and fuzzy fixes, walking pace.
 *  2. ENGINE on a fake clock and a fixture People: once per trip per place,
 *     hysteresis (one good fix is not enough), suppressed at the place,
 *     default off, quiet hours, paused = no location, permission.
 *  3. Each unexpected alert, pure and through the engine.
 *  4. Prefs, the API's permission rules, the words, the page markup, wiring.
 *  5. End to end through the REAL People visit machine: a drive home.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { dirname, join } from 'node:path';

process.env.CASA_LOCATION_MIN_METRES = '25';
process.env.CASA_LOCATION_MIN_SEC = '20';
process.env.CASA_LOCATION_BACKFILL_DAYS = '0';
process.env.CASA_LOCATION_PUSH_HA = 'false';
process.env.CASA_LOCATION_EXIT_MARGIN_M = '50';
process.env.CASA_LOCATION_PLACE_ACCURACY_MAX = '250';
process.env.CASA_LOCATION_MIN_DWELL_SEC = '180';
process.env.CASA_HA_URL = '';
process.env.CASA_HA_TOKEN = '';

const here = dirname(fileURLToPath(import.meta.url));
const S = await import('../dist/smart-alerts.js');
const { etaTo, notLeft, late, quiet, visitedBefore, newStopCandidate, nearestPlace, smartRecipients, normOpt, minutesSince, SmartAlerts, SMART_DEFAULTS } = S;
const { smartText, SMART_TEMPLATES } = await import('../dist/smart-alert-text.js');
const { seededPicker } = await import('../dist/place-alert-text.js');
const { resolvePlace } = await import('../dist/people.js');

const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const M_LAT = 1 / 111_195;                       // degrees of latitude per metre
const HOME = { id: 'home', name: 'Home', lat: 41.5, lon: -93.6, radius_m: 100, icon: 'home', ha_zone: 'zone.home' };
const WORK = { id: 'work', name: 'Work', lat: 41.56, lon: -93.65, radius_m: 150, icon: 'work', ha_zone: null };
const PLACES = [HOME, WORK];
const mLon = (lat) => 1 / (111_320 * Math.cos((lat * Math.PI) / 180));

/** A point `north` m north and `east` m east of `o`. */
const at = (o, north, east = 0) => ({ lat: o.lat + north * M_LAT, lon: o.lon + east * mLon(o.lat) });
/** Fixes from (north0, east0) moving by (dn, de) metres every `dt` ms, n of them, ending at `end`. */
function drive(o, { north0, east0 = 0, dn, de = 0, n, dt = 30_000, end, acc = 10 }) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const p = at(o, north0 + dn * i, east0 + de * i);
    out.push({ ts: end - (n - 1 - i) * dt, lat: p.lat, lon: p.lon, accuracy: acc, speed: null });
  }
  return out;
}

// ------------------------------------------------------------------ ETA ---

test('etaTo: driving straight at Home gives an ETA; the arithmetic is distance × road factor ÷ speed', () => {
  const now = 1_000_000_000;
  // 15 m/s south toward Home, 30 s apart: 450 m per fix, last fix 2 700 m north.
  const fx = drive(HOME, { north0: 2700 + 450 * 4, dn: -450, n: 5, end: now });
  const r = etaTo(fx, HOME, now);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.ok(Math.abs(r.speed_mps - 15) < 0.2, String(r.speed_mps));
  const expect = ((2700 - 100) * 1.3 / 15) * 1000;
  assert.ok(Math.abs(r.eta_ms - expect) < 5000, `${r.eta_ms} vs ${expect}`);
});

test('etaTo: moving away, past the closest point, and a highway 3 km off are all refused', () => {
  const now = 1_000_000_000;
  const away = drive(HOME, { north0: 1000, dn: 450, n: 5, end: now });
  assert.deepEqual(etaTo(away, HOME, now), { ok: false, why: 'not_closing' });
  // Driving past on a road 300 m east: north → past Home → now 900 m south and receding.
  const past = drive(HOME, { north0: 900, east0: 300, dn: -450, n: 5, end: now });
  assert.equal(etaTo(past, HOME, now).ok, false, 'the last step moved away');
  // A highway running east–west 3 km north of Home: it gets a little closer, never at it.
  const hwy = drive(HOME, { north0: 3000, east0: -4000, dn: 0, de: 450, n: 5, end: now });
  const h = etaTo(hwy, HOME, now);
  assert.equal(h.ok, false);
  assert.ok(['not_closing', 'off_line'].includes(h.why), h.why);
  // A highway pointed 2.5 km wide of Home, heading south: closing, but off the line.
  const wide = drive(HOME, { north0: 6000, east0: 2500, dn: -450, n: 5, end: now });
  assert.equal(etaTo(wide, HOME, now).ok, false);
  // Positive control: the same road through Home is fine.
  assert.equal(etaTo(drive(HOME, { north0: 6000, dn: -450, n: 5, end: now }), HOME, now).ok, true);
});

test('etaTo: stale, fuzzy, too few and walking-pace data never give an ETA; at the place is not "soon"', () => {
  const now = 1_000_000_000;
  const good = drive(HOME, { north0: 4000, dn: -450, n: 5, end: now });
  assert.equal(etaTo(good, HOME, now).ok, true, 'control');
  assert.deepEqual(etaTo(good, HOME, now + 4 * MIN), { ok: false, why: 'stale' }, 'newest fix four minutes old');
  assert.deepEqual(etaTo(drive(HOME, { north0: 4000, dn: -450, n: 5, end: now, acc: 300 }), HOME, now), { ok: false, why: 'stale' }, 'every fix fuzzy');
  assert.deepEqual(etaTo(good.map((p) => ({ ...p, accuracy: null })), HOME, now), { ok: false, why: 'stale' }, 'unknown accuracy is not good accuracy');
  assert.deepEqual(etaTo(good.slice(-2), HOME, now), { ok: false, why: 'few_fixes' });
  assert.deepEqual(etaTo(drive(HOME, { north0: 1000, dn: -60, n: 6, end: now }), HOME, now), { ok: false, why: 'not_closing' }, '2 m/s closes too little');
  assert.deepEqual(etaTo(drive(HOME, { north0: 1500, dn: -120, n: 6, end: now }), HOME, now), { ok: false, why: 'not_driving' }, '4 m/s is a jog');
  assert.deepEqual(etaTo(drive(HOME, { north0: 1450, dn: -450, n: 4, end: now }), HOME, now), { ok: false, why: 'at_place' });
});

// ------------------------------------------------------------ fixtures ---

const ROSTER = [
  { key: 'devon', name: 'Devon', visible_to: ['admin', 'member'] },
  { key: 'vida', name: 'Vida', visible_to: ['admin', 'member'] },
  { key: 'miley', name: 'Miley', visible_to: ['admin'] },
];
const dirs = [];
process.on('exit', () => { for (const d of dirs) { try { rmSync(d, { recursive: true, force: true }); } catch { /* temp */ } } });

/**
 * A fixture People: fixes per person, and alertView() derived from them the
 * way the visit machine reports (place of the newest fix; the stretch began at
 * `since` unless set). `pick: () => 0` takes each pool's first line.
 */
function rig({ mode = 'live', now, viewers, quiet = {}, paused = new Set(), cfg, never } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'casa-smart-'));
  dirs.push(dir);
  const pts = { devon: [], vida: [], miley: [] };
  const since = {};
  const clock = { now };
  const people = {
    list: () => ROSTER,
    places: () => PLACES,
    track: (k, a, b) => ({ track: (pts[k] || []).filter((p) => p.ts >= a && p.ts < b), truncated: false }),
    alertView: (k) => {
      const l = (pts[k] || []).filter((p) => p.ts <= clock.now).at(-1);
      if (!l) return null;
      const pl = resolvePlace(PLACES, l.lat, l.lon);
      return { place_id: pl?.id ?? null, place_name: pl?.name ?? null, arrived_ms: since[k] ?? 0, last_fix_ms: l.ts, implausible: null };
    },
  };
  const sent = []; const logs = [];
  const smart = new SmartAlerts({
    dataDir: dir, mode, tz: 'America/Chicago', people, cfg,
    isPaused: (k) => paused.has(k),
    viewers: () => viewers ?? [{ user: 'devon', role: 'admin', surfaceAllowed: true }, { user: 'vida', role: 'member', surfaceAllowed: true }],
    phoneAlertsNever: never, quietOf: (v) => quiet[v] ?? null,
    push: { configured: () => true, sendToUser: async (user, payload) => { sent.push({ user, payload }); return { sent: 1, failed: 0, pruned: 0, errors: [] }; } },
    log: (m) => logs.push(m),
    now: () => clock.now,
    pick: () => 0,
  });
  return { smart, pts, since, clock, sent, logs, paused, dir };
}

// 2026-12-03 12:00 in Chicago (18:00 UTC). Clock-of-day tests move from here.
const NOON = Date.UTC(2026, 11, 3, 18, 0);
const titles = (r) => r.sent.map((s) => `${s.user}: ${s.payload.aps.alert.title}`);

/** Vida drives home from the north at 15 m/s, one fix every 30 s, observed after each. */
async function driveHome(r, { from = 8000, n = 24, t0 = NOON, person = 'vida' } = {}) {
  r.since[person] = t0 - 5 * MIN;
  for (let i = 0; i < n; i++) {
    const t = t0 + i * 30_000;
    const p = at(HOME, from - 450 * i);
    r.pts[person].push({ ts: t, lat: p.lat, lon: p.lon, accuracy: 8, speed: null });
    r.clock.now = t + 2000;
    await r.smart.observe(person);
  }
}

// --------------------------------------------------------------- engine ---

test('engine: arriving soon fires ONCE per trip, about the chosen minutes out, only for who switched it on', async () => {
  const r = rig({ now: NOON });
  r.smart.setOn('devon', 'vida', 'eta', 'home', true);   // default 5 min
  await driveHome(r);
  assert.equal(r.sent.length, 1, titles(r).join(' | '));
  assert.equal(r.sent[0].user, 'devon');
  const t = r.sent[0].payload.aps.alert.title;
  const min = Number(/about (\d+) min/.exec(t)?.[1]);
  assert.ok(min >= 4 && min <= 5, t);
  assert.equal(t, `Vida is about ${min} min from Home 🚗`);
  assert.doesNotMatch(JSON.stringify(r.sent[0].payload), /41\.|93\.|\bm\/s\b|mph|km/, 'names only, no coordinates or speed');
  assert.equal(r.sent[0].payload.casa_url, 'casa://map');
  // Positive control on default-off: Vida (no switch) heard nothing.
  assert.ok(!r.sent.some((s) => s.user === 'vida'));
});

test('engine: the 3- and 10-minute choices fire at their own distance; a new trip fires again', async () => {
  const r = rig({ now: NOON });
  r.smart.setOn('devon', 'vida', 'eta', 'home', true);
  r.smart.setOpt('devon', 'vida', 'eta', '10');
  r.smart.setOn('vida', 'vida', 'eta', 'home', true);
  r.smart.setOpt('vida', 'vida', 'eta', '3');
  await driveHome(r, { from: 14000, n: 31 });
  const d = r.sent.find((s) => s.user === 'devon').payload.aps.alert.title;
  const v = r.sent.find((s) => s.user === 'vida').payload.aps.alert.title;
  assert.ok(Number(/about (\d+)/.exec(d)[1]) >= 8, d);
  assert.ok(Number(/about (\d+)/.exec(v)[1]) <= 3, v);
  assert.match(v, /^(You're about \d+ min from Home|Almost at Home — about \d+ min to go)/, 'self wording for yourself');
  assert.equal(r.sent.length, 2);
  // Next day, a new trip (new stretch start): fires again.
  const t1 = NOON + DAY;
  r.pts.vida.length = 0;
  await driveHome(r, { from: 8000, n: 24, t0: t1 });
  assert.equal(r.sent.filter((s) => s.user === 'devon').length, 2);
});

test('engine: one good fix is not enough (hysteresis), and already at the place says nothing', async () => {
  const r = rig({ now: NOON });
  r.smart.setOn('devon', 'vida', 'eta', 'home', true);
  r.since.vida = NOON - 5 * MIN;
  // Five fixes appear at once (a backlog lands), observed once: no push yet.
  for (const f of drive(HOME, { north0: 3000 + 1800, dn: -450, n: 5, end: NOON })) r.pts.vida.push(f);
  r.clock.now = NOON + 1000;
  await r.smart.observe('vida'); await r.smart.observe('vida');
  assert.equal(r.sent.length, 0, 'the same newest fix twice is still one look');
  // Positive control: one more fix still approaching → fires.
  const p = at(HOME, 2550); r.pts.vida.push({ ts: NOON + 30_000, lat: p.lat, lon: p.lon, accuracy: 8 });
  r.clock.now = NOON + 31_000;
  await r.smart.observe('vida');
  assert.equal(r.sent.length, 1);
  // Someone sitting at Home never gets "about N min from Home".
  const r2 = rig({ now: NOON });
  r2.smart.setOn('devon', 'devon', 'eta', 'home', true);
  r2.pts.devon.push({ ts: NOON - 10_000, lat: HOME.lat, lon: HOME.lon, accuracy: 5 });
  await r2.smart.observe('devon');
  assert.equal(r2.sent.length, 0);
});

test('engine: driving PAST Home and driving AWAY never fire', async () => {
  const r = rig({ now: NOON });
  r.smart.setOn('devon', 'vida', 'eta', 'home', true);
  r.since.vida = NOON - 5 * MIN;
  for (let i = 0; i < 30; i++) {           // a road 3 km east, north to south, right past
    const t = NOON + i * 30_000; const p = at(HOME, 7000 - 450 * i, 3000);
    r.pts.vida.push({ ts: t, lat: p.lat, lon: p.lon, accuracy: 8 }); r.clock.now = t + 1000; await r.smart.observe('vida');
  }
  for (let i = 0; i < 20; i++) {           // and then away to the south
    const t = NOON + (30 + i) * 30_000; const p = at(HOME, -6500 - 450 * i, 3000);
    r.pts.vida.push({ ts: t, lat: p.lat, lon: p.lon, accuracy: 8 }); r.clock.now = t + 1000; await r.smart.observe('vida');
  }
  assert.deepEqual(titles(r), []);
});

test('engine: quiet hours skip (and are not saved up), dry-run sends nothing, paused is no location', async () => {
  // Quiet 11:00–13:00 house time around NOON.
  const q = rig({ now: NOON, quiet: { devon: { start: '11:00', end: '13:00' } } });
  q.smart.setOn('devon', 'vida', 'eta', 'home', true);
  await driveHome(q);
  assert.equal(q.sent.length, 0);
  assert.ok(q.smart.recent.some((e) => e.skipped.some((s) => s.user === 'devon' && s.why === 'quiet_hours')));
  assert.equal(q.smart.counts.quiet_hours, 1, 'skipped once, not on every later fix');

  const d = rig({ now: NOON, mode: 'dry-run' });
  d.smart.setOn('devon', 'vida', 'eta', 'home', true);
  await driveHome(d);
  assert.equal(d.sent.length, 0);
  assert.equal(d.smart.counts.would_send, 1);
  assert.ok(d.logs.some((m) => /DRY RUN: would push to devon: "Vida is about \d+ min from Home/.test(m)));

  const p = rig({ now: NOON, paused: new Set(['vida']) });
  p.smart.setOn('devon', 'vida', 'eta', 'home', true);
  await driveHome(p);
  assert.equal(p.sent.length, 0, 'paused sharing: never alerted on');
  assert.ok(p.smart.counts.paused > 0);
});

test('engine: permission — a role the person is not visible to, or a closed surface, is never told', async () => {
  const r = rig({ now: NOON, viewers: [{ user: 'devon', role: 'admin', surfaceAllowed: true }, { user: 'vida', role: 'member', surfaceAllowed: true }, { user: 'guest', role: 'member', surfaceAllowed: false }] });
  r.smart.setOn('vida', 'miley', 'eta', 'home', true);   // Miley is visible to admin only
  r.smart.setOn('guest', 'vida', 'eta', 'home', true);   // guest's role cannot open the Map
  r.smart.setOn('devon', 'miley', 'eta', 'home', true);  // control
  await driveHome(r, { person: 'miley' });
  await driveHome(r, { person: 'vida', t0: NOON + HOUR });
  assert.deepEqual(r.sent.map((s) => s.user), ['devon']);
  const skipped = r.smart.recent.flatMap((e) => e.skipped);
  assert.ok(skipped.some((s) => s.user === 'vida' && s.why === 'not_allowed'));
  assert.ok(skipped.some((s) => s.user === 'guest' && s.why === 'not_allowed'));
  // Pure form.
  const v = [{ user: 'a', role: 'admin', surfaceAllowed: true }, { user: 'm', role: 'member', surfaceAllowed: true }];
  assert.deepEqual(smartRecipients(['admin'], v, ['a', 'm', 'ghost'], () => null, 0).send, ['a']);
  assert.deepEqual(smartRecipients(['admin'], v, ['a'], () => ({ start: '00:00', end: '01:00' }), 30).skipped, [{ user: 'a', why: 'quiet_hours' }]);
});

// ------------------------------------------------------- unexpected: pure ---

const dayKey = (ms) => new Date(ms).toISOString().slice(0, 10);
const obsAt = (place, arrived, last, extra = {}) => ({ place_id: place, place_name: place, arrived_ms: arrived, last_fix_ms: last, implausible: null, ...extra });

test("hasn't left: after a time of day, after a dwell; never on a stale fix, nor when they arrived after the time", () => {
  const now = 10 * DAY + 18 * HOUR + 30 * MIN;   // mod 18:30 below
  const mod = 18 * 60 + 30;
  const C = SMART_DEFAULTS;
  assert.equal(notLeft(obsAt('work', now - 9 * HOUR, now - 20 * MIN), WORK, 't18:00', now, mod, dayKey, C)?.episode, `${dayKey(now - 30 * MIN)}@t18:00`);
  assert.equal(notLeft(obsAt('work', now - 9 * HOUR, now - 20 * MIN), WORK, 't19:00', now, mod, dayKey, C), null, 'not 19:00 yet');
  assert.equal(notLeft(obsAt('work', now - 10 * MIN, now - 1 * MIN), WORK, 't18:00', now, mod, dayKey, C), null, 'arrived at 18:20: not "hasn\'t left"');
  assert.equal(notLeft(obsAt('home', now - 9 * HOUR, now - 1 * MIN), WORK, 't18:00', now, mod, dayKey, C), null, 'not there');
  assert.equal(notLeft(obsAt('work', now - 9 * HOUR, now - 3 * HOUR), WORK, 't18:00', now, mod, dayKey, C), null, 'fix three hours old');
  assert.equal(notLeft(obsAt('work', now - 9 * HOUR, now - 5 * MIN, { implausible: 'teleport' }), WORK, 't18:00', now, mod, dayKey, C), null);
  assert.equal(notLeft(obsAt('work', now - 9 * HOUR, now - 5 * MIN), WORK, 't14:00', now, mod, dayKey, C), null, 'outside the window: a late restart is not news');
  assert.ok(notLeft(obsAt('work', now - 5 * HOUR, now - 5 * MIN), WORK, 'd4', now, mod, dayKey, C));
  assert.equal(notLeft(obsAt('work', now - 3 * HOUR, now - 5 * MIN), WORK, 'd4', now, mod, dayKey, C), null);
});

test('late: not home by the time, on a fresh fix, within the window; wraps midnight', () => {
  const C = SMART_DEFAULTS; const now = 50 * DAY;
  assert.ok(late(obsAt(null, now - HOUR, now - 5 * MIN), HOME, '22:00', now, 22 * 60 + 10, dayKey, '10 PM', C));
  assert.equal(late(obsAt('home', now - HOUR, now - 5 * MIN), HOME, '22:00', now, 22 * 60 + 10, dayKey, '10 PM', C), null, 'home');
  assert.equal(late(obsAt(null, now - HOUR, now - 50 * MIN), HOME, '22:00', now, 22 * 60 + 10, dayKey, '10 PM', C), null, 'stale: unknown, not late');
  assert.equal(late(obsAt(null, now - HOUR, now - 5 * MIN), HOME, '22:00', now, 21 * 60 + 50, dayKey, '10 PM', C), null, 'not yet');
  assert.equal(late(obsAt(null, now - HOUR, now - 5 * MIN), null, '22:00', now, 22 * 60 + 10, dayKey, '10 PM', C), null, 'no Home saved');
  // 23:30 → 00:15 is 45 minutes later; the episode is the evening's date.
  assert.equal(minutesSince(15, 23 * 60 + 30), 45);
  const e = late(obsAt(null, now - HOUR, now - 5 * MIN), HOME, '23:30', now, 15, dayKey, '11:30 PM', SMART_DEFAULTS);
  assert.equal(e.episode, dayKey(now - 45 * MIN));
});

test('phone gone quiet: only while moving or away, counted from when casa could see it', () => {
  const now = 100 * DAY;
  assert.ok(quiet(obsAt(null, 0, now - 70 * MIN), now - 70 * MIN, false, 60, now), 'away, silent 70 min');
  assert.equal(quiet(obsAt(null, 0, now - 70 * MIN), now - 30 * MIN, false, 60, now), null, 'casa only saw 30 of them');
  assert.equal(quiet(obsAt('home', 0, now - 5 * HOUR), now - 5 * HOUR, false, 60, now), null, 'asleep at home: normal');
  assert.ok(quiet(obsAt('home', 0, now - 70 * MIN), now - 70 * MIN, true, 60, now), 'last seen moving');
  assert.equal(quiet(obsAt(null, 0, now - 50 * MIN), now - 50 * MIN, false, 60, now), null);
});

test('somewhere new: the stop, the history check, and "unknown" when history is too short', () => {
  const now = 200 * DAY;
  const spot = at(HOME, 3000, 4000);
  const stop = { kind: 'stop', place_id: null, place_name: 'Somewhere', lat: spot.lat, lon: spot.lon, start_ms: now - 20 * MIN, end_ms: now - 2 * MIN, dwell_ms: 18 * MIN, open: true };
  const away = obsAt(null, now - 20 * MIN, now - 2 * MIN);
  assert.ok(newStopCandidate([stop], PLACES, away, now, SMART_DEFAULTS));
  assert.equal(newStopCandidate([{ ...stop, start_ms: now - 10 * MIN }], PLACES, away, now, SMART_DEFAULTS), null, 'only 10 minutes');
  assert.equal(newStopCandidate([{ ...stop, open: false }], PLACES, away, now, SMART_DEFAULTS), null, 'left already');
  assert.equal(newStopCandidate([{ ...stop, end_ms: now - 50 * MIN, start_ms: now - 90 * MIN }], PLACES, away, now, SMART_DEFAULTS), null, 'stale');
  const nearWork = at(WORK, 200);
  assert.equal(newStopCandidate([{ ...stop, ...nearWork }], PLACES, away, now, SMART_DEFAULTS), null, 'just outside a saved place is that place');
  const old = [{ ts: now - 20 * DAY, ...at(HOME, 100), accuracy: 10 }];
  assert.equal(visitedBefore([...old, { ts: now - 3 * DAY, ...spot, accuracy: 10 }], spot.lat, spot.lon, now - 30 * DAY, 250, 7 * DAY, now), 'yes');
  assert.equal(visitedBefore(old, spot.lat, spot.lon, now - 30 * DAY, 250, 7 * DAY, now), 'no');
  assert.equal(visitedBefore([{ ts: now - 2 * DAY, ...at(HOME, 0), accuracy: 10 }], spot.lat, spot.lon, now - 30 * DAY, 250, 7 * DAY, now), 'unknown');
  assert.equal(nearestPlace(PLACES, spot.lat, spot.lon, 15_000)?.id, 'home');
  assert.equal(nearestPlace(PLACES, spot.lat + 1, spot.lon, 15_000), null);
});

// -------------------------------------------------- unexpected: engine ---

test("engine: hasn't left fires once that day at the chosen time; late fires once that evening", async () => {
  const sixThirty = NOON + 6.5 * HOUR;      // 18:30 Chicago
  const r = rig({ now: sixThirty });
  r.smart.setOn('devon', 'vida', 'not_left', 'work', true);
  r.since.vida = NOON - 4 * HOUR;
  r.pts.vida.push({ ts: sixThirty - 20 * MIN, lat: WORK.lat, lon: WORK.lon, accuracy: 10 });
  await r.smart.observe('vida');
  r.clock.now += 10 * MIN; await r.smart.observe('vida');
  assert.deepEqual(titles(r), ['devon: Vida is still at Work 🕰️']);

  const ten = NOON + 10 * HOUR + 5 * MIN;   // 22:05
  const l = rig({ now: ten });
  l.smart.setOn('devon', 'vida', 'late', null, true);
  l.pts.vida.push({ ts: ten - 10 * MIN, ...at(HOME, 5000), accuracy: 10 });
  await l.smart.observe('vida');
  l.clock.now += 30 * MIN; l.pts.vida.push({ ts: l.clock.now - MIN, ...at(HOME, 4000), accuracy: 10 });
  await l.smart.observe('vida');
  assert.deepEqual(titles(l), ["devon: Vida isn't home yet — it's past 10 PM 🌙"]);
  // Control: home by then → nothing.
  const h = rig({ now: ten });
  h.smart.setOn('devon', 'vida', 'late', null, true);
  h.pts.vida.push({ ts: ten - 10 * MIN, lat: HOME.lat, lon: HOME.lon, accuracy: 10 });
  await h.smart.observe('vida');
  assert.equal(h.sent.length, 0);
});

test('engine: phone gone quiet then back online, once each; a casa restart is not a silence; paused is not a silence', async () => {
  const r = rig({ now: NOON });
  r.smart.setOn('devon', 'vida', 'quiet', null, true);
  // Moving away from home, last fix at NOON.
  for (const f of drive(HOME, { north0: 3000, dn: 450, n: 4, end: NOON })) r.pts.vida.push({ ...f, speed: 15 });
  r.clock.now = NOON + 50 * MIN; await r.smart.observe('vida');
  assert.equal(r.sent.length, 0, '50 min: not yet');
  r.clock.now = NOON + 65 * MIN; await r.smart.observe('vida');
  r.clock.now = NOON + 80 * MIN; await r.smart.observe('vida');
  assert.deepEqual(titles(r), ["devon: Vida's phone has gone quiet for a bit 🔕"]);
  assert.match(r.sent[0].payload.aps.alert.body, /^Last update 12(:00)? PM/);
  r.pts.vida.push({ ts: NOON + 90 * MIN, ...at(HOME, 9000), accuracy: 10 });
  r.clock.now = NOON + 91 * MIN; await r.smart.observe('vida');
  r.clock.now = NOON + 92 * MIN; await r.smart.observe('vida');
  assert.deepEqual(titles(r).slice(1), ["devon: Vida's phone is back online 📶"]);

  // A casa that starts mid-silence counts only from its own start.
  const late0 = rig({ now: NOON + 3 * HOUR });
  late0.smart.setOn('devon', 'vida', 'quiet', null, true);
  late0.pts.vida.push({ ts: NOON, ...at(HOME, 9000), accuracy: 10 });
  await late0.smart.observe('vida');
  assert.equal(late0.sent.length, 0, 'casa just started; it did not watch those three hours');
  late0.clock.now += 61 * MIN; await late0.smart.observe('vida');
  assert.equal(late0.sent.length, 1, 'control: after watching an hour itself, it does tell');

  // Paused for the silence, then unpaused: the clock restarts at unpause.
  const p = rig({ now: NOON });
  p.smart.setOn('devon', 'vida', 'quiet', null, true);
  p.pts.vida.push({ ts: NOON, ...at(HOME, 9000), accuracy: 10 });
  p.paused.add('vida');
  p.clock.now = NOON + 2 * HOUR; await p.smart.observe('vida');
  p.paused.delete('vida');
  p.clock.now += MIN; await p.smart.observe('vida');
  assert.equal(p.sent.length, 0);
});

test('engine: somewhere new fires once for a 15-min stop at a spot unvisited in N days, naming only the nearest saved place', async () => {
  const now = NOON;
  const r = rig({ now });
  r.smart.setOn('devon', 'vida', 'new_place', null, true);
  // 20 days of history between Home and Work.
  for (let d = 20; d >= 1; d--) {
    r.pts.vida.push({ ts: now - d * DAY, lat: HOME.lat, lon: HOME.lon, accuracy: 10 });
    r.pts.vida.push({ ts: now - d * DAY + 9 * HOUR, lat: WORK.lat, lon: WORK.lon, accuracy: 10 });
  }
  const spot = at(HOME, 6000, 3000);
  for (let i = 0; i <= 18; i += 2) r.pts.vida.push({ ts: now - 20 * MIN + i * MIN, ...at(spot, (i % 4) * 5), accuracy: 12 });
  await r.smart.observe('vida');
  r.clock.now += 2 * MIN; await r.smart.observe('vida');
  // The stop is named by its area from the built-in town list ("in Oshkosh, WI"), never a coordinate.
  const { areaOf, _setGazetteer } = await import('../dist/area-names.js');
  assert.deepEqual(titles(r), [`devon: Vida stopped somewhere new ${areaOf(spot.lat, spot.lon).at} 🧭`]);
  assert.doesNotMatch(JSON.stringify(r.sent[0].payload), /\d+\.\d{3}/, 'no coordinates');
  // Without the town list it falls back to the nearest saved place.
  _setGazetteer(null);
  try {
    const g = rig({ now });
    g.smart.setOn('devon', 'vida', 'new_place', null, true);
    g.pts.vida.push(...r.pts.vida);
    await g.smart.observe('vida');
    g.clock.now += 2 * MIN; await g.smart.observe('vida');
    assert.deepEqual(titles(g), ['devon: Vida stopped somewhere new near Home 🧭']);
  } finally { _setGazetteer(undefined); }
  // Control: the same stop at a spot visited last week says nothing.
  const v = rig({ now });
  v.smart.setOn('devon', 'vida', 'new_place', null, true);
  for (const p of r.pts.vida) v.pts.vida.push(p);
  v.pts.vida.push({ ts: now - 6 * DAY, ...spot, accuracy: 10 });
  v.pts.vida.sort((a, b) => a.ts - b.ts);
  await v.smart.observe('vida');
  assert.equal(v.sent.length, 0);
});

// -------------------------------------------------------- prefs + words ---

test('prefs: default off, round-trip, options validated', () => {
  const r = rig({ now: NOON });
  assert.deepEqual(r.smart.prefs('devon'), []);
  assert.equal(r.smart.optOf('devon', 'vida', 'eta'), '5');
  r.smart.setOn('devon', 'vida', 'eta', 'home', true);
  r.smart.setOn('devon', 'vida', 'quiet', null, true);
  r.smart.setOpt('devon', 'vida', 'quiet', '90');
  assert.deepEqual(r.smart.prefs('devon'), [{ person: 'vida', kind: 'eta', place_id: 'home' }, { person: 'vida', kind: 'quiet', place_id: null }]);
  assert.deepEqual(r.smart.opts('devon'), { vida: { quiet: '90' } });
  assert.deepEqual(r.smart.prefs('vida'), [], 'one viewer\'s switches are theirs');
  r.smart.setOn('devon', 'vida', 'eta', 'home', false);
  assert.deepEqual(r.smart.prefs('devon').map((p) => p.kind), ['quiet']);
  for (const [k, ok, bad] of [['eta', '10', '7'], ['not_left', 'd4', 'd40'], ['not_left', 't18:30', 't25:00'], ['new_place', '30', '365'], ['quiet', '120', '5'], ['late', '21:45', '9pm']]) {
    assert.equal(normOpt(k, ok), ok); assert.equal(normOpt(k, bad), null, `${k} ${bad}`);
  }
  assert.equal(normOpt('nope', '5'), null);
});

test('words: calm, names only, deterministic with a seeded picker, self in the second person', () => {
  const all = Object.values(SMART_TEMPLATES).flatMap((p) => [...p.others, ...p.self]);
  for (const t of all) {
    assert.doesNotMatch(t, /missing|danger|emergency|worr|alarm|lost/i, t);
    assert.ok(t.length <= 60, t);
  }
  const a = seededPicker(42); const b = seededPicker(42);
  const pickA = [0, 1, 2, 3].map(() => a(4)); const pickB = [0, 1, 2, 3].map(() => b(4));
  assert.deepEqual(pickA, pickB);
  assert.equal(smartText({ kind: 'eta', who: 'Miley', place: 'Home', min: 5 }, 0, false).title, 'Miley is about 5 min from Home 🚗');
  assert.equal(smartText({ kind: 'eta', who: 'Miley', place: 'Home', min: 5, emoji: '🐶' }, 0, false).title, 'Miley is about 5 min from Home 🚗', 'a person emoji is never prefixed');
  assert.equal(smartText({ kind: 'new_place', who: 'Vida', place: null }, 0, false).title, 'Vida stopped somewhere new 🧭');
  assert.match(smartText({ kind: 'late', who: 'Vida', time: '10 PM' }, 0, true).title, /^It's past 10 PM and you're not home yet/);
});

// ------------------------------------------------------------------ API ---

test('API: own settings only; a person the role cannot see is a 404; bad bodies are 400; closed surface is 404', async () => {
  const { default: Fastify } = await import('fastify');
  const { registerSmartAlertRoutes } = await import('../dist/smart-alerts-routes.js');
  const r = rig({ now: NOON });
  const people = { visibleTo: (role) => ROSTER.filter((c) => c.visible_to.includes(role)), places: () => PLACES };
  const audited = [];
  const mk = (principal, open = true) => {
    const app = Fastify();
    app.addHook('preHandler', (req, _rep, done) => { req.principal = principal; done(); });
    registerSmartAlertRoutes(app, { smart: r.smart, people, audit: { log: (e) => audited.push(e) }, surfaceAllowed: () => open, quietOf: () => null, devicesFor: () => 1 });
    return app;
  };
  const vida = mk({ user: 'vida', role: 'member', device: null });
  const devon = mk({ user: 'devon', role: 'admin', device: null });
  let res = await vida.inject({ method: 'GET', url: '/api/v1/smart-alerts' });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json().people.map((p) => [p.key, p.self]), [['devon', false], ['vida', true]], 'Vida sees her own Map settings, and only who she can see');
  assert.equal(res.json().home, 'home');
  assert.deepEqual(res.json().on, []);
  res = await vida.inject({ method: 'PUT', url: '/api/v1/smart-alerts', payload: { person: 'miley', kind: 'quiet', on: true } });
  assert.equal(res.statusCode, 404, 'cannot subscribe to someone she cannot see');
  res = await vida.inject({ method: 'PUT', url: '/api/v1/smart-alerts', payload: { person: 'vida', kind: 'eta', place_id: 'mars', on: true } });
  assert.equal(res.statusCode, 404);
  res = await vida.inject({ method: 'PUT', url: '/api/v1/smart-alerts', payload: { person: 'vida', kind: 'eta', place_id: 'home', on: 'yes' } });
  assert.equal(res.statusCode, 400);
  res = await vida.inject({ method: 'PUT', url: '/api/v1/smart-alerts', payload: { person: 'vida', kind: 'eta', opt: '7' } });
  assert.equal(res.statusCode, 400);
  res = await vida.inject({ method: 'PUT', url: '/api/v1/smart-alerts', payload: { person: 'vida', kind: 'teleport', on: true } });
  assert.equal(res.statusCode, 400);
  res = await devon.inject({ method: 'PUT', url: '/api/v1/smart-alerts', payload: { person: 'miley', kind: 'eta', place_id: 'home', on: true, opt: '10' } });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json().on, [{ person: 'miley', kind: 'eta', place_id: 'home' }]);
  assert.deepEqual(res.json().opts, { miley: { eta: '10' } });
  assert.equal(audited.length, 1);
  res = await vida.inject({ method: 'GET', url: '/api/v1/smart-alerts' });
  assert.deepEqual(res.json().on, [], 'never sees Devon\'s switches');
  const closed = mk({ user: 'devon', role: 'admin', device: null }, false);
  assert.equal((await closed.inject({ method: 'GET', url: '/api/v1/smart-alerts' })).statusCode, 404);
  assert.equal((await closed.inject({ method: 'PUT', url: '/api/v1/smart-alerts', payload: { person: 'vida', kind: 'quiet', on: true } })).statusCode, 404);
});

test('never list: no phone gone quiet / back online for that user, no such switches; the rest of their alerts unchanged', async () => {
  const never = new Set(['vida']);
  const silence = async (r) => {
    for (const f of drive(HOME, { north0: 3000, dn: 450, n: 4, end: NOON })) r.pts.devon.push({ ...f, speed: 15 });
    r.clock.now = NOON + 65 * MIN; await r.smart.observe('devon');
  };
  const back = async (r) => {
    r.pts.devon.push({ ts: NOON + 90 * MIN, ...at(HOME, 9000), accuracy: 10 });
    r.clock.now = NOON + 91 * MIN; await r.smart.observe('devon');
  };
  // Control: without the list Vida is told both.
  const c = rig({ now: NOON }); c.smart.setOn('vida', 'devon', 'quiet', null, true);
  await silence(c); await back(c);
  assert.deepEqual(c.sent.map((s) => s.user), ['vida', 'vida']);
  // On it, with the switch on: neither.
  const n = rig({ now: NOON, never }); n.smart.setOn('vida', 'devon', 'quiet', null, true);
  await silence(n); await back(n);
  assert.deepEqual(n.sent, []);
  // Told before it was set, back after: settled, not sent.
  const o = rig({ now: NOON, never }); o.smart.setOn('vida', 'devon', 'quiet', null, true);
  const db = new Database(join(o.dir, 'casa.db'));
  db.prepare("INSERT INTO smart_alert_fired VALUES ('devon','quiet','',?,'vida',1,?)").run(String(NOON), NOON);
  await back(o);
  assert.deepEqual(o.sent, []);
  assert.equal(db.prepare('SELECT sent FROM smart_alert_fired').get().sent, 2);
  db.close();
  // Vida's other alerts still go.
  const e = rig({ now: NOON, never }); e.smart.setOn('vida', 'devon', 'eta', 'home', true);
  await driveHome(e, { person: 'devon' });
  assert.deepEqual(e.sent.map((s) => s.user), ['vida']);

  // Routes and page: Vida has no such switch, and cannot set one; Devon keeps both.
  const Fastify = (await import('fastify')).default;
  const { registerSmartAlertRoutes } = await import('../dist/smart-alerts-routes.js');
  const { smartHtml } = await import('../web/assets/smart-alerts-view.js');
  const set = [];
  const offline = { mayTell: (v) => !never.has(v), alertOn: () => true, setAlert: (...a) => set.push(a) };
  const people = { visibleTo: (role) => ROSTER.filter((x) => x.visible_to.includes(role)).map((x) => ({ ...x, ha_person: `person.${x.key}` })), places: () => PLACES };
  const mk = (user, role) => {
    const app = Fastify();
    app.addHook('preHandler', (req, _rep, done) => { req.principal = { user, role, device: null }; done(); });
    registerSmartAlertRoutes(app, { smart: n.smart, people, audit: { log() {} }, surfaceAllowed: () => true, quietOf: () => null, devicesFor: () => 1, offline });
    return app;
  };
  const url = '/api/v1/smart-alerts';
  const vida = mk('vida', 'member'); const devon = mk('devon', 'admin');
  const v = (await vida.inject({ method: 'GET', url })).json();
  assert.equal('offline' in v, false);
  assert.equal('quiet' in v.options, false);
  assert.deepEqual(v.on, [], 'the switch left on is not shown as on');
  const vh = smartHtml(v);
  assert.doesNotMatch(vh, /data-kind="(offline|quiet)"|Phone offline|gone quiet/);
  assert.match(vh, /data-kind="low_batt"/);
  for (const kind of ['offline', 'quiet']) assert.equal((await vida.inject({ method: 'PUT', url, payload: { person: 'devon', kind, on: true } })).statusCode, 403);
  assert.deepEqual(set, []);
  const dh = smartHtml((await devon.inject({ method: 'GET', url })).json());
  assert.match(dh, /data-kind="offline"/); assert.match(dh, /data-kind="quiet"/);
  assert.equal((await devon.inject({ method: 'PUT', url, payload: { person: 'vida', kind: 'offline', on: false } })).statusCode, 200);
  assert.deepEqual(set, [['devon', 'vida', false]]);
});

test('the setting: Vida unless told otherwise, and both senders are wired to it', async () => {
  const { execFileSync } = await import('node:child_process');
  const read = (v) => JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e',
    "const { env } = await import('./dist/config.js'); console.log(JSON.stringify([...env.phoneAlertsNever]));"],
    { cwd: join(here, '..'), env: { ...process.env, CASA_PHONE_ALERTS_NEVER: v } }).toString().trim().split('\n').at(-1));
  assert.deepEqual(read(''), ['vida']);
  assert.deepEqual(read('a, b'), ['a', 'b']);
  assert.deepEqual(read('none'), ['none']);
  const src = readFileSync(join(here, '..', 'src', 'server.ts'), 'utf8');
  assert.match(src, /phoneAlertsNever: env\.phoneAlertsNever/);
  assert.match(src, /never: env\.phoneAlertsNever/);
});

// ----------------------------------------------------------- page + wiring ---

test('page: every switch starts off, You last, choices rendered, problems shown; Place alerts links to it', async () => {
  const { smartHtml, OPT_LABEL } = await import('../web/assets/smart-alerts-view.js');
  const { alertsHtml } = await import('../web/assets/alerts-view.js');
  const options = { eta: { values: ['3', '5', '10'], dflt: '5' }, not_left: { values: ['t18:00', 'd4'], dflt: 't18:00' }, new_place: { values: ['14', '30'], dflt: '30' }, quiet: { values: ['60', '120'], dflt: '60' }, late: { values: [], dflt: '22:00' }, low_batt: { values: ['10', '15', '20'], dflt: '15' } };
  const base = { mode: 'live', devices: 1, me: 'vida', people: [{ key: 'vida', name: 'Vida', self: true }, { key: 'devon', name: 'Devon', self: false }],
    places: [{ id: 'home', name: 'Home' }, { id: 'work', name: 'Work' }], home: 'home', on: [], opts: {}, options, quiet: null };
  const h = smartHtml(base);
  // Per person: 2 places × 2 + new, quiet, late, battery = 8.
  assert.equal((h.match(/type="checkbox"/g) || []).length, 16);
  // A pet (the collar) also gets "left Home" and "without Devon or Vida".
  const pet = smartHtml({ ...base, people: [{ key: 'miley', name: 'Miley', self: false, pet: true }] });
  assert.equal((pet.match(/type="checkbox"/g) || []).length, 10);
  assert.match(pet, /Collar battery low/); assert.match(pet, /without Devon or Vida/);
  assert.doesNotMatch(h, /without Devon or Vida<\/span>/, 'people do not get the dog switches');
  assert.equal((h.match(/ checked/g) || []).length, 0, 'default off');
  assert.ok(h.indexOf('<b>Devon</b>') < h.indexOf('<b>You</b>'));
  assert.match(h, /<option value="5" selected>5 min away<\/option>/);
  assert.match(h, /Not at Home by/);
  assert.match(h, /value="22:00"/);
  const on = smartHtml({ ...base, on: [{ person: 'devon', kind: 'eta', place_id: 'home' }, { person: 'devon', kind: 'quiet', place_id: null }], opts: { devon: { eta: '10' } } });
  assert.equal((on.match(/ checked/g) || []).length, 2);
  assert.match(on, /<option value="10" selected>/);
  assert.match(smartHtml({ ...base, mode: 'dry-run' }), /Dry run/);
  assert.match(smartHtml({ ...base, devices: 0 }), /no phone registered/);
  assert.match(smartHtml({ error: 'HTTP 500' }), /Could not load smart alerts/);
  assert.doesNotMatch(h, /Dry run|no phone registered/);
  assert.equal(OPT_LABEL.not_left('t17:30'), 'after 5:30 PM');
  assert.equal(OPT_LABEL.quiet('120'), 'quiet 2 hours');
  const pa = alertsHtml({ mode: 'live', devices: 1, people: [], places: [], prefs: [], quiet: null, status: null });
  assert.match(pa, /data-smart[^>]*>.*Smart alerts/);
});

test('wiring: server constructs, feeds, starts, reports and routes it; the web app routes #map/smart', () => {
  const src = readFileSync(join(here, '..', 'src', 'server.ts'), 'utf8');
  assert.match(src, /new SmartAlerts\(/);
  assert.match(src, /people\.onChange\(\(person\) => \{ void smartAlerts\.observe\(person\)/);
  assert.match(src, /smartAlerts\.start\(\)/);
  assert.match(src, /smartAlerts\.stop\(\)/);
  assert.match(src, /smart_alerts: smartAlerts\.stats\(\)/);
  assert.match(src, /registerSmartAlertRoutes\(app/);
  assert.match(src, /isPaused:/);
  const app = readFileSync(join(here, '..', 'web', 'assets', 'app.js'), 'utf8');
  assert.match(app, /sub === 'smart' \? 'smart'/);
  assert.match(app, /panel === 'smart'\) mountSmart\(\$\('view-smart'\)/);
  assert.match(app, /\[data-smart\]'\)\) \{ show_\('map\/smart'\)/);
  assert.match(app, /closest\('\.pa-row'\)/, 'the place-alert toggle finds its own row class');
  const html = readFileSync(join(here, '..', 'web', 'index.html'), 'utf8');
  assert.match(html, /id="view-smart"/);
  assert.match(html, /smart-alerts\.css\?v=\d+/);
});

// ------------------------------------------- end to end, real People ---

test('end to end through the REAL People visit machine: a drive home gives one "about N min" push', async () => {
  const { People } = await import('../dist/people.js');
  const dir = mkdtempSync(join(tmpdir(), 'casa-smart-e2e-'));
  dirs.push(dir);
  const fakeHa = { states: new Map(), onState: () => () => {}, areaOf: () => null, callService() { throw new Error('no HA service may be called'); } };
  const roster = [{ key: 'devon', name: 'Devon', ha_person: 'person.devon', trackers: ['device_tracker.d'], visible_to: ['admin'] },
    { key: 'vida', name: 'Vida', ha_person: 'person.vida', trackers: ['device_tracker.v'], visible_to: ['admin'] }];
  const people = new People(dir, roster, fakeHa, () => {});
  const home = people.upsertPlace({ name: 'Home', lat: HOME.lat, lon: HOME.lon, radius_m: 100, icon: 'home' });
  people.upsertPlace({ name: 'Work', lat: WORK.lat, lon: WORK.lon, radius_m: 150 });
  const sent = [];
  const clock = { now: 0 };
  const smart = new SmartAlerts({
    dataDir: dir, mode: 'live', tz: 'America/Chicago', people,
    viewers: () => [{ user: 'devon', role: 'admin', surfaceAllowed: true }], quietOf: () => null,
    push: { configured: () => true, sendToUser: async (user, payload) => { sent.push({ user, payload }); return { sent: 1, failed: 0, pruned: 0, errors: [] }; } },
    log: () => {}, now: () => clock.now, pick: () => 0,
  });
  const homeId = (home?.id) ?? people.places().find((p) => p.name === 'Home').id;
  smart.setOn('devon', 'vida', 'eta', homeId, true);
  const T0 = Date.now() - 20 * MIN;
  const fix = (t, p) => people.ingest({ person: 'vida', ts_ms: t, lat: p.lat, lon: p.lon, accuracy: 8, source: 'casa:ios' });
  clock.now = T0; fix(T0, WORK); await smart.observe('vida');
  for (let i = 0; i < 24; i++) {
    const t = T0 + 2 * MIN + i * 30_000;
    clock.now = t + 1000;
    const r = fix(t, at(HOME, 8000 - 450 * i));
    assert.notEqual(r.reason, 'rejected', JSON.stringify(r));
    await smart.observe('vida');
  }
  assert.equal(sent.length, 1, JSON.stringify(sent.map((s) => s.payload.aps.alert.title)));
  assert.match(sent[0].payload.aps.alert.title, /^Vida is about [45] min from Home 🚗$/);
  smart.stop(); people.close?.();
});
