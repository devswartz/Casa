// Shared music fixtures: the house's Alexa speakers and groups as read live
// 2026-12-19 (serials invented), a fake Home Assistant and Spotify's device list.
// name, entity object id, serial, area, kind
export const ECHOES = [
  ['Living Room Dot', 'living_room_dot', 'S_LIV', 'living_room'],
  ['Kitchen Alexa', 'kitchen_alexa', 'S_KIT', 'kitchen'],
  ['Bedroom Dot', 'bedroom_dot', 'S_BED', 'bedroom'],
  ['Office Echo Dot', 'office_echo_dot', 'S_OFF', 'office'],
  ['Basement Echo Dot', 'basement_echo_dot', 'S_BAS', 'tv_area'],
  ['Basement bedroom Echo Dot', 'basement_bedroom_echo_dot', 'S_BBR', 'tv_area'],
];
export const GROUPS = [
  ['Everywhere', 'everywhere', 'G_ALL', ['S_LIV', 'S_KIT', 'S_BED', 'S_OFF', 'S_BAS', 'S_BBR']],
  ['Main floor', 'main_floor', 'G_MAIN', ['S_OFF', 'S_BED', 'S_KIT', 'S_LIV']],
  ['Upstairs', 'upstairs', 'G_UP', ['S_BED', 'S_KIT', 'S_LIV']],
  ['Downstairs', 'downstairs', 'G_DOWN', ['S_BAS', 'S_BBR']],
  ['Cooking', 'cooking', 'G_COOK', ['S_KIT', 'S_LIV']],
];
export const VOL = { living_room_dot: 0.63, kitchen_alexa: 0.6, bedroom_dot: 0.29, office_echo_dot: 0.27, basement_echo_dot: 0.56, basement_bedroom_echo_dot: 0.38, everywhere: 0.46, main_floor: 0.45, upstairs: 0.51, downstairs: 0.47, cooking: 0.615 };

export function fakeHa({ admin = true, connected = true, diagStatus = 200, unanswered = [], states = {}, live = false } = {}) {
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
    async callService(domain, service, data) {
      calls.push({ domain, service, data });
      if (ha.failOn?.(data)) return { status: 500, body: { message: 'Amazon said no' } };
      // live: HA's state follows the call (volumes; pause on a speaker playing something else).
      if (live) {
        const id = String(data.entity_id).replace('media_player.', '');
        if (service === 'volume_set') states[id] = { ...(states[id] ?? {}), attributes: { ...(states[id]?.attributes ?? {}), volume_level: data.volume_level } };
        if (service === 'media_pause') states[id] = { ...(states[id] ?? {}), state: 'paused' };
      }
      return { status: 200, body: [] };
    },
    states,
    calls, gets,
  };
  return ha;
}

