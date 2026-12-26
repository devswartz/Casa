/*
 * One thing, in full.
 *
 * The Home tab is a wall of one-tap tiles, which is right for a lamp and
 * useless for a vacuum: "docked" says nothing about whether it has water, how
 * worn the brush is, or which room you actually want cleaned. This builds the
 * page behind a tile — shaped here, never in the browser, same as Lab — for
 * the two domains that have more to say than on/off.
 *
 * The browser gets labels and ids, not Home Assistant's vocabulary: it never
 * sees `max_plus`, `heat_cool` or a segment id, and never has to know that a
 * Roborock dock is a different device from its vacuum.
 */
import type { HaClient, HaState } from './ha.js';
import { fmtArea } from './units.js';

export interface DetailRoom {
  area_id: string;
  name: string;
  segments: string[];
  /** False when the mapped segments are not on the robot's current map. */
  on_map: boolean;
}

export interface CareRow { label: string; value: string; state: 'ok' | 'warn' | 'bad' }

export interface VacuumDetail {
  kind: 'vacuum';
  entity_id: string;
  name: string;
  area: string | null;
  state: string;
  headline: string;
  sub: string;
  busy: boolean;
  battery: number | null;
  fan_speed: string | null;
  fan_speeds: Array<{ id: string; label: string }>;
  can: { start: boolean; pause: boolean; stop: boolean; dock: boolean; locate: boolean; rooms: boolean };
  rooms: DetailRoom[];
  unmapped: Array<{ id: string; name: string }>;
  rooms_note: string | null;
  /** One quiet line of lifetime totals under the consumables. */
  lifetime: string | null;
  care: CareRow[];
  problems: string[];
}

export interface ClimateDetail {
  kind: 'climate';
  entity_id: string;
  name: string;
  area: string | null;
  state: string;
  headline: string;
  sub: string;
  current: number | null;
  humidity: number | null;
  unit: string;
  mode: string;
  modes: Array<{ id: string; label: string }>;
  target: { kind: 'range' | 'single' | 'none'; low: number | null; high: number | null; value: number | null; min: number; max: number };
  fan_mode: string | null;
  fan_modes: Array<{ id: string; label: string }>;
  preset: string | null;
  presets: Array<{ id: string; label: string }>;
}

export type Detail = VacuumDetail | ClimateDetail;

/* ------------------------------------------------------------- helpers -- */

/** Home Assistant sends null for a reading it does not have; Number(null) is 0. */
const num = (v: unknown): number | null => {
  if (v == null || v === '') return null;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : null;
};

const nameOf = (s: HaState | undefined, fallback: string) =>
  (s?.attributes?.friendly_name as string) ?? fallback;

/** `max_plus` → `Max+`, `heat_cool` → `Auto`. Words a person would say. */
const WORDS: Record<string, string> = {
  max_plus: 'Max+', heat_cool: 'Auto', off: 'Off', heat: 'Heat', cool: 'Cool',
  auto: 'Auto', on: 'On', none: 'None', away: 'Away', smart_mode: 'Smart', custom: 'Custom',
};
function label(id: string): string {
  if (WORDS[id]) return WORDS[id]!;
  const s = id.replace(/_/g, ' ').trim();
  return s.charAt(0).toUpperCase() + s.slice(1);
}
const options = (list: unknown): Array<{ id: string; label: string }> =>
  (Array.isArray(list) ? (list as string[]) : []).map((id) => ({ id, label: label(id) }));

/** "1 h 15 m", "6 min". Minutes in, something readable out. */
function minutes(v: number | null): string | null {
  if (v == null || v < 0) return null;
  const m = Math.round(v);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  return `${h} h${m % 60 ? ` ${m % 60} m` : ''}`;
}

/** "just now", "2 hours ago", "yesterday", "4 days ago". */
function ago(iso: string | undefined): string | null {
  if (!iso) return null;
  const then = Date.parse(iso);
  if (!Number.isFinite(then)) return null;
  const mins = Math.round((Date.now() - then) / 60_000);
  if (mins < 2) return 'just now';
  if (mins < 60) return `${mins} minutes ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours} hour${hours === 1 ? '' : 's'} ago`;
  const days = Math.round(hours / 24);
  return days === 1 ? 'yesterday' : `${days} days ago`;
}

const bit = (features: unknown, flag: number): boolean =>
  ((num(features) ?? 0) & flag) === flag;

/* ------------------------------------------------------------- vacuum --- */

/** VacuumEntityFeature, the handful this page offers. */
const V = { PAUSE: 4, STOP: 8, RETURN_HOME: 16, FAN_SPEED: 32, LOCATE: 512, START: 8192, CLEAN_AREA: 16384 };

