/*
 * Map icons (src/person-icons.ts, web/assets/map-icons.js) and the playful
 * place-alert words (src/place-alert-text.ts).
 *
 *  1. CATALOG — enough icons, unique ids, every category and ring real.
 *  2. STORE — round-trips, clears, refuses unknown ids, and migrates an
 *     existing casa.db in place (a new table, nothing else touched).
 *  3. API through the REAL routes — the row the map already reads carries
 *     the icon; yourself or an admin may set it, in both directions; a person
 *     you cannot see is a 404; bad ids are 400; every write is audited.
 *  4. WORDS — pool by place kind, then by name; no repeat twice running; a
 *     seeded picker is deterministic; every template keeps its promises.
 *  5. MARKUP — markers and rows show the emoji and still say recent/hollow,
 *     moving, selected and pet; the chooser renders, filters and previews;
 *     overlapping people fan out.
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

const { ICONS, ICON_CATS, RINGS, PersonIcons, catalog, iconDef, mayEditIcon } = await import('../dist/person-icons.js');
const { TEMPLATES, placeType, pickIndex, poolFor, seededPicker, funText } = await import('../dist/place-alert-text.js');
const { PlaceAlerts, alertConfig, alertText } = await import('../dist/place-alerts.js');
const { People } = await import('../dist/people.js');
const { registerRoutes } = await import('../dist/routes.js');
const { Audit } = await import('../dist/audit.js');
const { Push } = await import('../dist/push.js');
const { Chat } = await import('../dist/chat.js');
const { DeviceCreds } = await import('../dist/devicecreds.js');
const { loadPolicy } = await import('../dist/config.js');
const MI = await import('../web/assets/map-icons.js');
const MV = await import('../web/assets/map-view.js');

const MIN = 60_000;
const dirs = [];
process.on('exit', () => { for (const d of dirs) { try { rmSync(d, { recursive: true, force: true }); } catch { /* temp */ } } });
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'casa-icons-')); dirs.push(d); return d; };
const fakeHa = () => ({ states: new Map(), onState: () => () => {}, areaOf: () => null, callService() { throw new Error('no HA service may be called'); } });

// ---------------------------------------------------------------- catalog ---

test('catalog: 40+ icons, unique ids and emoji, every category used, rings unique', () => {
  assert.ok(ICONS.length >= 40, `only ${ICONS.length} icons`);
  assert.equal(new Set(ICONS.map((i) => i.id)).size, ICONS.length, 'duplicate id');
  assert.equal(new Set(ICONS.map((i) => i.emoji)).size, ICONS.length, 'duplicate emoji');
  const cats = new Set(ICON_CATS.map((c) => c.key));
  for (const i of ICONS) {
    assert.ok(cats.has(i.cat), `${i.id} has unknown category ${i.cat}`);
    assert.match(i.id, /^[a-z0-9-]+$/);
    assert.ok(i.emoji && i.label);
  }
  for (const c of cats) assert.ok(ICONS.filter((i) => i.cat === c).length >= 4, `category ${c} is thin`);
  assert.equal(new Set(RINGS.map((r) => r.key)).size, RINGS.length);
  for (const r of RINGS) assert.match(r.hue, /^\d{1,3} \d{1,3}%$/, 'ring hue must be the map palette\'s "H S%" form');
  assert.deepEqual(Object.keys(catalog()).sort(), ['cats', 'icons', 'rings']);
  assert.equal(iconDef('nope'), null);
  assert.equal(iconDef('fox').emoji, '🦊');
});

// ------------------------------------------------------------------ store ---

