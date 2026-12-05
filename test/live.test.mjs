/*
 * CasaHub 1.0.2 server side (docs/ios-bundle.md): the glance for widgets and
 * Siri (src/glance.ts), Live Activities for "heading home" and "on my way"
 * (src/live.ts) against a FAKE APNs, their routes (src/live-routes.ts), the
 * device credential's widened allowlist (src/devicecreds.ts), and the APNs
 * liveactivity headers (src/push.ts).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';

const G = await import('../dist/glance.js');
const L = await import('../dist/live.js');
const { registerLiveRoutes } = await import('../dist/live-routes.js');
const { registerMessageRoutes } = await import('../dist/messages-routes.js');
const D = await import('../dist/devicecreds.js');
const P = await import('../dist/push.js');

const T0 = Date.UTC(2026, 11, 4, 14, 12); // 8:12 AM in America/Chicago
const TZ = 'America/Chicago';
const HOME = { id: 'home', name: 'Home', lat: 30, lon: -97, radius_m: 100, icon: null, ha_zone: 'zone.home' };
const WORK = { id: 'work', name: 'Work', lat: 30.2, lon: -97, radius_m: 150, icon: null, ha_zone: null };
const ROSTER = [
  { key: 'devon', name: 'Devon Swartz', visible_to: ['admin', 'member'] },
  { key: 'vida', name: 'Vida Wolff', visible_to: ['admin', 'member'] },
  { key: 'miley', name: 'Miley', visible_to: ['admin', 'member'] },
  { key: 'secret', name: 'Admin Only', visible_to: ['admin'] },
];
const USERS = [
  { user: 'devon', role: 'admin', surfaceAllowed: true },
  { user: 'vida', role: 'member', surfaceAllowed: true },
  { user: 'secret', role: 'admin', surfaceAllowed: true },
  { user: 'guest', role: 'guest', surfaceAllowed: false },
];

function liveRow(key, over = {}) {
  const pc = ROSTER.find((p) => p.key === key);
  return {
    key, name: pc.name, state: 'away', place_id: null, place_name: null, since_ms: T0 - 3_600_000,
    lat: 29.9, lon: -97, accuracy: 10, distance_m: null, bearing: null, battery: 54, battery_state: null,
    geocode: null, last_ms: T0 - 30_000, speed_mps: null, speed_src: null, stale: false, held: false, gap: false,
    source: 'casa', kind: key === 'miley' ? 'tracker' : 'person', locate: true, paused: null, ...over,
  };
}

/** A drive due north toward Home at `mps`, one fix every 30 s, ending at `endLat` at time `endMs`. */
function drive(endLat, endMs, { n = 8, mps = 15 } = {}) {
  const step = (mps * 30) / 111_195;
  return Array.from({ length: n }, (_, i) => ({ ts: endMs - (n - 1 - i) * 30_000, lat: endLat - (n - 1 - i) * step, lon: -97, accuracy: 10 }));
}

function world() {
  const w = {
    now: T0,
    rows: { devon: liveRow('devon', { state: 'home', place_id: 'home', place_name: 'Home', lat: 30, lon: -97 }), vida: liveRow('vida'), miley: liveRow('miley', { state: 'home', place_id: 'home', place_name: 'Home', battery: 41 }), secret: liveRow('secret') },
    tracks: { vida: [], devon: [], miley: [], secret: [] },
    paused: new Set(),
    places: [HOME, WORK],
  };
  w.people = {
    list: () => ROSTER,
    live: () => ROSTER.map((p) => w.rows[p.key]),
    visibleTo: (role) => ROSTER.filter((p) => p.visible_to.includes(role)),
    track: (key, from, to) => ({ track: (w.tracks[key] ?? []).filter((p) => p.ts >= from && p.ts <= to), truncated: false }),
    places: () => w.places,
    isPaused: (k) => w.paused.has(k),
  };
  return w;
}

function fakeApns({ status = 200, body = '' } = {}) {
  const sent = [];
  return {
    sent,
    configured: () => true,
    async sendLive(token, payload, priority) { sent.push({ token, payload, priority }); return typeof status === 'function' ? status(token) : { status, body }; },
  };
}

function engine(w, push = fakeApns(), cfg = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'casa-live-'));
  const logs = [];
  const live = new L.LiveActivities({ dataDir: dir, people: w.people, viewers: () => USERS, push, log: (m) => logs.push(m), now: () => w.now, cfg });
  return { live, push, logs };
}

