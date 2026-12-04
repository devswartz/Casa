/*
 * Photo avatars (src/avatars.ts, the photo routes in src/routes.ts, the photo
 * half of web/assets/map-icons.js, tools/seed-avatars.mjs).
 *
 * NO REAL PHOTO IS EVER USED HERE: the repo is public. Every image is drawn
 * by sharp from an SVG — a framed "portrait" (white page, a dark ring, a
 * cream inside, a face blob, hair breaking out over the top of the ring) and
 * a plain "photo" with no frame.
 *
 *  1. VALIDATION — magic bytes, not Content-Type; HEIC, junk, tiny, huge,
 *     corrupt are refused with a reason.
 *  2. PROCESSING — the art is used as supplied: its outline is found (hair
 *     that overhangs the ring kept, an oval ring not clipped to a circle),
 *     the white page is transparent with no pale fringe, the ring is kept;
 *     both outputs are transparent WebPs of the right size; a plain photo is
 *     centre-cropped and circle-masked.
 *  3. STORE — put/replace/use/remove, files swept, a second connection
 *     (the seed beside the live server) is seen without a restart, unsafe
 *     keys refused.
 *  4. API through the REAL routes — yourself or an admin (the dog's collar
 *     too); a member for another is 403; hidden is 404; no `people` surface is
 *     404; bad bytes 400; JSON 415; serving with private caching + ETag;
 *     the rows carry `photo`; PUT /icon's `photo` flag; audited.
 *  5. MARKUP — a pin/row draws the photo only when on, falls back after a
 *     failure, the chooser's Photo row in each state.
 *  6. SEED — file names map to keys or first names; an unknown name refuses
 *     the whole run.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import sharp from 'sharp';
import Fastify from 'fastify';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
process.env.CASA_POLICY = join(root, 'config', 'policy.example.yaml');
process.env.CASA_LAB = join(root, 'config', 'lab.example.yaml');
process.env.CASA_HOUSE = join(root, 'config', 'critical.example.yaml');
process.env.CASA_HOME = join(root, 'config', 'home.example.yaml');
process.env.CASA_USERS = join(root, 'config', 'users.example.yaml');
process.env.CASA_PEOPLE_PATH = join(root, 'config', 'people.example.yaml');
process.env.CASA_LOCATION_KEEP_DAYS = '0';
process.env.CASA_LOCATION_BACKFILL_DAYS = '0';
process.env.CASA_LOCATION_PUSH_HA = 'false';
process.env.CASA_HA_URL = '';
process.env.CASA_HA_TOKEN = '';

const AV = await import('../dist/avatars.js');
const { Avatars, PhotoRejected, processPhoto, sniffImage, findFrame, MAP_PX, FULL_PX } = AV;
const { PersonIcons } = await import('../dist/person-icons.js');
const { People } = await import('../dist/people.js');
const { registerRoutes } = await import('../dist/routes.js');
const { Audit } = await import('../dist/audit.js');
const { Push } = await import('../dist/push.js');
const { Chat } = await import('../dist/chat.js');
const { DeviceCreds } = await import('../dist/devicecreds.js');
const { loadPolicy } = await import('../dist/config.js');
const MI = await import('../web/assets/map-icons.js');
const MV = await import('../web/assets/map-view.js');
const MIv = await import(`../web/assets/map-icons.js?v=${/map-icons\.js\?v=(\d+)/.exec(readFileSync(join(root, 'web', 'assets', 'map-view.js'), 'utf8'))[1]}`);
const SEED = await import('../tools/seed-avatars.mjs');

const dirs = [];
process.on('exit', () => { for (const d of dirs) { try { rmSync(d, { recursive: true, force: true }); } catch { /* temp */ } } });
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'casa-avatars-')); dirs.push(d); return d; };
const fakeHa = () => ({ states: new Map(), onState: () => () => {}, areaOf: () => null, callService() { throw new Error('no HA service may be called'); } });

