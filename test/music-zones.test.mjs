// Music by room, floor and group (docs/music-rooms.md): src/music-zones.ts with
// a fake Home Assistant (shapes as read live 2026-12-19, serials invented) and a
// fake Spotify, the routes through Fastify inject, and the page's pure helpers.
// Nothing here plays or changes a real speaker.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Fastify from 'fastify';
import { tmpDir } from './tmp.mjs';
import { MusicZones, MusicPrefs, parseDiagnostics, SEARCH_NOTE, WAKE_PHRASE } from '../dist/music-zones.js';
import { registerMusicRoutes } from '../dist/music-routes.js';
import { SpotifyError } from '../dist/spotify.js';
import { zonesHtml, zoneCardHtml, zoneRow, zoneLine, indexZones, phraseOf } from '../web/assets/music-view.js';

// name, entity object id, serial, area, kind
const ECHOES = [
  ['Living Room Dot', 'living_room_dot', 'S_LIV', 'living_room'],
  ['Kitchen Alexa', 'kitchen_alexa', 'S_KIT', 'kitchen'],
  ['Bedroom Dot', 'bedroom_dot', 'S_BED', 'bedroom'],
  ['Office Echo Dot', 'office_echo_dot', 'S_OFF', 'office'],
  ['Basement Echo Dot', 'basement_echo_dot', 'S_BAS', 'tv_area'],
  ['Basement bedroom Echo Dot', 'basement_bedroom_echo_dot', 'S_BBR', 'tv_area'],
];
const GROUPS = [
  ['Everywhere', 'everywhere', 'G_ALL', ['S_LIV', 'S_KIT', 'S_BED', 'S_OFF', 'S_BAS', 'S_BBR']],
  ['Main floor', 'main_floor', 'G_MAIN', ['S_OFF', 'S_BED', 'S_KIT', 'S_LIV']],
  ['Upstairs', 'upstairs', 'G_UP', ['S_BED', 'S_KIT', 'S_LIV']],
  ['Downstairs', 'downstairs', 'G_DOWN', ['S_BAS', 'S_BBR']],
  ['Cooking', 'cooking', 'G_COOK', ['S_KIT', 'S_LIV']],
];
const VOL = { living_room_dot: 0.63, kitchen_alexa: 0.6, bedroom_dot: 0.29, office_echo_dot: 0.27, basement_echo_dot: 0.56, basement_bedroom_echo_dot: 0.38, everywhere: 0.46, main_floor: 0.45, upstairs: 0.51, downstairs: 0.47, cooking: 0.615 };

function fakeHa({ admin = true, connected = true, diagStatus = 200, unanswered = [], states = {} } = {}) {
  const calls = [];
  const gets = [];
  const ents = [
    ...ECHOES.map(([, id, serial]) => ({ entity_id: `media_player.${id}`, platform: 'alexa_devices', unique_id: `${serial}-media`, device_id: `d_${serial}`, area_id: null, name: null, disabled_by: null })),
    ...GROUPS.map(([, id, serial]) => ({ entity_id: `media_player.${id}`, platform: 'alexa_devices', unique_id: `${serial}-media`, device_id: `d_${serial}`, area_id: null, name: null, disabled_by: null })),
    { entity_id: 'media_player.living_room_tv', platform: 'roku', unique_id: 'x', device_id: 'tv', area_id: 'living_room', disabled_by: null },
    { entity_id: 'sensor.office_echo_dot_temperature', platform: 'alexa_devices', unique_id: 'S_OFF-temp', device_id: 'd_S_OFF', area_id: null, disabled_by: null },
  ];
  const devs = [
    ...ECHOES.map(([name, , serial, area]) => ({ id: `d_${serial}`, name, name_by_user: null, model: 'Echo Dot', area_id: area, identifiers: [['alexa_devices', serial]] })),
    ...GROUPS.map(([name, , serial]) => ({ id: `d_${serial}`, name, name_by_user: null, model: 'Speaker Group', area_id: null, identifiers: [['alexa_devices', serial]] })),
  ];
  const areas = [
    { area_id: 'living_room', name: 'Living Room', floor_id: 'upstairs' }, { area_id: 'kitchen', name: 'Kitchen', floor_id: 'upstairs' },
    { area_id: 'bedroom', name: 'Master Bedroom', floor_id: 'upstairs' }, { area_id: 'office', name: 'Office', floor_id: 'upstairs' },
    { area_id: 'tv_area', name: 'Basement', floor_id: 'basement' }, { area_id: 'garage', name: 'Garage', floor_id: 'upstairs' },
  ];
  const floors = [{ floor_id: 'basement', name: 'Basement', level: 1 }, { floor_id: 'upstairs', name: 'Upstairs', level: 2 }];
  const diag = { data: { device_info: { devices: [
    ...ECHOES.map(([name, , serial]) => ({ 'account name': name, 'device family': 'ECHO', 'serial number': serial, online: true, 'device cluster members': { [serial]: 'A4' } })),
    ...GROUPS.map(([name, , serial, members]) => ({ 'account name': name, 'device family': 'WHA', 'serial number': serial, online: true, 'device cluster members': Object.fromEntries(members.map((m) => [m, 'A4'])) })),
  ] } } };
  const answers = {
    'config/entity_registry/list': ents, 'config/device_registry/list': devs, 'config/area_registry/list': areas, 'config/floor_registry/list': floors,
    'auth/current_user': { name: admin ? 'Devon' : 'casa reader', is_admin: admin },
    'config_entries/get': [{ entry_id: 'ENTRY1', domain: 'alexa_devices', state: 'loaded' }],
  };
  const st = (id, extra = {}) => ({ entity_id: `media_player.${id}`, state: 'idle', attributes: { volume_level: VOL[id], is_volume_muted: false, supported_features: 5644, friendly_name: id, ...extra } });
  const ha = {
    connected, lastError: connected ? null : 'connect ECONNREFUSED',
    requests: [],
    snapshot: () => [...ECHOES, ...GROUPS].map(([, id]) => ({ ...st(id), ...(states[id] ? { ...st(id), ...states[id], attributes: { ...st(id).attributes, ...(states[id].attributes ?? {}) } } : {}) })),
    async request(type, payload = {}) { ha.requests.push({ type, payload }); return unanswered.includes(type) ? null : answers[type] ?? null; },
    async getJson(path) { gets.push(path); return diagStatus === 200 ? { status: 200, body: diag } : { status: diagStatus, body: { message: 'boom' } }; },
    async callService(domain, service, data) { calls.push({ domain, service, data }); return ha.failOn?.(data) ? { status: 500, body: { message: 'Amazon said no' } } : { status: 200, body: [] }; },
    calls, gets,
  };
  return ha;
}

