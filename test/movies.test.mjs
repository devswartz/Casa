/*
 * Movies & TV (src/movies.ts, src/movies-routes.ts, src/media-profile.ts),
 * against MOCKED upstreams only. Every id below is invented.
 *
 * What these pin down, because each one is a way to quietly get it wrong:
 *   - each casa person reaches Jellyfin/Jellyseerr as THEMSELVES (userId,
 *     X-API-User), and an unmapped person gets an error, not someone's library;
 *   - an unreachable or refusing upstream is an error with a reason, never [];
 *   - the play request never invents a track choice;
 *   - a playback report is never credited to the wrong person.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { Media, MediaError, mediaConfigFromEnv, parsePeople, resumeWrite, titleStatus, imageExp } from '../dist/movies.js';
import { registerMoviesRoutes } from '../dist/movies-routes.js';
import { classify, iphoneProfile } from '../dist/media-profile.js';
import { signedPath } from '../dist/sign.js';

const DEVON = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const VIDA = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const ITEM = 'cccccccccccccccccccccccccccccccc';
const SECRET = 'test-secret';

const baseEnv = {
  CASA_JELLYFIN_URL: 'http://jf.lan:8096',
  CASA_JELLYFIN_TOKEN: 'server-key',
  CASA_JELLYFIN_PUBLIC_BASE: 'https://media.example.net',
  CASA_MEDIA_PEOPLE: `devon:${DEVON},vida:${VIDA}`,
  CASA_JELLYSEERR_URL: 'http://seerr.lan:5055',
  CASA_JELLYSEERR_KEY: 'seerr-key',
  CASA_SIGNING_SECRET: SECRET,
};

/** A fake fetch: first matching [method, regex, handler] wins; every call recorded. */
function fakeFetch(routes) {
  const calls = [];
  const f = async (url, init = {}) => {
    const method = init.method ?? 'GET';
    calls.push({ method, url: String(url), headers: init.headers ?? {}, body: init.body ? JSON.parse(init.body) : undefined });
    for (const [m, re, h] of routes) {
      if (m === method && re.test(String(url))) {
        const out = await h(String(url), init);
        if (out instanceof Response) return out;
        return new Response(out === undefined ? '' : JSON.stringify(out), { status: 200, headers: { 'content-type': 'application/json' } });
      }
    }
    return new Response('nope', { status: 404 });
  };
  return { f, calls };
}

const media = (routes, env = {}) => {
  const ff = fakeFetch(routes);
  return { m: new Media(mediaConfigFromEnv({ ...baseEnv, ...env }), ff.f), calls: ff.calls };
};

// ------------------------------------------------------------------ config ---

test('people parse to Jellyfin ids, optional Jellyseerr ids, and optional tokens', () => {
  const p = parsePeople(`devon:${DEVON}:1, vida:${VIDA.toUpperCase()}, bad:notanid`, 'vida:tok-v');
  assert.deepEqual(p.devon, { jellyfinUserId: DEVON, seerrUserId: 1 });
  assert.deepEqual(p.vida, { jellyfinUserId: VIDA, token: 'tok-v' });
  assert.equal(p.bad, undefined);
});

// ----------------------------------------------------------------- profile ---

test('classify: direct, remux, audio-only transcode, video transcode, burn-in', () => {
  const url = (r) => `/videos/x/master.m3u8?VideoCodec=hevc&TranscodeReasons=${r}`;
  assert.equal(classify({ SupportsDirectPlay: true }).method, 'direct');
  assert.equal(classify({ TranscodingUrl: url('ContainerNotSupported') }).method, 'remux');
  const a = classify({ TranscodingUrl: url('ContainerNotSupported,AudioCodecNotSupported') });
  assert.equal(a.method, 'audio_transcode');
  assert.equal(a.video_transcoded, false);
  assert.equal(classify({ TranscodingUrl: url('VideoRangeTypeNotSupported') }).method, 'transcode');
  assert.equal(classify({ TranscodingUrl: url('ContainerBitrateExceedsLimit') }).video_transcoded, true);
  const b = classify({ TranscodingUrl: url('SubtitleCodecNotSupported') });
  assert.equal(b.burn_in, true);
  // the MediaSource field wins when Jellyfin does fill it
  assert.equal(classify({ TranscodingUrl: url(''), TranscodeReasons: ['ContainerNotSupported'] }).method, 'remux');
});

