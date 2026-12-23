// Music: Spotify via Spotify Connect (docs/spotify.md). The client with a fake
// Spotify (mocked fetch), the routes through Fastify inject, the per-person
// token store, the plain reasons, and the web view's pure helpers.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import Fastify from 'fastify';
import { tmpDir } from './tmp.mjs';
import { Spotify, TokenStore, SpotifyError, explain, slimItem, GROUP_NOTE, SCOPES, DEFAULT_REDIRECT } from '../dist/spotify.js';
import { registerSpotifyRoutes, SPOTIFY_CALLBACK_PATH, callbackPage } from '../dist/spotify-routes.js';
import { accountHtml, resultsHtml, playlistsHtml, reasonOf, fmtTime } from '../web/assets/music-view.js';
import { sectionOf, switcherHtml, pickSection } from '../web/assets/media-view.js';

const REDIRECT = 'https://home.devswartz.com/api/v1/spotify/callback';
const ECHO = { id: 'echo1', name: 'Kitchen Echo Dot', type: 'Speaker', is_active: false, volume_percent: 40, is_restricted: false, supports_volume: true };
const PHONE = { id: 'phone1', name: "Devon's iPhone", type: 'Smartphone', is_active: true, volume_percent: 100, is_restricted: false, supports_volume: false };

/** A fake Spotify: `routes` maps "METHOD /path" (path without query) to a handler returning [status, body, headers?]. */
function fakeSpotify(routes = {}) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method || 'GET';
    calls.push({ method, url, path: u.pathname, query: Object.fromEntries(u.searchParams), headers: init.headers || {}, body: init.body });
    const key = `${method} ${u.host === 'accounts.spotify.com' ? u.pathname : u.pathname.replace(/^\/v1/, '')}`;
    const h = routes[key];
    if (!h) return res(404, { error: { status: 404, message: `fake has no ${key}` } });
    if (h instanceof Error) throw h;
    const [status, body, headers] = await h({ url: u, init, calls });
    return res(status, body, headers);
  };
  return { fetch, calls };
}
const res = (status, body, headers = {}) => ({
  ok: status >= 200 && status < 300, status,
  headers: { get: (n) => headers[n.toLowerCase()] ?? null },
  text: async () => (body === undefined || body === null ? '' : JSON.stringify(body)),
});

const tokenOk = (o = {}) => () => [200, { access_token: 'AT1', token_type: 'Bearer', expires_in: 3600, refresh_token: 'RT1', scope: SCOPES.join(' '), ...o }];
const meOk = (product = 'premium') => () => [200, { id: 'devon_sp', display_name: 'Devon', product }];

function setup({ clientId = 'cid', routes = {}, now } = {}) {
  const dir = tmpDir('casa-spotify-');
  const store = new TokenStore(dir);
  const fake = fakeSpotify({ 'POST /api/token': tokenOk(), 'GET /me': meOk(), ...routes });
  const clock = { t: now ?? 1_800_000_000_000 };
  const spotify = new Spotify({ clientId, redirectUri: REDIRECT, store, fetch: fake.fetch, now: () => clock.t });
  return { dir, store, fake, spotify, clock };
}

async function app(opts = {}) {
  const s = setup(opts);
  const f = Fastify();
  const audit = [];
  f.addHook('preHandler', async (req) => {
    if (req.url.split('?')[0] === SPOTIFY_CALLBACK_PATH) return; // as server.ts: no casa credential on Spotify's redirect
    const who = req.headers['x-who'] ?? 'devon';
    req.principal = { user: who, role: who === 'devon' ? 'admin' : 'member', device: 'test' };
  });
  registerSpotifyRoutes(f, {
    spotify: s.spotify, audit: { log: (e) => audit.push(e) },
    gate: (req, reply) => (opts.closed ? (reply.code(404).send({ error: 'not_found' }), null) : req.principal),
  });
  await f.ready();
  const call = async (method, url, body, who) => {
    const r = await f.inject({ method, url, payload: body, headers: who ? { 'x-who': who } : {} });
    return { status: r.statusCode, body: r.headers['content-type']?.includes('json') ? r.json() : r.payload, headers: r.headers };
  };
  return { ...s, f, audit, call };
}
const SP = '/api/v1/spotify';

/** Link `who` through the real start → callback round trip. */
async function link(a, who = 'devon') {
  const r = await a.call('POST', `${SP}/link`, {}, who);
  assert.equal(r.status, 200);
  const u = new URL(r.body.url);
  const cb = await a.call('GET', `${SPOTIFY_CALLBACK_PATH}?code=CODE&state=${encodeURIComponent(u.searchParams.get('state'))}`);
  assert.equal(cb.status, 200, cb.body);
  return { url: u, cb };
}

/* ---------------------------------------------------------- linking */

