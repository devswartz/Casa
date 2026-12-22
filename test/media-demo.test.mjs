/*
 * The reviewer demo's sample media library (src/media-demo.ts).
 *
 * What these pin down:
 *   - production can never serve it: without CASA_MEDIA_DEMO=1 AND fixture
 *     mode, routes.ts gets the real Audiobookshelf/Jellyfin/Jellyseerr
 *     clients, and the switch outside fixture mode refuses to boot;
 *   - in demo mode nothing is ever fetched from anywhere (global fetch is
 *     watched for the whole suite of routes below);
 *   - playback, progress, resume and requests work against in-memory state;
 *   - every asset the catalog names is in the repo, small, and in the image.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import Fastify from 'fastify';
import YAML from 'yaml';
import { assertMediaDemoConfig, mediaDemoEnabled, mediaDemoProblems } from '../dist/config.js';
import {
  DemoBooks, DemoMedia, DEMO_DIR, demoImageName, mediaBackends, rangeResponse, registerMediaDemoRoutes,
} from '../dist/media-demo.js';
import { DEMO_BOOKS, DEMO_MOVIES, DEMO_SERIES, DEMO_TITLES, DEMO_VIDEO } from '../dist/media-demo-catalog.js';
import { Media, mediaConfigFromEnv } from '../dist/movies.js';
import { Books, booksConfigFromEnv } from '../dist/books.js';
import { registerMoviesRoutes } from '../dist/movies-routes.js';
import { registerBooksRoutes } from '../dist/books-routes.js';
import { sampleNoteHtml } from '../web/assets/media-view.js';
import { homeHtml } from '../web/assets/books-view.js';
import { libraryHomeHtml } from '../web/assets/movies-view.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const SECRET = 'demo-test-secret';
const lookupOf = (obj) => (k) => (Object.prototype.hasOwnProperty.call(obj, k) ? obj[k] : undefined);
const FIXTURE = { CASA_FIXTURE_FILE: '/app/config/fixture-states.json' };

// ------------------------------------------------------------------ switch ---

test('the switch: off unless CASA_MEDIA_DEMO=1 AND fixture mode', () => {
  assert.equal(mediaDemoEnabled(lookupOf({})), false, 'production env (no switch) must be off');
  assert.equal(mediaDemoEnabled(lookupOf(FIXTURE)), false, 'fixture mode alone does not turn it on');
  assert.equal(mediaDemoEnabled(lookupOf({ CASA_MEDIA_DEMO: '1' })), false, 'the switch alone (no fixture) is off');
  assert.equal(mediaDemoEnabled(lookupOf({ ...FIXTURE, CASA_MEDIA_DEMO: '0' })), false);
  assert.equal(mediaDemoEnabled(lookupOf({ ...FIXTURE, CASA_MEDIA_DEMO: 'true' })), false);
  // positive control: the one combination that turns it on
  assert.equal(mediaDemoEnabled(lookupOf({ ...FIXTURE, CASA_MEDIA_DEMO: '1' })), true);
});

test('the switch outside fixture mode, or misspelt, refuses to boot', () => {
  assert.deepEqual(mediaDemoProblems(lookupOf({})), []);
  assert.deepEqual(mediaDemoProblems(lookupOf({ ...FIXTURE, CASA_MEDIA_DEMO: '1' })), []);
  assert.match(mediaDemoProblems(lookupOf({ CASA_MEDIA_DEMO: '1' })).join(), /CASA_FIXTURE_FILE is not/);
  assert.match(mediaDemoProblems(lookupOf({ ...FIXTURE, CASA_MEDIA_DEMO: 'yes' })).join(), /is not 1/);
  assert.throws(() => assertMediaDemoConfig(lookupOf({ CASA_MEDIA_DEMO: '1' })), /refusing to start/);
  assert.doesNotThrow(() => assertMediaDemoConfig(lookupOf({})));
});

test('without the switch the real clients are used', () => {
  const real = { media: new Media(mediaConfigFromEnv({})), books: new Books(booksConfigFromEnv({})) };
  const off = mediaBackends(false, SECRET, () => real);
  assert.equal(off.demo, false);
  assert.equal(off.media, real.media);
  assert.equal(off.books, real.books);
  assert.ok(!(off.media instanceof DemoMedia) && !(off.books instanceof DemoBooks));
  // positive control: the same factory with the switch builds the sample library
  const on = mediaBackends(true, SECRET, () => { throw new Error('the real clients must not even be built'); });
  assert.ok(on.media instanceof DemoMedia && on.books instanceof DemoBooks);
});

test('routes.ts decides with env.mediaDemo, and env.mediaDemo is mediaDemoEnabled()', () => {
  const routes = readFileSync(join(root, 'src/routes.ts'), 'utf8');
  assert.match(routes, /mediaBackends\(env\.mediaDemo,/);
  assert.equal((routes.match(/new (Media|Books)\(/g) ?? []).length, 2, 'a client built outside mediaBackends would bypass the switch');
  assert.match(readFileSync(join(root, 'src/config.ts'), 'utf8'), /mediaDemo: mediaDemoEnabled\(\),/);
});

test('only the demo service could ever get the switch', () => {
  const compose = YAML.parse(readFileSync(join(root, 'docker-compose.yml'), 'utf8'));
  for (const [name, svc] of Object.entries(compose.services ?? {})) {
    assert.equal(svc.environment?.CASA_MEDIA_DEMO, undefined, `${name} sets CASA_MEDIA_DEMO in compose; it belongs in .env.demo only`);
  }
  assert.ok(compose.services.demo.env_file === '.env.demo' || [].concat(compose.services.demo.env_file).includes('.env.demo'));
  assert.ok(![].concat(compose.services.api.env_file ?? []).includes('.env.demo'), 'the live api must not read .env.demo');
  const example = existsSync(join(root, '.env.example')) ? readFileSync(join(root, '.env.example'), 'utf8') : '';
  assert.doesNotMatch(example, /^CASA_MEDIA_DEMO=1/m);
});

// ------------------------------------------------------------------ assets ---

test('every asset the catalog names is in demo/media, and the whole dir is small', () => {
  const need = [
    ...DEMO_BOOKS.flatMap((b) => [`audio/${b.files.map((f) => f.file).join(`,audio/`)}`.split(','), `img/${demoImageName('cover', b.slug)}`].flat()),
    `video/${DEMO_VIDEO.file}`,
    ...[...DEMO_MOVIES, ...DEMO_SERIES].flatMap((m) => [`img/${demoImageName('poster', m.slug)}`, `img/${demoImageName('backdrop', m.slug)}`]),
    ...DEMO_TITLES.filter((t) => !t.library).flatMap((t) => [`img/${demoImageName('poster', `t${t.tmdb}`)}`, `img/${demoImageName('backdrop', `t${t.tmdb}`)}`]),
  ];
  assert.ok(need.length > 30, `expected the full catalog, got ${need.length}`);
  for (const rel of need) assert.ok(existsSync(join(DEMO_DIR, rel)), `missing ${rel}`);
  let total = 0;
  for (const d of readdirSync(DEMO_DIR)) {
    const p = join(DEMO_DIR, d);
    if (statSync(p).isDirectory()) for (const f of readdirSync(p)) total += statSync(join(p, f)).size;
  }
  assert.ok(total < 5 * 1024 * 1024, `demo/media is ${Math.round(total / 1024)} KB; keep it under 5 MB`);
  assert.ok(existsSync(join(DEMO_DIR, 'LICENSE.md')));
});

test('the image ships demo/media in its runtime stage', () => {
  const df = readFileSync(join(root, 'Dockerfile'), 'utf8');
  const runtime = df.slice(df.lastIndexOf('\nFROM '));
  assert.match(runtime, /\nCOPY demo \.\/demo\n/);
});

test('ranges: 206 with Content-Range, 416 past the end, 200 without', async () => {
  const buf = Buffer.from('0123456789');
  const a = rangeResponse(buf, 'audio/mpeg', 'bytes=2-4');
  assert.equal(a.status, 206);
  assert.equal(a.headers.get('content-range'), 'bytes 2-4/10');
  assert.equal(await a.text(), '234');
  assert.equal(await rangeResponse(buf, 'audio/mpeg', 'bytes=-3').text(), '789');
  assert.equal(rangeResponse(buf, 'audio/mpeg', 'bytes=10-').status, 416);
  assert.equal(rangeResponse(buf, 'audio/mpeg').status, 200);
  assert.equal(rangeResponse(null, 'audio/mpeg').status, 404);
});

// ------------------------------------------------------------ the routes ---

/** The real routes over the demo backends, with every fetch in the process watched. */
async function demoApp(signingSecret = SECRET) {
  // Built exactly as routes.ts builds it: mediaBackends() picks the backends AND the secret.
  const { media, books, secret } = mediaBackends(true, signingSecret, () => { throw new Error('no real clients in demo mode'); });
  const a = Fastify();
  a.decorateRequest('principal', null);
  a.addHook('preHandler', async (req) => { req.principal = { sub: 's', user: req.headers['x-user'] ?? 'reviewer', role: 'admin', device: null }; });
  const audit = { log: () => {} };
  const gate = (req) => req.principal;
  registerMoviesRoutes(a, { media, audit, gate, signingSecret: secret });
  registerBooksRoutes(a, { books, audit, gate, signingSecret: secret });
  registerMediaDemoRoutes(a, media, secret);
  const get = async (url, headers = {}) => a.inject({ method: 'GET', url, headers });
  const post = async (url, body, headers = {}) => a.inject({ method: 'POST', url, payload: body, headers });
  return { a, get, post, media, books };
}

