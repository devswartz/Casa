/**
 * Music by ROOM (docs/music-rooms.md): the model behind Media → Music.
 *
 * The person sees one thing playing (THEIR Spotify session, wherever it plays)
 * and a set of ROOMS it plays in. Rooms are Home Assistant areas that hold an
 * Alexa speaker; floors are HA floors. Speakers, Alexa groups and Spotify
 * Connect devices never reach the page: they are how a room set is achieved.
 *
 * What is possible (checked 2026-12-20, docs/music-rooms.md "What is possible"):
 * - Spotify plays ONE stream per account, on ONE Connect device. Starting it
 *   on a second device moves it there; so rooms cannot be started one by one.
 * - An Alexa multi-room group is one Connect device and plays in Alexa's sync.
 *   Groups cannot be made or changed from casa (HA's alexa_devices has no
 *   such service and its media players do not support join); only the Alexa app.
 * - Each Echo's own volume can be set through HA while its group plays.
 *
 * So a set of rooms resolves (plan()) to the Connect device ("carrier") that
 * covers it with the fewest extra speakers: the room's own speaker, an Alexa
 * group with exactly those speakers (a whole floor, Everywhere), or else the
 * smallest group that contains them all, with the extra speakers HELD SILENT
 * (volume 0 through HA; their volume is kept in casa.db and put back the
 * moment they are no longer held). Everything stays in Alexa's own sync. If
 * no group covers the set, the answer says so in room words.
 *
 * Holds are put back when the room is turned on, when the music is turned off
 * or moves to a carrier without that speaker, and by reconcile() (called on
 * every read and every minute) when the person's Spotify no longer plays on
 * the carrier. Someone setting a held speaker's volume by voice ends its hold.
 *
 * FAILS VISIBLY, in room words: Home Assistant unreachable is a reason next to
 * the rooms (the Now Playing card still works); Spotify errors keep their plain
 * reason; nothing is ever played somewhere other than asked.
 */
import Database from 'better-sqlite3';
import { join } from 'node:path';
import { MusicError, WAKE_PHRASE, type MusicZones, type Zone, type ZonesResult } from './music-zones.js';
import { SpotifyError, personName, whose } from './spotify.js';
export { personName };

export interface RoomsSpotify {
  status(user: string): { configured: boolean; linked: boolean; link_ended?: boolean; reason: string | null; account?: unknown; missing_scopes?: string[] };
  nowPlaying(user: string): Promise<any>;
  play(user: string, o: { device_id?: string; context_uri?: string; uris?: string[]; offset_uri?: string; position_ms?: number }): Promise<void>;
  transfer(user: string, deviceId: string, play: boolean): Promise<void>;
  command(user: string, what: 'pause' | 'next' | 'previous', deviceId?: string): Promise<void>;
  seek(user: string, ms: number): Promise<void>;
  shuffle(user: string, on: boolean): Promise<void>;
  repeat(user: string, mode: 'off' | 'context' | 'track'): Promise<void>;
  /** Spotify's speaker list, to pick up a carrier's new id after a wake. */
  devices?(user: string): Promise<Array<{ id: string | null; name: string; restricted?: boolean }>>;
  /** The casa people with a Spotify link (the household). Without it, each person plays on their own account. */
  linkedUsers?(): string[];
}

/** New music for the speakers. `note`: said on the answer (e.g. only the first songs of a long playlist). */
export interface PlayMusic { context_uri?: string; uris?: string[]; offset_uri?: string }
/**
 * Turns what `viewer` picked into something the PIPE account can play (their
 * private playlists become a list of songs read with the viewer's own token).
 * src/music-browse.ts forPipe().
 */
export type PipeResolver = (viewer: string, pipe: string, m: PlayMusic) => Promise<{ music: PlayMusic; note: string | null }>;

export type RoomStatus = 'playing' | 'paused' | 'off' | 'other' | 'unavailable';

export interface RoomView {
  id: string;
  name: string;
  floor: string | null;
  status: RoomStatus;
  /** Part of this person's music right now (playing or paused there). */
  on: boolean;
  /** What else plays here (another person's Spotify, Alexa by voice). */
  other: { title: string | null; artist: string | null } | null;
  volume: number | null;
  /**
   * On rooms only: this room's place in the All rooms mix, 0..1 (1 = the
   * loudest). The All rooms slider sets every room to balance x its value.
   */
  balance: number | null;
  /** Can take music now (or after a wake). False: `note` says why. */
  can_play: boolean;
  note: string | null;
  /** Set for a while after a volume change the speaker never took (the slider shows the real level again). */
  volume_note: string | null;
  hidden: boolean;
}

export interface MusicState {
  spotify: { configured: boolean; linked: boolean; reason: string | null; account: unknown; missing_scopes: string[] };
  now: null | {
    playing: boolean; title: string | null; artist: string | null; album: string | null; art: string | null; uri: string | null;
    duration_ms: number | null; progress_ms: number | null; shuffle: boolean; repeat: string; disallows: string[];
    /** Rooms it plays in, and in words. `elsewhere`: it plays outside the house's rooms ("on a phone"). */
    rooms: string[]; label: string; elsewhere: string | null;
  };
  /** Why nothing shows as playing (null when something does). */
  idle_reason: string | null;
  rooms: RoomView[];
  floors: Array<{ id: string; name: string; rooms: string[] }>;
  /** Quick targets: Everywhere and each floor. */
  chips: Array<{ id: string; name: string; rooms: string[] }>;
  rooms_reason: string | null;
  /** How the current rooms are achieved (room words only): one room, a group, or a group with rooms held quiet. */
  via: null | { kind: 'room' | 'group' | 'group_quiet'; quiet: string[] };
  updated_at: string;
  /** Who started what plays now through casa ("you", "Vida"); null when unknown. */
  started_by: string | null;
  /** Spotify accepted music for a room, but it does not play there: said until it plays or something else is asked. */
  problem: Problem | null;
  /** A note on the last change (e.g. only the first 100 songs of a long playlist play). */
  note?: string | null;
}

/** What failed, where, on whose Spotify and who asked: next to every error of a play or a control. */
export interface Problem { reason: string; what: string; room: string | null; account: string | null; by: string; detail: string }
/** One change while it runs: filled in as it learns more, so a failure can say where it was. */
interface Doing { what: string; viewer: string; user: string | null; c: Ctx | null; where: string | null }

interface RoomDef { id: string; name: string; floor: { id: string; name: string } | null; speakers: string[]; hidden: boolean }
interface Ctx {
  Z: ZonesResult | null;
  zoneErr: string | null;
  rooms: RoomDef[];
  speakerRoom: Map<string, RoomDef>;
  zones: Map<string, Zone>;
  now: any;
  nowErr: string | null;
  /** Spotify does not show casa's last change yet: `now` is what casa asked for, not what Spotify says. */
  pending: boolean;
  carrier: Zone | null;
  carrierSpeakers: string[];
  holds: Map<string, Hold>;
}
interface Hold { speaker: string; user: string; volume: number; at: number }