/* The framed portrait: 800×800 white page; ring centre (410, 430), outer
   radius 340, 26 px thick, in dark brown; cream inside; a skin-coloured face
   blob; dark "hair" crossing the ring at the top (the outlier the fit must
   drop). */
const RING = { cx: 410, cy: 430, r: 340, t: 26 };
const framedSvg = (o = RING) => `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="800">
  <rect width="800" height="800" fill="#fff"/>
  <circle cx="${o.cx}" cy="${o.cy}" r="${o.r - o.t / 2}" fill="#fbe7d4" stroke="#4b2e1f" stroke-width="${o.t}"/>
  <circle cx="${o.cx}" cy="${o.cy - 60}" r="150" fill="#e0a37c"/>
  <ellipse cx="${o.cx}" cy="${o.cy - o.r + 10}" rx="120" ry="70" fill="#5a3a22"/>
</svg>`;
const framed = (fmt = 'jpeg', o) => sharp(Buffer.from(framedSvg(o)))[fmt]().toBuffer();
/* A plain photo: colour to every edge, no frame. */
const plain = (w = 900, h = 600) => sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">
  <defs><linearGradient id="g"><stop offset="0" stop-color="#2a6"/><stop offset="1" stop-color="#26a"/></linearGradient></defs>
  <rect width="${w}" height="${h}" fill="url(#g)"/><circle cx="${w / 2}" cy="${h / 2}" r="${h / 4}" fill="#e0a37c"/></svg>`)).jpeg().toBuffer();
const rawOf = async (buf) => sharp(buf).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
const px = (r, x, y) => { const i = (y * r.info.width + x) * 4; return [...r.data.subarray(i, i + 4)]; };

// ------------------------------------------------------------ validation ---

test('validation: magic bytes decide, not the Content-Type; junk, HEIC, tiny, huge and corrupt refused', async () => {
  assert.equal(sniffImage(await framed('jpeg')), 'jpeg');
  assert.equal(sniffImage(await framed('png')), 'png');
  assert.equal(sniffImage(await framed('webp')), 'webp');
  const heic = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypheic'), Buffer.alloc(32)]);
  assert.equal(sniffImage(heic), 'heic');
  assert.equal(sniffImage(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')), null, 'an SVG is not accepted (script, external refs)');
  assert.equal(sniffImage(Buffer.from('hi')), null);
  const refuse = async (buf, re) => {
    await assert.rejects(processPhoto(buf), (e) => e instanceof PhotoRejected && re.test(e.message), `expected ${re}`);
  };
  await refuse(Buffer.alloc(0), /no image/);
  await refuse(heic, /HEIC/);
  await refuse(Buffer.from('GIF89a......................'), /not a JPEG, PNG or WebP/);
  await refuse(await sharp({ create: { width: 60, height: 60, channels: 3, background: '#888' } }).jpeg().toBuffer(), /smaller than 96/);
  await refuse(Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 7)]), /could not be read/);
  await refuse(Buffer.concat([await framed('jpeg'), Buffer.alloc(AV.PHOTO_MAX_BYTES)]), /over 12 MB/);
});

// ------------------------------------------------------------ processing ---

test('processing: framed art as supplied — outline found (hair kept), white page transparent, ring kept, no fringe', async () => {
  const out = await processPhoto(await framed('png'));
  const f = out.frame;
  assert.equal(f.kind, 'art');
  /* The outline's box is the ring's, stretched up to the hair that pokes out over it. */
  const top = RING.cy - RING.r + 10 - 70, bottom = RING.cy + RING.r;
  assert.ok(Math.abs(f.side - (bottom - top)) <= 4, `side ${f.side}, expected ~${bottom - top}`);
  assert.ok(Math.abs(f.top - top) <= 4, `top ${f.top}`);
  assert.ok(Math.abs(f.left + f.side / 2 - RING.cx) <= 4, `centred on the ring horizontally (${f.left + f.side / 2})`);
  const at = (r, size, sx, sy) => px(r, Math.round(((sx - f.left) / f.side) * size), Math.round(((sy - f.top) / f.side) * size));
  for (const [name, buf, size] of [['map', out.map, MAP_PX], ['full', out.full, FULL_PX]]) {
    const m = await sharp(buf).metadata();
    assert.equal(m.format, 'webp', name);
    assert.equal(m.width, size); assert.equal(m.height, size);
    assert.ok(m.hasAlpha, `${name}: transparent outside the art`);
    const r = await rawOf(buf);
    assert.equal(px(r, 1, 1)[3], 0, `${name}: the page corner is transparent`);
    assert.equal(px(r, size - 2, size - 2)[3], 0, `${name}: so is the far corner`);
    assert.equal(at(r, size, RING.cx, RING.cy)[3], 255, `${name}: the centre is opaque`);
    /* The ring is KEPT: on the ring's middle, left of centre, dark brown, opaque. */
    const [R, G, B, A] = at(r, size, RING.cx - (RING.r - RING.t / 2), RING.cy);
    assert.equal(A, 255, `${name}: the ring is opaque`);
    assert.ok(R < 110 && G < 80 && B < 70, `${name}: the ring is still brown (${R},${G},${B})`);
    /* The hair over the top of the ring is kept (a disc mask would cut it). */
    const hair = at(r, size, RING.cx, RING.cy - RING.r - 20);
    assert.equal(hair[3], 255, `${name}: hair outside the ring is kept`);
    assert.ok(Math.abs(hair[0] - 0x5a) < 30, `${name}: and it is hair-coloured (${hair})`);
    /* No pale fringe: every visible pixel is art, never page-white mixed in. */
    let fringe = 0;
    for (let i = 0; i < r.data.length; i += 4) if (r.data[i + 3] >= 128 && Math.min(r.data[i], r.data[i + 1], r.data[i + 2]) > 235) fringe++;
    assert.equal(fringe, 0, `${name}: no white pixels left`);
    /* Outside the ring (not under the hair), beside it: transparent. */
    assert.equal(at(r, size, RING.cx - RING.r + 8, RING.cy - RING.r + 8)[3], 0, `${name}: the page between ring and corner is gone`);
  }
  assert.ok(out.map.length < 14_000, `the map version is small (${out.map.length} B)`);
});

test('processing: an oval ring keeps its shape (not clipped to a circle); a page-white pocket walled off by hair is cleared', async () => {
  /* Wider than tall, with a thin hair loop above it enclosing a pocket of page. */
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="900" height="800"><rect width="900" height="800" fill="#fff"/>
    <ellipse cx="450" cy="420" rx="390" ry="330" fill="#fbe7d4" stroke="#4b2e1f" stroke-width="24"/>
    <path d="M300 130 C 330 20, 560 20, 600 130" fill="none" stroke="#5a3a22" stroke-width="5"/>
    <ellipse cx="450" cy="420" rx="120" ry="150" fill="#e0a37c"/></svg>`;
  const out = await processPhoto(await sharp(Buffer.from(svg)).png().toBuffer());
  assert.equal(out.frame.kind, 'art');
  const r = await rawOf(out.full), n = FULL_PX;
  const f = out.frame;
  const at = (sx, sy) => px(r, Math.round(((sx - f.left) / f.side) * n), Math.round(((sy - f.top) / f.side) * n));
  assert.equal(at(450 - 385, 420)[3], 255, 'the oval\'s far left edge (outside any inscribed circle) is kept');
  assert.equal(at(450 + 385, 420)[3], 255, 'and the right');
  assert.equal(at(450, 70)[3], 0, 'the pocket under the hair loop is page, so transparent');
  assert.equal(px(r, 1, 1)[3], 0);
});