// Spotify as live 2026-12-19: groups listed by their Alexa name; the Office Dot and the two groups holding it are missing.
export const SP_DEVICES = [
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


/* ------------------------------------------------------------------------
 * Change music, browsed like the Spotify app (src/music-browse.ts).
 * Spotify Web API answers in the shapes Spotify sends after its February 2026
 * changes (playlist entries under `items[].item`), with invented names. Each
 * person has their own library: Devon's and Vida's never mix.
 * ---------------------------------------------------------------------- */
const img = (id) => [{ url: `https://i.scdn.co/image/${id}-640`, width: 640, height: 640 }, { url: `https://i.scdn.co/image/${id}-300`, width: 300, height: 300 }, { url: `https://i.scdn.co/image/${id}-64`, width: 64, height: 64 }];
const artistObj = (id, name, genres = []) => ({ id, uri: `spotify:artist:${id}`, name, images: img(`ar${id}`), genres, type: 'artist' });
const albumObj = (id, name, artists, date = '2024-05-10', type = 'album', total = 3) => ({ id, uri: `spotify:album:${id}`, name, album_type: type, release_date: date, total_tracks: total, images: img(`al${id}`), artists: artists.map(({ id: a, name: n, uri }) => ({ id: a, name: n, uri })) });
const trackObj = (id, name, album, artists, ms = 201000, explicit = false, n = 1) => ({ id, uri: `spotify:track:${id}`, name, duration_ms: ms, explicit, track_number: n, artists: artists.map(({ id: a, name: n2, uri }) => ({ id: a, name: n2, uri })), album, type: 'track' });

export const SPA = (() => {
  const lanterns = artistObj('ArLantern01', 'The Paper Lanterns', ['indie folk', 'chamber pop']);
  const mara = artistObj('ArMaraVale1', 'Mara Vale', ['dream pop']);
  const tides = artistObj('ArTideRun01', 'Tide Runners', ['surf rock']);
  const harbor = albumObj('AlHarbor001', 'Harbor Lights', [lanterns], '2023-09-15', 'album', 4);
  const glass = albumObj('AlGlassSky1', 'Glass Sky', [mara], '2025-02-07', 'album', 3);
  const wave = albumObj('AlWaveSgl01', 'Low Tide', [tides], '2024-06-21', 'single', 1);
  const T = {
    harbor1: trackObj('TrHarbor001', 'Harbor Lights', harbor, [lanterns], 214000, false, 1),
    harbor2: trackObj('TrHarbor002', 'Salt in the Rigging', harbor, [lanterns], 187000, false, 2),
    harbor3: trackObj('TrHarbor003', 'Lighthouse Keeper', harbor, [lanterns, mara], 243000, false, 3),
    harbor4: trackObj('TrHarbor004', 'Last Ferry Home', harbor, [lanterns], 199000, true, 4),
    glass1: trackObj('TrGlassSk01', 'Glass Sky', glass, [mara], 222000, false, 1),
    glass2: trackObj('TrGlassSk02', 'Paper Moons', glass, [mara], 175000, false, 2),
    glass3: trackObj('TrGlassSk03', 'Slow Comet', glass, [mara], 260000, false, 3),
    wave1: trackObj('TrLowTide01', 'Low Tide', wave, [tides], 168000, false, 1),
  };
  const simple = (a) => { const { album, ...rest } = a; return rest; }; // album tracks come without .album
  const plOwn = { id: 'PlSunday001', uri: 'spotify:playlist:PlSunday001', name: 'Sunday Kitchen', description: 'Slow songs for <i>slow</i> mornings', images: img('plSun'), owner: { id: 'devon_sp', display_name: 'Devon' }, items: { total: 3 } };
  const plRoad = { id: 'PlRoadTrip1', uri: 'spotify:playlist:PlRoadTrip1', name: 'Road Trip', description: '', images: img('plRoad'), owner: { id: 'devon_sp', display_name: 'Devon' }, items: { total: 2 } };
  const plOther = { id: 'PlOthers001', uri: 'spotify:playlist:PlOthers001', name: 'Indie Mix', description: 'Fresh picks', images: img('plOth'), owner: { id: 'someone', display_name: 'Someone Else' }, items: { total: 40 } };
  // A Spotify-made playlist Devon played but does not follow (looked up by id).
  const plSpotify = { id: 'PlSpotify01', uri: 'spotify:playlist:PlSpotify01', name: 'Daily Calm', description: '', images: img('plCalm'), owner: { id: 'spotify', display_name: 'Spotify' }, items: { total: 60 } };
  const plVida = { id: 'PlVidaYoga1', uri: 'spotify:playlist:PlVidaYoga1', name: 'Yoga Flow', description: '', images: img('plYoga'), owner: { id: 'vida_sp', display_name: 'Vida' }, items: { total: 1 } };
  return { lanterns, mara, tides, harbor, glass, wave, T, simple, plOwn, plRoad, plOther, plVida, plSpotify };
})();

/**
 * A fake of the Spotify client's public face (status + call) for MusicBrowse.
 * `missing` = scopes the person's link lacks; `fail` maps "METHOD /path" to a
 * SpotifyError-like [status, code, message] to throw. `SpotifyError` is passed
 * in (from dist) so instanceof holds.
 */
export function fakeBrowseSpotify(SpotifyError, { missing = {}, fail = {}, linked = { devon: true, vida: true }, configured = true } = {}) {
  const { T, simple, harbor, glass, wave, lanterns, mara, tides, plOwn, plRoad, plOther, plVida, plSpotify } = SPA;
  const calls = [];
  const per = {
    devon: {
      'GET /me/playlists': () => ({ items: [plOwn, plRoad, plOther], total: 3 }),
      'GET /me/tracks': (q) => (q.get('limit') === '1' ? { items: [{ track: T.glass1 }], total: 128 } : { items: [T.glass1, T.harbor2, T.wave1].map((t) => ({ added_at: '2026-12-01T00:00:00Z', track: t })), total: 3 }),
      'GET /me/albums': () => ({ items: [{ album: harbor }, { album: glass }], total: 2 }),
      'GET /me/following': () => ({ artists: { items: [lanterns, mara, tides], total: 3 } }),
      'GET /me/player/recently-played': () => ({ items: [
        { track: T.harbor2, context: { uri: plOwn.uri, type: 'playlist' } },
        { track: T.harbor1, context: { uri: plOwn.uri, type: 'playlist' } },
        { track: T.glass2, context: { uri: glass.uri, type: 'album' } },
        { track: T.wave1, context: { uri: tides.uri, type: 'artist' } },
        { track: T.harbor3, context: { uri: plOther.uri, type: 'playlist' } },
        { track: T.glass1, context: null },
        { track: T.harbor4, context: { uri: plSpotify.uri, type: 'playlist' } },
        { track: T.harbor2, context: { uri: 'spotify:playlist:PlGone00001', type: 'playlist' } },
        { track: T.glass3, context: { uri: 'spotify:user:devon_sp:collection', type: 'collection' } },
        { track: T.wave1, context: null },
      ] }),
      'GET /me/player/queue': () => ({ currently_playing: T.harbor1, queue: [T.harbor2, T.harbor3, T.glass2] }),
    },
    vida: {
      'GET /me/playlists': () => ({ items: [plVida], total: 1 }),
      'GET /me/tracks': () => ({ items: [{ track: T.glass3 }], total: 1 }),
      'GET /me/albums': () => ({ items: [], total: 0 }),
      'GET /me/following': () => ({ artists: { items: [], total: 0 } }),
      'GET /me/player/recently-played': () => ({ items: [] }),
      'GET /me/player/queue': () => ({ currently_playing: null, queue: [] }),
    },
  };
  const shared = {
    'GET /search': (q) => {
      const types = (q.get('type') || '').split(',');
      const words = (q.get('q') || '').toLowerCase();
      const all = Object.values(T);
      const hit = (s) => words.split(/\s+/).some((w) => w && s.toLowerCase().includes(w.replace(/^artist:|"/g, '')));
      const out = {};
      if (types.includes('track')) out.tracks = { items: all.filter((t) => hit(t.name) || t.artists.some((a) => hit(a.name))) };
      if (types.includes('artist')) out.artists = { items: [lanterns, mara, tides].filter((a) => hit(a.name)) };
      if (types.includes('album')) out.albums = { items: [harbor, glass, wave].filter((a) => hit(a.name) || a.artists.some((x) => hit(x.name))) };
      if (types.includes('playlist')) out.playlists = { items: [plOwn, plOther, null].filter((p) => p === null || hit(p.name)) };
      return out;
    },
    'GET /albums/AlHarbor001': () => ({ ...harbor, tracks: { items: [T.harbor1, T.harbor2, T.harbor3, T.harbor4].map(simple), total: 4 } }),
    'GET /albums/AlGlassSky1': () => ({ ...glass, tracks: { items: [T.glass1, T.glass2, T.glass3].map(simple), total: 3 } }),
    'GET /playlists/PlSunday001': () => ({ ...plOwn, items: { items: [T.harbor1, T.glass2, T.wave1].map((t) => ({ added_at: '2026-11-01T00:00:00Z', item: t })), total: 3 } }),
    'GET /playlists/PlSpotify01': () => plSpotify,
    'GET /playlists/PlOthers001': () => ({ ...plOther, items: { total: 40 } }),
    'GET /playlists/PlOthers001/items': () => { throw new SpotifyError(403, 'spotify_refused', 'Spotify refused (HTTP 403: Forbidden)'); },
    'GET /artists/ArLantern01': () => lanterns,
    'GET /artists/ArLantern01/albums': () => ({ items: [harbor, albumObj('AlEarlyEP01', 'Early Lanterns', [lanterns], '2019-03-01', 'single', 2)] }),
    'POST /me/player/queue': () => null,
  };
  return {
    calls,
    status: (user) => ({ configured, linked: Boolean(linked[user]), missing_scopes: missing[user] ?? [] }),
    async call(user, method, path) {
      const u = new URL(path, 'https://api.spotify.com');
      const key = `${method} ${u.pathname}`;
      calls.push({ user, method, path, key, query: Object.fromEntries(u.searchParams) });
      if (fail[key]) throw new SpotifyError(...fail[key]);
      const h = per[user]?.[key] ?? shared[key];
      if (!h) throw new SpotifyError(404, 'spotify_not_found', `Spotify has no ${key}.`);
      return h(u.searchParams);
    },
  };
}

/* ------------------------------------------------ two accounts, one speaker pipe */

export const HH_ITEM = { name: 'Harbor Lights', artist: 'The Lanterns', album: 'Harbor', image: null, uri: 'spotify:track:t1', duration_ms: 200_000 };
export const VIDA_MAC = [{ id: 'mac', name: 'Vida’s MacBook Pro', type: 'Computer', is_active: false, restricted: false }];

/** Two (or more) Spotify accounts, each its own player and its own Connect list, as Spotify has it. */
export function fakeHousehold(SpotifyError, { linked = ['devon', 'vida'], lists = { devon: SP_DEVICES, vida: VIDA_MAC }, playlists = {} } = {}) {
  const players = new Map();
  const sp = {
    lists, calls: [], reads: [],
    player: (u) => { if (!players.has(u)) players.set(u, { device: null, playing: false, item: null, progress: 0, shuffle: false, repeat: 'off' }); return players.get(u); },
    linkedUsers: () => [...linked],
    status: (u) => ({ configured: true, linked: linked.includes(u), reason: linked.includes(u) ? null : 'Your Spotify is not linked yet.', account: null, missing_scopes: [] }),
    async devices(u) { sp.reads.push(['devices', u]); return sp.lists[u] ?? []; },
    async nowPlaying(u) {
      sp.reads.push(['now', u]);
      const p = sp.player(u);
      if (!p.device) return { active: false, playing: false, device: null, item: null, reason: 'Nothing is playing.' };
      const d = (sp.lists[u] ?? []).find((x) => x.id === p.device) ?? { id: p.device, name: p.device, type: 'Speaker' };
      return { active: true, playing: p.playing, device: { id: d.id, name: d.name, type: d.type }, item: p.item, progress_ms: p.progress, shuffle: p.shuffle, repeat: p.repeat, disallows: [] };
    },
    async play(u, o) {
      sp.calls.push(['play', u, o]);
      const p = sp.player(u);
      if (o.device_id && !(sp.lists[u] ?? []).some((d) => d.id === o.device_id)) throw new SpotifyError(404, 'device_not_found', 'Spotify cannot reach that speaker.');
      if (o.device_id) p.device = o.device_id;
      if (o.context_uri || o.uris) p.item = { ...HH_ITEM, uri: o.uris?.[0] ?? HH_ITEM.uri };
      p.playing = true;
    },
    async transfer(u, id, play) { sp.calls.push(['transfer', u, id, play]); const p = sp.player(u); p.device = id; if (play) p.playing = true; },
    async command(u, what) {
      sp.calls.push([what, u]);
      const p = sp.player(u);
      if (!p.device) throw new SpotifyError(404, 'no_active_device', 'Nothing is playing on Spotify right now.');
      if (what === 'pause') p.playing = false;
    },
    async seek(u, ms) { sp.calls.push(['seek', u, ms]); },
    async shuffle(u, on) { sp.calls.push(['shuffle', u, on]); },
    async repeat(u, m) { sp.calls.push(['repeat', u, m]); },
    /** The Web API for browsing: playlists[id] = { owner, uris }; only the owner (or anyone, if public) can open it. */
    async call(u, method, path) {
      sp.calls.push(['call', u, `${method} ${path.split('?')[0]}`]);
      const m = /^\/playlists\/([A-Za-z0-9]+)(\/items)?/.exec(path);
      if (m) {
        const pl = playlists[m[1]];
        if (!pl || (!pl.public && pl.owner !== u)) throw new SpotifyError(404, 'spotify_not_found', 'Spotify could not find that.');
        if (!m[2]) return { id: m[1] };
        const q = new URLSearchParams(path.split('?')[1]);
        const off = Number(q.get('offset') ?? 0), lim = Number(q.get('limit') ?? 50);
        return { total: pl.uris.length, items: pl.uris.slice(off, off + lim).map((uri) => (uri.startsWith('spotify:local:') ? { is_local: true, item: { uri } } : { item: { uri, name: uri } })) };
      }
      if (path.startsWith('/me/player/queue') && method === 'GET') return { currently_playing: null, queue: [] };
      if (path.startsWith('/me/player/queue') && method === 'POST') { if (!sp.player(u).device) throw new SpotifyError(404, 'no_active_device', 'No active device'); return null; }
      throw new SpotifyError(404, 'spotify_not_found', `no fake for ${path}`);
    },
  };
  return sp;
}

