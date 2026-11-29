/*
 * casa's own collector: the credential, the door it opens, and the door it
 * does not.
 *
 * The iOS half of this feature is a background location collector that posts
 * to /api/v1/ingest/location from a locked phone. The credential it carries
 * is deliberately NOT the session cookie: on 2026-11-27 `lock.*` and
 * `cover.*` came off the step-up list, so a `casa_sid` for an admin can
 * unlock the front door with one POST. A thing that reports coordinates must
 * not be able to do that, and most of this file is the proof that it cannot.
 *
 * What is asserted here, and why each one is here:
 *
 *  1. THE BLAST RADIUS. A device credential is refused EVERY url but one.
 *     The denied set is enumerated from the real route tables in
 *     src/server.ts and src/routes.ts rather than listed by hand, and its
 *     COUNT is asserted — an allowlist that denies nothing because the
 *     principal was never built would otherwise read as a pass. This project
 *     has shipped suites that silently ran fewer checks than they claimed.
 *  2. IT SHIPS DARK. Minting is refused unless the caller's own roster entry
 *     says `collector: casa`, so a build on a phone whose member has not been
 *     switched on is inert.
 *  3. THE INGEST DOOR. Batching, idempotent replay, implausible fixes, and a
 *     rate limit — casa had no rate limiting anywhere before the Map tab's
 *     `Ask`.
 *  4. EVERY REFUSED FIX IS COUNTED AND REACHES THE SCREEN. Devon's standing
 *     rule: "I would rather they not fire if there's an issue so that we
 *     could see issues with the system." A silent filter is a paper-over.
 *
 * The routes are exercised through a real Fastify instance and the REAL
 * `registerRoutes`, with a preHandler built from the same three exported
 * pieces src/server.ts uses — and the last test in the file asserts that
 * src/server.ts really does compose them that way, so this harness cannot
 * pass while production is wired differently.
 *
 * NOT ONE HA SERVICE CALL HAPPENS HERE: the fake upstream throws if anything
 * reaches for `callService`. No lock, cover, alarm or rack-power entity is
 * named anywhere in this file, not even in a call expected to be refused.
 * Three real front-door unlocks have come from test scripts in this repo.
 *
 * The household is Devon, Vida and Miley the dog. The roster below is the
 * example one (`person_one`, `person_two`, `pet`) and the coordinates are a
 * fixture's, not anybody's.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import Database from 'better-sqlite3';
import Fastify from 'fastify';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');

// Before any dist/ import: config.js reads process.env once, at module load.
process.env.CASA_POLICY = join(root, 'config', 'policy.example.yaml');
/* The example house, not the real one: these are read at module load by
   src/lab.ts and src/routes.ts, and their real counterparts are not in the
   repo — a clone has to be able to run this. */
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

const {
  CRED_PREFIX, DEVICE_ALLOWED, DEVICE_ROLE, DEVICE_SCOPE, DeviceCreds,
  denyScoped, deviceMayReach, devicePrincipal, parseCredential,
} = await import('../dist/devicecreds.js');
const {
  IngestLimiter, People, RejectedFixes, implausibleFix, isIngestFault,
  INGEST_ROUTINE, FUTURE_TOLERANCE_MS, collectsForCasa,
} = await import('../dist/people.js');
const { registerRoutes } = await import('../dist/routes.js');
const { Audit } = await import('../dist/audit.js');
const { Push } = await import('../dist/push.js');
const { Chat } = await import('../dist/chat.js');
const { loadPolicy } = await import('../dist/config.js');
const { canRead, canSurface } = await import('../dist/policy.js');

// ------------------------------------------------------------- scaffolding ---

const HOME = { lat: 41.5000, lon: -93.6000 };
const WORK = { lat: 41.5500, lon: -93.6500 };
const MIN = 60_000;

/** The roster the harness runs on: one member switched on, two not. */
const ROSTER = [
  { key: 'person_one', name: 'Person One', ha_person: 'person.person_one',
    trackers: ['device_tracker.person_one_phone'], battery: null, geocode: null,
    collector: 'casa', visible_to: ['admin', 'member'] },
  { key: 'person_two', name: 'Person Two', ha_person: 'person.person_two',
    trackers: ['device_tracker.person_two_phone'], battery: null, geocode: null,
    visible_to: ['admin', 'member'] },
  { key: 'pet', name: 'Pet', trackers: ['device_tracker.pet_collar'],
    battery: null, geocode: null, collector: 'ha', visible_to: ['admin', 'member'] },
];

/** Enough of HaClient to construct People, and nothing that can call out. */
const fakeHa = () => ({
  states: new Map(),
  onState() { return () => {}; },
  areaOf: () => null,
  callService() { throw new Error('a test called an HA service — see hard rule 2'); },
});

const dirs = [];
process.on('exit', () => {
  for (const d of dirs) { try { rmSync(d, { recursive: true, force: true }); } catch { /* temp */ } }
});

/**
 * A real Fastify instance, the real routes, and a preHandler composed from
 * the same exported pieces src/server.ts uses. See the last test.
 */
async function harness({ roster = ROSTER } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'casa-collector-'));
  dirs.push(dir);
  const ha = fakeHa();
  /* A COPY. `People` keeps the array it is handed, so a test that edits a
     member's `collector` would otherwise edit the module-level roster and
     switch the collector off for every test that ran after it. */
  const people = new People(dir, roster.map((p) => ({ ...p })), ha, () => {});
  people.upsertPlace({ name: 'Home', lat: HOME.lat, lon: HOME.lon, radius_m: 100, icon: 'home' });
  const creds = new DeviceCreds(dir);
  const deps = {
    policy: loadPolicy(), audit: new Audit(dir), ha, push: new Push(dir),
    chat: new Chat(dir), people, creds,
  };
  const app = Fastify();
  app.addHook('preHandler', async (req, reply) => {
    if (!req.url.startsWith('/api/')) return;
    /* The three prefixes src/server.ts skips before it builds a principal at
       all: each carries its own capability in the url (an HMAC and an expiry)
       because an <img> tag and a push extension cannot send a header. Mirrored
       here so the harness refuses in the same places production does — and
       asserted to still be there, in the last test in this file. */
    if (req.url.startsWith('/api/v1/snapshot/')) return;
    if (req.url.startsWith('/api/v1/s/')) return;
    if (req.url.startsWith('/api/v1/public/')) return;
    const bearer = String(req.headers.authorization ?? '').replace(/^Bearer /i, '');
    if (bearer.startsWith(CRED_PREFIX)) {
      const c = creds.resolve(bearer);
      if (!c) return reply.code(401).send({ error: 'unauthorized' });
      req.principal = devicePrincipal(c);
    } else {
      // A signed-in member, as a session would produce one.
      const user = String(req.headers['x-test-user'] ?? 'person_one');
      req.principal = {
        sub: `sub-${user}`, user, role: String(req.headers['x-test-role'] ?? 'admin'),
        device: null, stepUpAt: Math.floor(Date.now() / 1000), amr: [], via: 'oidc',
      };
    }
    if (denyScoped(req.principal, req.method, req.url)) {
      return reply.code(404).send({ error: 'not_found' });
    }
  });
  registerRoutes(app, deps);
  await app.ready();
  const db = new Database(join(dir, 'casa.db'));
  return { app, dir, db, people, creds, deps };
}

