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
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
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
const {
  COLLECTOR_NAME, DeviceEnvelopes, ENVELOPE_KEYS, collectorReport, networkRead,
  parseEnvelope, collectorSummary,
} = await import('../dist/collector.js');
const { labDetail, labOverview } = await import('../dist/lab.js');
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

test('a device credential is refused EVERY route but its allowlist, counted', () => {
  // server.ts, routes.ts and every *-routes.ts module: the allowlist widened in
  // 1.0.2 to routes that live in live-routes.ts and messages-routes.ts.
  const extra = readdirSync(join(root, 'src')).filter((f) => f.endsWith('-routes.ts'));
  const routes = [...registeredRoutes('server.ts'), ...registeredRoutes('routes.ts'), ...extra.flatMap((f) => registeredRoutes(f))];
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
  // A route table entry carries `:id`; the allowlist matches digits there, so
  // check the parameterised one with a concrete id.
  const concrete = (r) => ({ ...r, path: r.path.replace('/messages/:id/', '/messages/7/') });
  const allowed = routes.filter((r) => !denyScoped(p, r.method, concrete(r).path))
    .map((r) => `${r.method} ${r.path}`).sort();
  assert.deepEqual(allowed, [
    'DELETE /api/v1/live/omw',
    'GET /api/v1/people/glance',
    'POST /api/v1/ingest/location',
    'POST /api/v1/live/omw',
    'POST /api/v1/live/tokens',
    'POST /api/v1/messages/:id/reply',
  ]);
  // Said as a count as well as a shape: the six that are open (each one a
  // route that exists), and all the rest shut.
  assert.equal(allowed.length, 6);
  assert.equal(DEVICE_ALLOWED.length, 6);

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
    'null_island', 'coarse_fix', 'bad_accuracy', 'implausible_speed', 'stored',
  ]);
  assert.equal(body.stored, 1, 'one bad reading must not fail a batch');
  /* The 40 km circle is refused but routine: it is not counted as a fault,
     so the map's "couldn't be used" bar does not fire on an iOS cell fix. */
  assert.equal(body.refused, 3);
  assert.equal(pointCount(h.db, 'person_one'), before + 1,
    'a refused fix reached the store');

  /*
   * THE HALF THAT MAKES IT A FILTER RATHER THAN A PAPER-OVER. Devon's rule:
   * "I would rather they not fire if there's an issue so that we could see
   * issues with the system."
   */
  const people = await h.app.inject({ method: 'GET', url: '/api/v1/people' });
  const refused = people.json().refused;
  assert.equal(refused.total, 3);
  assert.equal(refused.people.length, 1);
  assert.equal(refused.people[0].key, 'person_one');
  assert.equal(refused.people[0].count, 3);
  assert.deepEqual(refused.people[0].reasons,
    { null_island: 1, bad_accuracy: 1, implausible_speed: 1 });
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
  // The 2026-12-09 refusal: an iOS cell fix, ±14472 m. Coarse, not wrong.
  assert.equal(implausibleFix(null, { ts: now, lat: HOME.lat, lon: HOME.lon, accuracy: 14472 }), 'coarse_fix');
  assert.equal(implausibleFix(null, { ts: now, lat: HOME.lat, lon: HOME.lon, accuracy: -1 }), 'bad_accuracy');
  assert.equal(implausibleFix(null, { ts: now, lat: HOME.lat, lon: HOME.lon, accuracy: 9_999 }), null);
  assert.equal(implausibleFix(null, { ts: now, lat: HOME.lat, lon: HOME.lon, accuracy: null }), null);
  assert.equal(implausibleFix(null, { ts: now, lat: HOME.lat, lon: HOME.lon, accuracy: 240 }), null);
});