test('store: round-trips, clears, refuses unknown ids, migrates an existing casa.db in place', () => {
  const dir = tmp();
  // An existing database, as a deployed box has one: People's tables, data in them.
  const people = new People(dir, [{ key: 'vida', name: 'Vida', ha_person: 'person.vida', trackers: ['device_tracker.v'], visible_to: ['admin'] }], fakeHa(), () => {});
  people.upsertPlace({ name: 'Home', lat: 41.5, lon: -93.6, radius_m: 100, icon: 'home' });
  const icons = new PersonIcons(dir, () => 1234);
  assert.deepEqual(icons.of('vida'), { icon: null, ring: null }, 'no row is "never chose"');
  assert.equal(icons.emojiOf('vida'), '');
  assert.deepEqual(icons.set('vida', 'fox', 'pink', 'vida'), { icon: { id: 'fox', emoji: '🦊', label: 'Fox' }, ring: { key: 'pink', hue: '322 60%' } });
  assert.equal(icons.emojiOf('vida'), '🦊');
  assert.throws(() => icons.set('vida', 'not-an-icon', null, 'x'), /unknown icon/);
  assert.throws(() => icons.set('vida', null, 'plaid', 'x'), /unknown ring/);
  icons.close();
  // Reopened: still there, and the places table was not disturbed.
  const again = new PersonIcons(dir);
  assert.equal(again.of('vida').icon.id, 'fox');
  assert.equal(people.places().length, 1);
  const db = new Database(join(dir, 'casa.db'), { readonly: true });
  assert.deepEqual(db.prepare('SELECT person,icon,ring,updated_ms,updated_by FROM person_icons').all(),
    [{ person: 'vida', icon: 'fox', ring: 'pink', updated_ms: 1234, updated_by: 'vida' }]);
  db.close();
  // A retired id on disk resolves to nothing rather than breaking the map.
  const w = new Database(join(dir, 'casa.db'));
  w.prepare("UPDATE person_icons SET icon='retired-thing' WHERE person='vida'").run();
  w.close();
  const third = new PersonIcons(dir);
  assert.deepEqual(third.of('vida'), { icon: null, ring: { key: 'pink', hue: '322 60%' } });
  third.set('vida', null, null, 'vida');
  assert.deepEqual(third.of('vida'), { icon: null, ring: null }, 'both null clears the row');
  again.close(); third.close(); people.stop?.();
});

test('mayEditIcon: yourself, or an admin — never another member', () => {
  assert.equal(mayEditIcon({ user: 'vida', role: 'member' }, 'vida'), true);
  assert.equal(mayEditIcon({ user: 'vida', role: 'member' }, 'devon'), false);
  assert.equal(mayEditIcon({ user: 'devon', role: 'admin' }, 'vida'), true);
});

// -------------------------------------------------------------------- API ---

const ROSTER = [
  { key: 'devon', name: 'Devon', ha_person: 'person.devon', trackers: ['device_tracker.devon_phone'], visible_to: ['admin', 'member'] },
  { key: 'vida', name: 'Vida', ha_person: 'person.vida', trackers: ['device_tracker.vida_phone'], visible_to: ['admin', 'member'] },
  // Visible to admins only: a member must not learn it exists, icon or not.
  { key: 'secret', name: 'Secret', ha_person: 'person.secret', trackers: ['device_tracker.secret'], visible_to: ['admin'] },
];

async function harness() {
  const dir = tmp();
  const people = new People(dir, ROSTER.map((p) => ({ ...p })), fakeHa(), () => {});
  const t = Date.now() - MIN;
  for (const [i, k] of ['devon', 'vida', 'secret'].entries()) people.ingest({ person: k, ts_ms: t + i, lat: 41.5 + i * 0.01, lon: -93.6, accuracy: 10, source: 'casa:ios' });
  const icons = new PersonIcons(dir);
  const audit = new Audit(dir);
  const audited = [];
  const realLog = audit.log.bind(audit);
  audit.log = (e) => { audited.push(e); return realLog(e); };
  const app = Fastify();
  app.addHook('preHandler', async (req) => {
    const user = String(req.headers['x-test-user'] ?? 'devon');
    req.principal = { sub: `sub-${user}`, user, role: String(req.headers['x-test-role'] ?? 'admin'), device: null, stepUpAt: Math.floor(Date.now() / 1000), amr: [], via: 'oidc' };
  });
  registerRoutes(app, { policy: loadPolicy(), audit, ha: fakeHa(), push: new Push(dir), chat: new Chat(dir), people, creds: new DeviceCreds(dir), icons });
  await app.ready();
  const as = (user, role) => ({ 'x-test-user': user, 'x-test-role': role });
  return { app, icons, audited, as };
}

