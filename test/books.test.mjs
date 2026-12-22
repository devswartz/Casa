/*
 * Audiobooks (src/books.ts, src/books-routes.ts) against a MOCKED
 * Audiobookshelf only. Every id and key below is invented.
 *
 * What these pin down:
 *   - each person reaches ABS with THEIR OWN key, and a person without one
 *     gets not_configured, never somebody else's key;
 *   - failures are errors with a reason, never [];
 *   - chapters are synthesized from files when ABS has none;
 *   - audio goes through casa with Range intact (206, Content-Range,
 *     Content-Length, Accept-Ranges), and no ABS key reaches the client;
 *   - a session is only synced/closed by the person who opened it.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { Books, booksConfigFromEnv, parseKeys, parseSeries, chaptersOf, groupEditions, defaultEdition, editionKey, editionLabel, normTitle } from '../dist/books.js';
import { registerBooksRoutes } from '../dist/books-routes.js';
import { signedPath } from '../dist/sign.js';

const SECRET = 'test-secret';
const LIB = '11111111-1111-4111-8111-111111111111';
const EBOOKS = '22222222-2222-4222-8222-222222222222';
const MP3 = '33333333-3333-4333-8333-333333333333';
const M4B = '44444444-4444-4444-8444-444444444444';
const SESS = '55555555-5555-4555-8555-555555555555';
const DEVON_ABS = 'abs-user-devon';
const VIDA_ABS = 'abs-user-vida';

const baseEnv = {
  CASA_ABS_URL: 'http://abs.lan:13378/',
  CASA_ABS_KEYS: 'devon:key-devon,vida:key-vida',
  CASA_SIGNING_SECRET: SECRET,
};

const mp3Item = {
  id: MP3, libraryId: LIB, addedAt: 1000, updatedAt: 1,
  media: {
    coverPath: '/audiobooks/x/cover.jpg', duration: 300,
    metadata: { title: 'The Lightning Thief', titleIgnorePrefix: 'Lightning Thief, The', authorName: 'Rick Riordan', authorNameLF: 'Riordan, Rick', narratorName: 'Jesse Bernstein', seriesName: 'Percy Jackson #1' },
    chapters: [],
    tracks: [
      { index: 1, startOffset: 0, duration: 100, title: 'Chapter 01 - I Vaporize.mp3', contentUrl: `/api/items/${MP3}/file/901`, mimeType: 'audio/mpeg' },
      { index: 2, startOffset: 100, duration: 200, title: 'Chapter 02 - Three Old Ladies.mp3', contentUrl: `/api/items/${MP3}/file/902`, mimeType: 'audio/mpeg' },
    ],
  },
};
const m4bItem = {
  id: M4B, libraryId: LIB, addedAt: 2000,
  media: {
    coverPath: null, duration: 600,
    metadata: { title: 'Animal Farm', authorName: 'George Orwell', seriesName: '' },
    chapters: [{ id: 0, start: 0, end: 250, title: 'One' }, { id: 1, start: 250, end: 600, title: 'Two' }],
    tracks: [{ index: 1, startOffset: 0, duration: 600, title: 'Animal Farm.m4b', contentUrl: `/api/items/${M4B}/file/903`, mimeType: 'audio/mp4' }],
  },
};
const ebookItem = { id: 'eb00k', libraryId: EBOOKS, addedAt: 3000, media: { duration: 0, numAudioFiles: 0, metadata: { title: 'Only An Ebook', authorName: 'Someone' } } };
const libraries = { libraries: [{ id: EBOOKS, name: 'Ebooks', mediaType: 'book' }, { id: LIB, name: 'Audiobooks', mediaType: 'book' }] };
const meFor = (key) => key === 'key-vida'
  ? { id: VIDA_ABS, username: 'vida', mediaProgress: [] }
  : { id: DEVON_ABS, username: 'admin', mediaProgress: [
      { libraryItemId: MP3, currentTime: 150, progress: 0.5, isFinished: false, lastUpdate: 50 },
      { libraryItemId: M4B, currentTime: 0, progress: 0, isFinished: false, hideFromContinueListening: true, lastUpdate: 60 },
    ] };

/** A fake ABS: first matching [method, regex, handler] wins; every call recorded. */
function fakeAbs(extra = []) {
  const calls = [];
  const auth = (init) => (init.headers?.authorization ?? '').replace('Bearer ', '');
  const routes = [
    ...extra,
    ['GET', /\/api\/libraries$/, () => libraries],
    ['GET', /\/api\/me$/, (u, init) => meFor(auth(init))],
    ['GET', new RegExp(`/api/libraries/${LIB}/items`), () => ({ results: [mp3Item, m4bItem], total: 2 })],
    ['GET', new RegExp(`/api/libraries/${EBOOKS}/items`), () => ({ results: [ebookItem], total: 1 })],
    ['GET', new RegExp(`/api/items/${MP3}\\?expanded=1`), () => mp3Item],
    ['GET', new RegExp(`/api/items/${M4B}\\?expanded=1`), () => m4bItem],
  ];
  const f = async (url, init = {}) => {
    const method = init.method ?? 'GET';
    calls.push({ method, url: String(url), headers: init.headers ?? {}, body: init.body ? JSON.parse(init.body) : undefined, key: auth(init) });
    for (const [m, re, h] of routes) {
      if (m === method && re.test(String(url))) {
        const out = await h(String(url), init);
        if (out instanceof Response) return out;
        return new Response(out === undefined ? 'OK' : JSON.stringify(out), { status: 200, headers: { 'content-type': 'application/json' } });
      }
    }
    return new Response('Not Found', { status: 404 });
  };
  return { f, calls };
}

