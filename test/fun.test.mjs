/*
 * The Map's fun set (src/fun.ts, src/fun-text.ts, src/fun-routes.ts,
 * web/assets/fun-view.js): status / mood with expiry, the automatic driving
 * status, place badges, the weekly recap (paused people and paused stretches
 * excluded, deterministic tie-breaks), streaks, homecomings, the recap push
 * (opt-in, once a week, quiet hours), the API's permission rules and the
 * page markup. Fake clock throughout.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const F = await import('../dist/fun.js');
const { normStatus, statusUntil, autoStatus, badgeOf, unpaused, weekStats, buildRecap, streakCount, homecoming, Fun, localDay } = F;
const { dayRange } = await import('../dist/people.js');
const { recapPush, SUPERLATIVES, celebratePushLine } = await import('../dist/fun-text.js');
const V = await import('../web/assets/fun-view.js');
const MV = await import('../web/assets/map-view.js');

const TZ = 'America/Chicago';
const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const M_LAT = 1 / 111_195;
const HOME = { id: 'home', name: 'Home', lat: 41.5, lon: -93.6, radius_m: 100, icon: 'home', ha_zone: 'zone.home' };
const WORK = { id: 'work', name: 'Work', lat: 41.5 + 10_000 * M_LAT, lon: -93.6, radius_m: 150, icon: 'work', ha_zone: null };
const GYM = { id: 'ymca', name: 'YMCA', lat: 41.5 - 3000 * M_LAT, lon: -93.6, radius_m: 120, icon: null, ha_zone: null };
const PLACES = [HOME, WORK, GYM];
/** Sunday 29 Nov 2026, 18:30 in Chicago. */
const NOW = Date.parse('2026-11-30T00:30:00Z');

const fix = (ts, o, north = 0, speed = null) => ({ ts, lat: o.lat + north * M_LAT, lon: o.lon, accuracy: 10, speed });
/** Stay at `o` from a to b, a fix every `step`. */
const stay = (o, a, b, step = 30 * MIN) => { const out = []; for (let t = a; t <= b; t += step) out.push(fix(t, o)); return out; };
/** Drive north from `o` by `m` metres starting at `a`, a fix a minute at ~10 m/s. */
const driveN = (o, a, m) => { const out = []; const n = Math.ceil(m / 600); for (let i = 0; i <= n; i++) out.push(fix(a + i * MIN, o, Math.min(m, i * 600), 10)); return out; };

function harness({ tracks = {}, pauses = {}, paused = [], cfg, viewers, quiet = () => null, mode = 'live', now = () => NOW } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'casa-fun-'));
  const pushes = [];
  const logs = [];
  const list = cfg ?? [
    { key: 'devon', name: 'Devon Swartz', visible_to: ['admin', 'member'], ha_person: 'person.devon' },
    { key: 'vida', name: 'Vida Swartz', visible_to: ['admin', 'member'], ha_person: 'person.vida' },
    { key: 'miley', name: 'Miley', visible_to: ['admin', 'member'], ha_person: null },
  ];
  const people = {
    list: () => list,
    visibleTo: (role) => list.filter((p) => p.visible_to.includes(role)),
    places: () => PLACES,
    track: (key, from, to, max) => ({ track: (tracks[key] ?? []).filter((p) => p.ts >= from && p.ts < to).slice(0, max), truncated: false }),
    pauseWindows: (key, from, to) => (pauses[key] ?? []).map(([a, b]) => [Math.max(a, from), Math.min(b, to)]).filter(([a, b]) => b > a),
    isPaused: (key) => paused.includes(key),
  };
  const fun = new Fun({
    dataDir: dir, tz: TZ, mode, people, now,
    viewers: viewers ?? (() => [{ user: 'devon', role: 'admin', surfaceAllowed: true }, { user: 'vida', role: 'member', surfaceAllowed: true }]),
    quietOf: quiet,
    push: { sendToUser: async (user, payload) => { pushes.push({ user, payload }); return { sent: 1, failed: 0, pruned: 0, errors: [] }; } },
    log: (m) => logs.push(m),
  });
  return { fun, people, pushes, logs, done: () => { fun.stop(); rmSync(dir, { recursive: true, force: true }); } };
}

// ------------------------------------------------------------------ status --

test('status: normStatus keeps one emoji and ≤ 30 characters, and refuses the rest', () => {
  assert.deepEqual(normStatus('🍕', '  pizza   night '), { emoji: '🍕', text: 'pizza night' });
  assert.deepEqual(normStatus('', 'napping'), { emoji: '', text: 'napping' });
  assert.deepEqual(normStatus('👨‍👩‍👧', ''), { emoji: '👨‍👩‍👧', text: '' }, 'a ZWJ family is one grapheme');
  assert.deepEqual(normStatus('🍽️', 'Dinner out'), { emoji: '🍽️', text: 'Dinner out' });
  assert.match(normStatus('🍕🍕', 'x'), /single emoji/);
  assert.match(normStatus('A', 'x'), /single emoji/);
  assert.match(normStatus('', 'x'.repeat(31)), /at most 30/);
  assert.deepEqual(normStatus('', 'é'.repeat(30)), { emoji: '', text: 'é'.repeat(30) });
  assert.match(normStatus('', '   '), /emoji, some text/);
  assert.match(normStatus(5, 'x'), /emoji must be a string/);
  assert.deepEqual(normStatus('😴', 'line\nbreak'), { emoji: '😴', text: 'line break' });
});