/** Held volumes survive a restart: a room must never be left at 0 by casa. */
export class MusicHolds {
  private db: Database.Database;
  constructor(dataDir: string) {
    this.db = new Database(join(dataDir, 'casa.db'));
    this.db.exec(`CREATE TABLE IF NOT EXISTS music_room_holds (
      speaker TEXT PRIMARY KEY,
      user    TEXT NOT NULL,
      volume  INTEGER NOT NULL,
      at      INTEGER NOT NULL
    )`);
    // The All rooms mix (docs/music-rooms.md "Volume"): each speaker's base level, and each person's gain.
    this.db.exec(`CREATE TABLE IF NOT EXISTS music_volume_base (
      speaker TEXT PRIMARY KEY,
      base    REAL NOT NULL
    )`);
    this.db.exec(`CREATE TABLE IF NOT EXISTS music_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
    this.db.exec(`CREATE TABLE IF NOT EXISTS music_volume_gain (
      user    TEXT PRIMARY KEY,
      gain    REAL NOT NULL,
      last    REAL NOT NULL
    )`);
  }
  bases(): Map<string, number> { return new Map((this.db.prepare('SELECT speaker, base FROM music_volume_base').all() as Array<{ speaker: string; base: number }>).map((r) => [r.speaker, r.base])); }
  setBase(speaker: string, base: number): void { this.db.prepare('INSERT INTO music_volume_base (speaker, base) VALUES (?, ?) ON CONFLICT(speaker) DO UPDATE SET base = excluded.base').run(speaker, base); }
  /** `gain`: the person's All rooms gain now; `last`: the last one above 0 (a room set at gain 0 is placed with it). */
  gain(user: string): { gain: number; last: number } | null { return (this.db.prepare('SELECT gain, last FROM music_volume_gain WHERE user = ?').get(user) as { gain: number; last: number } | undefined) ?? null; }
  setGain(user: string, gain: number): void {
    const last = gain > 0 ? gain : this.gain(user)?.last ?? 1;
    this.db.prepare('INSERT INTO music_volume_gain (user, gain, last) VALUES (?, ?, ?) ON CONFLICT(user) DO UPDATE SET gain = excluded.gain, last = excluded.last').run(user, gain, last);
  }
  all(): Hold[] { return this.db.prepare('SELECT speaker, user, volume, at FROM music_room_holds').all() as Hold[]; }
  of(user: string): Map<string, Hold> { return new Map(this.all().filter((h) => h.user === user).map((h) => [h.speaker, h])); }
  set(h: Hold): void {
    this.db.prepare(`INSERT INTO music_room_holds (speaker, user, volume, at) VALUES (?, ?, ?, ?)
      ON CONFLICT(speaker) DO UPDATE SET user = excluded.user, volume = excluded.volume, at = excluded.at`).run(h.speaker, h.user, h.volume, h.at);
  }
  drop(speaker: string): void { this.db.prepare('DELETE FROM music_room_holds WHERE speaker = ?').run(speaker); }
  users(): string[] { return [...new Set(this.all().map((h) => h.user))]; }
  /** Small facts that outlive a restart: the speaker pipe account, who started the music. */
  meta(key: string): string | null { return (this.db.prepare('SELECT value FROM music_meta WHERE key = ?').get(key) as { value: string } | undefined)?.value ?? null; }
  setMeta(key: string, value: string | null): void {
    if (value === null) this.db.prepare('DELETE FROM music_meta WHERE key = ?').run(key);
    else this.db.prepare('INSERT INTO music_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
  }
}

export interface MusicRoomsDeps {
  zones: MusicZones;
  spotify: RoomsSpotify;
  holds: MusicHolds;
  /** Room preferences (hidden), stored as `room:<id>` in the zone prefs table. */
  prefs: { all(): Map<string, { hidden: boolean }>; set(id: string, p: { hidden: boolean }): unknown };
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** A carrier Spotify lists but cannot reach: tries after the wake, this far apart. */
  rewakeTries?: number;
  rewakeEveryMs?: number;
  /** Volume writes to Alexa: at least this far apart, household-wide (VOLUME_GAP_MS). Tests use 0 or their own clock. */
  volumeGapMs?: number;
  /** Runs `fn` after `ms` (tests drive it with their own clock). */
  later?: (fn: () => void, ms: number) => void;
  /** Another person's pick made playable by the pipe account (src/music-browse.ts). */
  resolve?: PipeResolver;
}

const NOW_TTL_MS = 2_500;
/** How long the speaker pipe account is trusted before casa asks Spotify again. */
const PIPE_TTL_MS = 30_000;
/** How long a pause or play casa just made wins over Spotify's lagging answer. */
const EXPECT_MS = 4_000;
/** The same for music started in, or moved to, a room: Spotify names the old place a little longer. */
const START_MS = 8_000;
/** Music that has not started by START_MS is noticed until this long after it was asked for, and said for PROBLEM_MS. */
const NOTICE_MS = 60_000;
const PROBLEM_MS = 10 * 60_000;
/** A held speaker reporting a volume within this long after casa set it to 0 is HA catching up, not a person. */
const HOLD_SETTLE_MS = 15_000;
/**
 * How long a volume casa just set wins over HA's reading. An Echo reports a
 * new level a second or more late (and the reading in between is the old one),
 * so for this long /state answers with what casa set. After it, a reading
 * within VOLUME_STEP of it counts as the speaker agreeing (an Echo rounds to its
 * own steps of 10 %), and casa keeps answering with the set level until the
 * reading changes again (voice, the Alexa app, another person).
 */
const VOLUME_HOLD_MS = 8_000;
const VOLUME_STEP = 10;
/**
 * Amazon limits how fast an account may change Alexa volumes (live, 2026-12-20:
 * HA's alexa_devices answers volume_set at once and only LOGS Amazon's "429 Too
 * Many Requests" later, so a refused change looks like success; a slider sending
 * 5 levels a second lost almost every one, and the slider then jumped back).
 * So casa sends a speaker only its newest level, and all speakers' levels
 * together, at most once per VOLUME_GAP_MS (HA batches them into one request).
 */
const VOLUME_GAP_MS = 2_000;
/** A level the speaker has not taken when the hold ends is sent again, up to this many sends in all. */
const VOLUME_TRIES = 3;
/** How long after casa's last send a reading that is one of casa's own earlier levels is a lost or late send, not a person. */
const VOLUME_EPISODE_MS = 30_000;
/** How long a room says its volume did not change. */
const VOLUME_FAIL_MS = 30_000;
export const VOLUME_NOT_TAKEN = "The volume didn't change here: too many changes too quickly. Try again in a moment.";
const norm = (s: string) => s.toLowerCase().replace(/[’']/g, '').replace(/\s+/g, ' ').trim();
const clamp = (n: number) => Math.round(Math.min(100, Math.max(0, n)));
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v : null);
/** A speaker with no HA area still gets a room name, never the device's: "Office Echo Dot" → "Office". */
export const roomNameOf = (speaker: string) => speaker.replace(/\b(amazon|echo|dot|show|studio|pop|alexa|spot|plus|speaker)\b/gi, '').replace(/\s+\d+$/, '').replace(/\s+/g, ' ').trim() || 'Room';

/** Room names in words: "Office", "Office and Kitchen", "Office, Kitchen and Bedroom", "Office and 3 more rooms". */
export function joinNames(names: string[]): string {
  if (!names.length) return '';
  if (names.length === 1) return names[0]!;
  if (names.length > 3) return `${names[0]} and ${names.length - 1} more rooms`;
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

export class MusicRooms {
  private nowCache = new Map<string, { at: number; now: any; err: string | null; pending: boolean }>();
  /** Counts changes per account: what was read before a change is not kept, or acted on, after it. */
  private gen = new Map<string, number>();
  /** The last music casa started or moved, until it is seen playing there. */
  private begun = new Map<string, { viewer: string; label: string; device: { id: string; name: string }; at: number; failed: boolean }>();
  /** What casa just told Spotify to do: Spotify's own answer lags a second or two behind a pause or a play. */
  private expect = new Map<string, { playing: boolean; device: { id: string; name: string } | null; until: number }>();
  /** Turned off while paused: the rooms it was in, so play resumes there (holds and all). */
  private parked = new Map<string, { device: string | null; rooms: string[] }>();
  private locks = new Map<string, Promise<unknown>>();
  /**
   * Per speaker: the level casa wants it at, from the first change until HA
   * agrees or casa gives up. Household-wide, like the speakers.
   * `until`: casa's level is the answer until then (Infinity while the send waits
   * its turn); `from`: HA's reading before; `ours`: every level casa sent since
   * (a reading equal to one is a lost or late send, never a person); `tries`:
   * sends of `volume` so far; `wrote`: the last send.
   */
  private volSet = new Map<string, { volume: number; until: number; from: number | null; ours: Set<number>; tries: number; wrote: number }>();
  /** Levels waiting for the next send (newest per speaker), and when the last send went. */
  private volQueue = new Map<string, { entity: string; level: number; what: string }>();
  private volLast = -Infinity;
  private volTimer = false;
  /** Rooms whose new volume was never taken, per speaker: shown as the room's volume_note for VOLUME_FAIL_MS. */
  private volFail = new Map<string, number>();
  private clock: () => number;
  private gap: number;
  private later: (fn: () => void, ms: number) => void;
  constructor(private deps: MusicRoomsDeps) {
    this.clock = deps.now ?? Date.now;
    this.gap = deps.volumeGapMs ?? VOLUME_GAP_MS;
    this.later = deps.later ?? ((fn, ms) => { setTimeout(fn, ms).unref?.(); });
  }

  /** One change at a time per person: two taps in a row must not interleave holds and transfers. */
  private serial<T>(user: string, fn: () => Promise<T>): Promise<T> {
    this.bump(user);
    const prev = this.locks.get(user) ?? Promise.resolve();
    const job = prev.catch(() => undefined).then(fn);
    const tail = job.catch(() => undefined);
    this.locks.set(user, tail);
    void tail.then(() => { if (this.locks.get(user) === tail) this.locks.delete(user); });
    return job;
  }

  private bump(user: string) { this.gen.set(user, (this.gen.get(user) ?? 0) + 1); }

  private pipeCache: { at: number; linked: string; user: string | null; reason: string | null } | null = null;

  /**
   * The SPEAKER PIPE (docs/music-rooms.md "One speaker pipe"): an Echo can be
   * linked to only one Alexa account, so only one Spotify account can play on
   * the speakers: the linked account whose Spotify Connect list shows them.
   * Every room play, control, queue and wake goes through it, whoever asks;
   * nobody else's account ever commands a speaker. Found from the lists (never
   * a name in code) and remembered, since an idle Echo drops off the list.
   */
  async pipe(fresh = false): Promise<{ user: string | null; reason: string | null }> {
    const linked = (this.deps.spotify.linkedUsers?.() ?? []).filter((u) => this.deps.spotify.status(u).linked).sort();
    const c = this.pipeCache;
    if (c && !fresh && c.linked === linked.join() && this.clock() - c.at < PIPE_TTL_MS) return c;
    const kept = this.deps.holds.meta('pipe');
    // How many speakers each account lists; a list that could not be read is unknown, never "none".
    const lists = async (u: string): Promise<{ n: number; err: string | null }> => {
      try {
        const Z = await this.deps.zones.zones(u);
        return Z.spotify.reason ? { n: 0, err: Z.spotify.reason } : { n: [...Z.rooms, ...Z.groups].filter((z) => z.spotify_id).length, err: null };
      } catch (e) { return { n: 0, err: (e as Error)?.message ?? String(e) }; }
    };
    let user: string | null = null;
    let reason: string | null = null;
    if (!linked.length && !kept) reason = 'Nobody has linked Spotify yet, so casa cannot play on the speakers. Link Spotify in Music.';
    else if (linked.length === 1 && (!kept || kept === linked[0])) user = linked[0]!;
    else {
      const seen = await Promise.all(linked.map(lists));
      const best = Math.max(0, ...seen.map((s) => s.n));
      const top = linked.filter((_, i) => best > 0 && seen[i]!.n === best);
      const k = kept ? linked.indexOf(kept) : -1;
      if (k >= 0 && (best === 0 || seen[k]!.err || top.includes(kept!))) user = kept;
      else if (top.length) user = top[0]!;
      else if (kept) reason = `The speakers play on ${personName(kept)}'s Spotify, and that is ${this.deps.spotify.status(kept).link_ended ? 'no longer accepted by Spotify' : 'not linked any more'}. ${personName(kept)} must link Spotify again in Music.`;
      else {
        const i = seen.findIndex((s) => s.err);
        reason = i >= 0 ? `casa can't tell which Spotify plays on the speakers: it could not read the speakers of ${personName(linked[i]!)}'s Spotify (${seen[i]!.err}). Try again in a moment.`
          : 'casa can\'t tell which Spotify plays on the speakers: none of the linked accounts lists them right now. Say "Alexa, play Spotify" in any room once, then try again.';
      }
    }
    if (user && user !== kept) this.deps.holds.setMeta('pipe', user);
    const out = { at: this.clock(), linked: linked.join(), user, reason };
    this.pipeCache = out;
    return out;
  }

