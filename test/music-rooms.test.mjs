// Music by ROOM (src/music-rooms.ts, docs/music-rooms.md): rooms and floors on
// top of the speaker/group layer, with a fake Home Assistant whose volumes follow
// the calls, and a fake Spotify that plays one stream per person on one device.
// Nothing here plays or changes a real speaker.
import test from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { tmpDir } from './tmp.mjs';
import { MusicZones, MusicPrefs, WAKE_PHRASE } from '../dist/music-zones.js';
import { MusicRooms, MusicHolds, joinNames, roomNameOf } from '../dist/music-rooms.js';
import { registerMusicRoutes } from '../dist/music-routes.js';
import { SpotifyError } from '../dist/spotify.js';
import { fakeHa, SP_DEVICES } from './music-fixtures.mjs';

const ITEM = { name: 'What A God - Live', artist: 'SEU Worship', album: 'Jesus jam', image: 'https://i.scdn.co/image/abc', uri: 'spotify:track:t1', duration_ms: 200_000 };
const NEXT = { name: 'Second Song', artist: 'Someone', album: 'Two', image: null, uri: 'spotify:track:t2', duration_ms: 180_000 };

/** One Spotify player per person; play/transfer move it, as Spotify Connect does. */
function fakeSpotify({ linked = ['devon'], devices = SP_DEVICES } = {}) {
  const players = new Map();
  const sp = {
    list: devices, calls: [], failNow: null, failPlay: null,
    player: (u) => { if (!players.has(u)) players.set(u, { device: null, playing: false, item: null, progress: 0, shuffle: false, repeat: 'off' }); return players.get(u); },
    status: (u) => ({ configured: true, linked: linked.includes(u), reason: linked.includes(u) ? null : 'Your Spotify is not linked yet.', account: linked.includes(u) ? { name: u } : null, missing_scopes: [] }),
    async devices() { return sp.list; },
    async nowPlaying(u) {
      if (sp.failNow) throw sp.failNow;
      const p = sp.player(u);
      if (!p.device) return { active: false, playing: false, device: null, item: null, reason: 'Nothing is playing.' };
      const d = sp.list.find((x) => x.id === p.device) ?? { id: p.device, name: p.device, type: 'Speaker' };
      return { active: true, playing: p.playing, device: { id: d.id, name: d.name, type: d.type }, item: p.item, progress_ms: p.progress, shuffle: p.shuffle, repeat: p.repeat, disallows: [] };
    },
    async play(u, o) {
      sp.calls.push(['play', u, o]);
      if (sp.failPlay) throw sp.failPlay;
      const p = sp.player(u);
      if (o.device_id && !sp.list.some((d) => d.id === o.device_id)) throw new SpotifyError(404, 'device_not_found', 'Spotify cannot reach that speaker.');
      if (o.device_id) p.device = o.device_id;
      if (o.context_uri || o.uris) { p.item = { ...ITEM, uri: o.uris?.[0] ?? ITEM.uri }; p.progress = 0; }
      p.playing = true;
    },
    async transfer(u, id, play) { sp.calls.push(['transfer', u, id, play]); const p = sp.player(u); p.device = id; if (play) p.playing = true; },
    async command(u, what) {
      sp.calls.push([what, u]);
      const p = sp.player(u);
      if (!p.device) throw new SpotifyError(404, 'no_active_device', 'Nothing is playing on Spotify right now.');
      if (what === 'pause') p.playing = false;
      if (what === 'next') p.item = NEXT;
      if (what === 'previous') p.item = ITEM;
    },
    async seek(u, ms) { sp.calls.push(['seek', u, ms]); sp.player(u).progress = ms; },
    async shuffle(u, on) { sp.calls.push(['shuffle', u, on]); sp.player(u).shuffle = on; },
    async repeat(u, m) { sp.calls.push(['repeat', u, m]); sp.player(u).repeat = m; },
  };
  return sp;
}

function make(o = {}) {
  const ha = fakeHa({ live: true, ...(o.ha ?? {}) });
  const spotify = fakeSpotify(o.spotify);
  const dir = tmpDir('casa-rooms-');
  const prefs = new MusicPrefs(dir);
  const holds = new MusicHolds(dir);
  const clock = { t: 1_800_000_000_000 };
  const sleep = async (ms) => { clock.t += ms; await new Promise((r) => setImmediate(r)); };
  const zones = new MusicZones({ ha, spotify, prefs, now: () => clock.t, sleep, wakeWaitMs: 4000, wakePollMs: 1000 });
  const rooms = new MusicRooms({ zones, spotify, holds, prefs, now: () => clock.t, sleep, rewakeTries: 2, rewakeEveryMs: 1000, volumeGapMs: 0, ...(o.rooms ?? {}) });
  return { ha, spotify, prefs, holds, zones, rooms, clock, dir };
}
const vols = (ha) => ha.calls.filter((c) => c.service === 'volume_set').map((c) => [c.data.entity_id.replace('media_player.', ''), Math.round(c.data.volume_level * 100)]);
const room = (s, id) => s.rooms.find((r) => r.id === id);
/** Speaker names, group names and Spotify device ids that must never reach the page. */
const DEVICE_WORDS = /Echo|\bDot\b|Alexa|Cooking|Main floor|Speaker Group|kit_amzn|living_room_dot|office_echo_dot|media_player\./;

/* ------------------------------------------------------------------ the rooms */

test('rooms: HA areas holding a speaker, by floor top-down; chips Everywhere and each floor; nothing playing says so', async () => {
  const { rooms } = make();
  const s = await rooms.state('devon');
  assert.deepEqual(s.rooms.map((r) => [r.id, r.name, r.floor]), [
    ['kitchen', 'Kitchen', 'upstairs'], ['living_room', 'Living Room', 'upstairs'], ['bedroom', 'Master Bedroom', 'upstairs'], ['office', 'Office', 'upstairs'],
    ['tv_area', 'Basement', 'basement'],
  ], 'the garage has no speaker, so it is not a room; the two basement Dots are one room');
  assert.deepEqual(s.floors, [{ id: 'upstairs', name: 'Upstairs', rooms: ['kitchen', 'living_room', 'bedroom', 'office'] }, { id: 'basement', name: 'Basement', rooms: ['tv_area'] }]);
  assert.deepEqual(s.chips.map((c) => c.name), ['Everywhere', 'Upstairs', 'Basement']);
  assert.equal(s.now, null);
  assert.equal(s.idle_reason, 'Nothing playing. Pick music and rooms.');
  assert.ok(s.rooms.every((r) => r.status === 'off' && !r.on && r.can_play));
  assert.equal(room(s, 'tv_area').volume, 47, 'a room with two speakers shows their average');
  assert.doesNotMatch(JSON.stringify(s), DEVICE_WORDS);
});

