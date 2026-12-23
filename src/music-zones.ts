/**
 * Music by room, floor and group (docs/music-rooms.md; design:
 * docs/investigations/music-rooms-2026-12-19.md).
 *
 * WHERE and HOW LOUD come from Home Assistant's core Alexa Devices integration
 * (`alexa_devices`): every Echo is a `media_player` entity, every Alexa
 * multi-room group is one too (its device model is "Speaker Group"). Rooms and
 * floors are HA's own areas and floors; a group's members come from the
 * integration's diagnostics ("device cluster members", keyed by serial), which
 * HA gives to admin users only. Nothing about the house is stored in casa:
 * only a small preferences table (hidden, order, default volume).
 *
 * WHAT plays comes from Spotify Connect, as the signed-in casa person with
 * THEIR linked Spotify (src/spotify.ts). Alexa groups are Connect devices
 * (Spotify lists them by the same name as Alexa), so a group plays an exact
 * playlist in Alexa's own sync. A zone Spotify does not list says why, and the
 * page may fall back to HA's search-phrase play ("play by search", not exact).
 *
 * WAKE: an idle Echo drops off Spotify's Connect list (and with it every Alexa
 * group holding it). Playing exact items on such a zone first wakes the
 * missing speakers through HA (play_media "Spotify", provider SPOTIFY: what
 * "Alexa, play Spotify" does), waits up to 15 s for the zone to appear on
 * Spotify's list, then plays the exact items there. If it does not appear,
 * the play is a 409 `wake_failed` with the reason, the wake is paused again,
 * and nothing else is tried in its place.
 *
 * Transport (pause, resume, next, previous, stop) and volume go through HA, per
 * zone. A group's volume keeps the balance: each member moves by the same step.
 *
 * FAILS VISIBLY: HA not connected or not answering is an error with the
 * reason, never an empty room list. A non-admin HA token, an unreadable
 * diagnostics page or an unlinked Spotify each come back as a plain reason
 * next to the zones they affect.
 */
import Database from 'better-sqlite3';
import { join } from 'node:path';
import type { HaState } from './ha.js';
import { SpotifyError } from './spotify.js';

export class MusicError extends Error {
  constructor(public status: number, public code: string, message: string, public extra: Record<string, unknown> = {}) { super(message); this.name = 'MusicError'; }
  toJSON() { return { error: this.code, service: this.code.startsWith('ha_') ? 'home-assistant' : 'casa', reason: this.message, ...this.extra }; }
}

/** The bits of HaClient this needs (src/ha.ts). */
export interface ZoneHa {
  connected: boolean;
  lastError: string | null;
  snapshot(): HaState[];
  request<T>(type: string, payload?: Record<string, unknown>, timeoutMs?: number): Promise<T | null>;
  getJson(path: string): Promise<{ status: number; body: unknown }>;
  callService(domain: string, service: string, data: Record<string, unknown>): Promise<{ status: number; body: unknown }>;
}

/** The bits of Spotify this needs (src/spotify.ts). */
export interface ZoneSpotify {
  status(user: string): { configured: boolean; linked: boolean; reason: string | null };
  devices(user: string): Promise<Array<{ id: string | null; name: string; type: string; is_active: boolean; restricted: boolean }>>;
  nowPlaying(user: string): Promise<any>;
  play(user: string, o: { device_id?: string; context_uri?: string; uris?: string[]; offset_uri?: string }): Promise<void>;
}

export interface Prefs { hidden: boolean; order: number | null; default_volume: number | null }

export interface Zone {
  id: string;
  kind: 'room' | 'group';
  entity_id: string;
  name: string;
  area: { id: string; name: string } | null;
  floor: { id: string; name: string } | null;
  online: boolean | null;
  state: string;
  playing: boolean;
  title: string | null;
  artist: string | null;
  album: string | null;
  art: string | null;
  /** 0–100 as the Echo reports it; never cached by casa. */
  volume: number | null;
  muted: boolean;
  /** Room ids in this group (null: not known, see members_reason). Rooms: []. */
  members: string[] | null;
  /** Groups this room is part of. */
  groups: string[];
  spotify_id: string | null;
  /** Why this zone has no Spotify id (null when it has one). */
  reason: string | null;
  /** HA's search-phrase play works here (the "play by search" fallback). */
  can_search: boolean;
  /** Not on Spotify's list, but casa can wake it through Alexa when exact items are played here. */
  can_wake: boolean;
  /** Room ids (or this zone's own id) casa wakes before an exact play: the ones Spotify does not list. */
  wake: string[];
  hidden: boolean;
  order: number | null;
  default_volume: number | null;
}

