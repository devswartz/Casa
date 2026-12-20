// Media -> Music -> Change music, browsed like the Spotify app
// (src/music-browse.ts, web/assets/music-browse.js, docs/music-browse.md).
// The server routes through Fastify inject with a fake Spotify client, then the
// sheet's pure HTML helpers and what a tap sends to PUT /api/v1/music/play.
import test from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { SpotifyError, SCOPES } from '../dist/spotify.js';
import { MusicBrowse, registerMusicBrowseRoutes, topOf, slimTrack, slimPlaylist, imageOf } from '../dist/music-browse.js';
import { fakeBrowseSpotify, SPA } from './music-fixtures.mjs';
import {
  homeHtml, libraryHtml, searchHtml, albumHtml, playlistHtml, artistHtml, likedHtml, queueHtml, menuHtml,
  failHtml, roomsHtml, miniHtml, playBody, tracksOf, skel,
} from '../web/assets/music-browse.js';

const DEVICE_WORDS = /echo|\bdot\b|alexa|spotify connect|device|speaker group/i;
const B = '/api/v1/music/browse';

async function app(opts = {}) {
  const sp = fakeBrowseSpotify(SpotifyError, opts);
  const f = Fastify();
  const audit = [];
  f.addHook('preHandler', async (req) => {
    const who = req.headers['x-who'] ?? 'devon';
    req.principal = { user: who, role: who === 'devon' ? 'admin' : 'member', device: 'test' };
  });
  registerMusicBrowseRoutes(f, {
    browse: new MusicBrowse(sp), audit: { log: (e) => audit.push(e) },
    gate: (req, reply) => (opts.closed ? (reply.code(404).send({ error: 'not_found' }), null) : req.principal),
  });
  await f.ready();
  const call = async (method, url, body, who) => {
    const r = await f.inject({ method, url, payload: body, headers: who ? { 'x-who': who } : {} });
    return { status: r.statusCode, body: r.json() };
  };
  return { sp, f, audit, call };
}

test('scopes: following is asked for, and Library counts it among the permissions a link may lack', () => {
  assert.ok(SCOPES.includes('user-follow-read'));
  assert.ok(SCOPES.includes('user-library-read') && SCOPES.includes('user-read-recently-played'));
});

test('home: recently played as albums/playlists/artists (once each), your playlists, albums, artists and Liked Songs count', async () => {
  const a = await app();
  const r = await a.call('GET', `${B}/home`);
  assert.equal(r.status, 200);
  const sh = Object.fromEntries(r.body.shelves.map((s) => [s.id, s]));
  assert.deepEqual(Object.keys(sh), ['recent', 'playlists', 'albums', 'artists']);
  assert.deepEqual(sh.recent.items.map((c) => `${c.kind}:${c.name}`),
    ['playlist:Sunday Kitchen', 'album:Glass Sky', 'artist:Tide Runners', 'playlist:Indie Mix'],
    'own playlists by context, the artist context, then albums; each once; songs from Glass Sky without a context fold into it');
  assert.ok(sh.recent.items[2].image, 'the artist gets its picture from the followed list');
  assert.deepEqual(sh.playlists.items.map((c) => c.name), ['Sunday Kitchen', 'Road Trip', 'Indie Mix']);
  assert.equal(sh.playlists.items[0].subtitle, 'By Devon · 3 songs');
  assert.deepEqual(sh.albums.items.map((c) => c.subtitle), ['2023 · The Paper Lanterns', '2025 · Mara Vale']);
  assert.equal(sh.artists.items.length, 3);
  assert.equal(r.body.liked.total, 128);
  assert.match(r.body.note, /new releases/);
  assert.equal(a.sp.calls.find((c) => c.key === 'GET /me/tracks').query.limit, '1', 'the Liked count costs one song');
});

test('per person: Vida sees her own library, never Devon’s', async () => {
  const a = await app();
  const v = await a.call('GET', `${B}/home`, undefined, 'vida');
  const names = JSON.stringify(v.body);
  assert.match(names, /Yoga Flow/);
  assert.doesNotMatch(names, /Sunday Kitchen|Road Trip/);
  assert.equal(v.body.liked.total, 1);
  assert.ok(a.sp.calls.every((c) => c.user === 'vida'));
  const empty = v.body.shelves.find((s) => s.id === 'recent');
  assert.deepEqual(empty.items, []);
  assert.match(empty.reason, /Nothing played recently/);
});

