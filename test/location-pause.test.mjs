/*
 * PAUSE SHARING (src/people.ts pause store + ingest gate, src/routes.ts
 * POST/DELETE /api/v1/people/:key/pause).
 *
 *  1. STORE — a paused person's new fixes are refused at ingest() for EVERY
 *     source, are not stored, not announced (so no place alert / drive
 *     summary / HA publish), and a fix TAKEN during a pause is refused even
 *     when it arrives after the resume. Persists across a restart.
 *  2. EXPIRY — `isPaused()` honours `until_ms` to the millisecond;
 *     `expirePauses()` tells the listeners, marked expired.
 *  3. RESUME — the first fix after a pause is stored even inside the
 *     throttle (it is the one that says "sharing again").
 *  4. API — yourself or an admin; another member 403; hidden 404; collar
 *     403; bad choice 400; audited both ways; the map row carries `paused`
 *     and `can_pause`; the collector route stores nothing while paused and
 *     drops its coordinate-carrying events.
 *  5. pauseUntil — 1 h, next 07:00 house time (this morning before 04:00),
 *     and null for "until I resume".
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import Database from 'better-sqlite3';
import Fastify from 'fastify';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
process.env.CASA_POLICY = join(root, 'config', 'policy.example.yaml');
process.env.CASA_LAB = join(root, 'config', 'lab.example.yaml');
process.env.CASA_HOUSE = join(root, 'config', 'critical.example.yaml');
process.env.CASA_HOME = join(root, 'config', 'home.example.yaml');
process.env.CASA_USERS = join(root, 'config', 'users.example.yaml');
process.env.CASA_PEOPLE_PATH = join(root, 'config', 'people.example.yaml');
process.env.CASA_LOCATION_MIN_METRES = '25';
process.env.CASA_LOCATION_MIN_SEC = '60';
process.env.CASA_LOCATION_KEEP_DAYS = '0';
process.env.CASA_LOCATION_BACKFILL_DAYS = '0';
process.env.CASA_LOCATION_PUSH_HA = 'false';
process.env.CASA_LOCATION_STALE_SEC = '2700';
process.env.CASA_LOCATION_EXIT_MARGIN_M = '50';
process.env.CASA_LOCATION_PLACE_ACCURACY_MAX = '250';
process.env.CASA_LOCATION_MIN_DWELL_SEC = '180';
process.env.CASA_HA_URL = '';
process.env.CASA_HA_TOKEN = '';

const { People, pauseUntil, isIngestFault } = await import('../dist/people.js');
const { registerRoutes } = await import('../dist/routes.js');
const { Audit } = await import('../dist/audit.js');
const { Push } = await import('../dist/push.js');
const { Chat } = await import('../dist/chat.js');
const { DeviceCreds } = await import('../dist/devicecreds.js');
const { loadPolicy } = await import('../dist/config.js');

const MIN = 60_000;
const dirs = [];
process.on('exit', () => { for (const d of dirs) { try { rmSync(d, { recursive: true, force: true }); } catch { /* temp */ } } });
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'casa-pause-')); dirs.push(d); return d; };
const fakeHa = () => ({ states: new Map(), onState: () => () => {}, areaOf: () => null, callService() { throw new Error('no HA service may be called'); } });

const ROSTER = [
  { key: 'devon', name: 'Devon', ha_person: 'person.devon', trackers: ['device_tracker.devon_phone'], collector: 'casa', visible_to: ['admin', 'member'] },
  { key: 'vida', name: 'Vida', ha_person: 'person.vida', trackers: ['device_tracker.vida_phone'], visible_to: ['admin', 'member'] },
  { key: 'miley', name: 'Miley', trackers: ['device_tracker.collar'], visible_to: ['admin', 'member'] },
  { key: 'secret', name: 'Secret', ha_person: 'person.secret', trackers: ['device_tracker.secret'], visible_to: ['admin'] },
];
const HOME = { lat: 41.5, lon: -93.6 };
const north = (m) => ({ lat: HOME.lat + m / 111195, lon: HOME.lon });
const count = (dir, k) => { const db = new Database(join(dir, 'casa.db'), { readonly: true }); const n = db.prepare('SELECT COUNT(*) n FROM location_points WHERE person=?').get(k).n; db.close(); return n; };

function store(dir = tmp()) {
  const people = new People(dir, ROSTER.map((p) => ({ ...p })), fakeHa(), () => {});
  return { dir, people };
}

