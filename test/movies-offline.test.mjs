/*
 * Offline downloads (src/movies-offline.ts and its Media methods and routes),
 * against MOCKED upstreams only. What must not go wrong quietly:
 *   - the size a person picks is the size they get (Jellyfin shrinks it);
 *   - a download belongs to one person, whoever is signed in later;
 *   - Jellyfin's disk is never filled, and a refusal says why;
 *   - an old offline position never overwrites a newer one.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { Media, mediaConfigFromEnv } from '../dist/movies.js';
import { registerMoviesRoutes } from '../dist/movies-routes.js';
import {
  DownloadLeases, downloadOptions, downloadPath, downloadProfile, mintTicket, planDownload, readTicket, videoRate,
} from '../dist/movies-offline.js';

const DEVON = 'a'.repeat(32), VIDA = 'b'.repeat(32), ITEM = 'c'.repeat(32), PLAY = 'd'.repeat(32);
const SECRET = 'test-secret';
const V4K = { Index: 0, Type: 'Video', Codec: 'hevc', Width: 3840, Height: 1600, BitDepth: 10, BitRate: 40e6, VideoRangeType: 'DOVIWithHDR10', RealFrameRate: 23.976 };
const V1080 = { Index: 0, Type: 'Video', Codec: 'hevc', Width: 1920, Height: 1080, BitDepth: 10, BitRate: 3.6e6, VideoRangeType: 'SDR', RealFrameRate: 23.976 };
const AUDIO = { Index: 1, Type: 'Audio', Codec: 'eac3', BitRate: 640e3, Channels: 6, DisplayTitle: 'English 5.1' };
const TEXT = { Index: 2, Type: 'Subtitle', Codec: 'subrip', DisplayTitle: 'English - SUBRIP', Language: 'eng' };
const PGS = { Index: 3, Type: 'Subtitle', Codec: 'PGSSUB', DisplayTitle: 'English - PGS', Language: 'eng' };
const film = { Id: 'src1', Size: 36e9, Bitrate: 41e6, MediaStreams: [V4K, AUDIO, TEXT, PGS] };
const show = { Id: 'src1', Size: 1.3e9, Bitrate: 4.3e6, MediaStreams: [V1080, AUDIO, TEXT, PGS] };

// ----------------------------------------------------------------- quality ---

/** Jellyfin 10.11.11's ResolutionNormalizer, for H.264 output. */
const jellyfinWidth = (rate, fps) => {
  const ref = rate * (fps <= 30 ? 30 / fps : 1 / Math.sqrt(fps / 30));
  return [[416, 365e3], [640, 730e3], [768, 1.1e6], [960, 3e6], [1280, 6e6], [1920, 13.5e6], [2560, 28e6], [3840, 50e6]].find(([, max]) => ref <= max)[0];
};

test('the bitrate asked for really gives 1080p and 720p at every frame rate', () => {
  assert.equal(jellyfinWidth(4e6, 23.976), 1280, 'plain 4 Mbit/s would come out 720p');
  for (const fps of [23.976, 24, 25, 29.97, 30, 50, 60]) {
    assert.ok(jellyfinWidth(videoRate('standard', fps), fps) >= 1920, `standard ${fps}`);
    assert.ok(jellyfinWidth(videoRate('small', fps), fps) >= 1280, `small ${fps}`);
  }
  assert.ok(videoRate('standard', 23.976) < 4.9e6);
});

test('a big film is converted to the chosen size; its original is refused with the reason', () => {
  const [std, small, orig] = downloadOptions(film, 7620);
  assert.deepEqual([std.copy, std.height, small.copy, small.height], [false, 800, false, 534]);
  assert.ok(std.estimated_bytes > 5e9 && std.estimated_bytes < 5.4e9, String(std.estimated_bytes));
  assert.ok(small.estimated_bytes < std.estimated_bytes * 0.6);
  assert.match(orig.unavailable, /36\.0 GB/);
});