test('a missing permission is a Re-link prompt for just that part; the rest still loads', async () => {
  const a = await app({ missing: { devon: ['user-follow-read', 'user-read-recently-played'] } });
  const r = await a.call('GET', `${B}/home`);
  assert.equal(r.status, 200);
  const sh = Object.fromEntries(r.body.shelves.map((s) => [s.id, s]));
  assert.equal(sh.artists.error, 'relink_needed');
  assert.equal(sh.artists.scope, 'user-follow-read');
  assert.match(sh.artists.reason, /^Re-link Spotify to enable/);
  assert.equal(sh.recent.error, 'relink_needed');
  assert.equal(sh.playlists.items.length, 3);
  assert.ok(!a.sp.calls.some((c) => c.key === 'GET /me/following'), 'casa does not ask Spotify for what the link cannot see');
  assert.deepEqual(r.body.missing_scopes.sort(), ['user-follow-read', 'user-read-recently-played']);
  const html = homeHtml(r.body);
  assert.match(html, /data-brelink/);
  assert.match(html, /Re-link Spotify/);
});

test('a part Spotify refuses shows its reason, never an empty shelf; a 403 about scope asks to re-link', async () => {
  const a = await app({ fail: { 'GET /me/albums': [429, 'rate_limited', 'Spotify is busy: try again in 30 s.'], 'GET /me/following': [403, 'spotify_refused', 'Spotify refused (HTTP 403: Insufficient client scope)'] } });
  const r = await a.call('GET', `${B}/home`);
  const sh = Object.fromEntries(r.body.shelves.map((s) => [s.id, s]));
  assert.deepEqual(sh.albums, { id: 'albums', title: 'Your albums', error: 'rate_limited', reason: 'Spotify is busy: try again in 30 s.' });
  assert.equal(sh.artists.error, 'relink_needed');
  const html = homeHtml(r.body);
  assert.match(html, /Spotify is busy: try again in 30 s\./);
  assert.match(html, /role="alert"/);
});

test('not set up / not linked / gate: one clear answer', async () => {
  let a = await app({ configured: false });
  let r = await a.call('GET', `${B}/home`);
  assert.equal(r.status, 503);
  assert.equal(r.body.error, 'not_configured');
  a = await app({ linked: { devon: true } });
  r = await a.call('GET', `${B}/library`, undefined, 'vida');
  assert.equal(r.status, 401);
  assert.equal(r.body.error, 'not_linked');
  assert.match(r.body.reason, /not linked/);
  a = await app({ closed: true });
  r = await a.call('GET', `${B}/home`);
  assert.equal(r.status, 404);
  assert.equal(a.sp.calls.length, 0);
});

test('library: playlists, Liked Songs, albums and artists', async () => {
  const a = await app();
  const r = await a.call('GET', `${B}/library`);
  assert.equal(r.status, 200);
  assert.equal(r.body.playlists.items.length, 3);
  assert.equal(r.body.albums.items.length, 2);
  assert.equal(r.body.artists.items.length, 3);
  assert.equal(r.body.liked.total, 128);
  const pl = libraryHtml(r.body, 'playlists');
  assert.match(pl, /Liked Songs/);
  assert.match(pl, /Playlist · 128 songs/);
  assert.match(pl, /data-bgo="playlist:PlSunday001"/);
  const ar = libraryHtml(r.body, 'artists');
  assert.match(ar, /data-bgo="artist:ArMaraVale1"/);
  assert.doesNotMatch(ar, /Liked Songs/);
  assert.match(ar, /mb-chip on" data-blib="artists"/);
});

test('liked songs: the list, and the page plays it from the song tapped', async () => {
  const a = await app();
  const r = await a.call('GET', `${B}/liked`);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.tracks.items.map((t) => t.name), ['Glass Sky', 'Salt in the Rigging', 'Low Tide']);
  assert.match(likedHtml(r.body), /Liked Songs/);
  assert.deepEqual(playBody('liked', r.body, 1), { uris: ['spotify:track:TrHarbor002', 'spotify:track:TrLowTide01'] });
  assert.deepEqual(playBody('liked', r.body, null), { uris: r.body.tracks.items.map((t) => t.uri) });
});