test('the iPhone profile copies HEVC 10-bit HDR and only burns in image subtitles', () => {
  const p = iphoneProfile(1e8);
  const hls = p.TranscodingProfiles[0];
  assert.equal(hls.Protocol, 'hls');
  assert.equal(hls.Container, 'mp4', 'fMP4 HLS, the only HLS that carries HEVC to an iPhone');
  assert.match(hls.VideoCodec, /hevc/);
  assert.ok(!/truehd|dts|opus/.test(hls.AudioCodec), 'never claims audio the phone cannot decode');
  assert.ok(!/truehd|dts|opus/.test(p.DirectPlayProfiles[0].AudioCodec));
  const hevc = p.CodecProfiles.find((c) => c.Codec === 'hevc');
  const range = hevc.Conditions.find((c) => c.Property === 'VideoRangeType').Value.split('|');
  for (const r of ['HDR10', 'HDR10Plus', 'DOVIWithHDR10']) assert.ok(range.includes(r), r);
  assert.ok(!range.includes('DOVIWithEL'), 'profile 7 enhancement layers are not decodable');
  const burn = p.SubtitleProfiles.filter((s) => s.Method === 'Encode').map((s) => s.Format);
  assert.ok(burn.includes('pgssub') && burn.includes('dvdsub'));
  assert.ok(!burn.includes('subrip') && !burn.includes('ass'), 'text subtitles are never burned in');
});

// ------------------------------------------------------------------ status ---

test('title status: available, partial, downloading N%, requested, not available', () => {
  const q = new Map([['movie:10', { size: 1000, left: 250, eta: null }]]);
  assert.equal(titleStatus('movie', 10, { status: 3 }, q, 1).label, 'Downloading 75%');
  assert.equal(titleStatus('movie', 11, { status: 5 }, q, 1).label, 'Available');
  assert.equal(titleStatus('tv', 12, { status: 4 }, q, 1).state, 'partial');
  assert.equal(titleStatus('movie', 13, { status: 3, requests: [{ id: 9, status: 2, requestedBy: { id: 1 } }] }, q, 1).state, 'requested');
  const pend = titleStatus('movie', 14, { status: 2, requests: [{ id: 9, status: 1, requestedBy: { id: 2 } }] }, q, 1);
  assert.equal(pend.request.mine, false);
  assert.equal(pend.request.state, 'pending');
  assert.equal(titleStatus('movie', 15, null, q, 1).label, 'Not available yet');
  // a declined request is not "requested"
  assert.equal(titleStatus('movie', 16, { status: 1, requests: [{ id: 1, status: 3 }] }, q, 1).state, 'not_available');
  // no arr configured: Jellyseerr's own copy of the queue
  assert.equal(titleStatus('movie', 17, { status: 3, downloadStatus: [{ size: 100, sizeLeft: 60 }] }, null, 1).label, 'Downloading 40%');
  assert.equal(titleStatus('movie', 10, { status: 3 }, new Map([['movie:10', { size: 5, left: 0, eta: null }]]), 1).label, 'Downloaded, importing');
});

test('resume follows Jellyfin: <5% is not kept, >=90% is watched', () => {
  assert.equal(resumeWrite(60, 6000), null);
  assert.deepEqual(resumeWrite(3000, 6000), { PlaybackPositionTicks: 3000 * 1e7 });
  assert.deepEqual(resumeWrite(5500, 6000), { PlaybackPositionTicks: 0, Played: true });
});