/** Put Vida on a drive toward Home whose newest fix is now, and move the clock. */
function step(w, endLat) {
  w.tracks.vida = drive(endLat, w.now);
  const last = w.tracks.vida.at(-1);
  w.rows.vida = { ...w.rows.vida, lat: last.lat, lon: last.lon, last_ms: last.ts, stale: false };
}

// ------------------------------------------------------------ the glance ---

test('glance words: place + since + battery, home, private variant, stale, silence, pause', () => {
  const clock = G.clockFmt(TZ);
  const at = G.glanceItem(liveRow('vida', { state: 'Work', place_id: 'work', place_name: 'Work', since_ms: T0, battery: 54 }), { isMe: false, now: T0 + 60_000, clock, eta: null });
  assert.equal(at.line, 'at Work since 8:12 · 54%');
  assert.equal(at.line_private, 'Out since 8:12 · 54%');
  assert.equal(at.say_where, 'Vida is at Work since 8:12. Battery 54 percent.');

  const home = G.glanceItem(liveRow('miley', { state: 'home', place_id: 'home', place_name: 'Home', since_ms: null, battery: 41 }), { isMe: false, now: T0, clock, eta: null });
  assert.equal(home.line, 'Home · 41%');
  assert.equal(home.line_private, 'Home · 41%');
  assert.equal(home.say_home, 'Miley is already home.');

  const stale = G.glanceItem(liveRow('vida', { state: 'Work', place_id: 'work', place_name: 'Work', since_ms: T0 - 7_200_000, last_ms: T0 - 3_600_000, stale: true }), { isMe: false, now: T0, clock, eta: { eta_min: 9, speed_mph: 30, updated_ms: T0, to: 'Home', shared: false } });
  assert.match(stale.line, /· as of 7:12 · 54%$/);
  assert.equal(stale.heading_home, null, 'an ETA is never offered on a stale reading');

  const held = G.glanceItem(liveRow('vida', { state: 'Work', place_id: 'work', place_name: 'Work', since_ms: T0 - 7_200_000, last_ms: T0 - 3_600_000, stale: true, held: true }), { isMe: false, now: T0, clock, eta: null });
  assert.doesNotMatch(held.line, /as of/, 'held at a place is still there, not stale');

  const gap = G.glanceItem(liveRow('vida', { state: 'unknown', gap: true, last_ms: Date.UTC(2026, 11, 4, 4, 4) }), { isMe: false, now: T0, clock, eta: null });
  assert.equal(gap.line, 'No data since 10:04 · 54%');
  assert.equal(gap.state, 'unknown');

  const paused = G.glanceItem(liveRow('vida', { state: 'Work', place_id: 'work', place_name: 'Work', paused: { since_ms: T0, until_ms: null, by: 'vida' } }), { isMe: false, now: T0, clock, eta: null });
  assert.equal(paused.line, 'Sharing paused · 54%');
  assert.equal(paused.place_name, null, 'a paused row carries no place');
  assert.equal(paused.say_where, 'Vida has paused location sharing.');

  const heading = G.glanceItem(liveRow('vida'), { isMe: false, now: T0, clock, eta: { eta_min: 12, speed_mph: 38, updated_ms: T0, to: 'Home', shared: false } });
  assert.equal(heading.line, 'Heading home · ~12 min · 38 mph · 54%');
  assert.match(heading.say_home, /^Vida should be home in about 12 minutes, going 38 miles an hour\. That is an estimate\.$/);

  const omw = G.glanceItem(liveRow('vida'), { isMe: false, now: T0, clock, eta: { eta_min: null, speed_mph: null, updated_ms: T0, to: 'Devon', shared: true } });
  assert.equal(omw.line, 'On the way to Devon · on the way · 54%');
  assert.equal(omw.say_home, "Vida is on the way, but Casa can't estimate when yet.");

  const old = G.glanceItem(liveRow('vida', { since_ms: T0 - 30 * 3_600_000 }), { isMe: false, now: T0, clock, eta: null });
  assert.match(old.line, /^Out since (Wed|Thu) \d+:\d\d/);
});