/**
 * Mint a credential the way the app does: through the real route.
 *
 * `hasCredential` is the shell's report of whether it already holds one. It
 * is left OFF THE WIRE ENTIRELY unless a caller passes it, so every test
 * written before the flag existed still sends byte-identically what it sent
 * then — and so the absent case stays covered by all of them rather than by
 * one test that remembers to check it.
 */
async function enrol(h, { user = 'person_one', token = 'a'.repeat(64), hasCredential } = {}) {
  const payload = { token, name: 'iPhone', want_collector: true };
  if (hasCredential !== undefined) payload.has_credential = hasCredential;
  const r = await h.app.inject({
    method: 'POST', url: '/api/v1/devices',
    headers: { 'x-test-user': user },
    payload,
  });
  return { status: r.statusCode, body: r.json(), raw: r.payload };
}

const post = (h, secret, payload) => h.app.inject({
  method: 'POST', url: '/api/v1/ingest/location',
  headers: { authorization: `Bearer ${secret}` },
  payload,
});

const pointCount = (db, person) => db
  .prepare('SELECT COUNT(*) n FROM location_points WHERE person=?').get(person).n;

// ------------------------------------------------------- the wire format ---

test('a credential parses only in exactly one shape', () => {
  const parsed = parseCredential(`${CRED_PREFIX}0123456789abcdef.${'s'.repeat(43)}`);
  assert.deepEqual(parsed, { id: '0123456789abcdef', secret: 's'.repeat(43) });
  for (const bad of [
    '', 'casa1.', 'casa2.0123456789abcdef.secretsecretsecretsecret',
    'Bearer casa1.0123456789abcdef.secretsecretsecretsecret',
    'casa1.0123456789abcdef',                                   // two parts
    'casa1.0123456789abcdef.a.b',                               // four
    'casa1.0123456789abcdef.short',                             // secret too short
    'casa1.NOTHEX789abcdef.secretsecretsecretsecret',           // id not hex
    'casa1.0123456789abcde.secretsecretsecretsecret',           // id too short
  ]) {
    assert.equal(parseCredential(bad), null, `${JSON.stringify(bad)} parsed`);
  }
  assert.equal(parseCredential(null), null);
  assert.equal(parseCredential(undefined), null);
});

// ------------------------------------------------- the blast radius, counted ---

