/*
 * Map → History: GET /api/v1/people/:key/history and the drive-summary push,
 * end to end through the REAL People store, the REAL registerRoutes and a
 * mock push. Asserted in both directions:
 *  1. PERMISSIONS — the same as /timeline: no `people` surface is a 404, a
 *     person outside the role's `visible_to` is a 404 (never a 403), a
 *     malformed day is a 404, and a visible person's day comes back with its
 *     stops and drive.
 *  2. RETENTION — a purged day has no trail and no trips; nothing invented.
 *  3. DRIVE SUMMARY — default off sends nothing; switched on it sends ONE push
 *     with names and numbers and no coordinates; a second look does not send
 *     it again; dry-run sends nothing; quiet hours hold it.
 *  4. PREFS API — only people you can see, booleans only, 404 without the surface.
 * No HA service is called: the fake upstream throws if anything tries.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import Fastify from 'fastify';
import { commute, PLACES } from './fixtures/trips.mjs';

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
process.env.CASA_LOCATION_MIN_DWELL_SEC = '180';
process.env.CASA_HA_URL = '';
process.env.CASA_HA_TOKEN = '';
process.env.CASA_TZ = 'America/Chicago';

const { People } = await import('../dist/people.js');
const { registerRoutes } = await import('../dist/routes.js');
const { Audit } = await import('../dist/audit.js');
const { Push } = await import('../dist/push.js');
const { Chat } = await import('../dist/chat.js');
const { DeviceCreds } = await import('../dist/devicecreds.js');
const { loadPolicy } = await import('../dist/config.js');
const { canSurface } = await import('../dist/policy.js');
const { DriveSummaries } = await import('../dist/drive-summary.js');
const { registerDriveSummaryRoutes } = await import('../dist/drive-summary-routes.js');

const MIN = 60_000;
const ROSTER = [
  { key: 'devon', name: 'Devon Swartz', ha_person: 'person.devon', trackers: ['device_tracker.devon_phone'], battery: null, geocode: null, visible_to: ['admin', 'member'] },
  { key: 'vida', name: 'Vida Swartz', ha_person: 'person.vida', trackers: ['device_tracker.vida_phone'], battery: null, geocode: null, visible_to: ['admin', 'member'] },
  { key: 'secret', name: 'Admin Only', ha_person: 'person.secret', trackers: ['device_tracker.secret_phone'], battery: null, geocode: null, visible_to: ['admin'] },
];
const fakeHa = () => ({ states: new Map(), onState() { return () => {}; }, areaOf: () => null, callService() { throw new Error('a test called an HA service'); } });
const dirs = [];
process.on('exit', () => { for (const d of dirs) { try { rmSync(d, { recursive: true, force: true }); } catch { /* temp */ } } });

const dayFmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit' });
const localDay = (ms) => dayFmt.format(new Date(ms));

/** The fixture commute, shifted so it ARRIVED `agoMin` minutes ago, ingested for `who`. */
function seed(people, who, agoMin) {
  const { points, arriveSec } = commute();
  const t0 = points.reduce((m, p) => Math.min(m, p.ts), Infinity);
  const shift = (Date.now() - agoMin * MIN) - (t0 + arriveSec * 1000);
  const pts = points.map((p) => ({ ...p, ts: p.ts + shift })).sort((a, b) => a.ts - b.ts)
    .filter((p) => p.ts <= Date.now());
  for (const p of pts) people.ingest({ person: who, ts_ms: p.ts, lat: p.lat, lon: p.lon, accuracy: p.accuracy, speed: p.speed, source: 'casa:ios' });
  return { arriveMs: t0 + arriveSec * 1000 + shift, pts };
}