test('status: expiry on a fake clock — 1 hour, end of the local day, until cleared', () => {
  let now = NOW;
  const h = harness({ now: () => now });
  try {
    assert.equal(statusUntil('1h', NOW, TZ), NOW + HOUR);
    assert.equal(statusUntil('today', NOW, TZ), Date.parse('2026-11-30T06:00:00Z'), 'local midnight in Chicago');
    assert.equal(statusUntil('cleared', NOW, TZ), null);
    assert.equal(h.fun.statusOf('devon'), null, 'no row = no status');
    h.fun.setStatus('devon', { emoji: '🍕', text: 'Pizza night' }, '1h', 'devon');
    assert.equal(h.fun.statusOf('devon').text, 'Pizza night');
    now += 59 * MIN; assert.ok(h.fun.statusOf('devon'));
    now += 2 * MIN; assert.equal(h.fun.statusOf('devon'), null, 'gone after an hour');
    h.fun.setStatus('vida', { emoji: '😴', text: 'Napping' }, 'today', 'vida');
    now = Date.parse('2026-11-30T05:59:00Z'); assert.ok(h.fun.statusOf('vida'));
    now = Date.parse('2026-11-30T06:00:00Z'); assert.equal(h.fun.statusOf('vida'), null, 'gone at midnight');
    h.fun.setStatus('vida', { emoji: '📚', text: 'Studying' }, 'cleared', 'vida');
    now += 30 * DAY; assert.equal(h.fun.statusOf('vida').text, 'Studying', 'until cleared means until cleared');
    assert.equal(h.fun.clearStatus('vida'), true);
    assert.equal(h.fun.statusOf('vida'), null);
    assert.equal(h.fun.clearStatus('vida'), false);
  } finally { h.done(); }
});

test('status: the automatic "🚗 Driving" only with the switch on, a fresh reading, not paused, at car speed', () => {
  const row = { speed_mps: 20, stale: false, paused: null };
  assert.deepEqual(autoStatus(row, true), { emoji: '🚗', text: 'Driving', auto: true });
  assert.equal(autoStatus(row, false), null, 'default off');
  assert.equal(autoStatus({ ...row, stale: true }, true), null);
  assert.equal(autoStatus({ ...row, paused: { since_ms: 1 } }, true), null);
  assert.equal(autoStatus({ ...row, speed_mps: 3 }, true), null, 'walking is not driving');
  assert.equal(autoStatus({ ...row, speed_mps: null }, true), null, 'unknown speed is not driving');
});

test('status: rowFun — paused people keep their own status but get no auto status, streaks or homecoming; storage migrates in place', () => {
  const h = harness({ paused: ['vida'] });
  try {
    h.fun.setStatus('vida', { emoji: '🎮', text: 'Gaming' }, 'today', 'vida');
    h.fun.setPersonPrefs('vida', { auto_drive: true, streaks: true });
    const r = h.fun.rowFun({ key: 'vida', speed_mps: 25, stale: false, paused: null });
    assert.equal(r.status.text, 'Gaming');
    assert.equal(r.auto, null);
    assert.deepEqual(r.streaks, []);
    h.fun.setPersonPrefs('devon', { auto_drive: true });
    assert.equal(h.fun.rowFun({ key: 'devon', speed_mps: 25, stale: false, paused: null }).auto.text, 'Driving');
    assert.equal(h.fun.rowFun({ key: 'devon', speed_mps: 25, stale: false, paused: null }).status, null);
    // A second instance on the same database sees the same rows (CREATE TABLE IF NOT EXISTS).
    const src = readFileSync(new URL('../src/fun.ts', import.meta.url), 'utf8');
    assert.deepEqual([...src.matchAll(/CREATE TABLE IF NOT EXISTS (\w+)/g)].map((m) => m[1]).sort(), ['fun_person', 'fun_recap_sent', 'fun_viewer', 'person_status']);
    assert.doesNotMatch(src, /DROP TABLE|ALTER TABLE/);
  } finally { h.done(); }
});

// ------------------------------------------------------------ place badges --

