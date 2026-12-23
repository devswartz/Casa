// Failures of the shared speakers (docs/music-rooms.md "When something fails"):
// each says what failed, which room, whose Spotify and who asked; nothing is
// left half done; two changes at once do not undo each other; and one person's
// Spotify is never taken for the other's. Fakes only: nothing here plays a real speaker.
import test from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { tmpDir } from './tmp.mjs';
import { MusicZones, MusicPrefs, WAKE_PHRASE } from '../dist/music-zones.js';
import { MusicRooms, MusicHolds } from '../dist/music-rooms.js';
import { registerMusicRoutes } from '../dist/music-routes.js';
import { forPipe, registerMusicBrowseRoutes } from '../dist/music-browse.js';
import { registerSpotifyRoutes } from '../dist/spotify-routes.js';
import { SpotifyError } from '../dist/spotify.js';
import { nowHtml, problemHtml } from '../web/assets/music-view.js';
import { fakeHa, SP_DEVICES, fakeHousehold, HH_ITEM, VIDA_MAC } from './music-fixtures.mjs';

const ITEM = HH_ITEM;
const AL = { context_uri: 'spotify:album:Al1' };
function make(o = {}) {
  const ha = fakeHa({ live: true, ...o.ha });
  const spotify = fakeHousehold(SpotifyError, o);
  const dir = tmpDir('casa-music-errors-');
  const prefs = new MusicPrefs(dir), holds = new MusicHolds(dir);
  const clock = { t: 1_800_000_000_000 };
  const sleep = async (ms) => { clock.t += ms; await new Promise((r) => setImmediate(r)); };
  const zones = new MusicZones({ ha, spotify, prefs, now: () => clock.t, sleep, wakeWaitMs: 4000, wakePollMs: 1000 });
  const rooms = new MusicRooms({ zones, spotify, holds, prefs, now: () => clock.t, sleep, rewakeTries: 2, rewakeEveryMs: 1000, volumeGapMs: 0, resolve: (v, p, m) => forPipe(spotify, v, p, m) });
  return { ha, spotify, holds, zones, rooms, clock, prefs };
}
const playing = (m, device = 'kit', o = {}) => Object.assign(m.spotify.player('devon'), { device, playing: true, item: ITEM, ...o });
const failWith = (m, name, e) => { const was = m.spotify[name]; m.spotify[name] = async () => { throw e; }; return () => { m.spotify[name] = was; }; };
const caught = async (p) => { try { await p; } catch (e) { return e; } assert.fail('did not fail'); };
const count = (m, what) => m.spotify.calls.filter((c) => c[0] === what).length;

test('every failed play or control says what, which room, whose Spotify and who asked', async () => {
  const m = make();
  failWith(m, 'play', new SpotifyError(403, 'premium_required', 'This Spotify account is not Premium.'));
  const e = await caught(m.rooms.play('vida', AL, ['kitchen']));
  assert.equal(e.code, 'premium_required');
  assert.equal(e.message, "Devon's Spotify account is not Premium.", "never read as Vida's own account");
  const b = e.toJSON();
  assert.deepEqual([b.what, b.room, b.account, b.by], ['play', 'Kitchen', 'Devon', 'Vida']);
  assert.equal(b.detail, "Tried to play · Kitchen · on Devon's Spotify · asked by you");
  const own = await caught(m.rooms.play('devon', AL, ['kitchen']));
  assert.equal(own.message, 'This Spotify account is not Premium.');
  assert.match(own.toJSON().detail, /on your Spotify · asked by you/);
  // A control names the room the music is in.
  playing(m, 'kit');
  failWith(m, 'command', new SpotifyError(429, 'rate_limited', 'Spotify asked casa to slow down; try again in 7 s.'));
  const c = (await caught(m.rooms.player('vida', 'next'))).toJSON();
  assert.match(c.reason, /7 s/);
  assert.deepEqual([c.what, c.room], ['skip to the next song', 'Kitchen']);
});