test('API: the map\'s own /people rows carry icon, ring and can_icon', async () => {
  const h = await harness();
  h.icons.set('vida', 'unicorn', 'violet', 'vida');
  const asVida = (await h.app.inject({ method: 'GET', url: '/api/v1/people', headers: h.as('vida', 'member') })).json();
  const vida = asVida.people.find((p) => p.key === 'vida');
  assert.deepEqual(vida.icon, { id: 'unicorn', emoji: '🦄', label: 'Unicorn' });
  assert.deepEqual(vida.ring, { key: 'violet', hue: '268 70%' });
  assert.equal(vida.can_icon, true, 'Vida may set her own');
  assert.equal(asVida.people.find((p) => p.key === 'devon').can_icon, false, 'but not Devon\'s');
  assert.equal(asVida.people.find((p) => p.key === 'devon').icon, null);
  assert.ok(!asVida.people.some((p) => p.key === 'secret'));
  const asDevon = (await h.app.inject({ method: 'GET', url: '/api/v1/people', headers: h.as('devon', 'admin') })).json();
  assert.ok(asDevon.people.every((p) => p.can_icon === true), 'an admin may set anybody\'s');
  const one = (await h.app.inject({ method: 'GET', url: '/api/v1/people/vida', headers: h.as('devon', 'admin') })).json();
  assert.equal(one.icon.emoji, '🦄', 'the single-person read carries it too');
  const cat = await h.app.inject({ method: 'GET', url: '/api/v1/people/icons', headers: h.as('vida', 'member') });
  assert.equal(cat.statusCode, 200);
  assert.ok(cat.json().icons.length >= 40);
});

test('API: set your own; an admin sets anyone; a member cannot set another; hidden is 404; bad ids 400; audited', async () => {
  const h = await harness();
  const put = (key, who, role, payload) => h.app.inject({ method: 'PUT', url: `/api/v1/people/${key}/icon`, headers: h.as(who, role), payload });
  let r = await put('vida', 'vida', 'member', { icon: 'cat', ring: 'mint' });
  assert.equal(r.statusCode, 200);
  assert.deepEqual(r.json(), { key: 'vida', icon: { id: 'cat', emoji: '🐱', label: 'Cat' }, ring: { key: 'mint', hue: '150 52%' } });
  r = await put('devon', 'vida', 'member', { icon: 'cat', ring: null });
  assert.equal(r.statusCode, 403, 'a member cannot change somebody else');
  assert.equal(h.icons.of('devon').icon, null, 'and nothing was written');
  r = await put('secret', 'vida', 'member', { icon: 'cat', ring: null });
  assert.equal(r.statusCode, 404, 'a person you cannot see does not exist');
  r = await put('vida', 'devon', 'admin', { icon: 'rocket', ring: null });
  assert.equal(r.statusCode, 200, 'an admin may set anybody');
  assert.equal(h.icons.of('vida').icon.id, 'rocket');
  r = await put('vida', 'devon', 'admin', { icon: 'nope', ring: null });
  assert.equal(r.statusCode, 400);
  r = await put('vida', 'devon', 'admin', { icon: 'cat', ring: 42 });
  assert.equal(r.statusCode, 400);
  r = await put('nobody', 'devon', 'admin', { icon: 'cat' });
  assert.equal(r.statusCode, 404);
  r = await put('vida', 'vida', 'member', { icon: null, ring: null });
  assert.deepEqual(r.json(), { key: 'vida', icon: null, ring: null });
  const writes = h.audited.filter((e) => e.method === 'PUT /api/v1/people/:key/icon');
  assert.equal(writes.length, 3, 'every accepted write is audited');
  assert.deepEqual(writes.map((e) => [e.user, e.target]), [['vida', 'vida'], ['devon', 'vida'], ['vida', 'vida']]);
});