test('badges: the editor kind first, else the name guess, else null', () => {
  assert.equal(badgeOf({ name: 'Anything', icon: 'church' }), 'church');
  assert.equal(badgeOf({ name: 'YMCA', icon: null }), 'gym');
  assert.equal(badgeOf({ name: 'Downtown YMCA', icon: 'other' }), 'gym', "'other' still lets the name guess");
  assert.equal(badgeOf({ name: "Grandma's", icon: null }), 'family');
  assert.equal(badgeOf({ name: 'Springfield, IL', icon: null }), 'town');
  assert.equal(badgeOf({ name: 'Costco', icon: null }), 'store');
  assert.equal(badgeOf({ name: 'Lincoln Elementary', icon: null }), 'school');
  assert.equal(badgeOf({ name: 'The office', icon: null }), 'work');
  assert.equal(badgeOf({ name: 'Zorblax', icon: null }), null);
  const pg = (k) => ({ home: 'home', gym: 'exercise', store: 'shopping_cart', family: 'group' }[k] || 'place');
  assert.equal(V.badgeGlyph({ icon: null, badge: 'town' }, pg), 'location_city');
  assert.equal(V.badgeGlyph({ icon: null, badge: 'food' }, pg), 'restaurant');
  assert.equal(V.badgeGlyph({ icon: null, badge: 'gym' }, pg), 'exercise');
  assert.equal(V.badgeGlyph({ icon: 'home', badge: 'gym' }, pg), 'home', 'the editor kind wins');
  assert.equal(V.badgeGlyph({ icon: null, badge: null }, pg), 'place');
});

test('badges: every glyph a badge can draw exists in the icon set', async () => {
  const { ICONS } = await import('../web/assets/icons.js');
  const { placeGlyph } = await import('../web/assets/places.js');
  for (const b of F.BADGE_KINDS) assert.ok(ICONS[V.badgeGlyph({ icon: null, badge: b }, placeGlyph)], b);
  assert.ok(ICONS.celebration, 'the Map → Fun button glyph');
  assert.match(MV.mapShellHtml(), /data-map-fun/);
});

// -------------------------------------------------------------- aggregation --

test('unpaused: cuts paused stretches out of a window', () => {
  assert.deepEqual(unpaused(0, 100, []), [[0, 100]]);
  assert.deepEqual(unpaused(0, 100, [[20, 30], [50, 60]]), [[0, 20], [30, 50], [60, 100]]);
  assert.deepEqual(unpaused(0, 100, [[-10, 10], [90, 200]]), [[10, 90]]);
  assert.deepEqual(unpaused(0, 100, [[0, 100]]), []);
  assert.deepEqual(unpaused(0, 100, [[40, 60], [50, 70]]), [[0, 40], [70, 100]], 'overlapping pauses');
});

const wk = (o) => ({ miles: 0, drives: 0, longest_mi: 0, top_mph: null, home_h: 0, places: [], ...o });

test('recap: superlatives are deterministic — highest value, ties by name then key; a quiet week awards nothing', () => {
  const r = buildRecap([
    { key: 'b', name: 'Vida', week: wk({ miles: 40, longest_mi: 12, home_h: 90 }) },
    { key: 'a', name: 'Devon', week: wk({ miles: 40, longest_mi: 20, home_h: 90, places: [{ id: 'w', name: 'Work', visits: 5, dwell_ms: 1 }, { id: 'g', name: 'Gym', visits: 2, dwell_ms: 1 }] }) },
  ], 0, 7 * DAY);
  const by = Object.fromEntries(r.superlatives.map((s) => [s.key, s.person]));
  assert.equal(by.road_warrior, 'a', 'tied miles: Devon before Vida by name');
  assert.equal(by.long_hauler, 'a');
  assert.equal(by.homebody, 'a', 'tied hours: by name');
  assert.equal(by.explorer, 'a');
  assert.deepEqual(r.people.map((p) => p.key), ['a', 'b'], 'people in name order');
  assert.equal(r.household.miles, 80);
  assert.equal(r.household.top_place.name, 'Work');
  // Same input in another order: same answer.
  const r2 = buildRecap([...[
    { key: 'a', name: 'Devon', week: wk({ miles: 40, longest_mi: 20, home_h: 90 }) },
    { key: 'b', name: 'Vida', week: wk({ miles: 40, longest_mi: 12, home_h: 90 }) },
  ]].reverse(), 0, 1);
  assert.equal(r2.superlatives.find((s) => s.key === 'road_warrior').person, 'a');
  // Same name: the key decides.
  const r3 = buildRecap([{ key: 'z', name: 'Sam', week: wk({ miles: 5 }) }, { key: 'y', name: 'Sam', week: wk({ miles: 5 }) }], 0, 1);
  assert.equal(r3.superlatives[0].person, 'y');
  const quiet = buildRecap([{ key: 'a', name: 'Devon', week: wk({ miles: 0.4, home_h: 0.5 }) }], 0, 1);
  assert.deepEqual(quiet.superlatives, [], 'no crown for a zero');
  assert.match(recapPush({ miles: 0, top_place: null }).body, /quiet week/i);
  for (const s of Object.values(SUPERLATIVES)) assert.doesNotMatch(`${s.title} ${s.why('1')}`, /least|only|worst|lazy|slow/i, 'no shaming words');
});