test('not set up: status says why, every Spotify route answers 503 with the reason, nothing is fetched', async () => {
  const a = await app({ clientId: '' });
  const st = await a.call('GET', `${SP}/status`);
  assert.equal(st.status, 200);
  assert.equal(st.body.configured, false);
  assert.match(st.body.reason, /SPOTIFY_CLIENT_ID/);
  for (const [m, p] of [['GET', 'devices'], ['GET', 'playlists'], ['GET', 'now'], ['POST', 'link']]) {
    const r = await a.call(m, `${SP}/${p}`, m === 'POST' ? {} : undefined);
    assert.equal(r.status, 503, p);
    assert.equal(r.body.error, 'not_configured');
    assert.match(r.body.reason, /SPOTIFY_CLIENT_ID/);
  }
  assert.equal(a.fake.calls.length, 0);
});

test('a closed surface is a 404 like every other casa refusal', async () => {
  const a = await app({ closed: true });
  assert.equal((await a.call('GET', `${SP}/status`)).status, 404);
});

test('link: authorization code with PKCE S256, the fixed redirect URI, the scopes, and a single-use state', async () => {
  const a = await app();
  const { url, cb } = await link(a);
  assert.equal(url.origin + url.pathname, 'https://accounts.spotify.com/authorize');
  assert.equal(url.searchParams.get('response_type'), 'code');
  assert.equal(url.searchParams.get('client_id'), 'cid');
  assert.equal(url.searchParams.get('redirect_uri'), REDIRECT);
  assert.equal(DEFAULT_REDIRECT, REDIRECT);
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  for (const s of ['user-modify-playback-state', 'user-read-playback-state', 'playlist-read-private', 'user-read-private']) assert.ok(url.searchParams.get('scope').split(' ').includes(s), s);
  // The token exchange carries the verifier whose S256 is the challenge, the same redirect, no secret.
  const tok = a.fake.calls.find((c) => c.path === '/api/token');
  const form = new URLSearchParams(tok.body);
  assert.equal(form.get('grant_type'), 'authorization_code');
  assert.equal(form.get('code'), 'CODE');
  assert.equal(form.get('redirect_uri'), REDIRECT);
  assert.equal(form.get('client_id'), 'cid');
  const challenge = createHash('sha256').update(form.get('code_verifier')).digest('base64url');
  assert.equal(challenge, url.searchParams.get('code_challenge'));
  assert.equal(tok.headers.Authorization, undefined, 'PKCE without a secret sends no Basic auth');
  assert.match(cb.body, /Spotify linked/);
  assert.match(cb.body, /Linked Devon/);
  // The state is spent.
  const again = await a.call('GET', `${SPOTIFY_CALLBACK_PATH}?code=CODE&state=${encodeURIComponent(url.searchParams.get('state'))}`);
  assert.equal(again.status, 400);
  assert.match(again.body, /unknown or older than 10 minutes/);
  // Status: linked, Premium, and no token anywhere in what the browser gets.
  const st = await a.call('GET', `${SP}/status`);
  assert.equal(st.body.linked, true);
  assert.equal(st.body.account.premium, true);
  assert.equal(st.body.redirect_uri, REDIRECT);
  assert.doesNotMatch(JSON.stringify(st.body), /AT1|RT1/);
  assert.ok(a.audit.some((e) => e.reason === 'spotify linked' && e.user === 'devon'));
});

test('tokens live only in <data>/spotify/tokens.json, mode 0600, keyed by casa person', async () => {
  const a = await app();
  await link(a);
  const file = join(a.dir, 'spotify', 'tokens.json');
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const saved = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual(Object.keys(saved), ['devon']);
  assert.equal(saved.devon.refresh_token, 'RT1');
  // Unlink removes this person's only.
  const u = await a.call('DELETE', `${SP}/link`);
  assert.equal(u.body.was_linked, true);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), {});
});

test('per person: Devon linked does not link Vida; she gets her own link and her own calls', async () => {
  const a = await app();
  await link(a, 'devon');
  const v = await a.call('GET', `${SP}/status`, undefined, 'vida');
  assert.equal(v.body.linked, false);
  const d = await a.call('GET', `${SP}/devices`, undefined, 'vida');
  assert.equal(d.status, 409);
  assert.equal(d.body.error, 'not_linked');
  assert.match(d.body.reason, /not linked/);
  assert.ok(!a.fake.calls.some((c) => c.path === '/v1/me/player/devices'), 'never used Devon\'s token for Vida');
});

test('callback failures are plain pages: cancelled, missing code, Spotify refusing the code', async () => {
  const a = await app({ routes: { 'POST /api/token': () => [400, { error: 'invalid_grant', error_description: 'Invalid authorization code' }] } });
  const c1 = await a.call('GET', `${SPOTIFY_CALLBACK_PATH}?error=access_denied&state=x`);
  assert.equal(c1.status, 400);
  assert.match(c1.body, /cancelled/);
  const c2 = await a.call('GET', SPOTIFY_CALLBACK_PATH);
  assert.match(c2.body, /without a code/);
  const r = await a.call('POST', `${SP}/link`, {});
  const state = new URL(r.body.url).searchParams.get('state');
  const c3 = await a.call('GET', `${SPOTIFY_CALLBACK_PATH}?code=bad&state=${state}`);
  assert.equal(c3.status, 400);
  assert.match(c3.body, /Invalid authorization code/);
  assert.equal(c3.headers['cache-control'], 'no-store');
  assert.match(callbackPage(false, '<x>'), /&lt;x&gt;/, 'escaped');
});