test('API: without the icon store wired, rows say no icon and the routes are 404', async () => {
  const dir = tmp();
  const people = new People(dir, ROSTER.map((p) => ({ ...p })), fakeHa(), () => {});
  people.ingest({ person: 'devon', ts_ms: Date.now() - MIN, lat: 41.5, lon: -93.6, accuracy: 10, source: 'casa:ios' });
  const app = Fastify();
  app.addHook('preHandler', async (req) => { req.principal = { sub: 's', user: 'devon', role: 'admin', device: null, stepUpAt: 0, amr: [], via: 'oidc' }; });
  registerRoutes(app, { policy: loadPolicy(), audit: new Audit(dir), ha: fakeHa(), push: new Push(dir), chat: new Chat(dir), people, creds: new DeviceCreds(dir) });
  const rows = (await app.inject({ method: 'GET', url: '/api/v1/people' })).json().people;
  assert.deepEqual([rows[0].icon, rows[0].ring, rows[0].can_icon], [null, null, false]);
  assert.equal((await app.inject({ method: 'GET', url: '/api/v1/people/icons' })).statusCode, 404);
  assert.equal((await app.inject({ method: 'PUT', url: '/api/v1/people/devon/icon', payload: { icon: 'cat' } })).statusCode, 404);
});

// ------------------------------------------------------------------ words ---

test('placeType: the place\'s icon kind first, then the name, then the default pool', () => {
  // Devon's actual places, by name and by the kind the editor gave them.
  assert.equal(placeType('Home', 'home'), 'home');
  assert.equal(placeType('Work', 'work'), 'work');
  assert.equal(placeType('YMCA', 'gym'), 'gym');
  assert.equal(placeType('Wolffs', 'family'), 'family');
  assert.equal(placeType('Bend City', 'church'), 'church', 'the kind wins over a name that looks like a town');
  // No kind (an HA-seeded zone, a generic pin): the name decides.
  assert.equal(placeType('Home', null), 'home');
  assert.equal(placeType("Vida's Work", 'other'), 'work');
  assert.equal(placeType('YMCA', null), 'gym');
  assert.equal(placeType('Lincoln Elementary', null), 'school');
  assert.equal(placeType('Wolffs', null), 'family');
  assert.equal(placeType('The Wolffs', null), 'family');
  assert.equal(placeType("Grandma's", null), 'family');
  assert.equal(placeType('Bend City', null), 'town');
  assert.equal(placeType('Springfield, IL', null), 'town');
  assert.equal(placeType('Hy-Vee', null), 'store');
  assert.equal(placeType('Pizza Ranch', null), 'food');
  assert.equal(placeType('Lake spot', null), 'default');
  assert.equal(placeType('', null), 'default');
});

test('pickIndex: never the same line twice running, and uniform over the rest', () => {
  const rnd = seededPicker(7);
  let last;
  const seen = new Map();
  for (let k = 0; k < 2000; k++) {
    const i = pickIndex(5, last, rnd);
    assert.ok(i >= 0 && i < 5);
    assert.notEqual(i, last, 'repeated the previous line');
    seen.set(i, (seen.get(i) || 0) + 1);
    last = i;
  }
  assert.equal(seen.size, 5, 'every line gets used');
  for (const n of seen.values()) assert.ok(n > 300 && n < 500, `skewed: ${[...seen.values()]}`);
  assert.equal(pickIndex(1, 0, rnd), 0, 'a one-line pool has no choice');
  assert.equal(pickIndex(3, undefined, () => 99), 2, 'a misbehaving picker is clamped, not out of range');
});

test('seededPicker: the same seed gives the same lines', () => {
  const run = (seed) => { const p = seededPicker(seed); let last; return Array.from({ length: 12 }, () => (last = pickIndex(4, last, p))); };
  assert.deepEqual(run(42), run(42));
  assert.notDeepEqual(run(42), run(43));
});

test('every template: short, names the person and the place, nothing else from the outside', () => {
  for (const [pool, kinds] of Object.entries(TEMPLATES)) {
    for (const kind of ['arrive', 'leave']) {
      assert.ok(kinds[kind].length >= 2, `${pool}.${kind} needs at least two lines to rotate`);
      for (const t of kinds[kind]) {
        assert.ok(t.includes('{place}'), `${pool}.${kind}: "${t}" does not name the place`);
        if (pool === 'self') assert.ok(!t.includes('{who}'), `self line "${t}" must not name a third person`);
        else assert.ok(t.includes('{who}'), `${pool}.${kind}: "${t}" does not name the person`);
        assert.ok(!/\{(?!who\}|place\})/.test(t), `unknown placeholder in "${t}"`);
        assert.ok(!/\d/.test(t), `a number in "${t}" — no times, distances or speeds in the title`);
        const filled = t.replace('{who}', 'Vida').replace('{place}', 'Work');
        assert.ok([...filled].length <= 45, `too long for a lock screen: "${filled}"`);
      }
    }
  }
});