/** A week: Devon commutes on two days; Vida is home all week (with a 4 h pause on Wednesday); Miley is the dog. */
function weekTracks() {
  const from = NOW - 7 * DAY;
  const devon = [...stay(HOME, from, from + 2 * DAY)];
  for (const d of [2, 4]) {
    const a = from + d * DAY + 8 * HOUR;
    devon.push(...stay(HOME, from + d * DAY, a - MIN), ...driveN(HOME, a, 10_000), ...stay(WORK, a + 18 * MIN, a + 8 * HOUR));
  }
  const vida = stay(HOME, from, NOW - 10 * MIN, 20 * MIN);
  const pause = [from + 3 * DAY, from + 3 * DAY + 4 * HOUR];
  const vidaPaused = vida.filter((p) => !(p.ts >= pause[0] && p.ts < pause[1]));
  return { devon, vida, vidaPaused, pause };
}

test('recap: through the engine — paused people, hidden stats and trackers are left out; a past pause is not counted as time at home', () => {
  const t = weekTracks();
  const base = harness({ tracks: { devon: t.devon, vida: t.vida, miley: t.vida } });
  const h = harness({ tracks: { devon: t.devon, vida: t.vidaPaused, miley: t.vida }, pauses: { vida: [t.pause] } });
  try {
    const r0 = base.fun.recap(['devon', 'vida', 'miley']);
    assert.deepEqual(r0.people.map((p) => p.key), ['devon', 'vida'], 'the dog is not ranked');
    const devon = r0.people.find((p) => p.key === 'devon');
    assert.equal(devon.drives, 2);
    assert.ok(devon.miles > 12 && devon.miles < 13.5, `two 10 km drives ≈ 12.4 mi, got ${devon.miles}`);
    assert.equal(devon.places[0].name, 'Work');
    assert.equal(r0.superlatives.find((s) => s.key === 'road_warrior').person, 'devon');
    assert.equal(r0.superlatives.find((s) => s.key === 'homebody').person, 'vida');

    const r1 = h.fun.recap(['devon', 'vida', 'miley']);
    const v0 = r0.people.find((p) => p.key === 'vida').home_h;
    const v1 = r1.people.find((p) => p.key === 'vida').home_h;
    assert.ok(v0 - v1 >= 3.9 && v0 - v1 <= 4.6, `the 4 h pause is cut out (was ${v0}, now ${v1})`);

    h.fun.setPersonPrefs('devon', { hide_stats: true });
    assert.deepEqual(h.fun.recap(['devon', 'vida']).people.map((p) => p.key), ['vida'], 'hidden stats');
    assert.deepEqual(h.fun.recap(['devon']).people, [], 'only the people asked for (the viewer may see)');
  } finally { base.done(); h.done(); }
  const hp = harness({ tracks: { devon: t.devon, vida: t.vida }, paused: ['devon'] });
  try { assert.deepEqual(hp.fun.recap(['devon', 'vida']).people.map((p) => p.key), ['vida'], 'paused now = not in the recap'); } finally { hp.done(); }
});

// ----------------------------------------------------------------- streaks --

test('streaks: streakCount steps over today-pending and paused days, stops at the first miss', () => {
  assert.equal(streakCount(['pending', 'yes', 'yes', 'no', 'yes']), 2);
  assert.equal(streakCount(['yes', 'skip', 'yes', 'yes', 'no']), 3);
  assert.equal(streakCount(['no', 'yes']), 0);
  assert.equal(streakCount([]), 0);
});

function streakTracks() {
  const pts = [];
  for (let i = 1; i <= 6; i++) {
    const d = dayRange(localDay(NOW - i * DAY, TZ), TZ).start;
    if (i !== 2 && i <= 4) pts.push(...stay(GYM, d + 17 * HOUR, d + 17 * HOUR + 40 * MIN, 10 * MIN));   // gym on days 1, 3, 4
    pts.push(...stay(i === 5 ? WORK : HOME, d + 20 * HOUR, d + 21 * HOUR, 20 * MIN));               // home by 22:00 on 1–4 and 6
  }
  return pts;
}

test('streaks: opt-in; gym days in a row and home by a time; a paused day neither counts nor breaks; hidden stats hide them', () => {
  const pts = streakTracks();
  const d2 = dayRange(localDay(NOW - 2 * DAY, TZ), TZ);
  const h = harness({ tracks: { devon: pts.filter((p) => !(p.ts >= d2.start && p.ts < d2.end)) }, pauses: { devon: [[d2.start, d2.end]] } });
  const nopause = harness({ tracks: { devon: pts.filter((p) => !(p.ts >= d2.start && p.ts < d2.end)) } });
  try {
    const row = { key: 'devon', speed_mps: null, stale: false, paused: null };
    assert.deepEqual(h.fun.rowFun(row).streaks, [], 'default off');
    h.fun.setPersonPrefs('devon', { streaks: true });
    const s = h.fun.rowFun(row).streaks;
    const gym = s.find((x) => x.kind === 'gym');
    const hb = s.find((x) => x.kind === 'home_by');
    assert.equal(gym.count, 3, 'days 1, 3, 4 with day 2 paused');
    assert.equal(gym.text, '3 days in a row at YMCA');
    assert.equal(hb.count, 3, 'home by 10 PM on days 1, 3, 4; day 5 at work');
    assert.match(hb.text, /Home by 10 PM/);
    nopause.fun.setPersonPrefs('devon', { streaks: true });
    assert.equal(nopause.fun.rowFun(row).streaks.find((x) => x.kind === 'gym'), undefined, 'without the pause day 2 is a miss: a streak of 1 is not shown');
    h.fun.setPersonPrefs('devon', { hide_stats: true });
    assert.deepEqual(h.fun.rowFun(row).streaks, [], 'hidden');
  } finally { h.done(); nopause.done(); }
});