test('a file already about the chosen size is copied, and offered once', () => {
  const opts = downloadOptions(show, 2520);
  assert.deepEqual(opts.map((o) => [o.quality, o.copy]), [['standard', true], ['small', false]]);
  assert.ok(opts[0].estimated_bytes <= show.Size);
});

test('what an iPhone cannot decode is converted, never copied', () => {
  const av1 = { ...show, MediaStreams: [{ ...V1080, Codec: 'av1' }, AUDIO] };
  assert.equal(planDownload(av1, 2520, 'standard').copy, false);
  assert.match(planDownload(av1, 2520, 'original').unavailable, /cannot play/);
  const av1hdr = { ...show, MediaStreams: [{ ...V1080, Codec: 'av1', VideoRangeType: 'HDR10' }, AUDIO] };
  assert.match(planDownload(av1hdr, 2520, 'small').unavailable, /colours/);
  assert.match(planDownload(show, null, 'standard').unavailable, /how long/);
});

test('the profile converts to H.264 only, and never burns subtitles in', () => {
  const p = downloadProfile(planDownload(film, 7620, 'standard'), 5e6);
  assert.equal(p.TranscodingProfiles[0].VideoCodec, 'h264');
  assert.deepEqual(p.DirectPlayProfiles, []);
  assert.ok(p.SubtitleProfiles.length > 0 && p.SubtitleProfiles.every((s) => s.Method === 'Hls'));
  assert.equal(downloadProfile(planDownload(show, 2520, 'standard'), 2e8).TranscodingProfiles[0].VideoCodec, 'h264,hevc');
});

test('the stream URL carries this download\'s own device, bitrate and subtitles', () => {
  const plan = planDownload(film, 7620, 'standard');
  const u = new URL('http://x' + downloadPath('/videos/x/master.m3u8?DeviceId=casa-devon&VideoBitrate=100', plan, 'casa-dl-1', true));
  assert.equal(u.searchParams.get('DeviceId'), 'casa-dl-1');
  assert.equal(u.searchParams.get('VideoBitrate'), String(plan.video_bitrate));
  assert.equal(u.searchParams.get('SubtitleMethod'), 'Hls');
});

// ------------------------------------------------------- tickets and leases ---

test('a ticket round-trips, and a changed or expired one is refused', () => {
  const t = { user: 'vida', item: ITEM, source: 'src1', quality: 'small', subtitle: 2 };
  const raw = mintTicket(SECRET, t);
  assert.deepEqual(readTicket(SECRET, raw), t);
  const [, exp, sig] = raw.split('.');
  const forged = Buffer.from(JSON.stringify(['devon', ITEM, 'src1', 'small', null, 2])).toString('base64url');
  assert.equal(readTicket(SECRET, `${forged}.${exp}.${sig}`), null);
  assert.equal(readTicket('other', raw), null);
  assert.equal(readTicket(SECRET, mintTicket(SECRET, t, Date.now() - 500 * 86_400_000)), null);
  for (const bad of [undefined, 7, '', 'a.b', 'a.1.c.d']) assert.equal(readTicket(SECRET, bad), null);
});

test('one download per person and two in all; the same phone replaces its own; a silent phone lapses', () => {
  let now = 0;
  const l = new DownloadLeases(() => now);
  const a = l.take('devon', 'phone-1', 'Heat', 5);
  assert.match(l.take('devon', 'ipad-1', 'Up', 5).busy, /your other device is downloading Heat/);
  assert.ok(l.take('devon', 'phone-1', 'Up', 7).id, 'its next one');
  const v = l.take('vida', 'phone-2', 'Jaws', 9);
  assert.equal(l.reserved(v.id), 7);
  assert.match(l.take('guest', 'phone-3', 'Up', 1).busy, /2 downloads are already running/);
  assert.notEqual(a.id, v.id);
  now += 4 * 3_600_000;
  assert.equal(l.size, 0);
});

// ------------------------------------------------------------------ routes ---