  /** The account that plays for `viewer`: the pipe (or, without a household list, the viewer's own). */
  async pipeFor(viewer: string): Promise<string> {
    if (!this.deps.spotify.linkedUsers) return viewer;
    const p = await this.pipe();
    if (p.user) return p.user;
    throw new MusicError(409, 'no_pipe', p.reason ?? 'casa cannot play on the speakers right now.');
  }

  /** For reading: the pipe, else the viewer (the page still shows the rooms). */
  private async who(viewer: string): Promise<string> {
    if (!this.deps.spotify.linkedUsers) return viewer;
    return (await this.pipe()).user ?? viewer;
  }

  private async nowOf(user: string, fresh = false): Promise<{ now: any; err: string | null; pending: boolean }> {
    const c = this.nowCache.get(user);
    if (c && !fresh && this.clock() - c.at < NOW_TTL_MS) return c;
    const gen = this.gen.get(user);
    const st = this.deps.spotify.status(user);
    let out: { at: number; now: any; err: string | null; pending: boolean };
    if (!st.configured || !st.linked) out = { at: this.clock(), now: null, err: st.reason ?? 'Your Spotify is not linked yet.', pending: false };
    else {
      try { out = { at: this.clock(), now: await this.deps.spotify.nowPlaying(user), err: null, pending: false }; }
      catch (e) { out = { at: this.clock(), now: null, err: e instanceof SpotifyError ? e.message : `Spotify could not be asked (${(e as Error)?.message ?? e}).`, pending: false }; }
    }
    const x = this.expect.get(user);
    const n = out.now;
    if (x && this.clock() > x.until) this.expect.delete(user);
    else if (x && !out.err) {
      if (n?.active ? n.playing === x.playing && (!x.device || sameDevice(n.device, x.device)) : !x.device) this.expect.delete(user);
      else out = { ...out, pending: true, now: n?.active ? { ...n, playing: x.playing, device: x.device && !sameDevice(n.device, x.device) ? { ...x.device, type: 'Speaker' } : n.device } : n };
    }
    if (this.gen.get(user) === gen) this.nowCache.set(user, out);
    return out;
  }

  private touch(user: string) { this.bump(user); this.nowCache.delete(user); this.deps.zones.touch(user); }
  private expecting(user: string, playing: boolean, device: { id: string; name: string } | null = null) {
    this.expect.set(user, { playing, device, until: this.clock() + (device ? START_MS : EXPECT_MS) });
  }

  private async ctx(user: string, fresh = false, topo = false): Promise<Ctx> {
    const [zr, np] = await Promise.all([
      this.deps.zones.zones(user, { fresh, topo: topo === true }).then((Z) => ({ Z, err: null as string | null }), (e) => ({ Z: null, err: e instanceof MusicError ? e.message : `casa could not read the rooms (${(e as Error)?.message ?? e}).` })),
      this.nowOf(user, fresh),
    ]);
    const Z = zr.Z;
    const prefs = this.deps.prefs.all();
    const byArea = new Map<string, RoomDef>();
    const speakerRoom = new Map<string, RoomDef>();
    const zones = new Map<string, Zone>();
    for (const z of [...(Z?.rooms ?? []), ...(Z?.groups ?? [])]) zones.set(z.id, z);
    for (const s of Z?.rooms ?? []) {
      const id = s.area?.id ?? `x_${s.id}`;
      let r = byArea.get(id);
      if (!r) {
        r = { id, name: s.area?.name ?? roomNameOf(s.name), floor: s.floor, speakers: [], hidden: prefs.get(`room:${id}`)?.hidden === true };
        byArea.set(id, r);
      }
      r.speakers.push(s.id);
      speakerRoom.set(s.id, r);
    }
    // Rooms in HA's floor order (top floor first), then by name.
    const floorOrder = new Map((Z?.floors ?? []).map((f, i) => [f.id, i]));
    const rooms = [...byArea.values()].sort((a, b) => (floorOrder.get(a.floor?.id ?? '') ?? 1e6) - (floorOrder.get(b.floor?.id ?? '') ?? 1e6) || a.name.localeCompare(b.name));

    const now = np.now;
    const dev = now?.active ? now.device : null;
    let carrier: Zone | null = null;
    if (dev && Z) carrier = [...zones.values()].find((z) => (dev.id && z.spotify_id === dev.id)) ?? [...zones.values()].find((z) => norm(z.name) === norm(String(dev.name ?? ''))) ?? null;
    const carrierSpeakers = !carrier ? [] : carrier.kind === 'room' ? [carrier.id] : carrier.members ?? [];
    return { Z, zoneErr: zr.err, rooms, speakerRoom, zones, now, nowErr: np.err, pending: np.pending, carrier, carrierSpeakers, holds: this.deps.holds.of(user) };
  }

  /**
   * A speaker's volume: casa's level while it is being sent and for
   * VOLUME_HOLD_MS after (HA and the Echo lag), and while HA's reading agrees
   * with it (within VOLUME_STEP: the Echo rounds). A reading that is still the
   * old level, or one of casa's own earlier levels, means the send was lost
   * (Amazon refusing it) or an older one landed late: casa sends its level
   * again, up to VOLUME_TRIES in all, then gives up, says so on the room
   * (volume_note) and shows the real level. Any other reading is a person
   * (voice, the Alexa app): HA wins.
   */
  private speakerVolume(c: Ctx, id: string): number | null {
    const ha = c.zones.get(id)?.volume ?? null;
    const x = this.volSet.get(id);
    if (!x) return ha;
    const now = this.clock();
    if (now < x.until) return x.volume;
    if (ha === null) { this.volSet.delete(id); return null; }
    if (Math.abs(ha - x.volume) < VOLUME_STEP) { this.volFail.delete(id); return x.volume; }
    const lost = (ha === x.from || x.ours.has(ha)) && now - x.wrote < VOLUME_EPISODE_MS;
    if (lost && x.tries < VOLUME_TRIES) {
      this.queueVolume(c, id, x.volume, c.speakerRoom.get(id)?.name ?? 'a room', false);
      void this.kickVolumes()?.catch(() => undefined);
      return x.volume;
    }
    this.volSet.delete(id);
    if (lost) this.volFail.set(id, now);
    return ha;
  }