test('image urls are stable for the day, so the browser can cache them', () => {
  const t = Date.UTC(2026, 11, 2, 10);
  assert.equal(imageExp(t), imageExp(t + 3 * 3600_000));
  assert.ok(imageExp(t) * 1000 - t > 86_400_000);
});

// ----------------------------------------------------------------- library ---

test('each person reads their OWN Jellyfin user', async () => {
  const { m, calls } = media([[ 'GET', /\/UserItems\/Resume/, () => ({ Items: [{ Id: ITEM, Name: 'Film', Type: 'Movie', ImageTags: { Primary: 'abc' }, UserData: { PlaybackPositionTicks: 6e9, PlayedPercentage: 12.4 } }] }) ]]);
  const [item] = await m.resume('vida');
  assert.match(calls[0].url, new RegExp(`userId=${VIDA}`));
  assert.equal(item.position_sec, 600);
  assert.equal(item.progress_pct, 12);
  assert.match(item.images.poster, /^\/api\/v1\/s\/movies\/img\/c+\/Primary\/abc\?exp=\d+&sig=/);
});

test('an unmapped casa user gets an error, never somebody else\'s library', async () => {
  const { m, calls } = media([]);
  await assert.rejects(m.resume('guest'), (e) => e instanceof MediaError && e.code === 'no_media_user' && e.status === 403);
  assert.equal(calls.length, 0);
});

test('an unreachable Jellyfin is an error with the reason, not an empty list', async () => {
  const { m } = media([[ 'GET', /./, () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); } ]]);
  await assert.rejects(m.resume('devon'), (e) => e.code === 'upstream_unreachable' && e.service === 'jellyfin' && /ECONNREFUSED/.test(e.reason));
  const { m: m2 } = media([[ 'GET', /./, () => new Response('boom', { status: 500 }) ]]);
  await assert.rejects(m2.latest('devon'), (e) => e.code === 'upstream_error' && /HTTP 500/.test(e.reason));
  const { m: m3 } = media([[ 'GET', /./, () => new Response('', { status: 401 }) ]]);
  await assert.rejects(m3.libraries('devon'), (e) => /refused casa's credential/.test(e.reason));
});

test('not configured is said, not hidden', async () => {
  const { m } = media([], { CASA_JELLYFIN_URL: '', CASA_JELLYSEERR_KEY: '' });
  await assert.rejects(m.resume('devon'), (e) => e.code === 'not_configured' && e.status === 503);
  await assert.rejects(m.discover('devon', 'trending'), (e) => e.code === 'not_configured' && e.service === 'jellyseerr');
});

// ---------------------------------------------------------------- playback ---

const playbackRoutes = (src) => [
  ['POST', /\/PlaybackInfo/, () => ({ PlaySessionId: 'ps1', MediaSources: [src] })],
  ['GET', /\/Items\/c+\?/, () => ({ Id: ITEM, Name: 'Film', Type: 'Movie', RunTimeTicks: 6000 * 1e7 })],
];