test('processing: a plain photo is centre-cropped to a circle; findFrame is pure and falls back', async () => {
  const out = await processPhoto(await plain());
  assert.equal(out.frame.kind, 'centre');
  assert.equal(out.frame.side, 600, 'the centre square');
  assert.equal(out.frame.left, 150);
  assert.equal((await sharp(out.map).metadata()).width, MAP_PX);
  const r = await rawOf(out.map);
  assert.equal(px(r, 1, 1)[3], 0, 'circle mask: the corner is transparent');
  assert.equal(px(r, MAP_PX >> 1, MAP_PX >> 1)[3], 255);
  // An all-white page has no art: centre, never a made-up shape.
  const white = Buffer.alloc(200 * 200 * 3, 255);
  assert.equal(findFrame(white, 200, 200).kind, 'centre');
});

// ----------------------------------------------------------------- store ---

test('store: put, replace (old files swept), use, remove; a second connection is seen at once; unsafe keys refused', async () => {
  const dir = tmp();
  let t = 1000;
  const s = new Avatars(dir, () => t);
  assert.equal(s.meta('vida'), null);
  assert.equal(s.row('vida'), null);
  const a = await s.put('vida', await framed(), 'vida');
  assert.deepEqual(a.meta, { v: 1000, on: true }, 'uploading a photo chooses it');
  assert.deepEqual(s.row('vida'), { v: 1000, on: true, map: '/api/v1/people/vida/photo?size=map&v=1000', full: '/api/v1/people/vida/photo?size=full&v=1000' });
  assert.deepEqual(readdirSync(join(dir, 'avatars')).sort(), ['vida.1000.full.webp', 'vida.1000.map.webp']);
  const b = await s.put('vida', await plain(), 'devon');   // same ms: still a new version
  assert.equal(b.meta.v, 1001);
  assert.deepEqual(readdirSync(join(dir, 'avatars')).sort(), ['vida.1001.full.webp', 'vida.1001.map.webp'], 'the old version is gone');
  assert.equal((await sharp(s.read('vida', 'map').bytes).metadata()).width, MAP_PX);
  t = 2000;
  assert.deepEqual(s.use('vida', false, 'vida'), { v: 1001, on: false });
  assert.equal(s.use('nobody', true, 'x'), null, 'no photo, nothing to switch on');
  // The seed runs beside the live server: its write must show without a restart.
  const other = new Avatars(dir, () => 5000);
  await other.put('miley', await framed(), 'seed');
  other.close();
  assert.deepEqual(s.meta('miley'), { v: 5000, on: true }, 'seen through data_version');
  // A key that is a prefix of another's must not sweep it.
  await s.put('vida.jr', await framed(), 'x').catch(() => {});
  assert.equal(s.remove('vida'), true);
  assert.equal(s.remove('vida'), false);
  assert.equal(s.read('vida', 'map'), null);
  assert.ok(!readdirSync(join(dir, 'avatars')).some((f) => /^vida\.\d/.test(f)));
  assert.ok(readdirSync(join(dir, 'avatars')).some((f) => f.startsWith('vida.jr.')), 'vida.jr kept its files');
  await assert.rejects(s.put('../etc', await framed(), 'x'), PhotoRejected);
  await assert.rejects(s.put('.hidden', await framed(), 'x'), PhotoRejected);
  s.close();
});