test('a link state older than 10 minutes is refused', async () => {
  const a = await app();
  const r = await a.call('POST', `${SP}/link`, {});
  a.clock.t += 11 * 60_000;
  const cb = await a.call('GET', `${SPOTIFY_CALLBACK_PATH}?code=C&state=${new URL(r.body.url).searchParams.get('state')}`);
  assert.equal(cb.status, 400);
  assert.match(cb.body, /older than 10 minutes/);
});

test('a client secret, when set, goes as Basic auth on the token call', async () => {
  const s = setup();
  const sp = new Spotify({ clientId: 'cid', clientSecret: 'sec', redirectUri: REDIRECT, store: s.store, fetch: s.fake.fetch });
  const url = new URL(sp.beginLink('devon'));
  await sp.finishLink(url.searchParams.get('state'), 'C');
  const tok = s.fake.calls.find((c) => c.path === '/api/token');
  assert.equal(tok.headers.Authorization, `Basic ${Buffer.from('cid:sec').toString('base64')}`);
});

/* ---------------------------------------------------------- devices and playback */

test('devices: Echo Dots are listed as Connect speakers, with the group note', async () => {
  const a = await app({ routes: { 'GET /me/player/devices': () => [200, { devices: [ECHO, PHONE] }] } });
  await link(a);
  const r = await a.call('GET', `${SP}/devices`);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.devices.map((d) => [d.name, d.type, d.is_active]), [['Kitchen Echo Dot', 'Speaker', false], ["Devon's iPhone", 'Smartphone', true]]);
  assert.equal(r.body.reason, null);
  assert.equal(r.body.group_note, GROUP_NOTE);
  // Alexa groups ARE Connect devices (live 2026-12-19); the old note said the opposite.
  assert.match(GROUP_NOTE, /groups[^.]*are Spotify speakers too/);
  assert.match(GROUP_NOTE, /in sync/);
  assert.doesNotMatch(GROUP_NOTE, /one speaker at a time|cannot start/);
  const call = a.fake.calls.find((c) => c.path === '/v1/me/player/devices');
  assert.equal(call.headers.Authorization, 'Bearer AT1');
});

test('no devices is never a bare empty list: it says why', async () => {
  const a = await app({ routes: { 'GET /me/player/devices': () => [200, { devices: [] }] } });
  await link(a);
  const r = await a.call('GET', `${SP}/devices`);
  assert.deepEqual(r.body.devices, []);
  assert.match(r.body.reason, /no speakers/);
  assert.match(r.body.reason, /Alexa/);
});

test('transfer moves playback to the chosen Echo; play, pause, next, previous and volume hit the right endpoints', async () => {
  const ok204 = () => [204, null];
  const a = await app({ routes: {
    'PUT /me/player': ok204, 'PUT /me/player/play': ok204, 'PUT /me/player/pause': ok204,
    'POST /me/player/next': ok204, 'POST /me/player/previous': ok204, 'PUT /me/player/volume': ok204,
  } });
  await link(a);
  assert.equal((await a.call('PUT', `${SP}/transfer`, { device_id: 'echo1' })).status, 200);
  let c = a.fake.calls.at(-1);
  assert.equal(c.path, '/v1/me/player');
  assert.deepEqual(JSON.parse(c.body), { device_ids: ['echo1'], play: true });
  assert.ok(a.audit.some((e) => e.method === 'PUT /api/v1/spotify/transfer' && e.target === 'echo1'));

  await a.call('PUT', `${SP}/play`, { device_id: 'echo1', context_uri: 'spotify:playlist:37i9dQZF1DXcBWIGoYBM5M' });
  c = a.fake.calls.at(-1);
  assert.equal(c.query.device_id, 'echo1');
  assert.deepEqual(JSON.parse(c.body), { context_uri: 'spotify:playlist:37i9dQZF1DXcBWIGoYBM5M' });
  await a.call('PUT', `${SP}/play`, { uris: ['spotify:track:4uLU6hMCjMI75M1A2tKUQC'] });
  assert.deepEqual(JSON.parse(a.fake.calls.at(-1).body), { uris: ['spotify:track:4uLU6hMCjMI75M1A2tKUQC'] });
  await a.call('PUT', `${SP}/play`, {});
  assert.equal(a.fake.calls.at(-1).body, undefined, 'resume sends no body');

  await a.call('PUT', `${SP}/pause`, { device_id: 'echo1' });
  assert.equal(a.fake.calls.at(-1).path, '/v1/me/player/pause');
  await a.call('POST', `${SP}/next`, {});
  assert.equal(a.fake.calls.at(-1).path, '/v1/me/player/next');
  await a.call('POST', `${SP}/previous`, {});
  assert.equal(a.fake.calls.at(-1).method, 'POST');
  assert.equal(a.fake.calls.at(-1).path, '/v1/me/player/previous');
  await a.call('PUT', `${SP}/volume`, { percent: 33.4, device_id: 'echo1' });
  assert.deepEqual(a.fake.calls.at(-1).query, { volume_percent: '33', device_id: 'echo1' });
});