test('funText: the person\'s emoji first, "You" for yourself, the same index for everybody', () => {
  const ev = { kind: 'arrive', who: 'Vida', place: 'Home', placeKind: 'home', emoji: '🦊' };
  assert.equal(funText(ev, 0, false), '🦊 Home sweet home! Vida is at Home 🏠');
  assert.equal(funText(ev, 0, true), '🦊 You made it to Home 🎉');
  assert.equal(funText({ ...ev, emoji: '' }, 1, false), 'Vida just rolled into Home 🏠');
  assert.equal(funText({ ...ev, kind: 'leave', place: 'Home' }, 0, false), '🦊 Vida left Home — safe travels 🚗');
  assert.equal(funText({ ...ev, pet: true, who: 'Miley', emoji: '' }, 0, false), 'Miley trotted into Home 🐾');
  assert.equal(poolFor({ kind: 'arrive', place: 'Moon base', placeKind: null }).key, 'default|arrive');
  // Plain wording is still there, unchanged, when no flair is passed.
  const e = { person: 'vida', kind: 'arrive', place_id: 'work', place_name: 'Work', at_ms: 0 };
  assert.equal(alertText(e, 'Vida', 'devon', '5:42 PM').title, 'Vida arrived at Work');
  assert.deepEqual(alertText(e, 'Vida', 'devon', '5:42 PM', { index: 1, placeKind: 'work', emoji: '🐱' }),
    { title: '🐱 Vida has landed at Work ☕', body: '5:42 PM' });
});

test('end to end: the engine uses the place kind, the emoji, a seeded picker, and never repeats a line', async () => {
  const dir = tmp();
  const R = [{ key: 'vida', name: 'Vida', ha_person: 'person.vida', trackers: ['device_tracker.vida_phone'], visible_to: ['admin', 'member'] },
    { key: 'miley', name: 'Miley', trackers: ['device_tracker.collar'], visible_to: ['admin', 'member'] }];
  const people = new People(dir, R.map((p) => ({ ...p })), fakeHa(), () => {});
  const HOME = { lat: 41.5, lon: -93.6 }, GYM = { lat: 41.55, lon: -93.65 }, MID = { lat: 41.525, lon: -93.625 };
  people.upsertPlace({ name: 'Home', lat: HOME.lat, lon: HOME.lon, radius_m: 100, icon: 'home' });
  // Named so the NAME would guess "default": the editor's kind must win.
  people.upsertPlace({ name: 'The Y', lat: GYM.lat, lon: GYM.lon, radius_m: 150, icon: 'gym' });
  const sent = [];
  const clock = { now: 0 };
  const mk = (pick) => new PlaceAlerts({
    dataDir: dir, mode: 'live', tz: 'America/Chicago', cfg: { ...alertConfig(180), cooldownMs: 0 }, people,
    viewers: () => [{ user: 'devon', role: 'admin', surfaceAllowed: true }],
    push: { configured: () => true, sendToUser: async (user, payload) => { sent.push(payload.aps.alert.title); return { sent: 1, failed: 0, pruned: 0, errors: [] }; } },
    log: () => {}, now: () => clock.now, emojiOf: (k) => (k === 'vida' ? '🦊' : ''), pick,
  });
  const alerts = mk(seededPicker(1));
  for (const k of ['vida', 'miley']) for (const pl of ['home', 'the-y']) alerts.setPref('devon', k, people.places().find((q) => q.name === (pl === 'home' ? 'Home' : 'The Y')).id, true, true);
  const fix = (who, at, p) => people.ingest({ person: who, ts_ms: at, lat: p.lat, lon: p.lon, accuracy: 10, source: 'casa:ios' });
  /** One round trip home → gym → home for `who`, every step confirmed. */
  const trip = async (who, T) => {
    for (const [dt, p] of [[0, HOME], [1, MID], [3, MID], [5, GYM], [9, null], [10, MID], [12, MID], [14, HOME], [18, null]]) {
      clock.now = T + dt * MIN;
      if (p) fix(who, clock.now, p);
      await alerts.observe(who);
    }
  };
  const T = Date.now() - 6 * 60 * MIN;
  await trip('vida', T);
  await trip('vida', T + 30 * MIN);
  await trip('miley', T + 60 * MIN);
  assert.ok(sent.length >= 8, `expected two round trips of pushes and a pet's, got ${JSON.stringify(sent)}`);
  const vida = sent.filter((t) => t.includes('Vida'));
  assert.ok(vida.every((t) => t.startsWith('🦊 ')), 'Vida\'s emoji leads every one of her pushes');
  assert.ok(vida.some((t) => /The Y/.test(t) && /💪|🏋️|🏃|✅/.test(t)), `the gym pool was used for "The Y": ${vida}`);
  const miley = sent.filter((t) => t.includes('Miley'));
  assert.ok(miley.length && miley.every((t) => /🐾|🐕/.test(t)), `the pet pool for Miley: ${miley}`);
  // The same (pool) never says the same line twice running.
  const byPool = new Map();
  for (const t of sent) {
    const key = `${t.includes('Miley') ? 'm' : 'v'}|${/Home/.test(t) ? 'h' : 'g'}|${/left|out|wrapped|crushed|walkabout|adventure|headed|off/.test(t) ? 'l' : 'a'}`;
    assert.notEqual(byPool.get(key), t, `"${t}" twice in a row`);
    byPool.set(key, t);
  }
  const first = sent.slice();
  for (const t of first) assert.ok(!/41\.5|93\.6/.test(t), 'no coordinate in a title');
});