async function harness() {
  const dir = mkdtempSync(join(tmpdir(), 'casa-history-'));
  dirs.push(dir);
  const ha = fakeHa();
  const people = new People(dir, ROSTER.map((p) => ({ ...p })), ha, () => {});
  for (const pl of PLACES) people.upsertPlace({ name: pl.name, lat: pl.lat, lon: pl.lon, radius_m: pl.radius_m, icon: pl.icon });
  const policy = loadPolicy();
  const audit = new Audit(dir);
  const app = Fastify();
  app.addHook('preHandler', async (req) => {
    const user = String(req.headers['x-test-user'] ?? 'devon');
    req.principal = { sub: `sub-${user}`, user, role: String(req.headers['x-test-role'] ?? 'admin'), device: null, stepUpAt: Math.floor(Date.now() / 1000), amr: [], via: 'oidc' };
  });
  registerRoutes(app, { policy, audit, ha, push: new Push(dir), chat: new Chat(dir), people, creds: new DeviceCreds(dir) });
  const sent = [];
  const mkDrives = (mode, quiet = null) => new DriveSummaries({
    dataDir: dir, mode, tz: 'America/Chicago', people,
    viewers: () => [{ user: 'devon', role: 'admin', surfaceAllowed: true }, { user: 'vida', role: 'member', surfaceAllowed: true }, { user: 'guest', role: 'guest', surfaceAllowed: canSurface(policy, 'guest', 'people').allow }],
    quietOf: () => quiet,
    push: { configured: () => true, sendToUser: async (user, payload) => { sent.push({ user, payload }); return { sent: 1, failed: 0, pruned: 0, errors: [] }; } },
    log: () => {},
  });
  const drives = mkDrives('live');
  registerDriveSummaryRoutes(app, { drives, people, audit, surfaceAllowed: (role) => canSurface(policy, role, 'people').allow, quietOf: () => null });
  await app.ready();
  return { app, people, drives, sent, mkDrives, policy };
}

const get = (h, url, role = 'admin', user = 'devon') => h.app.inject({ method: 'GET', url, headers: { 'x-test-role': role, 'x-test-user': user } });

test('history: a visible person\'s day is the trail plus stops and the drive', async () => {
  const h = await harness();
  const { arriveMs } = seed(h.people, 'vida', 30);
  const day = localDay(arriveMs);
  const r = await get(h, `/api/v1/people/vida/history?day=${day}`, 'member', 'vida');
  assert.equal(r.statusCode, 200, r.body);
  const b = r.json();
  assert.equal(b.day, day);
  assert.ok(b.track.length > 50, `track ${b.track.length}`);
  const drive = b.segments.find((s) => s.kind === 'drive');
  if (localDay(arriveMs - 20 * MIN) === day) {   // the whole commute fell on one local day
    assert.ok(drive, JSON.stringify(b.segments.map((s) => s.kind)));
    assert.equal(drive.to.place_name, 'Work');
    assert.ok(drive.distance_m > 19_000 && drive.distance_m < 21_000);
    assert.equal(drive.path, undefined, 'routes ship without a second copy of the trail');
    assert.equal(b.totals.drives, 1);
  }
});

test('history: permissions are the timeline\'s — 404 for no surface, invisible person, bad day', async () => {
  const h = await harness();
  seed(h.people, 'secret', 30);
  assert.equal((await get(h, '/api/v1/people/vida/history', 'guest', 'guest')).statusCode, 404, 'guest: no people surface');
  const hidden = await get(h, '/api/v1/people/secret/history', 'member', 'vida');
  assert.equal(hidden.statusCode, 404, 'member cannot see an admin-only person');
  assert.doesNotMatch(hidden.body, /secret|Admin Only/);
  assert.equal((await get(h, '/api/v1/people/secret/history', 'admin', 'devon')).statusCode, 200, 'positive control: admin can');
  assert.equal((await get(h, '/api/v1/people/nobody/history', 'admin', 'devon')).statusCode, 404);
  assert.equal((await get(h, '/api/v1/people/vida/history?day=2026-13-40', 'admin', 'devon')).statusCode, 404);
  assert.equal((await get(h, '/api/v1/people/vida/history?day=yesterday', 'admin', 'devon')).statusCode, 404);
});

test('retention: a purged day has no trail and no trips (nothing is invented)', async () => {
  const h = await harness();
  const { arriveMs } = seed(h.people, 'vida', 3 * 24 * 60);   // three days ago
  const day = localDay(arriveMs);
  let b = (await get(h, `/api/v1/people/vida/history?day=${day}`)).json();
  assert.ok(b.track.length > 0 && b.segments.length > 0, 'positive control: the day is there before the purge');
  const res = h.people.purge(1);
  assert.ok(res.points > 0);
  b = (await get(h, `/api/v1/people/vida/history?day=${day}`)).json();
  assert.deepEqual([b.track.length, b.segments.length], [0, 0]);
});