test('glance order is partner first, then trackers, then me', () => {
  const clock = G.clockFmt(TZ);
  const mk = (k, me) => G.glanceItem(liveRow(k), { isMe: me, now: T0, clock, eta: null });
  const order = G.glanceOrder([mk('devon', true), mk('miley', false), mk('vida', false)]).map((x) => x.key);
  assert.deepEqual(order, ['vida', 'miley', 'devon']);
});

// ------------------------------------------------------- heading home ---

test('heading home starts once per away stretch, on two different newest fixes, for an opted-in viewer with a token', async () => {
  const w = world();
  const { live, push } = engine(w);
  live.registerStartToken('devon', 'ab'.repeat(32), 'iPhone');
  await live.observe('vida');
  assert.equal(push.sent.length, 0, 'nobody opted in: nothing');
  live.setOptin('devon', 'vida', true);

  step(w, 29.93);
  await live.observe('vida');
  assert.equal(push.sent.length, 0, 'one verdict is not enough');
  w.now += 30_000; step(w, 29.934);
  await live.observe('vida');
  assert.equal(push.sent.length, 1);
  const s = push.sent[0];
  assert.equal(s.token, 'ab'.repeat(32));
  assert.equal(s.priority, 10);
  assert.equal(s.payload.aps.event, 'start');
  assert.equal(s.payload.aps['attributes-type'], 'CasaTripAttributes');
  assert.deepEqual(Object.keys(s.payload.aps.attributes).sort(), ['episode', 'name', 'shared', 'subject', 'to']);
  assert.equal(s.payload.aps.attributes.name, 'Vida');
  assert.equal(s.payload.aps.alert.title, 'Vida is heading home');
  const cs = s.payload.aps['content-state'];
  assert.equal(cs.phase, 'driving');
  assert.ok(cs.eta_min >= 5 && cs.eta_min <= 12, `eta ${cs.eta_min}`);
  assert.equal(cs.speed_mph, 34);
  assert.equal(cs.updated_ms, w.now);
  assert.equal(s.payload.aps['stale-date'], Math.floor((w.now + 5 * 60_000) / 1000));
  assert.equal(live.open().length, 1);

  // Same trip again: no second start.
  w.now += 30_000; step(w, 29.938);
  await live.observe('vida');
  assert.equal(push.sent.filter((x) => x.payload.aps.event === 'start').length, 1);
});

