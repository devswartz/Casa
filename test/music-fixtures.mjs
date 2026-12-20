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