// ------------------------------------------------------------------- API ---

const ROSTER = [
  { key: 'devon', name: 'Devon', ha_person: 'person.devon', trackers: ['device_tracker.devon_phone'], visible_to: ['admin', 'member'] },
  { key: 'vida', name: 'Vida', ha_person: 'person.vida', trackers: ['device_tracker.vida_phone'], visible_to: ['admin', 'member'] },
  { key: 'miley', name: 'Miley', trackers: ['device_tracker.collar'], visible_to: ['admin', 'member'] },
  { key: 'secret', name: 'Secret', ha_person: 'person.secret', trackers: ['device_tracker.secret'], visible_to: ['admin'] },
];

async function harness() {
  const dir = tmp();
  const people = new People(dir, ROSTER.map((p) => ({ ...p })), fakeHa(), () => {});
  const t = Date.now() - 60_000;
  for (const [i, k] of ['devon', 'vida', 'miley', 'secret'].entries()) people.ingest({ person: k, ts_ms: t + i, lat: 41.5 + i * 0.01, lon: -93.6, accuracy: 10, source: 'casa:ios' });
  const icons = new PersonIcons(dir);
  const avatars = new Avatars(dir);
  const audit = new Audit(dir);
  const audited = [];
  const realLog = audit.log.bind(audit);
  audit.log = (e) => { audited.push(e); return realLog(e); };
  const app = Fastify();
  app.addHook('preHandler', async (req) => {
    const user = String(req.headers['x-test-user'] ?? 'devon');
    req.principal = { sub: `sub-${user}`, user, role: String(req.headers['x-test-role'] ?? 'admin'), device: null, stepUpAt: Math.floor(Date.now() / 1000), amr: [], via: 'oidc' };
  });
  registerRoutes(app, { policy: loadPolicy(), audit, ha: fakeHa(), push: new Push(dir), chat: new Chat(dir), people, creds: new DeviceCreds(dir), icons, avatars });
  await app.ready();
  const as = (user, role) => ({ 'x-test-user': user, 'x-test-role': role });
  const upload = async (key, who, role, buf, type = 'image/jpeg', qs = '') => app.inject({ method: 'PUT', url: `/api/v1/people/${key}/photo${qs}`, headers: { ...as(who, role), 'content-type': type }, payload: buf });
  return { app, icons, avatars, audited, as, upload };
}