test('store: paused → every source refused, nothing stored or announced; isPaused; persists across restart', () => {
  const { dir, people } = store();
  people.upsertPlace({ name: 'Home', lat: HOME.lat, lon: HOME.lon, icon: 'home' });
  const t0 = Date.now() - 30 * MIN;
  assert.equal(people.ingest({ person: 'devon', ts_ms: t0, ...north(0), accuracy: 5, source: 'casa:ios' }).stored, true);
  const told = [];
  people.onChange((k) => told.push(k));
  const pauses = [];
  people.onPause((k, info, expired) => pauses.push([k, info && info.until_ms, expired]));
  assert.equal(people.isPaused('devon'), false);
  const info = people.pause('devon', null, 'devon');
  assert.equal(info.until_ms, null);
  assert.equal(info.by, 'devon');
  assert.equal(people.isPaused('devon'), true);
  assert.equal(people.isPaused('vida'), false, 'per person');
  assert.deepEqual(pauses, [['devon', null, false]]);
  for (const source of ['casa:ios', 'ha:device_tracker.devon_phone']) {
    const r = people.ingest({ person: 'devon', ts_ms: Date.now() - 1000, ...north(5000), accuracy: 5, source });
    assert.deepEqual(r, { stored: false, place_id: null, reason: 'paused' }, source);
  }
  assert.equal(count(dir, 'devon'), 1, 'nothing new in the table');
  assert.deepEqual(told, [], 'no point landed, so no place alert / drive summary / HA publish is told');
  assert.equal(isIngestFault('paused'), false, 'not an amber "couldn\'t be used" fault');
  const row = people.one('devon');
  assert.equal(row.paused.by, 'devon');
  assert.equal(row.lat, north(0).lat, 'the map keeps the pre-pause position');
  // Vida unaffected.
  assert.equal(people.ingest({ person: 'vida', ts_ms: Date.now() - 1000, ...north(800), accuracy: 5, source: 'casa:ios' }).stored, true);
  people.stop();
  // A restart keeps the pause.
  const again = new People(dir, ROSTER.map((p) => ({ ...p })), fakeHa(), () => {});
  assert.equal(again.isPaused('devon'), true, 'persisted');
  assert.equal(again.ingest({ person: 'devon', ts_ms: Date.now() - 500, ...north(6000), accuracy: 5, source: 'casa:ios' }).reason, 'paused');
  again.stop();
});

test('store: a fix TAKEN during a pause is refused after the resume; the first post-resume fix is stored inside the throttle', () => {
  const { dir, people } = store();
  const now = Date.now();
  // Last pre-pause fix 60 s ago; a 50 s pause after it; resumed 20 s ago.
  people.ingest({ person: 'devon', ts_ms: now - 60_000, ...north(0), accuracy: 5, source: 'casa:ios' });
  people.pause('devon', null, 'devon', now - 50_000);
  assert.equal(people.resume('devon', 'devon', now - 20_000), true);
  assert.equal(people.resume('devon', 'devon', now - 20_000), false, 'nothing left to resume');
  assert.equal(people.isPaused('devon'), false);
  // Backlog from the paused stretch, uploaded late.
  const late = people.ingest({ person: 'devon', ts_ms: now - 30_000, ...north(4000), accuracy: 5, source: 'casa:ios' });
  assert.equal(late.reason, 'paused', 'taken during the pause: refused whenever it arrives');
  // Control: for Vida (never paused) the same geometry IS throttled.
  people.ingest({ person: 'vida', ts_ms: now - 60_000, ...north(0), accuracy: 5, source: 'casa:ios' });
  assert.equal(people.ingest({ person: 'vida', ts_ms: now - 10_000, ...north(1), accuracy: 5, source: 'casa:ios' }).reason, 'throttled');
  // 1 m and 50 s from the last stored fix: inside both throttles.
  const r = people.ingest({ person: 'devon', ts_ms: now - 10_000, ...north(1), accuracy: 5, source: 'casa:ios' });
  assert.equal(r.stored, true, 'first fix after a pause is always stored');
  const r2 = people.ingest({ person: 'devon', ts_ms: now - 5_000, ...north(2), accuracy: 5, source: 'casa:ios' });
  assert.equal(r2.reason, 'throttled', 'and only the first: the throttle is back');
  assert.equal(count(dir, 'devon'), 2);
  people.stop();
});