// Spotify as live 2026-12-19: groups listed by their Alexa name; the Office Dot and the two groups holding it are missing.
const SP_DEVICES = [
  { id: 'liv', name: 'Living Room Dot', type: 'Speaker', is_active: false, restricted: false },
  { id: 'kit', name: 'Kitchen Alexa', type: 'Speaker', is_active: false, restricted: false },
  { id: 'bed', name: 'Bedroom Dot', type: 'Speaker', is_active: true, restricted: false },
  { id: 'bas', name: 'Basement Echo Dot', type: 'Speaker', is_active: false, restricted: false },
  { id: 'bbr', name: 'Basement bedroom Echo Dot', type: 'Speaker', is_active: false, restricted: false },
  { id: 'kit_amzn_2', name: 'Upstairs', type: 'Speaker', is_active: false, restricted: false },
  { id: 'bas_amzn_2', name: 'Downstairs', type: 'Speaker', is_active: false, restricted: false },
  { id: 'kit_amzn_3', name: 'Cooking', type: 'Speaker', is_active: false, restricted: false },
  { id: 'phone', name: "Devon's iPhone", type: 'Smartphone', is_active: false, restricted: false },
];

function fakeSpotify({ linked = true, devices = SP_DEVICES, fail = null } = {}) {
  const plays = [];
  return {
    plays, asked: 0, list: devices, fail,
    status: (user) => ({ configured: true, linked: linked && user !== 'vida', reason: linked && user !== 'vida' ? null : 'Your Spotify is not linked yet.' }),
    async devices(user) { this.asked++; if (this.fail) throw this.fail; return this.list; },
    async nowPlaying() { return { active: true, playing: true, device: { id: 'bed' }, item: { name: 'What A God - Live', image: 'https://i.scdn.co/image/abc' } }; },
    async play(user, o) { plays.push({ user, ...o }); },
  };
}

function make(o = {}) {
  const ha = fakeHa(o.ha);
  const spotify = fakeSpotify(o.spotify);
  const prefs = new MusicPrefs(tmpDir('casa-music-'));
  const clock = { t: 1_800_000_000_000 };
  const slept = [];
  const zones = new MusicZones({ ha, spotify, prefs, now: () => clock.t, sleep: async (ms) => { slept.push(ms); clock.t += ms; await new Promise((r) => setImmediate(r)); }, ...(o.zones ?? {}) });
  return { ha, spotify, prefs, zones, clock, slept };
}

async function app(o = {}) {
  const m = make(o);
  const f = Fastify();
  const audit = [];
  f.addHook('preHandler', async (req) => { const who = req.headers['x-who'] ?? 'devon'; req.principal = { user: who, role: 'admin', device: 't' }; });
  registerMusicRoutes(f, { zones: m.zones, audit: { log: (e) => audit.push(e) }, gate: (req, reply) => (o.closed ? (reply.code(404).send({ error: 'not_found' }), null) : req.principal) });
  await f.ready();
  const call = async (method, url, body, who) => {
    const r = await f.inject({ method, url, payload: body, headers: who ? { 'x-who': who } : {} });
    return { status: r.statusCode, body: r.json() };
  };
  return { ...m, f, audit, call };
}
const MZ = '/api/v1/music/zones';
const zone = (r, id) => [...r.rooms, ...r.groups].find((z) => z.id === id);

/* ------------------------------------------------------------------ the join */