test('API: yourself or an admin (the collar too); a member for another 403; hidden 404; no surface 404; bad bytes 400; JSON 415; audited', async () => {
  const h = await harness();
  const img = await framed();
  let r = await h.upload('vida', 'vida', 'member', img);
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().photo.on, true);
  assert.match(r.json().photo.map, /^\/api\/v1\/people\/vida\/photo\?size=map&v=\d+$/);
  r = await h.upload('devon', 'vida', 'member', img);
  assert.equal(r.statusCode, 403, 'a member cannot set somebody else\'s');
  assert.equal(h.avatars.meta('devon'), null, 'and nothing was written');
  r = await h.upload('miley', 'vida', 'member', img);
  assert.equal(r.statusCode, 403);
  r = await h.upload('secret', 'vida', 'member', img);
  assert.equal(r.statusCode, 404, 'a person you cannot see does not exist');
  r = await h.upload('vida', 'stranger', 'guest', img);
  assert.equal(r.statusCode, 404, 'no `people` surface, no photos');
  r = await h.upload('miley', 'devon', 'admin', await framed('png'), 'image/png');
  assert.equal(r.statusCode, 200, 'an admin sets the dog\'s, who has no login');
  r = await h.upload('devon', 'devon', 'admin', await plain(), 'image/webp');
  assert.equal(r.statusCode, 200, 'the Content-Type is not trusted; the bytes are a JPEG and that is fine');
  r = await h.upload('devon', 'devon', 'admin', Buffer.from('not an image at all, just text bytes'));
  assert.equal(r.statusCode, 400);
  assert.equal(r.json().error, 'bad_image');
  r = await h.app.inject({ method: 'PUT', url: '/api/v1/people/devon/photo', headers: h.as('devon', 'admin'), payload: { photo: 'x' } });
  assert.equal(r.statusCode, 415);
  r = await h.app.inject({ method: 'DELETE', url: '/api/v1/people/devon/photo', headers: h.as('vida', 'member') });
  assert.equal(r.statusCode, 403);
  r = await h.app.inject({ method: 'DELETE', url: '/api/v1/people/devon/photo', headers: h.as('devon', 'admin') });
  assert.deepEqual(r.json(), { key: 'devon', photo: null, had: true });
  const writes = h.audited.filter((e) => /\/photo$/.test(e.method) && e.decision === 'allow');
  assert.deepEqual(writes.map((e) => [e.method.split(' ')[0], e.user, e.target]),
    [['PUT', 'vida', 'vida'], ['PUT', 'devon', 'miley'], ['PUT', 'devon', 'devon'], ['DELETE', 'devon', 'devon']]);
});