test('rooms: music started elsewhere (phone, voice) shows on the card; a speaker playing it marks its room on', async () => {
  const m = make();
  Object.assign(m.spotify.player('devon'), { device: 'bed', playing: true, item: ITEM, progress: 5000 });
  const s = await m.rooms.state('devon');
  assert.equal(s.now.title, 'What A God - Live');
  assert.equal(s.now.artist, 'SEU Worship');
  assert.equal(s.now.label, 'Master Bedroom');
  assert.deepEqual(s.now.rooms, ['bedroom']);
  assert.equal(room(s, 'bedroom').status, 'playing');
  assert.deepEqual(s.via, { kind: 'room', quiet: [] });
  m.spotify.player('devon').device = 'phone';
  m.rooms['nowCache'].clear();
  const p = await m.rooms.state('devon');
  assert.equal(p.now.label, 'Playing on a phone');
  assert.equal(p.now.elsewhere, 'on a phone');
  assert.ok(p.rooms.every((r) => !r.on));
  assert.doesNotMatch(JSON.stringify(p), /iPhone|Devon's/, 'the phone is never named');
});

test('plan: one room is its own speaker; Kitchen + Living Room is their exact group; the move keeps the position (transfer)', async () => {
  const m = make();
  Object.assign(m.spotify.player('devon'), { device: 'bed', playing: true, item: ITEM });
  let s = await m.rooms.setRooms('devon', ['kitchen']);
  assert.deepEqual(m.spotify.calls.at(-1), ['transfer', 'devon', 'kit', true]);
  assert.deepEqual(s.now.rooms, ['kitchen']);
  assert.equal(room(s, 'bedroom').on, false);
  s = await m.rooms.setRooms('devon', ['kitchen', 'living_room']);
  assert.deepEqual(m.spotify.calls.at(-1), ['transfer', 'devon', 'kit_amzn_3', true], 'Alexa\'s Cooking group is exactly those two rooms');
  assert.equal(s.now.label, 'Kitchen and Living Room');
  assert.deepEqual(s.via, { kind: 'group', quiet: [] });
  assert.deepEqual(vols(m.ha), [], 'an exact group needs no volume changes');
  assert.doesNotMatch(JSON.stringify(s), DEVICE_WORDS);
});

test('plan: a set no group matches plays on the smallest group holding it, the extra room held silent and put back after', async () => {
  const m = make();
  Object.assign(m.spotify.player('devon'), { device: 'kit', playing: true, item: ITEM });
  let s = await m.rooms.setRooms('devon', ['kitchen', 'bedroom']);
  assert.deepEqual(vols(m.ha), [['living_room_dot', 0]], 'the Living Room is quieted BEFORE the music moves to the group');
  assert.deepEqual(m.spotify.calls.at(-1), ['transfer', 'devon', 'kit_amzn_2', true], 'Alexa\'s Upstairs group (Kitchen, Living Room, Bedroom) is the smallest that covers it');
  assert.deepEqual(m.holds.all().map((h) => [h.speaker, h.volume]), [['living_room_dot', 63]], 'its own volume is kept');
  assert.deepEqual(s.now.rooms.sort(), ['bedroom', 'kitchen']);
  assert.equal(s.now.label, 'Kitchen and Master Bedroom');
  assert.equal(room(s, 'living_room').on, false);
  assert.equal(room(s, 'living_room').status, 'off');
  assert.equal(room(s, 'living_room').volume, 63, 'a held room shows the volume it will come back at');
  assert.deepEqual(s.via, { kind: 'group_quiet', quiet: ['living_room'] });
  // Back to just the Kitchen: its own speaker; the Living Room gets its volume back.
  s = await m.rooms.setRooms('devon', ['kitchen']);
  assert.deepEqual(m.spotify.calls.at(-1), ['transfer', 'devon', 'kit', true]);
  assert.deepEqual(vols(m.ha).at(-1), ['living_room_dot', 63]);
  assert.deepEqual(m.holds.all(), []);
});

test('turning a held room on gives it its volume back first, then plays the whole group with no move', async () => {
  const m = make();
  Object.assign(m.spotify.player('devon'), { device: 'kit', playing: true, item: ITEM });
  await m.rooms.setRooms('devon', ['kitchen', 'bedroom']);
  const before = m.spotify.calls.length;
  const s = await m.rooms.roomOn('devon', 'living_room');
  assert.deepEqual(vols(m.ha).at(-1), ['living_room_dot', 63]);
  assert.equal(m.spotify.calls.length, before, 'already on the Upstairs group: nothing to transfer');
  assert.deepEqual(s.now.rooms.sort(), ['bedroom', 'kitchen', 'living_room']);
  assert.equal(s.now.label, 'Kitchen, Living Room and Master Bedroom');
  assert.deepEqual(s.via, { kind: 'group', quiet: [] });
});

test('a held room\'s slider stores the level it comes back at, and never makes it audible', async () => {
  const m = make();
  Object.assign(m.spotify.player('devon'), { device: 'kit', playing: true, item: ITEM });
  await m.rooms.setRooms('devon', ['kitchen', 'bedroom']);
  const n = vols(m.ha).length;
  const s = await m.rooms.roomVolume('devon', 'living_room', 20);
  assert.equal(vols(m.ha).length, n, 'no volume_set on a held speaker');
  assert.equal(room(s, 'living_room').volume, 20);
  await m.rooms.roomOn('devon', 'living_room');
  assert.deepEqual(vols(m.ha).at(-1), ['living_room_dot', 20]);
});

test('floors and Everywhere: a whole floor plays on its exact group, waking the missing member first', async () => {
  const m = make();
  Object.assign(m.spotify.player('devon'), { device: 'kit', playing: true, item: ITEM });
  // Spotify lists the Main floor group once the Office Dot has been woken.
  const orig = m.ha.callService;
  m.ha.callService = async (d, svc, data) => { if (svc === 'play_media' && data.media_content_id === WAKE_PHRASE) m.spotify.list = [...SP_DEVICES, { id: 'off', name: 'Office Echo Dot', type: 'Speaker' }, { id: 'kit_amzn_4', name: 'Main floor', type: 'Speaker' }]; return orig(d, svc, data); };
  const s = await m.rooms.setRooms('devon', ['kitchen', 'living_room', 'bedroom', 'office']);
  assert.ok(m.ha.calls.some((c) => c.service === 'play_media' && c.data.entity_id === 'media_player.office_echo_dot'), 'the Office Dot is woken');
  assert.deepEqual(m.spotify.calls.at(-1), ['transfer', 'devon', 'kit_amzn_4', true]);
  assert.equal(s.now.label, 'Upstairs');
  assert.deepEqual(vols(m.ha), []);
});

test('all off pauses and puts held rooms back; play then resumes in the same rooms, holds and all', async () => {
  const m = make();
  Object.assign(m.spotify.player('devon'), { device: 'kit', playing: true, item: ITEM });
  await m.rooms.setRooms('devon', ['kitchen', 'bedroom']);
  let s = await m.rooms.setRooms('devon', []);
  assert.deepEqual(m.spotify.calls.at(-1), ['pause', 'devon']);
  assert.deepEqual(vols(m.ha).at(-1), ['living_room_dot', 63]);
  assert.deepEqual(m.holds.all(), []);
  assert.ok(s.rooms.every((r) => !r.on), 'off: no room shows on');
  assert.equal(s.now.playing, false, 'the card still shows what was playing, paused');
  assert.equal(s.now.label, 'Not playing in any room');
  s = await m.rooms.player('devon', 'resume');
  assert.deepEqual(s.now.rooms.sort(), ['bedroom', 'kitchen']);
  assert.equal(s.now.playing, true);
  assert.deepEqual(vols(m.ha).at(-1), ['living_room_dot', 0], 'the Living Room is held quiet again');
});

test('music stopped or moved away elsewhere: held rooms get their volume back on the next read (or the minute timer)', async () => {
  const m = make();
  Object.assign(m.spotify.player('devon'), { device: 'kit', playing: true, item: ITEM });
  await m.rooms.setRooms('devon', ['kitchen', 'bedroom']);
  m.spotify.player('devon').device = 'phone';
  m.rooms['nowCache'].clear();
  await m.rooms.reconcile();
  assert.deepEqual(vols(m.ha).at(-1), ['living_room_dot', 63]);
  assert.deepEqual(m.holds.all(), []);
});

test('a hold is never released on bad data: Spotify not answering leaves it for next time', async () => {
  const m = make();
  Object.assign(m.spotify.player('devon'), { device: 'kit', playing: true, item: ITEM });
  await m.rooms.setRooms('devon', ['kitchen', 'bedroom']);
  m.spotify.failNow = new SpotifyError(502, 'spotify_unreachable', 'Spotify did not answer.');
  m.rooms['nowCache'].clear();
  const n = vols(m.ha).length;
  const s = await m.rooms.state('devon', { fresh: true });
  assert.equal(vols(m.ha).length, n);
  assert.equal(m.holds.all().length, 1);
  assert.equal(s.now, null);
  assert.equal(s.idle_reason, 'Spotify did not answer.', 'the reason shows, not "nothing playing"');
});

test('someone turning a held room up by voice ends the hold: casa counts it as on and never forces it back to 0', async () => {
  const m = make();
  Object.assign(m.spotify.player('devon'), { device: 'kit', playing: true, item: ITEM });
  await m.rooms.setRooms('devon', ['kitchen', 'bedroom']);
  m.clock.t += 60_000;
  m.ha.states.living_room_dot = { attributes: { volume_level: 0.4 } };
  m.rooms['nowCache'].clear();
  const s = await m.rooms.state('devon');
  assert.deepEqual(m.holds.all(), []);
  assert.equal(room(s, 'living_room').on, true);
});

test('per person: Vida sees Devon\'s music as something else playing, not as hers; her own Spotify is separate', async () => {
  const m = make({ spotify: { linked: ['devon', 'vida'] }, ha: { states: { bedroom_dot: { state: 'playing', attributes: { media_title: 'What A God - Live', media_artist: 'SEU Worship' } } } } });
  Object.assign(m.spotify.player('devon'), { device: 'bed', playing: true, item: ITEM });
  const v = await m.rooms.state('vida');
  assert.equal(v.now, null);
  assert.equal(room(v, 'bedroom').status, 'other');
  assert.deepEqual(room(v, 'bedroom').other, { title: 'What A God - Live', artist: 'SEU Worship' });
  assert.equal(room(v, 'bedroom').on, false);
  const d = await m.rooms.state('devon');
  assert.equal(room(d, 'bedroom').status, 'playing');
  // Vida turning the Bedroom off stops only what plays there (HA pause), never touching Devon's Spotify.
  await m.rooms.roomOff('vida', 'bedroom');
  assert.deepEqual(m.ha.calls.at(-1), { domain: 'media_player', service: 'media_pause', data: { entity_id: 'media_player.bedroom_dot' } });
  assert.ok(!m.spotify.calls.some((c) => c[1] === 'devon'));
});

test('not linked: rooms still show, the card says why', async () => {
  const s = await make().rooms.state('vida');
  assert.equal(s.spotify.linked, false);
  assert.equal(s.idle_reason, 'Your Spotify is not linked yet.');
  assert.equal(s.rooms.length, 5);
});

test('change music plays on the current rooms; with nothing on, on the rooms given; with neither, asks for rooms', async () => {
  const m = make();
  await assert.rejects(m.rooms.play('devon', { context_uri: 'spotify:playlist:p1' }), (e) => e.code === 'pick_rooms');
  let s = await m.rooms.play('devon', { context_uri: 'spotify:playlist:p1' }, ['kitchen']);
  assert.deepEqual(m.spotify.calls.at(-1), ['play', 'devon', { device_id: 'kit', context_uri: 'spotify:playlist:p1' }]);
  assert.deepEqual(s.now.rooms, ['kitchen']);
  s = await m.rooms.play('devon', { uris: ['spotify:track:t9'] });
  assert.deepEqual(m.spotify.calls.at(-1), ['play', 'devon', { device_id: 'kit', uris: ['spotify:track:t9'] }]);
});

test('player: skip, previous, pause, seek, shuffle, repeat act on this person\'s Spotify wherever it plays', async () => {
  const m = make();
  Object.assign(m.spotify.player('devon'), { device: 'phone', playing: true, item: ITEM });
  let s = await m.rooms.player('devon', 'next');
  assert.equal(s.now.title, 'Second Song');
  s = await m.rooms.player('devon', 'pause');
  assert.equal(s.now.playing, false);
  s = await m.rooms.player('devon', 'resume');
  assert.equal(s.now.playing, true);
  s = await m.rooms.seek('devon', 60_000);
  assert.equal(s.now.progress_ms, 60_000);
  s = await m.rooms.shuffle('devon', true);
  assert.equal(s.now.shuffle, true);
  s = await m.rooms.repeat('devon', 'context');
  assert.equal(s.now.repeat, 'context');
  const idle = make();
  await assert.rejects(idle.rooms.player('devon', 'next'), (e) => e.code === 'nothing_playing' && /Pick music and rooms/.test(e.message));
});

test('master volume scales every room the music is in by the same factor; a room slider sets just that room', async () => {
  const m = make();
  Object.assign(m.spotify.player('devon'), { device: 'kit_amzn_3', playing: true, item: ITEM });
  let s = await m.rooms.masterVolume('devon', 50);
  assert.deepEqual(vols(m.ha).sort(), [['kitchen_alexa', 48], ['living_room_dot', 50]], 'the loudest (63) goes to 50, the other keeps its ratio: 60 x 50/63');
  assert.equal(room(s, 'living_room').balance, 1);
  assert.equal(room(s, 'kitchen').balance, 0.952);
  await m.rooms.roomVolume('devon', 'tv_area', 10);
  assert.deepEqual(vols(m.ha).slice(-2).sort(), [['basement_bedroom_echo_dot', 10], ['basement_echo_dot', 10]], 'a room with two speakers sets both');
});

/** Kitchen and Living Room playing (Cooking), at these levels; HA follows each call (live). */
function cooking(kit, liv) {
  const m = make({ ha: { states: { kitchen_alexa: { attributes: { volume_level: kit / 100 } }, living_room_dot: { attributes: { volume_level: liv / 100 } } } } });
  Object.assign(m.spotify.player('devon'), { device: 'kit_amzn_3', playing: true, item: ITEM });
  const at = async (pct) => { const s = await m.rooms.masterVolume('devon', pct); return [room(s, 'kitchen').volume, room(s, 'living_room').volume]; };
  return { m, at };
}

test('All rooms is proportional: 25 % and 50 % keep their balance down to 0 and back up', async () => {
  const { m, at } = cooking(25, 50);
  let s = await m.rooms.state('devon');
  assert.deepEqual([room(s, 'kitchen').balance, room(s, 'living_room').balance], [0.5, 1]);
  assert.deepEqual(await at(25), [13, 25], 'halved: 12.5 (written 13) and 25');
  assert.deepEqual(await at(10), [5, 10]);
  assert.deepEqual(await at(0), [0, 0], 'silent');
  s = await m.rooms.state('devon');
  assert.deepEqual([room(s, 'kitchen').balance, room(s, 'living_room').balance], [0.5, 1], 'the balance is kept at 0');
  assert.deepEqual(await at(50), [25, 50], 'back to exactly where it was');
  assert.deepEqual(await at(100), [50, 100]);
  m.clock.t += 60_000; // long after: HA's readings are the truth again, and they agree
  assert.deepEqual(await at(50), [25, 50]);
});

test('All rooms: the balance survives an Echo rounding to its 10 % steps', async () => {
  const { m, at } = cooking(25, 50);
  await at(17);
  // The Echoes settle on their own steps: 8.5 → 10, 17 → 20.
  m.ha.states.kitchen_alexa.attributes.volume_level = 0.1;
  m.ha.states.living_room_dot.attributes.volume_level = 0.2;
  m.clock.t += 10_000;
  const s = await m.rooms.state('devon');
  assert.deepEqual([room(s, 'kitchen').volume, room(s, 'living_room').volume], [9, 17], 'casa answers with what it set while the Echo agrees');
  assert.deepEqual(await at(40), [20, 40], 'no drift from the rounding');
});

test('All rooms: a room moved on its own takes its new place in the mix; voice changes are taken as the new mix', async () => {
  const { m, at } = cooking(25, 50);
  await at(40); // gain 0.8: 20 and 40
  await m.rooms.roomVolume('devon', 'kitchen', 60); // louder than the other now
  let s = await m.rooms.state('devon');
  assert.deepEqual([room(s, 'kitchen').volume, room(s, 'living_room').volume], [60, 40]);
  assert.deepEqual([room(s, 'kitchen').balance, room(s, 'living_room').balance], [1, 0.667]);
  assert.deepEqual(await at(30), [30, 20], 'the loudest is now the kitchen');
  // Someone says "Alexa, volume 8" in the living room (long after casa's own set).
  m.clock.t += 60_000;
  m.ha.states.living_room_dot.attributes.volume_level = 0.8;
  s = await m.rooms.state('devon');
  assert.equal(room(s, 'living_room').volume, 80);
  assert.deepEqual(await at(40), [15, 40], 'the voice level is the new balance: 30 : 80');
});

test('All rooms: at 0 a room raised on its own keeps the others\' balance; going up is held at 100 for every speaker', async () => {
  const { m, at } = cooking(25, 50);
  await at(0);
  await m.rooms.roomVolume('devon', 'kitchen', 30);
  assert.deepEqual(await at(30), [18, 30], 'the kitchen is placed at 30 in the old mix (gain 1), the living room (50) comes back with its base: scaled to 30 they are 18 and 30');
  const { at: at2 } = cooking(80, 40);
  assert.deepEqual(await at2(100), [100, 50]);
  assert.deepEqual(await at2(100), [100, 50], 'nothing goes past 100');
});

test('All rooms: a room joining takes its own level as its place in the mix; the mix is kept in casa.db', async () => {
  const { m, at } = cooking(25, 50);
  await at(20); // 10 and 20
  const again = new MusicRooms({ zones: m.zones, spotify: m.spotify, holds: new MusicHolds(m.dir), prefs: m.prefs, now: () => m.clock.t });
  let s = await again.masterVolume('devon', 40);
  assert.deepEqual([room(s, 'kitchen').volume, room(s, 'living_room').volume], [20, 40], 'a restart keeps the bases and the gain');
  // Master Bedroom joins (Upstairs) at its own level, 29.
  s = await again.roomOn('devon', 'bedroom');
  assert.deepEqual(s.now.rooms.sort(), ['bedroom', 'kitchen', 'living_room']);
  assert.equal(room(s, 'bedroom').volume, 29);
  assert.equal(room(s, 'bedroom').balance, 0.725, '29 next to the loudest at 40');
  s = await again.masterVolume('devon', 0);
  assert.ok(s.rooms.filter((r) => r.on).every((r) => r.volume === 0), 'all silent');
  s = await again.masterVolume('devon', 40);
  assert.deepEqual(['kitchen', 'living_room', 'bedroom'].map((id) => room(s, id).volume), [20, 40, 29], 'all three back in their balance');
});

test('a volume casa just set is the answer while the Echo catches up; a refused set is not', async () => {
  const m = make({ ha: { live: false } }); // HA keeps reporting the old level, as an Echo does for a while
  Object.assign(m.spotify.player('devon'), { device: 'kit', playing: true, item: ITEM });
  const sends = () => vols(m.ha).filter(([e]) => e === 'kitchen_alexa').length;
  let s = await m.rooms.roomVolume('devon', 'kitchen', 35);
  assert.equal(room(s, 'kitchen').volume, 35, 'answered with the new level, not the stale 60');
  assert.equal(room(s, 'kitchen').volume_note, null);
  m.clock.t += 3_000;
  assert.equal(room(await m.rooms.state('devon'), 'kitchen').volume, 35, 'still, while HA lags');
  // Past the window and HA still says the old level: the send was lost (Amazon refusing it,
  // while HA answered "done"). casa sends it again, and keeps answering 35 meanwhile.
  m.clock.t += 6_000;
  assert.equal(room(await m.rooms.state('devon'), 'kitchen').volume, 35, 'resent, not snapped back');
  assert.equal(sends(), 2);
  m.clock.t += 9_000;
  assert.equal(room(await m.rooms.state('devon'), 'kitchen').volume, 35);
  assert.equal(sends(), 3);
  // Three sends and the speaker never took it: the real level, and the room says why. No endless resending.
  m.clock.t += 9_000;
  s = await m.rooms.state('devon');
  assert.equal(room(s, 'kitchen').volume, 60);
  assert.match(room(s, 'kitchen').volume_note, /didn't change/);
  assert.equal(sends(), 3);
  m.clock.t += 31_000;
  assert.equal(room(await m.rooms.state('devon'), 'kitchen').volume_note, null, 'the note goes after a while');
  // The Echo takes it in its own step: 35 → 40. casa keeps answering 35 until the reading changes.
  s = await m.rooms.roomVolume('devon', 'kitchen', 35);
  m.ha.states.kitchen_alexa = { attributes: { volume_level: 0.4 } };
  m.clock.t += 10_000;
  assert.equal(room(await m.rooms.state('devon'), 'kitchen').volume, 35);
  assert.equal(room(await m.rooms.state('devon'), 'kitchen').volume_note, null);
  m.ha.states.kitchen_alexa = { attributes: { volume_level: 0.7 } }; // by voice
  assert.equal(room(await m.rooms.state('devon'), 'kitchen').volume, 70);
  // Refused: the error, and the answer afterwards is the real level.
  m.ha.failOn = (d) => d.entity_id === 'media_player.kitchen_alexa';
  await assert.rejects(m.rooms.roomVolume('devon', 'kitchen', 10), /Kitchen/);
  assert.equal(room(await m.rooms.state('devon'), 'kitchen').volume, 70);
});

test('errors are in room words: a wake that fails, an offline room, no group covering, Spotify losing the room', async () => {
  // Office alone: Spotify never lists it.
  const m = make();
  Object.assign(m.spotify.player('devon'), { device: 'kit', playing: true, item: ITEM });
  await assert.rejects(m.rooms.setRooms('devon', ['office']), (e) => {
    assert.equal(e.code, 'wake_failed');
    assert.doesNotMatch(e.message, DEVICE_WORDS);
    assert.equal(e.message, "Office didn't wake up for Spotify in time, so nothing was played. Try again in a moment.");
    return true;
  });
  // Offline.
  const o = make({ ha: { states: { office_echo_dot: { state: 'unavailable' } } } });
  Object.assign(o.spotify.player('devon'), { device: 'kit', playing: true, item: ITEM });
  const s = await o.rooms.state('devon');
  assert.equal(room(s, 'office').status, 'unavailable');
  assert.equal(room(s, 'office').note, 'Offline');
  await assert.rejects(o.rooms.setRooms('devon', ['office']), (e) => e.code === 'cannot_play_here' && e.message === 'Office is offline, so casa can\'t play there.');
  // Members unknown (casa's HA token not an admin): rooms play alone, sets say why.
  const n = make({ ha: { admin: false } });
  Object.assign(n.spotify.player('devon'), { device: 'kit', playing: true, item: ITEM });
  await assert.rejects(n.rooms.setRooms('devon', ['kitchen', 'bedroom']), (e) => {
    assert.equal(e.code, 'no_way');
    assert.match(e.message, /^Kitchen and Master Bedroom can't play together/);
    assert.doesNotMatch(e.message, DEVICE_WORDS);
    return true;
  });
  // Spotify losing the device mid-play, and the wake not bringing it back.
  const l = make();
  l.spotify.failPlay = new SpotifyError(404, 'device_not_found', 'Spotify cannot reach Kitchen Alexa.');
  await assert.rejects(l.rooms.play('devon', { context_uri: 'spotify:playlist:p1' }, ['kitchen']), (e) => e.code === 'wake_failed' && /^Kitchen/.test(e.message) && !DEVICE_WORDS.test(e.message));
  // Unknown room.
  await assert.rejects(l.rooms.setRooms('devon', ['garage']), (e) => e.status === 404 && e.code === 'no_such_room');
});

test('HA unreachable: the card still works, the rooms say why', async () => {
  const m = make({ ha: { connected: false } });
  Object.assign(m.spotify.player('devon'), { device: 'phone', playing: true, item: ITEM });
  const s = await m.rooms.state('devon');
  assert.equal(s.now.title, 'What A God - Live');
  assert.deepEqual(s.rooms, []);
  assert.match(s.rooms_reason, /not connected to Home Assistant/);
  await assert.rejects(m.rooms.setRooms('devon', ['kitchen']), (e) => e.code === 'rooms_unavailable');
  // On a speaker casa cannot see without HA: never "outside the rooms casa knows" (seen live 2026-12-20).
  const m2 = make({ ha: { connected: false } });
  Object.assign(m2.spotify.player('devon'), { device: 'bed', playing: true, item: ITEM });
  assert.equal((await m2.rooms.state('devon')).now.label, "Playing somewhere casa can't see right now");
});

test('hiding a room takes it out of floors and chips, never out of the room list', async () => {
  const m = make();
  const s = await m.rooms.setHidden('devon', 'office', true);
  assert.equal(room(s, 'office').hidden, true);
  assert.deepEqual(s.floors[0].rooms, ['kitchen', 'living_room', 'bedroom']);
  assert.deepEqual(s.chips[0].rooms, ['kitchen', 'living_room', 'bedroom', 'tv_area']);
});

test('two taps at once run one after the other (no interleaved holds)', async () => {
  const m = make();
  Object.assign(m.spotify.player('devon'), { device: 'kit', playing: true, item: ITEM });
  await Promise.all([m.rooms.setRooms('devon', ['kitchen', 'bedroom']), m.rooms.setRooms('devon', ['kitchen'])]);
  assert.deepEqual(m.holds.all(), []);
  assert.deepEqual(vols(m.ha), [['living_room_dot', 0], ['living_room_dot', 63]]);
  assert.equal(m.spotify.player('devon').device, 'kit');
});

test('holds survive a restart: a new MusicRooms on the same casa.db still puts the room back', async () => {
  const m = make();
  Object.assign(m.spotify.player('devon'), { device: 'kit', playing: true, item: ITEM });
  await m.rooms.setRooms('devon', ['kitchen', 'bedroom']);
  m.spotify.player('devon').playing = false;
  m.spotify.player('devon').device = null;
  const again = new MusicRooms({ zones: m.zones, spotify: m.spotify, holds: new MusicHolds(m.dir), prefs: m.prefs, now: () => m.clock.t });
  await again.reconcile();
  assert.deepEqual(vols(m.ha).at(-1), ['living_room_dot', 63]);
});

test('helpers: room names in words, never a device word', () => {
  assert.equal(joinNames(['Office']), 'Office');
  assert.equal(joinNames(['Office', 'Kitchen']), 'Office and Kitchen');
  assert.equal(joinNames(['A', 'B', 'C']), 'A, B and C');
  assert.equal(joinNames(['A', 'B', 'C', 'D']), 'A and 3 more rooms');
  assert.equal(roomNameOf('Office Echo Dot'), 'Office');
  assert.equal(roomNameOf('Kitchen Alexa'), 'Kitchen');
  assert.equal(roomNameOf('Echo Dot'), 'Room');
});

/* ------------------------------------------------------------------ routes */

async function app(o = {}) {
  const m = make(o);
  const f = Fastify();
  const audit = [];
  f.addHook('preHandler', async (req) => { req.principal = { user: req.headers['x-who'] ?? 'devon', role: 'admin', device: 't' }; });
  registerMusicRoutes(f, { zones: m.zones, rooms: m.rooms, audit: { log: (e) => audit.push(e) }, gate: (req, reply) => (o.closed ? (reply.code(404).send({ error: 'not_found' }), null) : req.principal) });
  await f.ready();
  const call = async (method, url, body) => { const r = await f.inject({ method, url, payload: body }); return { status: r.statusCode, body: r.json() }; };
  return { ...m, f, audit, call };
}
const M = '/api/v1/music';

test('routes: state, rooms, play, player and volume through Fastify; bad input is a 400 with a plain reason', async () => {
  const a = await app();
  let r = await a.call('GET', `${M}/state`);
  assert.equal(r.status, 200);
  assert.equal(r.body.rooms.length, 5);
  r = await a.call('PUT', `${M}/play`, { context_uri: 'spotify:playlist:p1', rooms: ['kitchen'] });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.now.rooms, ['kitchen']);
  assert.equal(a.audit.at(-1).method, `PUT ${M}/play`);
  r = await a.call('PUT', `${M}/rooms/living_room/on`);
  assert.deepEqual(r.body.now.rooms.sort(), ['kitchen', 'living_room']);
  r = await a.call('PUT', `${M}/rooms/kitchen/off`);
  assert.deepEqual(r.body.now.rooms, ['living_room']);
  r = await a.call('PUT', `${M}/rooms/kitchen/only`);
  assert.deepEqual(r.body.now.rooms, ['kitchen']);
  r = await a.call('PUT', `${M}/player/next`);
  assert.equal(r.body.now.title, 'Second Song');
  r = await a.call('PUT', `${M}/player/seek`, { position_ms: 1000 });
  assert.equal(r.status, 200);
  r = await a.call('PUT', `${M}/volume`, { percent: 30 });
  assert.equal(r.status, 200);
  r = await a.call('PUT', `${M}/rooms`, { rooms: [] });
  assert.equal(r.status, 200);
  assert.ok(r.body.rooms.every((x) => !x.on));
  for (const [method, url, body, re] of [
    ['PUT', `${M}/rooms`, { rooms: 'kitchen' }, /list of room ids/],
    ['PUT', `${M}/rooms`, { rooms: ['BAD!'] }, /list of room ids/],
    ['PUT', `${M}/rooms/BAD!/on`, {}, /Not a room id/],
    ['PUT', `${M}/rooms/kitchen/volume`, { percent: 101 }, /0 to 100/],
    ['PUT', `${M}/volume`, {}, /0 to 100/],
    ['PUT', `${M}/play`, {}, /Pick a playlist/],
    ['PUT', `${M}/play`, { context_uri: 'spotify:track:x' }, /album, artist or playlist/],
    ['PUT', `${M}/play`, { uris: ['spotify:track:a'], rooms: 'x' }, /list of room ids/],
    ['PUT', `${M}/player/seek`, { position_ms: -1 }, /milliseconds/],
    ['PUT', `${M}/player/shuffle`, { on: 'yes' }, /true or false/],
    ['PUT', `${M}/player/repeat`, { mode: 'all' }, /off, context or track/],
    ['PUT', `${M}/rooms/kitchen/prefs`, {}, /true or false/],
  ]) {
    const x = await a.call(method, url, body);
    assert.equal(x.status, 400, url);
    assert.match(x.body.reason, re, url);
  }
  r = await a.call('PUT', `${M}/rooms/garage/on`);
  assert.equal(r.status, 404);
  assert.equal(r.body.error, 'no_such_room');
  const closed = await app({ closed: true });
  assert.equal((await closed.call('GET', `${M}/state`)).status, 404, 'behind the media surface');
});

test('play: Spotify lists the room but cannot reach it (asleep): casa wakes it through Alexa and tries again', async () => {
  const m = make({ spotify: { devices: [...SP_DEVICES, { id: 'off', name: 'Office Echo Dot', type: 'Speaker', is_active: false, restricted: false }] } });
  const r = new MusicRooms({ zones: m.zones, spotify: m.spotify, holds: m.holds, prefs: m.prefs, now: () => m.clock.t, sleep: async (ms) => { m.clock.t += ms; }, rewakeTries: 3, rewakeEveryMs: 1000 });
  const play = m.spotify.play;
  let misses = 2;
  m.spotify.play = async (u, o) => { if (misses > 0) { misses--; m.spotify.calls.push(['play-miss', u, o]); throw new SpotifyError(404, 'device_not_found', 'Device not found'); } return play(u, o); };
  const s = await r.play('devon', { context_uri: 'spotify:playlist:p' }, ['office']);
  const wake = m.ha.calls.find((c) => c.service === 'play_media');
  assert.equal(wake.data.media_content_id, WAKE_PHRASE);
  assert.equal(wake.data.entity_id, 'media_player.office_echo_dot');
  assert.deepEqual(s.now.rooms, ['office']);
  assert.equal(m.spotify.calls.filter((c) => c[0] === 'play-miss').length, 2);
});

test('play: a room that stays unreachable after the wake: the wake is paused, the reason names the room, nothing else plays', async () => {
  const m = make({ spotify: { devices: [...SP_DEVICES, { id: 'off', name: 'Office Echo Dot', type: 'Speaker', is_active: false, restricted: false }] } });
  const r = new MusicRooms({ zones: m.zones, spotify: m.spotify, holds: m.holds, prefs: m.prefs, now: () => m.clock.t, sleep: async (ms) => { m.clock.t += ms; }, rewakeTries: 2, rewakeEveryMs: 1000 });
  m.spotify.play = async () => { throw new SpotifyError(404, 'device_not_found', 'Device not found'); };
  await assert.rejects(r.play('devon', { context_uri: 'spotify:playlist:p' }, ['office']), (e) => e.code === 'wake_failed' && /^Office/.test(e.message) && !DEVICE_WORDS.test(e.message));
  assert.ok(m.ha.calls.some((c) => c.service === 'media_pause' && c.data.entity_id === 'media_player.office_echo_dot'));
});

test('player: pause and play answer with what was asked even while Spotify still reports the old state', async () => {
  const m = make();
  Object.assign(m.spotify.player('devon'), { device: 'liv', playing: true, item: ITEM });
  const command = m.spotify.command;
  m.spotify.command = async (u, what) => { m.spotify.calls.push([what, u]); }; // Spotify accepts, but its now-playing lags
  let s = await m.rooms.player('devon', 'pause');
  assert.equal(s.now.playing, false);
  m.clock.t += 5_000; // past the window: Spotify's answer wins again
  m.rooms['nowCache'].clear();
  s = await m.rooms.state('devon');
  assert.equal(s.now.playing, true, 'a pause Spotify never made is not hidden for long');
  m.spotify.command = command;
  s = await m.rooms.player('devon', 'pause');
  assert.equal(s.now.playing, false);
});

/* ---------------------------------------------- volume against a real-world Amazon */

/**
 * Timers on the fake clock: `later` records, `advance` moves time in small steps and runs what is due.
 */
function fakeTimers(clock) {
  const due = [];
  return {
    later: (fn, ms) => { due.push({ at: clock.t + ms, fn }); },
    async advance(ms, step = 100) {
      const end = clock.t + ms;
      while (clock.t < end) {
        clock.t = Math.min(end, clock.t + step);
        for (const d of due.filter((x) => x.at <= clock.t)) { due.splice(due.indexOf(d), 1); d.fn(); }
        for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
      }
    },
  };
}

/**
 * What the live system did (2026-12-20): HA's volume_set answers 200 at once, while Amazon allows
 * only a few volume commands in a burst (then 429, which HA only logs). A taken change lands on the
 * speaker after a lag, rounded by the Echo; a refused one is sometimes retried by the library and lands
 * seconds later, out of order: an older level overwriting a newer one.
 */
function amazon(m, { burst = 2, refillMs = 4_000, lagMs = 1_200, lateMs = 5_000, takeNothing = false } = {}) {
  const ha = m.ha;
  let tokens = burst, at = m.clock.t, dropped = 0;
  const landing = [];
  const land = () => {
    for (const l of landing.filter((x) => x.at <= m.clock.t).sort((a, b) => a.at - b.at)) {
      landing.splice(landing.indexOf(l), 1);
      ha.states[l.id] = { attributes: { volume_level: Math.round(l.level * 20) / 20 } }; // the Echo rounds to 5 %
    }
  };
  const take = () => {
    tokens = Math.min(burst, tokens + (m.clock.t - at) / refillMs); at = m.clock.t;
    if (takeNothing || tokens < 1) return false;
    tokens -= 1; return true;
  };
  const snapshot = ha.snapshot;
  ha.snapshot = () => { land(); return snapshot(); };
  ha.callService = async (domain, service, data) => {
    ha.calls.push({ domain, service, data });
    if (service !== 'volume_set') return { status: 200, body: [] };
    const id = String(data.entity_id).replace('media_player.', '');
    if (take()) landing.push({ id, level: data.volume_level, at: m.clock.t + lagMs });
    else if (++dropped % 2 === 0 && !takeNothing) landing.push({ id, level: data.volume_level, at: m.clock.t + lateMs }); // the library's late retry
    return { status: 200, body: [] }; // HA says "done" either way
  };
  return { reading: (id) => { land(); return Math.round((ha.states[id]?.attributes?.volume_level ?? NaN) * 100); } };
}

function makePaced() {
  let timers;
  const m = make({ ha: { live: false }, rooms: { volumeGapMs: 2_000, later: (fn, ms) => timers.later(fn, ms) } });
  m.timers = timers = fakeTimers(m.clock);
  Object.assign(m.spotify.player('devon'), { device: 'kit', playing: true, item: ITEM });
  return m;
}

test('a slider drag reaches HA paced and coalesced: few writes, the last one is always the let-go value', async () => {
  const m = makePaced();
  const kitchen = () => vols(m.ha).filter(([e]) => e === 'kitchen_alexa').map(([, v]) => v);
  // 21 steps, one every 200 ms (the page's old throttle), 20 → 60.
  for (let v = 20; v <= 60; v += 2) {
    const s = await m.rooms.roomVolume('devon', 'kitchen', v);
    assert.equal(room(s, 'kitchen').volume, v, 'every answer is the level asked for, never an older one');
    await m.timers.advance(200);
  }
  await m.timers.advance(3_000);
  const sent = kitchen();
  assert.ok(sent.length <= 4, `paced to one write per 2 s, not one per step (sent ${sent})`);
  assert.equal(sent[0], 20, 'the first step goes at once');
  assert.equal(sent.at(-1), 60, 'the let-go value is always sent');
});

test('All rooms: one paced write for every speaker together, not one request per room', async () => {
  const m = makePaced();
  await m.rooms.setRooms('devon', ['kitchen', 'living_room']).catch(() => {});
  const before = vols(m.ha).length;
  await m.rooms.masterVolume('devon', 30);
  await m.rooms.masterVolume('devon', 40); // within the gap: waits, coalesced
  await m.rooms.masterVolume('devon', 50);
  const atOnce = vols(m.ha).length - before;
  await m.timers.advance(2_500);
  const all = vols(m.ha).slice(before);
  const speakers = new Set(all.map(([e]) => e));
  assert.equal(all.length, atOnce + speakers.size, 'the waiting levels went as one batch, one write per speaker');
});

test('end to end against an Amazon that rate-limits, lags, rounds and lands old values late: the slider never snaps back', async () => {
  const m = makePaced();
  const az = amazon(m);
  // A quick drag 41 → 75 and let go, the way Devon did it.
  for (let v = 41; v <= 75; v += 5) {
    const s = await m.rooms.roomVolume('devon', 'kitchen', v);
    assert.equal(room(s, 'kitchen').volume, v);
    await m.timers.advance(250);
  }
  // The page polls every 3 s for a minute: the room must keep saying 75 (or the speaker's rounding of it).
  const seen = [];
  for (let i = 0; i < 20; i++) {
    await m.timers.advance(3_000);
    const r = room(await m.rooms.state('devon'), 'kitchen');
    seen.push(r.volume);
    assert.ok(Math.abs(r.volume - 75) < 10, `poll ${i}: ${r.volume} — snapped back (seen ${seen})`);
    assert.equal(r.volume_note ?? null, null);
  }
  assert.ok(Math.abs(az.reading('kitchen_alexa') - 75) < 10, `the speaker really ended at the let-go level, not ${az.reading('kitchen_alexa')}`);
  const n = vols(m.ha).filter(([e]) => e === 'kitchen_alexa').length;
  await m.timers.advance(60_000); await m.rooms.state('devon');
  assert.equal(vols(m.ha).filter(([e]) => e === 'kitchen_alexa').length, n, 'once it agrees, nothing more is sent');
});

test('end to end against an Amazon that takes nothing: a few tries, then the real level and a note saying why', async () => {
  const m = makePaced();
  amazon(m, { takeNothing: true });
  await m.rooms.roomVolume('devon', 'kitchen', 25);
  const seen = [];
  let r;
  for (let i = 0; i < 15; i++) { await m.timers.advance(3_000); r = room(await m.rooms.state('devon'), 'kitchen'); seen.push([r.volume, !!r.volume_note]); }
  assert.equal(r.volume, 60, `the real level once casa gives up (${JSON.stringify(seen)})`);
  assert.match(r.volume_note, /didn't change/, 'the fault is visible on the room');
  assert.doesNotMatch(JSON.stringify(room((await m.rooms.state('devon')), 'kitchen')), DEVICE_WORDS, 'the note is in room words');
  assert.ok(seen.findIndex(([v]) => v === 60) === seen.findIndex(([, n]) => n), 'the level goes back only together with the note, never silently');
  assert.equal(vols(m.ha).filter(([e]) => e === 'kitchen_alexa').length, 3, 'three sends in all, no endless resending');
});