const mk = (extra = [], env = {}) => {
  const ff = fakeAbs(extra);
  return { b: new Books(booksConfigFromEnv({ ...baseEnv, ...env }), ff.f), calls: ff.calls };
};

async function app(extra = [], env = {}) {
  const { b, calls } = mk(extra, env);
  const a = Fastify();
  a.decorateRequest('principal', null);
  a.addHook('preHandler', async (req) => { req.principal = { sub: 's', user: req.headers['x-user'] ?? 'devon', role: 'member', device: null }; });
  const audited = [];
  registerBooksRoutes(a, {
    books: b, audit: { log: (e) => audited.push(e) }, signingSecret: SECRET,
    gate: (req, reply) => (req.headers['x-deny'] ? (reply.code(404).send({ error: 'not_found' }), null) : req.principal),
  });
  return { a, b, calls, audited };
}

// ------------------------------------------------------------------ pieces ---

test('keys parse per person; placeholders are not keys', () => {
  assert.deepEqual(parseKeys('devon:eyJ.a.b, vida:<key>, bad'), { devon: 'eyJ.a.b' });
  assert.equal(booksConfigFromEnv(baseEnv).url, 'http://abs.lan:13378');
});

test('series names parse into name and sequence', () => {
  assert.deepEqual(parseSeries('Red Queen #1'), { name: 'Red Queen', sequence: '1' });
  assert.deepEqual(parseSeries('Narnia'), { name: 'Narnia', sequence: null });
  assert.equal(parseSeries(''), null);
});

test('chapters: from ABS when it has them, else one per audio file', () => {
  assert.deepEqual(chaptersOf(m4bItem).map((c) => c.title), ['One', 'Two']);
  const ch = chaptersOf(mp3Item);
  assert.deepEqual(ch, [
    { index: 0, title: 'Chapter 01 - I Vaporize', start_sec: 0, end_sec: 100 },
    { index: 1, title: 'Chapter 02 - Three Old Ladies', start_sec: 100, end_sec: 300 },
  ]);
  const single = { ...mp3Item, media: { ...mp3Item.media, tracks: [mp3Item.media.tracks[0]] } };
  assert.equal(chaptersOf(single)[0].title, 'The Lightning Thief');
});

// ------------------------------------------------------------- per person ---

test('each person reaches ABS with their own key', async () => {
  const { b, calls } = mk();
  await b.home('vida');
  assert.ok(calls.length > 0);
  assert.ok(calls.every((c) => c.key === 'key-vida'));
});

test('a person with no key is told so, and no other key is used', async () => {
  const { b, calls } = mk([], { CASA_ABS_KEYS: 'devon:key-devon' });
  await assert.rejects(b.home('vida'), (e) => e.code === 'not_configured' && e.status === 403 && e.reason === 'no Audiobookshelf key for vida');
  assert.equal(calls.length, 0);
});

test('no URL configured is 503 not_configured', async () => {
  const { a } = await app([], { CASA_ABS_URL: '' });
  const r = await a.inject({ url: '/api/v1/books/home' });
  assert.equal(r.statusCode, 503);
  assert.equal(r.json().error, 'not_configured');
  const s = await a.inject({ url: '/api/v1/books/status' });
  assert.equal(s.json().audiobookshelf, false);
  assert.ok(s.json().reason);
});

test('unreachable ABS is a 502 with service and reason, not an empty shelf', async () => {
  const { a } = await app([['GET', /./, () => { throw new TypeError('fetch failed'); }]]);
  const r = await a.inject({ url: '/api/v1/books/items' });
  assert.equal(r.statusCode, 502);
  assert.deepEqual(Object.keys(r.json()).sort(), ['error', 'reason', 'service']);
  assert.equal(r.json().service, 'audiobookshelf');
});