/** Every route this app registers, read out of the source of both tables. */
function registeredRoutes(file) {
  const src = readFileSync(join(root, 'src', file), 'utf8');
  const out = [];
  const re = /app\.(get|post|put|patch|delete)\b/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    // The path is the first argument, so the first `/`-leading literal after
    // the call is it — however many lines of generics sit in between.
    const q = src.slice(m.index, m.index + 800).match(/['"`](\/[^'"`\n]*)['"`]/);
    if (q) out.push({ method: m[1].toUpperCase(), path: q[1] });
  }
  return out;
}

test('a device credential is refused EVERY route but one, counted', () => {
  const routes = [...registeredRoutes('server.ts'), ...registeredRoutes('routes.ts')];
  // If the scan breaks, everything below passes having checked nothing.
  assert.ok(routes.length >= 50, `only ${routes.length} routes scanned — the scan broke`);
  for (const must of ['/api/v1/me', '/api/v1/action', '/api/v1/audit', '/api/v1/people',
    '/api/v1/places', '/api/v1/states', '/api/v1/health', '/api/v1/ingest/location']) {
    assert.ok(routes.some((r) => r.path === must), `the scan missed ${must}`);
  }

  const p = devicePrincipal({
    id: '0123456789abcdef', user: 'person_one', scope: DEVICE_SCOPE, name: 'iPhone',
    apns_token: null, created: '', last_seen: null, expires: Date.now() + 1000, revoked_at: null,
  });
  const allowed = routes.filter((r) => !denyScoped(p, r.method, r.path));
  assert.deepEqual(allowed, [{ method: 'POST', path: '/api/v1/ingest/location' }]);
  // Said as a count as well as a shape: the one that is open, and all the
  // rest shut, with the number of them written down.
  assert.equal(allowed.length, 1);
  assert.equal(routes.length - allowed.length, routes.length - 1);
  assert.equal(DEVICE_ALLOWED.length, 1);

  // The WebSocket upgrade is not in a route table and is denied too.
  assert.equal(denyScoped(p, 'GET', '/api/v1/stream'), true);
  // Same path, wrong method.
  for (const m of ['GET', 'PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS']) {
    assert.equal(denyScoped(p, m, '/api/v1/ingest/location'), true, `${m} passed`);
  }
  // Traversal, in its usual disguises, and a prefix that merely starts right.
  for (const u of [
    '/api/v1/ingest/location/../people',
    '/api/v1/ingest/location/../../auth/logout',
    '/api/v1/ingest/location/',
    '/api/v1/ingest/locationx',
    '/api/v1/ingest/location/extra',
    '//api/v1/ingest/location',
    '/API/V1/INGEST/LOCATION',
  ]) {
    assert.equal(denyScoped(p, 'POST', u), true, `${u} passed the allowlist`);
  }
  // A query string does not change what a credential may reach, either way.
  assert.equal(denyScoped(p, 'POST', '/api/v1/ingest/location?x=1'), false);
  assert.equal(denyScoped(p, 'POST', '/api/v1/ingest/location#x'), false);
  assert.equal(deviceMayReach('POST', '/api/v1/ingest/location?a=b&c=d'), true);

  // A principal with no scopes is a session and is never denied here.
  const session = { ...p, scopes: undefined, role: 'admin' };
  for (const r of routes) assert.equal(denyScoped(session, r.method, r.path), false);
  // A credential carrying some OTHER scope reaches nothing at all, including
  // the ingest route: an unknown scope is not a wildcard.
  const other = { ...p, scopes: ['places:write'] };
  for (const r of routes) assert.equal(denyScoped(other, r.method, r.path), true);
});

test('a device principal can never step up and no policy grants it anything', () => {
  const p = devicePrincipal({
    id: 'abcdef0123456789', user: 'person_one', scope: DEVICE_SCOPE, name: null,
    apns_token: null, created: '', last_seen: null, expires: 0, revoked_at: null,
  });
  assert.equal(p.stepUpAt, null, 'a collector must never satisfy a step-up');
  assert.equal(p.via, 'device');
  assert.equal(p.role, DEVICE_ROLE);
  assert.deepEqual(p.scopes, [DEVICE_SCOPE]);
  assert.equal(p.user, 'person_one', 'identity comes from the stored binding');

  /*
   * Belt and braces: the role it carries is one no policy defines, so even a
   * device principal that somehow got past the allowlist would read nothing
   * and write nothing. Asserted against the policy that actually ships here.
   */
  const policy = loadPolicy();
  assert.ok(!Object.keys(policy.roles).includes(DEVICE_ROLE),
    `the policy defines a "${DEVICE_ROLE}" role, which would give the collector a surface`);
  const surfaces = Object.keys(policy.surfaces);
  assert.ok(surfaces.length >= 5, `only ${surfaces.length} surfaces — the policy did not load`);
  for (const s of surfaces) {
    assert.equal(canSurface(policy, DEVICE_ROLE, s).allow, false, `${s} is open to a device`);
  }
  for (const id of ['light.a_lamp', 'sensor.a_reading', 'switch.a_plug', 'camera.a_camera']) {
    assert.equal(canRead(policy, DEVICE_ROLE, id).allow, false, `${id} is readable by a device`);
  }
});

// ------------------------------------------------------- the credential store ---

test('the plaintext is returned once and the table keeps only a hash', async () => {
  const h = await harness();
  const { body } = await enrol(h);
  const secret = body.collector.credential;
  assert.ok(secret.startsWith(CRED_PREFIX));
  const rows = h.db.prepare('SELECT * FROM device_creds').all();
  assert.equal(rows.length, 1);
  const row = rows[0];
  assert.equal(row.user, 'person_one');
  assert.equal(row.scope, DEVICE_SCOPE);
  assert.equal(row.revoked_at, null);
  // The secret itself is nowhere in the row, under any spelling.
  const parsed = parseCredential(secret);
  const dump = JSON.stringify(row);
  assert.ok(!dump.includes(parsed.secret), 'the plaintext secret is in the table');
  assert.ok(!dump.includes(secret));
  assert.match(row.hash, /^[0-9a-f]{64}$/);
  // And nothing reads it back out: the listing has no hash at all.
  const list = h.creds.list('person_one');
  assert.equal(list.length, 1);
  assert.ok(!Object.prototype.hasOwnProperty.call(list[0], 'hash'));

  // It resolves, and the near-miss does not.
  assert.equal(h.creds.resolve(secret).user, 'person_one');
  assert.equal(h.creds.resolve(`${CRED_PREFIX}${parsed.id}.${parsed.secret}x`), null);
  assert.equal(h.creds.resolve(`${CRED_PREFIX}${'0'.repeat(16)}.${parsed.secret}`), null);
  assert.equal(h.creds.resolve('not-a-credential'), null);
});

test('re-minting revokes the row it replaces, and a revoked one is dead', async () => {
  const h = await harness();
  const first = (await enrol(h)).body.collector.credential;
  const second = (await enrol(h)).body.collector.credential;
  assert.notEqual(first, second);
  assert.equal(h.creds.resolve(first), null, 'the old credential still works');
  assert.ok(h.creds.resolve(second));
  // One live row per phone, however many foregrounds: `registerDevice()` runs
  // on every launch and must not accumulate credentials.
  assert.equal(h.creds.list('person_one').length, 1);
  assert.equal(h.db.prepare('SELECT COUNT(*) n FROM device_creds').get().n, 2);

  // Revoking by id is the UI's switch-off, and only ever your own.
  const id = h.creds.list('person_one')[0].id;
  assert.equal(h.creds.revoke(id, 'person_two'), false, 'revoked somebody else’s credential');
  const mine = await h.app.inject({
    method: 'DELETE', url: `/api/v1/devices/${id}`, headers: { 'x-test-user': 'person_two' },
  });
  assert.equal(mine.statusCode, 404);
  assert.ok(h.creds.resolve(second), 'a 404 revoked it anyway');
  const gone = await h.app.inject({
    method: 'DELETE', url: `/api/v1/devices/${id}`, headers: { 'x-test-user': 'person_one' },
  });
  assert.equal(gone.statusCode, 200);
  assert.equal(h.creds.resolve(second), null);
  assert.equal(h.creds.list('person_one').length, 0);

  // And a revoked credential cannot post. 401, not a quiet success.
  const r = await post(h, second, { lat: HOME.lat, lon: HOME.lon, ts_ms: Date.now() });
  assert.equal(r.statusCode, 401);
});

test('a credential expires, and using it slides the expiry forward', async () => {
  const h = await harness();
  const secret = (await enrol(h)).body.collector.credential;
  const row = h.db.prepare('SELECT expires FROM device_creds').get();
  assert.ok(row.expires > Date.now() + 300 * 86_400_000, 'a 365-day credential was not minted');
  assert.equal(h.creds.resolve(secret, row.expires + 1), null, 'an expired credential resolved');
  // It is not consumed by having expired once: the clock decides, not a flag.
  assert.ok(h.creds.resolve(secret, Date.now()));
  const after = h.db.prepare('SELECT expires,last_seen FROM device_creds').get();
  assert.ok(after.expires >= row.expires);
  assert.ok(after.last_seen !== null, 'using a credential left no last_seen');
});

test('five live credentials per user is the ceiling', async () => {
  const h = await harness();
  /* Eight DIFFERENT phones. Minting twice for the same name is the
     foreground case and replaces rather than accumulates, which is what the
     test above asserts; this is the other direction. */
  for (let i = 0; i < 8; i++) {
    await h.app.inject({
      method: 'POST', url: '/api/v1/devices', headers: { 'x-test-user': 'person_one' },
      payload: { token: String(i).repeat(64), name: `phone-${i}`, want_collector: true },
    });
  }
  assert.equal(h.creds.list('person_one').length, 5);
  assert.equal(h.db.prepare(
    'SELECT COUNT(*) n FROM device_creds WHERE revoked_at IS NULL').get().n, 5);
});

// --------------------------------------------------------------- ship dark ---

test('minting is refused unless the roster says collector: casa', async () => {
  const h = await harness();
  // Vida and Miley stay on HA-sourced positions and get no enrolment path.
  for (const user of ['person_two', 'pet']) {
    const { status, body } = await enrol(h, { user, token: 'b'.repeat(64) });
    assert.equal(status, 200, 'a member who does not collect must still be able to register push');
    assert.equal(body.collector_enabled, false);
    assert.equal(body.collector, undefined, `${user} was minted a collector credential`);
  }
  // Nor a user who maps to no person at all — a reviewer on the demo.
  const reviewer = await enrol(h, { user: 'reviewer', token: 'c'.repeat(64) });
  assert.equal(reviewer.body.collector_enabled, false);
  assert.equal(reviewer.body.collector, undefined);
  assert.equal(h.db.prepare('SELECT COUNT(*) n FROM device_creds').get().n, 0,
    'something minted a credential for a member who does not collect');

  // And the switched-on member is minted one, in the same breath.
  const on = await enrol(h);
  assert.equal(on.body.collector_enabled, true);
  // The whole credential, exactly as ios/COLLECTOR.md §3 has the page pass
  // it to the shell — and inside the shell's own `looksLikeCredential` rules:
  // three dot-separated parts, `casa1`, and a secret of at least 16 chars
  // drawn from alphanumerics plus `._-`.
  const cred = on.body.collector.credential;
  assert.match(cred, /^casa1\.[0-9a-f]{16}\.[A-Za-z0-9_-]{20,}$/);
  assert.equal(cred.split('.').length, 3);
  assert.equal(parseCredential(cred).id, on.body.collector.id);
  assert.ok(on.body.collector.expires > Date.now());
  assert.equal(h.db.prepare('SELECT COUNT(*) n FROM device_creds').get().n, 1);
  assert.equal(collectsForCasa(ROSTER[0]), true);
  assert.equal(collectsForCasa(ROSTER[1]), false, 'an absent collector field is not casa');
  assert.equal(collectsForCasa(ROSTER[2]), false);
  assert.equal(collectsForCasa(undefined), false);
});

test('switching a member back to HA kills the credential the phone holds', async () => {
  /*
   * "No new credential is issued" is not the same as "the phone has stopped
   * being able to post", and the second one is what switching off means. The
   * roster is read at startup, so this is the next foreground after it
   * changed on the box.
   */
  const h = await harness();
  const secret = (await enrol(h)).body.collector.credential;
  assert.ok(h.creds.resolve(secret));

  // The roster line comes out, the process restarts, the phone foregrounds.
  h.people.list()[0].collector = 'ha';
  const after = await enrol(h);
  assert.equal(after.body.collector_enabled, false);
  assert.equal(after.body.collector, undefined);
  assert.equal(h.creds.resolve(secret), null,
    'the phone can still post after being switched off');
  assert.equal(h.creds.list('person_one').length, 0);

  // And the credential it was holding is refused at the door, not ignored.
  const r = await post(h, secret, { lat: HOME.lat, lon: HOME.lon, ts_ms: Date.now() });
  assert.equal(r.statusCode, 401);
});

// ------------------------------------------- minting only when it is needed ---

/*
 * WHY THESE EXIST. `registerDevice()` runs on every foreground, and minting
 * revokes the row it replaces — so minting every time meant any background
 * upload in flight across a foreground came back 401. The client handles that
 * correctly, which is the problem: a log full of EXPECTED auth failures is
 * where a genuine credential fault hides, and in this house faults have to
 * stay visible.
 *
 * So the shell reports whether it holds one and the server believes it. The
 * four things that must hold, and each is asserted below rather than argued:
 * it does not mint; it does not ROTATE either (the credential the phone is
 * already using has to keep working, or this trade made things worse); it
 * still answers `collector_enabled`, which is the only way a happily
 * collecting phone learns it has been switched off; and switching off still
 * revokes, on this path too.
 */

/** Is the key absent, as opposed to present and null? Those differ here. */
const absent = (obj, key) => !Object.prototype.hasOwnProperty.call(obj, key);

test('a phone that already holds one is not minted another, nor rotated', async () => {
  const h = await harness();
  const first = await enrol(h);
  const secret = first.body.collector.credential;
  const id = first.body.collector.id;
  const created = h.db.prepare('SELECT created FROM device_creds WHERE id=?').get(id).created;

  // Ten foregrounds, each saying "I already have one".
  for (let i = 0; i < 10; i += 1) {
    const again = await enrol(h, { hasCredential: true });
    assert.equal(again.status, 200);

    // Nothing minted — and `credential` OMITTED, not null. The shell reads an
    // absent key as "nothing new, keep what you have"; `null` would be a
    // second spelling of that which it has never been taught.
    assert.ok(absent(again.body, 'collector'),
      'a credential was minted for a phone that said it already had one');
    assert.ok(!('credential' in (again.body.collector ?? {})));
    assert.doesNotMatch(again.raw, /credential/,
      'the word credential reached the wire on a call that minted nothing');
    assert.doesNotMatch(again.raw, /null/, 'a null was sent where a key should be absent');

    // Still switched on, and said so plainly on every one of those calls.
    assert.equal(again.body.collector_enabled, true);
  }

  // NOT ROTATED. The whole point: what the phone is holding still works.
  assert.ok(h.creds.resolve(secret), 'the credential the phone holds stopped working');
  assert.equal(h.creds.list('person_one').length, 1);
  assert.equal(h.db.prepare('SELECT COUNT(*) n FROM device_creds').get().n, 1,
    'ten foregrounds left more than the one row they started with');
  assert.equal(h.db.prepare('SELECT COUNT(*) n FROM device_creds WHERE revoked_at IS NOT NULL').get().n, 0,
    'something was revoked while the phone was happily using it');
  const row = h.db.prepare('SELECT id,created FROM device_creds').get();
  assert.equal(row.id, id, 'the row was replaced rather than left alone');
  assert.equal(row.created, created);

  // And it can still post, which is the outcome all of the above is for.
  const r = await post(h, secret, { lat: HOME.lat, lon: HOME.lon, ts_ms: Date.now() });
  assert.equal(r.statusCode, 200);
});

test('a phone that holds none is minted one, exactly as before', async () => {
  const h = await harness();

  // Said explicitly, and omitted entirely: both mean "holds none", because
  // the direction that cannot leave a collector silently dead is to mint.
  for (const hasCredential of [false, undefined]) {
    const { status, body } = await enrol(h, { hasCredential });
    assert.equal(status, 200);
    assert.equal(body.collector_enabled, true);
    assert.ok(body.collector, `nothing was minted for a phone holding none (has_credential: ${hasCredential})`);
    assert.match(body.collector.credential, /^casa1\.[0-9a-f]{16}\.[A-Za-z0-9_-]{20,}$/);
    assert.ok(h.creds.resolve(body.collector.credential));
  }

  // Two mints, and the second revoked the first: unchanged behaviour.
  assert.equal(h.creds.list('person_one').length, 1);
  assert.equal(h.db.prepare('SELECT COUNT(*) n FROM device_creds').get().n, 2);

  /* Only a literal `true` is a claim. A mangled body must mint rather than
     leave the phone with nothing — these all have to behave like `false`. */
  for (const claim of ['true', 1, {}, [], 'yes', null]) {
    const r = await h.app.inject({
      method: 'POST', url: '/api/v1/devices',
      headers: { 'x-test-user': 'person_one' },
      payload: { token: 'a'.repeat(64), name: 'iPhone', want_collector: true, has_credential: claim },
    });
    assert.equal(r.statusCode, 200);
    assert.ok(r.json().collector, `has_credential: ${JSON.stringify(claim)} was read as a credential`);
  }
});

test('switching a member off still revokes, even when the phone says it holds one', async () => {
  /*
   * THE WORST POSSIBLE REGRESSION HERE would be a phone that keeps posting
   * after being switched off, and the new early exit runs near the code that
   * revokes — so this is the test that matters most in this section.
   */
  const h = await harness();
  const secret = (await enrol(h)).body.collector.credential;
  assert.ok(h.creds.resolve(secret));

  // A foreground while still switched on, claiming to hold one: still alive.
  assert.equal((await enrol(h, { hasCredential: true })).body.collector_enabled, true);
  assert.ok(h.creds.resolve(secret));

  // The roster line comes out. The next foreground still claims to hold one —
  // it does, and that claim must not buy it a reprieve.
  h.people.list()[0].collector = 'ha';
  const after = await enrol(h, { hasCredential: true });
  assert.equal(after.body.collector_enabled, false,
    'a phone claiming to hold a credential was not told it is switched off');
  assert.ok(absent(after.body, 'collector'));
  assert.equal(h.creds.resolve(secret), null,
    'the phone can still post after being switched off');
  assert.equal(h.creds.list('person_one').length, 0);
  assert.equal(h.db.prepare('SELECT COUNT(*) n FROM device_creds WHERE revoked_at IS NULL').get().n, 0);

  // Refused at the door, not ignored.
  const r = await post(h, secret, { lat: HOME.lat, lon: HOME.lon, ts_ms: Date.now() });
  assert.equal(r.statusCode, 401);
});

test('all three surfaces of has_credential agree, in the source', () => {
  /*
   * The Swift cannot be compiled here and the page is not exercised by this
   * suite, so this is the only mechanical check that the three halves of one
   * contract still line up. It is deliberately about the few strings that
   * carry the contract — the key name, and which check decides it — because
   * those are what drift when one surface is edited alone.
   */
  const read = (p) => readFileSync(join(root, p), 'utf8');

  // The shell: ONE notion of "we hold one", and it is looksLikeCredential's.
  const cred = read('ios/Casa/CollectorCredential.swift');
  assert.match(cred, /static var isHeld: Bool/);
  assert.match(cred, /isHeld[\s\S]{0,200}looksLikeCredential\(value\)/,
    'isHeld decides credential validity by some means other than looksLikeCredential');
  for (const f of ['ios/Casa/CollectorController.swift', 'ios/Casa/CollectorUploader.swift']) {
    assert.doesNotMatch(read(f), /CollectorCredential\.load\(\) != nil/,
      `${f} still has a second opinion about holding a credential`);
  }

  // The shell reports it over the bridge, off that same check.
  const ctl = read('ios/Casa/CollectorController.swift');
  assert.match(ctl, /"has_credential": held/);
  assert.match(ctl, /let held = CollectorCredential\.isHeld/);

  // The page sends it on the one call that runs on every foreground.
  const app = read('web/assets/app.js');
  assert.match(app, /has_credential: await heldByShell\(\)/);
  assert.match(app, /window\.casaCollector\?\.has_credential === true/);

  // The server reads a literal true and gates minting on it.
  const routes = read('src/routes.ts');
  assert.match(routes, /const heldByShell = req\.body\?\.has_credential === true;/);
  assert.match(routes, /if \(wantCollector && enabled && !heldByShell\)/);

  // And the contract handed to the next person says the same thing.
  assert.match(read('ios/COLLECTOR.md'), /has_credential/);
});

// ------------------------------------------------------------- the one door ---

test('the credential posts location and reaches nothing else', async () => {
  const h = await harness();
  const secret = (await enrol(h)).body.collector.credential;
  const ok = await post(h, secret, { lat: HOME.lat, lon: HOME.lon, ts_ms: Date.now() });
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.json().stored, 1);
  assert.equal(ok.json().person, 'person_one');

  /*
   * A REPRESENTATIVE SET, not one route: every surface a session can reach,
   * plus the two writes with real-world consequences. Each one is a 404 — the
   * same answer as a thing that does not exist.
   */
  const shut = [
    ['GET', '/api/v1/me'], ['GET', '/api/v1/health'], ['GET', '/api/v1/states'],
    ['GET', '/api/v1/people'], ['GET', '/api/v1/people/person_one'],
    ['GET', '/api/v1/people/person_one/timeline'], ['GET', '/api/v1/people/person_one/track'],
    ['POST', '/api/v1/people/person_one/locate'],
    ['GET', '/api/v1/places'], ['POST', '/api/v1/places'], ['DELETE', '/api/v1/places/home'],
    ['GET', '/api/v1/cameras'], ['GET', '/api/v1/audit'], ['GET', '/api/v1/policy'],
    ['POST', '/api/v1/action'], ['POST', '/api/v1/chat'], ['GET', '/api/v1/finance'],
    ['GET', '/api/v1/lab'], ['GET', '/api/v1/apps'], ['GET', '/api/v1/home'],
    ['POST', '/api/v1/devices'], ['GET', '/api/v1/devices'],
    ['GET', '/api/v1/tiles/10/100/100.png'], ['GET', '/api/v1/stream'],
  ];
  let denied = 0;
  let live = 0;
  for (const [method, url] of shut) {
    const r = await h.app.inject({ method, url, headers: { authorization: `Bearer ${secret}` }, payload: {} });
    assert.equal(r.statusCode, 404, `${method} ${url} answered ${r.statusCode}`);
    denied += 1;
    /*
     * And the same request as a SIGNED-IN MEMBER, which is what stops this
     * loop passing because the routes are dead. A 404 for everybody would
     * prove nothing about the credential. (Six API routes live in
     * src/server.ts rather than in `registerRoutes` and are therefore not in
     * this instance at all — `/api/v1/me`, `/api/v1/action` and the rest.
     * Those are covered by the route-table enumeration above, which reads
     * both files.)
     */
    const asPerson = await h.app.inject({ method, url, headers: { 'x-test-user': 'person_one' }, payload: {} });
    if (asPerson.statusCode !== 404) live += 1;
  }
  // The COUNTS, because a loop that ran zero times denies nothing and a
  // refusal that everybody gets is not a refusal.
  assert.equal(denied, shut.length);
  assert.ok(denied >= 20, `only ${denied} routes were tried`);
  assert.ok(live >= 8,
    `only ${live} of these routes answered a person at all, so the 404s prove little`);

  /*
   * The three url prefixes the preHandler hook skips BEFORE it builds a
   * principal — `/api/v1/public/`, `/api/v1/s/` and `/api/v1/snapshot/` —
   * authenticate on a signature in the url instead, so a bearer is simply
   * not read there. A device credential is therefore worth nothing on them:
   * no signature, no asset.
   */
  for (const url of ['/api/v1/s/cam/a_camera', '/api/v1/snapshot/abc']) {
    const r = await h.app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${secret}` } });
    assert.equal(r.statusCode, 403, `${url} answered ${r.statusCode} to an unsigned request`);
  }

  /*
   * And the one that would matter most if the allowlist ever softened: a
   * credential must not be able to mint ANOTHER credential, which is how a
   * scoped thing escalates itself.
   */
  const mint = await h.app.inject({
    method: 'POST', url: '/api/v1/devices',
    headers: { authorization: `Bearer ${secret}` },
    payload: { token: 'd'.repeat(64), want_collector: true },
  });
  assert.equal(mint.statusCode, 404);
  assert.equal(h.db.prepare('SELECT COUNT(*) n FROM device_creds').get().n, 1);
});