test('heading home: no token or no APNs is a visible failure on the episode, never a silent success', async () => {
  const w = world();
  const { live, logs } = engine(w);
  live.setOptin('devon', 'vida', true);
  step(w, 29.93); await live.observe('vida');
  w.now += 30_000; step(w, 29.934); await live.observe('vida');
  const [e] = live.open();
  assert.equal(e.start_sent, 0);
  assert.match(e.start_error, /no Live Activity token from devon's phone/);
  assert.match(logs.join('\n'), /not delivered/);
  assert.match(String(live.stats().last_error), /no Live Activity token/);
});

test('a viewer who may not see the person never gets a Live Activity, even opted in', async () => {
  const w = world();
  const { live, push } = engine(w);
  live.registerStartToken('vida', 'cd'.repeat(32), null);
  live.setOptin('vida', 'secret', true);
  w.tracks.secret = drive(29.93, w.now - 30_000).concat(drive(29.934, w.now).slice(-1));
  await live.observe('secret'); w.now += 30_000; await live.observe('secret');
  assert.equal(push.sent.length, 0);
  assert.equal(live.open().length, 0);
});

test('updates go to the activity token, stale withdraws the numbers, arrival ends it', async () => {
  const w = world();
  const { live, push } = engine(w);
  live.registerStartToken('devon', 'ab'.repeat(32), null);
  live.setOptin('devon', 'vida', true);
  step(w, 29.93); await live.observe('vida');
  w.now += 30_000; step(w, 29.934); await live.observe('vida');
  const [e] = live.open();
  assert.equal(live.registerUpdateToken('vida', e.id, 'ee'.repeat(32)), 'not_found', 'only the viewer may attach a token');
  assert.equal(live.registerUpdateToken('devon', e.id, 'ee'.repeat(32)), 'ok');

  // Closer, after the rate limit: an update with new numbers at priority 5.
  w.now += 31_000; step(w, 29.95); await live.observe('vida');
  const up = push.sent.at(-1);
  assert.equal(up.token, 'ee'.repeat(32));
  assert.equal(up.payload.aps.event, 'update');
  assert.equal(up.priority, 5);
  assert.ok(up.payload.aps['content-state'].eta_min < push.sent[0].payload.aps['content-state'].eta_min);

  // Six minutes with no fix: one STALE update, numbers withdrawn, updated_ms kept.
  const lastFix = w.tracks.vida.at(-1).ts;
  w.now += 6 * 60_000; await live.observe('vida');
  const st = push.sent.at(-1).payload.aps['content-state'];
  assert.equal(st.phase, 'stale');
  assert.equal(st.eta_min, null);
  assert.equal(st.speed_mph, null);
  assert.equal(st.updated_ms, lastFix);
  assert.equal(push.sent.at(-1).priority, 10, 'going stale is told at once');
  const n = push.sent.length;
  w.now += 60_000; await live.observe('vida');
  assert.equal(push.sent.length, n, 'stale is said once, not every tick');

  // Inside Home's radius: ended, phase arrived, dismissal date set, tokens dropped.
  w.tracks.vida = [{ ts: w.now - 10_000, lat: 29.9995, lon: -97, accuracy: 10 }, { ts: w.now, lat: 30, lon: -97, accuracy: 10 }];
  await live.observe('vida');
  const end = push.sent.at(-1).payload.aps;
  assert.equal(end.event, 'end');
  assert.equal(end['content-state'].phase, 'arrived');
  assert.equal(end['content-state'].reason, 'arrived');
  assert.equal(end['dismissal-date'], Math.floor((w.now + 15 * 60_000) / 1000));
  assert.equal(live.open().length, 0);
  assert.equal(live.registerUpdateToken('devon', e.id, 'ff'.repeat(32)), 'ended');
});

test('an episode ends after 2 h, and at once on a pause', async () => {
  const w = world();
  const { live, push } = engine(w);
  live.registerStartToken('devon', 'ab'.repeat(32), null);
  live.setOptin('devon', 'vida', true);
  step(w, 29.93); await live.observe('vida');
  w.now += 30_000; step(w, 29.934); await live.observe('vida');
  const [e] = live.open();
  live.registerUpdateToken('devon', e.id, 'ee'.repeat(32));
  w.now += 2 * 3_600_000; await live.tick();
  assert.equal(live.episode(e.id).end_reason, 'timeout');
  assert.equal(push.sent.at(-1).payload.aps['content-state'].reason, 'timeout');

  const r = await live.omwStart('vida', 'home');
  assert.equal(r.ok, false, 'a drive two hours old is not fresh');
  step(w, 29.95);
  const ok = await live.omwStart('vida', 'home');
  assert.equal(ok.ok, true);
  w.paused.add('vida');
  await live.observe('vida');
  assert.equal(live.episode(ok.partners[0].episode).end_reason, 'paused');
});

test('dead tokens are pruned; other APNs failures are counted and kept', async () => {
  const w = world();
  const push = fakeApns({ status: (t) => (t.startsWith('ab') ? { status: 410, body: '{"reason":"Unregistered"}' } : { status: 500, body: 'boom' }) });
  const { live } = engine(w, push);
  live.registerStartToken('devon', 'ab'.repeat(32), null);
  live.registerStartToken('devon', 'cd'.repeat(32), null);
  step(w, 29.95);
  const r = await live.omwStart('vida', 'home');
  assert.equal(r.ok, true);
  assert.deepEqual(live.startTokens('devon'), ['cd'.repeat(32)]);
  assert.equal(r.partners[0].ok, false);
  assert.match(r.partners[0].reason, /APNs 500/);
});

// ---------------------------------------------------------- on my way ---

test('on my way: to Home and to a partner, superseding, stop, arrival at the partner', async () => {
  const w = world();
  const { live, push } = engine(w);
  live.registerStartToken('devon', 'ab'.repeat(32), null);
  step(w, 29.95);
  // Nobody but devon may see vida AND is a person with a login; secret is admin and sees her too.
  assert.deepEqual(live.partnersOf('vida').sort(), ['devon', 'secret']);
  const r = await live.omwStart('vida', 'home');
  assert.equal(r.ok, true);
  assert.equal(r.to, 'Home');
  const d = r.partners.find((x) => x.user === 'devon');
  assert.equal(d.ok, true);
  const s = r.partners.find((x) => x.user === 'secret');
  assert.equal(s.ok, false, 'no token on that phone: said, per partner');
  assert.equal(push.sent[0].payload.aps.attributes.shared, true);
  assert.equal(push.sent[0].payload.aps.alert.title, 'Vida is on the way to Home');

  // To devon instead: the Home one is superseded.
  const r2 = await live.omwStart('vida', 'devon');
  assert.equal(r2.ok, true);
  assert.equal(r2.to, 'Devon');
  assert.equal(live.episode(d.episode).end_reason, 'superseded');
  const g = live.glanceEta('devon', 'vida');
  assert.equal(g.shared, true);
  assert.equal(g.to, 'Devon');

  // To someone she cannot share with: 404, not a hint.
  assert.equal((await live.omwStart('vida', 'miley')).status, 404);
  assert.equal((await live.omwStart('vida', 'nobody')).status, 404);

  // Arriving at devon (within 150 m) ends it.
  const ep = r2.partners.find((x) => x.user === 'devon').episode;
  live.registerUpdateToken('devon', ep, 'ee'.repeat(32));
  w.now += 60_000;
  w.tracks.vida = [{ ts: w.now - 20_000, lat: 29.9985, lon: -97, accuracy: 10 }, { ts: w.now, lat: 29.9995, lon: -97, accuracy: 10 }];
  w.rows.vida = { ...w.rows.vida, last_ms: w.now };
  w.rows.devon = { ...w.rows.devon, last_ms: w.now };
  await live.observe('vida');
  assert.equal(live.episode(ep).end_reason, 'arrived');

  const r3 = await live.omwStart('vida', 'home');
  assert.equal(await live.omwStop('vida'), 2);
  assert.equal(live.episode(r3.partners[0].episode).end_reason, 'stopped');
});

test('on my way refuses visibly: paused, no partner, stale own fix, partner location unknown', async () => {
  const w = world();
  const { live } = engine(w);
  w.paused.add('vida');
  assert.equal((await live.omwStart('vida', 'home')).error, 'paused');
  w.paused.clear();
  w.rows.vida = { ...w.rows.vida, last_ms: T0 - 20 * 60_000 };
  const st = await live.omwStart('vida', 'home');
  assert.equal(st.error, 'stale');
  assert.match(st.reason, /no fresh location from your phone/);
  step(w, 29.95);
  w.rows.devon = { ...w.rows.devon, stale: true };
  assert.equal((await live.omwStart('vida', 'devon')).error, 'no_target');
  assert.equal((await live.omwStart('secret', 'home')).ok, true, 'secret is seen by devon');
  // A person nobody else may see has nobody to share with.
  const lonely = world();
  lonely.people.list = () => [{ key: 'solo', name: 'Solo', visible_to: ['nobody'] }];
  lonely.rows.solo = liveRow('vida', { key: 'solo', name: 'Solo' });
  const { live: l2 } = engine(lonely);
  assert.equal((await l2.omwStart('solo', 'home')).error, 'no_partner');
});

// ---------------------------------------------------------- the routes ---

async function app(w, { live } = engine(w)) {
  const a = Fastify();
  const audits = [];
  a.addHook('preHandler', async (req, reply) => {
    const dev = req.headers['x-test-device'];
    const user = String(req.headers['x-test-user'] ?? 'devon');
    req.principal = dev
      ? D.devicePrincipal({ id: '0123456789abcdef', user, scope: D.DEVICE_SCOPE, name: 'iPhone', apns_token: null, created: '', last_seen: null, expires: Date.now() + 1e6, revoked_at: null })
      : { sub: `s-${user}`, user, role: USERS.find((u) => u.user === user)?.role ?? 'guest', device: null, stepUpAt: null, amr: [], via: 'oidc' };
    if (D.denyScoped(req.principal, req.method, req.url)) return reply.code(404).send({ error: 'not_found' });
  });
  const roleOf = (u) => USERS.find((x) => x.user === u)?.role ?? null;
  registerLiveRoutes(a, {
    live, people: w.people, audit: { log: (e) => audits.push(e) },
    surfaceAllowed: (role) => role === 'admin' || role === 'member', roleOf, tz: TZ, now: () => w.now,
  });
  await a.ready();
  return { a, live, audits };
}

test('GET /people/glance: per viewer, partner first, nothing the viewer may not see, same for the device credential', async () => {
  const w = world();
  const { a } = await app(w);
  const r = await a.inject({ method: 'GET', url: '/api/v1/people/glance', headers: { 'x-test-user': 'vida' } });
  assert.equal(r.statusCode, 200);
  const body = r.json();
  assert.deepEqual(body.people.map((x) => x.key), ['devon', 'miley', 'vida']);
  assert.ok(!JSON.stringify(body).includes('secret'), 'an admin-only person is absent for a member');
  assert.ok(!('lat' in body.people[0]) && !('lon' in body.people[0]), 'no coordinates in a glance');
  assert.equal(body.people[1].line, 'Home since 7:12 · 41%');

  const dev = await a.inject({ method: 'GET', url: '/api/v1/people/glance', headers: { 'x-test-user': 'vida', 'x-test-device': '1' } });
  assert.equal(dev.statusCode, 200);
  assert.deepEqual(dev.json().people.map((x) => x.key), ['devon', 'miley', 'vida']);
  const adm = await a.inject({ method: 'GET', url: '/api/v1/people/glance', headers: { 'x-test-user': 'devon', 'x-test-device': '1' } });
  assert.deepEqual(adm.json().people.map((x) => x.key), ['secret', 'vida', 'miley', 'devon']);

  // A guest (no people surface), and a device credential whose user is gone: 404.
  assert.equal((await a.inject({ method: 'GET', url: '/api/v1/people/glance', headers: { 'x-test-user': 'guest' } })).statusCode, 404);
  assert.equal((await a.inject({ method: 'GET', url: '/api/v1/people/glance', headers: { 'x-test-user': 'ghost', 'x-test-device': '1' } })).statusCode, 404);
});

test('glance carries a heading-home ETA when the drive says so', async () => {
  const w = world();
  const { a } = await app(w);
  step(w, 29.95);
  const r = (await a.inject({ method: 'GET', url: '/api/v1/people/glance', headers: { 'x-test-user': 'devon' } })).json();
  const v = r.people.find((x) => x.key === 'vida');
  assert.equal(v.heading_home.shared, false);
  assert.match(v.line, /^Heading home · ~\d+ min · 34 mph · 54%$/);
});

test('live routes: opt-in, tokens, on my way; the device credential reaches only tokens and omw', async () => {
  const w = world();
  const { a, live, audits } = await app(w);
  const put = (user, body, dev) => a.inject({ method: 'PUT', url: '/api/v1/live/optin', headers: { 'x-test-user': user, ...(dev ? { 'x-test-device': '1' } : {}) }, payload: body });
  assert.equal((await put('vida', { person: 'devon', on: true })).statusCode, 200);
  assert.equal((await put('vida', { person: 'secret', on: true })).statusCode, 404, 'cannot opt in to someone invisible');
  assert.equal((await put('vida', { person: 'vida', on: true })).statusCode, 404, 'not for yourself');
  assert.equal((await put('vida', { person: 'devon', on: 'yes' })).statusCode, 400);
  assert.equal((await put('vida', { person: 'devon', on: false }, true)).statusCode, 404, 'opt-in is a session decision');
  assert.deepEqual(live.optins('vida'), ['devon']);
  assert.ok(audits.some((x) => x.method === 'PUT /api/v1/live/optin' && x.decision === 'allow'));

  const tok = (user, body, dev = true) => a.inject({ method: 'POST', url: '/api/v1/live/tokens', headers: { 'x-test-user': user, ...(dev ? { 'x-test-device': '1' } : {}) }, payload: body });
  assert.equal((await tok('devon', { kind: 'start', token: 'AB'.repeat(32) })).statusCode, 200);
  assert.deepEqual(live.startTokens('devon'), ['ab'.repeat(32)]);
  assert.equal((await tok('devon', { kind: 'start', token: 'not hex' })).statusCode, 400);
  assert.equal((await tok('devon', { kind: 'other', token: 'ab'.repeat(32) })).statusCode, 400);

  const state = (await a.inject({ method: 'GET', url: '/api/v1/live', headers: { 'x-test-user': 'devon' } })).json();
  assert.equal(state.can_start, true);
  assert.equal((await a.inject({ method: 'GET', url: '/api/v1/live', headers: { 'x-test-user': 'devon', 'x-test-device': '1' } })).statusCode, 404);
  const vs = (await a.inject({ method: 'GET', url: '/api/v1/live', headers: { 'x-test-user': 'vida' } })).json();
  assert.equal(vs.can_start, false);
  assert.match(vs.can_start_reason, /iOS 17\.2/);
  assert.deepEqual(vs.partners.map((x) => x.key), ['devon', 'secret']);

  step(w, 29.95);
  const omw = await a.inject({ method: 'POST', url: '/api/v1/live/omw', headers: { 'x-test-user': 'vida', 'x-test-device': '1' }, payload: { to: 'home' } });
  assert.equal(omw.statusCode, 200);
  const ep = omw.json().partners.find((x) => x.user === 'devon').episode;
  assert.equal((await tok('vida', { kind: 'update', episode: ep, token: 'ee'.repeat(32) })).statusCode, 404, "not vida's activity");
  assert.equal((await tok('devon', { kind: 'update', episode: ep, token: 'ee'.repeat(32) })).statusCode, 200);
  assert.equal((await tok('devon', { kind: 'update', episode: 'x', token: 'ee'.repeat(32) })).statusCode, 400);
  const bad = await a.inject({ method: 'POST', url: '/api/v1/live/omw', headers: { 'x-test-user': 'vida' }, payload: { to: 'secret' } });
  assert.equal(bad.statusCode, 404);
  const del = await a.inject({ method: 'DELETE', url: '/api/v1/live/omw', headers: { 'x-test-user': 'vida', 'x-test-device': '1' } });
  assert.deepEqual(del.json(), { ok: true, ended: 2 }, 'one per partner (devon, secret)');
  assert.ok(audits.some((x) => x.method === 'POST /api/v1/live/omw' && x.source === 'shortcut'));
});

// ------------------------------------------- the device credential bound ---

test('the device allowlist: exactly the seven entries (six routes + the OBD phone socket), the reply route digits-only', () => {
  const p = D.devicePrincipal({ id: '0123456789abcdef', user: 'devon', scope: D.DEVICE_SCOPE, name: null, apns_token: null, created: '', last_seen: null, expires: 0, revoked_at: null });
  assert.deepEqual(D.DEVICE_ALLOWED.map((a) => `${a.method} ${a.path}`), [
    'POST /api/v1/ingest/location', 'GET /api/v1/people/glance', 'POST /api/v1/messages/:id/reply',
    'POST /api/v1/live/tokens', 'POST /api/v1/live/omw', 'DELETE /api/v1/live/omw',
    'GET /api/v1/obd/phone',
  ]);
  assert.equal(D.denyScoped(p, 'GET', '/api/v1/obd/phone/'), true);
  assert.equal(D.denyScoped(p, 'POST', '/api/v1/obd/phone'), true);
  for (const ok of ['/api/v1/messages/1/reply', '/api/v1/messages/123456/reply?x=1']) assert.equal(D.denyScoped(p, 'POST', ok), false, ok);
  for (const bad of ['/api/v1/messages/0/reply', '/api/v1/messages/01/reply', '/api/v1/messages/1/reply/', '/api/v1/messages/1/../../action',
    '/api/v1/messages/1%2F/reply', '/api/v1/messages/abc/reply', '/api/v1/messages/1', '/api/v1/messages/1/replyx', '/api/v1/messages//reply',
    '/api/v1/messages/12345678901234567/reply']) {
    assert.equal(D.denyScoped(p, 'POST', bad), true, bad);
  }
  assert.equal(D.denyScoped(p, 'GET', '/api/v1/messages/1/reply'), true);
  assert.equal(D.denyScoped(p, 'POST', '/api/v1/people/glance'), true);
  assert.equal(D.denyScoped(p, 'GET', '/api/v1/people/glance/'), true);
  assert.equal(D.denyScoped(p, 'GET', '/api/v1/people/vida'), true);
  assert.equal(D.denyScoped(p, 'GET', '/api/v1/live'), true);
  assert.equal(D.denyScoped(p, 'PUT', '/api/v1/live/optin'), true);
  assert.equal(D.actingRole(p, () => 'member'), 'member');
  assert.equal(D.actingRole(p, () => null), null);
  assert.equal(D.actingRole({ ...p, via: 'oidc', role: 'admin' }, () => 'member'), 'admin');
});

test('POST /messages/:id/reply from the notification action: the device acts as its user', async () => {
  const a = Fastify();
  const calls = [];
  a.addHook('preHandler', async (req) => {
    req.principal = D.devicePrincipal({ id: '0123456789abcdef', user: String(req.headers['x-test-user']), scope: D.DEVICE_SCOPE, name: 'iPhone', apns_token: null, created: '', last_seen: null, expires: 0, revoked_at: null });
  });
  const messages = { reply: async (user, role, id, body) => { calls.push({ user, role, id, body }); return { ok: true, message: { id: 9, kind: body.kind, body: '❤️', result: 'sent' }, sent: 1 }; } };
  registerMessageRoutes(a, {
    messages, audit: { log: () => {} }, surfaceAllowed: (r) => r === 'member' || r === 'admin', logAllowed: () => false,
    nameOf: () => null, roleOf: (u) => ({ vida: 'member' })[u] ?? null,
  });
  await a.ready();
  const r = await a.inject({ method: 'POST', url: '/api/v1/messages/7/reply', headers: { 'x-test-user': 'vida' }, payload: { kind: 'heart' } });
  assert.equal(r.statusCode, 200);
  assert.deepEqual(calls, [{ user: 'vida', role: 'member', id: 7, body: { kind: 'heart' } }]);
  const gone = await a.inject({ method: 'POST', url: '/api/v1/messages/7/reply', headers: { 'x-test-user': 'ghost' }, payload: { kind: 'heart' } });
  assert.equal(gone.statusCode, 404);
});

test('APNs liveactivity headers: push type, topic suffix, priority', () => {
  assert.deepEqual(P.apnsHeaders('com.devswartz.casa'), { 'apns-topic': 'com.devswartz.casa', 'apns-push-type': 'alert' });
  assert.deepEqual(P.apnsHeaders('com.devswartz.casa', { pushType: 'liveactivity', topic: P.liveActivityTopic('com.devswartz.casa'), priority: 5 }), {
    'apns-topic': 'com.devswartz.casa.push-type.liveactivity', 'apns-push-type': 'liveactivity', 'apns-priority': '5',
  });
});

// ------------------------------------------------------- the web block ---

test('live-share card block: my On my way, choosing, sharing with a failure, partner opt-in with the iOS note, pets nothing', async () => {
  const V = await import('../web/assets/on-my-way.js');
  const people = [{ key: 'devon', name: 'Devon Swartz', is_me: true }, { key: 'vida', name: 'Vida Wolff' }, { key: 'miley', name: 'Miley', kind: 'tracker' }];
  const base = { optin: [], can_start: false, can_start_reason: 'needs CasaHub 1.0.2 on iOS 17.2', sharing: [], partners: [{ key: 'vida', name: 'Vida Wolff' }] };
  assert.equal(V.liveShareHtml({ state: null }, people[0], people), '', 'no state yet: nothing');
  assert.match(V.liveShareHtml({ state: base }, people[0], people), /data-lsh-open[^>]*>🚗 On my way/);
  const choosing = V.liveShareHtml({ state: base, choosing: true }, people[0], people);
  assert.match(choosing, /data-lsh-to="home"/);
  assert.match(choosing, /data-lsh-to="vida">To Vida/);
  const sharing = V.liveShareHtml({ state: { ...base, sharing: [{ viewer: 'vida', delivered: false, error: 'no Live Activity token' }] } }, people[0], people);
  assert.match(sharing, /Sharing your ETA with Vida/);
  assert.match(sharing, /data-lsh-stop/);
  assert.match(sharing, /lsh-err">no Live Activity token/);
  const opt = V.liveShareHtml({ state: { ...base, optin: ['vida'] } }, people[1], people);
  assert.match(opt, /data-lsh-optin="vida" checked/);
  assert.match(opt, /needs CasaHub 1\.0\.2/);
  assert.equal(V.liveShareHtml({ state: base }, people[2], people), '', 'a tracker gets nothing');
  assert.equal(V.liveShareHtml({ state: { ...base, partners: [] } }, people[0], people), '', 'nobody to share with: no button');
  assert.match(V.liveShareHtml({ state: base, err: '<b>x</b>' }, people[0], people), /&lt;b&gt;x/, 'errors are escaped');
});