/** Consumables are reported as hours left, and run NEGATIVE when overdue. */
const CARE: Array<[string, string]> = [
  ['main_brush_time_left', 'Main brush'],
  ['side_brush_time_left', 'Side brush'],
  ['filter_time_left', 'Filter'],
  ['sensor_time_left', 'Sensors'],
  ['mop_life_time_left', 'Mop pad'],
  ['dock_strainer_time_left', 'Dock strainer'],
];

export async function vacuumDetail(ha: HaClient, s: HaState): Promise<VacuumDetail> {
  const attrs = s.attributes ?? {};
  const base = s.entity_id.split('.')[1] ?? '';

  /* Every sibling entity of the same machine, keyed by what it is rather than
     by its full id — two robots' battery sensors are both
     just `battery` here, whatever each one is called. */
  const kin = new Map<string, HaState>();
  for (const id of ha.relatives(s.entity_id)) {
    const st = ha.states.get(id);
    if (!st) continue;
    const object = id.split('.')[1] ?? '';
    const key = object.startsWith(base + '_') ? object.slice(base.length + 1) : object;
    kin.set(key, st);
  }
  const value = (key: string): string | undefined => {
    const st = kin.get(key);
    if (!st || st.state === 'unknown' || st.state === 'unavailable') return undefined;
    return st.state;
  };
  const numberOf = (key: string) => num(value(key));

  const state = s.state;
  const battery = numberOf('battery');
  const charging = value('charging') === 'on' || state === 'docked';
  const room = value('current_room');
  const busy = state === 'cleaning' || state === 'returning';

  let headline: string;
  if (state === 'cleaning') headline = room ? `Cleaning the ${room.toLowerCase()}` : 'Cleaning';
  else if (state === 'returning') headline = 'Heading back to the dock';
  else if (state === 'paused') headline = 'Paused';
  else if (state === 'error') headline = 'Needs a hand';
  else if (state === 'docked') headline = battery != null && battery < 100 ? `Charging — ${Math.round(battery)}%` : 'Docked and charged';
  else if (state === 'idle') headline = 'Idle, away from the dock';
  else if (state === 'unavailable') headline = 'Offline';
  else headline = label(state);

  /* Rooms. The mapping of HA area → map segment lives in the entity registry,
     written by HA's own "areas this vacuum can clean" dialog; there is no way
     to clean a room that is not in it, so an empty mapping is reported as
     such rather than guessed at from the robot's own room names. */
  const mapping = (ha.registryOf(s.entity_id)?.options?.vacuum?.['area_mapping'] ?? null) as
    | Record<string, string[]>
    | null;
  const canRooms = bit(attrs.supported_features, V.CLEAN_AREA);

  let segments: Array<{ id: string; name: string }> = [];
  if (canRooms) {
    const seg = await ha.request<{ segments: Array<{ id: string; name: string }> }>(
      'vacuum/get_segments', { entity_id: s.entity_id }, 12_000,
    );
    segments = seg?.segments ?? [];
  }
  const onMap = new Set(segments.map((x) => x.id));
  const mapped = new Set<string>();

  const rooms: DetailRoom[] = Object.entries(mapping ?? {})
    .map(([areaId, segs]) => {
      const list = Array.isArray(segs) ? segs : [];
      for (const id of list) mapped.add(id);
      return {
        area_id: areaId,
        name: ha.areaName(areaId) ?? label(areaId),
        segments: list,
        // A segment from another saved map is accepted by the service and
        // then silently dropped by the integration — the robot simply never
        // moves. Say so instead of offering a button that does nothing.
        on_map: onMap.size === 0 ? true : list.some((id) => onMap.has(id)),
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));

  const unmapped = segments
    .filter((x) => !mapped.has(x.id))
    .map((x) => ({ id: x.id, name: x.name }));

  let roomsNote: string | null = null;
  if (!canRooms) roomsNote = 'This robot cannot be sent to a single room.';
  else if (!rooms.length) {
    roomsNote = unmapped.length
      ? `${unmapped.length} rooms are on its map, but none is matched to a room in the house yet.`
      : 'It has not finished mapping the floor yet.';
  }

  /* ONE secondary line under the headline. An earlier pass had a grid of
     stats here as well, which said the battery, the state and the area a
     second and third time — the page read as a stutter. */
  const time = minutes(numberOf('cleaning_time'));
  const area = numberOf('cleaning_area');
  const runSoFar = [time, area != null ? fmtArea(area) : null].filter(Boolean).join(' · ');
  let sub: string;
  if (busy) sub = runSoFar ? `${runSoFar} so far` : 'On its way';
  else {
    const last = ago(kin.get('last_clean_end')?.state);
    sub = last ? `Last cleaned ${last}${runSoFar ? ` · ${runSoFar}` : ''}`
      : state === 'docked' ? 'Ready when you are' : '';
  }

  const total = numberOf('total_cleaning_count');
  const totalArea = numberOf('total_cleaning_area');
  const lifetime = total != null
    ? `${Math.round(total)} cleans${totalArea != null ? ` · ${fmtArea(totalArea)} all told` : ''}`
    : null;

  const care: CareRow[] = [];
  for (const [key, text] of CARE) {
    const hours = numberOf(key);
    if (hours == null) continue;
    care.push({
      label: text,
      value: hours <= 0 ? 'replace it' : `${Math.round(hours)} h left`,
      state: hours <= 0 ? 'bad' : hours <= 10 ? 'warn' : 'ok',
    });
  }

  const problems: string[] = [];
  const err = value('vacuum_error');
  if (err && err !== 'none') problems.push(`The robot reports: ${label(err).toLowerCase()}.`);
  const dockErr = value('dock_dock_error');
  if (dockErr && dockErr !== 'none') {
    problems.push(dockErr === 'water_empty' ? 'The dock is out of clean water.' : `The dock reports: ${label(dockErr).toLowerCase()}.`);
  }
  if (value('water_shortage') === 'on' && dockErr !== 'water_empty') problems.push('It is low on water.');
  if (value('dock_dirty_water_box') === 'on') problems.push('The dirty-water tank needs emptying.');

  return {
    kind: 'vacuum',
    entity_id: s.entity_id,
    name: nameOf(s, s.entity_id),
    area: ha.areaOf(s.entity_id),
    state,
    headline,
    sub,
    busy,
    battery,
    fan_speed: (attrs.fan_speed as string) ?? null,
    fan_speeds: options(attrs.fan_speed_list).filter((o) => o.id !== 'off' && o.id !== 'custom'),
    can: {
      start: bit(attrs.supported_features, V.START),
      pause: bit(attrs.supported_features, V.PAUSE),
      stop: bit(attrs.supported_features, V.STOP),
      dock: bit(attrs.supported_features, V.RETURN_HOME),
      locate: bit(attrs.supported_features, V.LOCATE),
      rooms: canRooms,
    },
    rooms,
    unmapped,
    rooms_note: roomsNote,
    lifetime,
    care,
    problems,
  };
}

/* ------------------------------------------------------------ climate --- */

const C = { TARGET: 1, RANGE: 2, FAN: 8, PRESET: 16 };

export function climateDetail(ha: HaClient, s: HaState): ClimateDetail {
  const a = s.attributes ?? {};
  const unit = (a.temperature_unit as string) ?? '°F';
  const current = num(a.current_temperature);
  const low = num(a.target_temp_low);
  const high = num(a.target_temp_high);
  const single = num(a.temperature);
  const action = (a.hvac_action as string) ?? '';

  /* heat_cool leaves `temperature` null and keeps the pair in low/high. A
     page that reads only `temperature` shows "Set to —", which is what the
     Home tile used to do. */
  const kind: 'range' | 'single' | 'none' =
    low != null && high != null && bit(a.supported_features, C.RANGE) ? 'range'
      : single != null && bit(a.supported_features, C.TARGET) ? 'single'
        : 'none';

  let headline: string;
  if (s.state === 'unavailable' || s.state === 'unknown') headline = 'Offline';
  else if (s.state === 'off') headline = 'Off';
  else if (action === 'heating') headline = 'Heating';
  else if (action === 'cooling') headline = 'Cooling';
  else headline = 'Idle';

  const hold = kind === 'range' ? `holding ${Math.round(low!)}–${Math.round(high!)}${unit}`
    : kind === 'single' ? `set to ${Math.round(single!)}${unit}`
      : '';
  // Away's numbers are the thermostat's own, so the line says whose they are.
  const sub = [a.preset_mode === 'away' && headline !== 'Offline' ? 'Away' : '', headline, hold].filter(Boolean).join(' · ');
  const hum = num(a.current_humidity);

  return {
    kind: 'climate',
    entity_id: s.entity_id,
    name: nameOf(s, s.entity_id),
    area: ha.areaOf(s.entity_id),
    state: s.state,
    headline,
    sub,
    current,
    humidity: hum,
    unit,
    mode: s.state,
    modes: options(a.hvac_modes),
    target: {
      kind,
      low, high, value: single,
      min: num(a.min_temp) ?? 45,
      max: num(a.max_temp) ?? 95,
    },
    fan_mode: (a.fan_mode as string) ?? null,
    fan_modes: bit(a.supported_features, C.FAN) ? options(a.fan_modes) : [],
    preset: (a.preset_mode as string) ?? null,
    presets: bit(a.supported_features, C.PRESET) ? options(a.preset_modes) : [],
  };
}