test('the person comes from the binding, never from the body', async () => {
  const h = await harness();
  const secret = (await enrol(h)).body.collector.credential;
  const r = await post(h, secret, {
    person: 'person_two', lat: WORK.lat, lon: WORK.lon, ts_ms: Date.now(),
  });
  assert.equal(r.json().person, 'person_one');
  assert.equal(pointCount(h.db, 'person_one'), 1);
  assert.equal(pointCount(h.db, 'person_two'), 0,
    'a body field wrote history attributed to somebody else');
});

// ------------------------------------------------------- the batch contract ---

test('a batch replayed writes nothing twice', async () => {
  const h = await harness();
  const secret = (await enrol(h)).body.collector.credential;
  const base = Date.now() - 60 * MIN;
  const points = [];
  for (let i = 0; i < 10; i++) {
    points.push({
      ts: Math.floor((base + i * 5 * MIN) / 1000),    // whole seconds, as the client sends
      lat: HOME.lat + i * 0.01, lon: HOME.lon + i * 0.01, accuracy: 12,
    });
  }
  const first = await post(h, secret, { points });
  assert.equal(first.statusCode, 200);
  assert.equal(first.json().received, 10);
  assert.equal(first.json().stored, 10);
  const after = pointCount(h.db, 'person_one');
  assert.equal(after, 10);

  // The same bytes again — the retry of a POST whose reply was never seen.
  const again = await post(h, secret, { points });
  assert.equal(again.statusCode, 200);
  assert.equal(again.json().stored, 0);
  assert.equal(pointCount(h.db, 'person_one'), after, 'the replay wrote rows');
  /*
   * Every point comes back as one of the two ROUTINE refusals, and that
   * distinction is worth knowing before reading a log: the nine older points
   * collide on UNIQUE(person, ts, source) and report `duplicate`, while the
   * NEWEST one is compared against itself by the store's 25 m / 60 s
   * throttle and reports `throttled`. Both mean "no row was written"; neither
   * is a fault.
   */
  const reasons = again.json().results.map((r) => r.reason);
  assert.equal(reasons.length, 10);
  assert.ok(reasons.every((r) => INGEST_ROUTINE.has(r)), `unexpected reasons: ${reasons}`);
  assert.equal(reasons.filter((r) => r === 'duplicate').length, 9);
  assert.equal(reasons.filter((r) => r === 'throttled').length, 1);
  assert.ok(again.json().results.every((r) => r.stored === false));
  // A duplicate is routine and must never be counted as a fault.
  assert.equal(again.json().refused, 0);
  const people = await h.app.inject({ method: 'GET', url: '/api/v1/people' });
  assert.equal(people.json().refused.total, 0);
});