test('a refused key says whose', async () => {
  const { a } = await app([['GET', /\/api\/libraries$/, () => new Response('Unauthorized', { status: 401 })]]);
  const r = await a.inject({ url: '/api/v1/books/home', headers: { 'x-user': 'vida' } });
  assert.equal(r.statusCode, 502);
  assert.match(r.json().reason, /refused vida's key/);
});

// ----------------------------------------------------------------- library ---

test('home: continue listening is the person\'s own, unfinished, not hidden', async () => {
  const { b } = mk();
  const h = await b.home('devon');
  assert.deepEqual(h.continue_listening.map((x) => x.id), [MP3]);
  assert.deepEqual(h.continue_listening[0].progress, { position_sec: 150, finished: false, fraction: 0.5 });
  assert.deepEqual(h.recent.map((x) => x.id), [M4B, MP3]);
  assert.equal(h.series[0].name, 'Percy Jackson');
  assert.equal(h.series[0].books[0].series.sequence, '1');
  const v = await b.home('vida');
  assert.deepEqual(v.continue_listening, []);
  assert.equal(v.recent[1].progress.position_sec, 0);
});

test('an ebook-only library lists nothing (items without audio are skipped)', async () => {
  const { b, calls } = mk();
  const r = await b.items('devon', { start: 0, limit: 50 });
  assert.ok(calls.some((c) => c.url.includes(`/api/libraries/${LIB}/items`)));
  assert.ok(!r.items.some((x) => x.title === 'Only An Ebook'));
  assert.equal(r.total, 2);
});

test('detail: an ebook item is not found', async () => {
  const { a } = await app([['GET', /\/api\/items\/eb00k\?expanded=1/, () => ebookItem]]);
  assert.equal((await a.inject({ url: '/api/v1/books/items/eb00k' })).statusCode, 404);
});

test('items: sort, search, paging, small signed covers, null cover when none', async () => {
  const { b } = mk();
  const t = await b.items('devon', { start: 0, limit: 50, sort: 'title' });
  assert.deepEqual(t.items.map((x) => x.title), ['Animal Farm', 'The Lightning Thief']);
  const au = await b.items('devon', { start: 0, limit: 50, sort: 'author' });
  assert.deepEqual(au.items.map((x) => x.author), ['George Orwell', 'Rick Riordan']);
  const q = await b.items('devon', { start: 0, limit: 50, q: 'percy' });
  assert.equal(q.total, 1);
  const page = await b.items('devon', { start: 1, limit: 1, sort: 'added' });
  assert.equal(page.total, 2);
  assert.deepEqual(page.items.map((x) => x.id), [MP3]);
  assert.match(page.items[0].cover_url, new RegExp(`^/api/v1/s/books/img/${MP3}/320\\?exp=\\d+&sig=`));
  assert.equal(t.items[0].cover_url, null);
});

test('detail: chapters, tracks, progress, large cover', async () => {
  const { b } = mk();
  const d = await b.detail('devon', MP3);
  assert.equal(d.narrator, 'Jesse Bernstein');
  assert.deepEqual(d.series, { name: 'Percy Jackson', sequence: '1' });
  assert.equal(d.chapters.length, 2);
  assert.deepEqual(d.tracks[1], { index: 2, title: 'Chapter 02 - Three Old Ladies', start_sec: 100, duration_sec: 200 });
  assert.equal(d.progress.position_sec, 150);
  assert.match(d.cover_url, /\/800\?/);
});

test('detail: an item in a library this person cannot see is not found', async () => {
  const { a } = await app([['GET', /\/api\/items\/eb00k\?expanded=1/, () => ({ ...m4bItem, id: 'eb00k', libraryId: 'someone-elses-library' })]]);
  const r = await a.inject({ url: '/api/v1/books/items/eb00k' });
  assert.equal(r.statusCode, 404);
});

// ---------------------------------------------------------------- playback ---

const playOk = ['POST', new RegExp(`/api/items/${MP3}/play$`), () => ({
  id: SESS, userId: DEVON_ABS, libraryItemId: MP3, currentTime: 150, duration: 300, playMethod: 0, chapters: [],
  audioTracks: mp3Item.media.tracks,
})];

test('play: direct play through casa-signed URLs, iPhone mime types, no key leaked, audited', async () => {
  const { a, calls, audited } = await app([playOk]);
  const r = await a.inject({ method: 'POST', url: `/api/v1/books/items/${MP3}/play`, payload: { device: 'iphone' } });
  assert.equal(r.statusCode, 200);
  const s = r.json();
  assert.equal(s.session_id, SESS);
  assert.equal(s.position_sec, 150);
  assert.equal(s.tracks.length, 2);
  assert.match(s.tracks[1].url, new RegExp(`^/api/v1/s/books/audio/devon/${MP3}/902\\?exp=\\d+&sig=`));
  assert.equal(s.tracks[1].start_sec, 100);
  assert.equal(s.tracks[1].mime, 'audio/mpeg');
  assert.equal(s.chapters.length, 2);
  assert.ok(!r.body.includes('key-devon') && !r.body.includes('abs.lan'));
  const call = calls.find((c) => c.method === 'POST');
  assert.ok(call.body.supportedMimeTypes.includes('audio/mpeg') && call.body.supportedMimeTypes.includes('audio/mp4'));
  assert.equal(call.body.deviceInfo.deviceId, 'casa-devon-iphone');
  assert.equal(audited[0].target, MP3);
});

test('play: a transcode session is closed and refused, never handed out', async () => {
  const { b, calls } = mk([
    ['POST', new RegExp(`/api/items/${MP3}/play$`), () => ({ id: SESS, userId: DEVON_ABS, playMethod: 2, audioTracks: [{ index: 0, duration: 300, contentUrl: `/hls/${SESS}/output.m3u8` }] })],
  ]);
  await assert.rejects(b.play('devon', MP3), (e) => e.code === 'upstream_error' && /transcode/.test(e.reason));
  assert.ok(calls.some((c) => c.method === 'POST' && c.url.endsWith(`/api/session/${SESS}/close`)));
});

test('sync and close go to ABS as the person; close without a position saves nothing', async () => {
  const { a, calls } = await app([playOk,
    ['POST', new RegExp(`/api/session/${SESS}/sync$`), () => undefined],
    ['POST', new RegExp(`/api/session/${SESS}/close$`), () => undefined]]);
  await a.inject({ method: 'POST', url: `/api/v1/books/items/${MP3}/play` });
  const s = await a.inject({ method: 'POST', url: '/api/v1/books/playback/sync', payload: { session_id: SESS, position_sec: 160.5, time_listened_sec: 10 } });
  assert.equal(s.statusCode, 200);
  assert.deepEqual(calls.find((c) => c.url.endsWith('/sync')).body, { currentTime: 160.5, timeListened: 10 });
  const c = await a.inject({ method: 'POST', url: '/api/v1/books/playback/close', payload: { session_id: SESS } });
  assert.equal(c.statusCode, 200);
  assert.equal(calls.find((x) => x.url.endsWith('/close')).body, undefined);
});

test('another person cannot sync or close a session they did not open', async () => {
  const { a, calls } = await app([playOk,
    ['GET', new RegExp(`/api/session/${SESS}$`), () => ({ id: SESS, userId: DEVON_ABS, libraryItemId: MP3 })]]);
  await a.inject({ method: 'POST', url: `/api/v1/books/items/${MP3}/play` });
  const r = await a.inject({ method: 'POST', url: '/api/v1/books/playback/sync', headers: { 'x-user': 'vida' }, payload: { session_id: SESS, position_sec: 1 } });
  assert.equal(r.statusCode, 404);
  assert.ok(!calls.some((c) => c.url.endsWith('/sync')));
});

test('after a restart, ownership is checked against ABS', async () => {
  const { b, calls } = mk([
    ['GET', new RegExp(`/api/session/${SESS}$`), () => ({ id: SESS, userId: DEVON_ABS, libraryItemId: MP3 })],
    ['POST', new RegExp(`/api/session/${SESS}/sync$`), () => undefined]]);
  await b.sync('devon', SESS, 5, 5);
  assert.ok(calls.some((c) => c.url.endsWith('/sync')));
  // Devon's admin key can read Vida's session; casa still refuses.
  const other = mk([['GET', new RegExp(`/api/session/${SESS}$`), () => ({ id: SESS, userId: VIDA_ABS, libraryItemId: MP3 })]]);
  await assert.rejects(other.b.sync('devon', SESS, 5, 5), (e) => e.status === 404);
});

test('a session ABS no longer has open (expired, replaced, ABS restarted) is a 404 that says so, and is forgotten', async () => {
  // ABS 2.36 keeps open sessions in memory: sync/close/GET on any other id answer a bare 404.
  const { a, b, calls } = await app([playOk]);
  await a.inject({ method: 'POST', url: `/api/v1/books/items/${MP3}/play` });
  const s = await a.inject({ method: 'POST', url: '/api/v1/books/playback/sync', payload: { session_id: SESS, position_sec: 10 } });
  assert.equal(s.statusCode, 404);
  assert.equal(s.json().error, 'not_found');
  assert.match(s.json().reason, /no longer has this listening session open/);
  const c = await a.inject({ method: 'POST', url: '/api/v1/books/playback/close', payload: { session_id: SESS, position_sec: 10 } });
  assert.equal(c.statusCode, 404);
  assert.match(c.json().reason, /no longer has this listening session open/);
  // Forgotten: the close asked ABS about the session again rather than trusting the stale entry.
  assert.ok(calls.some((x) => x.method === 'GET' && x.url.endsWith(`/api/session/${SESS}`)));
  // Somebody else's session is still just "no such listening session", and never forgotten for its owner.
  const v = await a.inject({ method: 'POST', url: `/api/v1/books/items/${MP3}/play` });
  assert.equal(v.statusCode, 200);
  await assert.rejects(b.sync('vida', SESS, 1, 0), (e) => e.status === 404 && e.reason === 'no such listening session');
});

test('routes: gate applies, bad input refused before any upstream call', async () => {
  const { a, calls } = await app([]);
  assert.equal((await a.inject({ url: '/api/v1/books/home', headers: { 'x-deny': '1' } })).statusCode, 404);
  assert.equal((await a.inject({ url: '/api/v1/books/items/..%2F..%2Fapi%2Fusers' })).statusCode, 400);
  assert.equal((await a.inject({ url: '/api/v1/books/items?sort=evil' })).statusCode, 400);
  assert.equal((await a.inject({ method: 'POST', url: '/api/v1/books/playback/sync', payload: { session_id: SESS } })).statusCode, 400);
  assert.equal((await a.inject({ method: 'POST', url: `/api/v1/books/items/${MP3}/play`, payload: { device: 'a/b' } })).statusCode, 400);
  assert.equal(calls.length, 0);
});

// ------------------------------------------------------------ signed bytes ---

test('covers: signature required, width signed, sized JPEG from ABS, cached immutable', async () => {
  const { a, calls } = await app([['GET', /\/cover\?/, () => new Response(Buffer.from([0xff, 0xd8, 0xff]), { status: 200, headers: { 'content-type': 'image/jpeg' } })]]);
  assert.equal((await a.inject({ url: `/api/v1/s/books/img/${MP3}/320?exp=9999999999&sig=nope` })).statusCode, 403);
  const p = signedPath(SECRET, `/api/v1/s/books/img/${MP3}/320`, 600);
  const r = await a.inject({ url: p });
  assert.equal(r.statusCode, 200);
  assert.equal(r.headers['cache-control'], 'private, max-age=86400, immutable');
  assert.match(calls[0].url, new RegExp(`/api/items/${MP3}/cover\\?width=320&format=jpeg$`));
  // a signed path for another width does not open a different width
  const q = new URL(p, 'http://x').search;
  assert.equal((await a.inject({ url: `/api/v1/s/books/img/${MP3}/1200${q}` })).statusCode, 403);
  // widths outside the list are refused even when signed
  assert.equal((await a.inject({ url: signedPath(SECRET, `/api/v1/s/books/img/${MP3}/5000`, 600) })).statusCode, 404);
});

test('audio: Range passes through, 206 with Content-Range/Length/Accept-Ranges, person\'s own key', async () => {
  const bytes = Buffer.alloc(1000, 7);
  const { a, calls } = await app([['GET', /\/api\/items\/.+\/file\/902$/, (u, init) => {
    const m = /bytes=(\d+)-(\d*)/.exec(init.headers.range ?? '');
    if (!m) return new Response(bytes, { status: 200, headers: { 'content-type': 'audio/mpeg', 'content-length': '1000', 'accept-ranges': 'bytes' } });
    const s = Number(m[1]); const e = m[2] ? Number(m[2]) : 999;
    if (s >= 1000) return new Response('', { status: 416, headers: { 'content-range': 'bytes */1000' } });
    return new Response(bytes.subarray(s, e + 1), { status: 206, headers: { 'content-type': 'audio/mpeg', 'content-length': String(e - s + 1), 'content-range': `bytes ${s}-${e}/1000`, 'accept-ranges': 'bytes' } });
  }]]);
  const p = signedPath(SECRET, `/api/v1/s/books/audio/vida/${MP3}/902`, 600);
  const r = await a.inject({ url: p, headers: { range: 'bytes=0-1' } });
  assert.equal(r.statusCode, 206);
  assert.equal(r.headers['content-range'], 'bytes 0-1/1000');
  assert.equal(r.headers['content-length'], '2');
  assert.equal(r.headers['accept-ranges'], 'bytes');
  assert.equal(r.headers['content-type'], 'audio/mpeg');
  assert.equal(r.rawPayload.length, 2);
  assert.equal(calls[0].key, 'key-vida');
  assert.equal(calls[0].headers.range, 'bytes=0-1');
  const full = await a.inject({ url: p });
  assert.equal(full.statusCode, 200);
  assert.equal(full.rawPayload.length, 1000);
  assert.equal(full.headers['content-length'], '1000');
  const past = await a.inject({ url: p, headers: { range: 'bytes=5000-' } });
  assert.equal(past.statusCode, 416);
  assert.equal(past.headers['content-range'], 'bytes */1000');
});

test('audio: the signature binds person, item and file', async () => {
  const { a, calls } = await app([]);
  const p = signedPath(SECRET, `/api/v1/s/books/audio/vida/${MP3}/902`, 600);
  const q = new URL(p, 'http://x').search;
  for (const u of [`/api/v1/s/books/audio/devon/${MP3}/902${q}`, `/api/v1/s/books/audio/vida/${MP3}/901${q}`, `/api/v1/s/books/audio/vida/${M4B}/902${q}`]) {
    assert.equal((await a.inject({ url: u })).statusCode, 403, u);
  }
  assert.equal(calls.length, 0);
});

test('audio: a person whose key was removed gets not_configured, not someone else\'s audio', async () => {
  const { a, calls } = await app([], { CASA_ABS_KEYS: 'devon:key-devon' });
  const r = await a.inject({ url: signedPath(SECRET, `/api/v1/s/books/audio/vida/${MP3}/902`, 600) });
  assert.equal(r.statusCode, 403);
  assert.equal(r.json().error, 'not_configured');
  assert.equal(calls.length, 0);
});

test('audio: HEAD reports the real length without pulling the file', async () => {
  let pulls = 0;
  const { a } = await app([['GET', /\/file\/902$/, () => new Response(new ReadableStream({ pull(c) { pulls += 1; c.enqueue(new Uint8Array(10)); } }), { status: 200, headers: { 'content-type': 'audio/mpeg', 'content-length': '123456', 'accept-ranges': 'bytes' } })]]);
  const r = await a.inject({ method: 'HEAD', url: signedPath(SECRET, `/api/v1/s/books/audio/devon/${MP3}/902`, 600) });
  assert.equal(r.statusCode, 200);
  assert.equal(r.headers['content-length'], '123456');
  assert.equal(r.headers['accept-ranges'], 'bytes');
  assert.equal(r.rawPayload.length, 0);
  assert.ok(pulls <= 1, `pulled ${pulls} chunks`); // a web stream pre-fills one chunk; it is not drained
});

// ---------------------------------------------------------------- editions ---

const FRY = '66666666-6666-4666-8666-666666666666';
const CAST = '77777777-7777-4777-8777-777777777777';
const hp = (id, libraryId, title, narrator, seq = '1', extra = {}) => ({
  id, libraryId, addedAt: 5000, isMissing: false,
  media: { coverPath: '/c.jpg', duration: 1000, numAudioFiles: 3,
    metadata: { title, authorName: 'J.K. Rowling', narratorName: narrator, seriesName: `Harry Potter #${seq}`, ...extra }, tracks: [] },
});
const HP_JIM = hp('hp-jim-1', LIB, "Harry Potter and the Sorcerer's Stone", 'Jim Dale');
const HP_FRY = hp('hp-fry-1', FRY, "Harry Potter and the Philosopher's Stone", 'Stephen Fry');
const HP_CAST = hp('hp-cast-1', CAST, "Harry Potter and the Sorcerer's Stone", 'Hugh Laurie, Full Cast');
const HP_JIM2 = hp('hp-jim-2', LIB, 'Harry Potter and the Chamber of Secrets', 'Jim Dale', '2');
const HP_FRY2 = hp('hp-fry-2', FRY, 'Harry Potter and the Chamber of Secrets', 'Stephen Fry', '2');
const hpLibs = { libraries: [
  { id: LIB, name: 'Audiobooks', mediaType: 'book' }, { id: FRY, name: 'Harry Potter (Stephen Fry)', mediaType: 'book' },
  { id: CAST, name: 'Harry Potter (Full Cast)', mediaType: 'book' }, { id: EBOOKS, name: 'Ebooks', mediaType: 'book' }] };
const hpRoutes = (progress = []) => [
  ['GET', /\/api\/libraries$/, () => hpLibs],
  ['GET', /\/api\/me$/, () => ({ id: DEVON_ABS, username: 'admin', mediaProgress: progress })],
  ['GET', new RegExp(`/api/libraries/${LIB}/items`), () => ({ results: [HP_JIM, HP_JIM2, m4bItem] })],
  ['GET', new RegExp(`/api/libraries/${FRY}/items`), () => ({ results: [HP_FRY, HP_FRY2] })],
  ['GET', new RegExp(`/api/libraries/${CAST}/items`), () => ({ results: [HP_CAST] })],
  ['GET', /\/api\/items\/hp-fry-1\?expanded=1/, () => HP_FRY],
];
const ent = (item, lib, prog) => ({ item, lib, libName: `L${lib}`, prog });

test('grouping: same series + sequence across libraries is one book, even when the titles differ', () => {
  const g = groupEditions([ent(HP_JIM, 0), ent(HP_JIM2, 0), ent(HP_FRY, 1), ent(HP_FRY2, 1), ent(HP_CAST, 2)]);
  assert.deepEqual(g.map((x) => x.map((e) => e.item.id)), [['hp-jim-1', 'hp-fry-1', 'hp-cast-1'], ['hp-jim-2', 'hp-fry-2']]);
});

test('grouping: never merges two items of the same library, or different books', () => {
  const dupe = { ...HP_JIM, id: 'hp-jim-1b' };
  const g = groupEditions([ent(HP_JIM, 0), ent(dupe, 0), ent(HP_FRY, 1)]);
  assert.equal(g.length, 2);
  assert.equal(g.flat().length, 3);
  assert.equal(groupEditions([ent(HP_JIM, 0), ent(HP_FRY2, 1)]).length, 2);
});

test('grouping: without a series, title AND author must match; "Book 1" is never "Book 2"', () => {
  const plain = (id, title, author) => ({ id, libraryId: 'x', media: { duration: 5, metadata: { title, authorName: author } } });
  const a = plain('a', 'The Hobbit (Unabridged)', 'J.R.R. Tolkien');
  assert.equal(groupEditions([ent(a, 0), ent(plain('b', 'Hobbit', 'J.R.R. Tolkien'), 1)]).length, 1);
  assert.equal(groupEditions([ent(a, 0), ent(plain('c', 'The Hobbit', 'Someone Else'), 1)]).length, 2);
  assert.equal(groupEditions([ent(plain('d', 'Saga, Book 1', 'X'), 0), ent(plain('e', 'Saga, Book 2', 'X'), 1)]).length, 2);
  assert.equal(groupEditions([ent(plain('f', 'Untitled', ''), 0), ent(plain('g', 'Untitled', ''), 1)]).length, 2);
  assert.equal(normTitle("Harry Potter & the Philosopher’s Stone!"), 'harry potter the philosophers stone');
  assert.equal(editionKey(HP_JIM), 's|harry potter|1');
});

test('default edition: latest progress for this person, else the first library', () => {
  const g = [ent(HP_JIM, 0), ent(HP_FRY, 1), ent(HP_CAST, 2)];
  assert.equal(defaultEdition(g).item.id, 'hp-jim-1');
  const p = (id, t, last) => ({ libraryItemId: id, currentTime: t, lastUpdate: last });
  assert.equal(defaultEdition([ent(HP_JIM, 0, p('hp-jim-1', 10, 100)), ent(HP_FRY, 1, p('hp-fry-1', 5, 900)), ent(HP_CAST, 2)]).item.id, 'hp-fry-1');
  assert.equal(defaultEdition([ent(HP_JIM, 0, p('hp-jim-1', 0, 999)), ent(HP_FRY, 1)]).item.id, 'hp-jim-1');   // untouched progress rows do not count
});

test('edition labels come from the narrator, never the title', () => {
  assert.equal(editionLabel('Jim Dale', 'Audiobooks'), 'Jim Dale');
  assert.equal(editionLabel('Hugh Laurie, Full Cast', 'x'), 'Full Cast');
  assert.equal(editionLabel(null, 'Audiobooks'), 'Audiobooks');
});

test('API: all libraries are listed and a book with three editions is ONE entry', async () => {
  const { b, calls } = mk(hpRoutes());
  const r = await b.items('devon', { start: 0, limit: 50, sort: 'title' });
  assert.equal(r.total, 3);                                   // HP 1, HP 2, Animal Farm
  const one = r.items.find((x) => x.series?.sequence === '1');
  assert.equal(one.id, 'hp-jim-1');                           // first library by default
  assert.equal(one.title, "Harry Potter and the Sorcerer's Stone");   // the default edition's title; no narrator in it
  assert.deepEqual(one.editions.map((e) => [e.id, e.label]), [['hp-jim-1', 'Jim Dale'], ['hp-fry-1', 'Stephen Fry'], ['hp-cast-1', 'Full Cast']]);
  assert.equal(r.items.find((x) => x.series?.sequence === '2').editions.length, 2);
  assert.equal(r.items.find((x) => x.title === 'Animal Farm').editions.length, 1);
  assert.ok([LIB, FRY, CAST, EBOOKS].every((id) => calls.some((c) => c.url.includes(`/api/libraries/${id}/items`))));
  assert.ok(!JSON.stringify(r).includes('key-devon'));
});

test('API: progress is per edition; the default is the one listened to last; search finds a narrator', async () => {
  const prog = [{ libraryItemId: 'hp-fry-1', currentTime: 77, progress: 0.1, lastUpdate: 500 }, { libraryItemId: 'hp-jim-1', currentTime: 20, progress: 0.02, lastUpdate: 100 }];
  const { b } = mk(hpRoutes(prog));
  const r = await b.items('devon', { start: 0, limit: 50, q: 'laurie' });
  assert.equal(r.total, 1);
  const one = r.items[0];
  assert.equal(one.id, 'hp-fry-1');
  assert.equal(one.progress.position_sec, 77);
  assert.deepEqual(one.editions.map((e) => e.progress.position_sec), [20, 77, 0]);
  assert.deepEqual(one.editions.map((e) => e.last_played), [100, 500, 0]);
  const h = await b.home('devon');
  assert.deepEqual(h.continue_listening.map((x) => x.id), ['hp-fry-1']);   // one entry, not two
  assert.equal(h.series.find((s) => s.name === 'Harry Potter').books.length, 2);
});

test('API: detail of any edition carries the sibling list; unknown libraries still 404', async () => {
  const { a } = await app(hpRoutes());
  const d = (await a.inject({ url: '/api/v1/books/items/hp-fry-1' })).json();
  assert.equal(d.id, 'hp-fry-1');
  assert.equal(d.narrator, 'Stephen Fry');
  assert.deepEqual(d.editions.map((e) => e.label), ['Jim Dale', 'Stephen Fry', 'Full Cast']);
  const st = (await a.inject({ url: '/api/v1/books/status' })).json();
  assert.equal(st.libraries.length, 4);
});

test('CASA_ABS_LIBRARY restricts to a comma-separated list', async () => {
  const { b } = mk(hpRoutes(), { CASA_ABS_LIBRARY: `${LIB},${FRY}` });
  const r = await b.items('devon', { start: 0, limit: 50 });
  assert.equal(r.items.find((x) => x.series?.sequence === '1').editions.length, 2);
});

// ---------------------------------------------------------- mark finished ---

/** ABS's progress for one item, per key, behaving like MediaProgress.applyProgressUpdate (2.36). */
function progressAbs(start = { currentTime: 150, progress: 0.5, isFinished: false }, o = {}) {
  const state = { 'key-devon': { libraryItemId: MP3, ...start }, 'key-vida': { libraryItemId: MP3, currentTime: 20, progress: 0.07, isFinished: false } };
  const key = (init) => init.headers.authorization.replace('Bearer ', '');
  return { state, routes: [
    ['GET', /\/api\/me$/, (u, init) => ({ ...meFor(key(init)), mediaProgress: [{ ...state[key(init)] }] })],
    ['PATCH', new RegExp(`/api/me/progress/${MP3}$`), (u, init) => {
      const body = JSON.parse(init.body), p = state[key(init)];
      if (o.fail?.(body)) return new Response('nope', { status: 500 });
      if (o.ignore) return undefined;
      if (body.isFinished === true) Object.assign(p, { isFinished: true, progress: 1 });
      else if (body.isFinished === false && p.isFinished) Object.assign(p, { isFinished: false, progress: 0, currentTime: 0 });
      else Object.assign(p, body);
      return undefined;
    }],
  ] };
}
const mark = (a, finished, headers = {}, id = MP3) => a.inject({ method: 'POST', url: `/api/v1/books/items/${id}/finished`, headers, payload: { finished } });

test('mark finished: the person\'s own progress, audited, gone from continue listening', async () => {
  const abs = progressAbs();
  const { a, b, calls, audited } = await app(abs.routes);
  const r = await mark(a, true);
  assert.equal(r.statusCode, 200);
  assert.deepEqual(r.json(), { ok: true, progress: { position_sec: 150, finished: true, fraction: 1 } });
  const patches = calls.filter((c) => c.method === 'PATCH');
  assert.deepEqual(patches.map((c) => [c.key, c.body]), [['key-devon', { isFinished: true }]]);
  assert.equal(abs.state['key-vida'].isFinished, false);
  assert.deepEqual((await b.home('devon')).continue_listening, []);
  assert.equal(audited[0].user, 'devon');
  assert.deepEqual(audited[0].params, { finished: true });

  await mark(a, true, { 'x-user': 'vida' });
  assert.equal(calls.filter((c) => c.method === 'PATCH').at(-1).key, 'key-vida');
});

test('mark unfinished: the old place is written back after ABS zeroes it', async () => {
  const abs = progressAbs({ currentTime: 150, progress: 1, isFinished: true });
  const { a, calls } = await app(abs.routes);
  const r = await mark(a, false);
  assert.deepEqual(r.json().progress, { position_sec: 150, finished: false, fraction: 0.5 });
  assert.deepEqual(calls.filter((c) => c.method === 'PATCH').map((c) => c.body), [{ isFinished: false }, { currentTime: 150, progress: 0.5 }]);
});

test('mark unfinished at the very end starts over; on an unfinished book changes nothing', async () => {
  const end = progressAbs({ currentTime: 298, progress: 1, isFinished: true });
  const e = await app(end.routes);
  assert.equal((await mark(e.a, false)).json().progress.position_sec, 0);
  const same = await app(progressAbs().routes);
  assert.equal((await mark(same.a, false)).json().progress.position_sec, 150);
  assert.equal(same.calls.filter((c) => c.method === 'PATCH').length, 0);
});

test('mark finished fails visibly: refused, ignored, unreachable, no key, bad input', async () => {
  const refused = await app(progressAbs(undefined, { fail: () => true }).routes);
  let r = await mark(refused.a, true);
  assert.equal(r.statusCode, 502);
  assert.match(r.json().reason, /HTTP 500/);
  assert.equal(refused.audited.length, 0);

  const ignored = await app(progressAbs(undefined, { ignore: true }).routes);
  r = await mark(ignored.a, true);
  assert.equal(r.statusCode, 502);
  assert.match(r.json().reason, /still shows the book as not finished/);

  const half = await app(progressAbs({ currentTime: 150, progress: 1, isFinished: true }, { fail: (body) => 'currentTime' in body }).routes);
  r = await mark(half.a, false);
  assert.match(r.json().reason, /marked unfinished, but your place in the book could not be restored/);

  const down = await app([['GET', /./, () => { throw new TypeError('fetch failed'); }]]);
  assert.equal((await mark(down.a, true)).json().error, 'upstream_unreachable');

  const nokey = await app([], { CASA_ABS_KEYS: 'devon:key-devon' });
  assert.equal((await mark(nokey.a, true, { 'x-user': 'vida' })).statusCode, 403);
  assert.equal(nokey.calls.length, 0);

  const { a, calls } = await app();
  assert.equal((await mark(a, 'yes')).statusCode, 400);
  assert.equal((await mark(a, true, {}, 'a.b')).statusCode, 400);
  assert.equal((await mark(a, true, { 'x-deny': '1' })).statusCode, 404);
  assert.equal(calls.length, 0);
});