export interface Floor { id: string; name: string; level: number | null; rooms: string[]; group: string | null; reason: string | null }

export interface ZonesResult {
  rooms: Zone[];
  groups: Zone[];
  floors: Floor[];
  spotify: { linked: boolean; reason: string | null };
  members_reason: string | null;
  updated_at: string;
}

interface Topo {
  at: number;
  entries: Array<{ entity_id: string; serial: string; name: string; is_group: boolean; area: { id: string; name: string } | null; floor: { id: string; name: string } | null }>;
  floors: Array<{ id: string; name: string; level: number | null }>;
  /** serial → member serials (groups) and online. null when diagnostics could not be read. */
  diag: Map<string, { members: string[]; online: boolean | null; family: string }> | null;
  members_reason: string | null;
}

const TOPO_TTL_MS = 10 * 60_000;
/** Without members, look again sooner (the token may have been fixed). */
const TOPO_RETRY_MS = 60_000;
const SPOTIFY_TTL_MS = 10_000;
const GROUP_MODEL = 'Speaker Group';
export const ALEXA_GROUP_STEP = 'Make one in the Alexa app: Devices > + > Combine speakers > Multi-room music.';
export const SEARCH_NOTE = 'Plays by search, not exact: Alexa looks up the name on Spotify and plays its best match.';
/** What Alexa is asked to play to wake a speaker's Spotify session ("Alexa, play Spotify"). */
export const WAKE_PHRASE = 'Spotify';
const WAKE_WAIT_MS = 15_000;
const WAKE_POLL_MS = 1_500;
const WAKE_SENTENCE = 'casa wakes it through Alexa when you play something here (a few seconds).';