test('over two hundred points is refused whole, not truncated', async () => {
  const h = await harness();
  const secret = (await enrol(h)).body.collector.credential;
  const base = Date.now() - 300 * MIN;
  const points = Array.from({ length: 201 }, (_, i) => ({
    ts_ms: base + i * MIN, lat: HOME.lat + i * 0.001, lon: HOME.lon, accuracy: 10,
  }));
  const r = await post(h, secret, { points });
  assert.equal(r.statusCode, 413);
  assert.equal(r.json().max, 200);
  assert.equal(r.json().sent, 201);
  assert.equal(pointCount(h.db, 'person_one'), 0, 'a refused batch stored part of itself');
  // 200 is the cap, not 199.
  const ok = await post(h, secret, { points: points.slice(0, 200) });
  assert.equal(ok.statusCode, 200);
});

// --------------------------------------------------- implausible, and counted ---

test('an implausible fix is refused AND counted, and the count reaches the map', async () => {
  const h = await harness();
  const secret = (await enrol(h)).body.collector.credential;
  const now = Date.now();
  // One honest fix, so there is a predecessor to be implausible against.
  await post(h, secret, { lat: HOME.lat, lon: HOME.lon, ts_ms: now - 30 * MIN, accuracy: 10 });
  const before = pointCount(h.db, 'person_one');
  assert.equal(before, 1);

  const r = await post(h, secret, { points: [
    // 0,0 — the Gulf of Guinea, which is what a null coordinate arrives as.
    { ts_ms: now - 20 * MIN, lat: 0, lon: 0 },
    // A 40 km accuracy circle is not a position.
    { ts_ms: now - 19 * MIN, lat: HOME.lat, lon: HOME.lon, accuracy: 40_000 },
    { ts_ms: now - 18 * MIN, lat: HOME.lat, lon: HOME.lon, accuracy: -5 },
    // Reykjavík, four minutes after Iowa.
    { ts_ms: now - 15 * MIN, lat: 64.1466, lon: -21.9426, accuracy: 10 },
    // A real fix, in the same batch, which must still be stored.
    { ts_ms: now - 10 * MIN, lat: WORK.lat, lon: WORK.lon, accuracy: 10 },
  ] });
  assert.equal(r.statusCode, 200);
  const body = r.json();
  assert.deepEqual(body.results.map((x) => x.reason ?? 'stored'), [
    'null_island', 'bad_accuracy', 'bad_accuracy', 'implausible_speed', 'stored',
  ]);
  assert.equal(body.stored, 1, 'one bad reading must not fail a batch');
  assert.equal(body.refused, 4);
  assert.equal(pointCount(h.db, 'person_one'), before + 1,
    'a refused fix reached the store');

  /*
   * THE HALF THAT MAKES IT A FILTER RATHER THAN A PAPER-OVER. Devon's rule:
   * "I would rather they not fire if there's an issue so that we could see
   * issues with the system."
   */
  const people = await h.app.inject({ method: 'GET', url: '/api/v1/people' });
  const refused = people.json().refused;
  assert.equal(refused.total, 4);
  assert.equal(refused.people.length, 1);
  assert.equal(refused.people[0].key, 'person_one');
  assert.equal(refused.people[0].count, 4);
  assert.deepEqual(refused.people[0].reasons,
    { null_island: 1, bad_accuracy: 2, implausible_speed: 1 });
  assert.ok(refused.people[0].last_ms >= now - MIN);
  assert.ok(refused.since_ms < now);

  // A member the caller may not see carries no count on their payload.
  const asPet = await h.app.inject({
    method: 'GET', url: '/api/v1/people', headers: { 'x-test-role': 'nobody' },
  });
  assert.equal(asPet.statusCode, 404);
});

