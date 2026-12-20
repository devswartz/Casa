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
import { SpotifyError } from './spotify.js';

export interface RoomsSpotify {
  status(user: string): { configured: boolean; linked: boolean; reason: string | null; account?: unknown; missing_scopes?: string[] };
  nowPlaying(user: string): Promise<any>;
  play(user: string, o: { device_id?: string; context_uri?: string; uris?: string[]; offset_uri?: string }): Promise<void>;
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
  /** A note on the last change (e.g. only the first 100 songs of a long playlist play). */
  note?: string | null;
}

/** "vida" -> "Vida". casa user ids are lowercase words. */
export const personName = (user: string) => user.charAt(0).toUpperCase() + user.slice(1);

interface RoomDef { id: string; name: string; floor: { id: string; name: string } | null; speakers: string[]; hidden: boolean }
interface Ctx {
  Z: ZonesResult | null;
  zoneErr: string | null;
  rooms: RoomDef[];
  speakerRoom: Map<string, RoomDef>;
  zones: Map<string, Zone>;
  now: any;
  nowErr: string | null;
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
  private nowCache = new Map<string, { at: number; now: any; err: string | null }>();
  /** What casa just told Spotify to do: Spotify's own answer lags a second or two behind a pause or a play. */
  private expect = new Map<string, { playing: boolean; until: number }>();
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
    const prev = this.locks.get(user) ?? Promise.resolve();
    const job = prev.catch(() => undefined).then(fn);
    const tail = job.catch(() => undefined);
    this.locks.set(user, tail);
    void tail.then(() => { if (this.locks.get(user) === tail) this.locks.delete(user); });
    return job;
  }

  private pipeCache: { at: number; user: string | null; reason: string | null } | null = null;

  /**
   * The SPEAKER PIPE (docs/music-rooms.md "One speaker pipe"): an Echo can be
   * linked to only one Alexa account, so only one Spotify account can play on
   * the speakers: the linked account whose Spotify Connect list shows them.
   * Every room play, control, queue and wake goes through it, whoever asks;
   * nobody else's account ever commands a speaker. Found from the lists (never
   * a name in code) and remembered, since an idle Echo drops off the list.
   */
  async pipe(fresh = false): Promise<{ user: string | null; reason: string | null }> {
    const c = this.pipeCache;
    if (c && !fresh && this.clock() - c.at < PIPE_TTL_MS) return c;
    const linked = (this.deps.spotify.linkedUsers?.() ?? []).filter((u) => this.deps.spotify.status(u).linked).sort();
    const kept = this.deps.holds.meta('pipe');
    let user: string | null = null;
    let reason: string | null = null;
    if (linked.length === 1) user = linked[0]!;
    else if (linked.length > 1) {
      const seen = await Promise.all(linked.map(async (u) => {
        try { const Z = await this.deps.zones.zones(u); return [...Z.rooms, ...Z.groups].filter((z) => z.spotify_id).length; } catch { return 0; }
      }));
      const best = Math.max(...seen);
      const top = linked.filter((_, i) => seen[i] === best);
      if (best > 0) user = top.length === 1 ? top[0]! : top.includes(kept ?? '') ? kept! : top[0]!;
      else if (kept && linked.includes(kept)) user = kept;
      else reason = 'casa can\'t tell which Spotify plays on the speakers: none of the linked accounts lists them right now. Say "Alexa, play Spotify" in any room once, then try again.';
    } else reason = 'Nobody has linked Spotify yet, so casa cannot play on the speakers. Link Spotify in Music.';
    if (user && user !== kept) this.deps.holds.setMeta('pipe', user);
    const out = { at: this.clock(), user, reason };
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

  private async nowOf(user: string, fresh = false): Promise<{ now: any; err: string | null }> {
    const c = this.nowCache.get(user);
    if (c && !fresh && this.clock() - c.at < NOW_TTL_MS) return c;
    const st = this.deps.spotify.status(user);
    let out: { at: number; now: any; err: string | null };
    if (!st.configured || !st.linked) out = { at: this.clock(), now: null, err: st.reason ?? 'Your Spotify is not linked yet.' };
    else {
      try { out = { at: this.clock(), now: await this.deps.spotify.nowPlaying(user), err: null }; }
      catch (e) { out = { at: this.clock(), now: null, err: e instanceof SpotifyError ? e.message : `Spotify could not be asked (${(e as Error)?.message ?? e}).` }; }
    }
    const x = this.expect.get(user);
    if (x && (this.clock() > x.until || !out.now?.active || out.now.playing === x.playing)) this.expect.delete(user);
    else if (x) out = { ...out, now: { ...out.now, playing: x.playing } };
    this.nowCache.set(user, out);
    return out;
  }

  private touch(user: string) { this.nowCache.delete(user); this.deps.zones.touch(user); }
  private expecting(user: string, playing: boolean) { this.expect.set(user, { playing, until: this.clock() + EXPECT_MS }); }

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
    return { Z, zoneErr: zr.err, rooms, speakerRoom, zones, now, nowErr: np.err, carrier, carrierSpeakers, holds: this.deps.holds.of(user) };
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
    if (!c.holds.size || !c.Z || c.nowErr) return [];
    const failed: string[] = [];
    const inCarrier = new Set(c.now?.active ? c.carrierSpeakers : []);
    for (const h of [...c.holds.values()]) {
      const vol = this.speakerVolume(c, h.speaker);
      const byVoice = vol !== null && vol > 0 && this.clock() - h.at > HOLD_SETTLE_MS;
      if (byVoice) { this.deps.holds.drop(h.speaker); c.holds.delete(h.speaker); continue; }
      if (inCarrier.has(h.speaker) || this.parked.has(user)) continue;
      try { await this.release(c, h); } catch { failed.push(c.speakerRoom.get(h.speaker)?.name ?? h.speaker); }
    }
    return failed;
  }

  /** Every minute from server.ts: put back holds of anyone whose music stopped while no page was open. */
  async reconcile(): Promise<void> {
    for (const user of this.deps.holds.users()) {
      try { const c = await this.ctx(user, true); await this.settle(user, c); } catch { /* next minute */ }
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
  async state(viewer: string, opts: { fresh?: boolean; topo?: boolean } = {}): Promise<MusicState> {
    // Everyone sees the same thing: what the speaker pipe plays (docs/music-rooms.md "One speaker pipe").
    const user = await this.who(viewer);
    const c = await this.ctx(user, opts.fresh, opts.topo);
    const failed = await this.settle(user, c);
    if (c.now?.playing && this.parked.has(user)) this.parked.delete(user);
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
      idle_reason: c.nowErr ? c.nowErr : n?.active && item ? null : 'Nothing playing. Pick music and rooms.',
      rooms, floors, chips,
      rooms_reason: c.zoneErr ?? (failed.length ? `casa could not put ${joinNames(failed)} back to its own volume; it will try again.` : null),
      via,
      updated_at: new Date(this.clock()).toISOString(),
      started_by: n?.active && item && c.carrier ? this.startedBy(viewer) : null,
    };
  }

  /** Who started the music through casa, in the viewer's words ("you", "Vida"). */
  private startedBy(viewer: string): string | null {
    try {
      const s = JSON.parse(this.deps.holds.meta('started') ?? 'null') as { user?: string } | null;
      return typeof s?.user === 'string' && s.user ? (s.user === viewer ? 'you' : personName(s.user)) : null;
    } catch { return null; }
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

  /** Errors in room words: never a speaker, group or Spotify device name. */
  private roomly(c: Ctx, e: unknown, where?: string): never {
    const names: Array<[string, string]> = [];
    for (const z of c.zones.values()) {
      const lbl = z.kind === 'room' ? (c.speakerRoom.get(z.id)?.name ?? 'a room') : this.label(c, [...new Set(speakersOf(z).map((s) => c.speakerRoom.get(s)?.id).filter((x): x is string => !!x))]) || 'those rooms';
      names.push([z.name, lbl]);
    }
    names.sort((a, b) => b[0].length - a[0].length);
    const clean = (m: string) => {
      let out = m;
      for (const [n, l] of names) out = out.split(n).join(l);
      return out.replace(/\bthrough Alexa\b/g, '').replace(/ {2,}/g, ' ');
    };
    if (e instanceof MusicError) {
      if (e.code === 'wake_failed') {
        const stuck = /could not pause/.test(e.message) ? ' casa could not stop the wake-up sound there, so something may still be playing.' : '';
        throw new MusicError(409, 'wake_failed', `${where ?? 'That room'} didn't wake up for Spotify in time, so nothing was played. Try again in a moment.${stuck}`);
      }
      throw new MusicError(e.status, e.code, clean(e.message));
    }
    if (e instanceof SpotifyError) {
      if (e.code === 'no_active_device') throw new MusicError(409, 'nothing_playing', 'Nothing is playing on Spotify right now. Pick music and rooms.');
      if (e.code === 'spotify_not_found') throw new MusicError(404, 'spotify_not_found', 'Spotify lost the room (it may have gone to sleep). Try again.');
      throw new MusicError(e.status, e.code, clean(e.message));
    }
    throw e;
  }

  /** Make the music play in exactly these rooms (empty: off). With `music`, start that; else keep what plays. */
  async setRooms(viewer: string, roomIds: string[], o: { music?: PlayMusic } = {}): Promise<MusicState> {
    const user = await this.pipeFor(viewer);
    return this.serial(user, async () => {
      const c = await this.ctx(user, true);
      if (!c.Z) throw new MusicError(502, 'rooms_unavailable', c.zoneErr ?? 'casa could not read the rooms.');
      const want = [...new Set(roomIds)];
      for (const id of want) if (!c.rooms.some((r) => r.id === id)) throw new MusicError(404, 'no_such_room', `casa does not know a room "${id}". Refresh.`);
      try {
        if (!want.length) await this.off(user, c);
        else await this.apply(user, c, want, o.music);
      } catch (e) { this.touch(user); this.roomly(c, e, want.length ? this.label(c, want) : undefined); }
      this.touch(user);
      if (o.music) this.deps.holds.setMeta('started', JSON.stringify({ user: viewer, at: this.clock() }));
      return this.state(viewer, { fresh: true });
    });
  }

  private async off(user: string, c: Ctx): Promise<void> {
    const dev = c.now?.active ? c.now.device?.id ?? null : null;
    const onBefore = this.onRooms(c, user);
    if (c.now?.playing) { await this.deps.spotify.command(user, 'pause', dev ?? undefined); this.expecting(user, false); }
    if (onBefore.length) this.parked.set(user, { device: dev, rooms: onBefore });
    const failed: string[] = [];
    for (const h of [...c.holds.values()]) { try { await this.release(c, h); } catch { failed.push(c.speakerRoom.get(h.speaker)?.name ?? 'a room'); } }
    if (failed.length) throw new MusicError(502, 'ha_refused', `The music is off, but casa could not put ${joinNames(failed)} back to its own volume. It will try again.`);
  }

  private async apply(user: string, c: Ctx, want: string[], music?: { context_uri?: string; uris?: string[]; offset_uri?: string }): Promise<void> {
    // Without new music there must be something to move: what plays (rooms, a phone), or what was turned off here.
    if (!music && !c.now?.item && !this.parked.has(user)) throw new MusicError(409, 'nothing_playing', 'Nothing is playing yet. Pick music to start.');
    const speakers = want.flatMap((id) => c.rooms.find((r) => r.id === id)!.speakers);
    const usable = speakers.filter((s) => { const z = c.zones.get(s); return z && z.state !== 'unavailable' && z.online !== false; });
    if (!usable.length) throw new MusicError(409, 'cannot_play_here', `${this.label(c, want)} ${want.length === 1 ? 'is' : 'are'} offline, so casa can't play there.`);
    const { zone, quiet } = this.plan(c, usable);
    const label = this.label(c, want);
    // 1. Quiet the extra speakers BEFORE anything plays there.
    for (const s of quiet) {
      if (c.holds.has(s)) continue;
      const v = this.speakerVolume(c, s);
      if (v === null) throw new MusicError(409, 'cannot_hold', `casa can't read the volume in ${c.speakerRoom.get(s)?.name ?? 'a room'}, so it can't keep it quiet. Try other rooms.`);
      const h: Hold = { speaker: s, user, volume: v, at: this.clock() };
      this.deps.holds.set(h);
      c.holds.set(s, h);
      await this.setSpeakerVolume(c, s, 0, c.speakerRoom.get(s)?.name ?? 'a room');
    }
    // 2. Rooms joining that were held quiet get their own volume back.
    for (const s of speakers) { const h = c.holds.get(s); if (h) await this.release(c, h); }
    // 3. The carrier must be on Spotify's list: wake it if it dropped off.
    let device = zone.spotify_id;
    if (!device) device = (await this.deps.zones.wakeOnce(user, zone, c.Z!)).id;
    // 4. Play, move, or resume.
    const curDev = c.now?.active ? c.now.device?.id ?? null : null;
    const go = async (id: string) => {
      if (music) await this.deps.spotify.play(user, { device_id: id, ...music });
      else if (curDev !== id) await this.deps.spotify.transfer(user, id, true);
      else if (!c.now?.playing) await this.deps.spotify.play(user, { device_id: id });
    };
    try { await go(device); } catch (e) {
      if (!(e instanceof SpotifyError && e.code === 'spotify_not_found')) throw e;
      await this.rewake(user, zone, label, device, go);
    }
    this.expecting(user, true);
    this.parked.delete(user);
    // 5. Speakers held for another carrier (now silent: Spotify left it) go back.
    const keep = new Set(quiet);
    const failed: string[] = [];
    for (const h of [...c.holds.values()]) if (!keep.has(h.speaker)) { try { await this.release(c, h); } catch { failed.push(c.speakerRoom.get(h.speaker)?.name ?? 'a room'); } }
    if (failed.length) throw new MusicError(502, 'ha_refused', `Playing in ${label}, but casa could not put ${joinNames(failed)} back to its own volume. It will try again.`);
  }

  /**
   * Spotify still lists the carrier but cannot reach it (an Echo that went to
   * sleep stays on the list for a while). Wake it through Alexa, then try again
   * a few times, picking up a new id if Spotify gives it one. Still unreachable:
   * the wake is paused again and the reason says which room.
   */
  private async rewake(user: string, zone: Zone, label: string, device: string, go: (id: string) => Promise<void>): Promise<void> {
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
      try { await go(id); this.nowCache.delete(user); return; } catch (e) {
        last = e;
        if (!(e instanceof SpotifyError && e.code === 'spotify_not_found')) break;
      }
    }
    await this.deps.zones.service('media_pause', { entity_id: zone.entity_id }, `pause the wake in ${label}`).catch(() => undefined);
    if (last instanceof SpotifyError && last.code !== 'spotify_not_found') throw last;
    throw new MusicError(409, 'wake_failed', `casa woke ${label} through Alexa, but Spotify still could not reach it after ${Math.round((tries * every) / 1000)} seconds, so nothing was played there. Try again, or say "Alexa, play Spotify" in ${label}.`);
  }

  async roomOn(viewer: string, id: string): Promise<MusicState> {
    const user = await this.pipeFor(viewer);
    const c = await this.ctx(user);
    const cur = this.onRooms(c, user);
    const pk = this.parked.get(user);
    return this.setRooms(viewer, [...new Set([...(cur.length ? cur : pk && !c.now?.playing ? pk.rooms : []), id])]);
  }

  async roomOff(viewer: string, id: string): Promise<MusicState> {
    const user = await this.pipeFor(viewer);
    const s0 = await this.state(viewer, { fresh: true });
    const r = s0.rooms.find((x) => x.id === id);
    if (!r) throw new MusicError(404, 'no_such_room', `casa does not know a room "${id}". Refresh.`);
    if (r.status === 'other') {
      // Something else plays there (Alexa by voice, another person's Spotify): stop just that room.
      return this.serial(user, async () => {
        const c = await this.ctx(user, true);
        const def = c.rooms.find((x) => x.id === id)!;
        try {
          for (const s of def.speakers) if (c.zones.get(s)?.state === 'playing') await this.deps.zones.service('media_pause', { entity_id: c.zones.get(s)!.entity_id }, `stop the music in ${def.name}`);
        } catch (e) { this.roomly(c, e); }
        this.touch(user);
        return this.state(viewer, { fresh: true });
      });
    }
    return this.setRooms(viewer, s0.rooms.filter((x) => x.on && x.id !== id).map((x) => x.id));
  }

  /** Start new music in these rooms (default: where it plays now, else where it was turned off). */
  async play(viewer: string, music: PlayMusic, rooms?: string[]): Promise<MusicState> {
    const user = await this.pipeFor(viewer);
    // Someone else's pick: make it playable by the pipe account (their private playlists become songs).
    let note: string | null = null;
    if (user !== viewer && this.deps.resolve) ({ music, note } = await this.deps.resolve(viewer, user, music));
    let target = rooms;
    if (!target?.length) {
      const c = await this.ctx(user);
      target = this.onRooms(c, user);
      if (!target.length) target = this.parked.get(user)?.rooms ?? [];
    }
    if (!target.length) throw new MusicError(409, 'pick_rooms', 'Pick one or more rooms first.');
    const st = await this.setRooms(viewer, target, { music });
    return note ? { ...st, note } : st;
  }

  async player(viewer: string, what: 'pause' | 'resume' | 'next' | 'previous'): Promise<MusicState> {
    const user = await this.pipeFor(viewer);
    const c = await this.ctx(user, true);
    if (what === 'resume') {
      const pk = this.parked.get(user);
      if (pk && !c.now?.playing) return this.setRooms(viewer, pk.rooms);
      if (!c.now?.active || !c.now.item) throw new MusicError(409, 'nothing_playing', 'Nothing to resume. Pick music and rooms.');
    }
    try {
      if (what === 'resume') await this.deps.spotify.play(user, { device_id: c.now.device?.id ?? undefined });
      else await this.deps.spotify.command(user, what);
    } catch (e) { this.touch(user); this.roomly(c, e); }
    if (what === 'pause' || what === 'resume') this.expecting(user, what === 'resume');
    this.touch(user);
    return this.state(viewer, { fresh: true });
  }

  async seek(viewer: string, ms: number): Promise<MusicState> { return this.simple(viewer, (u) => this.deps.spotify.seek(u, ms)); }
  async shuffle(viewer: string, on: boolean): Promise<MusicState> { return this.simple(viewer, (u) => this.deps.spotify.shuffle(u, on)); }
  async repeat(viewer: string, mode: 'off' | 'context' | 'track'): Promise<MusicState> { return this.simple(viewer, (u) => this.deps.spotify.repeat(u, mode)); }
  private async simple(viewer: string, fn: (user: string) => Promise<void>): Promise<MusicState> {
    const user = await this.pipeFor(viewer);
    try { await fn(user); } catch (e) { this.touch(user); this.roomly(await this.ctx(user), e); }
    this.touch(user);
    return this.state(viewer, { fresh: true });
  }

  /** One room's own volume. A room held quiet keeps the new level for when it is turned on. */
  async roomVolume(viewer: string, id: string, percent: number): Promise<MusicState> {
    const user = await this.who(viewer);
    return this.serial(user, async () => {
      const c = await this.ctx(user);
      const r = c.rooms.find((x) => x.id === id);
      if (!r) throw new MusicError(404, 'no_such_room', `casa does not know a room "${id}". Refresh.`);
      try {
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
      } catch (e) { this.roomly(c, e); }
      this.deps.zones.touch(user);
      return this.state(viewer);
    });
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
    const user = await this.pipeFor(viewer);
    return this.serial(user, async () => {
      const c = await this.ctx(user);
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
      return this.state(viewer);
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

function speakersOf(z: Zone): string[] { return z.kind === 'room' ? [z.id] : z.members ?? []; }