test('expiry: isPaused honours until_ms exactly; expirePauses auto-resumes and says so', () => {
  const { people } = store();
  const now = Date.now();
  people.pause('devon', now + 60 * MIN, 'devon', now);
  assert.equal(people.isPaused('devon', now + 59 * MIN), true);
  assert.equal(people.isPaused('devon', now + 60 * MIN), false, 'over at until_ms even before the sweep runs');
  const seen = [];
  people.onPause((k, info, expired) => seen.push([k, info, expired]));
  assert.deepEqual(people.expirePauses(now + 30 * MIN), [], 'not yet');
  assert.deepEqual(people.expirePauses(now + 61 * MIN), ['devon']);
  assert.deepEqual(seen, [['devon', null, true]]);
  assert.deepEqual(people.expirePauses(now + 62 * MIN), [], 'once');
  // Re-pausing while paused changes the end rather than stacking rows.
  people.pause('vida', now + 10 * MIN, 'vida', now);
  people.pause('vida', null, 'vida', now + MIN);
  assert.equal(people.pauseOf('vida', now + 20 * MIN).until_ms, null);
  assert.throws(() => people.pause('vida', now - 1, 'vida', now), /future/);
  assert.throws(() => people.pause('nobody', null, 'x'), /unknown person/);
  people.stop();
});

test('pauseUntil: 1 h, next 07:00 house time (this morning before 04:00), null for until-resume', () => {
  const tz = 'America/Chicago';
  const at = (iso) => Date.parse(iso);
  assert.equal(pauseUntil('1h', 1000, tz), 1000 + 3_600_000);
  assert.equal(pauseUntil('resume', 1000, tz), null);
  // 15:40 CST (21:40Z) on Dec 3 → 07:00 CST Dec 4 = 13:00Z.
  assert.equal(pauseUntil('morning', at('2026-12-03T21:40:00Z'), tz), at('2026-12-04T13:00:00Z'));
  // 01:30 CST Dec 4 (07:30Z) → 07:00 CST the same day.
  assert.equal(pauseUntil('morning', at('2026-12-04T07:30:00Z'), tz), at('2026-12-04T13:00:00Z'));
  // Summer (CDT, -5): 22:00 CDT Jul 1 (03:00Z Jul 2) → 07:00 CDT Jul 2 = 12:00Z.
  assert.equal(pauseUntil('morning', at('2026-07-02T03:00:00Z'), tz), at('2026-07-02T12:00:00Z'));
  // Across the March change: 21:00 CST Mar 7 (03:00Z Mar 8) → 07:00 CDT Mar 8 = 12:00Z.
  assert.equal(pauseUntil('morning', at('2026-03-08T03:00:00Z'), tz), at('2026-03-08T12:00:00Z'));
});

// -------------------------------------------------------------------- API ---

async function harness() {
  const dir = tmp();
  const people = new People(dir, ROSTER.map((p) => ({ ...p })), fakeHa(), () => {});
  const t = Date.now() - 10 * MIN;
  for (const [i, k] of ['devon', 'vida', 'miley', 'secret'].entries()) people.ingest({ person: k, ts_ms: t + i, lat: 41.5 + i * 0.01, lon: -93.6, accuracy: 10, source: 'casa:ios' });
  const audit = new Audit(dir);
  const audited = [];
  const realLog = audit.log.bind(audit);
  audit.log = (e) => { audited.push(e); return realLog(e); };
  const app = Fastify();
  app.addHook('preHandler', async (req) => {
    const user = String(req.headers['x-test-user'] ?? 'devon');
    req.principal = { sub: `sub-${user}`, user, role: String(req.headers['x-test-role'] ?? 'admin'), device: null, stepUpAt: Math.floor(Date.now() / 1000), amr: [], via: 'oidc' };
  });
  registerRoutes(app, { policy: loadPolicy(), audit, ha: fakeHa(), push: new Push(dir), chat: new Chat(dir), people, creds: new DeviceCreds(dir) });
  await app.ready();
  const as = (user, role) => ({ 'x-test-user': user, 'x-test-role': role });
  return { dir, app, people, audited, as };
}