test('a plausible drive is not refused, and jitter is not a teleport', () => {
  const now = Date.now();
  const prev = { ts: now, lat: HOME.lat, lon: HOME.lon };
  // 6 km in ten minutes: a commute.
  assert.equal(implausibleFix(prev, { ts: now + 10 * MIN, lat: WORK.lat, lon: WORK.lon }), null);
  // 50 m apart, 100 ms apart — 1800 km/h by arithmetic and noise in fact.
  // This is the guard that keeps the speed test off every honest burst.
  assert.equal(implausibleFix(prev, { ts: now + 100, lat: HOME.lat + 0.00045, lon: HOME.lon }), null);
  // 900 m in a second is under the kilometre floor and is not judged.
  assert.equal(implausibleFix(prev, { ts: now + 1000, lat: HOME.lat + 0.008, lon: HOME.lon }), null);
  // A whole continent away, one minute later, is.
  assert.equal(
    implausibleFix(prev, { ts: now + MIN, lat: 64.1466, lon: -21.9426 }),
    'implausible_speed',
  );
  // An out-of-order or same-instant pair is NOT judged: those are stored and
  // derive nothing by design, and refusing them would drop a retried point.
  assert.equal(implausibleFix(prev, { ts: now, lat: 64.1466, lon: -21.9426 }), null);
  assert.equal(implausibleFix(prev, { ts: now - MIN, lat: 64.1466, lon: -21.9426 }), null);
  // With no predecessor, only the fix's own shape can be judged.
  assert.equal(implausibleFix(null, { ts: now, lat: 64.1466, lon: -21.9426 }), null);
  assert.equal(implausibleFix(null, { ts: now, lat: 0, lon: 0 }), 'null_island');
  assert.equal(implausibleFix(null, { ts: now, lat: HOME.lat, lon: HOME.lon, accuracy: null }), null);
  assert.equal(implausibleFix(null, { ts: now, lat: HOME.lat, lon: HOME.lon, accuracy: 240 }), null);
});