const realFetch = globalThis.fetch;
const fetched = [];
globalThis.fetch = async (url, ...rest) => { fetched.push(String(url)); return realFetch(url, ...rest); };

test('audiobooks: home, detail, play, seek a file, sync and close, resume', async () => {
  const { get, post } = await demoApp();
  const st = (await get('/api/v1/books/status')).json();
  assert.equal(st.demo, true);
  const home = (await get('/api/v1/books/home')).json();
  assert.equal(home.sample, true);
  assert.deepEqual(home.continue_listening.map((b) => b.id), ['demo-keeper']);
  assert.equal(home.recent.length, DEMO_BOOKS.length);
  assert.deepEqual(home.series.map((s) => s.books.map((b) => b.series.sequence)), [['1', '2']]);
  assert.equal((await get('/api/v1/books/items?sort=author&q=placeholder')).json().total, 2);

  const guide = (await get('/api/v1/books/items/demo-guide')).json();
  assert.equal(guide.chapters.length, 3, 'single-file book has its embedded chapters');
  const keeper = (await get('/api/v1/books/items/demo-keeper')).json();
  assert.deepEqual(keeper.chapters.map((c) => c.index), [0, 1, 2], 'one chapter per file');
  const cover = await get(keeper.cover_url);
  assert.equal(cover.statusCode, 200);
  assert.equal(cover.headers['content-type'], 'image/jpeg');

  const s = (await post('/api/v1/books/items/demo-keeper/play', { device: 'casa-web' })).json();
  assert.equal(s.position_sec, 101);
  assert.equal(s.tracks.length, 3);
  const part = await get(s.tracks[1].url, { range: 'bytes=0-99' });
  assert.equal(part.statusCode, 206);
  assert.equal(part.headers['content-length'], '100');
  assert.match(part.headers['content-range'], /^bytes 0-99\/\d+$/);
  assert.equal(part.headers['content-type'], 'audio/mpeg');
  const tampered = await get(s.tracks[1].url.replace('/2?', '/3?'));
  assert.equal(tampered.statusCode, 403);

  assert.equal((await post('/api/v1/books/playback/sync', { session_id: s.session_id, position_sec: 150, time_listened_sec: 15 })).statusCode, 200);
  // another person cannot touch this session
  assert.equal((await post('/api/v1/books/playback/sync', { session_id: s.session_id, position_sec: 1 }, { 'x-user': 'someone' })).statusCode, 404);
  await post('/api/v1/books/playback/close', { session_id: s.session_id, position_sec: 160, time_listened_sec: 3 });
  const again = (await post('/api/v1/books/items/demo-keeper/play', {})).json();
  assert.equal(again.position_sec, 160, 'resume picks up where the last session closed');

  // the end of the book marks it finished, and it leaves Continue Listening
  await post('/api/v1/books/playback/close', { session_id: again.session_id, position_sec: 211 });
  assert.equal((await get('/api/v1/books/home')).json().continue_listening.length, 0);
  // per person: someone else's shelf is untouched
  assert.equal((await get('/api/v1/books/home', { 'x-user': 'someone' })).json().continue_listening.length, 1);
  assert.equal((await get('/api/v1/books/items/nope')).statusCode, 404);

  // Mark finished and back, without a session.
  const mark = async (finished) => (await post('/api/v1/books/items/demo-keeper/finished', { finished }, { 'x-user': 'someone' })).json().progress;
  assert.equal((await mark(true)).finished, true);
  assert.equal((await get('/api/v1/books/home', { 'x-user': 'someone' })).json().continue_listening.length, 0);
  const undone = await mark(false);
  assert.equal(undone.finished, false);
  assert.equal(undone.position_sec, 101);
});