  /**
   * Queue a speaker's new level (only the newest per speaker is sent). `fresh`:
   * a person's change, which gets its own VOLUME_TRIES; false for casa's resend.
   */
  private queueVolume(c: Ctx, id: string, v: number, what: string, fresh = true): void {
    const z = c.zones.get(id);
    if (!z) throw new MusicError(409, 'no_such_room', `casa no longer sees a speaker in ${what}. Refresh.`);
    const level = clamp(v);
    const x = this.volSet.get(id);
    // Still within an earlier change (sending, or waiting for HA): keep its old reading and casa's levels.
    const cont = x && (x.until === Infinity || this.clock() - x.wrote < VOLUME_EPISODE_MS);
    this.volSet.set(id, {
      volume: level, until: Infinity,
      from: cont ? x!.from : z.volume, ours: cont ? x!.ours : new Set(),
      tries: fresh || !x ? 0 : x.tries, wrote: cont ? x!.wrote : this.clock(),
    });
    if (fresh) this.volFail.delete(id);
    this.volQueue.set(id, { entity: z.entity_id, level, what });
  }

  /**
   * Send what is queued, all together, if the last send was at least the gap
   * ago; else once the gap has passed. Answers each failed speaker's error when
   * it sent now, or null when the send waits its turn (its failure then shows
   * on the room instead).
   */
  private kickVolumes(): Promise<Map<string, unknown>> | null {
    if (!this.volQueue.size || this.volTimer) return null;
    const wait = this.volLast + this.gap - this.clock();
    if (wait > 0) {
      this.volTimer = true;
      this.later(() => { this.volTimer = false; void this.flushVolumes(true).catch(() => undefined); }, wait);
      return null;
    }
    return this.flushVolumes(false);
  }

  private async flushVolumes(deferred: boolean): Promise<Map<string, unknown>> {
    const batch = [...this.volQueue];
    this.volQueue.clear();
    const sent = this.volLast = this.clock();
    const failed = new Map<string, unknown>();
    await Promise.all(batch.map(async ([id, q]) => {
      try {
        await this.deps.zones.service('volume_set', { entity_id: q.entity, volume_level: q.level / 100 }, `set the volume in ${q.what}`);
        const x = this.volSet.get(id);
        if (!x) return;
        // Timed from the send, not from HA's answer: the hold is how long the Echo may lag the send.
        x.ours.add(q.level); x.wrote = sent;
        if (x.volume === q.level) { x.tries += 1; if (!this.volQueue.has(id)) x.until = sent + VOLUME_HOLD_MS; }
      } catch (e) {
        failed.set(id, e);
        if (this.volSet.get(id)?.volume === q.level && !this.volQueue.has(id)) this.volSet.delete(id); // refused: the page goes back to what the speaker really says
        if (deferred) this.volFail.set(id, this.clock());
      }
    }));
    // Whatever came in while this was sending waits for the next turn.
    if (this.volQueue.size) void this.kickVolumes()?.catch(() => undefined);
    return failed;
  }

  /** A room's volume_note: its speakers' last change was never taken (recently). */
  private volumeNote(speakers: string[]): string | null {
    const now = this.clock();
    return speakers.some((s) => { const t = this.volFail.get(s); return t !== undefined && now - t < VOLUME_FAIL_MS; }) ? VOLUME_NOT_TAKEN : null;
  }

  /** Set a speaker's volume now (quiet holds and their release: order matters there), then hold it like any other. */
  private async setSpeakerVolume(c: Ctx, id: string, v: number, what: string): Promise<void> {
    this.queueVolume(c, id, v, what);
    const x = this.volSet.get(id)!;
    const q = this.volQueue.get(id)!;
    this.volQueue.delete(id);
    const prev = this.volLast;
    this.volLast = this.clock();
    try {
      await this.deps.zones.service('volume_set', { entity_id: q.entity, volume_level: q.level / 100 }, `set the volume in ${what}`);
    } catch (e) { this.volSet.delete(id); this.volLast = prev; throw e; } // refused: the page goes back to what the speaker really says
    x.ours.add(q.level); x.tries += 1; x.wrote = this.clock(); x.until = this.clock() + VOLUME_HOLD_MS;
  }

  /** Put a held speaker back to its own volume and forget the hold. */
  private async release(c: Ctx, h: Hold): Promise<void> {
    const room = c.speakerRoom.get(h.speaker)?.name ?? 'a room';
    await this.setSpeakerVolume(c, h.speaker, h.volume, room);
    this.deps.holds.drop(h.speaker);
    c.holds.delete(h.speaker);
  }

  /**
   * Holds that are no longer needed go back: the person's Spotify is not on a
   * carrier holding them (stopped, moved, or another app took over), or a person
   * turned the speaker up by voice. Never acts when Spotify or HA could not be
   * read (it would be acting on bad data); it tries again next time.
   */
  private async settle(user: string, c: Ctx): Promise<string[]> {
    if (!c.holds.size || !c.Z || c.pending) return [];
    // An account that is no longer linked can never be read again: Home Assistant says when its speakers fell silent.
    const gone = !this.deps.spotify.status(user).linked;
    if (c.nowErr && !gone) return [];
    const failed: string[] = [];
    const inCarrier = new Set(c.now?.active ? c.carrierSpeakers : []);
    for (const h of [...c.holds.values()]) {
      const vol = this.speakerVolume(c, h.speaker);
      const byVoice = vol !== null && vol > 0 && this.clock() - h.at > HOLD_SETTLE_MS;
      if (byVoice) { this.deps.holds.drop(h.speaker); c.holds.delete(h.speaker); continue; }
      if (gone ? c.zones.get(h.speaker)?.state === 'playing' : inCarrier.has(h.speaker) || this.parked.has(user)) continue;
      try { await this.release(c, h); } catch { failed.push(c.speakerRoom.get(h.speaker)?.name ?? h.speaker); }
    }
    return failed;
  }

  /** Every minute from server.ts: put back holds of anyone whose music stopped while no page was open. */
  async reconcile(): Promise<void> {
    for (const user of this.deps.holds.users()) {
      try { await this.serial(user, async () => this.settle(user, await this.ctx(user, true))); } catch { /* next minute */ }
    }
  }

  private label(c: Ctx, ids: string[]): string {
    const vis = c.rooms.filter((r) => !r.hidden).map((r) => r.id);
    const set = new Set(ids);
    if (vis.length > 1 && vis.every((id) => set.has(id)) && ids.length === vis.length) return 'Everywhere';
    for (const f of this.floorsOf(c)) if (f.rooms.length > 1 && f.rooms.length === ids.length && f.rooms.every((id) => set.has(id))) return f.name;
    return joinNames(ids.map((id) => c.rooms.find((r) => r.id === id)?.name ?? id));
  }

  private floorsOf(c: Ctx): Array<{ id: string; name: string; rooms: string[] }> {
    const out: Array<{ id: string; name: string; rooms: string[] }> = [];
    for (const f of c.Z?.floors ?? []) {
      const rooms = c.rooms.filter((r) => r.floor?.id === f.id && !r.hidden).map((r) => r.id);
      if (rooms.length) out.push({ id: f.id, name: f.name, rooms });
    }
    const loose = c.rooms.filter((r) => !r.floor && !r.hidden).map((r) => r.id);
    if (loose.length) out.push({ id: '_other', name: out.length ? 'Other rooms' : 'Rooms', rooms: loose });
    return out;
  }

  /** Which rooms this person's music is in right now (held speakers excluded; parked = none). */
  private onRooms(c: Ctx, user: string): string[] {
    if (!c.now?.active || !c.carrier || !c.now.item) return [];
    const pk = this.parked.get(user);
    if (pk && !c.now.playing && (pk.device === null || pk.device === c.now.device?.id)) return [];
    const ids = new Set<string>();
    for (const s of c.carrierSpeakers) if (!c.holds.has(s)) { const r = c.speakerRoom.get(s); if (r) ids.add(r.id); }
    return c.rooms.filter((r) => ids.has(r.id)).map((r) => r.id);
  }

  /** `fresh`: ask Spotify now; `topo`: also re-read HA's rooms and groups (the page's Refresh). */
  async state(viewer: string, opts: { fresh?: boolean; topo?: boolean } = {}): Promise<MusicState> { return this.view(viewer, opts, false); }