test('search: grouped results, a top result, type chips, bad input refused', async () => {
  const a = await app();
  const r = await a.call('GET', `${B}/search?q=lantern`);
  assert.equal(r.status, 200);
  assert.equal(r.body.top.kind, 'artist');
  assert.equal(r.body.top.name, 'The Paper Lanterns');
  assert.ok(r.body.tracks.length >= 4);
  assert.equal(a.sp.calls.at(-1).query.limit, '10', 'Spotify allows 10 per type since February 2026');
  assert.equal(a.sp.calls.at(-1).query.type, 'track,artist,album,playlist');
  assert.ok(r.body.playlists.every(Boolean), 'Spotify’s null playlist entries are dropped');
  const html = searchHtml(r.body, { q: 'lantern' });
  for (const h of ['Top result', 'Songs', 'Artists', 'Albums']) assert.match(html, new RegExp(`<h3>${h}</h3>`));
  const t = await a.call('GET', `${B}/search?q=glass&type=album`);
  assert.equal(t.body.type, 'album');
  assert.equal(t.body.top, null);
  assert.equal(a.sp.calls.at(-1).query.type, 'album');
  assert.deepEqual(t.body.tracks, []);
  const none = await a.call('GET', `${B}/search?q=zzzz`);
  assert.match(none.body.reason, /found nothing for "zzzz"/);
  assert.match(searchHtml(none.body, { q: 'zzzz' }), /found nothing/);
  assert.equal((await a.call('GET', `${B}/search?q=`)).status, 400);
  assert.equal((await a.call('GET', `${B}/search?q=x&type=show`)).status, 400);
  assert.equal((await a.call('GET', `${B}/search?q=${'x'.repeat(201)}`)).status, 400);
});

test('topOf: exact name first (artist before song), then an artist whose name starts so', () => {
  const r = { tracks: [slimTrack(SPA.T.glass1)], artists: [{ kind: 'artist', name: 'Mara Vale' }], albums: [{ kind: 'album', name: 'Glass Sky' }], playlists: [] };
  assert.equal(topOf('glass sky', r).kind, 'track');
  assert.equal(topOf('mara', r).kind, 'artist');
  assert.equal(topOf('vale', r).kind, 'artist');
  assert.equal(topOf('qq', r).kind, 'track', 'else the first song');
});

test('album: art, tracklist with numbers, Play/Shuffle; a tap plays the album from that song', async () => {
  const a = await app();
  const r = await a.call('GET', `${B}/album/AlHarbor001`);
  assert.equal(r.status, 200);
  assert.equal(r.body.album.year, '2023');
  assert.equal(r.body.tracks.items.length, 4);
  assert.ok(r.body.tracks.items.every((t) => t.image === r.body.album.image), 'album songs carry the album art');
  const html = albumHtml(r.body, 'spotify:track:TrHarbor002');
  assert.match(html, /data-ball="play"/);
  assert.match(html, /data-ball="shuffle"/);
  assert.match(html, /data-bgo="artist:ArLantern01"/);
  assert.match(html, /mb-track now/, 'the song playing is marked');
  assert.match(html, /aria-label="Explicit"/);
  assert.deepEqual(playBody('album', r.body, 2), { context_uri: 'spotify:album:AlHarbor001', offset_uri: 'spotify:track:TrHarbor003' });
  assert.deepEqual(playBody('album', r.body, null), { context_uri: 'spotify:album:AlHarbor001' });
  assert.deepEqual(playBody('album', r.body, null, { shuffle: true, rnd: () => 0.99 }), { context_uri: 'spotify:album:AlHarbor001', offset_uri: 'spotify:track:TrHarbor004' });
  assert.equal((await a.call('GET', `${B}/album/bad-id!`)).status, 400);
  const nf = await a.call('GET', `${B}/album/AlNope00001`);
  assert.equal(nf.status, 404);
  assert.equal(nf.body.service, 'spotify');
});