// -------------------------------------------------------------- homecoming --

test('homecoming: big after ≥ 2 h away or ≥ 50 miles; not after a quick errand; never across a pause; null without evidence', () => {
  const arrive = NOW;
  const trip = [...stay(HOME, arrive - 6 * HOUR, arrive - 5 * HOUR), ...driveN(HOME, arrive - 5 * HOUR + MIN, 10_000), ...stay(WORK, arrive - 4 * HOUR, arrive - 30 * MIN)];
  const big = homecoming(trip, PLACES, HOME, arrive, []);
  assert.equal(big.big, true);
  assert.ok(big.away_ms >= 5 * HOUR - MIN && big.away_ms <= 5 * HOUR + MIN, String(big.away_ms));
  const errand = [...stay(HOME, arrive - 3 * HOUR, arrive - 40 * MIN), fix(arrive - 20 * MIN, WORK)];
  assert.equal(homecoming(errand, PLACES, HOME, arrive, []).big, false);
  assert.equal(homecoming(trip, PLACES, HOME, arrive, [[arrive - 3 * HOUR, arrive - 2 * HOUR]]), null, 'a private stretch is not celebrated');
  assert.equal(homecoming([], PLACES, HOME, arrive, []), null);
  assert.equal(homecoming(stay(HOME, arrive - 3 * HOUR, arrive - 2 * MIN), PLACES, HOME, arrive, []), null, 'never left');
  assert.match(celebratePushLine(5 * HOUR, 12), /5 hours/);
  assert.match(celebratePushLine(5 * HOUR, 120), /120-mile/);
});

test('homecoming: on the row only for a fresh arrival at Home, and the arrival-push cheer only for a viewer who opted in', () => {
  const trip = [...stay(HOME, NOW - 6 * HOUR, NOW - 5 * HOUR), ...driveN(HOME, NOW - 5 * HOUR + MIN, 10_000), ...stay(WORK, NOW - 4 * HOUR, NOW - 30 * MIN)];
  const h = harness({ tracks: { devon: trip } });
  try {
    const row = { key: 'devon', place_id: 'home', since_ms: NOW - 2 * MIN, speed_mps: 0, stale: false, paused: null };
    assert.equal(h.fun.rowFun(row).homecoming.big, true);
    assert.equal(h.fun.rowFun({ ...row, since_ms: NOW - 40 * MIN }).homecoming, null, 'not fresh');
    assert.equal(h.fun.rowFun({ ...row, place_id: 'work' }).homecoming, null, 'not Home');
    assert.equal(h.fun.cheer('devon', 'home', NOW - 2 * MIN, 'vida'), null, 'default off');
    h.fun.setViewerPrefs('vida', { celebrate_push: true });
    assert.match(h.fun.cheer('devon', 'home', NOW - 2 * MIN, 'vida'), /Back after 5 hours out 🎉/);
    assert.equal(h.fun.cheer('devon', 'work', NOW - 2 * MIN, 'vida'), null);
  } finally { h.done(); }
});

// --------------------------------------------------------------- recap push --

test('recap push: opt-in, on the viewer\'s day and time, once a week, quiet hours respected, dry-run sends nothing', async () => {
  let now = NOW;
  const q = { v: null };
  const h = harness({ now: () => now, quiet: () => q.v, tracks: weekTracks() });
  try {
    assert.deepEqual(await h.fun.tick(), [], 'nobody opted in');
    h.fun.setViewerPrefs('devon', { recap_push: true });
    q.v = { start: '18:00', end: '19:00' };
    assert.deepEqual(await h.fun.tick(), [], 'quiet hours');
    q.v = null;
    assert.deepEqual(await h.fun.tick(), ['devon']);
    assert.equal(h.pushes.length, 1);
    assert.equal(h.pushes[0].payload.aps.alert.title, 'Your week together 🗓️');
    assert.equal(h.pushes[0].payload.casa_url, 'casa://map/fun');
    assert.doesNotMatch(JSON.stringify(h.pushes[0].payload), /mph|\d+\.\d{3}/, 'no speed or coordinate in a push');
    assert.deepEqual(await h.fun.tick(), [], 'once a week');
    now += DAY; assert.deepEqual(await h.fun.tick(), [], 'Monday');
    h.fun.setViewerPrefs('vida', { recap_push: true, recap_day: 1, recap_time: '17:00' });
    assert.deepEqual(await h.fun.tick(), ['vida'], 'Monday 18:30 is inside Vida\'s 17:00 window');
    now += 3 * HOUR; h.fun.setViewerPrefs('devon', { recap_day: 1, recap_time: '18:00' });
    assert.deepEqual(await h.fun.tick(), [], 'three hours late is too late');
  } finally { h.done(); }
  const d = harness({ mode: 'dry-run' });
  try {
    d.fun.setViewerPrefs('devon', { recap_push: true });
    assert.deepEqual(await d.fun.tick(), ['devon']);
    assert.equal(d.pushes.length, 0);
    assert.ok(d.logs.some((l) => /DRY RUN/.test(l)));
  } finally { d.done(); }
  const off = harness({ viewers: () => [{ user: 'devon', role: 'admin', surfaceAllowed: false }] });
  try { off.fun.setViewerPrefs('devon', { recap_push: true }); assert.deepEqual(await off.fun.tick(), [], 'no Map surface, no recap'); } finally { off.done(); }
});