  /** `inside`: called by the change that holds the lock. A plain read never touches holds while a change runs, or with what it read before one. */
  private async view(viewer: string, opts: { fresh?: boolean; topo?: boolean }, inside: boolean): Promise<MusicState> {
    // Everyone sees the same thing: what the speaker pipe plays (docs/music-rooms.md "One speaker pipe").
    const pipe = this.deps.spotify.linkedUsers ? await this.pipe() : { user: viewer, reason: null };
    const user = pipe.user ?? viewer;
    const gen = this.gen.get(user);
    const c = await this.ctx(user, opts.fresh, opts.topo);
    // No account plays the speakers: say why, never show the viewer's own listening as the house's.
    if (!pipe.user) Object.assign(c, { now: null, nowErr: pipe.reason, carrier: null, carrierSpeakers: [] });
    const current = inside || (!this.locks.has(user) && this.gen.get(user) === gen);
    const failed = !current ? [] : inside || !c.holds.size ? await this.settle(user, c) : await this.serial(user, () => this.settle(user, c));
    if (current && !c.pending && c.now?.playing && this.parked.has(user)) this.parked.delete(user);
    const problem = pipe.user ? this.problemOf(user, c, viewer) : null;
    // The viewer's own link: it decides Change music (browse) and Link Spotify, not what they can control.
    const st = this.deps.spotify.status(viewer);
    const on = new Set(this.onRooms(c, user));
    const n = c.now;
    const elsewhere = n?.active && n.item && !c.carrier ? (n.device?.type === 'Smartphone' ? 'on a phone' : n.device?.type === 'Computer' ? 'on a computer' : n.device?.type === 'Tablet' ? 'on a tablet' : c.zoneErr ? 'somewhere casa can\'t see right now' : 'outside the rooms casa knows') : null;
    const onDefs = c.rooms.filter((r) => on.has(r.id));
    const mixed = this.mixRooms(c, onDefs.map((r) => r.id));
    const live = mixed.map((r, i) => [onDefs[i]!.id, r] as const).filter(([, r]) => r.length);
    const bal = new Map(live.length ? this.mixOf(c, user, live.map(([, r]) => r)).balance.map((b, i) => [live[i]![0], b]) : []);
    const rooms: RoomView[] = c.rooms.map((r) => {
      const sz = r.speakers.map((s) => c.zones.get(s)!).filter(Boolean);
      const held = r.speakers.filter((s) => c.holds.has(s));
      const vols = r.speakers.map((s) => c.holds.get(s)?.volume ?? this.speakerVolume(c, s)).filter((v): v is number => v !== null);
      const unavailable = sz.every((z) => z.state === 'unavailable' || z.online === false);
      const otherZ = !on.has(r.id) ? sz.find((z) => !held.includes(z.id) && (z.state === 'playing') && !(c.carrierSpeakers.includes(z.id) && n?.active)) : null;
      const status: RoomStatus = on.has(r.id) ? (n?.playing ? 'playing' : 'paused') : unavailable ? 'unavailable' : otherZ ? 'other' : 'off';
      const can_play = !unavailable && this.coverable(c, r.speakers);
      return {
        id: r.id, name: r.name, floor: r.floor?.id ?? null, status, on: on.has(r.id),
        other: otherZ ? { title: otherZ.title, artist: otherZ.artist } : null,
        volume: vols.length ? clamp(vols.reduce((a, b) => a + b, 0) / vols.length) : null,
        balance: bal.has(r.id) ? Math.round(bal.get(r.id)! * 1000) / 1000 : null,
        can_play,
        note: unavailable ? 'Offline' : can_play ? null : `${r.name} can't play Spotify right now.`,
        volume_note: this.volumeNote(r.speakers),
        hidden: r.hidden,
      };
    });
    const floors = this.floorsOf(c);
    const vis = c.rooms.filter((r) => !r.hidden).map((r) => r.id);
    const chips = [
      ...(vis.length > 1 && floors.filter((f) => f.id !== '_other').length > 1 ? [{ id: 'everywhere', name: 'Everywhere', rooms: vis }] : []),
      ...floors.filter((f) => f.id !== '_other' && f.rooms.length > 0).map((f) => ({ id: f.id, name: f.name, rooms: f.rooms })),
    ];
    const onIds = [...on];
    const via = !onIds.length || !c.carrier ? null : {
      kind: (c.carrier.kind === 'room' ? 'room' : c.carrierSpeakers.some((s) => c.holds.has(s)) ? 'group_quiet' : 'group') as 'room' | 'group' | 'group_quiet',
      quiet: [...new Set(c.carrierSpeakers.filter((s) => c.holds.has(s)).map((s) => c.speakerRoom.get(s)?.id).filter((x): x is string => !!x))],
    };
    const item = n?.item ?? null;
    return {
      spotify: { configured: st.configured, linked: st.linked, reason: st.reason, account: st.account ?? null, missing_scopes: st.missing_scopes ?? [] },
      now: n?.active && item ? {
        playing: n.playing === true, title: str(item.name), artist: str(item.artist) ?? str(String(item.subtitle ?? '').split(' · ')[0]), album: str(item.album),
        art: str(item.image), uri: str(item.uri), duration_ms: typeof item.duration_ms === 'number' ? item.duration_ms : null,
        progress_ms: typeof n.progress_ms === 'number' ? n.progress_ms : null, shuffle: n.shuffle === true, repeat: String(n.repeat ?? 'off'), disallows: Array.isArray(n.disallows) ? n.disallows : [],
        rooms: onIds, label: onIds.length ? this.label(c, onIds) : elsewhere ? `Playing ${elsewhere}` : 'Not playing in any room', elsewhere,
      } : null,
      idle_reason: c.nowErr ? whose(c.nowErr, user, viewer) : n?.active && item ? null : 'Nothing playing. Pick music and rooms.',
      rooms, floors, chips,
      rooms_reason: c.zoneErr ?? (failed.length ? `casa could not put ${joinNames(failed)} back to its own volume; it will try again.` : null),
      via,
      updated_at: new Date(this.clock()).toISOString(),
      started_by: n?.active && item && c.carrier ? this.startedBy(viewer, n) : null,
      problem,
    };
  }

  /** Who started the music through casa, in the viewer's words ("you", "Vida"); null when something else plays by now (voice, a phone). */
  private startedBy(viewer: string, now: any): string | null {
    try {
      const s = JSON.parse(this.deps.holds.meta('started') ?? 'null') as { user?: string; at?: number; context_uri?: string | null } | null;
      if (typeof s?.user !== 'string' || !s.user) return null;
      const id = (u: unknown) => String(u ?? '').split(':').pop();
      if (s.context_uri !== undefined && now.context_uri !== undefined && this.clock() - (s.at ?? 0) > START_MS && id(now.context_uri) !== id(s.context_uri)) return null;
      return s.user === viewer ? 'you' : personName(s.user);
    } catch { return null; }
  }

  /** Spotify said yes to music in a room; is it there? Judged only on a real answer from Spotify, once it had time to start. */
  private problemOf(user: string, c: Ctx, viewer: string): Problem | null {
    const b = this.begun.get(user);
    if (!b || c.nowErr || c.pending) return null;
    const age = this.clock() - b.at;
    const n = c.now;
    if ((n?.active && n.playing && sameDevice(n.device, b.device)) || age > (b.failed ? PROBLEM_MS : NOTICE_MS)) { this.begun.delete(user); return null; }
    if (age < START_MS) return null;
    b.failed = true;
    const rooms = n?.active && n.playing ? this.onRooms(c, user) : [];
    const instead = !(n?.active && n.playing) ? '' : rooms.length ? ` The music is in ${this.label(c, rooms)} instead.` : ' The music plays outside the rooms instead.';
    return this.problem({ what: 'play', viewer: b.viewer, user, c, where: b.label }, `Spotify accepted the music, but it is not playing in ${b.label}.${instead} Try again, or say "Alexa, play Spotify" there once.`, viewer);
  }

  /** The reason plus what failed, which room, whose Spotify and who asked, in `reader`'s words. */
  private problem(d: Doing, reason: string, reader = d.viewer): Problem {
    const account = d.user ? (d.user === reader ? 'your Spotify' : `${personName(d.user)}'s Spotify`) : null;
    return {
      reason, what: d.what, room: d.where, account: d.user ? personName(d.user) : null, by: personName(d.viewer),
      detail: `Tried to ${d.what}${d.where ? ` · ${d.where}` : ''}${account ? ` · on ${account}` : ''} · asked by ${d.viewer === reader ? 'you' : personName(d.viewer)}`,
    };
  }

