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

const { ICONS, ICON_CATS, RINGS, SUGGESTED, PersonIcons, catalog, iconDef, mayEditIcon } = await import('../dist/person-icons.js');
import { readFileSync } from 'node:fs';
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
  assert.deepEqual(Object.keys(catalog()).sort(), ['cats', 'icons', 'rings', 'suggest']);
  assert.equal(iconDef('nope'), null);
  assert.equal(iconDef('fox').emoji, '🦊');
});

test('suggested: every id is real, no repeats; a pet gets dogs first, a person a mix', () => {
  for (const [k, list] of Object.entries(SUGGESTED)) {
    assert.ok(list.length >= 16, `${k} suggestions are thin`);
    assert.equal(new Set(list).size, list.length, `${k} repeats an id`);
    for (const id of list) assert.ok(iconDef(id), `${k} suggests unknown ${id}`);
  }
  assert.deepEqual(SUGGESTED.pet.slice(0, 4), ['dog', 'hound', 'poodle', 'guidedog']);
  assert.ok(SUGGESTED.pet.slice(0, 14).every((id) => iconDef(id).cat === 'animals'), 'pets: animals first');
  const cats = new Set(SUGGESTED.person.map((id) => iconDef(id).cat));
  assert.ok(cats.size >= 5, `a person's suggestions are a mix, got ${[...cats]}`);
  assert.deepEqual(catalog().suggest, SUGGESTED);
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
  assert.equal(mayEditIcon({ user: 'devon', role: 'admin' }, 'miley'), true, 'an admin may set the dog\'s, who has no login');
  assert.equal(mayEditIcon({ user: 'vida', role: 'member' }, 'miley'), false, 'a member may not');
});

// -------------------------------------------------------------------- API ---

const ROSTER = [
  { key: 'devon', name: 'Devon', ha_person: 'person.devon', trackers: ['device_tracker.devon_phone'], visible_to: ['admin', 'member'] },
  { key: 'vida', name: 'Vida', ha_person: 'person.vida', trackers: ['device_tracker.vida_phone'], visible_to: ['admin', 'member'] },
  // The dog's collar: a tracker with no person entity and no login of its own.
  { key: 'miley', name: 'Miley', trackers: ['device_tracker.collar'], visible_to: ['admin', 'member'] },
  // Visible to admins only: a member must not learn it exists, icon or not.
  { key: 'secret', name: 'Secret', ha_person: 'person.secret', trackers: ['device_tracker.secret'], visible_to: ['admin'] },
];