test('routine refusals are never counted as faults', () => {
  const r = new RejectedFixes(1000, 50);
  // The two that are normal for a phone that reports constantly. Counting
  // them would leave the Map tab amber for ever, which is how an alarm stops
  // meaning anything.
  // …plus 'paused': the person chose not to share, and their phone keeps
  // sending by design (pause sharing, 2026-12-03).
  // …plus 'coarse_fix': an iOS cell-tower fix (±14 km) is vague, not wrong
  // (2026-12-09: it put "couldn't be used" on the map for a full day).
  assert.deepEqual([...INGEST_ROUTINE].sort(), ['coarse_fix', 'duplicate', 'paused', 'throttled']);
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

/* ============================================ what the phone says about itself ===
 *
 * The `device` envelope. It was on the wire from the first iOS build and the
 * server read NONE of it, which is why the morning of 2026-11-30 — a drive that
 * came back as a point every few minutes — could only be diagnosed by
 * arithmetic over the gaps in the stored trail. Gap arithmetic cannot tell "the
 * burst never started" from "the burst ran and every point it produced was
 * refused", and guessing between those two is how a fix gets made to the wrong
 * half of a system.
 *
 * Four properties are asserted here, and all four are failure modes that have
 * actually shipped in this repo:
 *
 *  1. A MALFORMED ENVELOPE COSTS NO POINTS. The points are the payload.
 *  2. UNKNOWN KEYS ARE ACCEPTED AND IGNORED — the iOS build ships on its own
 *     schedule, so the server WILL be older than the app.
 *  3. NOTHING-EVER-REPORTED IS NOT A FAULT. An install that has not started
 *     must not light the same lamp as one that broke.
 *  4. NOTHING ABOUT AUTHORIZATION READS ANY OF IT. It is client-supplied, which
 *     puts it in the same category as the body's `person` field.
 */

/** The envelope a healthy app sends mid-burst. Spelled out once, here. */
const FULL_ENVELOPE = {
  collector: 'casa:ios',
  authorization: 'always',
  precise: true,
  battery_state: 'unplugged',
  queued: 0,
  bursting: true,
  burst_started_ts: 1764500000,
  burst_reason: 'drive',
  spine: true,
  launches: 12,
  last_trigger: 'burst',
};

/**
 * The same app one release later, when it learned about interfaces.
 *
 * Kept SEPARATE from FULL_ENVELOPE rather than folded into it, and that is
 * deliberate: every test above sends what it sent before the key existed, so
 * "an app that does not mention its network" stays covered by twenty tests
 * instead of by one that remembers to check.
 *
 * There is no network NAME in here and there must never be one. The phone
 * decides on its own, against a salted hash in its Keychain, whether the wifi
 * it sees is one it has seen inside a saved place, and uploads the yes or no.
 */
const NET_ENVELOPE = { ...FULL_ENVELOPE, network: 'wifi', network_known: true, network_at_place: true };

test('the whole contract is read, and every field lands where it is named', () => {
  const e = parseEnvelope(FULL_ENVELOPE);
  assert.equal(e.collector, 'casa:ios');
  assert.equal(e.authorization, 'always');
  assert.equal(e.precise, true);
  assert.equal(e.battery_state, 'unplugged');
  assert.equal(e.queued, 0);
  assert.equal(e.bursting, true);
  assert.equal(e.spine, true);
  assert.equal(e.launches, 12);
  assert.equal(e.last_trigger, 'burst');
  assert.equal(e.burst_reason, 'drive');
  // Epoch SECONDS on the wire, milliseconds in the store — one unit inside
  // casa, so nothing downstream has to know which half it is holding.
  assert.equal(e.burst_started_ms, 1764500000000);
  assert.deepEqual(e.unknown_keys, []);
  // The contract itself, asserted as a set: a key quietly dropped from
  // ENVELOPE_KEYS would start being reported as "unknown" instead of read.
  for (const k of Object.keys(FULL_ENVELOPE)) {
    assert.ok(ENVELOPE_KEYS.includes(k), `${k} is not in the known-key list`);
  }
  /* 14 through 2026-11-30, then seven drive-detection keys (motion,
     motion_activity, departure, departure_radius, regions, events_queued,
     events_dropped). Pinned, so a key quietly added or dropped is a decision. */
  /* Then nine phone-health keys (2026-12-04, docs/heartbeat.md): heartbeat,
     app_version, low_power, background_refresh, battery_level, departure_lat,
     departure_lon, departure_armed_ts, geofences. */
  assert.equal(ENVELOPE_KEYS.length, 30);

  /* And the three keys added later the same day, through the identical call.
     An app that does not mention them reads as null, not as false. */
  assert.equal(e.network, null);
  assert.equal(e.network_known, null);
  assert.equal(e.network_at_place, null);
  const n = parseEnvelope(NET_ENVELOPE);
  assert.equal(n.network, 'wifi');
  assert.equal(n.network_known, true);
  assert.equal(n.network_at_place, true);
  // Recognised, so NOT reported as something this server does not read.
  assert.deepEqual(n.unknown_keys, []);
  for (const k of Object.keys(NET_ENVELOPE)) {
    assert.ok(ENVELOPE_KEYS.includes(k), `${k} is not in the known-key list`);
  }
});

test('a malformed envelope is null, never a throw and never a half-read row', () => {
  /*
   * Enumerated rather than spot-checked. `null` here means "there was nothing
   * to record", which is ALSO the ordinary case for the Home-Assistant-sourced
   * path — it posts no envelope at all and must stay exactly as unaffected by
   * this as it was before the field was read.
   */
  for (const bad of [
    undefined, null, '', 'casa:ios', 0, 1, true, false, NaN, [], [1, 2],
    ['collector'], () => {},
  ]) {
    assert.equal(parseEnvelope(bad), null, `${JSON.stringify(bad)} parsed as an envelope`);
  }
  // POSITIVE CONTROL through the identical call: the parser is not simply
  // returning null for everything.
  assert.notEqual(parseEnvelope({ bursting: true }), null);
  assert.equal(parseEnvelope({ bursting: true }).bursting, true);

  // An object whose every value is the wrong type is a row of nulls, not a
  // throw: the app said something, and none of it was usable.
  const junk = parseEnvelope({
    collector: 7, authorization: {}, precise: 'yes', battery_state: [],
    queued: 'lots', bursting: 1, burst_started_ts: 'soon', burst_reason: null,
    spine: 'on', launches: -4, last_trigger: 99,
    network: 5, network_known: 'yes', network_at_place: 'no',
    motion: 3, motion_activity: [], departure: 'armed', departure_radius: -150,
    regions: 'four', events_queued: {}, events_dropped: -1,
  });
  assert.deepEqual(junk, {
    collector: null, authorization: null, precise: null, battery_state: null,
    queued: null, bursting: null, burst_started_ms: null, burst_reason: null,
    spine: null, launches: null, last_trigger: null,
    network: null, network_known: null, network_at_place: null,
    motion: null, motion_activity: null, departure: null, departure_radius: null,
    regions: null, events_queued: null, events_dropped: null,
    heartbeat: null, app_version: null, low_power: null, background_refresh: null,
    battery_level: null, departure_armed_ms: null, geofences: null,
    unknown_keys: [],
  });
});

test('a boolean is TRI-state: false and "not said" are different facts', () => {
  /*
   * The whole reason the fields are nullable. `spine: false` is a collector
   * running without its fallback watch — the state that produced a point every
   * few minutes. An older app that does not send the key is not making that
   * claim, and accusing it of being degraded would be a fault invented out of
   * an absence.
   */
  assert.equal(parseEnvelope({ spine: false }).spine, false);
  assert.equal(parseEnvelope({ spine: true }).spine, true);
  assert.equal(parseEnvelope({}).spine, null);
  for (const v of [0, 1, '', 'false', 'true', null, undefined, [], {}]) {
    assert.equal(parseEnvelope({ precise: v }).precise, null,
      `precise=${JSON.stringify(v)} was coerced into a claim`);
  }
});

test('unknown keys are accepted, ignored, NAMED — and bounded', () => {
  /*
   * Property 2. Ignoring them is the only option that does not break the
   * collector on every app release; NAMING them is what keeps "ignored" from
   * meaning "invisible", which is the same absence-read-as-a-pass this file
   * keeps circling.
   */
  const e = parseEnvelope({ ...FULL_ENVELOPE, motion_state: 'automotive', altitude: 268 });
  assert.equal(e.bursting, true, 'a known key stopped being read because an unknown one arrived');
  assert.deepEqual(e.unknown_keys.sort(), ['altitude', 'motion_state']);

  // A phone must not be able to grow the server's memory with its envelope.
  const flood = {};
  for (let i = 0; i < 500; i++) flood[`k${i}`.padEnd(200, 'x')] = i;
  const big = parseEnvelope({ ...FULL_ENVELOPE, ...flood });
  assert.equal(big.unknown_keys.length, 8, `${big.unknown_keys.length} unknown keys were kept`);
  for (const k of big.unknown_keys) assert.ok(k.length <= 40, `a ${k.length}-char key was kept`);
  assert.equal(big.bursting, true, 'the flood displaced the fields that matter');

  // ...nor with a long string.
  const long = parseEnvelope({ burst_reason: 'z'.repeat(5000) });
  assert.equal(long.burst_reason.length, 64);
});

test('a burst timestamp is normalised, and nonsense becomes null', () => {
  assert.equal(parseEnvelope({ burst_started_ts: 1764500000 }).burst_started_ms, 1764500000000);
  // Milliseconds are tolerated rather than squared: a 13-digit value cannot be
  // a plausible epoch in seconds.
  assert.equal(parseEnvelope({ burst_started_ts: 1764500000000 }).burst_started_ms, 1764500000000);
  assert.equal(parseEnvelope({ burst_started_ts: '1764500000' }).burst_started_ms, 1764500000000);
  for (const v of [0, -5, 'soon', '', null, undefined, NaN, Infinity, {}]) {
    assert.equal(parseEnvelope({ burst_started_ts: v }).burst_started_ms, null,
      `burst_started_ts=${JSON.stringify(v)} became a timestamp`);
  }
  // An unrecognised trigger is KEPT as itself rather than flattened, so a new
  // one shows up as a word instead of as a hole.
  assert.equal(parseEnvelope({ last_trigger: 'visit' }).last_trigger, 'visit');
});

// ------------------------------------------------ the envelope at the door ---

test('a garbage envelope does not cost a single point', async () => {
  const h = await harness();
  const secret = (await enrol(h)).body.collector.credential;

  /*
   * BEFORE ANY ENVELOPE: the card exists, because person_one's roster entry
   * says `collector: casa`, and it says the app has not started. That is the
   * state Devon was actually in on the morning of 2026-11-30 — and it is
   * reported as IDLE, not as a fault, because nothing-ever-reported is an
   * install that has not started.
   */
  const before = await h.app.inject({ method: 'GET', url: '/api/v1/lab/collector' });
  assert.equal(before.statusCode, 200);
  const beforeRows = before.json().rows.map((r) => `${r.name}=${r.value}`);
  assert.ok(beforeRows.includes('Status=Not started'), beforeRows.join(' | '));
  const beforeCard = (await h.app.inject({ method: 'GET', url: '/api/v1/lab' }))
    .json().panels.find((x) => x.key === 'collector');
  assert.equal(beforeCard.value, '0/1');
  assert.equal(beforeCard.state, 'idle', 'an install that has not started raised a fault');

  /*
   * Property 1, and the direction that matters: points first, footnote second.
   * Every one of these bodies is a different way for the envelope to be wrong,
   * and each gets its own hour so a repeat of the previous body's coordinates
   * is not simply throttled as a duplicate.
   */
  const base = Date.now() - 12 * 3_600_000;
  /* Each body gets its own hour, so repeating the previous body's coordinates
     is not simply throttled as a duplicate and the point counts stay readable. */
  let hour = 0;
  const send = async (body, label) => {
    const h0 = hour++;
    const points = [0, 1, 2].map((j) => ({
      lat: WORK.lat + j * 0.01,
      lon: WORK.lon,
      ts_ms: base + h0 * 3_600_000 + j * 10 * MIN,
    }));
    const r = await post(h, secret, { ...body, points });
    assert.equal(r.statusCode, 200, `${label} was refused outright`);
    assert.equal(r.json().stored, 3, `${label} stored ${r.json().stored} of 3 points: ${JSON.stringify(r.json().results)}`);
  };

  // Five bodies in which there is NO envelope to read — including the absent
  // one, which is the Home-Assistant-shaped batch.
  const notAnEnvelope = [{ device: 'casa:ios' }, { device: 42 }, { device: [] },
    { device: null }, {}];
  for (const [i, body] of notAnEnvelope.entries()) await send(body, `body ${i}`);
  assert.equal(pointCount(h.db, 'person_one'), 3 * notAnEnvelope.length);

  /* And not one of those five was readable, so the page still says the app has
     never reported its own state. The tool producing that negative is the real
     Lab route the admin opens, not a peek at the ledger. */
  const still = await h.app.inject({ method: 'GET', url: '/api/v1/lab/collector' });
  assert.ok(still.json().rows.map((r) => `${r.name}=${r.value}`).includes('Status=Not started'),
    'something that was not an envelope was recorded as if it said something');

  /*
   * A body that IS an object but whose every value is the wrong type is a
   * different thing: the app spoke and none of it was usable. That is recorded
   * — we heard from the phone — and every individual field reads as unknown
   * rather than as a claim. Inventing "degraded" out of unreadable values would
   * be a fault manufactured from an absence.
   */
  await send({ device: { queued: 'lots', bursting: 'maybe', spine: {} } }, 'the unusable object');
  const mush = (await h.app.inject({ method: 'GET', url: '/api/v1/lab/collector' })).json();
  const mushRows = mush.rows.map((r) => `${r.name}=${r.value}`);
  assert.ok(mushRows.includes('Status=Reporting'), mushRows.join(' | '));
  for (const unknown of ['Dense burst=—', 'Background fallback=—', 'Precise location=—',
    'Background location=—', 'Waiting to send=—']) {
    assert.ok(mushRows.includes(unknown), `${unknown} missing from: ${mushRows.join(' | ')}`);
  }

  /*
   * POSITIVE CONTROL through the identical route: a GOOD envelope IS recorded.
   * Without this, the two assertions above would read exactly the same over a
   * ledger that is never written at all.
   */
  const ok = await post(h, secret, {
    points: [{ lat: WORK.lat, lon: WORK.lon, ts_ms: Date.now() }],
    device: FULL_ENVELOPE,
  });
  assert.equal(ok.json().stored, 1, 'the control point was not stored, so nothing is proved');
  const after = await h.app.inject({ method: 'GET', url: '/api/v1/lab/collector' });
  assert.equal(after.statusCode, 200);
  const rows = after.json().rows.map((r) => `${r.name}=${r.value}`);
  assert.ok(rows.includes('Status=Bursting'), rows.join(' | '));
  assert.ok(rows.includes('Background location=always'), rows.join(' | '));
  assert.ok(rows.includes('Dense burst=running'), rows.join(' | '));
  assert.ok(rows.includes('Background fallback=running'), rows.join(' | '));
  assert.ok(rows.includes('Last thing that woke it=burst'), rows.join(' | '));
});

test('the Home-Assistant-sourced path sends no envelope and is untouched by this', async () => {
  const h = await harness();
  /*
   * The two members who are NOT on casa's collector report through
   * `People.ingest()` from the HA state subscriber, which never sees a request
   * body at all. Storing their points must not put anything on the page.
   */
  const out = h.people.ingest({
    person: 'person_two', ts_ms: Date.now(), lat: HOME.lat, lon: HOME.lon,
    accuracy: 20, speed: null, course: null, battery: 80,
    source: 'ha:device_tracker.person_two_phone',
  });
  assert.equal(out.stored, true, 'the HA path stopped storing points');
  const page = await h.app.inject({ method: 'GET', url: '/api/v1/lab/collector' });
  assert.equal(page.statusCode, 200);
  // person_two is not on casa's collector, so it is not their row that appears
  // — and nothing at all has reported.
  assert.equal(page.json().subtitle, '1 phone, 0 bursting');
  assert.equal(page.json().rows.filter((r) => r.head).map((r) => r.name).join(','), 'Person One');
  assert.ok(page.json().rows.some((r) => /never reported its own state/.test(r.name)),
    'an HA-sourced point was read as the app reporting');
});

test('with nobody switched on, the card does not exist at all', async () => {
  /*
   * The demo instance's position, and the one case where the page is absent
   * rather than idle: an empty card about a feature nothing uses is worse than
   * no card. config/people.example.yaml is all `collector: ha`, which is what
   * keeps this off the public demo.
   */
  const h = await harness({
    roster: ROSTER.map((p) => ({ ...p, collector: 'ha' })),
  });
  assert.equal((await h.app.inject({ method: 'GET', url: '/api/v1/lab/collector' })).statusCode, 404);
  const lab = await h.app.inject({ method: 'GET', url: '/api/v1/lab' });
  assert.equal(lab.statusCode, 200);
  assert.equal(lab.json().panels.some((x) => x.key === 'collector'), false);
  // POSITIVE CONTROL: the overview DID answer with panels, so "no collector
  // card" is a fact about the card and not about a dead route.
  assert.ok(lab.json().panels.length >= 1, 'the Lab overview returned nothing at all');
});

test('the Lab page is admin-only, like every other number on that tab', async () => {
  const h = await harness();
  const secret = (await enrol(h)).body.collector.credential;
  await post(h, secret, {
    points: [{ lat: WORK.lat, lon: WORK.lon, ts_ms: Date.now() }], device: FULL_ENVELOPE,
  });
  // It exists...
  assert.equal((await h.app.inject({ method: 'GET', url: '/api/v1/lab/collector' })).statusCode, 200);
  // ...and it is a 404 for a member, the same answer as a thing that does not
  // exist. `metrics` is [admin] in config/policy.yaml and this rode in on it,
  // which is why nothing needed widening to put the page there.
  for (const url of ['/api/v1/lab', '/api/v1/lab/collector']) {
    const r = await h.app.inject({ method: 'GET', url, headers: { 'x-test-role': 'member' } });
    assert.equal(r.statusCode, 404, `${url} answered a member ${r.statusCode}`);
  }
  // And the collector itself cannot read its own diagnostics page.
  const asPhone = await h.app.inject({
    method: 'GET', url: '/api/v1/lab/collector', headers: { authorization: `Bearer ${secret}` },
  });
  assert.equal(asPhone.statusCode, 404);
});

test('two phones for one person are two rows, and the ledger is capped', () => {
  const led = new DeviceEnvelopes(3);
  led.note('person_one', 'device:aaaa', parseEnvelope({ launches: 1 }), 1000);
  led.note('person_one', 'device:bbbb', parseEnvelope({ launches: 2 }), 2000);
  assert.equal(led.forPerson('person_one').length, 2, 'the second phone overwrote the first');
  assert.deepEqual(led.forPerson('person_one').map((r) => r.device), ['device:bbbb', 'device:aaaa']);

  // The same phone again REPLACES its own row rather than adding one.
  led.note('person_one', 'device:aaaa', parseEnvelope({ launches: 9 }), 3000);
  assert.equal(led.forPerson('person_one').length, 2);
  assert.equal(led.forPerson('person_one')[0].envelope.launches, 9);

  // A null envelope is a no-op, so a caller never has to branch.
  led.note('person_one', 'device:cccc', null, 4000);
  assert.equal(led.forPerson('person_one').length, 2);

  // And the cap evicts the oldest, which is the right one to lose.
  led.note('person_two', 'device:dddd', parseEnvelope({ launches: 1 }), 5000);
  led.note('pet', 'device:eeee', parseEnvelope({ launches: 1 }), 6000);
  assert.equal(led.all().length, 3, `the cap let ${led.all().length} rows through`);
  assert.equal(led.forPerson('person_one').some((r) => r.device === 'device:bbbb'), false,
    'the newest row was evicted instead of the oldest');
});

// -------------------------------------------- nothing-ever-reported is not a fault ---

test('a household that never reported is idle, not amber', () => {
  const roster = [
    { key: 'person_one', name: 'Person One', casa: true },
    { key: 'person_two', name: 'Person Two', casa: false },
  ];
  const quiet = 45 * 60_000;
  const never = collectorReport({ roster, rows: [], quietMs: quiet, nowMs: 10_000_000 });
  assert.equal(never.expected, 1);
  assert.equal(never.reporting, 0);
  assert.equal(never.people.length, 1, 'a member not on casa was listed anyway');
  assert.equal(never.people[0].state, 'never');
  assert.equal(never.people[0].severity, 'idle');
  assert.equal(never.worst, 'idle', 'an install that has not started raised a fault');

  /*
   * POSITIVE CONTROL through the identical call: the report CAN go bad. If
   * `worst` were hard-wired to idle the line above would pass over a phone iOS
   * has refused.
   */
  const blocked = collectorReport({
    roster,
    rows: [{ person: 'person_one', device: 'device:aaaa', at_ms: 9_999_000,
      envelope: parseEnvelope({ ...FULL_ENVELOPE, authorization: 'whenInUse' }) }],
    quietMs: quiet, nowMs: 10_000_000,
  });
  assert.equal(blocked.people[0].state, 'blocked');
  assert.equal(blocked.worst, 'bad');
  assert.equal(blocked.reporting, 1);
});

test('the six states, in the order their causes matter', () => {
  const roster = [{ key: 'person_one', name: 'Person One', casa: true }];
  const now = 10_000_000;
  const quiet = 45 * 60_000;
  const state = (over, atMs = now - 60_000) => collectorReport({
    roster,
    rows: [{ person: 'person_one', device: 'device:aaaa', at_ms: atMs,
      envelope: parseEnvelope({ ...FULL_ENVELOPE, ...over }) }],
    quietMs: quiet, nowMs: now,
  }).people[0];

  assert.equal(state({}).state, 'bursting');
  assert.equal(state({ bursting: false }).state, 'idle');
  assert.equal(state({ precise: false }).state, 'degraded');
  assert.equal(state({ spine: false }).state, 'degraded');
  // Quiet outranks degraded: a phone that is not talking is the bigger fact.
  assert.equal(state({ precise: false }, now - 3 * 3_600_000).state, 'quiet');
  // ...and blocked outranks quiet, because the permission is the thing to act
  // on and a blocked phone is ALSO about to go quiet.
  assert.equal(state({ authorization: 'denied' }, now - 3 * 3_600_000).state, 'blocked');
  // An app that does not report its authorization is not accused of anything.
  assert.equal(state({ authorization: null }).state, 'bursting');
  assert.deepEqual(
    ['bursting', 'idle', 'degraded', 'quiet', 'blocked'].map((k) => k),
    ['bursting', 'idle', 'degraded', 'quiet', 'blocked'],
  );

  // A phone still posting after the roster moved it back to Home Assistant is
  // LISTED rather than filtered out for tidiness.
  const strays = collectorReport({
    roster: [{ key: 'person_one', name: 'Person One', casa: false }],
    rows: [{ person: 'person_one', device: 'device:aaaa', at_ms: now - 60_000,
      envelope: parseEnvelope(FULL_ENVELOPE) }],
    quietMs: quiet, nowMs: now,
  });
  assert.equal(strays.expected, 0);
  assert.equal(strays.people.length, 1);
  assert.equal(strays.people[0].expected, false);
  assert.ok(strays.people[0].notes.some((n) => /does not expect/.test(n)), strays.people[0].notes);
});

test('the panel only exists once something is there to say', async () => {
  const all = () => true;
  const empty = await labOverview(all, { prometheus: false }, {});
  assert.equal(empty.panels.some((x) => x.key === 'collector'), false);
  assert.equal(await labDetail('collector', {}), null);

  const ctx = {
    collector: collectorReport({
      roster: [{ key: 'person_one', name: 'Person One', casa: true }],
      rows: [{ person: 'person_one', device: 'device:aaaa', at_ms: Date.now(),
        envelope: parseEnvelope(FULL_ENVELOPE) }],
      quietMs: 45 * 60_000,
    }),
  };
  const live = await labOverview(all, { prometheus: false }, ctx);
  const card = live.panels.find((x) => x.key === 'collector');
  assert.ok(card, `no collector card: ${live.panels.map((x) => x.key).join(',')}`);
  assert.equal(card.value, '1/1');
  assert.equal(card.state, 'ok');
  assert.deepEqual(card.dots, [{ label: 'Person One', ok: true, sub: 'Bursting' }]);
  const detail = await labDetail('collector', ctx);
  assert.equal(detail.key, 'collector');
  assert.ok(detail.rows.length >= 10, `only ${detail.rows.length} rows`);
});

/* ================================================ what woke the phone ===
 *
 * The per-point `trigger`, added 2026-11-30.
 *
 * WHY IT EXISTS, in one paragraph, because it decides every rule below. Devon's
 * drive to work came back as a point every few minutes. The iOS side has since
 * established that a 60-second client gate capped the whole collector — the
 * drives that looked healthy were already at the ceiling — but NOT what fed the
 * five-minute morning: a burst whose live-update stream was duty-cycled, or no
 * burst at all sitting on the spine's ~300 s floor. Those have different fixes,
 * and the only evidence on the server was the size of the holes in the trail,
 * which cannot tell them apart. So the phone now says what woke it, per point,
 * and one query settles it.
 *
 * THREE RULES, all of them the same rules the envelope got:
 *
 *  1. It never fails an ingest and never drops a point.
 *  2. Absent or junk is tolerated — older builds send nothing and the
 *     Home-Assistant-sourced path never will. An unrecognised string is stored
 *     as itself; a non-string is NULL.
 *  3. IT IS DIAGNOSTIC ONLY. Nothing about authorization, visibility, place
 *     resolution, visit derivation or the timeline reads it, and in particular
 *     it is not part of `shouldStore` or the forced/edge logic — provenance
 *     must not change what gets kept, or the measurement perturbs the measured.
 */

/** Read the column back raw. Nothing in the app selects it except `triggers()`. */
const triggerRows = (db, person) => db
  .prepare('SELECT ts, trigger, source FROM location_points WHERE person=? ORDER BY ts ASC')
  .all(person);

test('a batch of mixed triggers lands one trigger per row', async () => {
  const h = await harness();
  const secret = (await enrol(h)).body.collector.credential;
  const base = Date.now() - 6 * 3_600_000;
  const want = ['burst', 'burst', 'slc', 'place', 'burst'];
  const r = await post(h, secret, {
    points: want.map((trigger, i) => ({
      lat: WORK.lat, lon: WORK.lon + i * 0.004, ts_ms: base + i * 5 * MIN, trigger,
    })),
    device: FULL_ENVELOPE,
  });
  assert.equal(r.statusCode, 200);
  // The COUNT first: five rows, or the column assertions below are about a
  // table with nothing in it.
  assert.equal(r.json().stored, 5, JSON.stringify(r.json().results));
  assert.deepEqual(triggerRows(h.db, 'person_one').map((x) => x.trigger), want);

  /* And the breakdown the Lab card reads, through the real query. */
  const sum = h.people.triggers().people.person_one;
  assert.equal(sum.total, 5);
  assert.equal(sum.untagged, 0);
  assert.deepEqual(sum.triggers, [
    { trigger: 'burst', count: 3 },
    { trigger: 'place', count: 1 },
    { trigger: 'slc', count: 1 },
  ]);
});

test('a batch with no trigger at all stores points with a NULL trigger', async () => {
  const h = await harness();
  const secret = (await enrol(h)).body.collector.credential;
  const base = Date.now() - 6 * 3_600_000;
  /*
   * An older build, and also exactly what a one-line curl sends. Rule 1: the
   * points are the payload.
   */
  const r = await post(h, secret, {
    points: [0, 1, 2].map((i) => ({
      lat: WORK.lat, lon: WORK.lon + i * 0.004, ts_ms: base + i * 5 * MIN,
    })),
  });
  assert.equal(r.json().stored, 3, JSON.stringify(r.json().results));
  assert.deepEqual(triggerRows(h.db, 'person_one').map((x) => x.trigger), [null, null, null]);
  const sum = h.people.triggers().people.person_one;
  assert.equal(sum.total, 3);
  assert.equal(sum.untagged, 3, 'untagged points were not counted as untagged');
  assert.deepEqual(sum.triggers, []);

  /*
   * POSITIVE CONTROL through the identical route and the identical query: a
   * tagged point IS counted as tagged. Without it, "3 untagged" would read the
   * same over a column that is never written at all.
   */
  await post(h, secret, {
    points: [{ lat: WORK.lat, lon: WORK.lon + 0.02, ts_ms: base + 30 * MIN, trigger: 'burst' }],
  });
  const after = h.people.triggers().people.person_one;
  assert.equal(after.total, 4);
  assert.equal(after.untagged, 3);
  assert.deepEqual(after.triggers, [{ trigger: 'burst', count: 1 }]);
});

test('a non-string trigger is NULL, an unknown string is kept as itself', async () => {
  const h = await harness();
  const secret = (await enrol(h)).body.collector.credential;
  const base = Date.now() - 20 * 3_600_000;
  /*
   * Rule 2, enumerated. A number or an object is not a trigger and coercing one
   * would put `[object Object]` in a column whose only job is to be grouped by.
   * An unrecognised STRING is different: a trigger a newer build invented must
   * show up as a word rather than as a hole, or this question is unanswerable
   * for as long as the server is older than the app.
   */
  const cases = [
    [42, null], [0, null], [true, null], [false, null], [null, null],
    [undefined, null], [{}, null], [{ kind: 'burst' }, null], [['burst'], null],
    ['', null], ['   ', null],
    ['visit', 'visit'], ['BURST', 'BURST'], ['region-exit', 'region-exit'],
    ['  slc  ', 'slc'],
    ['z'.repeat(400), 'z'.repeat(32)],
  ];
  for (const [i, [sent, expected]] of cases.entries()) {
    const point = { lat: WORK.lat, lon: WORK.lon + i * 0.004, ts_ms: base + i * 20 * MIN };
    if (sent !== undefined) point.trigger = sent;
    const r = await post(h, secret, { points: [point] });
    assert.equal(r.statusCode, 200, `${JSON.stringify(sent)} was refused outright`);
    assert.equal(r.json().stored, 1,
      `${JSON.stringify(sent)} cost the point: ${JSON.stringify(r.json().results)}`);
    const row = h.db.prepare('SELECT trigger FROM location_points WHERE person=? AND ts=?')
      .get('person_one', point.ts_ms);
    assert.equal(row.trigger, expected,
      `trigger ${JSON.stringify(sent)} stored as ${JSON.stringify(row.trigger)}`);
  }
  // Every case stored a row, so none of the NULLs above is a missing point.
  assert.equal(pointCount(h.db, 'person_one'), cases.length);
});

test('the trigger changes NOTHING about what gets kept', async () => {
  const h = await harness();
  const secret = (await enrol(h)).body.collector.credential;
  const ts = Date.now() - 3 * 3_600_000;
  const at = { lat: WORK.lat, lon: WORK.lon, ts_ms: ts };

  const first = await post(h, secret, { points: [{ ...at, trigger: 'burst' }] });
  assert.equal(first.json().stored, 1);

  /*
   * Rule 3, as behaviour rather than as a promise. The same instant and the
   * same place with a DIFFERENT trigger is still the same point: it must not
   * slip past the throttle, and it must not rewrite the provenance of the row
   * that is already there. `INSERT OR IGNORE` on UNIQUE(person, ts, source) is
   * what makes the second half true, and the first delivery is the one that
   * actually happened.
   */
  const again = await post(h, secret, { points: [{ ...at, trigger: 'place' }] });
  assert.equal(again.json().stored, 0);
  assert.equal(again.json().results[0].reason, 'throttled');
  assert.equal(pointCount(h.db, 'person_one'), 1);
  assert.equal(triggerRows(h.db, 'person_one')[0].trigger, 'burst',
    'a re-send rewrote the provenance of a row that was already stored');

  /*
   * POSITIVE CONTROL: a point that SHOULD store still does, with the trigger
   * along for the ride. Otherwise "0 stored" above would read the same over a
   * route that had stopped storing anything.
   */
  const moved = await post(h, secret, {
    points: [{ lat: WORK.lat, lon: WORK.lon + 0.01, ts_ms: ts + 10 * MIN, trigger: 'slc' }],
  });
  assert.equal(moved.json().stored, 1);
  assert.deepEqual(triggerRows(h.db, 'person_one').map((x) => x.trigger), ['burst', 'slc']);

  /* And the column is not read by anything that draws the map. The timeline,
     the track and the live row are the three surfaces a trigger could leak
     into or, worse, change. */
  const sources = readFileSync(join(root, 'src', 'people.ts'), 'utf8');
  for (const [name, needle] of [
    ['shouldStore', 'export function shouldStore('],
    ['placeFor', 'private placeFor('],
    ['deriveVisit', 'private deriveVisit('],
    ['timeline', '  timeline('],
    ['track', '  track(key: string'],
  ]) {
    const at2 = sources.indexOf(needle);
    assert.ok(at2 > 0, `the scan missed ${name}`);
    const body = sources.slice(at2, sources.indexOf('\n  }', at2));
    assert.ok(!/\btrigger\b/.test(body), `${name}() now reads the trigger`);
  }
  /*
   * POSITIVE CONTROL for that scan, through the identical slicing: the one
   * method that IS allowed to read the column must be caught by it. Five
   * "clean" function bodies and a regex that never matches anything look
   * exactly the same from here.
   */
  const counter = sources.indexOf('  triggers(windowMs');
  assert.ok(counter > 0, 'the scan cannot find triggers() either — it is broken');
  assert.match(sources.slice(counter, sources.indexOf('\n  }', counter)), /\btrigger\b/);
});

// ------------------------------------------------------------ the migration ---

/** The location_points schema as it was BEFORE the trigger column. */
const PRE_TRIGGER_SCHEMA = `
  CREATE TABLE location_points (
    id        INTEGER PRIMARY KEY,
    person    TEXT    NOT NULL,
    ts        INTEGER NOT NULL,
    lat       REAL    NOT NULL,
    lon       REAL    NOT NULL,
    accuracy  REAL,
    speed     REAL,
    course    REAL,
    battery   INTEGER,
    place_id  TEXT,
    source    TEXT    NOT NULL,
    UNIQUE(person, ts, source)
  );`;

test('the migration adds the column TWICE over without touching one row', () => {
  /*
   * The live database on CT117 holds real history across four sources. This is
   * a column for a diagnostic, so the bar is absolute: not one row moves, the
   * visit machine does not re-run, and the unique constraint is unchanged.
   *
   * "It did not error" is NOT the assertion. That is exactly the
   * absence-read-as-a-pass shape this repo keeps getting caught by — an ALTER
   * that silently rebuilt the table would not error either. So the row COUNT
   * and a known pre-existing row are both compared before and after, field by
   * field, and the pre-migration database is asserted to really have LACKED the
   * column, or the migration had nothing to do and the test proves nothing.
   */
  const dir = mkdtempSync(join(tmpdir(), 'casa-migrate-'));
  dirs.push(dir);

  // A database from before the column, with history from four sources.
  const seed = new Database(join(dir, 'casa.db'));
  seed.exec(PRE_TRIGGER_SCHEMA);
  seed.exec(`CREATE TABLE place_visits (
    id INTEGER PRIMARY KEY, person TEXT NOT NULL, place_id TEXT,
    arrived_ms INTEGER NOT NULL, left_ms INTEGER, lat REAL, lon REAL,
    source TEXT NOT NULL);`);
  const insert = seed.prepare(
    `INSERT INTO location_points (person, ts, lat, lon, accuracy, speed, course, battery, place_id, source)
     VALUES (?,?,?,?,?,?,?,?,?,?)`,
  );
  const sources = ['casa:ios', 'ha:device_tracker.person_one_phone',
    'ha:device_tracker.person_two_phone', 'ha:device_tracker.pet_collar'];
  let seeded = 0;
  for (const [i, src] of sources.entries()) {
    for (let j = 0; j < 7; j++) {
      insert.run(i === 0 ? 'person_one' : 'person_two', 1_700_000_000_000 + i * 1e6 + j * 1000,
        41.5 + j * 0.001, -93.6, 12.5, 1.5, 90, 77, j % 2 ? 'home' : null, src);
      seeded++;
    }
  }
  seed.prepare(`INSERT INTO place_visits (person, place_id, arrived_ms, left_ms, lat, lon, source)
    VALUES (?,?,?,?,?,?,?)`).run('person_one', 'home', 1_700_000_000_000, null, 41.5, -93.6, 'casa:ios');
  // The column really is absent: without this the migration has nothing to do.
  assert.equal(
    seed.prepare('PRAGMA table_info(location_points)').all().some((c) => c.name === 'trigger'),
    false, 'the seed database already had the column — this test would prove nothing');
  const before = seed.prepare('SELECT * FROM location_points ORDER BY id').all();
  const beforeVisits = seed.prepare('SELECT * FROM place_visits ORDER BY id').all();
  assert.equal(before.length, seeded);
  assert.equal(before.length, 28);
  seed.close();

  const open = () => new People(dir, ROSTER.map((x) => ({ ...x })), fakeHa(), () => {});

  // ...and TWICE, because the second run is the one a redeploy does.
  for (const run of [1, 2]) {
    const people = open();
    const db = new Database(join(dir, 'casa.db'));
    const cols = db.prepare('PRAGMA table_info(location_points)').all();
    const trigger = cols.find((c) => c.name === 'trigger');
    assert.ok(trigger, `run ${run}: the column is missing`);
    assert.equal(trigger.type, 'TEXT', `run ${run}: the column is a ${trigger.type}`);
    assert.equal(trigger.notnull, 0, `run ${run}: the column is NOT NULL`);
    assert.equal(cols.filter((c) => c.name === 'trigger').length, 1,
      `run ${run}: the column was added twice`);

    const after = db.prepare('SELECT * FROM location_points ORDER BY id').all();
    assert.equal(after.length, before.length,
      `run ${run}: ${before.length} rows became ${after.length}`);
    // Every pre-existing row, field for field, with the new column NULL.
    for (const [i, row] of after.entries()) {
      const was = before[i];
      assert.equal(row.trigger, null, `run ${run}: row ${i} was given a trigger`);
      for (const k of Object.keys(was)) {
        assert.equal(row[k], was[k], `run ${run}: row ${i}.${k} changed`);
      }
    }
    // Nothing re-derived: the visit row is still the one that was seeded.
    assert.deepEqual(db.prepare('SELECT * FROM place_visits ORDER BY id').all()
      .map((v) => ({ person: v.person, place_id: v.place_id, arrived_ms: v.arrived_ms, left_ms: v.left_ms })),
    beforeVisits.map((v) => ({ person: v.person, place_id: v.place_id, arrived_ms: v.arrived_ms, left_ms: v.left_ms })),
    `run ${run}: the visit machine re-ran`);
    // And the unique constraint is untouched.
    const sql = db.prepare("SELECT sql FROM sqlite_master WHERE name='location_points'").get().sql;
    assert.match(sql, /UNIQUE\(person, ts, source\)/, `run ${run}: the constraint changed`);

    // The migrated column really is writable, unquoted, in all three shapes
    // this app uses it in — `trigger` is a SQLite keyword.
    db.prepare(`INSERT INTO location_points
      (person, ts, lat, lon, accuracy, speed, course, battery, place_id, source, trigger)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
      .run('person_one', 1_800_000_000_000 + run, 41.5, -93.6, 5, null, null, null, null, 'casa:ios', 'burst');
    assert.equal(
      db.prepare('SELECT trigger FROM location_points WHERE ts=?').get(1_800_000_000_000 + run).trigger,
      'burst');
    /* One, not `run`: the probe row is deleted again at the end of each pass,
       so the migration is tested against the seeded history and nothing else. */
    assert.equal(
      db.prepare('SELECT COUNT(*) n FROM location_points WHERE trigger = ?').get('burst').n, 1);
    db.prepare('DELETE FROM location_points WHERE ts=?').run(1_800_000_000_000 + run);
    db.close();
    people.close();
  }
});

test('a fresh database gets the column from the schema, not from the migration', () => {
  const dir = mkdtempSync(join(tmpdir(), 'casa-fresh-'));
  dirs.push(dir);
  const people = new People(dir, ROSTER.map((x) => ({ ...x })), fakeHa(), () => {});
  const db = new Database(join(dir, 'casa.db'));
  const sql = db.prepare("SELECT sql FROM sqlite_master WHERE name='location_points'").get().sql;
  assert.match(sql, /trigger\s+TEXT/,
    'a fresh database only gets the column by migration, which is one path too many');
  assert.match(sql, /UNIQUE\(person, ts, source\)/);
  db.close();
  people.close();
});

// --------------------------------------------- the breakdown reaches a human ---

test('the 24-hour mix is on the Lab card and on its page', async () => {
  const h = await harness();
  const secret = (await enrol(h)).body.collector.credential;
  const base = Date.now() - 4 * 3_600_000;
  // A duty-cycled burst: mostly `burst`, still sparse. The shape this is for.
  const mix = ['burst', 'burst', 'burst', 'slc', 'place'];
  await post(h, secret, {
    points: mix.map((trigger, i) => ({
      lat: WORK.lat, lon: WORK.lon + i * 0.004, ts_ms: base + i * 10 * MIN, trigger,
    })),
    device: FULL_ENVELOPE,
  });
  // One untagged point, so the "no trigger" bar has something in it.
  await post(h, secret, {
    points: [{ lat: WORK.lat, lon: WORK.lon + 0.05, ts_ms: base + 90 * MIN }],
  });

  const card = (await h.app.inject({ method: 'GET', url: '/api/v1/lab' }))
    .json().panels.find((x) => x.key === 'collector');
  assert.ok(card.bars, 'the card carries no cadence bars');
  /* Highest count first, ties alphabetical, `no trigger` last whatever its
     size — a stable order, so the card does not reshuffle between polls. */
  assert.deepEqual(card.bars.map((b) => b.label), ['burst', 'place', 'slc', 'no trigger']);
  assert.deepEqual(card.bars.map((b) => b.sub), ['3 · 50%', '1 · 17%', '1 · 17%', '1 · 17%']);

  const page = (await h.app.inject({ method: 'GET', url: '/api/v1/lab/collector' })).json();
  const rows = page.rows.map((r) => `${r.name}=${r.value}`);
  assert.ok(rows.includes('Points, last 24 h=6'), rows.join(' | '));
  assert.ok(rows.includes('Woken by burst=3'), rows.join(' | '));
  assert.ok(rows.includes('Woken by slc=1'), rows.join(' | '));
  assert.ok(rows.includes('Woken by place=1'), rows.join(' | '));
  assert.ok(rows.includes('No trigger reported=1'), rows.join(' | '));

  /*
   * POSITIVE CONTROL: with nothing in the window there are no bars at all,
   * through the identical route — so "these bars" above is a fact about the
   * data and not about a builder that always emits four.
   */
  const quiet = await harness();
  await enrol(quiet);
  const quietCard = (await quiet.app.inject({ method: 'GET', url: '/api/v1/lab' }))
    .json().panels.find((x) => x.key === 'collector');
  assert.ok(quietCard, 'the quiet household lost its card entirely');
  assert.equal(quietCard.bars, undefined);
  const quietRows = (await quiet.app.inject({ method: 'GET', url: '/api/v1/lab/collector' }))
    .json().rows.map((r) => `${r.name}=${r.value}`);
  assert.ok(quietRows.includes('Points, last 24 h=0'), quietRows.join(' | '));
});

test('a point older than the window is not counted as today', () => {
  /*
   * Windowed on the point's OWN timestamp. A phone draining yesterday's backlog
   * is reporting about yesterday, and folding it into today's cadence would
   * make a morning look denser than it was — the same lie as stamping a
   * backfilled point `now`.
   */
  const dir = mkdtempSync(join(tmpdir(), 'casa-window-'));
  dirs.push(dir);
  const people = new People(dir, ROSTER.map((x) => ({ ...x })), fakeHa(), () => {});
  const now = Date.now();
  const add = (agoMs, trigger) => people.ingest({
    person: 'person_one', ts_ms: now - agoMs, lat: 41.5 + agoMs / 1e10, lon: -93.6,
    accuracy: 10, speed: null, course: null, battery: null, source: 'casa:ios', trigger,
  });
  assert.equal(add(2 * 3_600_000, 'burst').stored, true);
  assert.equal(add(40 * 3_600_000, 'slc').stored, true);
  const day = people.triggers(86_400_000, now).people.person_one;
  assert.deepEqual(day.triggers, [{ trigger: 'burst', count: 1 }]);
  assert.equal(day.total, 1);
  // POSITIVE CONTROL: widen the window and the older point appears, through the
  // identical call — so "1" above is the window working, not a lost row.
  const week = people.triggers(7 * 86_400_000, now).people.person_one;
  assert.equal(week.total, 2);
  assert.deepEqual(week.triggers.map((t) => t.trigger).sort(), ['burst', 'slc']);
  people.close();
});

/* ==================================== what it is connected over ===
 *
 * `network`, `network_known` and `network_at_place`, added 2026-11-30 after
 * Devon asked whether the app knows it is on wifi so it can save battery.
 *
 * WHY THE SERVER HALF OF THIS IS WORTH A SECTION. Cars have wifi hotspots. The
 * iOS side only ever uses "on wifi" as a tiebreaker on a phone it has ALREADY
 * judged stationary — but if that constraint slipped, a phone joining a car's
 * hotspot would be read as parked, the collector would drop to the spine's
 * ~300 s floor, and the morning of 2026-11-30 would come back with its cause
 * moved somewhere harder to find. Its signature is a commute that reads as a
 * wall of `slc` WHILE the envelope said `wifi`, so this is the half that makes
 * that combination legible without anybody opening SQL.
 *
 * FOUR RULES, three of them inherited and one new:
 *
 *  1. Tri-state, like every other boolean here: `network_known: false` means
 *     the path monitor has not answered yet, which is NOT the same fact as
 *     `network: 'none'`. Nothing may read the first as the second.
 *  2. An unrecognised `network` string is kept as itself, like `last_trigger`.
 *  3. A malformed envelope still costs no points.
 *  4. NO NETWORK NAME EXISTS ANYWHERE IN CASA. The phone keeps a salted hash
 *     in its Keychain and uploads a boolean. If a future build ever sends an
 *     SSID it must show up in `unknown_keys` as a visible surprise — never be
 *     absorbed by a field that was quietly waiting for it. This repo is public.
 *
 * And the honest limit, asserted below as words on the screen: the network
 * comes from the in-memory envelope ledger (one batch) and the mix comes from
 * `location_points` (one day). They are printed side by side. Neither surface
 * claims they were simultaneous, because casa does not store a network per
 * point and this page may not imply a join it is not doing.
 */

test('the network trio is tri-state, and an unknown value is kept as itself', () => {
  /* Rule 1 and rule 2, enumerated. The pairs are [sent, expected]. */
  for (const [sent, expected] of [
    ['wifi', 'wifi'], ['cellular', 'cellular'], ['other', 'other'], ['none', 'none'],
    // A word a newer build invented: a hole here would make the next question
    // unanswerable for as long as this server is older than the app.
    ['ethernet', 'ethernet'], ['WIFI', 'WIFI'], ['  wifi  ', 'wifi'],
    // Not a string is not an interface.
    [7, null], [true, null], [false, null], [{}, null], [['wifi'], null], ['', null],
  ]) {
    assert.equal(parseEnvelope({ network: sent }).network, expected,
      `network ${JSON.stringify(sent)} was read as something else`);
  }
  for (const key of ['network_known', 'network_at_place']) {
    assert.equal(parseEnvelope({ [key]: true })[key], true);
    assert.equal(parseEnvelope({ [key]: false })[key], false);
    // "Did not say" is its own answer, and the falsy lookalikes are not `false`.
    assert.equal(parseEnvelope({})[key], null);
    for (const v of [0, '', 'false', 'true', 1, null, undefined, [], {}]) {
      assert.equal(parseEnvelope({ [key]: v })[key], null,
        `${key}: ${JSON.stringify(v)} was coerced to a boolean`);
    }
  }
});

test('network_known: false is "not worked out yet", never "no network"', () => {
  /*
   * The distinction this key exists for. A monitor that has not produced a path
   * knows NOTHING; a path with no interface on it is an observation. Reading
   * the first as the second is how a phone with a working connection gets
   * diagnosed as offline.
   */
  const read = (over) => networkRead(parseEnvelope({ ...NET_ENVELOPE, ...over }), null);

  const pending = read({ network: null, network_known: false, network_at_place: null });
  assert.equal(pending.value, null);
  assert.equal(pending.known, false);
  assert.equal(pending.word, 'not worked out yet');
  assert.equal(pending.wifi, false);
  assert.match(pending.why, /not "no network"/);

  // ...and the OTHER fact, through the identical call: an observed 'none'.
  const none = read({ network: 'none' });
  assert.equal(none.word, 'none');
  assert.equal(none.wifi, false);
  assert.match(none.why, /no network at all/);
  assert.notEqual(none.word, pending.word);

  // Nothing said at all is a third answer, and it is not either of those.
  const silent = networkRead(parseEnvelope({}), null);
  assert.equal(silent.word, null);
  assert.equal(silent.why, null);
  assert.equal(silent.wifi, false);

  // POSITIVE CONTROL through the identical call: wifi really does read as wifi,
  // or every `false` above would pass over a function that always says no.
  const wifi = read({});
  assert.equal(wifi.word, 'wifi');
  assert.equal(wifi.wifi, true);
  assert.match(wifi.why, /seen at a saved place/);
  assert.equal(read({ network_at_place: false }).why, 'not one it has seen at a saved place');
  assert.equal(read({ network_at_place: null }).why, null);
});

test('the network changes no state, no colour and no severity', () => {
  /*
   * It is DIAGNOSTIC. The card's colour comes from the permission, the silence
   * and the degradations — never from an interface, because a phone at home on
   * house wifi all day produces the same reading as the regression this is for
   * and an amber on an ordinary Tuesday is how a lamp stops meaning anything.
   */
  const now = 1_764_600_000_000;
  const state = (over) => collectorReport({
    roster: [{ key: 'person_one', name: 'Person One', casa: true }],
    rows: [{ person: 'person_one', device: 'device:aaaa', at_ms: now - 60_000,
      envelope: parseEnvelope({ ...NET_ENVELOPE, ...over }) }],
    quietMs: 45 * 60_000, nowMs: now,
  }).people[0];

  for (const over of [
    {}, { network: 'cellular' }, { network: 'none' }, { network: 'ethernet' },
    { network: null, network_known: false }, { network_at_place: false },
    { network: null, network_known: null, network_at_place: null },
  ]) {
    const p = state(over);
    assert.equal(p.state, 'bursting', `${JSON.stringify(over)} changed the state`);
    assert.equal(p.severity, 'ok', `${JSON.stringify(over)} changed the colour`);
    assert.deepEqual(p.notes, [], `${JSON.stringify(over)} manufactured a note`);
  }
  // POSITIVE CONTROL through the identical call: something that IS supposed to
  // move the state still moves it, so the seven passes above are not a report
  // that has stopped reading its input.
  assert.equal(state({ precise: false }).state, 'degraded');
  assert.equal(state({ precise: false }).severity, 'warn');
});

test('no network NAME exists in the contract, and one that arrives is a surprise', () => {
  /*
   * Rule 4, mechanically. casa holding the household's network names is exactly
   * what the on-phone hashing design avoids, and this repo is public — so the
   * check is not "we did not add one", it is that an SSID arriving on the wire
   * lands in `unknown_keys` where a person can see it.
   */
  for (const k of ENVELOPE_KEYS) {
    assert.ok(!/ssid|name|hash/i.test(k), `${k} looks like it carries a network name`);
  }
  // POSITIVE CONTROL for that scan: the trio really is in the list, so the
  // loop above is not passing over an empty array.
  for (const k of ['network', 'network_known', 'network_at_place']) {
    assert.ok(ENVELOPE_KEYS.includes(k), `${k} is missing from the contract`);
  }

  const e = parseEnvelope({
    ...NET_ENVELOPE, ssid: 'HomeNet-5G', bssid: 'aa:bb:cc:dd:ee:ff',
    network_name: 'HomeNet-5G', network_hash: 'deadbeef',
  });
  // Named, so a maintainer sees it — and the four VALUES are nowhere.
  assert.deepEqual(e.unknown_keys.sort(),
    ['bssid', 'network_hash', 'network_name', 'ssid']);
  assert.ok(!JSON.stringify(e).includes('HomeNet-5G'),
    'a network name was absorbed into the envelope');
  assert.ok(!JSON.stringify(e).includes('aa:bb:cc'));
  // And the parsed shape is exactly the contract: no field was waiting for it.
  assert.deepEqual(Object.keys(e).sort(), [
    'authorization', 'battery_state', 'burst_reason', 'burst_started_ms',
    'bursting', 'collector', 'departure', 'departure_radius', 'events_dropped',
    'events_queued', 'last_trigger', 'launches', 'motion', 'motion_activity',
    'network', 'network_at_place', 'network_known', 'precise', 'queued',
    'regions', 'spine', 'unknown_keys',
    // Phone health (2026-12-04). No coordinates kept: departure_lat/lon are read, not stored.
    'app_version', 'background_refresh', 'battery_level', 'departure_armed_ms',
    'geofences', 'heartbeat', 'low_power',
  ].sort());
});

test('an envelope whose network fields are junk still stores every point', async () => {
  /*
   * Rule 3. The points are the payload and this is a footnote on them. The
   * envelope here is the worst case: the new keys are the wrong types AND it
   * carries a name the server has never heard of.
   */
  const h = await harness();
  const secret = (await enrol(h)).body.collector.credential;
  const base = Date.now() - 5 * 3_600_000;
  const r = await post(h, secret, {
    points: [0, 1, 2, 3, 4].map((i) => ({
      lat: WORK.lat, lon: WORK.lon + i * 0.004, ts_ms: base + i * 10 * MIN, trigger: 'slc',
    })),
    device: {
      ...FULL_ENVELOPE, network: { kind: 'wifi' }, network_known: 'yes',
      network_at_place: [], ssid: 'HomeNet-5G',
    },
  });
  assert.equal(r.statusCode, 200);
  // The COUNT first: this assertion is the whole test.
  assert.equal(r.json().stored, 5, JSON.stringify(r.json().results));
  assert.equal(pointCount(h.db, 'person_one'), 5);

  const page = (await h.app.inject({ method: 'GET', url: '/api/v1/lab/collector' })).json();
  const row = page.rows.find((x) => x.name === 'Network');
  assert.ok(row, page.rows.map((x) => x.name).join(' | '));
  // Junk is "did not say", which is a dash — not a guess at an interface.
  assert.equal(row.value, '—');
  // The unknown key is NAMED, and its value is nowhere on the page.
  const unknown = page.rows.find((x) => x.name === 'Fields this version does not read');
  assert.ok(unknown, 'an unknown key was swallowed');
  assert.match(unknown.sub, /\bssid\b/);
  assert.ok(!JSON.stringify(page).includes('HomeNet-5G'),
    'a network name reached the Lab page');
});

test('the network and the day reach a human on the card and its page', async () => {
  const h = await harness();
  const secret = (await enrol(h)).body.collector.credential;
  const base = Date.now() - 4 * 3_600_000;
  /* A duty-cycled burst: mostly `burst`, still sparse. */
  const mix = ['burst', 'burst', 'burst', 'slc', 'place'];
  const r = await post(h, secret, {
    points: mix.map((trigger, i) => ({
      lat: WORK.lat, lon: WORK.lon + i * 0.004, ts_ms: base + i * 10 * MIN, trigger,
    })),
    device: NET_ENVELOPE,
  });
  assert.equal(r.json().stored, 5, JSON.stringify(r.json().results));

  const card = (await h.app.inject({ method: 'GET', url: '/api/v1/lab' }))
    .json().panels.find((x) => x.key === 'collector');
  assert.ok(card, 'the collector card is missing');
  /* The card's sub line is ALL last-report: the state, the age, the interface.
     The bars beside it are the day. */
  assert.match(card.sub, /on wifi$/);
  assert.deepEqual(card.dots, [{ label: 'Person One', ok: true, sub: 'Bursting · on wifi' }]);
  assert.deepEqual(card.bars.map((b) => b.label), ['burst', 'place', 'slc']);

  const page = (await h.app.inject({ method: 'GET', url: '/api/v1/lab/collector' })).json();
  const byName = (n) => page.rows.find((x) => x.name === n);
  assert.equal(byName('Network').value, 'wifi');
  assert.match(byName('Network').sub, /seen at a saved place/);
  // The pairing, as one phrase: the phone's last word and the day's biggest
  // share of wake-ups. 3 of 5 is 60%.
  assert.equal(byName('Network beside the day').value, 'wifi · 60% burst');
  /* AND THE CAVEAT IS ON SCREEN. Two measurements, printed side by side; casa
     does not store a network per point and must not imply that it does. */
  assert.match(byName('Network beside the day').sub, /not joined/);
  /* And HOW OLD the left half is, inline: the one way this row could mislead is
     a reader taking a network reported hours later as the network during the
     drive, so the row carries its own age rather than leaving it two rows up. */
  assert.match(byName('Network beside the day').sub, /last batch, \d+\s?\S* ago,/);
  assert.match(page.note, /not the same measurement/);
  // The household figure, which only exists because something answered.
  const wifiStat = page.stats.find((x) => x.label === 'On wifi');
  assert.ok(wifiStat, page.stats.map((x) => x.label).join(' | '));
  assert.equal(wifiStat.value, '1');

  /*
   * POSITIVE CONTROL, through the identical two routes: an app that says
   * nothing about its network reads as a dash and the household figure is
   * OMITTED rather than drawn as a 0 — "nobody is on wifi" is a measurement
   * casa has not made. Without this half, every assertion above would pass
   * over a page that prints the same thing whatever the phone sends.
   */
  const q = await harness();
  const qsecret = (await enrol(q)).body.collector.credential;
  await post(q, qsecret, {
    points: mix.map((trigger, i) => ({
      lat: WORK.lat, lon: WORK.lon + i * 0.004, ts_ms: base + i * 10 * MIN, trigger,
    })),
    device: FULL_ENVELOPE,
  });
  const qcard = (await q.app.inject({ method: 'GET', url: '/api/v1/lab' }))
    .json().panels.find((x) => x.key === 'collector');
  assert.deepEqual(qcard.dots, [{ label: 'Person One', ok: true, sub: 'Bursting' }]);
  assert.ok(!/wifi/.test(qcard.sub), qcard.sub);
  const qpage = (await q.app.inject({ method: 'GET', url: '/api/v1/lab/collector' })).json();
  assert.equal(qpage.rows.find((x) => x.name === 'Network').value, '—');
  assert.equal(qpage.stats.find((x) => x.label === 'On wifi'), undefined);
  // The day is still there, so the dash above is about the network and not
  // about a page that lost its data.
  assert.equal(qpage.rows.find((x) => x.name === 'Network beside the day').value,
    'network not reported · 60% burst');
  assert.ok(qpage.rows.some((x) => x.name === 'Woken by burst' && x.value === '3'));
});

test('two phones say two different things, and the card counts them', async () => {
  /*
   * The household case, which the single-member harness above cannot show: the
   * per-phone answer rides on each dot and the card's own line carries the
   * count. `1 on wifi` sits with `0 bursting` rather than after the worst
   * phone's name, so it cannot be misread as a fact about that one phone.
   */
  const ctx = {
    collector: collectorReport({
      roster: [
        { key: 'person_one', name: 'Person One', casa: true },
        { key: 'person_two', name: 'Person Two', casa: true },
      ],
      rows: [
        { person: 'person_one', device: 'device:aaaa', at_ms: Date.now() - 60_000,
          envelope: parseEnvelope({ ...NET_ENVELOPE, bursting: false }) },
        /* The other phone's monitor has not answered yet — which is NOT 'none',
           and the card has to say the difference in the words it has room for. */
        { person: 'person_two', device: 'device:bbbb', at_ms: Date.now() - 120_000,
          envelope: parseEnvelope({ ...NET_ENVELOPE, bursting: false, network: null, network_known: false }) },
      ],
      quietMs: 45 * 60_000,
    }),
  };
  const card = (await labOverview(() => true, { prometheus: false }, ctx)).panels
    .find((x) => x.key === 'collector');
  assert.equal(card.sub, '0 bursting, 1 on wifi · worst: Person One, reporting');
  assert.deepEqual(card.dots, [
    { label: 'Person One', ok: true, sub: 'Reporting · on wifi' },
    { label: 'Person Two', ok: true, sub: 'Reporting · network not worked out yet' },
  ]);
  const page = await labDetail('collector', ctx);
  assert.equal(page.stats.find((x) => x.label === 'On wifi').value, '1');

  /* POSITIVE CONTROL through the identical call: with neither phone mentioning
     a network the clause and the figure both disappear, rather than reading as
     "0 on wifi" over a question nobody answered. */
  const old = {
    collector: collectorReport({
      roster: [{ key: 'person_one', name: 'Person One', casa: true }],
      rows: [{ person: 'person_one', device: 'device:aaaa', at_ms: Date.now() - 60_000,
        envelope: parseEnvelope({ ...FULL_ENVELOPE, bursting: false }) }],
      quietMs: 45 * 60_000,
    }),
  };
  const oldCard = (await labOverview(() => true, { prometheus: false }, old)).panels
    .find((x) => x.key === 'collector');
  assert.ok(!/wifi/.test(oldCard.sub), oldCard.sub);
  assert.equal((await labDetail('collector', old)).stats.find((x) => x.label === 'On wifi'), undefined);
});

test('a wall of slc while the envelope said wifi is legible on the card', async () => {
  /*
   * THE REGRESSION THIS WAS BUILT TO CATCH, as it would actually arrive: a
   * commute's worth of points, every one of them woken by the significant-
   * location-change monitor, from a phone reporting wifi. That is a car
   * hotspot being read as "parked" — and the point of this test is that it
   * reads off the card in words rather than needing a query.
   *
   * It is deliberately NOT a fault light. The same reading comes from a phone
   * parked at home on house wifi, because a stationary phone's fixes are
   * throttled; colouring it would colour an ordinary Tuesday.
   */
  const h = await harness();
  const secret = (await enrol(h)).body.collector.credential;
  const base = Date.now() - 3 * 3_600_000;
  const r = await post(h, secret, {
    points: Array.from({ length: 10 }, (_, i) => ({
      lat: WORK.lat, lon: WORK.lon + i * 0.004, ts_ms: base + i * 5 * MIN, trigger: 'slc',
    })),
    device: { ...NET_ENVELOPE, bursting: false, burst_started_ts: null, burst_reason: null },
  });
  assert.equal(r.json().stored, 10, JSON.stringify(r.json().results));

  const page = (await h.app.inject({ method: 'GET', url: '/api/v1/lab/collector' })).json();
  const row = page.rows.find((x) => x.name === 'Network beside the day');
  assert.equal(row.value, 'wifi · 100% slc');
  // Uncoloured, on purpose, and the state is still decided by the permission
  // and the silence rather than by an interface.
  assert.equal(row.state, undefined);
  assert.equal(page.rows.find((x) => x.name === 'Status').value, 'Reporting');

  const card = (await h.app.inject({ method: 'GET', url: '/api/v1/lab' }))
    .json().panels.find((x) => x.key === 'collector');
  assert.match(card.sub, /on wifi$/);
  assert.deepEqual(card.bars.map((b) => `${b.label} ${b.sub}`), ['slc 10 · 100%']);

  /*
   * POSITIVE CONTROL through the identical route: the same wall of `slc` from a
   * phone on CELLULAR reads as cellular. Without it, "wifi · 100% slc" above
   * would pass over a row that says wifi whatever arrived.
   */
  const c = await harness();
  const csecret = (await enrol(c)).body.collector.credential;
  await post(c, csecret, {
    points: Array.from({ length: 10 }, (_, i) => ({
      lat: WORK.lat, lon: WORK.lon + i * 0.004, ts_ms: base + i * 5 * MIN, trigger: 'slc',
    })),
    device: { ...NET_ENVELOPE, network: 'cellular', network_at_place: false },
  });
  const cpage = (await c.app.inject({ method: 'GET', url: '/api/v1/lab/collector' })).json();
  assert.equal(cpage.rows.find((x) => x.name === 'Network beside the day').value,
    'cellular · 100% slc');
  assert.equal(cpage.stats.find((x) => x.label === 'On wifi').value, '0');
});

test('nothing load-bearing reads the network, and no column holds one', () => {
  /*
   * The same scan the trigger and the envelope got, for the same reason: the
   * network is client-supplied, so the day something gates on it a build of the
   * app can widen its own access — and the day it reaches `shouldStore` the
   * measurement starts perturbing the measured.
   */
  const people = readFileSync(join(root, 'src', 'people.ts'), 'utf8');
  for (const [name, needle] of [
    ['shouldStore', 'export function shouldStore('],
    ['placeFor', 'private placeFor('],
    ['deriveVisit', 'private deriveVisit('],
    ['timeline', '  timeline('],
    ['track', '  track(key: string'],
    ['triggers', '  triggers(windowMs'],
  ]) {
    const at = people.indexOf(needle);
    assert.ok(at > 0, `the scan missed ${name}`);
    assert.ok(!/\bnetwork/i.test(people.slice(at, people.indexOf('\n  }', at))),
      `${name}() now reads the network`);
  }
  /* POSITIVE CONTROL for that slicing: it does find the thing it is shaped to
     find. Six clean function bodies and a regex that never matches look the
     same from here. */
  const counter = people.indexOf('  triggers(windowMs');
  assert.match(people.slice(counter, people.indexOf('\n  }', counter)), /\btrigger\b/);

  // No store, no schema and no migration mentions it: there is no per-point
  // network column, by decision — the pairing on the Lab page is the honest
  // shape, and a column would be a live migration for a diagnostic.
  assert.ok(!/\bnetwork\b/i.test(people), 'src/people.ts now mentions the network');
  for (const f of ['policy.ts', 'auth.ts', 'devicecreds.ts', 'session.ts']) {
    assert.ok(!/\bnetwork\b/i.test(readFileSync(join(root, 'src', f), 'utf8')),
      `src/${f} now reads the network`);
  }
  // POSITIVE CONTROL: the two files that ARE allowed to know about it do.
  for (const f of ['collector.ts', 'lab.ts']) {
    assert.match(readFileSync(join(root, 'src', f), 'utf8'), /\bnetwork\b/);
  }
});

// ------------------------------------- one batch, one nudge to an open Map ---

test('a two-hundred-point batch through the real route is ONE nudge', async () => {
  /*
   * The server-side half of making a dot move during a drive. A `casa:ios`
   * point never passes through Home Assistant, so it generates no state event
   * and an open Map tab only found out on its twenty-second timer. `People`
   * announces a stored point and src/nudge.ts coalesces; this asserts the
   * coalescing survives the REAL route, with INGEST_MAX_POINTS points in one
   * request — the case a phone draining a backlog actually produces.
   */
  const { MapNudge } = await import('../dist/nudge.js');
  const h = await harness();
  const secret = (await enrol(h)).body.collector.credential;
  const nudge = new MapNudge(20);
  const flushes = [];
  nudge.onFlush((keys) => flushes.push(keys));
  h.people.onChange((k) => nudge.touch(k));

  const base = Date.now() - 200 * 2 * MIN;
  const points = Array.from({ length: 200 }, (_, i) => ({
    lat: WORK.lat, lon: WORK.lon + i * 0.002, ts_ms: base + i * 2 * MIN,
  }));
  const r = await post(h, secret, { points, device: FULL_ENVELOPE });
  assert.equal(r.statusCode, 200);
  // The COUNT first: 200 touches coalescing to one nudge and 0 touches
  // coalescing to one nudge look identical from the other end.
  assert.equal(r.json().stored, 200, `only ${r.json().stored} of 200 points were stored`);
  assert.equal(flushes.length, 0, 'it nudged during the batch instead of coalescing');

  await new Promise((res) => setTimeout(res, 60));
  assert.deepEqual(flushes, [['person_one']],
    `200 points produced ${flushes.length} nudges`);

  /* POSITIVE CONTROL: a second request produces a second nudge, so "one" above
     is coalescing and not a subscription that died after the first. One fix
     onward from where the batch ended — a jump across the state would be
     refused as an implausible speed and would prove nothing. */
  const next = await post(h, secret, {
    points: [{ lat: WORK.lat, lon: WORK.lon + 200 * 0.002, ts_ms: Date.now() }],
    device: FULL_ENVELOPE,
  });
  assert.equal(next.json().stored, 1, JSON.stringify(next.json().results));
  await new Promise((res) => setTimeout(res, 60));
  assert.equal(flushes.length, 2);
  nudge.stop();
});

// ------------------------------- the envelope decides nothing about access ---

test('NO authorization decision reads the envelope, anywhere', () => {
  /*
   * Property 4, as a mechanical check rather than a promise. The envelope is
   * client-supplied: a phone claiming `authorization: "always"` is making a
   * statement about a permission dialog, not presenting a capability, and the
   * day something gates on it a build of the app can widen its own access.
   *
   * config/policy.yaml plus `visible_to` in config/people.yaml stay the only
   * places authorization lives.
   */
  const files = ['policy.ts', 'auth.ts', 'devicecreds.ts', 'session.ts'];
  for (const f of files) {
    const src = readFileSync(join(root, 'src', f), 'utf8');
    for (const word of ['collector.js', 'parseEnvelope', 'DeviceEnvelopes', 'burst', 'envelope']) {
      assert.ok(!src.includes(word), `src/${f} now reads the envelope (${word})`);
    }
  }

  const routes = readFileSync(join(root, 'src', 'routes.ts'), 'utf8');
  const uses = [...routes.matchAll(/\benvelopes\.(\w+)\(/g)].map((m) => m[1]);
  // The scan has to have found something, or the loop below checks nothing.
  assert.ok(uses.length >= 2, `only ${uses.length} uses of the ledger were found — the scan broke`);
  for (const u of uses) {
    assert.ok(['note', 'all'].includes(u), `routes.ts calls envelopes.${u}()`);
  }
  // Parsed in exactly one place, and AFTER the points are offered to the store.
  assert.equal([...routes.matchAll(/parseEnvelope\(/g)].length, 1);
  assert.ok(routes.indexOf('people.ingest({') < routes.indexOf('parseEnvelope('),
    'the envelope is read before the points are stored');
  // The two gates in front of every read are untouched by it: neither
  // `gate()` nor `maySeePerson()` mentions the ledger.
  // The gate body is the exported surfaceGate (receipts' Money routes share it); the inner gate() only delegates.
  const gate = routes.slice(routes.indexOf('export function surfaceGate('), routes.indexOf('const COLOUR_MODES'));
  assert.ok(gate.length > 200);
  const inner = routes.slice(routes.indexOf('const gate = ('), routes.indexOf('// ------------------------------------------------------------- cameras ---'));
  assert.match(inner, /surfaceGate\(policy, audit, req, reply, surface\)/);
  assert.ok(!/envelope/i.test(inner), 'the surface gate now reads the envelope');
  assert.ok(!/envelope/i.test(gate), 'the surface gate now reads the envelope');
  const may = routes.slice(routes.indexOf('const maySeePerson'), routes.indexOf('const maySeePerson') + 300);
  assert.ok(!/envelope/i.test(may), 'maySeePerson now reads the envelope');
  // And the name the app states about itself is never used as an identity.
  assert.equal(COLLECTOR_NAME, 'casa:ios');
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

// ------------------------------------------ drive detection: the decisions ---
/*
 * Added 2026-11-30 (branch drive-detection). On that day bursts failed to
 * start on three of five drives and the server could not say why: the device
 * envelope is a snapshot held in memory. The phone now sends each DECISION —
 * every burst start, every refusal and which guard said no, every end and
 * why, every live-update error — as `events` beside the points, and the server
 * keeps them in `collector_events`. These tests are the contract for that.
 *
 * Every coordinate and timestamp below is a fixture's. The questions asked of
 * the table are the ones the next drive's analysis will ask.
 */
const { parseEvents, EVENT_KEYS, MAX_EVENTS, burstIdOf } = await import('../dist/collector.js');

let evSeq = 0;
/** One event, as the phone builds it: ms on the phone's clock, a random id. */
const ev = (over = {}) => ({
  id: `ev-${++evSeq}-${Math.random().toString(36).slice(2, 8)}`,
  ts: Date.now() - 10 * MIN,
  kind: 'burst_refused',
  reason: 'inside_place',
  motion_access: 'authorized',
  ...over,
});

const eventRows = (db, person) => db
  .prepare('SELECT * FROM collector_events WHERE person=? ORDER BY ts, id').all(person);

test('decisions are persisted, and "why no burst at T" is one query', async () => {
  const h = await harness();
  const secret = (await enrol(h)).body.collector.credential;
  const T = Date.now() - 2 * 3_600_000;
  const burstId = Math.floor((T + 30_000) / 1000);
  const r = await post(h, secret, {
    points: [{ lat: WORK.lat, lon: WORK.lon, ts_ms: T, trigger: 'slc', speed: 10.6 }],
    events: [
      ev({ ts: T, kind: 'burst_refused', reason: 'already_running', speed: 10.6, age: 2400,
        burst: burstId - 3600 }),
      ev({ ts: T + 30_000, kind: 'burst_start', reason: 'speed', burst: burstId, speed: 10.6,
        motion: 'automotive' }),
      ev({ ts: T + 31_000, kind: 'burst_diag', reason: 'insufficiently_in_use', burst: burstId }),
      ev({ ts: T + 40 * MIN, kind: 'burst_end', reason: 'stationary', burst: burstId, age: 2370 }),
    ],
    device: { ...FULL_ENVELOPE, motion: 'authorized', departure: true, departure_radius: 150 },
  });
  assert.equal(r.statusCode, 200, r.payload);
  assert.deepEqual(r.json().events, { received: 4, stored: 4, refused: 0 });

  // The query the report hands to the next analysis, verbatim in shape.
  const why = h.db.prepare(
    `SELECT kind, reason, burst, speed, age_sec, motion FROM collector_events
      WHERE person = ? AND ts BETWEEN ? AND ? ORDER BY ts, id`,
  ).all('person_one', T - 5 * MIN, T + 5 * MIN);
  assert.equal(why.length, 3, JSON.stringify(why));
  assert.deepEqual(why[0], { kind: 'burst_refused', reason: 'already_running',
    burst: burstId - 3600, speed: 10.6, age_sec: 2400, motion: null });
  assert.equal(why[1].kind, 'burst_start');
  assert.equal(why[2].reason, 'insufficiently_in_use');
  // The same answer through the store's own reader.
  assert.equal(h.people.collectorEvents('person_one', T - 5 * MIN, T + 5 * MIN).length, 3);

  // Keyed by the CREDENTIAL, with the server's own receipt time.
  const rows = eventRows(h.db, 'person_one');
  assert.equal(rows.length, 4);
  assert.ok(rows.every((x) => typeof x.device === 'string' && x.device.startsWith('device:')),
    JSON.stringify(rows.map((x) => x.device)));
  assert.ok(rows.every((x) => Math.abs(x.received_ms - Date.now()) < 60_000));
});

/*
 * THE WALK FROM THE CAR (docs/investigations/map-lag-ymca-2026-12-14.md, fix 3).
 *
 * The phone held a fix ~45 m on, 107 s after the parked point, and sent it
 * only on a `burst_refused` event. An event carries the DECISION's time, not
 * the fix's, so the server must never turn it into a point: that would be
 * acting on a fix of unknown age. The iOS fix is to send the same fix as a
 * normal POINT with its own timestamp (trigger 'foreground' or 'wake'), which
 * this route already judges on its 25 m / 60 s throttle. Both halves here:
 * the event alone moves nothing, the point does, and a point with no
 * timestamp is refused out loud rather than stamped with the server's clock.
 */
test('a wake fix moves the map only as a timestamped point, never from its event', async () => {
  const h = await harness();
  const secret = (await enrol(h)).body.collector.credential;
  const T = Date.now() - 10 * MIN;
  const parked = { lat: WORK.lat, lon: WORK.lon, ts_ms: T, trigger: 'slc', accuracy: 8.6 };
  const walked = { lat: WORK.lat + 45 / 111_320, lon: WORK.lon, accuracy: 18.2 };
  assert.equal((await post(h, secret, { points: [parked] })).json().stored, 1);

  // The event alone, exactly as builds before this fix sent it.
  const evOnly = await post(h, secret, {
    events: [ev({ ts: T + 107_000, kind: 'burst_refused', reason: 'already_running', age: 0,
      lat: walked.lat, lon: walked.lon, accuracy: walked.accuracy, motion: 'walking' })],
  });
  assert.equal(evOnly.statusCode, 200, evOnly.payload);
  assert.equal(evOnly.json().events.stored, 1);
  assert.equal(pointCount(h.db, 'person_one'), 1, 'an event fix of unknown age became a point');
  assert.equal(h.people.lastPoint('person_one').ts, T);

  // The same fix as a point with its own timestamp: stored, and now the newest.
  const wake = await post(h, secret, {
    points: [{ ...walked, ts_ms: T + 107_000, trigger: 'foreground' }],
  });
  assert.equal(wake.json().stored, 1, JSON.stringify(wake.json().results));
  const last = h.people.lastPoint('person_one');
  assert.equal(last.ts, T + 107_000);
  assert.ok(Math.abs(last.lat - walked.lat) < 1e-9);
  assert.equal(h.db.prepare('SELECT trigger FROM location_points WHERE person=? AND ts=?')
    .get('person_one', T + 107_000).trigger, 'foreground');

  // The phone records each wake twice; the repeat is the same point.
  const again = await post(h, secret, {
    points: [{ ...walked, ts_ms: T + 107_000, trigger: 'foreground' }],
  });
  assert.equal(again.json().stored, 0);
  assert.equal(pointCount(h.db, 'person_one'), 2);

  // The server's throttle still applies to wake points: 20 s and ~10 m is not kept.
  const jitter = await post(h, secret, {
    points: [{ lat: walked.lat + 10 / 111_320, lon: walked.lon, ts_ms: T + 127_000, trigger: 'wake' }],
  });
  assert.equal(jitter.json().stored, 0);
  assert.equal(jitter.json().results[0].reason, 'throttled');

  // A fix of unknown age is refused, visibly, and moves nothing.
  const ageless = await post(h, secret, {
    points: [{ lat: walked.lat + 200 / 111_320, lon: walked.lon, trigger: 'wake' }],
  });
  assert.equal(ageless.statusCode, 200);
  assert.equal(ageless.json().stored, 0);
  assert.equal(ageless.json().results[0].reason, 'missing_timestamp');
  assert.equal(h.people.lastPoint('person_one').ts, T + 107_000);
  assert.equal(pointCount(h.db, 'person_one'), 2);
});

test('a batch of ONLY events is accepted; a batch of nothing is still 400', async () => {
  const h = await harness();
  const secret = (await enrol(h)).body.collector.credential;
  // The drive whose burst never started: no new points, only its refusals.
  const r = await post(h, secret, { points: [], events: [ev()], device: FULL_ENVELOPE });
  assert.equal(r.statusCode, 200, r.payload);
  assert.equal(r.json().received, 0);
  assert.equal(r.json().events.stored, 1);
  assert.equal(eventRows(h.db, 'person_one').length, 1);
  assert.equal(pointCount(h.db, 'person_one'), 0);
  // Without `points` at all, too.
  const bare = await post(h, secret, { events: [ev()] });
  assert.equal(bare.statusCode, 200, bare.payload);
  // POSITIVE CONTROL for the 400: the old malformed shapes are unchanged.
  for (const body of [{}, { points: [] }, { points: [], events: [] }, { events: 'x' }]) {
    const bad = await post(h, secret, body);
    assert.equal(bad.statusCode, 400, `${JSON.stringify(body)} was accepted`);
  }
});

test('a replayed batch writes no decision twice', async () => {
  const h = await harness();
  const secret = (await enrol(h)).body.collector.credential;
  const batch = { points: [], events: [ev(), ev({ kind: 'burst_start', reason: 'speed' })] };
  assert.equal((await post(h, secret, batch)).json().events.stored, 2);
  const again = await post(h, secret, batch);
  assert.equal(again.statusCode, 200);
  assert.deepEqual(again.json().events, { received: 2, stored: 0, refused: 0 });
  assert.equal(eventRows(h.db, 'person_one').length, 2);
});

test('an older app is untouched: no events key in, no events key out', async () => {
  const h = await harness();
  const secret = (await enrol(h)).body.collector.credential;
  const r = await post(h, secret, {
    points: [{ lat: HOME.lat, lon: HOME.lon, ts_ms: Date.now() - MIN, trigger: 'slc' }],
    device: FULL_ENVELOPE,
  });
  assert.equal(r.statusCode, 200);
  assert.deepEqual(Object.keys(r.json()).sort(), ['person', 'received', 'refused', 'results', 'stored']);
  assert.equal(eventRows(h.db, 'person_one').length, 0);
  // And its point simply has no burst.
  assert.equal(h.db.prepare('SELECT burst FROM location_points WHERE person=?').get('person_one').burst, null);
});

test('garbage events cost no point and are counted, not stored', async () => {
  const h = await harness();
  const secret = (await enrol(h)).body.collector.credential;
  const now = Date.now();
  const r = await post(h, secret, {
    points: [{ lat: HOME.lat, lon: HOME.lon, ts_ms: now - MIN }],
    events: [
      null, 5, 'burst_start', [], {},
      { id: 'no-kind', ts: now },
      { kind: 'no-id', ts: now },
      { id: 'no-ts', kind: 'burst_start' },
      ev({ ts: now + 3_600_000 }),          // from the future
      ev({ ts: now - 40 * 86_400_000 }),    // older than any point may be
      ev({ speed: 'fast', lat: 999, age: -3 }), // usable, with its junk nulled
    ],
  });
  assert.equal(r.statusCode, 200, r.payload);
  assert.equal(r.json().stored, 1, 'a garbage event cost a point');
  assert.deepEqual(r.json().events, { received: 11, stored: 1, refused: 10 });
  const [row] = eventRows(h.db, 'person_one');
  assert.equal(row.speed, null);
  assert.equal(row.lat, null);
  assert.equal(row.age_sec, null);
  assert.equal(row.reason, 'inside_place');
});

test('past MAX_EVENTS the rest are counted, and a non-array is nothing', () => {
  const now = Date.now();
  const many = Array.from({ length: MAX_EVENTS + 7 }, () => ev({ ts: now - MIN }));
  const p = parseEvents(many, now, 5 * MIN, 30 * 86_400_000);
  assert.equal(p.events.length, MAX_EVENTS);
  assert.equal(p.truncated, 7);
  for (const notArray of [undefined, null, {}, 'x', 7]) {
    assert.deepEqual(parseEvents(notArray, now, 0, 0), { events: [], refused: 0, truncated: 0 });
  }
});

test('an unknown event field is NAMED, and no wifi name has anywhere to land', async () => {
  for (const k of EVENT_KEYS) {
    assert.ok(!/ssid|name|hash|network/i.test(k), `${k} looks like it carries a network name`);
  }
  // POSITIVE CONTROL for that scan: the list is the real one, not empty.
  assert.ok(EVENT_KEYS.includes('reason') && EVENT_KEYS.includes('burst'));

  const h = await harness();
  const secret = (await enrol(h)).body.collector.credential;
  await post(h, secret, { events: [ev({ ssid: 'HomeNet-5G', bssid: 'aa:bb:cc:dd:ee:ff', future_field: 1 })] });
  const [row] = eventRows(h.db, 'person_one');
  assert.deepEqual(row.unknown_keys.split(',').sort(), ['bssid', 'future_field', 'ssid']);
  assert.ok(!JSON.stringify(row).includes('HomeNet-5G'), 'a network name was stored');
  assert.ok(!JSON.stringify(row).includes('aa:bb:cc'));
  const cols = h.db.prepare('PRAGMA table_info(collector_events)').all().map((c) => c.name);
  assert.ok(cols.length > 10, 'read the wrong table');
  assert.ok(!cols.some((c) => /ssid|network|hash/i.test(c)), `a column waits for a network: ${cols}`);
});

test('a point carries its burst id, and it joins to the burst\'s decisions', async () => {
  const h = await harness();
  const secret = (await enrol(h)).body.collector.credential;
  const t = Date.now() - 30 * MIN;
  const id = Math.floor(t / 1000);
  await post(h, secret, {
    points: [
      { lat: WORK.lat, lon: WORK.lon, ts_ms: t + 10_000, trigger: 'burst', burst: id },
      { lat: WORK.lat, lon: WORK.lon + 0.01, ts_ms: t + 120_000, trigger: 'burst', burst: id * 1000 },
      { lat: WORK.lat, lon: WORK.lon + 0.02, ts_ms: t + 240_000, trigger: 'slc', burst: 'nope' },
    ],
    events: [ev({ ts: t, kind: 'burst_start', reason: 'departure_exit', burst: id })],
  });
  const joined = h.db.prepare(
    `SELECT p.trigger, e.reason FROM location_points p
       LEFT JOIN collector_events e ON e.person = p.person AND e.burst = p.burst AND e.kind = 'burst_start'
      WHERE p.person = ? ORDER BY p.ts`,
  ).all('person_one');
  assert.deepEqual(joined, [
    { trigger: 'burst', reason: 'departure_exit' },
    // milliseconds are normalised to the same seconds
    { trigger: 'burst', reason: 'departure_exit' },
    { trigger: 'slc', reason: null },
  ]);
  assert.equal(burstIdOf(id * 1000), id);
  assert.equal(burstIdOf(-1), null);
});

test('the burst column and the events table arrive on a LIVE database without touching a row', () => {
  const dir = mkdtempSync(join(tmpdir(), 'casa-migrate-burst-'));
  dirs.push(dir);
  // A database from 2026-11-30 morning: trigger exists, burst and the events table do not.
  const seed = new Database(join(dir, 'casa.db'));
  seed.exec(PRE_TRIGGER_SCHEMA);
  seed.exec('ALTER TABLE location_points ADD COLUMN trigger TEXT');
  const ins = seed.prepare(
    `INSERT INTO location_points (person, ts, lat, lon, accuracy, source, trigger)
     VALUES (?,?,?,?,?,?,?)`,
  );
  for (let j = 0; j < 9; j++) {
    ins.run('person_one', 1_700_000_000_000 + j * 1000, 41.5 + j * 0.001, -93.6, 8, 'casa:ios',
      j % 3 ? 'burst' : 'slc');
  }
  const cols = (db) => db.prepare('PRAGMA table_info(location_points)').all().map((c) => c.name);
  assert.ok(!cols(seed).includes('burst'), 'the seed already had the column — this proves nothing');
  assert.equal(seed.prepare(
    "SELECT COUNT(*) n FROM sqlite_master WHERE name='collector_events'").get().n, 0);
  const before = seed.prepare('SELECT * FROM location_points ORDER BY id').all();
  seed.close();

  for (let pass = 0; pass < 2; pass++) {
    const p = new People(dir, ROSTER.map((x) => ({ ...x })), fakeHa(), () => {});
    p.close();
  }
  const after = new Database(join(dir, 'casa.db'));
  assert.ok(cols(after).includes('burst'));
  const rows = after.prepare('SELECT * FROM location_points ORDER BY id').all();
  assert.equal(rows.length, before.length);
  rows.forEach((r, i) => {
    const { burst, ...rest } = r;
    assert.equal(burst, null);
    assert.deepEqual(rest, before[i]);
  });
  assert.equal(after.prepare(
    "SELECT COUNT(*) n FROM sqlite_master WHERE name='collector_events'").get().n, 1);
  after.close();
});

test('motion off is said in words on the Lab card, and changes no colour', () => {
  const roster = [{ key: 'person_one', name: 'Person One', casa: true }];
  const now = 10_000_000;
  const report = (over) => collectorReport({
    roster,
    rows: [{ person: 'person_one', device: 'device:aaaa', at_ms: now - 60_000,
      envelope: parseEnvelope({ ...FULL_ENVELOPE, bursting: false, ...over }) }],
    quietMs: 45 * 60_000, nowMs: now,
  }).people[0];
  const denied = report({ motion: 'denied' });
  assert.ok(denied.notes.includes('Motion is off, so drives are detected from speed alone'),
    denied.notes.join('|'));
  assert.equal(denied.state, 'idle');
  assert.equal(denied.severity, 'ok');
  assert.ok(report({ motion: 'unavailable' }).notes.includes('This phone cannot report motion'));
  assert.ok(report({ events_dropped: 3 }).notes.includes('3 burst decisions were lost on the phone'));
  // POSITIVE CONTROL: authorized, and an older app that never says, add nothing.
  for (const quiet of [report({ motion: 'authorized' }), report({})]) {
    assert.ok(!quiet.notes.some((n) => /motion|decision/i.test(n)), quiet.notes.join('|'));
  }
});

/* 2026-12-07: a rejected credential is attributable (whose, which, why), and
   the app's collector status reaches the audit, scalars only. */
test('explain(): why a bearer did not resolve, never stamping last_seen', () => {
  const dir = mkdtempSync(join(tmpdir(), 'casa-explain-'));
  const creds = new DeviceCreds(dir);
  const a = creds.mint({ user: 'devon', name: 'iPhone', apnsToken: null });
  const good = a.secret;
  const id = good.split('.')[1];
  assert.equal(creds.explain('nonsense').why, 'malformed');
  assert.deepEqual(creds.explain(`casa1.${'a'.repeat(16)}.${'x'.repeat(40)}`), { id: 'a'.repeat(16), user: null, why: 'unknown credential' });
  assert.equal(creds.explain(`casa1.${id}.${'x'.repeat(40)}`).why, 'wrong secret');
  assert.equal(creds.explain(`casa1.${id}.${'x'.repeat(40)}`).user, null, 'a wrong secret names nobody');
  const before = creds.list('devon').find((c) => c.id === id).last_seen;
  assert.deepEqual(creds.explain(good), { id, user: 'devon', why: 'valid' });
  assert.equal(creds.list('devon').find((c) => c.id === id).last_seen, before, 'explain is read-only');
  creds.mint({ user: 'devon', name: 'iPhone', apnsToken: null }); // revokes the first
  const x = creds.explain(good);
  assert.equal(x.user, 'devon');
  assert.match(x.why, /^revoked /);
});

test('collectorSummary(): whitelisted scalars of the app status, nothing else', () => {
  assert.equal(collectorSummary(null), null);
  assert.equal(collectorSummary('x'), null);
  assert.equal(collectorSummary([1]), null);
  assert.equal(collectorSummary({ lat: 43.1, lon: -88 }), null, 'coordinates never pass');
  assert.deepEqual(collectorSummary({
    authorization: 'whenInUse', monitoring: false, queued: 12, last_upload_ts: 1796483118,
    last_error: 'unauthorized', has_credential: true, places: 4, lat: 1, queued_bad: 'x', precise: 'yes',
  }), { authorization: 'whenInUse', monitoring: false, queued: 12, last_upload_ts: 1796483118, last_error: 'unauthorized' });
});