const S = '/api/v1/s/movies/download';
async function app({ source = film, runtimeSec = 7620, free = 40e9, userData = {}, reasons = 'ContainerBitrateExceedsLimit', missing = false, broken = null } = {}) {
  const calls = [];
  const f = async (url, init = {}) => {
    const u = new URL(String(url));
    const method = init.method ?? 'GET';
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method, path: u.pathname, q: u.searchParams, body, headers: init.headers });
    const json = (x) => new Response(JSON.stringify(x), { status: 200 });
    if (broken?.test(`${method} ${u.pathname}`)) return new Response('Jellyfin fell over', { status: 500 });
    if (u.pathname === '/System/Info/Storage') return json({ TranscodingTempFolder: { FreeSpace: free } });
    if (u.pathname.endsWith('/PlaybackInfo')) return json({ PlaySessionId: PLAY, MediaSources: [{ ...source, TranscodingUrl: `/videos/${ITEM}/master.m3u8?DeviceId=casa-devon&VideoBitrate=1&TranscodeReasons=${reasons}` }] });
    if (u.pathname === `/Items/${ITEM}`) {
      return missing ? new Response('', { status: 404 }) : json({ Id: ITEM, Type: 'Movie', Name: 'Heat', RunTimeTicks: runtimeSec * 1e7, MediaSources: [source], UserData: userData });
    }
    if (method === 'DELETE' || u.pathname.startsWith('/UserItems/')) return new Response(null, { status: 204 });
    return new Response('nope', { status: 500 });
  };
  const m = new Media(mediaConfigFromEnv({
    CASA_JELLYFIN_URL: 'http://jf.lan:8096', CASA_JELLYFIN_TOKEN: 'server-key', CASA_JELLYFIN_PUBLIC_BASE: 'https://media.example.net',
    CASA_MEDIA_PEOPLE: `devon:${DEVON},vida:${VIDA}`, CASA_SIGNING_SECRET: SECRET,
  }), f);
  const a = Fastify();
  const audited = [];
  registerMoviesRoutes(a, {
    media: m, audit: { log: (e) => audited.push(e) }, signingSecret: SECRET,
    gate: (req) => ({ sub: 's', user: req.headers['x-user'] ?? 'devon', role: 'member', device: null }),
  });
  const post = async (url, payload, user = 'devon') => { const r = await a.inject({ method: 'POST', url, payload, headers: { 'x-user': user } }); return { status: r.statusCode, body: r.json() }; };
  const ticket = async (user, body = {}) => (await post(`/api/v1/movies/items/${ITEM}/download`, body, user)).body.ticket;
  return { a, calls, audited, post, ticket, m };
}

test('choices: sizes, text subtitles only, and how many cannot be saved', async () => {
  const { a } = await app();
  const d = (await a.inject({ url: `/api/v1/movies/items/${ITEM}/download` })).json();
  assert.deepEqual(d.options.map((o) => o.quality), ['standard', 'small', 'original']);
  assert.deepEqual([d.subtitles.map((s) => s.index), d.image_subtitles], [[2], 1]);
});

test('agreeing on a download starts nothing on Jellyfin; starting gives the public URL for that person', async () => {
  const { post, calls, audited } = await app();
  const t = await post(`/api/v1/movies/items/${ITEM}/download`, { subtitle_index: 2 }, 'vida');
  assert.deepEqual([t.status, t.body.person, t.body.quality, t.body.subtitle.title], [200, 'vida', 'standard', 'English - SUBRIP']);
  assert.ok(!calls.some((c) => c.path.endsWith('/PlaybackInfo')));
  // Devon is signed in by now; the ticket still speaks for Vida.
  const s = await post(`${S}/start`, { ticket: t.body.ticket, phone: 'phone-0001' }, 'devon');
  assert.equal(s.status, 200, JSON.stringify(s.body));
  const u = new URL(s.body.url);
  assert.equal(u.origin, 'https://media.example.net');
  assert.match(u.searchParams.get('DeviceId'), /^casa-dl-/);
  assert.equal(u.searchParams.get('SubtitleMethod'), 'Hls');
  const pi = calls.find((c) => c.path.endsWith('/PlaybackInfo'));
  assert.deepEqual([pi.body.UserId, pi.body.MediaSourceId, pi.body.SubtitleStreamIndex, pi.body.EnableDirectPlay], [VIDA, 'src1', 2, false]);
  assert.deepEqual(audited.map((x) => x.user), ['vida', 'vida']);
  assert.ok(!JSON.stringify(audited).includes('server-key'));
  // Ending it stops that download's own conversion and frees the place.
  const e = await post(`${S}/end`, { ticket: t.body.ticket, download_id: s.body.download_id });
  assert.equal(e.status, 200);
  const del = calls.find((c) => c.method === 'DELETE');
  assert.deepEqual([del.q.get('deviceId'), del.q.get('playSessionId')], [u.searchParams.get('DeviceId'), PLAY]);
});