const norm = (s: string) => s.toLowerCase().replace(/[’']/g, '').replace(/\s+/g, ' ').trim();
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v : null);
const clamp = (n: number) => Math.round(Math.min(100, Math.max(0, n)));

/** Which casa zone id an HA entity gets: its object id (media_player.living_room_dot → living_room_dot). */
export const zoneIdOf = (entityId: string) => entityId.replace(/^media_player\./, '');

/** HA's integration diagnostics for alexa_devices → serial → members, online, family. */
export function parseDiagnostics(body: any): Map<string, { members: string[]; online: boolean | null; family: string }> | null {
  const devs = body?.data?.device_info?.devices;
  if (!Array.isArray(devs)) return null;
  const out = new Map<string, { members: string[]; online: boolean | null; family: string }>();
  for (const d of devs) {
    const serial = str(d?.['serial number']);
    if (!serial) continue;
    const m = d?.['device cluster members'];
    out.set(serial, {
      members: m && typeof m === 'object' ? Object.keys(m) : [],
      online: typeof d?.online === 'boolean' ? d.online : null,
      family: String(d?.['device family'] ?? ''),
    });
  }
  return out;
}

export class MusicPrefs {
  private db: Database.Database;
  constructor(dataDir: string) {
    this.db = new Database(join(dataDir, 'casa.db'));
    this.db.exec(`CREATE TABLE IF NOT EXISTS music_zone_prefs (
      zone_id        TEXT PRIMARY KEY,
      hidden         INTEGER NOT NULL DEFAULT 0,
      sort           INTEGER,
      default_volume INTEGER
    )`);
  }
  all(): Map<string, Prefs> {
    const rows = this.db.prepare('SELECT zone_id, hidden, sort, default_volume FROM music_zone_prefs').all() as Array<{ zone_id: string; hidden: number; sort: number | null; default_volume: number | null }>;
    return new Map(rows.map((r) => [r.zone_id, { hidden: r.hidden === 1, order: r.sort, default_volume: r.default_volume }]));
  }
  get(id: string): Prefs { return this.all().get(id) ?? { hidden: false, order: null, default_volume: null }; }
  set(id: string, p: Partial<Prefs>): Prefs {
    const cur = this.get(id);
    const next: Prefs = { ...cur, ...p };
    this.db.prepare(`INSERT INTO music_zone_prefs (zone_id, hidden, sort, default_volume) VALUES (?, ?, ?, ?)
      ON CONFLICT(zone_id) DO UPDATE SET hidden = excluded.hidden, sort = excluded.sort, default_volume = excluded.default_volume`)
      .run(id, next.hidden ? 1 : 0, next.order, next.default_volume);
    return next;
  }
}

export interface MusicZonesDeps {
  ha: ZoneHa;
  spotify: ZoneSpotify;
  prefs: MusicPrefs;
  now?: () => number;
  /** How long a wake waits for Spotify to list the zone, and how often it asks (tests shorten these). */
  wakeWaitMs?: number;
  wakePollMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

export type Transport = 'pause' | 'resume' | 'next' | 'previous' | 'stop';
const SERVICE: Record<Transport, string> = { pause: 'media_pause', resume: 'media_play', next: 'media_next_track', previous: 'media_previous_track', stop: 'media_stop' };

export class MusicZones {
  private topo: Topo | null = null;
  private topoJob: Promise<Topo> | null = null;
  private spot = new Map<string, { at: number; devices: Awaited<ReturnType<ZoneSpotify['devices']>> | null; now: any; reason: string | null }>();
  private now: () => number;
  /** Counts touches: a read that began before one must not refill the cache with what was true before it. */
  private gen = new Map<string, number>();
  /** One wake at a time per person and zone: a second play waits for the first wake. */
  private waking = new Map<string, Promise<{ id: string; woke: string[] }>>();
  constructor(private deps: MusicZonesDeps) { this.now = deps.now ?? Date.now; }

  /** One HA websocket request; null (no answer, or an error reply) is a visible fault. */
  private async ask<T>(type: string, what: string, payload: Record<string, unknown> = {}): Promise<T> {
    const r = await this.deps.ha.request<T>(type, payload);
    if (r === null || r === undefined) throw new MusicError(502, 'ha_unanswered', `Home Assistant did not answer casa's request for ${what}${this.deps.ha.lastError ? ` (${this.deps.ha.lastError})` : ''}. Try again in a moment.`);
    return r;
  }

  private async loadTopo(): Promise<Topo> {
    const { ha } = this.deps;
    if (!ha.connected) throw new MusicError(502, 'ha_unreachable', `casa is not connected to Home Assistant${ha.lastError ? ` (${ha.lastError})` : ''}, so it cannot see the speakers.`);
    const [ents, devs, areas, floors] = await Promise.all([
      this.ask<any[]>('config/entity_registry/list', 'its entity list'),
      this.ask<any[]>('config/device_registry/list', 'its device list'),
      this.ask<any[]>('config/area_registry/list', 'its areas'),
      this.ask<any[]>('config/floor_registry/list', 'its floors'),
    ]);
    const floorById = new Map<string, { id: string; name: string; level: number | null }>();
    for (const f of floors) if (str(f?.floor_id)) floorById.set(f.floor_id, { id: f.floor_id, name: String(f.name ?? f.floor_id), level: typeof f.level === 'number' ? f.level : null });
    const areaById = new Map<string, { id: string; name: string; floor_id: string | null }>();
    for (const a of areas) if (str(a?.area_id)) areaById.set(a.area_id, { id: a.area_id, name: String(a.name ?? a.area_id), floor_id: str(a.floor_id) });
    const devById = new Map<string, any>(devs.filter((d) => str(d?.id)).map((d) => [d.id, d]));

    const entries: Topo['entries'] = [];
    for (const e of ents) {
      if (e?.platform !== 'alexa_devices' || !String(e.entity_id ?? '').startsWith('media_player.') || e.disabled_by) continue;
      const dev = e.device_id ? devById.get(e.device_id) : null;
      const ident = Array.isArray(dev?.identifiers) ? dev.identifiers.find((i: unknown) => Array.isArray(i) && i[0] === 'alexa_devices') : null;
      const serial = String(ident?.[1] ?? dev?.serial_number ?? String(e.unique_id ?? '').replace(/-media$/, ''));
      const areaId = str(e.area_id) ?? str(dev?.area_id);
      const area = areaId ? areaById.get(areaId) ?? null : null;
      entries.push({
        entity_id: e.entity_id,
        serial,
        name: str(e.name) ?? str(dev?.name_by_user) ?? str(dev?.name) ?? zoneIdOf(e.entity_id),
        is_group: dev?.model === GROUP_MODEL,
        area: area ? { id: area.id, name: area.name } : null,
        floor: area?.floor_id && floorById.get(area.floor_id) ? { id: area.floor_id, name: floorById.get(area.floor_id)!.name } : null,
      });
    }
    if (!entries.length) throw new MusicError(502, 'ha_no_alexa', 'Home Assistant has no Alexa speakers (no media players from the Alexa Devices integration). Is the integration loaded and logged in?');

    // Group members: the integration's diagnostics, which HA gives to admins only.
    let diag: Topo['diag'] = null;
    let members_reason: string | null = null;
    const me = await ha.request<{ is_admin?: boolean; name?: string }>('auth/current_user');
    if (!me) members_reason = 'Home Assistant did not say who casa\'s token belongs to, so casa did not read the Alexa group members. Groups still play; who is in each is unknown.';
    else if (me.is_admin !== true) members_reason = `casa's Home Assistant token (CASA_HA_TOKEN) belongs to "${me.name ?? 'a user'}", who is not an HA admin. HA shows integration diagnostics only to admins, so casa cannot read which speakers are in each Alexa group. Groups still play; their members and the floor matching are unknown.`;
    else {
      const ce = await ha.request<any[]>('config_entries/get', { domain: 'alexa_devices' });
      const entry = Array.isArray(ce) ? ce.find((x) => x?.state === 'loaded') ?? ce[0] : null;
      if (!entry?.entry_id) members_reason = 'Home Assistant did not list the Alexa Devices integration entry, so the group members are unknown.';
      else {
        let r: { status: number; body: unknown };
        try { r = await ha.getJson(`/api/diagnostics/config_entry/${encodeURIComponent(entry.entry_id)}`); }
        catch (e) { r = { status: 0, body: String((e as Error)?.message ?? e) }; }
        diag = r.status === 200 ? parseDiagnostics(r.body) : null;
        if (!diag) members_reason = `casa could not read the Alexa Devices diagnostics from Home Assistant (${r.status ? `HTTP ${r.status}` : String(r.body)}), so the group members are unknown.`;
      }
    }
    // A device the integration calls WHA is a group even if its model was renamed.
    if (diag) for (const e of entries) if (diag.get(e.serial)?.family === 'WHA') e.is_group = true;
    const floorList = [...floorById.values()].sort((a, b) => (b.level ?? -1e9) - (a.level ?? -1e9) || a.name.localeCompare(b.name));
    return { at: this.now(), entries, floors: floorList, diag, members_reason };
  }

  private async topology(fresh = false): Promise<Topo> {
    const t = this.topo;
    if (t && !fresh && this.now() - t.at < (t.diag ? TOPO_TTL_MS : TOPO_RETRY_MS)) return t;
    if (!this.topoJob) {
      this.topoJob = this.loadTopo().then((x) => { this.topo = x; return x; }).finally(() => { this.topoJob = null; });
    }
    return this.topoJob;
  }

  /** This person's Spotify devices and now playing, briefly cached. Never throws: a failure is a reason. */
  private async spotifyOf(user: string, fresh = false) {
    const c = this.spot.get(user);
    if (c && !fresh && this.now() - c.at < SPOTIFY_TTL_MS) return c;
    const gen = this.gen.get(user);
    const st = this.deps.spotify.status(user);
    let out: { at: number; devices: any[] | null; now: any; reason: string | null };
    if (!st.configured || !st.linked) out = { at: this.now(), devices: null, now: null, reason: st.reason ?? 'Your Spotify is not linked yet.' };
    else {
      try {
        const [devices, now] = await Promise.all([
          this.deps.spotify.devices(user),
          this.deps.spotify.nowPlaying(user).catch(() => null),
        ]);
        out = { at: this.now(), devices, now, reason: null };
      } catch (e) {
        out = { at: this.now(), devices: null, now: null, reason: e instanceof SpotifyError ? e.message : `Spotify could not be asked (${(e as Error)?.message ?? e}).` };
      }
    }
    if (this.gen.get(user) === gen) this.spot.set(user, out);
    return out;
  }

  /** Forget cached Spotify state for this person (after a play, so the next read is real). */
  touch(user: string): void { this.spot.delete(user); this.gen.set(user, (this.gen.get(user) ?? 0) + 1); }

  /** `fresh` re-reads Spotify and (unless `topo: false`) HA's registries; states are always live. */
  async zones(user: string, opts: { fresh?: boolean; topo?: boolean } = {}): Promise<ZonesResult> {
    const [topo, sp] = await Promise.all([this.topology(opts.fresh && opts.topo !== false), this.spotifyOf(user, opts.fresh)]);
    const states = new Map(this.deps.ha.snapshot().map((s) => [s.entity_id, s]));
    const prefs = this.deps.prefs.all();
    const serialToRoom = new Map(topo.entries.filter((e) => !e.is_group).map((e) => [e.serial, zoneIdOf(e.entity_id)]));
    const spByName = new Map<string, any>();
    for (const d of sp.devices ?? []) if (d.id) spByName.set(norm(d.name), d);
    const activeId: string | null = sp.now?.device?.id ?? null;

    const all: Zone[] = topo.entries.map((e) => {
      const id = zoneIdOf(e.entity_id);
      const s = states.get(e.entity_id);
      const a = (s?.attributes ?? {}) as Record<string, unknown>;
      const d = topo.diag?.get(e.serial);
      const members = !e.is_group ? [] : d ? d.members.map((m) => serialToRoom.get(m)).filter((x): x is string => !!x) : null;
      const p = prefs.get(id) ?? { hidden: false, order: null, default_volume: null };
      const dev = spByName.get(norm(e.name));
      const spotify_id = dev && !dev.restricted ? dev.id as string : null;
      const vol = typeof a.volume_level === 'number' ? clamp(a.volume_level * 100) : null;
      const state = s?.state ?? 'unavailable';
      // Spotify's own art for the zone it is playing on (HA's picture is a proxy the browser cannot reach).
      const spItem = spotify_id && spotify_id === activeId ? sp.now?.item : null;
      return {
        id, kind: e.is_group ? 'group' : 'room', entity_id: e.entity_id, name: e.name,
        area: e.is_group ? null : e.area, floor: e.is_group ? null : e.floor,
        online: d ? d.online : state === 'unavailable' ? false : null,
        state, playing: state === 'playing',
        title: str(a.media_title) ?? (spItem?.name ?? null),
        artist: str(a.media_artist) ?? null,
        album: str(a.media_album_name) ?? null,
        art: spItem?.image ?? null,
        volume: vol, muted: a.is_volume_muted === true,
        members, groups: [],
        spotify_id,
        reason: null,
        can_search: state !== 'unavailable' && (typeof a.supported_features !== 'number' || (a.supported_features & 512) !== 0),
        can_wake: false, wake: [],
        hidden: p.hidden, order: p.order, default_volume: p.default_volume,
      };
    });
    const byId = new Map(all.map((z) => [z.id, z]));
    for (const g of all) if (g.kind === 'group') for (const m of g.members ?? []) byId.get(m)?.groups.push(g.id);

    // Why a zone has no Spotify id, in the plainest words that are true.
    for (const z of all) {
      if (z.spotify_id) continue;
      if (sp.reason) { z.reason = `Spotify: ${sp.reason}`; continue; }
      const dev = spByName.get(norm(z.name));
      if (dev?.restricted) { z.reason = `Spotify lists ${z.name} but says it cannot be controlled from another app.`; continue; }
      if (z.online === false) { z.reason = `Alexa reports ${z.name} offline.`; continue; }
      if (z.kind === 'room') {
        z.wake = [z.id];
        z.can_wake = z.can_search;
        z.reason = `${z.name} is not on Spotify's speaker list for your account right now (an idle Echo drops off it). ${z.can_wake ? WAKE_SENTENCE : `Home Assistant reports it ${z.state}, so casa cannot wake it.`}`;
        continue;
      }
      const missing = (z.members ?? []).map((m) => byId.get(m)!).filter((m) => m && !m.spotify_id);
      const blocked = missing.filter((m) => m.online === false || !m.can_search || spByName.get(norm(m.name))?.restricted);
      z.wake = missing.length ? missing.map((m) => m.id) : [z.id];
      z.can_wake = !blocked.length && (missing.length ? true : z.can_search);
      z.reason = missing.length
        ? `${z.name} is not on Spotify's speaker list, probably because ${missing.map((m) => m.name).join(' and ')} ${missing.length === 1 ? 'is' : 'are'} not reachable through Spotify (Alexa lists a group to Spotify only when all its speakers are).`
        : `${z.name} is not on Spotify's speaker list for your account right now.`;
      z.reason += z.can_wake
        ? ` ${WAKE_SENTENCE}`
        : ` casa cannot wake ${blocked.length ? blocked.map((m) => m.name).join(' and ') : 'it'} (${blocked.length ? blocked.map((m) => m.online === false ? `${m.name}: Alexa reports it offline` : !m.can_search ? `${m.name}: Home Assistant reports it ${m.state}` : `${m.name}: Spotify says it cannot be controlled from another app`).join('; ') : `Home Assistant reports it ${z.state}`}).`;
    }

    const sortZ = (a: Zone, b: Zone) => (a.order ?? 1e9) - (b.order ?? 1e9) || a.name.localeCompare(b.name);
    const rooms = all.filter((z) => z.kind === 'room').sort(sortZ);
    const groups = all.filter((z) => z.kind === 'group').sort(sortZ);
    const floors: Floor[] = topo.floors.map((f) => {
      const fr = rooms.filter((r) => r.floor?.id === f.id).map((r) => r.id);
      if (!fr.length) return null;
      let group: string | null = null;
      let reason: string | null = null;
      if (!topo.diag) reason = topo.members_reason;
      else {
        const want = [...fr].sort().join('|');
        group = groups.find((g) => [...(g.members ?? [])].sort().join('|') === want)?.id ?? null;
        if (!group) reason = `No Alexa group has exactly the speakers on ${f.name} (${fr.map((id) => byId.get(id)!.name).join(', ')}). ${ALEXA_GROUP_STEP}`;
      }
      return { id: f.id, name: f.name, level: f.level, rooms: fr, group, reason };
    }).filter((f): f is Floor => f !== null);

    return { rooms, groups, floors, spotify: { linked: !sp.reason, reason: sp.reason }, members_reason: topo.members_reason, updated_at: new Date(this.now()).toISOString() };
  }

  private async zone(user: string, id: string): Promise<{ z: Zone; all: ZonesResult }> {
    const all = await this.zones(user);
    const z = [...all.rooms, ...all.groups].find((x) => x.id === id);
    if (!z) throw new MusicError(404, 'no_such_zone', `casa does not know a speaker or group "${id}". Refresh the Rooms list.`);
    return { z, all };
  }

  async service(service: string, data: Record<string, unknown>, what: string): Promise<void> {
    let r: { status: number; body: unknown };
    try { r = await this.deps.ha.callService('media_player', service, data); }
    catch (e) { throw new MusicError(502, 'ha_unreachable', `Home Assistant could not be reached to ${what} (${(e as Error)?.message ?? e}).`); }
    if (r.status < 200 || r.status >= 300) {
      const msg = typeof (r.body as any)?.message === 'string' ? `: ${(r.body as any).message}` : '';
      throw new MusicError(502, 'ha_refused', `Home Assistant refused to ${what} (HTTP ${r.status}${msg}).`);
    }
  }

  /**
   * Play exact Spotify items on a zone through Connect, or (with `search`) ask
   * Alexa to find and play it through HA. Before a zone that is not playing
   * starts, any default volumes set for its rooms are applied.
   */
  async play(user: string, id: string, o: { context_uri?: string; uris?: string[]; offset_uri?: string; search?: string }): Promise<{ ok: true; by: 'spotify' | 'search'; note: string | null; volume_note: string | null }> {
    const { z, all } = await this.zone(user, id);
    if (o.search) {
      if (!z.can_search) throw new MusicError(409, 'cannot_search', `${z.name} cannot play by search right now (Home Assistant reports it ${z.state}).`);
      const volume_note = await this.defaults(z, all);
      await this.service('play_media', { entity_id: z.entity_id, media_content_id: o.search, media_content_type: 'SPOTIFY' }, `ask Alexa to play "${o.search}" on ${z.name}`);
      return { ok: true, by: 'search', note: SEARCH_NOTE, volume_note };
    }
    if (!z.spotify_id && !z.can_wake) throw new MusicError(409, 'not_on_spotify', z.reason ?? `${z.name} is not on Spotify's speaker list.`, { can_search: z.can_search });
    const volume_note = await this.defaults(z, all);
    let device = z.spotify_id;
    let note: string | null = null;
    if (!device) {
      const w = await this.wakeOnce(user, z, all);
      device = w.id;
      note = `${z.name} had dropped off Spotify's speaker list; casa woke ${w.woke.join(' and ')} through Alexa first.`;
    }
    try { await this.deps.spotify.play(user, { device_id: device, context_uri: o.context_uri, uris: o.uris, offset_uri: o.offset_uri }); }
    catch (e) { if (note) await this.unwake(z, all); throw e; } finally { this.touch(user); }
    return { ok: true, by: 'spotify', note, volume_note, ...(note ? { woke: true } : {}) };
  }

  wakeOnce(user: string, z: Zone, all: ZonesResult): Promise<{ id: string; woke: string[] }> {
    const key = `${user}|${z.id}`;
    let job = this.waking.get(key);
    if (!job) {
      job = this.wake(user, z, all).finally(() => this.waking.delete(key));
      this.waking.set(key, job);
    }
    return job;
  }

  private wakeTargets(z: Zone, all: ZonesResult): Zone[] {
    return z.wake.map((id) => [...all.rooms, ...all.groups].find((x) => x.id === id)).filter((x): x is Zone => !!x);
  }
  /** Stop what a wake started: nobody asked for it. Answers the speakers it could not pause. */
  async unwake(z: Zone, all: ZonesResult): Promise<string[]> {
    const failed: string[] = [];
    await Promise.all(this.wakeTargets(z, all).map((t) => this.service('media_pause', { entity_id: t.entity_id }, `pause ${t.name}`).catch(() => failed.push(t.name))));
    return failed;
  }

  /**
   * Wake the speakers of a zone Spotify does not list: HA play_media "Spotify"
   * on each, then ask Spotify for its devices until the zone itself is listed.
   * Returns its Connect id. Not listed in time: the wake is paused again and
   * the play fails with the reason (never a different speaker, never a guess).
   */
  private async wake(user: string, z: Zone, all: ZonesResult): Promise<{ id: string; woke: string[] }> {
    const targets = this.wakeTargets(z, all);
    if (!targets.length) throw new MusicError(409, 'not_on_spotify', z.reason ?? `${z.name} is not on Spotify's speaker list.`, { can_search: z.can_search });
    const names = targets.map((t) => t.name);
    try {
      for (const t of targets) await this.service('play_media', { entity_id: t.entity_id, media_content_id: WAKE_PHRASE, media_content_type: 'SPOTIFY' }, `wake ${t.name} (play "${WAKE_PHRASE}" through Alexa) before playing on ${z.name}`);
    } catch (e) { await this.unwake(z, all); throw e; } // the ones already woken must not play on
    const wait = this.deps.wakeWaitMs ?? WAKE_WAIT_MS;
    const every = this.deps.wakePollMs ?? WAKE_POLL_MS;
    const sleep = this.deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    const want = norm(z.name);
    let spent = 0;
    let lastErr: string | null = null;
    let listed = new Set<string>();
    while (spent < wait) {
      await sleep(every);
      spent += every;
      try {
        const devs = await this.deps.spotify.devices(user);
        lastErr = null;
        listed = new Set(devs.filter((d) => d.id && !d.restricted).map((d) => norm(d.name)));
        const hit = devs.find((d) => d.id && !d.restricted && norm(d.name) === want);
        if (hit) { this.touch(user); return { id: hit.id as string, woke: names }; }
      } catch (e) {
        lastErr = e instanceof SpotifyError ? e.message : String((e as Error)?.message ?? e);
      }
    }
    this.touch(user);
    // Stop what the wake started: nobody asked for it, and nothing exact replaces it.
    const unpaused = await this.unwake(z, all);
    const secs = Math.round(wait / 1000);
    const still = targets.filter((t) => t.id !== z.id && !listed.has(norm(t.name))).map((t) => t.name);
    const why = lastErr ? ` Spotify could not be asked: ${lastErr}`
      : z.kind === 'group' && targets.some((t) => t.id !== z.id) && !still.length ? ` ${names.join(' and ')} ${names.length === 1 ? 'is' : 'are'} on the list now, but the group is not yet.`
      : still.length ? ` ${still.join(' and ')} ${still.length === 1 ? 'is' : 'are'} still not on it.` : '';
    throw new MusicError(409, 'wake_failed',
      `casa asked Alexa to wake ${names.join(' and ')} (play "${WAKE_PHRASE}"), but ${z.name} did not appear on Spotify's speaker list within ${secs} seconds, so nothing was played.${why} ${unpaused.length ? `casa could not pause ${unpaused.join(', ')} again, so the wake may still be playing there.` : 'casa paused the wake again.'} Try again, or say "Alexa, play Spotify" on ${names.length === 1 ? 'it' : 'them'}.`,
      { can_search: z.can_search, ...(lastErr ? { cause: lastErr } : {}) });
  }

  /** Default volumes for the rooms a starting zone covers. Best effort, but a failure is reported. */
  private async defaults(z: Zone, all: ZonesResult): Promise<string | null> {
    if (z.playing) return null;
    const rooms = z.kind === 'room' ? [z] : (z.members ?? []).map((m) => all.rooms.find((r) => r.id === m)).filter((r): r is Zone => !!r);
    const todo = rooms.filter((r) => r.default_volume !== null && r.default_volume !== r.volume);
    const failed: string[] = [];
    await Promise.all(todo.map((r) => this.service('volume_set', { entity_id: r.entity_id, volume_level: r.default_volume! / 100 }, `set ${r.name}'s volume`).catch(() => failed.push(r.name))));
    return failed.length ? `casa could not set the default volume on ${failed.join(', ')}; it plays at the volume it had.` : null;
  }

  async transport(user: string, id: string, what: Transport): Promise<void> {
    const { z } = await this.zone(user, id);
    await this.service(SERVICE[what], { entity_id: z.entity_id }, `${what} ${z.name}`);
  }

  /**
   * Volume. A room: volume_set on it. A group, mode "balance" (default): every
   * member moves by the same step, so their mix stays; mode "same" (or members
   * unknown): every member to the same level, which is what Alexa's group does.
   */
  async volume(user: string, id: string, percent: number, mode: 'balance' | 'same' = 'balance'): Promise<{ ok: true; mode: 'room' | 'balance' | 'same' }> {
    const { z, all } = await this.zone(user, id);
    const target = clamp(percent);
    const members = (z.members ?? []).map((m) => all.rooms.find((r) => r.id === m)).filter((r): r is Zone => !!r);
    if (z.kind === 'room') {
      await this.service('volume_set', { entity_id: z.entity_id, volume_level: target / 100 }, `set ${z.name}'s volume`);
      return { ok: true, mode: 'room' };
    }
    if (mode === 'same' || !members.length || z.volume === null || members.some((m) => m.volume === null)) {
      await this.service('volume_set', { entity_id: z.entity_id, volume_level: target / 100 }, `set ${z.name}'s volume`);
      return { ok: true, mode: 'same' };
    }
    const delta = target - z.volume;
    const failed: string[] = [];
    await Promise.all(members.map((m) => this.service('volume_set', { entity_id: m.entity_id, volume_level: clamp(m.volume! + delta) / 100 }, `set ${m.name}'s volume`).catch(() => failed.push(m.name))));
    if (failed.length) throw new MusicError(502, 'ha_refused', `Home Assistant did not set the volume on ${failed.join(', ')}${failed.length < members.length ? '; the other speakers in the group did change' : ''}.`);
    return { ok: true, mode: 'balance' };
  }

  async setPrefs(user: string, id: string, p: Partial<Prefs>): Promise<Prefs> {
    await this.zone(user, id);
    return this.deps.prefs.set(id, p);
  }
}