test('API: serving — authed, private, immutable at the current ?v=, revalidated otherwise, ETag 304; hidden 404', async () => {
  const h = await harness();
  const up = (await h.upload('vida', 'vida', 'member', await framed())).json().photo;
  let r = await h.app.inject({ method: 'GET', url: up.map, headers: h.as('devon', 'admin') });
  assert.equal(r.statusCode, 200);
  assert.equal(r.headers['content-type'], 'image/webp');
  assert.equal(r.headers['cache-control'], 'private, max-age=31536000, immutable');
  assert.equal((await sharp(r.rawPayload).metadata()).width, MAP_PX);
  r = await h.app.inject({ method: 'GET', url: up.full, headers: h.as('vida', 'member') });
  assert.equal((await sharp(r.rawPayload).metadata()).width, FULL_PX);
  r = await h.app.inject({ method: 'GET', url: '/api/v1/people/vida/photo?size=map&v=1', headers: h.as('vida', 'member') });
  assert.equal(r.headers['cache-control'], 'private, no-cache', 'a stale ?v= is never cached for good');
  const etag = r.headers.etag;
  r = await h.app.inject({ method: 'GET', url: '/api/v1/people/vida/photo', headers: { ...h.as('vida', 'member'), 'if-none-match': etag } });
  assert.equal(r.statusCode, 304);
  r = await h.app.inject({ method: 'GET', url: '/api/v1/people/vida/photo?size=huge', headers: h.as('vida', 'member') });
  assert.equal(r.statusCode, 400);
  r = await h.app.inject({ method: 'GET', url: '/api/v1/people/devon/photo', headers: h.as('vida', 'member') });
  assert.equal(r.statusCode, 404, 'no photo stored');
  await h.upload('secret', 'devon', 'admin', await framed());
  r = await h.app.inject({ method: 'GET', url: '/api/v1/people/secret/photo', headers: h.as('vida', 'member') });
  assert.equal(r.statusCode, 404, 'a hidden person\'s photo does not exist for a member');
  r = await h.app.inject({ method: 'GET', url: up.map, headers: h.as('stranger', 'guest') });
  assert.equal(r.statusCode, 404, 'no `people` surface, no photo');
});

test('API: rows carry `photo`; PUT /icon `photo` switches the map between photo and emoji; Remove icon leaves it', async () => {
  const h = await harness();
  const rows = async () => (await h.app.inject({ method: 'GET', url: '/api/v1/people', headers: h.as('vida', 'member') })).json().people;
  assert.ok((await rows()).every((p) => p.photo === null), 'no photo yet: null on every row');
  await h.upload('vida', 'vida', 'member', await framed());
  assert.equal((await rows()).find((p) => p.key === 'vida').photo.on, true);
  const put = (payload, who = 'vida', role = 'member') => h.app.inject({ method: 'PUT', url: '/api/v1/people/vida/icon', headers: h.as(who, role), payload });
  let r = await put({ icon: 'fox', ring: 'pink', photo: false });
  assert.equal(r.statusCode, 200);
  assert.equal(r.json().photo.on, false, 'the emoji is the map icon again; the photo stays stored');
  assert.equal((await rows()).find((p) => p.key === 'vida').photo.on, false);
  r = await put({ icon: 'fox', ring: 'pink', photo: true });
  assert.equal(r.json().photo.on, true);
  r = await put({ icon: null });
  assert.equal(r.json().photo.on, true, 'Remove icon does not touch the photo');
  assert.equal(r.json().icon, null);
  r = await put({ icon: 'fox', photo: 'yes' });
  assert.equal(r.statusCode, 400);
  r = await h.app.inject({ method: 'PUT', url: '/api/v1/people/devon/icon', headers: h.as('devon', 'admin'), payload: { icon: 'fox', photo: true } });
  assert.equal(r.statusCode, 400, 'no photo stored: cannot switch it on');
  assert.equal(h.icons.of('devon').icon, null, 'and nothing was written');
  const one = (await h.app.inject({ method: 'GET', url: '/api/v1/people/vida', headers: h.as('devon', 'admin') })).json();
  assert.equal(one.photo.on, true, 'the single-person read carries it too');
});