test('playlist: owner, description without HTML, songs from the new items/item shape; someone else’s playlist says why no songs show', async () => {
  const a = await app();
  const r = await a.call('GET', `${B}/playlist/PlSunday001`);
  assert.equal(r.status, 200);
  assert.equal(r.body.playlist.owner, 'Devon');
  assert.equal(r.body.playlist.description, 'Slow songs for slow mornings');
  assert.deepEqual(r.body.tracks.items.map((t) => t.name), ['Harbor Lights', 'Paper Moons', 'Low Tide']);
  assert.match(playlistHtml(r.body), /By <b>Devon<\/b> · 3 songs/);
  assert.deepEqual(playBody('playlist', r.body, 1), { context_uri: 'spotify:playlist:PlSunday001', offset_uri: 'spotify:track:TrGlassSk02' });
  const o = await a.call('GET', `${B}/playlist/PlOthers001`);
  assert.equal(o.status, 200);
  assert.equal(o.body.tracks.error, 'not_shared');
  const html = playlistHtml(o.body);
  assert.match(html, /only for your own playlists/);
  assert.match(html, /data-ball="play"/, 'it can still be played');
  assert.deepEqual(playBody('playlist', o.body, null), { context_uri: 'spotify:playlist:PlOthers001' });
});

test('artist: Popular songs (from search, this artist only) and albums; Play plays the artist', async () => {
  const a = await app();
  const r = await a.call('GET', `${B}/artist/ArLantern01`);
  assert.equal(r.status, 200);
  assert.ok(r.body.popular.items.length >= 3);
  assert.ok(r.body.popular.items.every((t) => t.artists.some((x) => x.id === 'ArLantern01')));
  assert.equal(a.sp.calls.find((c) => c.key === 'GET /search').query.q, 'artist:"The Paper Lanterns"');
  assert.deepEqual(r.body.albums.items.map((c) => c.name), ['Harbor Lights', 'Early Lanterns']);
  const html = artistHtml(r.body);
  assert.match(html, /<h3>Popular<\/h3>/);
  assert.match(html, /<h3>Albums<\/h3>/);
  assert.deepEqual(playBody('artist', r.body, null), { context_uri: 'spotify:artist:ArLantern01' });
  assert.deepEqual(playBody('artist', r.body, 1).uris[0], r.body.popular.items[1].uri);
});

test('queue: now and next; Add to queue goes to Spotify, is audited, and says why when nothing plays', async () => {
  const a = await app();
  const q = await a.call('GET', `${B}/queue`);
  assert.equal(q.status, 200);
  assert.equal(q.body.now.name, 'Harbor Lights');
  assert.deepEqual(q.body.next.map((t) => t.name), ['Salt in the Rigging', 'Lighthouse Keeper', 'Paper Moons']);
  const html = queueHtml(q.body);
  assert.match(html, /Now playing/);
  assert.match(html, /Next up/);
  const ok = await a.call('POST', `${B}/queue`, { uri: 'spotify:track:TrGlassSk03' });
  assert.equal(ok.status, 200);
  const sent = a.sp.calls.at(-1);
  assert.equal(sent.key, 'POST /me/player/queue');
  assert.equal(sent.query.uri, 'spotify:track:TrGlassSk03');
  assert.equal(a.audit.at(-1).target, 'spotify:track:TrGlassSk03');
  assert.equal((await a.call('POST', `${B}/queue`, { uri: 'spotify:album:AlHarbor001' })).status, 400);
  assert.equal((await a.call('POST', `${B}/queue`, {})).status, 400);
  const idle = await app({ fail: { 'POST /me/player/queue': [404, 'no_active_device', 'No active device'] } });
  const r = await idle.call('POST', `${B}/queue`, { uri: 'spotify:track:TrGlassSk03' });
  assert.equal(r.status, 409);
  assert.equal(r.body.error, 'nothing_playing');
  assert.match(r.body.reason, /Nothing is playing in a room/);
  assert.doesNotMatch(r.body.reason, DEVICE_WORDS);
  const v = await a.call('GET', `${B}/queue`, undefined, 'vida');
  assert.match(queueHtml(v.body), /Nothing comes next|Nothing/);
});

test('slim helpers: playlists count items or tracks, images pick a size, only songs count as tracks', () => {
  assert.equal(slimPlaylist({ uri: 'spotify:playlist:x', id: 'x', name: 'n', tracks: { total: 2 } }).subtitle, 'Playlist · 2 songs');
  assert.equal(slimTrack({ uri: 'spotify:episode:e', name: 'pod' }), null);
  assert.equal(imageOf([{ url: 'a', width: 64 }, { url: 'b', width: 640 }, { url: 'c', width: 300 }]), 'c');
  assert.equal(imageOf([]), null);
});

/* ------------------------------------------------------------------ the sheet's HTML */