  /**
   * One person's change, alone (serial) on the speaker pipe. Whatever goes wrong
   * comes back as a MusicError in room words that also says what failed, which
   * room, whose Spotify and who asked. `before` runs ahead of the lock.
   */
  private async doing(viewer: string, what: string, fn: (d: Doing & { user: string }) => Promise<MusicState>, before?: (d: Doing & { user: string }) => Promise<void>, volume = false): Promise<MusicState> {
    const d: Doing = { what, viewer, user: null, c: null, where: null };
    try {
      const user = volume ? await this.who(viewer) : await this.pipeFor(viewer);
      d.user = user;
      await before?.(d as Doing & { user: string });
      return await this.serial(user, async () => {
        try { return await fn(d as Doing & { user: string }); } catch (e) { this.touch(user); throw e; }
      });
    } catch (e) {
      if (d.user && !d.c) d.c = await this.ctx(d.user).catch(() => null);
      const m = this.roomly(d, e);
      if (!m) throw e; // a fault in casa itself: the route says so
      if (!d.where && d.c) { const on = this.onRooms(d.c, d.user!); if (on.length) d.where = this.label(d.c, on); }
      const { reason, ...rest } = this.problem(d, m.message);
      throw new MusicError(m.status, m.code, reason, { ...m.extra, ...rest });
    }
  }

  /** Is there any Connect device (now, or after a wake) whose speakers include all of these? */
  private coverable(c: Ctx, speakers: string[]): boolean {
    return [...c.zones.values()].some((z) => (z.spotify_id || z.can_wake) && speakersOf(z).length > 0 && speakers.every((s) => speakersOf(z).includes(s)));
  }

  /**
   * The carrier for a set of speakers: the usable Connect device covering them
   * with the fewest extra speakers (0 = exact: the room itself, a floor, a group);
   * already listed beats needing a wake; the current carrier wins a tie.
   */
  plan(c: Ctx, want: string[]): { zone: Zone; quiet: string[] } {
    const W = new Set(want);
    const cands = [...c.zones.values()].filter((z) => speakersOf(z).length && want.every((s) => speakersOf(z).includes(s)));
    const usable = cands.filter((z) => (z.spotify_id || z.can_wake) && speakersOf(z).filter((s) => !W.has(s)).every((s) => this.speakerVolume(c, s) !== null || c.holds.has(s)));
    const names = (ids: string[]) => joinNames([...new Set(ids.map((s) => c.speakerRoom.get(s)?.name ?? 'a room'))]);
    if (!usable.length) {
      if (!cands.length) {
        throw new MusicError(409, 'no_way', c.Z?.members_reason
          ? `${names(want)} can't play together: casa can't see which rooms are grouped (Home Assistant shows that only to an admin). One room at a time still works.`
          : `${names(want)} can't play together yet: no speaker group covers them. Devon can add one in the Alexa app (docs/music-rooms.md).`);
      }
      const off = want.filter((s) => { const z = c.zones.get(s); return z && (z.state === 'unavailable' || z.online === false); });
      throw new MusicError(409, 'cannot_play_here', off.length ? `${names(off)} ${off.length === 1 ? 'is' : 'are'} offline, so casa can't play there.` : `${names(want)} can't play Spotify right now. Try one room, or try again in a minute.`);
    }
    const score = (z: Zone): [number, number, number] => [speakersOf(z).length - want.length, z.spotify_id ? 0 : 1, z.id === c.carrier?.id ? 0 : 1];
    usable.sort((a, b) => { const x = score(a), y = score(b); return x[0] - y[0] || x[1] - y[1] || x[2] - y[2] || a.id.localeCompare(b.id); });
    const zone = usable[0]!;
    return { zone, quiet: speakersOf(zone).filter((s) => !W.has(s)) };
  }

  /** Errors in room words: never a speaker, group or Spotify device name. Null: not an error casa knows. */
  private roomly(d: Doing, e: unknown): MusicError | null {
    const c = d.c;
    const names: Array<[string, string]> = [];
    for (const z of c?.zones.values() ?? []) {
      const lbl = z.kind === 'room' ? (c!.speakerRoom.get(z.id)?.name ?? 'a room') : this.label(c!, [...new Set(speakersOf(z).map((s) => c!.speakerRoom.get(s)?.id).filter((x): x is string => !!x))]) || 'those rooms';
      names.push([z.name, lbl]);
    }
    names.sort((a, b) => b[0].length - a[0].length);
    const clean = (m: string) => {
      let out = m;
      for (const [n, l] of names) out = out.split(n).join(l);
      return whose(out.replace(/\bthrough Alexa\b/g, '').replace(/ {2,}/g, ' '), d.user ?? d.viewer, d.viewer);
    };
    if (e instanceof MusicError) {
      if (e.code === 'wake_failed') {
        const stuck = /could not pause/.test(e.message) ? ' casa could not stop the wake-up sound there, so something may still be playing.' : '';
        const cause = typeof e.extra.cause === 'string' ? ` Spotify could not be asked: ${clean(e.extra.cause)}` : '';
        return new MusicError(409, 'wake_failed', `${d.where ?? 'That room'} didn't wake up for Spotify in time, so nothing was played.${cause} Try again in a moment.${stuck}`);
      }
      return new MusicError(e.status, e.code, clean(e.message));
    }
    if (e instanceof SpotifyError) {
      if (e.code === 'no_active_device') return new MusicError(409, 'nothing_playing', 'Nothing is playing on Spotify right now. Pick music and rooms.');
      if (e.code === 'device_not_found') return new MusicError(409, 'device_not_found', `Spotify lost ${d.where ?? 'the room'} (it may have gone to sleep). Try again.`);
      if (e.code === 'spotify_not_found') return new MusicError(404, 'spotify_not_found', 'Spotify could not find that music (it may have been removed, or be private). Pick something else.');
      return new MusicError(e.status, e.code, clean(e.message));
    }
    // BrowseError from making someone's pick playable.
    const x = e as { status?: unknown; code?: unknown; message?: unknown; toJSON?: unknown } | null;
    if (typeof x?.status === 'number' && typeof x.toJSON === 'function') return new MusicError(x.status, String(x.code), clean(String(x.message)));
    return null;
  }

  /** Make the music play in exactly these rooms (empty: off). With `music`, start that; else keep what plays. */
  async setRooms(viewer: string, roomIds: string[], o: { music?: PlayMusic } = {}): Promise<MusicState> {
    return this.doing(viewer, o.music ? 'play' : roomIds.length ? 'change the rooms' : 'turn the music off', (d) => this.change(d, roomIds, o.music));
  }

  /** setRooms, inside the lock. */
  private async change(d: Doing & { user: string }, roomIds: string[], music?: PlayMusic): Promise<MusicState> {
    const { user, viewer } = d;
    const c = d.c = await this.ctx(user, true);
    if (!c.Z) throw new MusicError(502, 'rooms_unavailable', c.zoneErr ?? 'casa could not read the rooms.');
    const want = [...new Set(roomIds)];
    for (const id of want) if (!c.rooms.some((r) => r.id === id)) throw new MusicError(404, 'no_such_room', `casa does not know a room "${id}". Refresh.`);
    if (want.length) d.where = this.label(c, want);
    if (want.length) await this.apply(d, c, want, music);
    else await this.off(user, c);
    this.touch(user);
    return this.view(viewer, { fresh: true }, true);
  }

  private async off(user: string, c: Ctx): Promise<void> {
    if (c.nowErr) throw new MusicError(502, 'spotify_unreadable', `casa could not see what plays, so it did not turn anything off. ${c.nowErr}`);
    this.begun.delete(user);
    const dev = c.now?.active ? c.now.device?.id ?? null : null;
    const onBefore = this.onRooms(c, user);
    // Only the rooms: someone listening on their phone goes on listening.
    if (c.now?.playing && c.carrier) { await this.deps.spotify.command(user, 'pause', dev ?? undefined); this.expecting(user, false); }
    if (onBefore.length) this.parked.set(user, { device: dev, rooms: onBefore });
    const failed: string[] = [];
    for (const h of [...c.holds.values()]) { try { await this.release(c, h); } catch { failed.push(c.speakerRoom.get(h.speaker)?.name ?? 'a room'); } }
    if (failed.length) throw new MusicError(502, 'ha_refused', `The music is off, but casa could not put ${joinNames(failed)} back to its own volume. It will try again.`);
  }