test('refusals say why: disk, second device, picture subtitles, oversize original, bad ticket', async () => {
  const full = await app({ free: 6e9 });
  const r = await full.post(`${S}/start`, { ticket: await full.ticket('devon'), phone: 'phone-0001' });
  assert.deepEqual([r.status, r.body.error], [507, 'no_space']);
  assert.match(r.body.reason, /6\.0 GB free/);
  assert.equal(full.m.leases.size, 0, 'a refused start holds no place');

  const x = await app();
  const ticket = await x.ticket('devon');
  assert.equal((await x.post(`${S}/start`, { ticket, phone: 'phone-0001' })).status, 200);
  const busy = await x.post(`${S}/start`, { ticket, phone: 'ipad-00001' });
  assert.deepEqual([busy.status, busy.body.error], [409, 'busy']);
  const sub = await x.post(`/api/v1/movies/items/${ITEM}/download`, { subtitle_index: 3 });
  assert.deepEqual([sub.status, sub.body.error], [422, 'unavailable']);
  assert.match((await x.post(`/api/v1/movies/items/${ITEM}/download`, { quality: 'original' })).body.reason, /up to 6 GB/);
  assert.equal((await x.post(`/api/v1/movies/items/${ITEM}/download`, { quality: '8k' })).status, 400);
  assert.equal((await x.post(`${S}/start`, { ticket: 'a.1.b', phone: 'phone-0001' })).status, 403);
  assert.equal((await x.post(`${S}/end`, { ticket, download_id: '../x' })).status, 400);
});

test('a copy that Jellyfin would convert after all is refused, not passed off as the original', async () => {
  const x = await app({ source: show, runtimeSec: 2520, reasons: 'VideoRangeTypeNotSupported' });
  const r = await x.post(`${S}/start`, { ticket: await x.ticket('devon'), phone: 'phone-0001' });
  assert.deepEqual([r.status, r.body.error], [422, 'unavailable']);
});

test('a start that fails on Jellyfin says so and gives the place back', async () => {
  const cases = [
    [{ broken: /System.Info.Storage/ }, /HTTP 500/],
    [{ free: undefined, broken: null, noSpace: true }, /did not say how much disk space/],
    [{ broken: /PlaybackInfo/ }, /HTTP 500/],
  ];
  for (const [opts, why] of cases) {
    const x = await app(opts.noSpace ? { free: null } : opts);
    const ticket = await x.ticket('devon');
    const r = await x.post(`${S}/start`, { ticket, phone: 'phone-0001' });
    assert.equal(r.status, 502, String(why));
    assert.match(r.body.reason, why);
    assert.equal(x.m.leases.size, 0, 'no place is held');
    assert.ok(!x.audited.some((e) => e.method.endsWith('/start')), 'and none is logged as started');
  }
});

test("the disk check counts what another person's running download may still write", async () => {
  // One standard Heat needs about 5.2 GB plus the 5 GB floor: 12 GB is room for one, not two.
  const x = await app({ free: 12e9 });
  assert.equal((await x.post(`${S}/start`, { ticket: await x.ticket('devon'), phone: 'phone-0001' })).status, 200);
  const second = await x.post(`${S}/start`, { ticket: await x.ticket('vida'), phone: 'phone-0002' });
  assert.deepEqual([second.status, second.body.error], [507, 'no_space']);
  assert.equal(x.m.leases.size, 1, "Devon's place is untouched");
});