// ----------------------------------------------------------------- markup ---

const T0 = Date.UTC(2026, 10, 20, 8, 0, 0);
const P = (o = {}) => ({ key: 'vida', name: 'Vida', is_me: true, kind: 'person', locate: true, place_id: 'home', place_name: 'Home',
  lat: 41.5, lon: -93.6, distance_m: 0, bearing: null, battery: null, battery_state: null, last_ms: T0, since_ms: T0,
  stale: false, gap: false, accuracy: 8, state: 'home', icon: null, ring: null, can_icon: true, ...o });
const FOX = { id: 'fox', emoji: '🦊', label: 'Fox' };

test('marker and row: the emoji replaces the initials, and every state still shows', () => {
  const st = { people: [], now: T0 };
  const plain = MV.pinHtml(P(), '200 85%', 'V', T0, st);
  assert.ok(plain.includes('<b>V</b>') && !plain.includes(' emo'), 'no icon: initials, exactly as before');
  const pin = MV.pinHtml(P({ icon: FOX }), '200 85%', 'V', T0, st);
  assert.ok(pin.includes('🦊') && pin.includes('people-mk emo') && !pin.includes('<b>V</b>'));
  const stale = MV.pinHtml(P({ icon: FOX, stale: true, last_ms: T0 - 5 * 3_600_000 }), '200 85%', 'V', T0, st);
  assert.ok(stale.includes('background:transparent') && / old/.test(stale), 'not recent is still hollow');
  assert.ok(stale.includes('5h ago'), 'and still says how old');
  const sel = MV.pinHtml(P({ icon: FOX }), '200 85%', 'V', T0, { ...st, key: 'vida' });
  assert.ok(/ sel/.test(sel));
  const pet = MV.pinHtml(P({ kind: 'tracker', icon: { id: 'dog', emoji: '🐶', label: 'Dog' } }), '150 52%', 'M', T0, st);
  assert.ok(pet.includes('people-mk pet') && pet.includes('🐶'), 'a tracker keeps its shape');
  const moving = MV.pinHtml(P({ icon: FOX, place_id: null, place_name: null, speed_mps: 24.6, speed_src: 'reported' }), '200 85%', 'V', T0, st);
  assert.ok(/55 mph · now/.test(moving) && moving.includes('map-cuff go'), `moving: the speed is under the pin: ${moving}`);
  const row = MV.memberRow(P({ icon: FOX }), '200 85%', 'V', T0, { people: [] });
  assert.ok(row.includes('people-av emo') && row.includes('🦊'));
  assert.equal(MV.hueOf(P({ ring: { key: 'pink', hue: '322 60%' } }), 0), '322 60%', 'a chosen ring wins');
  assert.equal(MV.hueOf(P(), 1), MV.peopleHue(1), 'no ring: the positional hue, as before');
});