test('zones: rooms with area and floor, groups with members, Spotify ids joined by name', async () => {
  const { zones } = make({ ha: { states: { bedroom_dot: { state: 'playing', attributes: { media_title: 'What A God - Live', media_artist: 'SEU Worship', media_album_name: 'Jesus jam' } } } } });
  const r = await zones.zones('devon');
  assert.deepEqual(r.rooms.map((z) => z.id).sort(), ECHOES.map((e) => e[1]).sort(), 'only alexa_devices media players; the TV and sensors are not zones');
  assert.deepEqual(r.groups.map((z) => z.id).sort(), ['cooking', 'downstairs', 'everywhere', 'main_floor', 'upstairs']);
  const liv = zone(r, 'living_room_dot');
  assert.deepEqual(liv.area, { id: 'living_room', name: 'Living Room' });
  assert.deepEqual(liv.floor, { id: 'upstairs', name: 'Upstairs' });
  assert.equal(liv.volume, 63);
  assert.equal(liv.spotify_id, 'liv');
  assert.equal(liv.reason, null);
  assert.deepEqual(liv.groups.sort(), ['cooking', 'everywhere', 'main_floor', 'upstairs']);
  const up = zone(r, 'upstairs');
  assert.equal(up.kind, 'group');
  assert.equal(up.spotify_id, 'kit_amzn_2');
  assert.deepEqual(up.members.sort(), ['bedroom_dot', 'kitchen_alexa', 'living_room_dot']);
  assert.equal(up.area, null);
  const bed = zone(r, 'bedroom_dot');
  assert.equal(bed.playing, true);
  assert.equal(bed.title, 'What A God - Live');
  assert.equal(bed.artist, 'SEU Worship');
  assert.equal(bed.art, 'https://i.scdn.co/image/abc', 'Spotify art for the zone Spotify is playing on');
  assert.equal(liv.art, null);
  assert.equal(r.spotify.linked, true);
  assert.equal(r.members_reason, null);
});