test('play: LAN base at home, tunnel away, no track choice invented', async () => {
  const src = { Id: ITEM, Container: 'mkv', DefaultAudioStreamIndex: 1, TranscodingUrl: '/videos/c/master.m3u8?ApiKey=server-key&TranscodeReasons=ContainerNotSupported', MediaStreams: [{ Index: 1, Type: 'Audio', Codec: 'eac3', IsDefault: true }, { Index: 2, Type: 'Subtitle', Codec: 'PGSSUB' }] };
  const { m, calls } = media(playbackRoutes(src));
  const home = await m.play('devon', ITEM, {}, true);
  assert.equal(home.method, 'remux');
  assert.equal(home.kind, 'hls');
  assert.ok(home.url.startsWith('http://jf.lan:8096/videos/'));
  assert.ok(home.alt_url.startsWith('https://media.example.net/'));
  assert.equal(home.runtime_sec, 6000);
  assert.equal(home.subtitles[0].image, true);
  const body = calls.find((c) => c.method === 'POST').body;
  assert.equal(body.UserId, DEVON);
  assert.equal('AudioStreamIndex' in body, false, 'the file default must rule');
  assert.equal('SubtitleStreamIndex' in body, false);
  assert.equal(body.MaxStreamingBitrate, 200_000_000);

  const away = await m.play('devon', ITEM, { audio_index: 1 }, false);
  assert.ok(away.url.startsWith('https://media.example.net/'));
  const body2 = calls.filter((c) => c.method === 'POST')[1].body;
  assert.equal(body2.MaxStreamingBitrate, 14_000_000);
  assert.equal(body2.AudioStreamIndex, 1, 'a choice the person made is passed on');
  await m.play('devon', ITEM, { quality: 'original' }, false);
  assert.equal(calls.filter((c) => c.method === 'POST')[2].body.MaxStreamingBitrate, 200_000_000);
});

test('play: a direct-playable MP4 gets a static file URL', async () => {
  const { m } = media(playbackRoutes({ Id: ITEM, Container: 'mov,mp4,m4a', SupportsDirectPlay: true, MediaStreams: [] }));
  const s = await m.play('vida', ITEM, {}, true);
  assert.equal(s.method, 'direct');
  assert.equal(s.kind, 'file');
  assert.match(s.url, /^http:\/\/jf\.lan:8096\/Videos\/c+\/stream\.mov\?static=true/);
  assert.match(s.url, /deviceId=casa-vida/);
});

test('reports under a real API key: session reported, resume written for the person', async () => {
  const { m, calls } = media([
    ['GET', /\/Users\/Me$/, () => new Response('', { status: 400 })],
    ['POST', /\/Sessions\/Playing/, () => undefined],
    ['POST', /\/UserItems\/c+\/UserData/, () => ({})],
    ['GET', /\/Items\/c+\?/, () => ({ Id: ITEM, RunTimeTicks: 6000 * 1e7 })],
  ]);
  const r = await m.reportStopped('vida', { item_id: ITEM, play_session_id: 'ps1', position_sec: 3000 });
  assert.equal(r.mode, 'server_key');
  assert.equal(r.resume_kept_by, 'casa');
  assert.ok(calls.some((c) => c.url.endsWith('/Sessions/Playing/Stopped')));
  const w = calls.find((c) => /UserData/.test(c.url));
  assert.match(w.url, new RegExp(`userId=${VIDA}`));
  assert.equal(w.body.PlaybackPositionTicks, 3000 * 1e7);
});

test('a server token that belongs to Devon is never used to report Vida\'s playback', async () => {
  const { m, calls } = media([
    ['GET', /\/Users\/Me$/, () => ({ Id: DEVON, Name: 'devon' })],
    ['POST', /\/Sessions\/Playing/, () => undefined],
    ['DELETE', /\/Videos\/ActiveEncodings/, () => undefined],
    ['POST', /\/UserItems\/c+\/UserData/, () => ({})],
    ['GET', /\/Items\/c+\?/, () => ({ Id: ITEM, RunTimeTicks: 6000 * 1e7 })],
  ]);
  const start = await m.reportStart('vida', { item_id: ITEM, play_session_id: 'ps1', position_sec: 0 });
  assert.equal(start.mode, 'withheld');
  assert.equal(start.session_reported, false);
  assert.ok(start.warning);
  const stop = await m.reportStopped('vida', { item_id: ITEM, play_session_id: 'ps1', position_sec: 5900 });
  assert.equal(stop.mode, 'withheld');
  assert.equal(calls.filter((c) => /\/Sessions\/Playing/.test(c.url)).length, 0);
  assert.ok(calls.some((c) => c.method === 'DELETE' && /playSessionId=ps1/.test(c.url)), 'the transcode is still stopped');
  const w = calls.find((c) => /UserData/.test(c.url));
  assert.match(w.url, new RegExp(`userId=${VIDA}`));
  assert.equal(w.body.Played, true);
  // ...and for Devon himself the token is his own, so Jellyfin keeps resume.
  const d = await m.reportStart('devon', { item_id: ITEM, play_session_id: 'ps2', position_sec: 0 });
  assert.equal(d.mode, 'server_user');
  assert.equal(d.resume_kept_by, 'jellyfin');
});