const room = (id, name, extra = {}) => ({ id, name, floor: 'up', on: false, can_play: true, hidden: false, ...extra });
const ST = {
  rooms: [room('kitchen', 'Kitchen', { on: true }), room('office', 'Office'), room('attic', 'Attic', { hidden: true }), room('garage', 'Garage', { can_play: false })],
  chips: [{ id: 'everywhere', name: 'Everywhere', rooms: ['kitchen', 'office'] }],
  now: { playing: true, title: 'Harbor Lights', label: 'Kitchen', art: null, uri: 'spotify:track:TrHarbor001', rooms: ['kitchen'] },
};

test('rooms picker: rooms and floor chips, never hidden or unplayable rooms; nothing picked says so', () => {
  const closed = roomsHtml(ST, new Set(['kitchen']), false, 'Kitchen');
  assert.match(closed, /Plays in Kitchen/);
  assert.doesNotMatch(closed, /data-broom=/);
  const open = roomsHtml(ST, new Set(['kitchen', 'office']), true, 'Everywhere');
  assert.match(open, /data-bfloor="everywhere"/);
  assert.match(open, /mb-chip on" data-bfloor/);
  assert.match(open, /data-broom="office"/);
  assert.doesNotMatch(open, /attic|garage/);
  assert.match(roomsHtml(ST, new Set(), false, ''), /Pick rooms to play in/);
});

test('mini player and menu: play/pause, Add to queue, Go to album / artist', () => {
  assert.match(miniHtml(ST), /data-bpp="pause"/);
  assert.equal(miniHtml({ ...ST, now: null }), '');
  const t = slimTrack(SPA.T.harbor3);
  const m = menuHtml(t);
  for (const a of ['play', 'queue', 'album', 'artist']) assert.match(m, new RegExp(`data-bmact="${a}"`));
  assert.match(m, /Add to queue/);
});

test('loading shows skeletons, a failed page its reason with role=alert; relink offers the button', () => {
  assert.match(homeHtml(null), /aria-busy="true"/);
  assert.match(albumHtml(null), /aria-busy="true"/);
  assert.match(searchHtml(null, { q: 'x', busy: true }), /aria-busy/);
  assert.match(skel.list(2), /mb-srow/);
  const f = albumHtml({ error: 'rate_limited', reason: 'Spotify is busy.' });
  assert.match(f, /role="alert"/);
  assert.match(f, /Spotify is busy\./);
  assert.match(failHtml({ error: 'relink_needed', reason: 'Re-link Spotify to enable your albums.' }), /data-brelink/);
  assert.match(failHtml({}), /Spotify did not answer/);
});

test('rooms only: no device words anywhere in the sheet', async () => {
  const a = await app();
  const pages = [
    homeHtml((await a.call('GET', `${B}/home`)).body),
    libraryHtml((await a.call('GET', `${B}/library`)).body),
    searchHtml((await a.call('GET', `${B}/search?q=lantern`)).body, { q: 'lantern' }),
    albumHtml((await a.call('GET', `${B}/album/AlHarbor001`)).body),
    playlistHtml((await a.call('GET', `${B}/playlist/PlOthers001`)).body),
    artistHtml((await a.call('GET', `${B}/artist/ArLantern01`)).body),
    queueHtml((await a.call('GET', `${B}/queue`)).body),
    roomsHtml(ST, new Set(['kitchen']), true, 'Kitchen'), miniHtml(ST), menuHtml(slimTrack(SPA.T.harbor1)),
  ];
  for (const h of pages) assert.doesNotMatch(h.replace(/<[^>]+>/g, ' '), DEVICE_WORDS);
});

test('escaping: names from Spotify cannot inject markup', () => {
  const evil = { album: { kind: 'album', id: 'x', uri: 'spotify:album:x', name: '<img src=x onerror=alert(1)>', artists: [{ id: 'a', name: '"><b>' }], image: null }, tracks: { items: [] } };
  const h = albumHtml(evil);
  assert.doesNotMatch(h, /<img src=x/);
  assert.match(h, /&lt;img/);
});

test('tracksOf: the songs each page lists', () => {
  assert.deepEqual(tracksOf('home', {}), []);
  assert.deepEqual(tracksOf('search', { tracks: [1] }), [1]);
  assert.deepEqual(tracksOf('artist', { popular: { items: [2] } }), [2]);
  assert.deepEqual(tracksOf('album', { error: 'x' }), []);
});