test('API: yourself or an admin; other member 403; hidden 404; collar 403; bad choice 400; audited both ways', async () => {
  const h = await harness();
  const pause = (key, who, role, payload) => h.app.inject({ method: 'POST', url: `/api/v1/people/${key}/pause`, headers: h.as(who, role), payload });
  const resume = (key, who, role) => h.app.inject({ method: 'DELETE', url: `/api/v1/people/${key}/pause`, headers: h.as(who, role) });
  let r = await pause('vida', 'vida', 'member', { for: '1h' });
  assert.equal(r.statusCode, 200);
  const until = r.json().paused.until_ms;
  assert.ok(Math.abs(until - (Date.now() + 3_600_000)) < 5000);
  assert.equal(h.people.isPaused('vida'), true);
  r = await pause('devon', 'vida', 'member', { for: 'resume' });
  assert.equal(r.statusCode, 403, 'a member cannot pause somebody else');
  assert.equal(h.people.isPaused('devon'), false);
  r = await resume('vida', 'devon', 'member');
  assert.equal(r.statusCode, 403, '…or resume them');
  assert.equal(h.people.isPaused('vida'), true);
  r = await pause('secret', 'vida', 'member', { for: '1h' });
  assert.equal(r.statusCode, 404, 'hidden person does not exist');
  r = await pause('miley', 'devon', 'admin', { for: '1h' });
  assert.equal(r.statusCode, 403, 'a collar is not a person who can pause');
  r = await pause('devon', 'devon', 'admin', { for: 'forever' });
  assert.equal(r.statusCode, 400);
  r = await pause('devon', 'devon', 'admin', { for: 'morning' });
  assert.equal(r.statusCode, 200);
  r = await resume('vida', 'devon', 'admin');
  assert.equal(r.statusCode, 200, 'an admin may resume anyone');
  assert.equal(r.json().was_paused, true);
  assert.equal(h.people.isPaused('vida'), false);
  const rows = (await h.app.inject({ method: 'GET', url: '/api/v1/people', headers: h.as('vida', 'member') })).json();
  const d = rows.people.find((p) => p.key === 'devon');
  assert.ok(d.paused && d.paused.until_ms > Date.now(), 'the household sees Devon is paused, and until when');
  assert.equal(d.can_pause, false);
  assert.equal(rows.people.find((p) => p.key === 'vida').can_pause, true);
  assert.equal(rows.people.find((p) => p.key === 'miley').can_pause, false);
  assert.equal(rows.presence_fault, null);
  const writes = h.audited.filter((e) => /\/pause$/.test(e.method));
  assert.deepEqual(writes.map((e) => [e.method.split(' ')[0], e.user, e.target]),
    [['POST', 'vida', 'vida'], ['POST', 'devon', 'devon'], ['DELETE', 'devon', 'vida']]);
});

test('API: the collector route stores nothing while paused, drops events (they carry coordinates), and is not a fault', async () => {
  const h = await harness();
  h.people.pause('devon', null, 'devon');
  const r = await h.app.inject({ method: 'POST', url: '/api/v1/ingest/location', headers: h.as('devon', 'admin'), payload: {
    points: [{ lat: 41.6, lon: -93.6, ts: new Date(Date.now() - 1000).toISOString(), accuracy: 5 }],
    events: [{ id: 'e1', ts: new Date(Date.now() - 1000).toISOString(), kind: 'burst_start', lat: 41.6, lon: -93.6 }],
  } });
  assert.equal(r.statusCode, 200);
  const b = r.json();
  assert.equal(b.stored, 0);
  assert.equal(b.refused, 0, 'paused is routine, not a fault');
  assert.equal(b.results[0].reason, 'paused');
  assert.equal(b.events.stored, 0);
  const db = new Database(join(h.dir, 'casa.db'), { readonly: true });
  assert.equal(db.prepare("SELECT COUNT(*) n FROM collector_events WHERE person='devon'").get().n, 0);
  db.close();
  const rows = (await h.app.inject({ method: 'GET', url: '/api/v1/people', headers: h.as('devon', 'admin') })).json();
  assert.equal(rows.refused.total, 0, 'no amber bar for a pause');
});

// ----------------------------------------------------------------- markup ---

