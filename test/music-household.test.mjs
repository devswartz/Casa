// One speaker pipe (docs/music-rooms.md "One speaker pipe"): an Echo answers to
// ONE Alexa account, so only one Spotify account (the "pipe") can play on the
// speakers. Two fake accounts: Devon's Spotify lists the Echos, Vida's lists only
// her MacBook. Everything that plays on the rooms goes through the pipe, whoever
// asks; browsing stays each person's own. Nothing here plays a real speaker.
import test from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { tmpDir } from './tmp.mjs';
import { MusicZones, MusicPrefs, WAKE_PHRASE } from '../dist/music-zones.js';
import { MusicRooms, MusicHolds } from '../dist/music-rooms.js';
import { registerMusicRoutes } from '../dist/music-routes.js';
import { MusicBrowse, registerMusicBrowseRoutes, forPipe, PIPE_CHUNK } from '../dist/music-browse.js';
import { SpotifyError } from '../dist/spotify.js';
import { fakeHa, SP_DEVICES, fakeHousehold, HH_ITEM, VIDA_MAC } from './music-fixtures.mjs';

const ITEM = HH_ITEM, MAC = VIDA_MAC;
const tr = (i) => `spotify:track:Tr${String(i).padStart(6, '0')}`;
const household = (o) => fakeHousehold(SpotifyError, o);

function make(o = {}) {
  const ha = fakeHa({ live: true });
  const spotify = household(o);
  const dir = tmpDir('casa-household-');
  const prefs = new MusicPrefs(dir);
  const holds = new MusicHolds(dir);
  const clock = { t: 1_800_000_000_000 };
  const sleep = async (ms) => { clock.t += ms; await new Promise((r) => setImmediate(r)); };
  const zones = new MusicZones({ ha, spotify, prefs, now: () => clock.t, sleep, wakeWaitMs: 4000, wakePollMs: 1000 });
  const rooms = new MusicRooms({ zones, spotify, holds, prefs, now: () => clock.t, sleep, rewakeTries: 2, rewakeEveryMs: 1000, volumeGapMs: 0, resolve: (v, p, m) => forPipe(spotify, v, p, m) });
  return { ha, spotify, holds, zones, rooms, clock, dir, prefs };
}
/** Spotify commands (not reads) sent with this account's token. */
const commands = (sp, u) => sp.calls.filter((c) => c[1] === u && c[0] !== 'call');
const wakes = (ha) => ha.calls.filter((c) => c.service === 'play_media' && c.data.media_content_id === WAKE_PHRASE);

test('pipe: the account whose Spotify lists the Echos plays the speakers; found from the lists, never a name', async () => {
  const m = make();
  assert.equal((await m.rooms.pipe()).user, 'devon');
  assert.equal(m.holds.meta('pipe'), 'devon', 'remembered for when an idle Echo drops off every list');
  const swapped = make({ lists: { devon: [{ id: 'iph', name: "Devon's iPhone", type: 'Smartphone' }], vida: SP_DEVICES } });
  assert.equal((await swapped.rooms.pipe()).user, 'vida');
  // Nobody lists them right now: the one remembered is still the pipe.
  m.spotify.lists = { devon: [], vida: MAC };
  assert.equal((await m.rooms.pipe(true)).user, 'devon');
  // Never known and nobody lists them: say so instead of guessing (and never wake for a guess).
  const blind = make({ lists: { devon: [], vida: MAC } });
  const p = await blind.rooms.pipe();
  assert.equal(p.user, null);
  assert.match(p.reason, /none of the linked accounts lists them/);
  await assert.rejects(blind.rooms.play('vida', { context_uri: 'spotify:album:Al1' }, ['kitchen']), (e) => e.code === 'no_pipe');
  assert.deepEqual(wakes(blind.ha), []);
  assert.equal((await blind.rooms.state('vida')).rooms.length, 5, 'the rooms still show');
  // Only one person linked: that account is the pipe.
  assert.equal((await make({ linked: ['vida'], lists: { vida: SP_DEVICES } }).rooms.pipe()).user, 'vida');
});

test('Vida plays an album: it plays on the pipe account (Devon\'s), never with Vida\'s token, no wake; "Started by Vida"', async () => {
  const m = make();
  const s = await m.rooms.play('vida', { context_uri: 'spotify:album:Al1' }, ['kitchen']);
  assert.deepEqual(m.spotify.calls.filter((c) => c[0] === 'play'), [['play', 'devon', { device_id: 'kit', context_uri: 'spotify:album:Al1' }]]);
  assert.deepEqual(commands(m.spotify, 'vida'), [], 'Vida\'s account never commands a speaker');
  assert.deepEqual(wakes(m.ha), [], 'no Alexa wake (it would only have restarted the pipe account\'s music)');
  assert.equal(s.started_by, 'you');
  assert.deepEqual(s.now.rooms, ['kitchen']);
  const d = await m.rooms.state('devon');
  assert.equal(d.started_by, 'Vida', 'Devon sees the same music, started by Vida');
  assert.equal(d.now.title, 'Harbor Lights');
  assert.doesNotMatch(JSON.stringify(d), /Vida's music|Devon's music/);
});