// ---------------------------------------------------------------- the API --

test('API: status is set by the person only, cleared by them or an admin; prefs validated; 404 outside the people you can see', async () => {
  const { default: Fastify } = await import('fastify');
  const { registerFunRoutes } = await import('../dist/fun-routes.js');
  const h = harness({ tracks: weekTracks() });
  const audited = [];
  const mk = (principal, open = true, people = h.people) => {
    const app = Fastify();
    app.addHook('preHandler', (req, _rep, done) => { req.principal = principal; done(); });
    registerFunRoutes(app, { fun: h.fun, people, audit: { log: (e) => audited.push(e) }, surfaceAllowed: () => open, quietOf: () => null, devicesFor: () => 1 });
    return app;
  };
  const devon = mk({ user: 'devon', role: 'admin', device: 'd' });
  const vida = mk({ user: 'vida', role: 'member', device: 'v' });
  const hidden = mk({ user: 'vida', role: 'member', device: 'v' }, true, { ...h.people, visibleTo: () => [{ key: 'vida', name: 'Vida' }] });
  try {
    let r = await vida.inject({ method: 'GET', url: '/api/v1/fun' });
    assert.equal(r.statusCode, 200);
    let d = r.json();
    assert.equal(d.me, 'vida');
    assert.deepEqual(d.person, { auto_drive: false, streaks: false, hide_stats: false, home_by: '22:00' }, 'everything about yourself starts off (the speed chip is the driving signal)');
    assert.deepEqual(d.viewer, { recap_push: false, recap_day: 0, recap_time: '18:00', celebrate: true, celebrate_push: false }, 'only the in-app cheer starts on');
    r = await vida.inject({ method: 'PUT', url: '/api/v1/people/vida/status', payload: { emoji: '😴', text: 'Napping', for: '1h' } });
    assert.equal(r.statusCode, 200);
    assert.equal(r.json().status.until_ms, NOW + HOUR);
    assert.equal((await devon.inject({ method: 'PUT', url: '/api/v1/people/vida/status', payload: { text: 'hi' } })).statusCode, 403, 'not even an admin sets someone else\'s');
    assert.equal((await vida.inject({ method: 'PUT', url: '/api/v1/people/vida/status', payload: { emoji: 'ab', text: 'x' } })).statusCode, 400);
    assert.equal((await vida.inject({ method: 'PUT', url: '/api/v1/people/vida/status', payload: { text: 'x', for: 'forever' } })).statusCode, 400);
    h.fun.setStatus('devon', { emoji: '💼', text: 'Busy' }, 'today', 'devon');
    assert.equal((await vida.inject({ method: 'DELETE', url: '/api/v1/people/devon/status' })).statusCode, 403, 'a member cannot clear someone else\'s');
    assert.equal((await devon.inject({ method: 'DELETE', url: '/api/v1/people/vida/status' })).statusCode, 200, 'an admin can');
    assert.equal(h.fun.statusOf('vida'), null);
    assert.equal((await hidden.inject({ method: 'DELETE', url: '/api/v1/people/devon/status' })).statusCode, 404, 'someone you cannot see');
    assert.equal((await hidden.inject({ method: 'PUT', url: '/api/v1/people/devon/status', payload: { text: 'x' } })).statusCode, 404);
    r = await vida.inject({ method: 'PUT', url: '/api/v1/fun', payload: { person: { streaks: true, home_by: '21:30' }, viewer: { recap_push: true, recap_day: 6 } } });
    assert.equal(r.statusCode, 200);
    d = r.json();
    assert.equal(d.person.streaks, true); assert.equal(d.person.home_by, '21:30'); assert.equal(d.viewer.recap_day, 6);
    assert.equal(h.fun.personPrefs('devon').streaks, false, 'only my own person');
    for (const bad of [{ person: { streaks: 'yes' } }, { viewer: { recap_day: 7 } }, { viewer: { recap_time: '25:00' } }, { person: { teleport: true } }, {}]) {
      assert.equal((await vida.inject({ method: 'PUT', url: '/api/v1/fun', payload: bad })).statusCode, 400, JSON.stringify(bad));
    }
    r = await hidden.inject({ method: 'GET', url: '/api/v1/fun/recap' });
    assert.deepEqual(r.json().people.map((p) => p.key), ['vida'], 'the recap shows only people the viewer may see');
    r = await devon.inject({ method: 'GET', url: '/api/v1/fun/recap' });
    assert.deepEqual(r.json().people.map((p) => p.key), ['devon', 'vida']);
    const closed = mk({ user: 'vida', role: 'member' }, false);
    assert.equal((await closed.inject({ method: 'GET', url: '/api/v1/fun' })).statusCode, 404);
    assert.equal((await closed.inject({ method: 'GET', url: '/api/v1/fun/recap' })).statusCode, 404);
    assert.ok(audited.some((e) => e.method === 'PUT /api/v1/people/:key/status'));
  } finally { await devon.close(); await vida.close(); await hidden.close(); h.done(); }
});