test('ending a download that Jellyfin would not stop is an error, and its place stays taken', async () => {
  const x = await app({ broken: /^DELETE / });
  const ticket = await x.ticket('devon');
  const s = await x.post(`${S}/start`, { ticket, phone: 'phone-0001' });
  const e = await x.post(`${S}/end`, { ticket, download_id: s.body.download_id });
  assert.equal(e.status, 502);
  assert.equal(x.m.leases.size, 1, 'its files are still on the disk');
});

test('a ticket for a file that has since been replaced is refused, not swapped for another version', async () => {
  const x = await app();
  const ticket = mintTicket(SECRET, { user: 'devon', item: ITEM, source: 'old-file', quality: 'standard' });
  const r = await x.post(`${S}/start`, { ticket, phone: 'phone-0001' });
  assert.equal(r.status, 404);
  assert.ok(!x.calls.some((c) => c.path.endsWith('/PlaybackInfo')));
});

// ---------------------------------------------------------------- progress ---

const ev = (ticket, o = {}) => ({ event_id: 'e1', ticket, position_sec: 3600, played: false, occurred_at: '2026-12-20T10:00:00.000Z', ...o });
const wrote = (calls) => calls.filter((c) => c.path.startsWith('/UserItems/'));

test('offline position: written for the ticket\'s person, stamped when it was watched', async () => {
  const x = await app({ userData: { LastPlayedDate: '2026-12-19T10:00:00.0000000Z', Played: true } });
  const r = await x.post(`${S}/progress`, { events: [ev(await x.ticket('vida'))] }, 'devon');
  assert.deepEqual(r.body.results, [{ event_id: 'e1', result: 'applied' }]);
  const [w] = wrote(x.calls);
  assert.equal(w.q.get('userId'), VIDA);
  assert.deepEqual(w.body, { PlaybackPositionTicks: 3600e7, LastPlayedDate: '2026-12-20T10:00:00.000Z' }, 'and never un-watches');
});

test('offline position: older or repeated is skipped; under 5 % is ignored; finished marks watched', async () => {
  const same = await app({ userData: { LastPlayedDate: '2026-12-20T10:00:00.0000000Z' } });
  assert.equal((await same.post(`${S}/progress`, { events: [ev(await same.ticket('devon'))] })).body.results[0].result, 'older');
  assert.equal(wrote(same.calls).length, 0);
  const x = await app();
  const t = await x.ticket('devon');
  const r = await x.post(`${S}/progress`, { events: [ev(t, { event_id: 'late', played: true, occurred_at: '2026-12-21T10:00:00Z' }), ev(t, { event_id: 'early', position_sec: 10 })] });
  assert.deepEqual(r.body.results, [{ event_id: 'early', result: 'ignored' }, { event_id: 'late', result: 'applied' }]);
  assert.equal(wrote(x.calls)[0].body.Played, true);
});

test('offline position: gone titles, wrong clocks and bad tickets are each answered, upstream trouble is an error', async () => {
  const ok = await app();
  const t = await ok.ticket('devon');
  const r = await ok.post(`${S}/progress`, { events: [ev(t, { event_id: 'f', occurred_at: new Date(Date.now() + 3_600_000).toISOString() }), ev('nope', { event_id: 'b' }), ev(t, { event_id: 'n', position_sec: null })] });
  assert.deepEqual(r.body.results.map((x) => [x.event_id, x.result]), [['f', 'rejected'], ['b', 'rejected'], ['n', 'rejected']]);
  const gone = await app({ missing: true });
  assert.equal((await gone.post(`${S}/progress`, { events: [ev(t)] })).body.results[0].result, 'gone');
  const down = await app();
  down.m.cfg.jellyfinUrl = 'http://jf.lan:8096/broken';
  assert.equal((await down.post(`${S}/progress`, { events: [ev(t)] })).status, 502);
  assert.equal((await ok.post(`${S}/progress`, { events: [] })).status, 400);
});