test('routes: the failure reaches the browser with its detail and is in the audit log; a fault inside casa is not a bare 500', async () => {
  const m = make();
  const f = Fastify(), audit = [];
  registerMusicRoutes(f, { zones: m.zones, rooms: m.rooms, audit: { log: (e) => audit.push(e) }, gate: () => ({ user: 'vida', role: 'member', device: 'test' }) });
  const put = (payload) => f.inject({ method: 'PUT', url: '/api/v1/music/play', payload });
  let undo = failWith(m, 'play', new SpotifyError(502, 'spotify_error', 'Spotify had a problem (HTTP 503). Try again.'));
  let r = await put({ ...AL, rooms: ['kitchen'] });
  assert.equal(r.statusCode, 502);
  assert.match(r.json().detail, /Kitchen · on Devon's Spotify/);
  assert.equal(audit.at(-1).reason, 'music failed: spotify_error');
  assert.equal(audit.at(-1).user, 'vida');
  assert.deepEqual(audit.at(-1).params, { error: 'Spotify had a problem (HTTP 503). Try again.', room: 'Kitchen', account: 'Devon' });
  undo();
  failWith(m, 'play', new TypeError('x is undefined'));
  r = await put({ ...AL, rooms: ['kitchen'] });
  assert.equal(r.statusCode, 500);
  assert.match(r.json().reason, /went wrong inside casa.*x is undefined/);
});

test('music Spotify accepted but never started is said, with who asked; it goes away when it plays', async () => {
  const m = make();
  m.spotify.play = async (u, o) => { m.spotify.calls.push(['play', u, o]); }; // 204, and then silence
  let s = await m.rooms.play('vida', AL, ['kitchen']);
  assert.equal(s.problem, null, 'it gets time to start');
  m.clock.t += 9_000;
  s = await m.rooms.state('devon', { fresh: true });
  assert.match(s.problem.reason, /accepted the music, but it is not playing in Kitchen/);
  assert.match(s.problem.detail, /on your Spotify · asked by Vida/);
  m.clock.t += 5_000;
  playing(m, 'kit');
  assert.equal((await m.rooms.state('devon', { fresh: true })).problem, null);
  // Spotify not answering is its own message, never "it did not start".
  await m.rooms.play('vida', AL, ['kitchen']);
  m.clock.t += 9_000;
  failWith(m, 'nowPlaying', new SpotifyError(502, 'spotify_unreachable', 'Spotify could not be reached (ECONNRESET).'));
  s = await m.rooms.state('devon', { fresh: true });
  assert.equal(s.problem, null);
  assert.match(s.idle_reason, /ECONNRESET/);
});

test('music that started somewhere else is not reported as playing in the room', async () => {
  const m = make();
  m.spotify.play = async () => { playing(m, 'liv'); };
  await m.rooms.play('devon', AL, ['kitchen']);
  m.clock.t += 9_000;
  const s = await m.rooms.state('devon', { fresh: true });
  assert.match(s.problem.reason, /not playing in Kitchen\. The music is in Living Room instead/);
  assert.deepEqual(s.now.rooms, ['living_room']);
});

test('two quick taps: the second room adds to the first instead of replacing it', async () => {
  const m = make();
  playing(m, 'liv');
  await Promise.all([m.rooms.roomOn('devon', 'kitchen'), m.rooms.roomOn('vida', 'bedroom')]);
  const s = await m.rooms.state('devon', { fresh: true });
  for (const id of ['living_room', 'kitchen', 'bedroom']) assert.ok(s.rooms.find((r) => r.id === id).on, id);
});

test('a page reading while a play is under way does not undo the rooms it just made quiet', async () => {
  const m = make();
  const play = m.spotify.play;
  let free; const held = new Promise((r) => { free = r; });
  m.spotify.play = async (...a) => { await held; return play(...a); };
  const job = m.rooms.play('devon', AL, ['kitchen', 'bedroom']); // on the Upstairs group, the Living Room held quiet
  for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
  const before = [...m.holds.users()].length;
  assert.equal(before, 1, 'a room is held quiet');
  await m.rooms.state('vida', { fresh: true });
  assert.equal([...m.holds.users()].length, before);
  free();
  const s = await job;
  assert.deepEqual(s.now.rooms.sort(), ['bedroom', 'kitchen']);
});

test('a failed play leaves nothing behind: no room stays silent, a wake is paused', async () => {
  const m = make();
  failWith(m, 'play', new SpotifyError(403, 'spotify_refused', 'Spotify refused (HTTP 403).'));
  const vols = () => Object.fromEntries(m.ha.snapshot().map((s) => [s.entity_id, s.attributes.volume_level]));
  const was = vols();
  for (const set of [['kitchen', 'living_room'], ['kitchen', 'bedroom'], ['living_room', 'bedroom']]) {
    await m.rooms.play('devon', AL, set).then(() => assert.fail('played'), () => undefined);
  }
  assert.ok(m.ha.calls.some((c) => c.service === 'volume_set' && c.data.volume_level === 0), 'a room was made quiet on the way');
  assert.deepEqual(vols(), was);
  assert.deepEqual([...m.holds.users()], []);
  // A room not on Spotify's list is woken first; the refused play must not leave the wake playing.
  await caught(m.rooms.play('devon', AL, ['office']));
  const woke = m.ha.calls.filter((c) => c.data.media_content_id === WAKE_PHRASE).map((c) => c.data.entity_id);
  assert.ok(woke.length);
  for (const id of woke) assert.ok(m.ha.calls.some((c) => c.service === 'media_pause' && c.data.entity_id === id), id);
});

test('music Spotify cannot find: said as that, and no room is woken for it', async () => {
  const m = make();
  failWith(m, 'play', new SpotifyError(404, 'spotify_not_found', 'Spotify: Resource not found'));
  const e = await caught(m.rooms.play('devon', AL, ['kitchen']));
  assert.match(e.message, /could not find that music/);
  assert.equal(m.ha.calls.filter((c) => c.service === 'play_media').length, 0);
});

test('Spotify unreadable: rooms and "off" change nothing and say why', async () => {
  const m = make();
  playing(m, 'kit');
  failWith(m, 'nowPlaying', new SpotifyError(502, 'spotify_unreachable', 'Spotify did not answer within 10 seconds. Try again.'));
  for (const p of [() => m.rooms.setRooms('vida', []), () => m.rooms.setRooms('vida', ['living_room']), () => m.rooms.player('vida', 'resume')]) {
    const e = await caught(p());
    assert.equal(e.code, 'spotify_unreadable');
    assert.match(e.message, /did not answer within 10 seconds/);
  }
  assert.equal(count(m, 'pause') + count(m, 'transfer') + count(m, 'play'), 0);
});

test('All off leaves someone listening on their phone alone', async () => {
  const m = make({ lists: { devon: [...SP_DEVICES, { id: 'iph', name: "Devon's iPhone", type: 'Smartphone' }], vida: VIDA_MAC } });
  playing(m, 'iph');
  await m.rooms.setRooms('vida', []);
  assert.equal(count(m, 'pause'), 0);
});

test('the speakers\' account is unlinked: the other person\'s Spotify never takes over, and nobody\'s own listening shows as the house\'s', async () => {
  const linked = ['devon', 'vida'];
  const m = make();
  m.spotify.linkedUsers = () => [...linked];
  m.spotify.status = (u) => ({ configured: true, linked: linked.includes(u), reason: linked.includes(u) ? null : 'Your Spotify is not linked yet.', account: null, missing_scopes: [] });
  assert.equal((await m.rooms.pipe()).user, 'devon');
  linked.shift();
  Object.assign(m.spotify.player('vida'), { device: 'mac', playing: true, item: ITEM });
  const e = await caught(m.rooms.play('vida', AL, ['kitchen']));
  assert.equal(e.code, 'no_pipe');
  assert.match(e.message, /Devon's Spotify, and that is not linked any more\. Devon must link Spotify again/);
  assert.equal(m.spotify.calls.filter((c) => c[1] === 'vida' && c[0] !== 'call').length, 0);
  const s = await m.rooms.state('vida');
  assert.equal(s.now, null);
  assert.match(s.idle_reason, /Devon must link Spotify again/);
  assert.equal(s.rooms.length, 5);
});

test('a speaker list that could not be read is not "lists no speakers"', async () => {
  const m = make();
  const devices = m.spotify.devices;
  m.spotify.devices = async (u) => { if (u === 'devon') throw new SpotifyError(429, 'rate_limited', 'Spotify asked casa to slow down; try again in 7 s.'); return devices(u); };
  const p = await m.rooms.pipe();
  assert.equal(p.user, null);
  assert.match(p.reason, /could not read the speakers of Devon's Spotify.*7 s/);
  assert.equal(m.holds.meta('pipe') ?? null, null, 'nothing is remembered from a failed read');
});

test('"Started by" goes away when something else plays', async () => {
  const m = make();
  const now = m.spotify.nowPlaying;
  let ctx = 'spotify:album:Al1';
  m.spotify.nowPlaying = async (u) => ({ ...await now(u), context_uri: ctx });
  await m.rooms.play('vida', AL, ['kitchen']);
  m.clock.t += 10_000;
  assert.equal((await m.rooms.state('devon', { fresh: true })).started_by, 'Vida');
  ctx = 'spotify:playlist:Other';
  m.clock.t += 5_000;
  assert.equal((await m.rooms.state('devon', { fresh: true })).started_by, null);
});

test('page: a problem shows with its detail (escaped); not seeing what plays is not "Nothing playing"', () => {
  const h = problemHtml({ problem: { reason: 'It is <not> playing.', detail: "Kitchen · on Devon's Spotify" } });
  assert.match(h, /role="alert"/);
  assert.match(h, /&lt;not&gt;/);
  assert.match(h, /mu-detail">Kitchen/);
  assert.equal(problemHtml({ problem: null }), '');
  const st = { spotify: { configured: true, linked: true }, now: null, rooms: [], chips: [] };
  assert.match(nowHtml({ ...st, idle_reason: 'Nothing playing. Pick music and rooms.' }), /<b>Nothing playing<\/b>/);
  const blind = nowHtml({ ...st, idle_reason: 'Spotify did not answer.' });
  assert.match(blind, /Can't see what's playing/);
  assert.doesNotMatch(blind, /Nothing playing/);
});

test('the older Spotify routes and the queue: a failed change is audited, a fault inside casa has a plain reason', async () => {
  const f = Fastify(), audit = [];
  const log = { log: (e) => audit.push(e) }, gate = () => ({ user: 'vida', role: 'member', device: 'test' });
  const spotify = { command: async () => { throw new SpotifyError(502, 'spotify_unreachable', 'Spotify did not answer.'); }, nowPlaying: async () => { throw new TypeError('x is undefined'); } };
  registerSpotifyRoutes(f, { spotify, audit: log, gate });
  registerMusicBrowseRoutes(f, { browse: { enqueue: async () => { throw new TypeError('y is undefined'); } }, audit: log, gate });
  let r = await f.inject({ method: 'PUT', url: '/api/v1/spotify/pause', payload: {} });
  assert.deepEqual([r.statusCode, r.json().reason], [502, 'Spotify did not answer.']);
  assert.deepEqual([audit.at(-1).user, audit.at(-1).reason], ['vida', 'music failed: spotify_unreachable']);
  const n = audit.length;
  r = await f.inject({ method: 'GET', url: '/api/v1/spotify/now' });
  assert.match(r.json().reason, /went wrong inside casa/);
  assert.equal(audit.length, n, 'reads are not audited');
  r = await f.inject({ method: 'POST', url: '/api/v1/music/browse/queue', payload: { uri: 'spotify:track:' + 'a'.repeat(22) } });
  assert.equal(r.json().error, 'casa_error');
  assert.match(r.json().reason, /y is undefined/);
  assert.equal(audit.at(-1).reason, 'music failed: casa_error');
});