test('the bug of 2026-12-20: Vida playing on rooms Devon\'s music is in takes them on the one stream; nothing fights', async () => {
  const m = make();
  Object.assign(m.spotify.player('devon'), { device: 'kit_amzn_2', playing: true, item: ITEM }); // Devon's music Upstairs
  const s = await m.rooms.play('vida', { context_uri: 'spotify:album:Al2' }, ['kitchen']);
  assert.deepEqual(commands(m.spotify, 'vida'), []);
  assert.deepEqual(wakes(m.ha), []);
  assert.equal(m.spotify.player('devon').device, 'kit', 'one stream, now in the Kitchen');
  assert.equal(m.spotify.player('devon').playing, true);
  assert.deepEqual(s.now.rooms, ['kitchen']);
  assert.equal(s.started_by, 'you');
  // And on a set that spans more rooms than asked: the same stream moves to exactly what was asked.
  const t = await m.rooms.play('vida', { context_uri: 'spotify:album:Al3' }, ['kitchen', 'living_room']);
  assert.deepEqual(t.now.rooms.sort(), ['kitchen', 'living_room']);
  assert.deepEqual(commands(m.spotify, 'vida'), []);
});

test('Vida\'s private playlist: read with HER token, played on the pipe as songs starting at the tapped one; local files skipped', async () => {
  const uris = ['spotify:local:a:b:c:1', ...Array.from({ length: 30 }, (_, i) => tr(i))];
  const m = make({ playlists: { PlVida1: { owner: 'vida', public: false, uris } } });
  await m.rooms.play('vida', { context_uri: 'spotify:playlist:PlVida1', offset_uri: tr(5) }, ['kitchen']);
  const reads = m.spotify.calls.filter((c) => c[0] === 'call');
  assert.deepEqual(reads[0], ['call', 'devon', 'GET /playlists/PlVida1'], 'first: can the pipe open it? (no)');
  assert.ok(reads.slice(1).every((c) => c[1] === 'vida' && c[2] === 'GET /playlists/PlVida1/items'), 'its songs are read with Vida\'s own token');
  const play = m.spotify.calls.find((c) => c[0] === 'play');
  assert.equal(play[1], 'devon');
  assert.deepEqual(play[2].uris, Array.from({ length: 25 }, (_, i) => tr(i + 5)), 'from the tapped song on');
  assert.equal(play[2].context_uri, undefined);
  // Devon's own pick of the same kind goes as it is (he IS the pipe).
  const d = make({ playlists: { PlDev: { owner: 'devon', public: false, uris } } });
  await d.rooms.play('devon', { context_uri: 'spotify:playlist:PlDev' }, ['kitchen']);
  assert.deepEqual(d.spotify.calls.find((c) => c[0] === 'play')[2].context_uri, 'spotify:playlist:PlDev');
  assert.deepEqual(d.spotify.calls.filter((c) => c[0] === 'call'), [], 'no reading at all');
});

test('a playlist the pipe can open goes as the playlist; a long private one plays the first 100 songs and says so', async () => {
  const big = Array.from({ length: 260 }, (_, i) => tr(i));
  const m = make({ playlists: { PlPub: { owner: 'vida', public: true, uris: big }, PlBig: { owner: 'vida', public: false, uris: big } } });
  await m.rooms.play('vida', { context_uri: 'spotify:playlist:PlPub', offset_uri: tr(3) }, ['kitchen']);
  assert.deepEqual(m.spotify.calls.find((c) => c[0] === 'play')[2], { device_id: 'kit', context_uri: 'spotify:playlist:PlPub', offset_uri: tr(3) });
  const s = await m.rooms.play('vida', { context_uri: 'spotify:playlist:PlBig' }, ['kitchen']);
  const sent = m.spotify.calls.filter((c) => c[0] === 'play').at(-1)[2].uris;
  assert.equal(sent.length, PIPE_CHUNK);
  assert.equal(sent[0], tr(0));
  assert.match(s.note, /Playing 100 songs from this playlist/);
});