test('wiring: server builds Fun, registers its routes, hands rows and places their fun fields, and place alerts their cheer', () => {
  const server = readFileSync(new URL('../src/server.ts', import.meta.url), 'utf8');
  assert.match(server, /new Fun\(/);
  assert.match(server, /registerFunRoutes\(app/);
  assert.match(server, /cheer: \(person, placeId, arrivedMs, viewer\)/);
  assert.match(server, /fun\.start\(\)/);
  const routes = readFileSync(new URL('../src/routes.ts', import.meta.url), 'utf8');
  assert.match(routes, /badge: badgeOf\(q\)/);
  assert.match(routes, /can_status: x\.key === p\.user/);
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  assert.match(html, /fun\.css\?v=123/);
  assert.match(html, /id="view-fun"/);
});

// --------------------------------------------------------------- the page --

const person = (o = {}) => ({ key: 'devon', name: 'Devon Swartz', kind: 'person', place_id: null, since_ms: NOW - HOUR, last_ms: NOW - 30_000,
  lat: 41.5, lon: -93.6, speed_mps: null, stale: false, paused: null, is_me: true, ...o });

test('page: moods — driving, asleep at Home late, just arrived; none when paused or stale', () => {
  assert.deepEqual(V.moodOf(person({ speed_mps: 20 }), NOW, 14), ['fun-drive']);
  assert.deepEqual(V.moodOf(person({ place_id: 'home' }), NOW, 23), ['fun-zzz']);
  assert.deepEqual(V.moodOf(person({ place_id: 'home' }), NOW, 3), ['fun-zzz']);
  assert.deepEqual(V.moodOf(person({ place_id: 'home' }), NOW, 15), []);
  assert.deepEqual(V.moodOf(person({ place_id: 'work', since_ms: NOW - 2 * MIN }), NOW, 15), ['fun-arrive']);
  assert.deepEqual(V.moodOf(person({ speed_mps: 20, paused: { since_ms: 1 } }), NOW, 14), []);
  assert.deepEqual(V.moodOf(person({ speed_mps: 20, stale: true }), NOW, 14), []);
  assert.match(V.moodBadgeHtml(['fun-zzz']), /fun-z/);
});

test('page: the marker carries the status bubble and mood class; the row a chip; markup escaped', () => {
  const p = person({ speed_mps: 20, fun: { status: { emoji: '🍕', text: '<b>pizza</b>', until_ms: null }, auto: null, streaks: [], homecoming: null } });
  const pin = MV.pinHtml(p, '200 85%', 'DS', NOW, {});
  assert.match(pin, /people-mk[^"]*fun-drive/);
  assert.match(pin, /class="fun-bub"[^>]*>🍕 &lt;b&gt;pizza&lt;\/b&gt;</);
  assert.match(MV.pinHtml(p, '200 85%', 'DS', NOW, {}, true), /class="fun-bub"[^>]*>🍕</, 'fanned out: the emoji alone');
  const auto = { ...p, fun: { ...p.fun, auto: { emoji: '🚗', text: 'Driving', auto: true } } };
  assert.match(V.statusBubbleHtml(auto), /class="fun-bub"[^>]*>🍕/, 'the automatic "Driving" never shows: the speed chip is the driving signal');
  assert.doesNotMatch(MV.pinHtml(auto, '200 85%', 'DS', NOW, {}) + MV.memberRow(auto, '200 85%', 'DS', NOW, {}), /Driving/);
  assert.equal(V.statusBubbleHtml({ ...auto, fun: { ...auto.fun, status: null } }), '', 'auto alone: no bubble');
  assert.equal(V.statusBubbleHtml(person()), '', 'no fun field (older server): nothing');
  assert.match(MV.memberRow(p, '200 85%', 'DS', NOW, {}), /fun-chip/);
  const arrived = person({ place_id: 'home', since_ms: NOW - MIN, fun: null });
  assert.match(MV.pinHtml(arrived, '200 85%', 'DS', NOW, {}), /fun-ring/);
  const css = readFileSync(new URL('../web/assets/fun.css', import.meta.url), 'utf8');
  assert.match(css, /prefers-reduced-motion: reduce/);
  assert.doesNotMatch(css.replace(/@media \(prefers-reduced-motion[\s\S]*?\n\}/, ''), /@keyframes[^{]+\{[^}]*\b(width|height|top|left|margin|box-shadow)\s*:/, 'keyframes animate transform/opacity only');
});

test('page: the card shows status, streaks, Set/Clear by permission; cheers once, only when on', () => {
  const f = { status: { emoji: '😴', text: 'Napping', until_ms: null }, auto: null, streaks: [{ kind: 'gym', count: 3, emoji: '💪', text: '3 days in a row at YMCA' }], homecoming: null };
  const mine = V.funCardHtml(person({ fun: f, can_status: true, can_clear_status: true }));
  assert.match(mine, /Napping/); assert.match(mine, /3 days in a row at YMCA/); assert.match(mine, /data-fun-open/); assert.match(mine, /data-fun-clear="devon"/);
  const theirs = V.funCardHtml(person({ fun: f, can_status: false, can_clear_status: false }));
  assert.doesNotMatch(theirs, /data-fun-open|data-fun-clear/);
  const hc = { at_ms: NOW, away_ms: 5 * HOUR, miles: 12, big: true };
  const ppl = [person({ fun: { ...f, homecoming: hc } }), person({ key: 'vida', paused: { since_ms: 1 }, fun: { ...f, homecoming: hc } })];
  assert.deepEqual(V.cheersDue(ppl, { celebrate: true }, new Set()).map((p) => p.key), ['devon'], 'never for a paused person');
  assert.deepEqual(V.cheersDue(ppl, { celebrate: false }, new Set()), [], 'opted out');
  assert.deepEqual(V.cheersDue(ppl, { celebrate: true }, new Set([`devon@${NOW}`])), [], 'once');
  assert.equal(V.toastText(ppl[0]), 'Welcome home, Devon! 🎉');
});

test('page: the Fun screen — status form, every opt-in off by default, recap card', () => {
  const d = { mode: 'live', devices: 1, me: 'devon', status: null, person: { auto_drive: false, streaks: false, hide_stats: false, home_by: '22:00' },
    viewer: { recap_push: false, recap_day: 0, recap_time: '18:00', celebrate: true, celebrate_push: false }, presets: [{ emoji: '🍕', text: 'Pizza night' }],
    status_for: ['1h', 'today', 'cleared'], weekdays: ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'], quiet: null };
  const html = V.funHtml(d, null);
  assert.match(html, /data-form="fstatus"/);
  assert.match(html, /maxlength="30"/);
  const checked = [...html.matchAll(/data-fun-key="(\w+)" checked/g)].map((m) => m[1]);
  assert.deepEqual(checked, ['celebrate'], 'only the in-app cheer is on by default');
  assert.match(html, /Week in review/);
  const r = buildRecap([{ key: 'a', name: 'Devon Swartz', week: wk({ miles: 40, drives: 3, longest_mi: 20, top_mph: 61, home_h: 90, places: [{ id: 'w', name: 'Work', visits: 5, dwell_ms: 1 }] }) }], NOW - 7 * DAY, NOW);
  const rh = V.recapHtml(r);
  assert.match(rh, /Road warrior/); assert.match(rh, /61 mph/); assert.match(rh, /favourite spot <b>Work/);
  assert.match(V.recapHtml({ error: 'boom' }), /Could not load the week: boom/, 'a failure says so');
  assert.match(V.funHtml({ ...d, me: null, person: null }, null), /For me/);
  assert.doesNotMatch(V.funHtml({ ...d, me: null, person: null }, null), /Your status|About me/, 'not on the map: nothing about me to set');
});

// ------------------------------------------------------------ together (B7) --

test('recap.together: both at home, paused time excluded, null for a third person or hidden stats; push says "Together this week"', async () => {
  const from = NOW - 7 * DAY;
  const t = { devon: stay(HOME, from, NOW, 6 * HOUR), vida: stay(HOME, from, NOW, 6 * HOUR) };
  const h = harness({ tracks: t });
  const p = harness({ tracks: t, pauses: { vida: [[NOW - 4 * DAY, NOW - 3 * DAY]] } });
  try {
    const r = h.fun.recap(['devon', 'vida']);
    assert.ok(r.together.home_h > 160, `a week at home together, got ${r.together.home_h}`);
    assert.match(r.together.line, /h together at home$/);
    const rp = p.fun.recap(['devon', 'vida']);
    assert.ok(r.together.home_h - rp.together.home_h > 23 && r.together.home_h - rp.together.home_h < 25, 'the paused day is not counted');
    assert.equal(h.fun.recap(['devon']).together, null, 'one person: nothing to be together with');
    h.fun.setPersonPrefs('vida', { hide_stats: true });
    assert.equal(h.fun.recap(['devon', 'vida']).together, null, 'hidden stats leave the pair');
    const q = harness({ tracks: t, now: () => NOW });
    q.fun.setViewerPrefs('devon', { recap_push: true });
    assert.deepEqual(await q.fun.tick(), ['devon']);
    assert.match(q.pushes[0].payload.aps.alert.body, /^Together this week: .*h together at home/);
    q.done();
  } finally { h.done(); p.done(); }
});