test('bad input is refused before Spotify is asked', async () => {
  const a = await app();
  await link(a);
  const n = a.fake.calls.length;
  for (const [m, p, b] of [
    ['PUT', 'transfer', {}], ['PUT', 'transfer', { device_id: '../x' }],
    ['PUT', 'play', { context_uri: 'https://evil' }], ['PUT', 'play', { context_uri: 'spotify:track:abc' }],
    ['PUT', 'play', { uris: ['spotify:album:abc'] }], ['PUT', 'volume', { percent: 140 }], ['PUT', 'volume', {}],
  ]) {
    const r = await a.call(m, `${SP}/${p}`, b);
    assert.equal(r.status, 400, `${p} ${JSON.stringify(b)}`);
    assert.ok(r.body.reason);
  }
  assert.equal((await a.call('GET', `${SP}/search?q=`)).status, 400);
  assert.equal(a.fake.calls.length, n);
});

test('no active device: Spotify\'s 404 NO_ACTIVE_DEVICE becomes 409 "pick a speaker"', async () => {
  const a = await app({ routes: { 'PUT /me/player/play': () => [404, { error: { status: 404, message: 'Player command failed: No active device found', reason: 'NO_ACTIVE_DEVICE' } }] } });
  await link(a);
  const r = await a.call('PUT', `${SP}/play`, {});
  assert.equal(r.status, 409);
  assert.equal(r.body.error, 'no_active_device');
  assert.match(r.body.reason, /Pick a speaker/);
});

test('not Premium: status says so up front; player commands refuse without asking Spotify; Spotify\'s own PREMIUM_REQUIRED maps too', async () => {
  const a = await app({ routes: { 'GET /me': meOk('free'), 'GET /me/player/devices': () => [200, { devices: [ECHO] }] } });
  const { cb } = await link(a);
  assert.match(cb.body, /not Premium/);
  const st = await a.call('GET', `${SP}/status`);
  assert.equal(st.body.account.premium, false);
  assert.match(st.body.reason, /not Premium/);
  const n = a.fake.calls.length;
  const r = await a.call('PUT', `${SP}/transfer`, { device_id: 'echo1' });
  assert.equal(r.status, 403);
  assert.equal(r.body.error, 'premium_required');
  assert.equal(a.fake.calls.length, n);
  // Listing still works.
  assert.equal((await a.call('GET', `${SP}/devices`)).status, 200);
  const e = explain(403, { error: { status: 403, message: 'Player command failed: Premium required', reason: 'PREMIUM_REQUIRED' } }, null);
  assert.equal(e.code, 'premium_required');
});

test('development-mode app without this user on its list says how to fix it', () => {
  const e = explain(403, { error: { status: 403, message: 'User not registered in the Developer Dashboard' } }, null);
  assert.equal(e.code, 'not_allowlisted');
  assert.match(e.message, /User Management/);
});

test('Spotify unreachable, 5xx and 429 are plain errors, never an empty list', async () => {
  const a = await app({ routes: {
    'GET /me/player/devices': new Error('getaddrinfo ENOTFOUND api.spotify.com'),
    'GET /me/playlists': () => [503, { error: { status: 503, message: 'Service unavailable' } }],
    'GET /search': () => [429, null, { 'retry-after': '7' }],
  } });
  await link(a);
  const d = await a.call('GET', `${SP}/devices`);
  assert.equal(d.status, 502);
  assert.equal(d.body.error, 'spotify_unreachable');
  assert.match(d.body.reason, /could not be reached.*ENOTFOUND/);
  assert.equal(d.body.devices, undefined);
  const p = await a.call('GET', `${SP}/playlists`);
  assert.equal(p.status, 502);
  assert.match(p.body.reason, /HTTP 503/);
  const s = await a.call('GET', `${SP}/search?q=abba`);
  assert.equal(s.status, 429);
  assert.match(s.body.reason, /7 s/);
});

test('an expiring token is refreshed once even for parallel calls; the rotated refresh token is kept', async () => {
  let refreshes = 0;
  const a = await app({ routes: {
    'POST /api/token': ({ init }) => {
      const f = new URLSearchParams(init.body);
      if (f.get('grant_type') === 'refresh_token') { refreshes++; assert.equal(f.get('refresh_token'), 'RT1'); return [200, { access_token: 'AT2', expires_in: 3600, refresh_token: 'RT2' }]; }
      return tokenOk()();
    },
    'GET /me/player/devices': () => [200, { devices: [ECHO] }],
  } });
  await link(a);
  a.clock.t += 3600_000;
  const rs = await Promise.all([a.call('GET', `${SP}/devices`), a.call('GET', `${SP}/devices`), a.call('GET', `${SP}/devices`)]);
  assert.deepEqual(rs.map((r) => r.status), [200, 200, 200]);
  assert.equal(refreshes, 1);
  assert.ok(a.fake.calls.filter((c) => c.path === '/v1/me/player/devices').every((c) => c.headers.Authorization === 'Bearer AT2'));
  assert.equal(a.store.get('devon').refresh_token, 'RT2');
});