test('routine refusals are never counted as faults', () => {
  const r = new RejectedFixes(1000, 50);
  // The two that are normal for a phone that reports constantly. Counting
  // them would leave the Map tab amber for ever, which is how an alarm stops
  // meaning anything.
  assert.deepEqual([...INGEST_ROUTINE].sort(), ['duplicate', 'throttled']);
  for (const reason of INGEST_ROUTINE) {
    assert.equal(isIngestFault(reason), false);
    r.note('person_one', reason);
  }
  r.note('person_one', '');
  r.note('person_one', undefined);
  assert.equal(r.summary().total, 0);

  // Everything else is a fault BY DEFAULT, including a reason added later: a
  // refusal nobody counted is the silent filter this exists to prevent.
  assert.equal(isIngestFault('some_future_reason'), true);
  r.note('person_one', 'bad_lat');
  r.note('person_one', 'bad_lat');
  r.note('person_two', 'some_future_reason');
  const s = r.summary();
  assert.equal(s.total, 3);
  assert.deepEqual(s.people.map((x) => [x.key, x.count]), [['person_one', 2], ['person_two', 1]]);
  assert.deepEqual(s.people[0].reasons, { bad_lat: 2 });

  // And the window rolls: yesterday's fault is not today's bar.
  const now = Date.now();
  const w = new RejectedFixes(1000, 50);
  w.note('person_one', 'bad_lat', now - 2000);
  assert.equal(w.summary(now).total, 0);
  assert.deepEqual(w.summary(now).people, []);
  w.note('person_one', 'bad_lat', now - 500);
  assert.equal(w.summary(now).total, 1);

  // Capped, so a client stuck in a loop cannot grow it without bound.
  const c = new RejectedFixes(60_000, 10);
  for (let i = 0; i < 200; i++) c.note('person_one', 'bad_lat');
  assert.equal(c.summary().people[0].count, 10);
});

// ------------------------------------------------------------- the two clocks ---