test('drive summary: default off sends nothing; on sends ONE push, names and numbers only', async () => {
  const h = await harness();
  seed(h.people, 'vida', 8);   // arrived at work 8 minutes ago
  let out = await h.drives.observe('vida');
  assert.equal(h.sent.length, 0, 'nobody switched it on');
  assert.equal(out.length, 1, 'the drive was still handled (and claimed) once');
  const h2 = await harness();
  seed(h2.people, 'vida', 8);
  h2.drives.setPref('devon', 'vida', true);
  h2.drives.setPref('guest', 'vida', true);   // a stray row for a role without the surface
  out = await h2.drives.observe('vida');
  assert.deepEqual(h2.sent.map((s) => s.user), ['devon']);
  const alert = h2.sent[0].payload.aps.alert;
  assert.match(alert.title, /Vida.*Work/);
  assert.match(alert.body, /^\d+\.\d mi in \d+ min, top speed \d+ mph$/);
  assert.doesNotMatch(JSON.stringify(h2.sent[0].payload), /41\.5|-90\.5|lat|lon/);
  await h2.drives.observe('vida');
  await h2.drives.tick();
  assert.equal(h2.sent.length, 1, 'never twice for one drive');
});

test('drive summary: dry-run sends nothing, quiet hours hold it, a backlog drive is not news', async () => {
  const h = await harness();
  seed(h.people, 'vida', 8);
  const dry = h.mkDrives('dry-run');
  dry.setPref('devon', 'vida', true);
  await dry.observe('vida');
  assert.equal(h.sent.length, 0);
  assert.equal(dry.counts.would_send, 1);

  const hq = await harness();
  seed(hq.people, 'vida', 8);
  const quiet = hq.mkDrives('live', { start: '00:00', end: '23:59' });
  quiet.setPref('devon', 'vida', true);
  await quiet.observe('vida');
  assert.equal(hq.sent.length, 0);
  assert.equal(quiet.counts.quiet_hours, 1);

  const ho = await harness();
  seed(ho.people, 'vida', 90);   // arrived an hour and a half ago
  ho.drives.setPref('devon', 'vida', true);
  await ho.drives.observe('vida');
  assert.equal(ho.sent.length, 0);
});

test('drive summary prefs API: only people you can see; booleans only; no surface is 404', async () => {
  const h = await harness();
  const put = (body, role = 'member', user = 'vida') => h.app.inject({ method: 'PUT', url: '/api/v1/drive-summaries', payload: body, headers: { 'x-test-role': role, 'x-test-user': user } });
  let r = await get(h, '/api/v1/drive-summaries', 'member', 'vida');
  assert.equal(r.statusCode, 200);
  assert.deepEqual(r.json().people.map((p) => [p.key, p.on, p.self]), [['devon', false, false], ['vida', false, true]], 'default off; admin-only person not offered');
  assert.equal((await put({ person: 'secret', on: true })).statusCode, 404);
  assert.equal((await put({ person: 'devon', on: 'yes' })).statusCode, 400);
  r = await put({ person: 'devon', on: true });
  assert.equal(r.statusCode, 200);
  assert.equal(r.json().people.find((p) => p.key === 'devon').on, true);
  assert.equal((await get(h, '/api/v1/drive-summaries', 'guest', 'guest')).statusCode, 404);
});

test('server.ts wires drive summaries to the same mode, quiet hours and permission as place alerts', () => {
  const src = readFileSync(join(root, 'src', 'server.ts'), 'utf8');
  assert.match(src, /new DriveSummaries\(\{[\s\S]*?mode: env\.placeAlerts[\s\S]*?quietOf: \(v\) => placeAlerts\.quiet\(v\)/);
  assert.match(src, /people\.onChange\(\(person\) => \{ void driveSummaries\.observe/);
  assert.match(src, /registerDriveSummaryRoutes\(app/);
  assert.match(src, /driveSummaries\.start\(\)/);
});