test('a revoked link (invalid_grant on refresh) is dropped and says "link again"', async () => {
  const a = await app({ routes: { 'POST /api/token': ({ init }) => (new URLSearchParams(init.body).get('grant_type') === 'refresh_token' ? [400, { error: 'invalid_grant', error_description: 'Refresh token revoked' }] : tokenOk()()) } });
  await link(a);
  a.clock.t += 2 * 3600_000;
  const r = await a.call('GET', `${SP}/now`);
  assert.equal(r.status, 409);
  assert.equal(r.body.error, 'not_linked');
  assert.match(r.body.reason, /Link Spotify again/);
  assert.equal((await a.call('GET', `${SP}/status`)).body.linked, false);
});

test('a 401 from the API refreshes once and retries', async () => {
  let n = 0;
  const a = await app({ routes: {
    'POST /api/token': ({ init }) => (new URLSearchParams(init.body).get('grant_type') === 'refresh_token' ? [200, { access_token: 'AT2', expires_in: 3600 }] : tokenOk()()),
    'GET /me/playlists': ({ init }) => (init.headers.Authorization === 'Bearer AT1' ? (n++, [401, { error: { status: 401, message: 'The access token expired' } }]) : [200, { items: [] }]),
  } });
  await link(a);
  const r = await a.call('GET', `${SP}/playlists`);
  assert.equal(r.status, 200);
  assert.equal(n, 1);
  assert.match(r.body.reason, /no playlists/);
  assert.equal(a.store.get('devon').refresh_token, 'RT1', 'no new refresh token: the old one is kept');
});

test('a corrupt token file is a visible fault, not "nobody is linked"', async () => {
  const s = setup();
  mkdirSync(join(s.dir, 'spotify'), { recursive: true });
  writeFileSync(join(s.dir, 'spotify', 'tokens.json'), '{nope');
  assert.throws(() => s.spotify.status('devon'), (e) => e instanceof SpotifyError && e.code === 'token_store_unreadable');
});

/* ---------------------------------------------------------- search, playlists, now playing */

test('search: four kinds, slimmed, Spotify\'s null entries dropped; nothing found says so', async () => {
  const a = await app({ routes: { 'GET /search': ({ url }) => (url.searchParams.get('q') === 'zzz'
    ? [200, { tracks: { items: [] }, albums: { items: [] }, artists: { items: [] }, playlists: { items: [null] } }]
    : [200, {
      tracks: { items: [{ uri: 'spotify:track:t1', id: 't1', name: 'Dancing Queen', duration_ms: 230000, artists: [{ name: 'ABBA' }], album: { name: 'Arrival', images: [{ url: 'https://i/640', width: 640 }, { url: 'https://i/300', width: 300 }, { url: 'https://i/64', width: 64 }] } }] },
      albums: { items: [{ uri: 'spotify:album:a1', id: 'a1', name: 'Arrival', artists: [{ name: 'ABBA' }], images: [] }] },
      artists: { items: [{ uri: 'spotify:artist:r1', id: 'r1', name: 'ABBA', images: [] }] },
      playlists: { items: [null, { uri: 'spotify:playlist:p1', id: 'p1', name: 'ABBA Gold', owner: { display_name: 'Spotify' }, tracks: { total: 1 }, images: [] }] },
    }]) } });
  await link(a);
  const r = await a.call('GET', `${SP}/search?q=abba`);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.tracks[0], { uri: 'spotify:track:t1', id: 't1', kind: 'track', name: 'Dancing Queen', subtitle: 'ABBA · Arrival', image: 'https://i/300', duration_ms: 230000 });
  assert.equal(r.body.playlists.length, 1);
  assert.equal(r.body.playlists[0].subtitle, 'Spotify · 1 track');
  assert.equal(r.body.reason, null);
  const q = a.fake.calls.find((c) => c.path === '/v1/search').query;
  assert.equal(q.type, 'track,album,artist,playlist');
  const none = await a.call('GET', `${SP}/search?q=zzz`);
  assert.match(none.body.reason, /found nothing for "zzz"/);
  assert.equal(slimItem('track', null), null);
});

test('playlists are the person\'s own and followed, slimmed', async () => {
  const a = await app({ routes: { 'GET /me/playlists': () => [200, { items: [{ uri: 'spotify:playlist:p9', id: 'p9', name: 'Dinner', owner: { display_name: 'Vida' }, tracks: { total: 12 }, images: [{ url: 'https://i/p', width: 300 }] }] }] } });
  await link(a, 'vida');
  const r = await a.call('GET', `${SP}/playlists`, undefined, 'vida');
  assert.deepEqual(r.body.playlists.map((p) => [p.name, p.subtitle, p.image]), [['Dinner', 'Vida · 12 tracks', 'https://i/p']]);
});