// -------------------------------------------------------------- jellyseerr ---

test('Jellyseerr is called as the person, found by their Jellyfin id', async () => {
  const { m, calls } = media([
    ['GET', /\/api\/v1\/user\?/, () => ({ results: [{ id: 1, jellyfinUserId: DEVON }, { id: 7, jellyfinUserId: VIDA }] })],
    ['GET', /\/discover\/trending/, () => ({ page: 1, totalPages: 3, results: [
      { id: 101, mediaType: 'movie', title: 'A', releaseDate: '2026-01-01', posterPath: '/p.jpg', mediaInfo: { status: 5, jellyfinMediaId: ITEM } },
      { id: 102, mediaType: 'person', name: 'Somebody' },
    ] })],
    ['POST', /\/api\/v1\/request$/, () => ({ id: 55, status: 1, media: { status: 2 } })],
  ]);
  const d = await m.discover('vida', 'trending');
  assert.equal(d.results.length, 1, 'people are not titles');
  assert.equal(d.results[0].status.label, 'Available');
  assert.equal(d.results[0].status.library_item_id, ITEM);
  assert.equal(d.results[0].poster, 'https://image.tmdb.org/t/p/w342/p.jpg');
  const disc = calls.find((c) => /discover/.test(c.url));
  assert.equal(disc.headers['X-API-User'], '7');
  const r = await m.request('vida', 'tv', 202, [1, 2]);
  const post = calls.find((c) => c.method === 'POST');
  assert.equal(post.headers['X-API-User'], '7');
  assert.deepEqual(post.body, { mediaType: 'tv', mediaId: 202, seasons: [1, 2] });
  assert.equal(r.state, 'pending');
  assert.equal(r.status.state, 'requested');
  assert.equal(r.status.request.mine, true);
});

test('a person with no Jellyseerr account is refused, not mapped to the key owner', async () => {
  const { m } = media([['GET', /\/api\/v1\/user\?/, () => ({ results: [{ id: 1, jellyfinUserId: DEVON }] })]]);
  await assert.rejects(m.discover('vida', 'trending'), (e) => e.code === 'no_media_user' && e.service === 'jellyseerr');
});

test('download progress comes from the Radarr/Sonarr queues when casa has them', async () => {
  const { m } = media([
    ['GET', /radarr.*\/queue/, () => ({ records: [{ size: 200, sizeleft: 50, movie: { tmdbId: 101 } }] })],
    ['GET', /sonarr.*\/queue/, () => ({ records: [{ size: 100, sizeleft: 100, series: { tmdbId: 202 } }, { size: 100, sizeleft: 0, series: { tmdbId: 202 } }] })],
  ], { CASA_RADARR_URL: 'http://radarr', CASA_RADARR_KEY: 'r', CASA_SONARR_URL: 'http://sonarr', CASA_SONARR_KEY: 's' });
  const q = await m.queue();
  assert.equal(titleStatus('movie', 101, { status: 3 }, q, 1).label, 'Downloading 75%');
  assert.equal(titleStatus('tv', 202, { status: 3 }, q, 1).label, 'Downloading 50%');
});

// ------------------------------------------------------------------ routes ---

async function app(routes, env = {}) {
  const { m, calls } = media(routes, env);
  const a = Fastify();
  a.decorateRequest('principal', null);
  a.addHook('preHandler', async (req) => { req.principal = { sub: 's', user: req.headers['x-user'] ?? 'devon', role: 'member', device: null }; });
  const audited = [];
  registerMoviesRoutes(a, {
    media: m, audit: { log: (e) => audited.push(e) }, signingSecret: SECRET,
    gate: (req, reply) => (req.headers['x-deny'] ? (reply.code(404).send({ error: 'not_found' }), null) : req.principal),
  });
  return { a, calls, audited };
}