test('API: without an avatar store the rows carry no `photo` and the routes are 404', async () => {
  const dir = tmp();
  const people = new People(dir, ROSTER.map((p) => ({ ...p })), fakeHa(), () => {});
  people.ingest({ person: 'vida', ts_ms: Date.now() - 1000, lat: 41.5, lon: -93.6, accuracy: 10, source: 'casa:ios' });
  const app = Fastify();
  app.addHook('preHandler', async (req) => { req.principal = { sub: 's', user: 'devon', role: 'admin', device: null, stepUpAt: Math.floor(Date.now() / 1000), amr: [], via: 'oidc' }; });
  registerRoutes(app, { policy: loadPolicy(), audit: new Audit(dir), ha: fakeHa(), push: new Push(dir), chat: new Chat(dir), people, creds: new DeviceCreds(dir), icons: new PersonIcons(dir) });
  await app.ready();
  const rows = (await app.inject({ method: 'GET', url: '/api/v1/people' })).json().people;
  assert.ok(rows.every((p) => !('photo' in p)));
  assert.equal((await app.inject({ method: 'GET', url: '/api/v1/people/vida/photo' })).statusCode, 404);
});

// ---------------------------------------------------------------- markup ---

const ROWP = { v: 7, on: true, map: '/api/v1/people/vida/photo?size=map&v=7', full: '/api/v1/people/vida/photo?size=full&v=7' };
const NOW = Date.now();
const vida = (o = {}) => ({ key: 'vida', name: 'Vida Swartz', kind: 'person', lat: 41.5, lon: -93.6, last_ms: NOW - 30_000, stale: false,
  icon: { id: 'fox', emoji: '🦊', label: 'Fox' }, ring: { key: 'pink', hue: '322 60%' }, photo: ROWP, can_icon: true, ...o });

test('markup: the photo only when on; emoji/initials otherwise; a failed photo falls back for good', () => {
  assert.equal(MI.photoOf(vida()), ROWP.map);
  assert.equal(MI.photoOf(vida(), 'full'), ROWP.full);
  assert.equal(MI.photoOf(vida({ photo: { ...ROWP, on: false } })), null);
  assert.equal(MI.photoOf(vida({ photo: null })), null);
  assert.equal(MI.glyphKind(vida()), 'pho');
  assert.match(MI.glyphHtml(vida(), 'VS'), /<b class="pho"><img src="\/api\/v1\/people\/vida\/photo\?size=map&amp;v=7" alt="" [^>]*data-pho="1"><\/b>/);
  assert.match(MI.glyphHtml(vida({ photo: { ...ROWP, on: false } }), 'VS'), /🦊/);
  assert.match(MI.glyphHtml(vida({ photo: null, icon: null }), 'VS'), /class="ini">VS/);
  const pin = MV.pinHtml(vida({ kind: 'tracker' }), '322 60%', 'VS', NOW, {});
  assert.match(pin, /class="people-mk pet [^"]*\bpho\b/);
  assert.match(pin, /style="--h:322 60%"/, 'the ring takes the accent');
  assert.match(pin, /mk-badge pet/, 'the pet badge still shows over a photo');
  assert.match(pin, /Vida/, 'and the label');
  const row = MV.memberRow(vida(), '322 60%', 'VS', NOW, {});
  assert.match(row, /people-av pho"><b class="pho"><img/);
  // A load failure: every later render is the emoji.
  const other = vida({ photo: { ...ROWP, map: '/api/v1/people/vida/photo?size=map&v=8' } });
  assert.equal(MI.photoFailed(other.photo.map), true);
  assert.equal(MI.photoFailed(other.photo.map), false, 'already known');
  assert.equal(MI.glyphKind(other), 'emo');
  /* map-view.js imports map-icons.js with its ?v= stamp — the one instance
     the browser has; mark the failure there too before asking the pin. */
  assert.equal(MIv.photoFailed(other.photo.map), true);
  assert.doesNotMatch(MV.pinHtml(other, '322 60%', 'VS', NOW, {}), /<img/);
});