test('now playing: what plays and where; nothing playing (204) says so', async () => {
  let playing = true;
  const a = await app({ routes: { 'GET /me/player': () => (playing
    ? [200, { is_playing: true, progress_ms: 61000, device: { ...ECHO, is_active: true }, item: { type: 'track', uri: 'spotify:track:t1', name: 'Dancing Queen', duration_ms: 230000, artists: [{ name: 'ABBA' }], album: { name: 'Arrival', images: [] } } }]
    : [204, null]) } });
  await link(a);
  const r = await a.call('GET', `${SP}/now`);
  assert.equal(r.body.playing, true);
  assert.equal(r.body.device.name, 'Kitchen Echo Dot');
  assert.equal(r.body.item.subtitle, 'ABBA · Arrival');
  playing = false;
  const n = await a.call('GET', `${SP}/now`);
  assert.equal(n.status, 200);
  assert.equal(n.body.active, false);
  assert.match(n.body.reason, /Nothing is playing/);
});

test('now playing asks for episodes too, so a podcast is not hidden', async () => {
  const a = await app({ routes: { 'GET /me/player': () => [200, { is_playing: true, currently_playing_type: 'episode', device: { ...ECHO, is_active: true }, item: { type: 'episode', uri: 'spotify:episode:e1', name: 'Ep 1', duration_ms: 1000, show: { name: 'A Show', images: [] } } }] } });
  await link(a);
  const r = await a.call('GET', `${SP}/now`);
  assert.equal(a.fake.calls.at(-1).query.additional_types, 'track,episode');
  assert.equal(r.body.item.subtitle, 'A Show');
  assert.equal(r.body.reason, null);
});

test('now playing: a speaker selected but idle (as live from the Echo Dots) says nothing is playing, not ad/private', async () => {
  // The exact shape Spotify returned on 2026-12-19 for Devon's idle "Downstairs" Echo group.
  const idle = { device: { ...ECHO, is_active: true, is_private_session: false }, shuffle_state: false, smart_shuffle: false, repeat_state: 'off', is_playing: false, timestamp: 0, context: null, progress_ms: 0, item: null, currently_playing_type: 'unknown', actions: { disallows: {} } };
  let body = idle;
  const a = await app({ routes: { 'GET /me/player': () => [200, body] } });
  await link(a);
  const r = await a.call('GET', `${SP}/now`);
  assert.equal(r.body.active, true);
  assert.equal(r.body.playing, false);
  assert.equal(r.body.item, null);
  assert.match(r.body.reason, /^Nothing is playing on Kitchen Echo Dot\./);
  assert.doesNotMatch(r.body.reason, /ad|private/i);
  body = { ...idle, is_playing: true, currently_playing_type: 'ad' };
  assert.match((await a.call('GET', `${SP}/now`)).body.reason, /An ad is playing/);
  body = { ...idle, is_playing: true, device: { ...idle.device, is_private_session: true } };
  assert.match((await a.call('GET', `${SP}/now`)).body.reason, /private session/);
  body = { ...idle, is_playing: true };
  assert.match((await a.call('GET', `${SP}/now`)).body.reason, /Something is playing on Kitchen Echo Dot, but Spotify does not say what/);
});