test('zones Spotify does not list say why; a group names the member that is not reachable', async () => {
  const r = await make().zones.zones('devon');
  const off = zone(r, 'office_echo_dot');
  assert.equal(off.spotify_id, null);
  assert.match(off.reason, /Office Echo Dot is not on Spotify's speaker list/);
  assert.match(off.reason, /casa wakes it through Alexa when you play/);
  assert.equal(off.can_search, true);
  assert.equal(off.can_wake, true);
  assert.deepEqual(off.wake, ['office_echo_dot']);
  for (const g of ['main_floor', 'everywhere']) {
    assert.equal(zone(r, g).spotify_id, null);
    assert.match(zone(r, g).reason, /probably because Office Echo Dot is not reachable through Spotify/);
    assert.equal(zone(r, g).can_wake, true);
    assert.deepEqual(zone(r, g).wake, ['office_echo_dot'], 'a group wakes only the member Spotify does not list');
  }
  assert.equal(zone(r, 'upstairs').can_wake, false, 'a listed zone needs no wake');
});

test('floors: HA floors top level first, each matched to the Alexa group with exactly its speakers', async () => {
  const r = await make().zones.zones('devon');
  assert.deepEqual(r.floors.map((f) => [f.name, f.group]), [['Upstairs', 'main_floor'], ['Basement', 'downstairs']]);
  assert.deepEqual(r.floors[1].rooms.sort(), ['basement_bedroom_echo_dot', 'basement_echo_dot']);
  assert.equal(r.floors[0].reason, null);
});

test('a floor with no matching Alexa group says so, with the Alexa-app step', async () => {
  const m = make();
  const realReq = m.ha.request.bind(m.ha);
  m.ha.request = async (type, p) => {
    const x = await realReq(type, p);
    return type === 'config/area_registry/list' ? x.map((a) => (a.area_id === 'office' ? { ...a, floor_id: 'basement' } : a)) : x;
  };
  const r = await m.zones.zones('devon');
  const up = r.floors.find((f) => f.id === 'upstairs');
  assert.equal(up.group, 'upstairs', 'without the Office, Alexa\'s "Upstairs" is exactly HA\'s Upstairs floor');
  const base = r.floors.find((f) => f.id === 'basement');
  assert.equal(base.group, null);
  assert.match(base.reason, /No Alexa group has exactly the speakers on Basement/);
  assert.match(base.reason, /Combine speakers/);
});

test('parseDiagnostics reads serial → members, online, family; anything else is null', () => {
  const d = parseDiagnostics({ data: { device_info: { devices: [{ 'serial number': 'G1', 'device family': 'WHA', online: false, 'device cluster members': { A: 'x', B: 'y' } }] } } });
  assert.deepEqual(d.get('G1'), { members: ['A', 'B'], online: false, family: 'WHA' });
  assert.equal(parseDiagnostics({}), null);
  assert.equal(parseDiagnostics(null), null);
});

/* ------------------------------------------------------ failing visibly */

test('a non-admin HA token: diagnostics are not asked for, members are unknown and the reason says why', async () => {
  const m = make({ ha: { admin: false } });
  const r = await m.zones.zones('devon');
  assert.equal(m.ha.gets.length, 0, 'diagnostics never requested with a non-admin token');
  assert.match(r.members_reason, /not an HA admin/);
  assert.match(r.members_reason, /CASA_HA_TOKEN/);
  assert.equal(zone(r, 'upstairs').members, null);
  assert.equal(zone(r, 'upstairs').kind, 'group', 'still a group: the device model says so');
  assert.equal(zone(r, 'upstairs').spotify_id, 'kit_amzn_2', 'and it still plays');
  assert.ok(r.floors.every((f) => f.group === null && f.reason === r.members_reason));
});

test('diagnostics unreadable is a reason, not missing groups', async () => {
  const r = await make({ ha: { diagStatus: 500 } }).zones.zones('devon');
  assert.match(r.members_reason, /could not read the Alexa Devices diagnostics.*HTTP 500/);
  assert.equal(r.groups.length, 5);
});

test('topology is cached 10 minutes; while members are unknown it is retried after a minute; ?fresh reads again', async () => {
  const m = make();
  await m.zones.zones('devon');
  const n = m.ha.requests.length;
  m.clock.t += 5 * 60_000;
  await m.zones.zones('devon');
  assert.equal(m.ha.requests.length, n);
  await m.zones.zones('devon', { fresh: true });
  assert.ok(m.ha.requests.length > n);
  const b = make({ ha: { admin: false } });
  await b.zones.zones('devon');
  const k = b.ha.requests.length;
  b.clock.t += 61_000;
  await b.zones.zones('devon');
  assert.ok(b.ha.requests.length > k);
});

test('HA not connected or not answering is a 502 with the reason, never an empty room list', async () => {
  const a = await app({ ha: { connected: false } });
  const r = await a.call('GET', MZ);
  assert.equal(r.status, 502);
  assert.equal(r.body.error, 'ha_unreachable');
  assert.equal(r.body.service, 'home-assistant');
  assert.match(r.body.reason, /not connected to Home Assistant \(connect ECONNREFUSED\)/);
  assert.equal(r.body.rooms, undefined);
  const b = await app({ ha: { unanswered: ['config/floor_registry/list'] } });
  const r2 = await b.call('GET', MZ);
  assert.equal(r2.status, 502);
  assert.match(r2.body.reason, /did not answer casa's request for its floors/);
});

test('Spotify not linked (Vida) or unreachable: zones still listed, each says why, playing refuses with the reason', async () => {
  const a = await app();
  const r = await a.call('GET', MZ, undefined, 'vida');
  assert.equal(r.status, 200);
  assert.equal(r.body.spotify.linked, false);
  assert.match(r.body.spotify.reason, /not linked/);
  assert.ok([...r.body.rooms, ...r.body.groups].every((z) => z.spotify_id === null && /^Spotify: /.test(z.reason)));
  const p = await a.call('PUT', `${MZ}/upstairs/play`, { context_uri: 'spotify:playlist:abc' }, 'vida');
  assert.equal(p.status, 409);
  assert.match(p.body.reason, /not linked/);
  assert.equal(a.spotify.plays.length, 0);
  const b = make({ spotify: { fail: new SpotifyError(502, 'spotify_unreachable', 'Spotify could not be reached (timeout).') } });
  const r2 = await b.zones.zones('devon');
  assert.match(r2.spotify.reason, /could not be reached/);
});

test('per person: Devon\'s Spotify devices are not Vida\'s', async () => {
  const a = await app();
  const d = await a.call('GET', MZ);
  assert.equal(zone(d.body, 'upstairs').spotify_id, 'kit_amzn_2');
  const v = await a.call('GET', MZ, undefined, 'vida');
  assert.equal(zone(v.body, 'upstairs').spotify_id, null);
});

/* ----------------------------------------------------------- playing */

test('play: exact items through Spotify Connect on the group\'s own device id', async () => {
  const a = await app();
  const r = await a.call('PUT', `${MZ}/upstairs/play`, { context_uri: 'spotify:playlist:37i9dQZF1DX' });
  assert.equal(r.status, 200);
  assert.equal(r.body.by, 'spotify');
  assert.deepEqual(a.spotify.plays, [{ user: 'devon', device_id: 'kit_amzn_2', context_uri: 'spotify:playlist:37i9dQZF1DX', uris: undefined, offset_uri: undefined }]);
  assert.equal(a.ha.calls.length, 0, 'no HA call (no default volumes set)');
  assert.ok(a.audit.some((e) => e.target === 'upstairs'));
  await a.call('PUT', `${MZ}/living_room_dot/play`, { uris: ['spotify:track:abc'] });
  assert.deepEqual(a.spotify.plays[1].uris, ['spotify:track:abc']);
  assert.equal(a.spotify.plays[1].device_id, 'liv');
});

test('play: a zone Spotify does not list and casa cannot wake is a 409 with its reason; search plays it through HA, labelled not exact', async () => {
  const a = await app({ ha: { states: { office_echo_dot: { state: 'unavailable' } } } });
  const r = await a.call('PUT', `${MZ}/everywhere/play`, { context_uri: 'spotify:playlist:abc' });
  assert.equal(r.status, 409);
  assert.equal(r.body.error, 'not_on_spotify');
  assert.match(r.body.reason, /casa cannot wake Office Echo Dot \(Office Echo Dot: Home Assistant reports it unavailable\)/);
  assert.equal(r.body.can_search, true);
  assert.equal(a.ha.calls.length, 0, 'nothing woken, nothing played');
  const o = await a.call('PUT', `${MZ}/office_echo_dot/play`, { context_uri: 'spotify:playlist:abc' });
  assert.equal(o.status, 409);
  assert.match(o.body.reason, /Home Assistant reports it unavailable, so casa cannot wake it/);
  assert.equal(o.body.can_search, false);
  const s = await a.call('PUT', `${MZ}/everywhere/play`, { search: 'Jesus jam playlist' });
  assert.equal(s.status, 200);
  assert.equal(s.body.by, 'search');
  assert.equal(s.body.note, SEARCH_NOTE);
  assert.match(s.body.note, /not exact/);
  assert.deepEqual(a.ha.calls, [{ domain: 'media_player', service: 'play_media', data: { entity_id: 'media_player.everywhere', media_content_id: 'Jesus jam playlist', media_content_type: 'SPOTIFY' } }]);
  assert.equal(a.spotify.plays.length, 0);
});

test('default volumes: applied to the rooms of a zone that is not playing, before it starts; never to one already playing', async () => {
  const a = await app();
  await a.call('PUT', `${MZ}/kitchen_alexa/prefs`, { default_volume: 30 });
  await a.call('PUT', `${MZ}/living_room_dot/prefs`, { default_volume: 63 });
  const r = await a.call('PUT', `${MZ}/cooking/play`, { context_uri: 'spotify:playlist:abc' });
  assert.equal(r.status, 200);
  assert.deepEqual(a.ha.calls.map((c) => [c.service, c.data.entity_id, c.data.volume_level]), [['volume_set', 'media_player.kitchen_alexa', 0.3]], 'the living room is already at 63');
  const b = await app({ ha: { states: { cooking: { state: 'playing' } } } });
  await b.call('PUT', `${MZ}/kitchen_alexa/prefs`, { default_volume: 30 });
  await b.call('PUT', `${MZ}/cooking/play`, { context_uri: 'spotify:playlist:abc' });
  assert.equal(b.ha.calls.length, 0);
});

test('a default volume HA refuses is reported, and the music still starts', async () => {
  const a = await app();
  a.ha.failOn = (d) => d.entity_id === 'media_player.kitchen_alexa';
  await a.call('PUT', `${MZ}/kitchen_alexa/prefs`, { default_volume: 30 });
  const r = await a.call('PUT', `${MZ}/kitchen_alexa/play`, { uris: ['spotify:track:abc'] });
  assert.equal(r.status, 200);
  assert.match(r.body.volume_note, /could not set the default volume on Kitchen Alexa/);
  assert.equal(a.spotify.plays.length, 1);
});

test('transport goes to the zone\'s HA entity', async () => {
  const a = await app();
  const map = { pause: 'media_pause', resume: 'media_play', next: 'media_next_track', previous: 'media_previous_track', stop: 'media_stop' };
  for (const [what, service] of Object.entries(map)) {
    const r = await a.call('PUT', `${MZ}/downstairs/${what}`, {});
    assert.equal(r.status, 200, what);
    assert.deepEqual(a.ha.calls.at(-1), { domain: 'media_player', service, data: { entity_id: 'media_player.downstairs' } });
  }
  a.ha.failOn = () => true;
  const bad = await a.call('PUT', `${MZ}/downstairs/pause`, {});
  assert.equal(bad.status, 502);
  assert.match(bad.body.reason, /Home Assistant refused to pause Downstairs \(HTTP 500: Amazon said no\)/);
});

test('volume: a room is set directly; a group keeps its balance; "same" sets every member alike', async () => {
  const a = await app();
  await a.call('PUT', `${MZ}/bedroom_dot/volume`, { percent: 40 });
  assert.deepEqual(a.ha.calls.at(-1).data, { entity_id: 'media_player.bedroom_dot', volume_level: 0.4 });
  a.ha.calls.length = 0;
  // Cooking reports 62 (rounded member average); kitchen 60, living 63; +10 each.
  const r = await a.call('PUT', `${MZ}/cooking/volume`, { percent: 72 });
  assert.equal(r.body.mode, 'balance');
  assert.deepEqual(a.ha.calls.map((c) => [c.data.entity_id, c.data.volume_level]).sort(), [['media_player.kitchen_alexa', 0.7], ['media_player.living_room_dot', 0.73]]);
  a.ha.calls.length = 0;
  await a.call('PUT', `${MZ}/cooking/volume`, { percent: 100 });
  assert.ok(a.ha.calls.every((c) => c.data.volume_level <= 1), 'clamped at 100');
  a.ha.calls.length = 0;
  const s = await a.call('PUT', `${MZ}/cooking/volume`, { percent: 20, mode: 'same' });
  assert.equal(s.body.mode, 'same');
  assert.deepEqual(a.ha.calls, [{ domain: 'media_player', service: 'volume_set', data: { entity_id: 'media_player.cooking', volume_level: 0.2 } }]);
});

test('volume: members unknown (non-admin token) falls back to the group entity', async () => {
  const a = await app({ ha: { admin: false } });
  const r = await a.call('PUT', `${MZ}/upstairs/volume`, { percent: 50 });
  assert.equal(r.body.mode, 'same');
  assert.equal(a.ha.calls[0].data.entity_id, 'media_player.upstairs');
});

test('volume: a member HA refuses is named, and the others are said to have changed', async () => {
  const a = await app();
  a.ha.failOn = (d) => d.entity_id === 'media_player.kitchen_alexa';
  const r = await a.call('PUT', `${MZ}/cooking/volume`, { percent: 50 });
  assert.equal(r.status, 502);
  assert.match(r.body.reason, /did not set the volume on Kitchen Alexa; the other speakers in the group did change/);
});

test('prefs: hide, order and default volume are kept in casa.db; zones carry them', async () => {
  const a = await app();
  assert.equal((await a.call('PUT', `${MZ}/cooking/prefs`, { hidden: true, order: 3 })).status, 200);
  const r = await a.call('GET', MZ);
  const c = zone(r.body, 'cooking');
  assert.equal(c.hidden, true);
  assert.equal(c.order, 3);
  assert.equal(r.body.groups[r.body.groups.length - 1].id !== 'cooking' || r.body.groups.length === 1, true, 'an ordered zone sorts before unordered ones');
  assert.equal(r.body.groups[0].id, 'cooking');
  await a.call('PUT', `${MZ}/cooking/prefs`, { hidden: false });
  assert.equal(a.prefs.get('cooking').order, 3, 'a partial change keeps the rest');
});

test('bad input is refused before anything is asked', async () => {
  const a = await app();
  const cases = [
    ['PUT', `${MZ}/BAD!/play`, { uris: ['spotify:track:a'] }, /Not a speaker or group id/],
    ['PUT', `${MZ}/upstairs/play`, {}, /Pick a playlist/],
    ['PUT', `${MZ}/upstairs/play`, { context_uri: 'spotify:track:abc' }, /album, artist or playlist/],
    ['PUT', `${MZ}/upstairs/play`, { uris: ['https://evil'] }, /tracks/],
    ['PUT', `${MZ}/upstairs/play`, { search: '' }, /search for/],
    ['PUT', `${MZ}/upstairs/volume`, { percent: 101 }, /0 to 100/],
    ['PUT', `${MZ}/upstairs/volume`, {}, /0 to 100/],
    ['PUT', `${MZ}/upstairs/volume`, { percent: 5, mode: 'loud' }, /balance/],
    ['PUT', `${MZ}/upstairs/prefs`, { default_volume: 150 }, /0 to 100/],
    ['PUT', `${MZ}/upstairs/prefs`, {}, /Nothing to change/],
  ];
  for (const [m, u, b, re] of cases) {
    const r = await a.call(m, u, b);
    assert.equal(r.status, 400, u);
    assert.match(r.body.reason, re);
  }
  assert.equal(a.ha.calls.length + a.spotify.plays.length, 0);
  const nf = await a.call('PUT', `${MZ}/no_such/pause`, {});
  assert.equal(nf.status, 404);
  assert.match(nf.body.reason, /does not know a speaker or group "no_such"/);
});

test('a closed surface is a 404 like every other casa refusal', async () => {
  const a = await app({ closed: true });
  assert.equal((await a.call('GET', MZ)).status, 404);
});

/* ------------------------------------------------------------ the page */

test('web: Rooms by floor with the whole-floor group, then groups with members; reasons shown', async () => {
  const Z = indexZones(await make({ ha: { admin: true } }).zones.zones('devon'));
  const html = zonesHtml(Z, 'living_room_dot');
  assert.ok(html.indexOf('<h4>Upstairs</h4>') < html.indexOf('<h4>Basement</h4>'));
  assert.match(html, /data-zone="main_floor">Whole floor: Main floor/);
  assert.match(html, /data-zone="downstairs">Whole floor: Downstairs/);
  assert.match(html, /<h4>Groups<\/h4>/);
  assert.match(html, /Bedroom Dot, Kitchen Alexa, Living Room Dot|Kitchen Alexa, Living Room Dot/);
  assert.match(html, /Combine speakers/);
  assert.match(html, /class="mu-zone on[^"]*"[^]*?data-zone="living_room_dot"/);
  assert.match(html, /data-zvol="living_room_dot"/);
  assert.match(html, /Wakes when played/);
  assert.match(zonesHtml({ error: 'casa is not connected to Home Assistant.' }), /role="alert"[^>]*>casa is not connected/);
  assert.match(zonesHtml(null), /Finding the rooms/);
  const nonAdmin = indexZones(await make({ ha: { admin: false } }).zones.zones('devon'));
  assert.match(zonesHtml(nonAdmin), /not an HA admin/);
  assert.match(zonesHtml(nonAdmin), /members unknown/);
});

test('web: hidden zones leave the list until asked for', async () => {
  const m = make();
  m.prefs.set('cooking', { hidden: true });
  const Z = indexZones(await m.zones.zones('devon'));
  assert.doesNotMatch(zonesHtml(Z, null), /data-zone="cooking"/);
  assert.match(zonesHtml(Z, null), /Show 1 hidden/);
  assert.match(zonesHtml(Z, null, true), /data-zone="cooking"/);
});

test('web: the chosen zone card: what plays, transport, the group\'s members each with a slider, play-by-search only where needed', async () => {
  const Z = indexZones(await make({ ha: { states: { upstairs: { state: 'playing', attributes: { media_title: 'Song', media_artist: 'Band' } } } } }).zones.zones('devon'));
  const up = zoneCardHtml(Z.byId.get('upstairs'), Z);
  assert.match(up, /Playing in<\/em><b>Upstairs/);
  assert.match(up, /Song · Band/);
  for (const c of ['previous', 'pause', 'next', 'stop']) assert.match(up, new RegExp(`data-zcmd="${c}" data-z="upstairs"`));
  for (const m of ['bedroom_dot', 'kitchen_alexa', 'living_room_dot']) assert.match(up, new RegExp(`data-zvol="${m}"`));
  assert.doesNotMatch(up, /data-bysearch/);
  const ev = zoneCardHtml(Z.byId.get('everywhere'), Z);
  assert.match(ev, /role="status"[^>]*>Everywhere is not on Spotify/);
  assert.match(ev, /data-bysearch/);
  assert.match(ev, /not exact/);
  const room = zoneCardHtml(Z.byId.get('office_echo_dot'), Z);
  assert.match(room, /data-defvol="27"/);
  assert.match(room, /data-hide="hide"/);
  assert.match(zoneCardHtml(null, Z), /Tap a room or group/);
});

test('web: zone lines and search phrases', () => {
  assert.equal(zoneLine({ state: 'idle' }), 'Nothing playing');
  assert.equal(zoneLine({ state: 'paused', title: 'T', artist: 'A' }), 'Paused · T · A');
  assert.equal(zoneLine({ state: 'unavailable' }), 'Unavailable in Home Assistant');
  assert.equal(phraseOf({ kind: 'playlist', name: 'Jesus jam' }), 'Jesus jam playlist');
  assert.equal(phraseOf({ kind: 'track', name: 'Song', subtitle: 'ABBA · Gold' }), 'Song by ABBA');
  assert.equal(phraseOf({ kind: 'artist', name: 'ABBA', subtitle: 'Artist' }), 'ABBA');
  assert.match(zoneRow({ id: 'x', kind: 'room', name: '<b>', state: 'playing', volume: 10, spotify_id: 's' }, null, null), /&lt;b&gt;/);
});

test('wiring: the server mounts /api/v1/music behind media; the page asks /zones and plays through it; no speaker picker left', () => {
  const server = readFileSync(new URL('../src/server.ts', import.meta.url), 'utf8');
  assert.match(server, /registerMusicRoutes\(app, \{\s*zones: new MusicZones\(\{ ha, spotify, prefs: new MusicPrefs\(env\.dataDir\) \}\),\s*audit,\s*gate: \(req, reply\) => surfaceGate\(policy, audit, req, reply, 'media'\)/);
  const view = readFileSync(new URL('../web/assets/music-view.js', import.meta.url), 'utf8');
  assert.match(view, /\/api\/v1\/music\/zones/);
  assert.match(view, /zp\(z\.id, 'play'\)/);
  assert.doesNotMatch(view, /\/api\/v1\/spotify\/transfer|data-dev=/, 'the single-speaker picker is gone');
  const ha = readFileSync(new URL('../src/ha.ts', import.meta.url), 'utf8');
  assert.match(ha, /async getJson\(path: string\)/);
});

/* ------------------------------------------------------------------ wake */

const OFFICE = { id: 'off', name: 'Office Echo Dot', type: 'Speaker', is_active: false, restricted: false };
const MAIN = { id: 'kit_amzn_4', name: 'Main floor', type: 'Speaker', is_active: false, restricted: false };
const wakeCall = (id) => ({ domain: 'media_player', service: 'play_media', data: { entity_id: `media_player.${id}`, media_content_id: WAKE_PHRASE, media_content_type: 'SPOTIFY' } });
/** After `afterPolls` device reads following the wake, Spotify lists `add`. */
function appearsAfter(a, add, afterPolls = 2) {
  const orig = a.ha.callService;
  let woke = false;
  a.ha.callService = async (d, svc, data) => { if (svc === 'play_media' && data.media_content_id === WAKE_PHRASE) woke = true; return orig(d, svc, data); };
  let polls = 0;
  Object.defineProperty(a.spotify, 'list', { get: () => (woke && ++polls >= afterPolls ? [...SP_DEVICES, ...add] : SP_DEVICES) });
}

test('wake: a room Spotify dropped is woken through HA, Spotify is asked until it is listed, then the exact item plays there', async () => {
  const a = await app();
  appearsAfter(a, [OFFICE], 3);
  const r = await a.call('PUT', `${MZ}/office_echo_dot/play`, { context_uri: 'spotify:playlist:abc' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.by, 'spotify');
  assert.equal(r.body.woke, true);
  assert.match(r.body.note, /Office Echo Dot had dropped off Spotify's speaker list; casa woke Office Echo Dot through Alexa first/);
  assert.deepEqual(a.ha.calls, [wakeCall('office_echo_dot')], 'woken with "Spotify", nothing paused');
  assert.equal(WAKE_PHRASE, 'Spotify');
  assert.deepEqual(a.spotify.plays, [{ user: 'devon', device_id: 'off', context_uri: 'spotify:playlist:abc', uris: undefined, offset_uri: undefined }]);
  assert.deepEqual(a.slept, [1500, 1500, 1500], 'asked every 1.5 s until listed');
});

test('wake: a group wakes only its missing member, waits for the GROUP to be listed, and plays on the group in sync', async () => {
  const a = await app();
  appearsAfter(a, [OFFICE, MAIN], 2);
  const r = await a.call('PUT', `${MZ}/main_floor/play`, { uris: ['spotify:track:abc'] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(a.ha.calls, [wakeCall('office_echo_dot')]);
  assert.equal(a.spotify.plays[0].device_id, 'kit_amzn_4', 'the group\'s own Connect id, not a member');
  assert.match(r.body.note, /Main floor had dropped off .* casa woke Office Echo Dot/);
});

test('wake: not listed within 15 s is a 409 wake_failed with the reason; the wake is paused again and nothing else plays', async () => {
  const a = await app();
  const r = await a.call('PUT', `${MZ}/office_echo_dot/play`, { context_uri: 'spotify:playlist:abc' });
  assert.equal(r.status, 409);
  assert.equal(r.body.error, 'wake_failed');
  assert.match(r.body.reason, /casa asked Alexa to wake Office Echo Dot \(play "Spotify"\), but Office Echo Dot did not appear on Spotify's speaker list within 15 seconds, so nothing was played/);
  assert.match(r.body.reason, /casa paused the wake again/);
  assert.equal(r.body.can_search, true);
  assert.deepEqual(a.ha.calls, [wakeCall('office_echo_dot'), { domain: 'media_player', service: 'media_pause', data: { entity_id: 'media_player.office_echo_dot' } }]);
  assert.equal(a.spotify.plays.length, 0, 'never a different speaker, never a guess');
  assert.equal(a.slept.reduce((x, y) => x + y, 0), 15_000);
});

test('wake: a group whose member came back but the group did not says exactly that', async () => {
  const a = await app();
  appearsAfter(a, [OFFICE], 1);
  const r = await a.call('PUT', `${MZ}/everywhere/play`, { context_uri: 'spotify:playlist:abc' });
  assert.equal(r.status, 409);
  assert.equal(r.body.error, 'wake_failed');
  assert.match(r.body.reason, /Office Echo Dot is on the list now, but the group is not yet/);
  assert.equal(a.spotify.plays.length, 0);
});

test('wake: a member still missing is named; a pause HA refuses is said, not hidden', async () => {
  const a = await app();
  a.ha.failOn = (d) => d.entity_id === 'media_player.office_echo_dot' && !('media_content_id' in d);
  const r = await a.call('PUT', `${MZ}/main_floor/play`, { context_uri: 'spotify:playlist:abc' });
  assert.equal(r.status, 409);
  assert.match(r.body.reason, /Office Echo Dot is still not on it/);
  assert.match(r.body.reason, /could not pause Office Echo Dot again, so the wake may still be playing there/);
});

test('wake: Spotify failing while casa waits is the reason; HA refusing the wake is a 502 naming the wake', async () => {
  const a = await app();
  appearsAfter(a, [], 1);
  const err = new SpotifyError(502, 'spotify_unreachable', 'Spotify did not answer.');
  const orig = a.spotify.devices.bind(a.spotify);
  let n = 0;
  a.spotify.devices = async (u) => (++n > 1 ? Promise.reject(err) : orig(u));
  const r = await a.call('PUT', `${MZ}/office_echo_dot/play`, { context_uri: 'spotify:playlist:abc' });
  assert.equal(r.status, 409);
  assert.match(r.body.reason, /Spotify could not be asked: Spotify did not answer\./);

  const b = await app();
  b.ha.failOn = () => true;
  const w = await b.call('PUT', `${MZ}/office_echo_dot/play`, { context_uri: 'spotify:playlist:abc' });
  assert.equal(w.status, 502);
  assert.match(w.body.reason, /Home Assistant refused to wake Office Echo Dot \(play "Spotify" through Alexa\) before playing on Office Echo Dot \(HTTP 500: Amazon said no\)/);
  assert.equal(b.spotify.plays.length, 0);
});

test('wake: two plays at once share one wake', async () => {
  const a = await app();
  appearsAfter(a, [OFFICE], 2);
  const [r1, r2] = await Promise.all([
    a.call('PUT', `${MZ}/office_echo_dot/play`, { context_uri: 'spotify:playlist:abc' }),
    a.call('PUT', `${MZ}/office_echo_dot/play`, { context_uri: 'spotify:playlist:def' }),
  ]);
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  assert.equal(a.ha.calls.filter((c) => c.service === 'play_media').length, 1);
  assert.deepEqual(a.spotify.plays.map((p) => p.device_id), ['off', 'off']);
});

test('wake: default volumes are set before the wake, so the wake is not loud', async () => {
  const a = await app();
  appearsAfter(a, [OFFICE], 1);
  a.prefs.set('office_echo_dot', { default_volume: 20 });
  const r = await a.call('PUT', `${MZ}/office_echo_dot/play`, { context_uri: 'spotify:playlist:abc' });
  assert.equal(r.status, 200);
  assert.deepEqual(a.ha.calls.map((c) => c.service), ['volume_set', 'play_media']);
});

test('web: a zone casa can wake says so calmly and plays exactly; one it cannot stays an alert', async () => {
  const Z = indexZones(await make().zones.zones('devon'));
  const off = Z.byId.get('office_echo_dot');
  assert.match(zoneRow(off, null, Z), /Wakes when played/);
  assert.match(zoneCardHtml(off, Z), /role="status"[^>]*>Office Echo Dot is not on Spotify.*casa wakes it through Alexa/);
  const Z2 = indexZones(await make({ ha: { states: { office_echo_dot: { state: 'unavailable' } } } }).zones.zones('devon'));
  assert.match(zoneRow(Z2.byId.get('office_echo_dot'), null, Z2), /Not on Spotify/);
  assert.match(zoneCardHtml(Z2.byId.get('everywhere'), Z2), /role="alert"/);
  const view = readFileSync(new URL('../web/assets/music-view.js', import.meta.url), 'utf8');
  assert.match(view, /if \(!z\.can_wake\) return say\(/);
  assert.match(view, /Waking \$\{z\.name\} through Alexa/);
});

test('wake: a member Spotify lists as restricted is not woken; the group says why', async () => {
  const { zones } = make({ spotify: { devices: [...SP_DEVICES, { ...OFFICE, restricted: true }] } });
  const r = await zones.zones('devon');
  assert.equal(zone(r, 'office_echo_dot').can_wake, false);
  assert.equal(zone(r, 'main_floor').can_wake, false);
  assert.match(zone(r, 'main_floor').reason, /casa cannot wake Office Echo Dot \(Office Echo Dot: Spotify says it cannot be controlled from another app\)/);
});