  private async apply({ user, viewer }: Doing & { user: string }, c: Ctx, want: string[], music?: PlayMusic): Promise<void> {
    if (!music && c.nowErr) throw new MusicError(502, 'spotify_unreadable', `casa could not see what plays, so it changed nothing. ${c.nowErr}`);
    // Without new music there must be something to move: what plays (rooms, a phone), or what was turned off here.
    if (!music && !c.now?.item && !this.parked.has(user)) throw new MusicError(409, 'nothing_playing', 'Nothing is playing yet. Pick music to start.');
    const speakers = want.flatMap((id) => c.rooms.find((r) => r.id === id)!.speakers);
    const usable = speakers.filter((s) => { const z = c.zones.get(s); return z && z.state !== 'unavailable' && z.online !== false; });
    if (!usable.length) throw new MusicError(409, 'cannot_play_here', `${this.label(c, want)} ${want.length === 1 ? 'is' : 'are'} offline, so casa can't play there.`);
    const { zone, quiet } = this.plan(c, usable);
    const label = this.label(c, want);
    const added: Hold[] = [];
    let woke = false;
    let device: string;
    const gone = (e: unknown) => e instanceof SpotifyError && (e.code === 'device_not_found' || (!music && e.code === 'spotify_not_found'));
    try {
      // 1. Quiet the extra speakers BEFORE anything plays there.
      for (const s of quiet) {
        if (c.holds.has(s)) continue;
        const v = this.speakerVolume(c, s);
        if (v === null) throw new MusicError(409, 'cannot_hold', `casa can't read the volume in ${c.speakerRoom.get(s)?.name ?? 'a room'}, so it can't keep it quiet. Try other rooms.`);
        const h: Hold = { speaker: s, user, volume: v, at: this.clock() };
        this.deps.holds.set(h);
        c.holds.set(s, h);
        added.push(h);
        await this.setSpeakerVolume(c, s, 0, c.speakerRoom.get(s)?.name ?? 'a room');
      }
      // 2. Rooms joining that were held quiet get their own volume back.
      for (const s of speakers) { const h = c.holds.get(s); if (h) await this.release(c, h); }
      // 3. The carrier must be on Spotify's list: wake it if it dropped off.
      if (zone.spotify_id) device = zone.spotify_id;
      else { device = (await this.deps.zones.wakeOnce(user, zone, c.Z!)).id; woke = true; }
      // 4. Play, move, or resume.
      const curDev = c.now?.active ? c.now.device?.id ?? null : null;
      const go = async (id: string) => {
        if (music) await this.deps.spotify.play(user, { device_id: id, ...music });
        else if (curDev !== id) await this.deps.spotify.transfer(user, id, true);
        else if (!c.now?.playing) await this.deps.spotify.play(user, { device_id: id });
      };
      let stirred = woke;
      try { await go(device); } catch (e) {
        if (!gone(e)) throw e;
        device = await this.rewake(user, zone, label, device, go, gone);
        stirred = true;
      }
      if (stirred && !music) await this.sameMusic(user, c, device);
    } catch (e) {
      // Nothing half done: a wake nobody hears music from is paused, rooms just made quiet get their volume back.
      if (woke) await this.deps.zones.unwake(zone, c.Z!);
      // No answer to the play itself: it may be playing. The holds stay until Spotify says (settle).
      const unsure = !woke && e instanceof SpotifyError && e.code === 'spotify_unreachable';
      if (!unsure) for (const h of added) await this.release(c, h).catch(() => undefined);
      throw e;
    }
    const to = { id: device, name: zone.name };
    this.expecting(user, true, to);
    this.begun.set(user, { viewer, label, device: to, at: this.clock(), failed: false });
    this.parked.delete(user);
    if (music) this.deps.holds.setMeta('started', JSON.stringify({ user: viewer, at: this.clock(), context_uri: music.context_uri ?? null }));
    // 5. Speakers held for another carrier (now silent: Spotify left it) go back.
    const keep = new Set(quiet);
    const failed: string[] = [];
    for (const h of [...c.holds.values()]) if (!keep.has(h.speaker)) { try { await this.release(c, h); } catch { failed.push(c.speakerRoom.get(h.speaker)?.name ?? 'a room'); } }
    if (failed.length) throw new MusicError(502, 'ha_refused', `Playing in ${label}, but casa could not put ${joinNames(failed)} back to its own volume. It will try again.`);
  }

  /**
   * Waking a room is "Alexa, play Spotify", which may start other music on the
   * same account. When only the rooms were changed, the music from before comes back.
   */
  private async sameMusic(user: string, c: Ctx, device: string): Promise<void> {
    const was = c.now?.item?.uri;
    if (typeof was !== 'string') return;
    const n = await this.deps.spotify.nowPlaying(user).catch(() => null);
    if (!n?.item?.uri || n.item.uri === was) return;
    const ctx = c.now.context_uri;
    await this.deps.spotify.play(user, {
      device_id: device, ...(typeof ctx === 'string' && /:(album|playlist):/.test(ctx) ? { context_uri: ctx, offset_uri: was } : { uris: [was] }),
      ...(typeof c.now.progress_ms === 'number' ? { position_ms: c.now.progress_ms } : {}),
    });
  }

  /**
   * Spotify still lists the carrier but cannot reach it (an Echo that went to
   * sleep stays on the list for a while). Wake it through Alexa, then try again
   * a few times, picking up a new id if Spotify gives it one. Still unreachable:
   * the wake is paused again and the reason says which room.
   */
  private async rewake(user: string, zone: Zone, label: string, device: string, go: (id: string) => Promise<void>, gone: (e: unknown) => boolean): Promise<string> {
    const sleep = this.deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    const tries = this.deps.rewakeTries ?? 4;
    const every = this.deps.rewakeEveryMs ?? 2_500;
    await this.deps.zones.service('play_media', { entity_id: zone.entity_id, media_content_id: WAKE_PHRASE, media_content_type: 'SPOTIFY' }, `wake ${label} for Spotify`);
    let id = device;
    let last: unknown = null;
    for (let i = 0; i < tries; i++) {
      await sleep(every);
      if (this.deps.spotify.devices) {
        try {
          const hit = (await this.deps.spotify.devices(user)).find((d) => d.id && !d.restricted && norm(d.name) === norm(zone.name));
          if (hit?.id) id = hit.id;
        } catch { /* the play below says what is wrong */ }
      }
      try { await go(id); return id; } catch (e) {
        last = e;
        if (!gone(e)) break;
      }
    }
    await this.deps.zones.service('media_pause', { entity_id: zone.entity_id }, `pause the wake in ${label}`).catch(() => undefined);
    if (!gone(last)) throw last;
    throw new MusicError(409, 'wake_failed', `casa woke ${label} through Alexa, but Spotify still could not reach it after ${Math.round((tries * every) / 1000)} seconds, so nothing was played there. Try again, or say "Alexa, play Spotify" in ${label}.`);
  }

  async roomOn(viewer: string, id: string): Promise<MusicState> {
    // The rooms on now are read inside the lock: a second quick tap adds to the first.
    return this.doing(viewer, 'turn on the music', async (d) => {
      const c = d.c = await this.ctx(d.user, true);
      d.where = c.rooms.find((r) => r.id === id)?.name ?? null;
      const cur = this.onRooms(c, d.user);
      const pk = this.parked.get(d.user);
      return this.change(d, [...cur.length ? cur : pk && !c.now?.playing ? pk.rooms : [], id]);
    });
  }

  async roomOff(viewer: string, id: string): Promise<MusicState> {
    return this.doing(viewer, 'turn off the music', async (d) => {
      const s0 = await this.view(viewer, { fresh: true }, true);
      const r = s0.rooms.find((x) => x.id === id);
      if (!r) throw new MusicError(404, 'no_such_room', `casa does not know a room "${id}". Refresh.`);
      d.where = r.name;
      if (r.status !== 'other') return this.change(d, s0.rooms.filter((x) => x.on && x.id !== id).map((x) => x.id));
      // Something else plays there (Alexa by voice, another person's Spotify): stop just that room.
      const c = d.c = await this.ctx(d.user, true);
      const def = c.rooms.find((x) => x.id === id)!;
      for (const s of def.speakers) if (c.zones.get(s)?.state === 'playing') await this.deps.zones.service('media_pause', { entity_id: c.zones.get(s)!.entity_id }, `stop the music in ${def.name}`);
      this.touch(d.user);
      return this.view(viewer, { fresh: true }, true);
    });
  }

  /** Start new music in these rooms (default: where it plays now, else where it was turned off). */
  async play(viewer: string, music: PlayMusic, rooms?: string[]): Promise<MusicState> {
    let note: string | null = null;
    const st = await this.doing(viewer, 'play', async (d) => {
      let target = rooms;
      if (!target?.length) {
        const c = d.c = await this.ctx(d.user, true);
        target = this.onRooms(c, d.user);
        if (!target.length) target = this.parked.get(d.user)?.rooms ?? [];
        if (!target.length && c.nowErr) throw new MusicError(502, 'spotify_unreadable', `casa could not see where the music plays: ${c.nowErr} Pick the rooms to play in.`);
      }
      if (!target.length) throw new MusicError(409, 'pick_rooms', 'Pick one or more rooms first.');
      return this.change(d, target, music);
    }, async (d) => {
      // Someone else's pick: make it playable by the pipe account (their private playlists become songs).
      if (d.user !== viewer && this.deps.resolve) ({ music, note } = await this.deps.resolve(viewer, d.user, music));
    });
    return note ? { ...st, note } : st;
  }