test('Restriction violated (resume/skip with nothing loaded) is a plain reason; /now carries Spotify\'s disallows', async () => {
  const e = explain(403, { error: { status: 403, message: 'Player command failed: Restriction violated', reason: 'RESTRICTION_VIOLATED' } }, null);
  assert.equal(e.code, 'restricted');
  assert.equal(e.status, 403);
  assert.match(e.message, /won't allow that right now \(nothing playing on the speaker\?\)/);
  assert.equal(explain(403, { error: { status: 403, message: 'Player command failed: Restriction violated' } }, null).code, 'restricted');
  const a = await app({ routes: {
    'PUT /me/player/play': () => [403, { error: { status: 403, message: 'Player command failed: Restriction violated', reason: 'RESTRICTION_VIOLATED' } }],
    // Live shape 2026-12-19, a playlist playing on Bedroom Dot.
    'GET /me/player': () => [200, { is_playing: true, currently_playing_type: 'track', device: { ...ECHO, is_active: true }, context: { uri: 'spotify:playlist:p1' }, actions: { disallows: { resuming: true, skipping_prev: true, pausing: false } },
      item: { type: 'track', uri: 'spotify:track:t1', name: 'S', duration_ms: 1, artists: [], album: { images: [] } } }],
  } });
  await link(a);
  const r = await a.call('PUT', `${SP}/play`, { device_id: 'echo1' });
  assert.equal(r.status, 403);
  assert.equal(r.body.error, 'restricted');
  assert.deepEqual((await a.call('GET', `${SP}/now`)).body.disallows, ['resuming', 'skipping_prev']);
});

test('a playlist tap plays its context on the chosen speaker', async () => {
  const a = await app({ routes: { 'PUT /me/player/play': () => [204, null] } });
  await link(a);
  const r = await a.call('PUT', `${SP}/play`, { device_id: 'echo1', context_uri: 'spotify:playlist:p9' });
  assert.equal(r.status, 200);
  const c = a.fake.calls.at(-1);
  assert.equal(c.query.device_id, 'echo1');
  assert.deepEqual(JSON.parse(c.body), { context_uri: 'spotify:playlist:p9' });
});

/* ---------------------------------------------------------- the web view (pure) */

test('web: Music is the third Media section', () => {
  assert.equal(sectionOf('music'), 'music');
  assert.equal(pickSection('music'), 'music');
  assert.match(switcherHtml('music'), /href="#music"[^>]*class="on"/);
});

test('web: the account card covers not set up, not linked, linked and not Premium', () => {
  assert.match(accountHtml({ configured: false, reason: 'SPOTIFY_CLIENT_ID is missing' }), /SPOTIFY_CLIENT_ID is missing/);
  assert.match(accountHtml({ configured: true, linked: false, reason: 'Your Spotify is not linked yet.' }), /data-link/);
  const free = accountHtml({ configured: true, linked: true, account: { display_name: 'Vida', premium: false }, reason: 'not Premium' });
  assert.match(free, /Vida/);
  assert.match(free, /not Premium/);
  assert.match(free, /data-unlink/);
});

test('web: reasons and times', () => {
  assert.equal(fmtTime(61000), '1:01');
  assert.equal(reasonOf({ error: 'no_active_device', reason: 'Pick a speaker first.' }, 409), 'Pick a speaker first.');
  assert.match(reasonOf(null, 404), /not available/);
});

test('web: results and playlists are rows that play, or a reason', () => {
  const r = resultsHtml({ tracks: [{ kind: 'track', uri: 'spotify:track:t1', name: 'T', subtitle: 'A' }], albums: [{ kind: 'album', uri: 'spotify:album:a1', name: 'Al' }], artists: [], playlists: [] });
  assert.match(r, /data-track="spotify:track:t1"/);
  assert.match(r, /data-ctx="spotify:album:a1"/);
  assert.match(resultsHtml({ tracks: [], albums: [], artists: [], playlists: [], reason: 'Spotify found nothing for "x".' }), /found nothing/);
  assert.match(playlistsHtml({ playlists: [], reason: 'This Spotify account has no playlists' }), /no playlists/);
  assert.match(playlistsHtml({ error: 'Spotify had a problem' }), /role="alert"/);
});

test('wiring: the app loads Music, index has its panel and stylesheet, the server exempts only the callback', () => {
  const app = readFileSync(new URL('../web/assets/app.js', import.meta.url), 'utf8');
  assert.match(app, /import\('\.\/music-view\.js\?v=\d+'\)/);
  assert.match(app, /UNDER_MEDIA = new Set\(\[[^\]]*'music'/);
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  assert.match(html, /id="view-music"/);
  assert.match(html, /music\.css\?v=\d+/);
  const server = readFileSync(new URL('../src/server.ts', import.meta.url), 'utf8');
  assert.match(server, /req\.method === 'GET' && req\.url\.split\('\?'\)\[0\] === SPOTIFY_CALLBACK_PATH\) return;/);
  assert.match(server, /surfaceGate\(policy, audit, req, reply, 'media'\)/);
  const gi = readFileSync(new URL('../.gitignore', import.meta.url), 'utf8');
  assert.match(gi, /^data\/$/m, 'tokens live under the gitignored data dir');
});

test('unknown product: no non-Premium claim, commands are attempted, /me re-asked at most hourly', async () => {
  let me = 0, product;
  const a = await app({ routes: {
    'GET /me': () => { me++; return [200, { id: 'devon_sp', display_name: 'Devon', ...(product ? { product } : {}) }]; },
    'GET /me/player/devices': () => [200, { devices: [ECHO] }],
    'PUT /me/player': () => [204, null],
  } });
  const { cb } = await link(a);
  assert.doesNotMatch(cb.body, /not Premium/);
  assert.equal(me, 1);
  let st = await a.call('GET', `${SP}/status`);   // retries /me once (still no product)
  assert.equal(me, 2);
  assert.equal(st.body.account.premium, null);
  assert.equal(st.body.reason, null);
  await a.call('GET', `${SP}/status`);
  assert.equal(me, 2, 'not again within the hour');
  const n = a.fake.calls.length;
  const r = await a.call('PUT', `${SP}/transfer`, { device_id: 'echo1' });
  assert.notEqual(r.body?.error, 'premium_required');
  assert.ok(a.fake.calls.length > n, 'the command went to Spotify');
  // An hour later Spotify answers: stored.
  a.clock.t += 3600_001; product = 'premium';
  st = await a.call('GET', `${SP}/status`);
  assert.equal(me, 3);
  assert.equal(st.body.account.premium, true);
  assert.equal(a.store.get('devon').product, 'premium');
  // The card shows nothing alarming for unknown.
  assert.doesNotMatch(accountHtml({ configured: true, linked: true, account: { display_name: 'Devon', premium: null }, reason: null }), /not Premium/);
});

/* ---------------------------------------------------------- failures: links, limits, races */

const isRefresh = (init) => new URLSearchParams(init.body).get('grant_type') === 'refresh_token';

test('429: Spotify is left alone until Retry-After has passed; a used-up quota says so', async () => {
  let n = 0, reason;
  const a = await app({ routes: { 'GET /me/playlists': () => (n++, [429, { error: { status: 429, reason } }, { 'retry-after': '30' }]), 'GET /me/player/devices': () => [200, { devices: [ECHO] }] } });
  await link(a);
  assert.match((await a.call('GET', `${SP}/playlists`)).body.reason, /30 s/);
  a.clock.t += 10_000;
  const r = await a.call('GET', `${SP}/devices`);
  assert.equal(r.status, 429);
  assert.match(r.body.reason, /20 s/, 'the limit is per app: other requests wait too');
  assert.equal(n, 1);
  a.clock.t += 21_000;
  assert.equal((await a.call('GET', `${SP}/devices`)).status, 200);
  reason = 'QUOTA_EXCEEDED';
  assert.equal((await a.call('GET', `${SP}/playlists`)).body.error, 'quota_exceeded');
});

test('a refresh that fails for another reason keeps the link', async () => {
  let down = true;
  const a = await app({ routes: {
    'POST /api/token': ({ init }) => (isRefresh(init) && down ? [503, { error: 'temporarily_unavailable' }] : tokenOk()()),
    'GET /me/player/devices': () => [200, { devices: [ECHO] }],
  } });
  await link(a);
  a.clock.t += 2 * 3600_000;
  assert.equal((await a.call('GET', `${SP}/devices`)).status, 502);
  assert.equal((await a.call('GET', `${SP}/status`)).body.linked, true);
  down = false;
  assert.equal((await a.call('GET', `${SP}/devices`)).status, 200);
});

test('a link Spotify ended keeps its reason, holds no tokens, and is not counted as linked', async () => {
  const a = await app({ routes: { 'POST /api/token': ({ init }) => (isRefresh(init) ? [400, { error: 'invalid_grant', error_description: 'Refresh token expired' }] : tokenOk()()) } });
  await link(a);
  a.clock.t += 2 * 3600_000;
  await a.call('GET', `${SP}/now`);
  const st = (await a.call('GET', `${SP}/status`)).body;
  assert.deepEqual([st.linked, st.link_ended], [false, true]);
  assert.match(st.reason, /stopped working.*older than 6 months.*Link Spotify again/);
  assert.deepEqual(a.store.users(), []);
  assert.doesNotMatch(readFileSync(join(a.dir, 'spotify', 'tokens.json'), 'utf8'), /AT1|RT1/);
  await link(a);
  assert.equal((await a.call('GET', `${SP}/status`)).body.linked, true);
});

test('unlinking while a refresh is under way: the late answer does not link the person again', async () => {
  let free; const held = new Promise((r) => { free = r; });
  const a = await app({ routes: { 'POST /api/token': async ({ init }) => { if (isRefresh(init)) await held; return tokenOk()(); }, 'GET /me/player/devices': () => [200, { devices: [ECHO] }] } });
  await link(a);
  a.clock.t += 2 * 3600_000;
  const job = a.call('GET', `${SP}/devices`);
  await new Promise((r) => setTimeout(r, 20));
  await a.call('DELETE', `${SP}/link`);
  free();
  assert.notEqual((await job).status, 200);
  assert.equal(a.store.get('devon'), null);
});

test('the same Spotify account cannot be linked for both people', async () => {
  const a = await app();
  await link(a, 'devon');
  const r = await a.call('POST', `${SP}/link`, {}, 'vida');
  const cb = await a.call('GET', `${SPOTIFY_CALLBACK_PATH}?code=C&state=${encodeURIComponent(new URL(r.body.url).searchParams.get('state'))}`);
  assert.notEqual(cb.status, 200);
  assert.match(cb.body, /already linked for Devon/);
  assert.equal(a.store.get('vida'), null);
  assert.ok(a.store.get('devon'));
});

test('no answer to the browser is a 401: the app would read it as signed out of casa', async () => {
  const a = await app({ routes: { 'GET /me/playlists': () => [401, { error: { status: 401, message: 'Invalid access token' } }] } });
  await link(a);
  const r = await a.call('GET', `${SP}/playlists`);
  assert.equal(r.status, 409);
  assert.match(r.body.reason, /Link Spotify again/);
  for (const s of [400, 401, 403, 404, 429, 500]) assert.notEqual(explain(s, null, null).status, 401);
});

test('explain: a missing permission, a sleeping speaker and missing music are three different things', () => {
  assert.equal(explain(403, { error: { message: 'Insufficient client scope' } }, null).code, 'relink_needed');
  assert.equal(explain(404, { error: { message: 'Device not found' } }, null).code, 'device_not_found');
  assert.equal(explain(404, { error: { message: 'Resource not found' } }, null).code, 'spotify_not_found');
});

test('an account that became Premium after linking is noticed when it plays', async () => {
  let product = 'free';
  const a = await app({ routes: { 'GET /me': () => meOk(product)(), 'PUT /me/player/play': () => [204, null] } });
  await link(a);
  assert.equal((await a.call('PUT', `${SP}/play`, {})).body.error, 'premium_required');
  product = 'premium';
  a.clock.t += 61 * 60_000;
  assert.equal((await a.call('PUT', `${SP}/play`, {})).status, 200);
});

test('an unreadable answer is an error, not "nothing"', async () => {
  const a = await app({ routes: { 'GET /me/player/devices': () => [200, { oops: 1 }] } });
  await link(a);
  const r = await a.call('GET', `${SP}/devices`);
  assert.equal(r.status, 502);
  assert.equal(r.body.devices, undefined);
});