test('the live demo has NO signing secret, and covers, audio, posters and the clip still load', async () => {
  // docker-compose.yml gives casa-demo no CASA_SIGNING_SECRET (test/demo.test.mjs
  // asserts it). With the empty secret passed through, every signed byte route
  // answered 403 on demo.devswartz.com on 2026-12-03 while the suite (which
  // always had a secret) was green.
  const routes = readFileSync(join(root, 'src/routes.ts'), 'utf8');
  for (const r of ['registerMoviesRoutes', 'registerBooksRoutes', 'registerMediaDemoRoutes']) {
    assert.match(routes, new RegExp(`${r}\\(app,[^\\n]*mb\\.secret`), `${r} must use the secret mediaBackends chose`);
  }
  const a1 = mediaBackends(true, '', () => { throw new Error('no'); });
  const a2 = mediaBackends(true, '', () => { throw new Error('no'); });
  assert.ok(a1.secret.length >= 32 && a1.secret !== a2.secret, 'a random secret per process');
  assert.equal(mediaBackends(true, SECRET, () => { throw new Error('no'); }).secret, SECRET);

  const { get, post } = await demoApp('');
  const keeper = (await get('/api/v1/books/items/demo-keeper')).json();
  assert.equal((await get(keeper.cover_url)).statusCode, 200);
  const s = (await post('/api/v1/books/items/demo-keeper/play', {})).json();
  assert.equal((await get(s.tracks[0].url, { range: 'bytes=0-9' })).statusCode, 206);
  const h = (await get('/api/v1/movies/home')).json();
  assert.equal((await get(`${h.latest[0].images.poster}&w=320`)).statusCode, 200);
  const p = (await post(`/api/v1/movies/items/${h.resume[0].id}/play`, {})).json();
  const clip = await get(p.url, { range: 'bytes=0-9' });
  assert.equal(clip.statusCode, 206, 'the sample clip plays without a configured secret');
});