test('cannot be played: podcasts, and a playlist of only local files, say so plainly (nothing is sent)', async () => {
  const m = make({ playlists: { PlLocal: { owner: 'vida', public: false, uris: ['spotify:local:x:y:z:1'] } } });
  await assert.rejects(forPipe(m.spotify, 'vida', 'devon', { context_uri: 'spotify:show:Sh1' }), (e) => e.code === 'cannot_play' && /Podcasts can't be played/.test(e.message));
  await assert.rejects(m.rooms.play('vida', { context_uri: 'spotify:playlist:PlLocal' }, ['kitchen']), (e) => e.code === 'cannot_play' && /local files/.test(e.message));
  await assert.rejects(forPipe(m.spotify, 'vida', 'devon', { context_uri: 'spotify:user:vida:collection' }), (e) => e.code === 'cannot_play' && /Liked Songs/.test(e.message));
  assert.deepEqual(m.spotify.calls.filter((c) => c[0] === 'play'), []);
});

test('controls from anyone (Vida, or a person with no Spotify link) act on the pipe\'s music with the pipe token', async () => {
  const m = make({ linked: ['devon', 'vida'] });
  Object.assign(m.spotify.player('devon'), { device: 'kit', playing: true, item: ITEM });
  for (const who of ['vida', 'guest']) {
    await m.rooms.player(who, 'pause');
    await m.rooms.player(who, 'next');
    await m.rooms.seek(who, 30_000);
    await m.rooms.shuffle(who, true);
    await m.rooms.repeat(who, 'context');
  }
  assert.deepEqual(m.spotify.calls.map((c) => c[1]).filter((u) => u !== 'devon'), [], 'every command went with Devon\'s token');
  const g = await m.rooms.state('guest');
  assert.equal(g.spotify.linked, false, 'the guest sees Link Spotify for Change music');
  assert.equal(g.now.title, 'Harbor Lights', '...and still sees and controls what plays');
  // Room and All rooms volume work whoever started it (HA, not Spotify).
  await m.rooms.roomVolume('vida', 'kitchen', 40);
  await m.rooms.masterVolume('guest', 30);
  assert.ok(m.ha.calls.some((c) => c.service === 'volume_set'));
});

test('state polling never commands Spotify or wakes a speaker, for anyone', async () => {
  const m = make();
  Object.assign(m.spotify.player('devon'), { device: 'kit_amzn_2', playing: true, item: ITEM });
  Object.assign(m.spotify.player('vida'), { device: 'mac', playing: true, item: { ...ITEM, name: 'On her MacBook' } });
  for (let i = 0; i < 6; i++) { await m.rooms.state(i % 2 ? 'vida' : 'devon', { fresh: true }); m.clock.t += 3000; }
  await m.rooms.reconcile();
  assert.deepEqual(m.spotify.calls.filter((c) => c[0] !== 'call'), []);
  assert.deepEqual(wakes(m.ha), []);
  const s = await m.rooms.state('vida');
  assert.equal(s.now.title, 'Harbor Lights', 'the household view is the speakers\' music, not Vida\'s MacBook');
});

test('routes: anyone\'s player commands are audited by who; queue reads and adds on the pipe account; podcasts are a plain 400', async () => {
  const m = make();
  Object.assign(m.spotify.player('devon'), { device: 'kit', playing: true, item: ITEM });
  const f = Fastify();
  const audit = [];
  f.addHook('preHandler', async (req) => { req.principal = { user: req.headers['x-who'] ?? 'devon', role: 'member', device: 't' }; });
  const gate = (req) => req.principal;
  registerMusicRoutes(f, { zones: m.zones, rooms: m.rooms, audit: { log: (e) => audit.push(e) }, gate });
  registerMusicBrowseRoutes(f, { browse: new MusicBrowse(m.spotify), pipe: (u) => m.rooms.pipeFor(u), audit: { log: (e) => audit.push(e) }, gate });
  await f.ready();
  const call = async (method, url, body, who) => { const r = await f.inject({ method, url, payload: body, headers: { "x-who": who } }); return { status: r.statusCode, body: r.json() }; };
  assert.equal((await call('PUT', '/api/v1/music/player/pause', {}, 'vida')).status, 200);
  assert.deepEqual(m.spotify.calls.at(-1), ['pause', 'devon']);
  assert.deepEqual([audit.at(-1).user, audit.at(-1).method], ['vida', 'PUT /api/v1/music/player/pause']);
  assert.equal((await call('PUT', '/api/v1/music/player/seek', { position_ms: 1000 }, 'guest')).status, 200);
  assert.equal(audit.at(-1).user, 'guest');
  const q = await call('GET', '/api/v1/music/browse/queue', undefined, 'vida');
  assert.equal(q.status, 200);
  assert.deepEqual(m.spotify.calls.at(-1), ['call', 'devon', 'GET /me/player/queue']);
  const add = await call('POST', '/api/v1/music/browse/queue', { uri: tr(9) }, 'vida');
  assert.equal(add.status, 200);
  assert.deepEqual(m.spotify.calls.at(-1), ['call', 'devon', 'POST /me/player/queue'], 'the song goes to the speakers\' queue');
  assert.deepEqual([audit.at(-1).user, audit.at(-1).params], ['vida', { account: 'devon' }]);
  const pod = await call('PUT', '/api/v1/music/play', { context_uri: 'spotify:show:Sh1', rooms: ['kitchen'] }, 'vida');
  assert.equal(pod.status, 400);
  assert.match(pod.body.reason, /Podcasts can't be played on the rooms/);
  const vplay = await call('PUT', '/api/v1/music/play', { context_uri: 'spotify:album:Al9', rooms: ["living_room"] }, "vida");
  assert.equal(vplay.status, 200);
  assert.equal(vplay.body.started_by, 'you');
  assert.equal(m.spotify.calls.filter((c) => c[0] === 'play').at(-1)[1], 'devon');
  assert.doesNotMatch(JSON.stringify(vplay.body), /access_token|refresh_token|Bearer/);
  await f.close();
});