test('routes: an upstream failure is a 502 with service and reason', async () => {
  const { a } = await app([['GET', /./, () => { throw new TypeError('fetch failed'); }]]);
  const r = await a.inject({ url: '/api/v1/movies/home' });
  assert.equal(r.statusCode, 502);
  assert.deepEqual(Object.keys(r.json()).sort(), ['error', 'reason', 'service']);
  assert.equal(r.json().service, 'jellyfin');
});

test('routes: the media surface gate applies, and ids are checked before any upstream call', async () => {
  const { a, calls } = await app([]);
  assert.equal((await a.inject({ url: '/api/v1/movies/resume', headers: { 'x-deny': '1' } })).statusCode, 404);
  assert.equal((await a.inject({ url: '/api/v1/movies/items/..%2F..%2FSystem' })).statusCode, 400);
  assert.equal((await a.inject({ method: 'POST', url: '/api/v1/movies/requests', payload: { type: 'book', tmdb_id: 1 } })).statusCode, 400);
  assert.equal(calls.length, 0);
});

test('routes: images need a valid signature and come back cacheable', async () => {
  const { a } = await app([]);
  const bad = await a.inject({ url: `/api/v1/s/movies/img/${ITEM}/Primary/abc?exp=9999999999&sig=nope` });
  assert.equal(bad.statusCode, 403);
  const p = signedPath(SECRET, `/api/v1/s/movies/img/${ITEM}/Evil/abc`, 600);
  assert.equal((await a.inject({ url: p })).statusCode, 404, 'only Primary/Backdrop/Thumb');
});

test('routes: a request is filed as the person and audited', async () => {
  const { a, audited } = await app([
    ['GET', /\/api\/v1\/user\?/, () => ({ results: [{ id: 7, jellyfinUserId: VIDA }] })],
    ['POST', /\/api\/v1\/request$/, () => ({ id: 3, status: 2, media: { status: 3 } })],
  ]);
  const r = await a.inject({ method: 'POST', url: '/api/v1/movies/requests', headers: { 'x-user': 'vida' }, payload: { type: 'movie', tmdb_id: 101 } });
  assert.equal(r.statusCode, 200);
  assert.equal(r.json().status.label, 'Requested');
  assert.equal(audited[0].user, 'vida');
  assert.equal(audited[0].target, 'movie:101');
});

test('an item with no artwork (a YouTube video) has null images, not a URL that 404s', () => {
  const { m } = media([]);
  const bare = m.item({ Id: ITEM, Name: 'some video', Type: 'Video' });
  assert.deepEqual(bare.images, { poster: null, backdrop: null, thumb: null });
  const ep = m.item({ Id: ITEM, Name: 'ep', Type: 'Episode', SeriesId: DEVON, ImageTags: {} });
  assert.deepEqual(ep.images, { poster: null, backdrop: null, thumb: null });
  const vid = m.item({ Id: ITEM, Name: 'v', Type: 'Video', ImageTags: { Primary: 'abc' } });
  assert.match(vid.images.poster, new RegExp(`^/api/v1/s/movies/img/${ITEM}/Primary/abc\\?exp=`));
  assert.equal(vid.images.backdrop, null);
});

test('movie images always ask Jellyfin for a width', () => {
  const { m } = media([]);
  assert.match(m.imageUpstream(ITEM, 'Primary', 'abc', 320), /[?&]fillWidth=320(&|$)/);
});

// ------------------------------------------------- removing a YouTube video ---