test('movies & tv: home, detail, seasons, play the clip, progress and resume', async () => {
  const { get, post } = await demoApp();
  const h = (await get('/api/v1/movies/home')).json();
  assert.equal(h.sample, true, 'home tells the screen to show the Sample library note');
  assert.deepEqual(h.libraries.map((l) => l.kind), ['movies', 'tvshows']);
  assert.deepEqual(h.resume.map((i) => i.name), ['The Quiet Orbit', 'Interference']);
  assert.deepEqual(h.next_up.map((i) => `${i.series_name} ${i.season}x${i.episode}`), ['Kitchen Table Science 1x2']);
  assert.equal(h.latest.length, DEMO_MOVIES.length + DEMO_SERIES.length);
  const poster = await get(`${h.latest[0].images.poster}&w=320`);
  assert.equal(poster.statusCode, 200);
  assert.equal(poster.headers['content-type'], 'image/jpeg');

  const lib = (await get(`/api/v1/movies/libraries/${h.libraries[0].id}/items?sort=name`)).json();
  assert.equal(lib.total, DEMO_MOVIES.length);
  const show = h.latest.find((i) => i.type === 'Series');
  const seasons = (await get(`/api/v1/movies/series/${show.id}/seasons`)).json().items;
  assert.deepEqual(seasons.map((s) => s.name), ['Season 1', 'Season 2']);
  const eps = (await get(`/api/v1/movies/series/${show.id}/episodes?season_id=${seasons[1].id}`)).json().items;
  assert.equal(eps.length, 3);
  assert.equal((await get(`/api/v1/movies/next-up?series_id=${show.id}&limit=1`)).json().items[0].name, 'Interference');
  assert.equal((await get('/api/v1/movies/search?q=orbit')).json().items[0].name, 'The Quiet Orbit');

  const movie = h.resume[0];
  const d = (await get(`/api/v1/movies/items/${movie.id}`)).json();
  assert.equal(d.media.container, 'mp4');
  assert.equal(d.media.video.codec, 'h264');
  const s = (await post(`/api/v1/movies/items/${movie.id}/play`, { start_sec: movie.position_sec })).json();
  assert.equal(s.method, 'direct');
  assert.equal(s.kind, 'file');
  assert.match(s.url, /^\/api\/v1\/s\/movies\/demo\/video\/sample\.mp4\?exp=\d+&sig=/);
  const bytes = await get(s.url, { range: 'bytes=0-1023' });
  assert.equal(bytes.statusCode, 206);
  assert.equal(bytes.headers['content-type'], 'video/mp4');
  assert.equal(bytes.rawPayload.length, 1024);
  assert.equal((await get(s.url.replace(/sig=[^&]+/, 'sig=x'))).statusCode, 403);

  const rep = (kind, pos) => post(`/api/v1/movies/playback/${kind}`, { item_id: movie.id, play_session_id: s.play_session_id, position_sec: pos });
  assert.equal((await rep('playing', 7)).json().ok, true);
  await rep('progress', 12);
  assert.equal((await get(`/api/v1/movies/items/${movie.id}`)).json().position_sec, 12);
  await rep('stopped', 19.5);
  const after = (await get(`/api/v1/movies/items/${movie.id}`)).json();
  assert.equal(after.played, true, '90%+ on stop counts as watched, as in Jellyfin');
  assert.deepEqual((await get('/api/v1/movies/resume')).json().items.map((i) => i.name), ['Interference']);
  assert.equal((await get(`/api/v1/movies/items/${'0'.repeat(32)}`)).statusCode, 404);
});