async function harness() {
  const dir = tmp();
  const people = new People(dir, ROSTER.map((p) => ({ ...p })), fakeHa(), () => {});
  const t = Date.now() - MIN;
  for (const [i, k] of ['devon', 'vida', 'miley', 'secret'].entries()) people.ingest({ person: k, ts_ms: t + i, lat: 41.5 + i * 0.01, lon: -93.6, accuracy: 10, source: 'casa:ios' });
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

test('API: an admin sets the dog\'s icon (a collar, no login) and Vida\'s; a member only her own; audited', async () => {
  const h = await harness();
  const put = (key, who, role, payload) => h.app.inject({ method: 'PUT', url: `/api/v1/people/${key}/icon`, headers: h.as(who, role), payload });
  const rows = async (who, role) => (await h.app.inject({ method: 'GET', url: '/api/v1/people', headers: h.as(who, role) })).json().people;
  const asDevon = await rows('devon', 'admin');
  const miley = asDevon.find((p) => p.key === 'miley');
  assert.equal(miley.kind, 'tracker', 'the fixture really is a collar');
  assert.equal(miley.can_icon, true, 'the admin is offered the dog\'s icon');
  assert.equal(miley.can_pause, false, 'while pausing a collar is still not a thing');
  let r = await put('miley', 'devon', 'admin', { icon: 'hound', ring: 'amber' });
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual(r.json(), { key: 'miley', icon: { id: 'hound', emoji: '🐕', label: 'Hound' }, ring: { key: 'amber', hue: '42 92%' } });
  r = await put('vida', 'devon', 'admin', { icon: 'unicorn' });
  assert.equal(r.statusCode, 200);
  // As Vida: she sees the dog's new icon, may not change it, and may change her own.
  const asVida = await rows('vida', 'member');
  assert.equal(asVida.find((p) => p.key === 'miley').icon.emoji, '🐕');
  assert.equal(asVida.find((p) => p.key === 'miley').can_icon, false);
  assert.deepEqual(asVida.filter((p) => p.can_icon).map((p) => p.key), ['vida'], 'a member may set only her own');
  r = await put('miley', 'vida', 'member', { icon: 'cat' });
  assert.equal(r.statusCode, 403);
  assert.match(r.json().reason, /only that person or an admin/);
  assert.equal(h.icons.of('miley').icon.id, 'hound', 'and nothing was written');
  r = await put('vida', 'vida', 'member', { icon: 'fox' });
  assert.equal(r.statusCode, 200);
  r = await put('secret', 'devon', 'admin', { icon: 'cat' });
  assert.equal(r.statusCode, 200, 'an admin-only person is still an admin\'s to set');
  r = await put('secret', 'vida', 'member', { icon: 'cat' });
  assert.equal(r.statusCode, 404);
  const writes = h.audited.filter((e) => e.method === 'PUT /api/v1/people/:key/icon');
  assert.deepEqual(writes.map((e) => [e.user, e.role, e.target, e.params.icon]),
    [['devon', 'admin', 'miley', 'hound'], ['devon', 'admin', 'vida', 'unicorn'], ['vida', 'member', 'vida', 'fox'], ['devon', 'admin', 'secret', 'cat']]);
  assert.ok(writes.every((e) => e.decision === 'allow'));
});

test('API: the accent (stored as ring) survives a body that does not mention it; explicit null clears it', async () => {
  const h = await harness();
  const put = (payload) => h.app.inject({ method: 'PUT', url: '/api/v1/people/miley/icon', headers: h.as('devon', 'admin'), payload });
  await put({ icon: 'dog', ring: 'coral' });
  let r = await put({ icon: null });
  assert.deepEqual(r.json(), { key: 'miley', icon: null, ring: { key: 'coral', hue: '8 82%' } }, 'Remove icon keeps the accent');
  r = await put({ icon: 'paw' });
  assert.equal(r.json().ring.key, 'coral', 'an older client that sends only the icon keeps it too');
  r = await put({ icon: 'paw', ring: null });
  assert.equal(r.json().ring, null);
  r = await put({ icon: null, ring: null });
  assert.deepEqual(h.icons.of('miley'), { icon: null, ring: null }, 'both null still clears the row');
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
  assert.equal(funText({ ...ev, place: '', emoji: '' }, 0, false), 'Vida arrived 👋', 'no place name: plain "arrived"');
  assert.equal(funText({ ...ev, kind: 'leave', place: '', emoji: '' }, 0, true), 'You left 🚗');
  assert.equal(funText({ ...ev, place: 'Wolffs', placeKind: 'family', emoji: '' }, 1, false), 'Vida arrived at Wolffs 👋', '"dropped in" is gone');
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

/** Every inline style and class on the marker element itself. */
const markOf = (html) => {
  const m = /<i class="(people-mk[^"]*)" style="([^"]*)">/.exec(html);
  assert.ok(m, `no marker in ${html}`);
  return { cls: m[1].split(' '), style: m[2] };
};

test('marker: the glyph floats — no disc, no ring, no pin body — and every state is the glyph\'s', () => {
  const st = { people: [], now: T0 };
  const plain = MV.pinHtml(P(), '200 85%', 'V', T0, st);
  assert.ok(plain.includes('<b class="ini">V</b>'), 'no icon: the initials');
  const pin = MV.pinHtml(P({ icon: FOX }), '200 85%', 'V', T0, st);
  assert.ok(pin.includes('🦊') && markOf(pin).cls.includes('emo') && !pin.includes('class="ini"'));
  for (const html of [plain, pin]) {
    const { style } = markOf(html);
    assert.equal(style, '--h:200 85%', `only the accent rides inline, no background or ring: ${style}`);
    assert.ok(!/background|box-shadow|border/.test(html.split('<s ')[0]), 'nothing paints a shape round the glyph');
  }
  // The label: accent dot, first name, age.
  assert.match(pin, /<s class="map-cuff" style="--h:200 85%" title="now"><i class="mk-dot"><\/i><b>Vida<\/b><span class="mk-age">now<\/span><\/s>/);
  const stale = MV.pinHtml(P({ icon: FOX, stale: true, last_ms: T0 - 5 * 3_600_000 }), '200 85%', 'V', T0, st);
  assert.ok(markOf(stale).cls.includes('old'), 'old is a class on the glyph (grey, faded)');
  assert.ok(stale.includes('5h ago'), 'and the label still says how old');
  const sel = MV.pinHtml(P({ icon: FOX }), '200 85%', 'V', T0, { ...st, key: 'vida' });
  assert.ok(markOf(sel).cls.includes('sel'));
  const pet = MV.pinHtml(P({ kind: 'tracker', name: 'Miley', icon: { id: 'dog', emoji: '🐶', label: 'Dog' } }), '150 52%', 'M', T0, st);
  assert.ok(markOf(pet).cls.includes('pet') && pet.includes('<em class="mk-badge pet" aria-hidden="true">🐾</em>'), 'a pet wears a paw');
  const paw = MV.pinHtml(P({ kind: 'tracker', icon: { id: 'paw', emoji: '🐾', label: 'Paw prints' } }), '150 52%', 'M', T0, st);
  assert.equal((paw.match(/🐾/g) || []).length, 1, 'no paw badge on a paw');
  const paused = MV.pinHtml(P({ icon: FOX, paused: { since_ms: T0, until_ms: null } }), '200 85%', 'V', T0, st);
  assert.ok(markOf(paused).cls.includes('paused') && paused.includes('mk-badge pause') && /map-cuff paused/.test(paused));
  const moving = MV.pinHtml(P({ icon: FOX, place_id: null, place_name: null, speed_mps: 24.6, speed_src: 'reported' }), '200 85%', 'V', T0, st);
  assert.ok(/55 mph · now/.test(moving) && moving.includes('map-cuff go'), `moving: the speed is in the label: ${moving}`);
  const row = MV.memberRow(P({ icon: FOX }), '200 85%', 'V', T0, { people: [] });
  assert.ok(row.includes('people-av emo') && row.includes('🦊'));
  assert.equal(MV.hueOf(P({ ring: { key: 'pink', hue: '322 60%' } }), 0), '322 60%', 'a chosen accent wins');
  assert.equal(MV.hueOf(P(), 1), MV.peopleHue(1), 'no accent: the positional hue, as before');
});

test('marker CSS: nothing draws a circle round a person; 44 px tap box; reduced motion respected', () => {
  const css = readFileSync(join(root, 'web/assets/styles.css'), 'utf8');
  const rules = [...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({ sel: m[1].trim(), body: m[2] }));
  /* A PHOTO is the one exception (src/avatars.ts): a face has to be clipped
     to a circle, and its ring in the accent is what tells two faces apart
     at 36 px. It is the glyph, not a disc behind one. */
  const mk = rules.filter((r) => /\.people-mk\b/.test(r.sel) && !/::after/.test(r.sel) && !/\bpho\b/.test(r.sel));
  assert.ok(mk.length >= 6, 'the marker rules are where this test looks');
  for (const r of mk) {
    assert.ok(!/border-radius|background|box-shadow|border:/.test(r.body), `${r.sel} paints a shape: ${r.body}`);
  }
  const pho = rules.find((r) => r.sel === '.people-mk b.pho');
  assert.match(pho.body, /border-radius:50%/);
  assert.match(pho.body, /border:3px solid hsl\(var\(--h/, 'the photo\'s ring is the person\'s accent');
  const base = rules.find((r) => r.sel === '.people-mk');
  assert.match(base.body, /width:44px;height:44px/);
  // The ground shadow is a soft blur that fades out, not a filled disc.
  const ground = rules.find((r) => r.sel === '.people-mk::after');
  assert.match(ground.body, /radial-gradient\(closest-side,rgba\(0,0,0,\.5\),rgba\(0,0,0,0\)\)/);
  assert.match(css, /prefers-reduced-motion: reduce\)\{\s*\.people-mk\{transition:none\}/);
  const fun = readFileSync(join(root, 'web/assets/fun.css'), 'utf8');
  assert.match(fun, /\.people-mk\.fun-drive\{animation:fun-drive/, 'driving still wobbles the marker');
  assert.match(css, /\.people-mk\.sel\{scale:[\d.]+;translate:/, 'the lift is scale/translate, so it composes with the wobble');
  // The place editor's pin is not a person and keeps its own pin body.
  assert.ok(rules.some((r) => r.sel === '.place-mk' && /border-radius:50%/.test(r.body)));
});

test('person card: "Change icon" on everyone the server says you may — Vida, the dog — and nowhere else', () => {
  const st = { people: [], now: T0 };
  assert.ok(MV.personActsHtml(P({ is_me: true }), st, false).includes('Change icon'));
  assert.ok(MV.personActsHtml(P({ is_me: false, can_icon: true }), st, false).includes('data-map-iconfor="vida"'));
  const dog = MV.personActsHtml(P({ key: 'miley', name: 'Miley', kind: 'tracker', is_me: false, can_icon: true, can_pause: false }), st, false);
  assert.ok(dog.includes('data-map-iconfor="miley"') && dog.includes('🐾'), dog);
  assert.ok(!/data-map-iconfor/.test(MV.personActsHtml(P({ is_me: false, can_icon: false }), st, false)));
  assert.ok(MV.mapShellHtml().includes('data-map-myicon'), 'the corner button exists (shown by paint for whoever may use it)');
  assert.ok(MV.placesSheetHtml({ places: [], meIcon: '🦊' }).includes('My map icon'));
  assert.ok(!MV.placesSheetHtml({ places: [], meIcon: null }).includes('My map icon'));
});

test('People & icons: the admin\'s list of everybody they may set, in Map settings', () => {
  const list = [{ key: 'devon', name: 'Devon', emoji: '🦊', pet: false, me: true },
    { key: 'vida', name: 'Vida', emoji: null, pet: false, me: false },
    { key: 'miley', name: 'Miley', emoji: null, pet: true, me: false }];
  const html = MV.placesSheetHtml({ places: [], meIcon: '🦊', iconPeople: list });
  assert.ok(html.includes('People &amp; icons'));
  assert.deepEqual([...html.matchAll(/data-map-iconfor="([^"]+)"/g)].map((m) => m[1]), ['devon', 'vida', 'miley']);
  assert.ok(!html.includes('My map icon'), 'the list replaces the single row');
  assert.ok(/Miley<s class="map-you">pet<\/s>/.test(html) && html.includes('🐾'));
  assert.equal(MV.iconPeopleHtml([list[0]]), '', 'only yourself: no list, the single row stands');
  assert.equal(MV.iconPeopleHtml([]), '');
});

const PEOPLE3 = [{ key: 'devon', name: 'Devon Swartz', glyph: '<b class="emo">🦊</b>', pet: false },
  { key: 'vida', name: 'Vida', glyph: '<b class="ini">V</b>', pet: false },
  { key: 'miley', name: 'Miley', glyph: '<b class="ini">M</b>', pet: true }];

test('chooser: header / scrolling body / sticky footer; title, preview, search, tabs, grid, actions', () => {
  const cat = catalog();
  const html = MI.iconSheetHtml({ person: P(), people: [], catalog: cat, draft: { icon: 'fox', ring: 'pink' }, preview: '<i id="pv"></i>', stored: true });
  const order = ['class="mi-head"', 'id="mi-title"', 'id="mi-preview"', 'id="mi-q"', 'id="mi-chips"', 'class="mi-body"', 'id="mi-grid"',
    'class="mi-accent"', 'class="mi-foot"', 'data-mi-reset', 'data-map-cancel', 'data-mi-save'];
  const at = order.map((k) => html.indexOf(k));
  assert.ok(at.every((x) => x >= 0), `missing: ${order.filter((k, i) => at[i] < 0)}`);
  assert.deepEqual([...at].sort((a, b) => a - b), at, 'in that order: Save is in the footer, outside the scrolling body');
  assert.ok(html.includes('role="dialog"') && html.includes('aria-modal="true"') && html.includes('aria-labelledby="mi-title"'));
  assert.ok(html.includes('>Icon for Vida<'));
  assert.ok(html.includes('<i id="pv"></i>'));
  assert.ok(html.includes('Remove icon (use initials)') && !/data-mi-reset="1" type="button" disabled/.test(html));
  assert.ok(!html.includes('mi-who'), 'one person: no switcher');
  // Suggested is the first tab and the default; Recent only when there are any.
  const tabs = [...html.matchAll(/data-mi-cat="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(tabs.slice(0, 2), ['suggested', 'all']);
  assert.ok(/mi-chip on" data-mi-cat="suggested"/.test(html));
  const grid = [...html.matchAll(/data-mi-icon="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(grid, SUGGESTED.person, 'a person opens on the mixed suggestions, in order');
  assert.ok(/class="mi-ic on" data-mi-icon="fox"[^>]*aria-selected="true" tabindex="0"/.test(html), 'the current one is picked and focusable');
  assert.ok(/class="mi-ring on" data-mi-ring="pink"/.test(html));
  const none = MI.iconSheetHtml({ person: P(), catalog: cat, draft: { icon: null, ring: null }, stored: false, recent: ['rocket'] });
  assert.ok(/data-mi-reset="1" type="button" disabled/.test(none), 'nothing stored: Remove is present but disabled (no layout jump)');
  assert.deepEqual([...none.matchAll(/data-mi-cat="([^"]+)"/g)].map((m) => m[1]).slice(0, 3), ['suggested', 'recent', 'all']);
});

test('chooser for the dog: animals first, dogs leading; the person switcher lists everyone editable', () => {
  const cat = catalog();
  const html = MI.iconSheetHtml({ person: P({ key: 'miley', name: 'Miley', kind: 'tracker' }), people: PEOPLE3, catalog: cat, draft: { icon: null, ring: null } });
  assert.ok(html.includes('>Icon for Miley<') && html.includes('Pets get animals first'));
  const grid = [...html.matchAll(/data-mi-icon="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(grid.slice(0, 4), ['dog', 'hound', 'poodle', 'guidedog']);
  assert.ok(/tabindex="0"[^>]*>🐶</.test(html), 'with nothing picked, the first cell takes focus');
  const who = [...html.matchAll(/data-mi-person="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(who, ['devon', 'vida', 'miley']);
  assert.ok(/mi-whob on" data-mi-person="miley"[^>]*aria-selected="true"/.test(html));
  assert.ok(html.indexOf('class="mi-who"') < html.indexOf('id="mi-title"'), 'the switcher is at the top');
  // An older server without `suggest`: animals still first for a pet.
  const old = { ...cat, suggest: undefined };
  assert.equal(cat.icons.find((i) => i.id === MI.suggestedIds(old, true)[0]).cat, 'animals');
  assert.equal(cat.icons.find((i) => i.id === MI.suggestedIds(old, false)[0]).cat, 'faces');
});

test('chooser filtering: search spans everything whatever the tab; tabs, recents; grid keys', () => {
  const cat = catalog();
  const lists = { suggested: ['dog', 'cat'], recent: ['rocket', 'gone-icon', 'fox'] };
  assert.deepEqual(MI.filterIcons(cat.icons, 'rock', 'suggested', lists), ['rocket'], 'search ignores the tab');
  assert.ok(MI.filterIcons(cat.icons, 'pet', 'all').includes('dog'), 'tags are searched');
  assert.ok(MI.filterIcons(cat.icons, 'dog', 'all').includes('poodle'));
  assert.deepEqual(MI.filterIcons(cat.icons, '', 'suggested', lists), ['dog', 'cat']);
  assert.deepEqual(MI.filterIcons(cat.icons, '', 'recent', lists), ['rocket', 'fox'], 'a retired id in recents is skipped');
  assert.ok(MI.filterIcons(cat.icons, '', 'space').every((id) => cat.icons.find((i) => i.id === id).cat === 'space'));
  assert.equal(MI.filterIcons(cat.icons, 'zzz', 'all').length, 0);
  assert.equal(MI.filterIcons(cat.icons, '', 'all').length, cat.icons.length);
  // Recents: newest first, deduplicated, capped, and a broken store is harmless.
  const mem = new Map();
  const store = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v) };
  MI.pushRecent('fox', store); MI.pushRecent('dog', store); MI.pushRecent('fox', store);
  assert.deepEqual(MI.loadRecent(store), ['fox', 'dog']);
  for (let i = 0; i < 30; i++) MI.pushRecent(`x${i}`, store);
  assert.equal(MI.loadRecent(store).length, 16);
  assert.deepEqual(MI.loadRecent({ getItem: () => '{nope' }), []);
  assert.deepEqual(MI.pushRecent('fox', { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); } }), ['fox']);
  // Arrow keys in a 6-column grid of 20.
  assert.equal(MI.gridMove(0, 'ArrowRight', 6, 20), 1);
  assert.equal(MI.gridMove(0, 'ArrowLeft', 6, 20), 0, 'clamped at the start');
  assert.equal(MI.gridMove(2, 'ArrowDown', 6, 20), 8);
  assert.equal(MI.gridMove(17, 'ArrowDown', 6, 20), 19, 'clamped at the end');
  assert.equal(MI.gridMove(8, 'ArrowUp', 6, 20), 2);
  assert.equal(MI.gridMove(5, 'End', 6, 20), 19);
  assert.equal(MI.gridMove(5, 'Home', 6, 20), 0);
  assert.equal(MI.gridMove(5, 'a', 6, 20), null);
  assert.equal(MI.gridMove(0, 'ArrowRight', 6, 0), null);
});

test('preview: the real marker on a light and a dark tile', () => {
  const html = MI.previewHtml('<i class="people-mk emo">x</i>');
  assert.deepEqual([...html.matchAll(/mi-tile (\w+)/g)].map((m) => m[1]), ['light', 'dark']);
  assert.equal((html.match(/people-mk emo/g) || []).length, 2);
});

test('overlap: people at one spot stay a tight stack at any zoom; genuinely apart people are not moved', () => {
  const f = MI.fanOffsets([{ key: 'a', x: 100, y: 100 }, { key: 'b', x: 104, y: 98 }, { key: 'c', x: 400, y: 100 }, { key: 'd', x: 102, y: 101 }]);
  assert.deepEqual(f.get('c'), { dx: 0, n: 1, rank: 0 });
  assert.deepEqual(['a', 'd', 'b'].map((k) => f.get(k).dx), [-14, 0, 14], 'a 16 px avatar-group step, centred');
  assert.deepEqual(['a', 'd', 'b'].map((k) => f.get(k).rank), [0, 1, 2]);
  const two = MI.fanOffsets([{ key: 'a', x: 0, y: 0 }, { key: 'b', x: 0, y: 0 }]);
  assert.deepEqual([two.get('a').dx, two.get('b').dx], [-8, 8]);
  // Distinct on screen (zoomed in): already 30 px apart, so nothing is added.
  const apart = MI.fanOffsets([{ key: 'a', x: 0, y: 0 }, { key: 'b', x: 30, y: 0 }]);
  assert.deepEqual([apart.get('a').dx, apart.get('b').dx], [0, 0]);
  assert.equal(MI.fanOffsets([]).size, 0);
});

test('a fanned pin carries the short age, so side-by-side cuffs do not collide', () => {
  assert.deepEqual(['now', '4 min ago', '5h ago', 'Yesterday', '3 days ago'].map(MI.shortAgo), ['now', '4m', '5h', '1d', '3d']);
  const st = { people: [], now: T0 };
  const p = P({ icon: FOX, last_ms: T0 - 4 * MIN });
  assert.ok(MV.pinHtml(p, '200 85%', 'V', T0, st).includes('>4 min ago<'));
  const tight = MV.pinHtml(p, '200 85%', 'V', T0, st, true);
  assert.ok(tight.includes('>4m<') && tight.includes('title="4 min ago"') && tight.includes('map-cuff tight'), tight);
});

test('catalog: a large, organised set; every id unique, every category used, new ids resolve, old ids still do', () => {
  const c = catalog();
  assert.ok(c.icons.length >= 200, `big set: ${c.icons.length}`);
  assert.equal(new Set(c.icons.map((i) => i.id)).size, c.icons.length, 'ids are permanent and unique');
  for (const k of c.cats) assert.ok(c.icons.filter((i) => i.cat === k.key).length >= 10, `${k.key} is a real category`);
  for (const id of ['fox', 'unicorn', 'dog', 'rocket', 'servicedog', 'blackcat']) assert.ok(c.icons.some((i) => i.id === id), `old id ${id} kept`);
  // ZWJ sequences and variation selectors survive intact.
  assert.equal(c.icons.find((i) => i.id === 'doctor').emoji, '🧑‍⚕️');
  assert.equal(c.icons.find((i) => i.id === 'flagrainbow').emoji, '🏳️‍🌈');
  assert.equal(iconDef('flagpirate').emoji, '🏴‍☠️');
  assert.equal(iconDef('not-an-icon'), null, 'an unknown id is still initials');
  assert.ok(c.suggest.person.every((id) => c.icons.some((i) => i.id === id)));
});