test('markup: the chooser\'s Photo row — none, stored-and-on, stored-and-off, uploading; first in the body', () => {
  const none = MI.photoRowHtml(vida({ photo: null }), { photo: false });
  assert.match(none, /Add photo<input type="file" accept="image\/\*" data-mi-upload="1" hidden>/);
  assert.doesNotMatch(none, /data-mi-photodel|data-mi-photo="1"/);
  const on = MI.photoRowHtml(vida(), { photo: true });
  assert.match(on, /class="mi-phtile on" data-mi-photo="1"[^>]*aria-pressed="true"/);
  assert.match(on, /On the map/);
  assert.match(on, /Replace<input/);
  assert.match(on, /data-mi-photodel="1"/);
  const off = MI.photoRowHtml(vida(), { photo: false });
  assert.match(off, /aria-pressed="false"/);
  assert.match(off, /Tap it to use it on the map/);
  const busy = MI.photoRowHtml(vida(), { photo: true }, true);
  assert.match(busy, /Uploading…/);
  assert.match(busy, /data-mi-upload="1" hidden disabled/);
  const cat = { cats: [{ key: 'animals', word: 'Animals' }], icons: [{ id: 'fox', emoji: '🦊', label: 'Fox', cat: 'animals', tags: '' }], rings: [], suggest: { pet: ['fox'], person: ['fox'] } };
  const sheet = MI.iconSheetHtml({ person: vida(), people: [], catalog: cat, draft: { icon: 'fox', ring: null, photo: true }, preview: '', q: '', cat: 'suggested', recent: [], stored: true });
  assert.ok(sheet.indexOf('id="mi-photo"') < sheet.indexOf('id="mi-grid"'), 'Photo comes first');
});

// ------------------------------------------------------------------ seed ---

test('seed: names map to keys or first names, case-insensitive; an unknown name refuses everything', () => {
  const people = [{ key: 'devon', name: 'Devon Swartz' }, { key: 'vida', name: 'Vida' }, { key: 'miley', name: 'Miley' }];
  assert.deepEqual(SEED.matchFiles(['Devon.JPG', 'focus.json', 'miley.png', 'vida.webp', 'notes.txt'], people),
    [{ file: 'Devon.JPG', key: 'devon' }, { file: 'miley.png', key: 'miley' }, { file: 'vida.webp', key: 'vida' }]);
  assert.throws(() => SEED.matchFiles(['devon.jpg', 'josh.jpg'], people), /refusing to seed anything[\s\S]*josh\.jpg/);
  assert.throws(() => SEED.matchFiles(['devon.jpg', 'Devon.png'], people), /already has/);
  assert.deepEqual(SEED.parseArgs(['/x', '--data', '/d', '--dry-run']).dir, '/x');
  assert.throws(() => SEED.parseArgs([]), /usage/);
  assert.ok(existsSync(join(root, 'tools', 'seed-avatars.mjs')));
});