test('markup: paused row/pin/card say so; no Ask, no "hasn\'t reported" fault, no distance line; Resume only for can_pause', async () => {
  const MV = await import('../web/assets/map-view.js');
  const now = Date.now();
  const base = { kind: 'person', locate: true, lat: 41.5, lon: -93.6, last_ms: now - 5 * 3_600_000, stale: true, place_name: 'Home', name: 'Devon Swartz', key: 'devon' };
  const until = now + 3_600_000;
  const p = { ...base, paused: { since_ms: now - 5 * 3_600_000, until_ms: until, by: 'devon' } };
  assert.match(MV.pausedLine(p, now), /^Paused until /);
  assert.equal(MV.pausedLine({ ...p, paused: { ...p.paused, until_ms: null } }, now), 'Paused');
  assert.equal(MV.whereLine(p), MV.pausedLine(p), 'the place is not announced while paused');
  assert.equal(MV.canAsk(p), false, 'a paused phone is not asked');
  assert.equal(MV.isRecent(p), false, 'hollow pin');
  const vida = { kind: 'person', key: 'vida', name: 'Vida', lat: 41.5, lon: -93.6, last_ms: now - 60_000, stale: false, is_me: true };
  assert.equal(MV.faultOf({ people: [p, vida], now }), null, 'a pause is not a dead phone');
  assert.equal(MV.faultOf({ people: [vida], now, presenceFault: 'Home Assistant isn’t getting locations: x' }), 'Home Assistant isn’t getting locations: x');
  assert.match(MV.apartLine([p, vida], now).text, /^Devon paused sharing$/);
  const pin = MV.pinHtml(p, '8 82%', 'DS', now, {});
  assert.match(pin, /map-cuff paused/);
  assert.match(pin, /Paused until/);
  assert.doesNotMatch(pin, /ago/);
  assert.doesNotMatch(MV.memberRow(p, '8 82%', 'DS', now, {}), /data-map-ask/);
  const theirs = MV.pauseActsHtml({ ...p, can_pause: false }, {});
  assert.match(theirs, /Devon paused sharing/);
  assert.doesNotMatch(theirs, /data-map-resume/);
  assert.match(MV.pauseActsHtml({ ...p, can_pause: true, is_me: true }, {}), /You paused sharing[\s\S]*data-map-resume="devon"/);
  const off = { ...base, paused: null, can_pause: true, is_me: true };
  assert.match(MV.pauseActsHtml(off, {}), /data-map-pause="devon"[^>]*><svg[^]*?<\/svg>Pause sharing/);
  const menu = MV.pauseActsHtml(off, { pauseMenu: 'devon' });
  assert.deepEqual([...menu.matchAll(/data-for="([^"]+)"/g)].map((m) => m[1]), ['1h', 'morning', 'resume']);
  assert.match(MV.pauseActsHtml(off, { pauseErr: { key: 'devon', msg: 'Couldn’t pause sharing. Try again.' } }), /map-fail">Couldn’t pause/);
  assert.equal(MV.pauseActsHtml({ ...off, can_pause: false }, {}), '', 'nothing offered to someone who may not');
});

// ------------------------------------------------------- live fixes (API) ---

test('API: live fixes ride only on rows the caller may see, and vanish on pause (docs/live-tracking.md)', async () => {
  const h = await harness();
  const t = Date.now() - 25_000;
  for (const k of ['vida', 'secret']) {
    h.people.ingest({ person: k, ts_ms: t, ...north(0), accuracy: 3, speed: 18, course: 0, source: 'casa:ios' });
    h.people.ingest({ person: k, ts_ms: t + 11_000, ...north(200), accuracy: 3, speed: 18, course: 0, source: 'casa:ios' });
  }
  const asMember = (await h.app.inject({ method: 'GET', url: '/api/v1/people', headers: h.as('devon', 'member') })).json();
  assert.equal(asMember.people.find((p) => p.key === 'vida').live_fixes.length, 2, 'positive control: a visible mover carries fixes');
  assert.equal(asMember.people.find((p) => p.key === 'vida').heading_deg, 0);
  assert.equal(asMember.people.some((p) => p.key === 'secret'), false, 'a hidden person, fixes and all, is not on the wire');
  const asAdmin = (await h.app.inject({ method: 'GET', url: '/api/v1/people', headers: h.as('devon', 'admin') })).json();
  assert.equal(asAdmin.people.find((p) => p.key === 'secret').live_fixes.length, 2, 'the same rule as the pin: visible_to admits admin');
  h.people.pause('vida', null, 'vida');
  const paused = (await h.app.inject({ method: 'GET', url: '/api/v1/people', headers: h.as('devon', 'member') })).json();
  const v = paused.people.find((p) => p.key === 'vida');
  assert.deepEqual(v.live_fixes, [], 'paused: nothing to animate');
  assert.equal(v.heading_deg, null);
});