  async player(viewer: string, what: 'pause' | 'resume' | 'next' | 'previous'): Promise<MusicState> {
    return this.doing(viewer, { pause: 'pause', resume: 'play', next: 'skip to the next song', previous: 'go back a song' }[what], async (d) => {
      const { user } = d;
      const c = d.c = await this.ctx(user, true);
      if (what === 'resume') {
        const pk = this.parked.get(user);
        if (pk && !c.now?.playing) return this.change(d, pk.rooms);
        if (c.nowErr) throw new MusicError(502, 'spotify_unreadable', `casa could not see what to play on. ${c.nowErr}`);
        if (!c.now?.active || !c.now.item) throw new MusicError(409, 'nothing_playing', 'Nothing to resume. Pick music and rooms.');
        await this.deps.spotify.play(user, { device_id: c.now.device?.id ?? undefined });
      } else await this.deps.spotify.command(user, what);
      if (what === 'pause') this.begun.delete(user);
      if (what === 'pause' || what === 'resume') this.expecting(user, what === 'resume');
      this.touch(user);
      return this.view(viewer, { fresh: true }, true);
    });
  }

  async seek(viewer: string, ms: number): Promise<MusicState> { return this.simple(viewer, 'move within the song', (u) => this.deps.spotify.seek(u, ms)); }
  async shuffle(viewer: string, on: boolean): Promise<MusicState> { return this.simple(viewer, `turn shuffle ${on ? 'on' : 'off'}`, (u) => this.deps.spotify.shuffle(u, on)); }
  async repeat(viewer: string, mode: 'off' | 'context' | 'track'): Promise<MusicState> { return this.simple(viewer, 'change repeat', (u) => this.deps.spotify.repeat(u, mode)); }
  private async simple(viewer: string, what: string, fn: (user: string) => Promise<void>): Promise<MusicState> {
    return this.doing(viewer, what, async ({ user }) => {
      await fn(user);
      this.touch(user);
      return this.view(viewer, { fresh: true }, true);
    });
  }

  /** One room's own volume. A room held quiet keeps the new level for when it is turned on. */
  async roomVolume(viewer: string, id: string, percent: number): Promise<MusicState> {
    return this.doing(viewer, 'set the volume', async (d) => {
      const { user } = d;
      const c = d.c = await this.ctx(user);
      const r = c.rooms.find((x) => x.id === id);
      if (!r) throw c.Z ? new MusicError(404, 'no_such_room', `casa does not know a room "${id}". Refresh.`) : new MusicError(502, 'rooms_unavailable', c.zoneErr ?? 'casa could not read the rooms.');
      d.where = r.name;
      for (const s of r.speakers) {
        const h = c.holds.get(s);
        this.rebase(user, s, percent);
        if (h) { h.volume = clamp(percent); this.deps.holds.set(h); }
        else this.queueVolume(c, s, percent, r.name);
      }
      // Sent now, or with the next turn (VOLUME_GAP_MS): a slider's levels coalesce to the newest.
      const failed = await this.kickVolumes();
      const err = failed && r.speakers.map((s) => failed.get(s)).find((e) => e !== undefined);
      if (err !== undefined && err !== null) throw err;
      this.deps.zones.touch(user);
      return this.view(viewer, {}, true);
    }, undefined, true);
  }

  /**
   * The All rooms mix (docs/music-rooms.md "Volume"). Each speaker has a BASE
   * level and each person a GAIN; a speaker casa manages plays at base x gain,
   * rounded only when it is written. A speaker whose level is not base x gain
   * (someone used voice or the Alexa app, it just joined, it was never mixed)
   * gets a new base from its level. Pure: nothing is stored.
   */
  private mixOf(c: Ctx, user: string, rooms: string[][]): { bases: number[][]; balance: number[] } {
    const g = this.deps.holds.gain(user) ?? { gain: 1, last: 1 };
    const known = this.deps.holds.bases();
    const bases = rooms.map((r) => r.map((s) => {
      const v = this.speakerVolume(c, s)!;
      const b = known.get(s);
      if (b !== undefined && Math.abs(clamp(b * g.gain) - v) < VOLUME_STEP) return b;
      return v / (g.gain > 0 ? g.gain : g.last);
    }));
    return { bases, balance: balanceOf(bases) };
  }

  /** A room's own slider: its new level is its new place in the mix. */
  private rebase(user: string, speaker: string, percent: number): void {
    const g = this.deps.holds.gain(user) ?? { gain: 1, last: 1 };
    this.deps.holds.setBase(speaker, clamp(percent) / (g.gain > 0 ? g.gain : g.last));
  }

  /** The speakers of the rooms this person's music is in that casa can set (held ones are not part of the mix). */
  private mixRooms(c: Ctx, on: string[]): string[][] {
    return on.map((id) => c.rooms.find((r) => r.id === id)!.speakers.filter((s) => !c.holds.has(s) && this.speakerVolume(c, s) !== null));
  }

  /**
   * All rooms: every room the music is in is scaled by the same factor, so
   * the balance between them stays (25 % and 50 %, halved, are 12 % and 25 %).
   * `percent` is the loudest room's new level, which is what the slider shows.
   * At 0 every room is silent and the bases stay, so coming back up restores
   * the balance exactly; nothing is lost to rounding or an Echo's 10 % steps.
   */
  async masterVolume(viewer: string, percent: number): Promise<MusicState> {
    return this.doing(viewer, 'set the volume', async (d) => {
      const { user } = d;
      const c = d.c = await this.ctx(user);
      if (c.nowErr) throw new MusicError(502, 'spotify_unreadable', `casa could not see which rooms the music is in. ${c.nowErr}`);
      const rooms = this.mixRooms(c, this.onRooms(c, user)).filter((r) => r.length);
      if (!rooms.length) throw new MusicError(409, 'nothing_playing', 'The music is not playing in any room.');
      const { bases } = this.mixOf(c, user, rooms);
      const { gain, levels } = masterScale(bases, clamp(percent));
      const failed: string[] = [];
      for (const [i, r] of rooms.entries()) {
        for (const [j, s] of r.entries()) {
          this.deps.holds.setBase(s, levels[i]![j]!.base);
          const lvl = levels[i]![j]!.level;
          if (clamp(lvl) === this.speakerVolume(c, s)) continue;
          this.queueVolume(c, s, lvl, c.speakerRoom.get(s)!.name);
        }
      }
      // Every room in one send (HA makes it one request to Amazon), now or with the next turn.
      for (const s of (await this.kickVolumes())?.keys() ?? []) failed.push(c.speakerRoom.get(s)?.name ?? 'a room');
      this.deps.holds.setGain(user, gain);
      if (failed.length) throw new MusicError(502, 'ha_refused', `Home Assistant did not change the volume in ${joinNames([...new Set(failed)])}.`);
      this.deps.zones.touch(user);
      return this.view(viewer, {}, true);
    });
  }

  async setHidden(viewer: string, id: string, hidden: boolean): Promise<MusicState> {
    const c = await this.ctx(await this.who(viewer));
    if (!c.rooms.some((r) => r.id === id)) throw new MusicError(404, 'no_such_room', `casa does not know a room "${id}". Refresh.`);
    this.deps.prefs.set(`room:${id}`, { hidden });
    return this.state(viewer);
  }
}

/** Each room's place in the mix, 0..1: its average base over the loudest room's (all equal when every base is 0). */
export function balanceOf(bases: number[][]): number[] {
  const avg = bases.map((r) => (r.length ? r.reduce((a, b) => a + b, 0) / r.length : 0));
  const top = Math.max(0, ...avg);
  return avg.map((a) => (top > 0 ? a / top : 1));
}

/**
 * The All rooms slider at `target` (the loudest room's level): the gain that
 * puts the loudest room there, and every speaker's level (base x gain, held to
 * 0..100: a speaker in a room whose other speaker is quieter can stop at 100).
 * Bases all 0: every speaker gets the same base, so they all go to `target`.
 * Same rule as the page's preview (music-view.js).
 */
export function masterScale(bases: number[][], target: number): { gain: number; levels: Array<Array<{ base: number; level: number }>> } {
  const avg = bases.map((r) => (r.length ? r.reduce((a, b) => a + b, 0) / r.length : 0));
  const top = Math.max(0, ...avg);
  const bs = top > 0 ? bases : bases.map((r) => r.map(() => 100));
  const gain = target / (top > 0 ? top : 100);
  return { gain, levels: bs.map((r) => r.map((b) => ({ base: b, level: Math.min(100, Math.max(0, b * gain)) }))) };
}

const sameDevice = (a: { id?: string | null; name?: string } | null | undefined, b: { id: string; name: string }): boolean => !!a && (a.id === b.id || norm(String(a.name ?? '')) === norm(b.name));

function speakersOf(z: Zone): string[] { return z.kind === 'room' ? [z.id] : z.members ?? []; }