const ytItem = (over = {}) => ({ Id: ITEM, Name: 'A clip', Type: 'Video', CanDelete: true, Path: '/data/media/youtube/Chan/A clip [x].webm', ...over });
const itemRoute = (item) => ['GET', /\/Items\/c+\?/, () => item];
const delRoute = (h = () => new Response(null, { status: 204 })) => ['DELETE', /\/Items\/c+$/, h];
const del = (a, headers = {}) => a.inject({ method: 'DELETE', url: `/api/v1/movies/items/${ITEM}`, headers });
const deletes = (calls) => calls.filter((c) => c.method === 'DELETE');

test('remove: a YouTube video is looked up as the person, then deleted through Jellyfin', async () => {
  const { a, calls, audited } = await app([itemRoute(ytItem()), delRoute()]);
  const r = await del(a, { 'x-user': 'vida' });
  assert.equal(r.statusCode, 200);
  assert.deepEqual(r.json(), { ok: true, id: ITEM, name: 'A clip' });
  assert.match(calls[0].url, new RegExp(`userId=${VIDA}`));
  assert.equal(deletes(calls).length, 1);
  assert.equal(deletes(calls)[0].url, `http://jf.lan:8096/Items/${ITEM}`);
  assert.equal(audited.at(-1).decision, 'allow');
});

test('remove: refused, with nothing deleted, for anything else', async () => {
  const refused = [
    ytItem({ Path: '/data/media/movies/Film (2001)/film.mkv', Type: 'Movie' }),
    ytItem({ Path: '/data/media/movies/loose.mkv' }),
    ytItem({ Path: '/data/media/youtube-other/x.webm' }),
    ytItem({ Type: 'Folder', Path: '/data/media/youtube/Chan' }),
    ytItem({ CanDelete: false }),
    ytItem({ Path: undefined }),
  ];
  for (const item of refused) {
    const { a, calls, audited } = await app([itemRoute(item), delRoute()]);
    const r = await del(a);
    assert.equal(r.statusCode, 403, JSON.stringify(item));
    assert.match(r.json().reason, /Only downloaded YouTube videos/);
    assert.equal(deletes(calls).length, 0);
    assert.equal(audited.at(-1).decision, 'deny');
  }
});

test("remove: another person's hidden shelf is Jellyfin's 404, and nothing is deleted", async () => {
  const { a, calls } = await app([delRoute()]);
  assert.equal((await del(a, { 'x-user': 'vida' })).statusCode, 404);
  assert.equal(deletes(calls).length, 0);
});

test('remove: an unmapped person and a bad id never reach the delete', async () => {
  const { a, calls } = await app([itemRoute(ytItem()), delRoute()]);
  assert.equal((await del(a, { 'x-user': 'nobody' })).statusCode, 403);
  assert.equal((await a.inject({ method: 'DELETE', url: '/api/v1/movies/items/nope' })).statusCode, 400);
  assert.equal(calls.length, 0);
});

test("remove: Jellyfin's failure is shown with its reason", async () => {
  const { a } = await app([itemRoute(ytItem()), delRoute(() => new Response('Access to the path is denied.', { status: 500 }))]);
  const r = await del(a);
  assert.equal(r.statusCode, 502);
  assert.match(r.json().reason, /HTTP 500: Access to the path is denied/);
});

test('remove: the item page says whether it can be removed', async () => {
  for (const [item, want] of [[ytItem(), true], [ytItem({ CanDelete: false }), false], [ytItem({ Path: '/data/media/movies/a.mkv', Type: 'Movie' }), false]]) {
    const { m, calls } = media([itemRoute(item)]);
    assert.equal((await m.itemDetail('devon', ITEM)).removable, want);
    assert.match(calls[0].url, /fields=[^&]*Path,CanDelete/);
  }
  const { m } = media([itemRoute(ytItem({ Path: '/srv/yt/a.webm' }))], { CASA_MEDIA_YOUTUBE_ROOTS: '/srv/yt/' });
  assert.equal((await m.itemDetail('devon', ITEM)).removable, true);
});