test('person card: "My icon" on yours, "Change icon" for an admin, nothing otherwise', () => {
  const st = { people: [], now: T0 };
  assert.ok(MV.personActsHtml(P({ is_me: true }), st, false).includes('My icon'));
  assert.ok(MV.personActsHtml(P({ is_me: false, can_icon: true }), st, false).includes('Change icon'));
  assert.ok(!/data-map-iconfor/.test(MV.personActsHtml(P({ is_me: false, can_icon: false }), st, false)));
  assert.ok(MV.mapShellHtml().includes('data-map-myicon'), 'the corner button exists (shown by paint for whoever may use it)');
  assert.ok(MV.placesSheetHtml({ places: [], meIcon: '🦊' }).includes('My map icon'));
  assert.ok(!MV.placesSheetHtml({ places: [], meIcon: null }).includes('My map icon'));
});

test('chooser: every icon, the current one picked, filters by search and category, preview inside', () => {
  const cat = catalog();
  const html = MI.iconSheetHtml({ person: P(), self: true, catalog: cat, draft: { icon: 'fox', ring: 'pink' }, preview: '<i id="pv"></i>' });
  assert.equal((html.match(/data-mi-icon=/g) || []).length, cat.icons.length);
  assert.ok(/class="mi-ic on" data-mi-icon="fox"/.test(html));
  assert.ok(/class="mi-ring on" data-mi-ring="pink"/.test(html));
  assert.ok(html.includes('Your map icon') && html.includes('<i id="pv"></i>') && html.includes('Back to initials'));
  assert.ok(MI.iconSheetHtml({ person: P({ name: 'Vida Swartz' }), self: false, catalog: cat, draft: { icon: null, ring: null } }).includes('Vida’s map icon'));
  assert.ok(!MI.iconSheetHtml({ person: P(), self: true, catalog: cat, draft: { icon: null, ring: null } }).includes('Back to initials'));
  assert.deepEqual(MI.filterIcons(cat.icons, 'rock', 'all'), ['rocket']);
  assert.ok(MI.filterIcons(cat.icons, 'pet', 'all').includes('dog'), 'tags are searched');
  assert.ok(MI.filterIcons(cat.icons, '', 'space').every((id) => cat.icons.find((i) => i.id === id).cat === 'space'));
  assert.equal(MI.filterIcons(cat.icons, 'zzz', 'all').length, 0);
  assert.equal(MI.filterIcons(cat.icons, '', 'all').length, cat.icons.length);
});

test('overlap: people at the same spot fan out side by side; loners stay put', () => {
  const f = MI.fanOffsets([{ key: 'a', x: 100, y: 100 }, { key: 'b', x: 104, y: 98 }, { key: 'c', x: 400, y: 100 }, { key: 'd', x: 102, y: 101 }]);
  assert.deepEqual(f.get('c'), { dx: 0, n: 1 });
  assert.deepEqual(['a', 'b', 'd'].map((k) => f.get(k)), [{ dx: -36, n: 3 }, { dx: 0, n: 3 }, { dx: 36, n: 3 }]);
  const two = MI.fanOffsets([{ key: 'a', x: 0, y: 0 }, { key: 'b', x: 0, y: 0 }]);
  assert.deepEqual([two.get('a').dx, two.get('b').dx], [-18, 18]);
  assert.equal(MI.fanOffsets([]).size, 0);
});

test('a fanned pin carries the short age, so side-by-side cuffs do not collide', () => {
  assert.deepEqual(['now', '4 min ago', '5h ago', 'Yesterday', '3 days ago'].map(MI.shortAgo), ['now', '4m', '5h', '1d', '3d']);
  const st = { people: [], now: T0 };
  const p = P({ icon: FOX, last_ms: T0 - 4 * MIN });
  assert.ok(MV.pinHtml(p, '200 85%', 'V', T0, st).includes('>4 min ago<'));
  const tight = MV.pinHtml(p, '200 85%', 'V', T0, st, true);
  assert.ok(tight.includes('>4m<') && tight.includes('title="4 min ago"'), tight);
});