test('a fix from the future is refused by the ROUTE, with one number', async () => {
  /*
   * The route allowed 24 hours and the store five minutes, so every point in
   * between passed the route and was refused by the store — the route's own
   * bound was unreachable dead code, and its justification (a flight crossing
   * time zones) was wrong anyway: these are epoch timestamps. The route now
   * imports the store's constant, so the two cannot drift apart again.
   */
  const h = await harness();
  const secret = (await enrol(h)).body.collector.credential;
  assert.equal(FUTURE_TOLERANCE_MS, 5 * 60 * 1000);
  const r = await post(h, secret, { points: [
    { ts_ms: Date.now() + 10 * MIN, lat: HOME.lat, lon: HOME.lon },
    { ts_ms: Date.now() + 25 * 3_600_000, lat: HOME.lat, lon: HOME.lon },
    { ts_ms: Date.now() - 31 * 86_400_000, lat: HOME.lat, lon: HOME.lon },
  ] });
  assert.deepEqual(r.json().results.map((x) => x.reason),
    ['timestamp_in_future', 'timestamp_in_future', 'timestamp_too_old']);
  assert.equal(pointCount(h.db, 'person_one'), 0, 'the store saw a future point');
  // Both ends counted: a wrong clock is exactly the issue Devon wants to see.
  assert.equal(r.json().refused, 3);
  // The route's own constant is gone, not merely unused.
  const src = readFileSync(join(root, 'src', 'routes.ts'), 'utf8');
  // Gone as a DECLARATION and as a comparison; it survives only in the
  // comment that records why it was wrong.
  assert.ok(!/const INGEST_FUTURE_MS/.test(src),
    'the route still declares its own future bound, which is the thing that drifted');
  assert.ok(!/\+ INGEST_FUTURE_MS/.test(src));
  assert.ok(/ts > now \+ FUTURE_TOLERANCE_MS/.test(src),
    'the route no longer refuses a future point against the store’s own number');
});

// ------------------------------------------------------------ the rate limit ---

test('the sixty-first request in a window is refused with Retry-After', async () => {
  const h = await harness();
  const secret = (await enrol(h)).body.collector.credential;
  const ts = Date.now() - 10 * MIN;
  let last = null;
  for (let i = 0; i < 60; i++) {
    last = await post(h, secret, { lat: HOME.lat, lon: HOME.lon, ts_ms: ts + i });
    assert.equal(last.statusCode, 200, `request ${i + 1} was refused`);
  }
  const over = await post(h, secret, { lat: HOME.lat, lon: HOME.lon, ts_ms: ts + 99 });
  assert.equal(over.statusCode, 429);
  assert.equal(over.json().error, 'rate_limited');
  const retry = Number(over.headers['retry-after']);
  assert.ok(Number.isInteger(retry) && retry >= 1 && retry <= 300, `odd Retry-After: ${retry}`);
  assert.ok(over.json().next_allowed_ms > Date.now());

  // A session for the same person is a different principal and is unaffected:
  // one phone's retry storm must not stop ingest for anybody else.
  const session = await h.app.inject({
    method: 'POST', url: '/api/v1/ingest/location',
    headers: { 'x-test-user': 'person_one' },
    payload: { lat: HOME.lat, lon: HOME.lon, ts_ms: ts + 100 },
  });
  assert.equal(session.statusCode, 200);
});

test('the limiter is a rolling window, per key, and recovers', () => {
  const l = new IngestLimiter(3, 60);
  const t = Date.now();
  for (let i = 0; i < 3; i++) {
    assert.equal(l.check('a', t + i).ok, true);
    l.took('a', t + i);
  }
  const v = l.check('a', t + 3);
  assert.equal(v.ok, false);
  assert.equal(v.retry_after_sec, 60);
  assert.equal(v.next_allowed_ms, t + 60_000);
  assert.equal(l.usedThisWindow('a', t + 3), 3);
  // Another principal has its own bucket.
  assert.equal(l.check('b', t + 3).ok, true);
  assert.equal(l.usedThisWindow('b', t + 3), 0);
  // The oldest falling out of the window is what frees a slot, not a reset.
  assert.equal(l.check('a', t + 59_999).ok, false);
  assert.equal(l.check('a', t + 60_001).ok, true);
  // Two of the three have fallen out by then; the third is 59_999 ms old.
  assert.equal(l.usedThisWindow('a', t + 60_001), 1);
  assert.equal(l.usedThisWindow('a', t + 60_003), 0);
  // `check` never consumes: a request that dies later must not spend a slot.
  for (let i = 0; i < 5; i++) assert.equal(l.check('c', t).ok, true);
});

// ------------------------------------------------- the harness is production ---

test('src/server.ts wires the same three pieces this file tested', () => {
  /*
   * The harness above builds its own preHandler, so on its own it proves the
   * exported pieces and not the server. This is the other half: the real
   * server has to resolve a `casa1.` bearer into a device principal and apply
   * the same denial, in the hook, before any route sees the request.
   */
  const src = readFileSync(join(root, 'src', 'server.ts'), 'utf8');
  assert.match(src, /from '\.\/devicecreds\.js'/);
  assert.match(src, /bearer\.startsWith\(CRED_PREFIX\)/);
  assert.match(src, /creds\.resolve\(bearer\)/);
  assert.match(src, /return devicePrincipal\(cred\)/);
  assert.match(src, /denyScoped\(req\.principal, req\.method, req\.url\)/);

  // The three signature-carrying prefixes are still skipped before any
  // principal is built, and the device tier is still after them.
  for (const skip of ['/api/v1/snapshot/', '/api/v1/s/', '/api/v1/public/']) {
    assert.ok(src.includes(`req.url.startsWith('${skip}')`), `${skip} is no longer skipped`);
  }
  const hook = src.indexOf("app.addHook('preHandler'");
  const deny = src.indexOf('denyScoped(req.principal');
  const csrf = src.indexOf("req.headers['x-casa']");
  assert.ok(hook > 0 && deny > hook, 'the denial is not inside the preHandler hook');
  assert.ok(deny < csrf, 'the denial runs after the CSRF check rather than before it');
  // The device credential is checked BEFORE verifyToken, which would reject
  // it as a malformed JWT.
  assert.ok(src.indexOf('CRED_PREFIX)') < src.indexOf('return verifyToken(bearer, users)'));
  // And the routes get the store, or minting could not work at all.
  assert.match(src, /registerRoutes\(app, \{[^}]*creds[^}]*\}\)/);

  // The WebSocket upgrade authenticates on its own and never builds a device
  // principal, so a credential cannot open a stream.
  const upgrade = src.slice(src.indexOf("app.server.on('upgrade'"));
  assert.ok(upgrade.length > 200, 'the upgrade handler was not found');
  assert.ok(!upgrade.includes('principalFor'), 'the upgrade handler now uses principalFor');
  assert.ok(!upgrade.includes('devicePrincipal'));
  assert.ok(upgrade.includes('verifyToken'));
});