test('discover and requests: every status, and a request goes nowhere', async () => {
  const { get, post } = await demoApp();
  const all = (await get('/api/v1/movies/discover')).json().results;
  const labels = new Set(all.map((t) => t.status.label));
  for (const l of ['Available', 'Downloading 42%', 'Requested', 'Requested (awaiting approval)', 'Not available yet']) {
    assert.ok(labels.has(l), `Discover shows no "${l}" title`);
  }
  const available = all.find((t) => t.status.state === 'available');
  assert.ok(available.status.library_item_id, 'an Available title can be played from the library');
  assert.equal((await get(`/api/v1/movies/items/${available.status.library_item_id}`)).statusCode, 200);
  assert.ok(all.every((t) => t.poster && t.poster.startsWith('/api/v1/s/movies/img/')), 'posters are the generated ones, never TMDB');
  assert.equal((await get('/api/v1/movies/discover?kind=upcoming_movies')).json().results.length, 1);
  assert.equal((await get('/api/v1/movies/discover?kind=nope')).statusCode, 400);

  const before = (await get('/api/v1/movies/requests')).json().requests;
  assert.equal(before.length, 3);
  const want = all.find((t) => t.type === 'tv' && t.status.state === 'not_available');
  const r = (await post('/api/v1/movies/requests', { type: 'tv', tmdb_id: want.tmdb_id, seasons: [1] })).json();
  assert.equal(r.status.label, 'Requested');
  const t = (await get(`/api/v1/movies/discover/tv/${want.tmdb_id}`)).json();
  assert.deepEqual(t.seasons.map((x) => x.status), ['requested', 'not_available']);
  const mine = (await get('/api/v1/movies/requests')).json().requests;
  assert.equal(mine[0].tmdb_id, want.tmdb_id);
  assert.equal(mine[0].title, want.title);
  assert.equal((await get('/api/v1/movies/requests', { 'x-user': 'someone' })).json().requests.length, 3, 'requests are per person');
  assert.equal((await get('/api/v1/movies/discover/movie/1')).statusCode, 404);
});

test('a download in the demo creeps up a point a minute and never finishes', async () => {
  let now = Date.UTC(2026, 11, 3);
  const m = new DemoMedia(SECRET, undefined, () => now);
  const pct = async () => (await m.discover('reviewer', 'trending')).results.find((t) => t.status.state === 'downloading').status.percent;
  assert.equal(await pct(), 42);
  now += 10 * 60_000;
  assert.equal(await pct(), 52);
  now += 1000 * 60_000;
  assert.equal(await pct(), 99);
});

test('a forgotten override fails loudly instead of contacting an upstream', async () => {
  const m = new DemoMedia(SECRET);
  await assert.rejects(m.serverTokenOwner(), /never contacted in demo mode|unreachable/);
});

test('nothing above fetched anything from anywhere', async () => {
  // Every route test in this file ran with global fetch watched.
  assert.deepEqual(fetched, []);
  // POSITIVE CONTROL: the watch does see a fetch, so [] above means none happened.
  await fetch('data:text/plain,x');
  assert.deepEqual(fetched, ['data:text/plain,x']);
});

// ---------------------------------------------------------------------- UI ---

test('the screens say "Sample library" only when the server says sample', () => {
  assert.match(sampleNoteHtml('audiobooks'), /Sample library/);
  const empty = { continuing: [], recent: [], series: [] };
  const book = { id: 'b', title: 'T', author: 'A', cover_url: null, duration_sec: 60, progress: { position_sec: 0, finished: false, fraction: 0 }, series: null };
  assert.match(homeHtml({ ...empty, recent: [book], sample: true }), /Sample library/);
  assert.doesNotMatch(homeHtml({ ...empty, recent: [book] }), /Sample library/);
  const mh = { libraries: [], resume: [], next_up: [], latest: [] };
  assert.match(libraryHomeHtml({ ...mh, sample: true }), /Sample library/);
  assert.doesNotMatch(libraryHomeHtml(mh), /Sample library/);
});
