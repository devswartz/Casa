/**
 * Movies & TV: Jellyfin (the library, playback) and Jellyseerr (discover and
 * request), shaped server-side into the small set of things the UI draws.
 *
 * Contract: docs/movies-tv-api.md. Every route is in src/movies-routes.ts.
 *
 * Three rules shape everything here:
 *
 *  1. PER PERSON. Each casa user maps to their own Jellyfin user and their own
 *     Jellyseerr user (CASA_MEDIA_PEOPLE), so watch history, resume points and
 *     requests stay separate. casa holds ONE server credential per upstream
 *     and acts as that person by id: Jellyfin's `userId` parameter, and
 *     Jellyseerr's `X-API-User` header (verified on 2.7.3: a bad id is refused,
 *     never silently mapped to the key's owner). A casa user with no mapping
 *     gets an error, never somebody else's library.
 *
 *  2. FAIL VISIBLY. An unreachable or refusing upstream throws a MediaError
 *     naming the service and the reason. Nothing here turns a failure into
 *     an empty list: an empty library must mean an empty library.
 *
 *  3. NEVER TOUCH THE FILE'S CHOICES. Audio and subtitle indexes are passed
 *     to Jellyfin only when the person picked one. See media-profile.ts.
 */
import { posix } from 'node:path';
import { classify, iphoneProfile, IMAGE_SUBTITLES, type PlayMethod } from './media-profile.js';
import { signedPath } from './sign.js';
import {
  CLOCK_SKEW_MS, DISK_FLOOR_BYTES, DOWNLOAD_ID, DownloadLeases, downloadDevice, downloadOptions, downloadPath, downloadProfile,
  mintTicket, planDownload, textSubtitle, type DownloadPlan, type DownloadQuality, type OfflineEvent, type OfflineResult, type Ticket,
} from './movies-offline.js';

// ------------------------------------------------------------------ config ---

export interface MediaPerson {
  jellyfinUserId: string;
  /** Jellyseerr user id. Optional: looked up by Jellyfin user id when absent. */
  seerrUserId?: number;
  /** The person's own Jellyfin access token, if Devon supplied one. When set it
   *  is used for this person's stream URLs and playback reports, so Jellyfin
   *  attributes the session to them and keeps resume itself. */
  token?: string;
}

export interface MediaConfig {
  jellyfinUrl: string;
  jellyfinToken: string;
  /** Base the phone uses for video when it is at home (LAN). */
  jellyfinLanBase: string;
  /** Base the phone uses for video when it is away (the Cloudflare tunnel). */
  jellyfinPublicBase: string;
  people: Record<string, MediaPerson>;
  seerrUrl: string;
  seerrKey: string;
  radarrUrl: string;
  radarrKey: string;
  sonarrUrl: string;
  sonarrKey: string;
  /** Folders (as Jellyfin sees them) the YouTube downloader writes to. Only
   *  videos inside one can be removed from casa. */
  youtubeRoots: string[];
  /** bits/s. At home a remux of a 4K disc is ~80 Mbit/s; claim far above it. */
  homeMaxBitrate: number;
  /** bits/s. The house's sustained upload, ~14-15 Mbit/s. */
  awayMaxBitrate: number;
  signingSecret: string;
}

const trim = (s: string | undefined) => (s ?? '').trim().replace(/\/+$/, '');
const num = (v: string | undefined, d: number) => {
  const n = Number(v);
  return v !== undefined && v !== '' && Number.isFinite(n) ? n : d;
};

/**
 * `devon:<jellyfin user id>[:<jellyseerr user id>],vida:…` and, separately and
 * optionally, `devon:<token>,vida:<token>`. User ids are not secrets; tokens
 * are, which is why they are a different variable.
 */
export function parsePeople(people: string, tokens = ''): Record<string, MediaPerson> {
  const out: Record<string, MediaPerson> = {};
  for (const part of people.split(',').map((s) => s.trim()).filter(Boolean)) {
    const [user, jf, seerr] = part.split(':').map((s) => s.trim());
    if (!user || !jf || !/^[0-9a-f-]{32,36}$/i.test(jf)) {
      console.warn(`casa: CASA_MEDIA_PEOPLE entry ${JSON.stringify(part)} is not user:<jellyfin user id>[:<jellyseerr id>]; ignored`);
      continue;
    }
    const p: MediaPerson = { jellyfinUserId: jf.replace(/-/g, '').toLowerCase() };
    if (seerr && Number.isInteger(Number(seerr))) p.seerrUserId = Number(seerr);
    out[user] = p;
  }
  for (const part of tokens.split(',').map((s) => s.trim()).filter(Boolean)) {
    const i = part.indexOf(':');
    const user = part.slice(0, i).trim();
    const tok = part.slice(i + 1).trim();
    if (i > 0 && tok && out[user]) out[user]!.token = tok;
  }
  return out;
}

export function mediaConfigFromEnv(e: NodeJS.ProcessEnv = process.env): MediaConfig {
  const jellyfinUrl = trim(e.CASA_JELLYFIN_URL);
  return {
    jellyfinUrl,
    jellyfinToken: e.CASA_JELLYFIN_TOKEN ?? '',
    jellyfinLanBase: trim(e.CASA_JELLYFIN_LAN_BASE) || jellyfinUrl,
    jellyfinPublicBase: trim(e.CASA_JELLYFIN_PUBLIC_BASE),
    people: parsePeople(e.CASA_MEDIA_PEOPLE ?? '', e.CASA_JELLYFIN_USER_TOKENS ?? ''),
    seerrUrl: trim(e.CASA_JELLYSEERR_URL),
    seerrKey: e.CASA_JELLYSEERR_KEY ?? '',
    radarrUrl: trim(e.CASA_RADARR_URL),
    radarrKey: e.CASA_RADARR_KEY ?? '',
    sonarrUrl: trim(e.CASA_SONARR_URL),
    sonarrKey: e.CASA_SONARR_KEY ?? '',
    youtubeRoots: (e.CASA_MEDIA_YOUTUBE_ROOTS || '/data/media/youtube,/data/media/youtube-vida')
      .split(',').map((s) => trim(s.trim())).filter(Boolean),
    homeMaxBitrate: num(e.CASA_MEDIA_HOME_MAX_BITRATE, 200_000_000),
    awayMaxBitrate: num(e.CASA_MEDIA_AWAY_MAX_BITRATE, 14_000_000),
    signingSecret: e.CASA_SIGNING_SECRET ?? '',
  };
}

// ------------------------------------------------------------------ errors ---

export type Service = 'jellyfin' | 'jellyseerr' | 'radarr' | 'sonarr' | 'casa';

/**
 * Everything that goes wrong here, with the words a person needs to fix it.
 * routes turn it into `{ error, service, reason }` with `status`.
 */
export class MediaError extends Error {
  constructor(
    public status: number,
    public code: 'not_configured' | 'no_media_user' | 'upstream_unreachable' | 'upstream_error' | 'not_found' | 'bad_request' | 'forbidden' | 'busy' | 'no_space' | 'unavailable',
    public service: Service,
    public reason: string,
  ) {
    super(`${service}: ${reason}`);
  }
  toJSON() { return { error: this.code, service: this.service, reason: this.reason }; }
}

type Fetch = typeof fetch;
const TIMEOUT = 15_000;

/** One upstream call, every failure turned into a MediaError that says why. */
async function call<T>(
  f: Fetch, service: Service, url: string, init: RequestInit = {}, expectJson = true,
): Promise<T> {
  let res: Response;
  try {
    res = await f(url, { ...init, signal: init.signal ?? AbortSignal.timeout(TIMEOUT) });
  } catch (e) {
    const err = e as Error & { cause?: { code?: string; message?: string } };
    const why = err.name === 'TimeoutError' ? `no answer in ${TIMEOUT / 1000}s`
      : err.cause?.code ?? err.cause?.message ?? err.message;
    throw new MediaError(502, 'upstream_unreachable', service, `${service} is unreachable (${why})`);
  }
  if (res.status === 404) {
    throw new MediaError(404, 'not_found', service, `${service} has no such item`);
  }
  if (!res.ok) {
    const body = (await res.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 200);
    const status = res.status === 401 || res.status === 403
      ? `${service} refused casa's credential (HTTP ${res.status})`
      : `${service} answered HTTP ${res.status}${body ? `: ${body}` : ''}`;
    throw new MediaError(502, 'upstream_error', service, status);
  }
  if (!expectJson) return undefined as T;
  const text = await res.text();
  if (text === '') return undefined as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new MediaError(502, 'upstream_error', service, `${service} answered with something that is not JSON`);
  }
}

// ----------------------------------------------------------- Jellyfin shapes ---

/** The parts of a Jellyfin BaseItemDto this module reads. */
export interface JfItem {
  Id: string; Name: string; Type: string;
  SeriesName?: string; SeriesId?: string; SeasonId?: string; SeasonName?: string;
  IndexNumber?: number; ParentIndexNumber?: number;
  ProductionYear?: number; PremiereDate?: string; EndDate?: string;
  RunTimeTicks?: number; Overview?: string; Genres?: string[];
  OfficialRating?: string; CommunityRating?: number; CriticRating?: number;
  Taglines?: string[]; Status?: string; ChildCount?: number;
  CollectionType?: string;
  ImageTags?: Record<string, string>;
  BackdropImageTags?: string[];
  ParentBackdropItemId?: string; ParentBackdropImageTags?: string[];
  SeriesPrimaryImageTag?: string;
  ParentThumbItemId?: string; ParentThumbImageTag?: string;
  ProviderIds?: Record<string, string>;
  /** Only when asked for in `fields`. CanDelete is for the `userId` asked as. */
  Path?: string; CanDelete?: boolean;
  UserData?: {
    PlaybackPositionTicks?: number; PlayedPercentage?: number; Played?: boolean;
    UnplayedItemCount?: number; IsFavorite?: boolean; LastPlayedDate?: string; PlayCount?: number;
  };
  MediaSources?: JfMediaSource[];
  People?: Array<{ Name: string; Role?: string; Type: string }>;
}

/** The parts of a Jellyfin SessionInfoDto that Play on TV reads. */
export interface JfSession {
  Id: string; DeviceName?: string; DeviceId?: string; Client?: string;
  UserId?: string; UserName?: string;
  SupportsRemoteControl?: boolean; SupportedCommands?: string[]; PlayableMediaTypes?: string[];
  NowPlayingItem?: { Id: string; Name?: string; Type?: string; SeriesName?: string; SeriesId?: string; ParentIndexNumber?: number; IndexNumber?: number; RunTimeTicks?: number; MediaStreams?: JfStream[] };
  PlayState?: { PositionTicks?: number; IsPaused?: boolean; IsMuted?: boolean; VolumeLevel?: number; CanSeek?: boolean; AudioStreamIndex?: number; SubtitleStreamIndex?: number };
  NowPlayingQueue?: Array<{ Id: string }>;
  LastActivityDate?: string;
}

export interface JfStream {
  Index: number; Type: 'Video' | 'Audio' | 'Subtitle' | string; Codec?: string;
  Language?: string; Title?: string; DisplayTitle?: string;
  IsDefault?: boolean; IsForced?: boolean; IsExternal?: boolean;
  Channels?: number; ChannelLayout?: string; Width?: number; Height?: number;
  BitDepth?: number; BitRate?: number; VideoRangeType?: string; Profile?: string;
  RealFrameRate?: number; AverageFrameRate?: number; IsInterlaced?: boolean;
  DeliveryMethod?: string; DeliveryUrl?: string; IsTextSubtitleStream?: boolean;
}

export interface JfMediaSource {
  Id: string; Container?: string; Size?: number; Bitrate?: number;
  MediaStreams?: JfStream[];
  DefaultAudioStreamIndex?: number; DefaultSubtitleStreamIndex?: number;
  SupportsDirectPlay?: boolean; SupportsDirectStream?: boolean;
  TranscodingUrl?: string | null; TranscodeReasons?: string[] | null;
  ETag?: string;
}

// -------------------------------------------------------------- casa shapes ---

export interface Images { poster: string | null; backdrop: string | null; thumb: string | null }

export interface Item {
  id: string;
  type: string;
  name: string;
  series_id: string | null;
  series_name: string | null;
  season: number | null;
  episode: number | null;
  year: number | null;
  runtime_sec: number | null;
  rating: string | null;
  community_rating: number | null;
  overview: string | null;
  played: boolean;
  progress_pct: number | null;
  position_sec: number | null;
  unplayed_count: number | null;
  favorite: boolean;
  tmdb_id: string | null;
  images: Images;
}

export interface Track {
  index: number;
  title: string;
  codec: string | null;
  language: string | null;
  default: boolean;
  forced: boolean;
  channels?: number | null;
  /** Subtitles only: true for bitmaps (PGS/VobSub), which are burned in if shown. */
  image?: boolean;
  external?: boolean;
}

export interface ItemDetail extends Item {
  genres: string[];
  tagline: string | null;
  status: string | null;
  /** A downloaded YouTube video this person may delete (DELETE /items/:id). */
  removable?: boolean;
  people: Array<{ name: string; role: string | null; kind: string }>;
  media: {
    source_id: string;
    container: string | null;
    size_bytes: number | null;
    bitrate: number | null;
    video: { codec: string | null; width: number | null; height: number | null; bit_depth: number | null; range: string | null } | null;
    audio: Track[];
    subtitles: Track[];
  } | null;
}

const TICKS = 10_000_000;
const sec = (ticks?: number) => (ticks ? Math.round(ticks / TICKS) : null);

/** Image URLs are stable for a whole UTC day so the browser cache works: the
 *  signature's expiry is bucketed, and the Jellyfin image tag in the path
 *  changes whenever the picture does. */
export function imageExp(nowMs = Date.now()): number {
  const day = 86_400;
  return (Math.floor(nowMs / 1000 / day) + 2) * day;
}

export const IMAGE_WIDTHS = [160, 320, 480, 780, 1280, 1920];
export const IMAGE_TYPES = ['Primary', 'Backdrop', 'Thumb'];

export function imagePath(secret: string, id: string, type: string, tag: string, nowMs = Date.now()): string {
  const path = `/api/v1/s/movies/img/${encodeURIComponent(id)}/${type}/${encodeURIComponent(tag)}`;
  // signedPath takes a TTL; turn the bucketed expiry back into one.
  const ttl = imageExp(nowMs) - Math.floor(nowMs / 1000);
  return signedPath(secret, path, ttl);
}

// ----------------------------------------------------------- Jellyseerr ---

/** Jellyseerr's MediaStatus. */
const SEERR_MEDIA = { UNKNOWN: 1, PENDING: 2, PROCESSING: 3, PARTIALLY_AVAILABLE: 4, AVAILABLE: 5, BLACKLISTED: 6, DELETED: 7 };
/** Jellyseerr's MediaRequestStatus. */
const SEERR_REQ: Record<number, RequestState> = { 1: 'pending', 2: 'approved', 3: 'declined', 4: 'failed', 5: 'completed' };
export type RequestState = 'pending' | 'approved' | 'declined' | 'failed' | 'completed';

export interface SeerrMediaInfo {
  id?: number; tmdbId?: number; tvdbId?: number; status?: number; status4k?: number;
  jellyfinMediaId?: string | null;
  downloadStatus?: Array<{ size?: number; sizeLeft?: number; status?: string; estimatedCompletionTime?: string; title?: string }>;
  requests?: Array<{ id: number; status: number; requestedBy?: { id: number; displayName?: string }; createdAt?: string; seasons?: Array<{ seasonNumber: number }> }>;
}

export interface SeerrResult {
  id: number; mediaType: 'movie' | 'tv' | 'person' | string;
  title?: string; name?: string; originalTitle?: string;
  releaseDate?: string; firstAirDate?: string; overview?: string;
  posterPath?: string | null; backdropPath?: string | null; voteAverage?: number;
  mediaInfo?: SeerrMediaInfo | null;
}

export type Availability = 'available' | 'partial' | 'downloading' | 'requested' | 'not_available';

export interface TitleStatus {
  state: Availability;
  /** What to print: "Available", "Downloading 42%", "Requested", "Not available yet". */
  label: string;
  /** 0-100 while downloading, else null. */
  percent: number | null;
  /** ISO time the download client expects to finish, when it says. */
  eta: string | null;
  /** The newest request on this title, anybody's, or null. */
  request: { id: number; state: RequestState; by: string | null; mine: boolean } | null;
  /** The Jellyfin item to play, when it is in the library. */
  library_item_id: string | null;
}

/** Queue progress keyed `movie:<tmdb>` / `tv:<tmdb>`. */
export type QueueMap = Map<string, { size: number; left: number; eta: string | null }>;

/**
 * The one place a title's status is decided. Pure, so every branch is tested.
 *
 * Order matters: a show that is partly in the library while its next season
 * downloads is "Downloading", because that is the news.
 */
export function titleStatus(
  type: 'movie' | 'tv', tmdbId: number, info: SeerrMediaInfo | null | undefined,
  queue: QueueMap | null, mySeerrId: number | null,
): TitleStatus {
  const reqs = [...(info?.requests ?? [])].sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? '') || b.id - a.id);
  const newest = reqs[0];
  const request = newest
    ? { id: newest.id, state: SEERR_REQ[newest.status] ?? 'pending', by: newest.requestedBy?.displayName ?? null, mine: mySeerrId !== null && newest.requestedBy?.id === mySeerrId }
    : null;
  const library_item_id = info?.jellyfinMediaId ?? null;
  const base = { request, library_item_id, eta: null as string | null, percent: null as number | null };

  // Live queue from Radarr/Sonarr when casa has them; else Jellyseerr's own copy of it.
  let dl: { size: number; left: number; eta: string | null } | undefined = queue?.get(`${type}:${tmdbId}`);
  if (!dl && !queue && info?.downloadStatus?.length) {
    const size = info.downloadStatus.reduce((s, d) => s + (d.size ?? 0), 0);
    const left = info.downloadStatus.reduce((s, d) => s + (d.sizeLeft ?? 0), 0);
    dl = { size, left, eta: info.downloadStatus.map((d) => d.estimatedCompletionTime ?? '').filter(Boolean).sort().pop() ?? null };
  }
  if (dl) {
    const percent = dl.size > 0 ? Math.max(0, Math.min(100, Math.floor(((dl.size - dl.left) / dl.size) * 100))) : 0;
    const label = dl.size > 0 && dl.left <= 0 ? 'Downloaded, importing' : `Downloading ${percent}%`;
    return { ...base, state: 'downloading', label, percent, eta: dl.eta };
  }
  const s = info?.status ?? SEERR_MEDIA.UNKNOWN;
  if (s === SEERR_MEDIA.AVAILABLE) return { ...base, state: 'available', label: 'Available' };
  if (s === SEERR_MEDIA.PARTIALLY_AVAILABLE) return { ...base, state: 'partial', label: 'Partly available' };
  const live = request && (request.state === 'pending' || request.state === 'approved');
  if (s === SEERR_MEDIA.PENDING || s === SEERR_MEDIA.PROCESSING || live) {
    return { ...base, state: 'requested', label: request?.state === 'pending' ? 'Requested (awaiting approval)' : 'Requested' };
  }
  return { ...base, state: 'not_available', label: 'Not available yet' };
}

export interface DiscoverTitle {
  type: 'movie' | 'tv';
  tmdb_id: number;
  title: string;
  year: number | null;
  overview: string | null;
  poster: string | null;
  backdrop: string | null;
  vote: number | null;
  status: TitleStatus;
}

const TMDB_IMG = 'https://image.tmdb.org/t/p';

// --------------------------------------------------------------- the client ---

export interface PlayRequest {
  /** Only when the person picked one. Omitted: the file's default. */
  audio_index?: number;
  subtitle_index?: number;
  start_sec?: number;
  media_source_id?: string;
  /** 'original' lifts the away cap: the person accepts buffering over a transcode. */
  quality?: 'auto' | 'original';
}

export interface PlaySession {
  item_id: string;
  play_session_id: string;
  media_source_id: string;
  method: PlayMethod;
  /** What Jellyfin is doing, for an honest "remuxing / audio transcoded" badge. */
  video_transcoded: boolean;
  audio_transcoded: boolean;
  burn_in: boolean;
  reasons: string[];
  /** 'hls' (an m3u8) or 'file' (a progressive MP4 the player can range-request). */
  kind: 'hls' | 'file';
  url: string;
  /** The same stream on the other network, for a player that finds itself moved. */
  alt_url: string | null;
  network: 'lan' | 'away';
  max_bitrate: number;
  start_sec: number;
  runtime_sec: number | null;
  audio: Track[];
  subtitles: Array<Track & { delivery: string | null; url: string | null }>;
  audio_index: number | null;
  subtitle_index: number | null;
}

export interface ProgressReport {
  item_id: string;
  play_session_id: string;
  media_source_id?: string;
  position_sec: number;
  paused?: boolean;
  audio_index?: number | null;
  subtitle_index?: number | null;
  method?: PlayMethod;
}

/** Jellyfin's own resume thresholds (server defaults): under 5% is not worth
 *  resuming, over 90% counts as watched. Used only when casa writes UserData
 *  itself, i.e. when it reports under the server key rather than a user token. */
export const MIN_RESUME_PCT = 5;
export const MAX_RESUME_PCT = 90;

export function resumeWrite(positionSec: number, runtimeSec: number | null): { PlaybackPositionTicks: number; Played?: boolean } | null {
  if (!runtimeSec || runtimeSec <= 0) return { PlaybackPositionTicks: Math.round(positionSec * TICKS) };
  const pct = (positionSec / runtimeSec) * 100;
  if (pct >= MAX_RESUME_PCT) return { PlaybackPositionTicks: 0, Played: true };
  if (pct < MIN_RESUME_PCT) return null; // leave whatever was there
  return { PlaybackPositionTicks: Math.round(positionSec * TICKS) };
}

export interface ReportResult {
  ok: true;
  /** Whether Jellyfin was told about the session (and so the drive watchdog sees it). */
  session_reported: boolean;
  /** Who keeps the resume point: Jellyfin itself, or casa writing it per person. */
  resume_kept_by: 'jellyfin' | 'casa';
  mode: 'own_token' | 'server_user' | 'server_key' | 'withheld';
  warning?: string;
}

export function reportResult(mode: ReportResult['mode']): ReportResult {
  const out: ReportResult = {
    ok: true,
    session_reported: mode !== 'withheld',
    resume_kept_by: mode === 'own_token' || mode === 'server_user' ? 'jellyfin' : 'casa',
    mode,
  };
  if (mode === 'withheld') {
    out.warning = "casa's Jellyfin token belongs to another user, so this session was not reported to Jellyfin " +
      '(it would have been credited to them). Resume is still saved. Fix: give casa a Jellyfin API key, or this person their own token.';
  }
  return out;
}

const LIST_FIELDS = 'Overview,ProviderIds,PrimaryImageAspectRatio,ChildCount';
const DETAIL_FIELDS = 'Overview,Genres,Taglines,People,ProviderIds,MediaSources,MediaStreams,ChildCount,Status,Path,CanDelete';

export class Media {
  /** Jellyseerr user id by Jellyfin user id, learnt once. */
  private seerrIds = new Map<string, number>();
  private queueCache: { at: number; map: QueueMap } | null = null;
  /** runtime per play session, for the resume write on stop. */
  private runtimes = new Map<string, number | null>();
  /** Phones downloading right now (src/movies-offline.ts). */
  leases = new DownloadLeases();

  constructor(public cfg: MediaConfig, private f: Fetch = (...a) => fetch(...a)) {}

  /** True only for the reviewer demo's built-in library (src/media-demo.ts). */
  get sample(): boolean { return false; }

  // ---- configuration ----

  jellyfinEnabled(): boolean { return this.cfg.jellyfinUrl !== '' && this.cfg.jellyfinToken !== ''; }
  seerrEnabled(): boolean { return this.cfg.seerrUrl !== '' && this.cfg.seerrKey !== ''; }

  private needJellyfin(): void {
    if (!this.jellyfinEnabled()) {
      throw new MediaError(503, 'not_configured', 'jellyfin', 'Jellyfin is not configured on this casa (CASA_JELLYFIN_URL / CASA_JELLYFIN_TOKEN)');
    }
  }
  private needSeerr(): void {
    if (!this.seerrEnabled()) {
      throw new MediaError(503, 'not_configured', 'jellyseerr', 'Jellyseerr is not configured on this casa (CASA_JELLYSEERR_URL / CASA_JELLYSEERR_KEY)');
    }
  }

  person(user: string): MediaPerson {
    const p = this.cfg.people[user];
    if (!p) {
      throw new MediaError(403, 'no_media_user', 'casa', `casa user "${user}" has no Jellyfin user mapped (CASA_MEDIA_PEOPLE)`);
    }
    return p;
  }

  /** Headers for a Jellyfin call made on behalf of `user`. */
  private jfAuth(user: string | null): Record<string, string> {
    const tok = (user && this.cfg.people[user]?.token) || this.cfg.jellyfinToken;
    const device = user ? `casa-${user}` : 'casa-server';
    return {
      Authorization: `MediaBrowser Client="casa", Device="casa (${user ?? 'server'})", DeviceId="${device}", Version="1.0", Token="${tok}"`,
    };
  }

  private async jf<T>(user: string | null, path: string, init: RequestInit = {}, expectJson = true): Promise<T> {
    this.needJellyfin();
    const headers = { ...this.jfAuth(user), ...(init.body ? { 'Content-Type': 'application/json' } : {}), ...(init.headers as Record<string, string> ?? {}) };
    return call<T>(this.f, 'jellyfin', `${this.cfg.jellyfinUrl}${path}`, { ...init, headers }, expectJson);
  }

  private uid(user: string): string { return this.person(user).jellyfinUserId; }

  // ---- shaping ----

  images(i: JfItem): Images {
    const s = this.cfg.signingSecret;
    const img = (id: string | undefined, type: string, tag: string | undefined) =>
      id && tag ? imagePath(s, id, type, tag) : null;
    const isEp = i.Type === 'Episode';
    const poster = isEp
      ? img(i.SeriesId, 'Primary', i.SeriesPrimaryImageTag)
      : img(i.Id, 'Primary', i.ImageTags?.Primary);
    const backdrop = i.BackdropImageTags?.length
      ? img(i.Id, 'Backdrop', i.BackdropImageTags[0])
      : img(i.ParentBackdropItemId, 'Backdrop', i.ParentBackdropImageTags?.[0]);
    const thumb = isEp
      ? img(i.Id, 'Primary', i.ImageTags?.Primary)
      : img(i.Id, 'Thumb', i.ImageTags?.Thumb) ?? img(i.ParentThumbItemId, 'Thumb', i.ParentThumbImageTag) ?? backdrop;
    return { poster, backdrop, thumb };
  }

  item(i: JfItem): Item {
    const ud = i.UserData ?? {};
    return {
      id: i.Id,
      type: i.Type,
      name: i.Name,
      series_id: i.SeriesId ?? null,
      series_name: i.SeriesName ?? null,
      season: i.Type === 'Episode' ? i.ParentIndexNumber ?? null : i.Type === 'Season' ? i.IndexNumber ?? null : null,
      episode: i.Type === 'Episode' ? i.IndexNumber ?? null : null,
      year: i.ProductionYear ? (i.ProductionYear > 9999 ? Number(String(i.ProductionYear).slice(0, 4)) : i.ProductionYear) : null,
      runtime_sec: sec(i.RunTimeTicks),
      rating: i.OfficialRating ?? null,
      community_rating: i.CommunityRating ?? null,
      overview: i.Overview ?? null,
      played: ud.Played ?? false,
      progress_pct: ud.PlayedPercentage != null ? Math.round(ud.PlayedPercentage) : null,
      position_sec: ud.PlaybackPositionTicks ? sec(ud.PlaybackPositionTicks) : null,
      unplayed_count: ud.UnplayedItemCount ?? null,
      favorite: ud.IsFavorite ?? false,
      tmdb_id: i.ProviderIds?.Tmdb ?? null,
      images: this.images(i),
    };
  }

  static tracks(src: JfMediaSource | undefined): { audio: Track[]; subtitles: Track[] } {
    const streams = src?.MediaStreams ?? [];
    const t = (s: JfStream): Track => ({
      index: s.Index,
      title: s.DisplayTitle ?? s.Title ?? s.Codec ?? `Track ${s.Index}`,
      codec: s.Codec ?? null,
      language: s.Language ?? null,
      default: s.IsDefault ?? false,
      forced: s.IsForced ?? false,
    });
    return {
      audio: streams.filter((s) => s.Type === 'Audio').map((s) => ({ ...t(s), channels: s.Channels ?? null })),
      subtitles: streams.filter((s) => s.Type === 'Subtitle').map((s) => ({
        ...t(s),
        image: IMAGE_SUBTITLES.includes((s.Codec ?? '').toLowerCase()),
        external: s.IsExternal ?? false,
      })),
    };
  }

  detail(i: JfItem): ItemDetail {
    const src = i.MediaSources?.[0];
    const v = src?.MediaStreams?.find((s) => s.Type === 'Video');
    const { audio, subtitles } = Media.tracks(src);
    return {
      ...this.item(i),
      removable: this.removable(i),
      genres: i.Genres ?? [],
      tagline: i.Taglines?.[0] ?? null,
      status: i.Status ?? null,
      people: (i.People ?? []).slice(0, 20).map((p) => ({ name: p.Name, role: p.Role ?? null, kind: p.Type })),
      media: src ? {
        source_id: src.Id,
        container: src.Container ?? null,
        size_bytes: src.Size ?? null,
        bitrate: src.Bitrate ?? null,
        video: v ? { codec: v.Codec ?? null, width: v.Width ?? null, height: v.Height ?? null, bit_depth: v.BitDepth ?? null, range: v.VideoRangeType ?? null } : null,
        audio,
        subtitles,
      } : null,
    };
  }

  /** What /status reports (the route adds `network`). Never throws. */
  async statusFor(user: string): Promise<Record<string, unknown>> {
    const person = this.cfg.people[user];
    let playback_reporting: string | null = null;
    let reason: string | null = null;
    if (person && this.jellyfinEnabled()) {
      try { playback_reporting = await this.reportMode(user); } catch (e) { reason = e instanceof MediaError ? e.reason : String(e); }
    }
    return {
      playback_reporting,
      ...(reason ? { reason } : {}),
      jellyfin: this.jellyfinEnabled(),
      jellyseerr: this.seerrEnabled(),
      downloads: this.cfg.radarrUrl !== '' || this.cfg.sonarrUrl !== '' ? 'arr' : this.seerrEnabled() ? 'jellyseerr' : 'none',
      mapped: Boolean(person),
      offline: !this.sample && this.jellyfinEnabled() && this.cfg.jellyfinPublicBase !== '' && this.cfg.signingSecret !== '',
      own_token: Boolean(person?.token),
    };
  }

  /** Image bytes casa holds itself, or null to fetch them from Jellyfin
   *  (always null here; the reviewer demo's sample library overrides it). */
  async localImage(_id: string, _type: string, _tag: string, _w: number): Promise<{ status: number; contentType: string; body: Buffer } | null> {
    return null;
  }

  // ---- library ----

  async libraries(user: string): Promise<Array<{ id: string; name: string; kind: string | null; images: Images }>> {
    const d = await this.jf<{ Items: JfItem[] }>(user, `/UserViews?userId=${this.uid(user)}`);
    return (d.Items ?? [])
      .filter((v) => ['movies', 'tvshows', 'homevideos', 'boxsets', 'mixed', undefined].includes(v.CollectionType))
      .map((v) => ({ id: v.Id, name: v.Name, kind: v.CollectionType ?? null, images: this.images(v) }));
  }

  async resume(user: string, limit = 20): Promise<Item[]> {
    const q = new URLSearchParams({ userId: this.uid(user), limit: String(limit), mediaTypes: 'Video', fields: LIST_FIELDS, enableUserData: 'true', enableImages: 'true' });
    const d = await this.jf<{ Items: JfItem[] }>(user, `/UserItems/Resume?${q}`);
    return (d.Items ?? []).map((i) => this.item(i));
  }

  async nextUp(user: string, limit = 20, seriesId?: string): Promise<Item[]> {
    const q = new URLSearchParams({ userId: this.uid(user), limit: String(limit), fields: LIST_FIELDS, enableUserData: 'true', enableResumable: 'false', disableFirstEpisode: 'false' });
    if (seriesId) q.set('seriesId', seriesId);
    const d = await this.jf<{ Items: JfItem[] }>(user, `/Shows/NextUp?${q}`);
    return (d.Items ?? []).map((i) => this.item(i));
  }

  /**
   * What "play this series" means for THIS person: the episode they are partway
   * through, else their next up (the first episode of a series they never
   * started). null = nothing left (every episode watched).
   */
  async seriesNext(user: string, seriesId: string): Promise<Item | null> {
    const q = new URLSearchParams({ userId: this.uid(user), parentId: seriesId, limit: '1', mediaTypes: 'Video', fields: LIST_FIELDS, enableUserData: 'true' });
    const r = await this.jf<{ Items: JfItem[] }>(user, `/UserItems/Resume?${q}`);
    const inProgress = (r.Items ?? []).find((i) => i.Type === 'Episode');
    if (inProgress) return this.item(inProgress);
    return (await this.nextUp(user, 1, seriesId))[0] ?? null;
  }

  async latest(user: string, libraryId?: string, limit = 20): Promise<Item[]> {
    const q = new URLSearchParams({ userId: this.uid(user), limit: String(limit), fields: LIST_FIELDS, enableUserData: 'true', groupItems: 'true' });
    if (libraryId) q.set('parentId', libraryId);
    const d = await this.jf<JfItem[]>(user, `/Items/Latest?${q}`);
    return (d ?? []).map((i) => this.item(i));
  }

  async libraryItems(user: string, libraryId: string, opts: { start?: number; limit?: number; sort?: string; played?: boolean }): Promise<{ total: number; start: number; items: Item[] }> {
    const SORTS: Record<string, string> = {
      name: 'SortName,ProductionYear',
      added: 'DateCreated,SortName',
      year: 'ProductionYear,PremiereDate,SortName',
      rating: 'CommunityRating,SortName',
      played: 'DatePlayed,SortName',
    };
    const sort = SORTS[opts.sort ?? 'name'] ?? SORTS.name!;
    const order = opts.sort && opts.sort !== 'name' ? 'Descending' : 'Ascending';
    const q = new URLSearchParams({
      userId: this.uid(user), parentId: libraryId, recursive: 'true',
      includeItemTypes: 'Movie,Series,Video', sortBy: sort, sortOrder: order,
      startIndex: String(opts.start ?? 0), limit: String(Math.min(opts.limit ?? 60, 200)),
      fields: LIST_FIELDS, enableUserData: 'true', enableTotalRecordCount: 'true',
    });
    if (opts.played !== undefined) q.set('isPlayed', String(opts.played));
    const d = await this.jf<{ Items: JfItem[]; TotalRecordCount: number; StartIndex: number }>(user, `/Items?${q}`);
    return { total: d.TotalRecordCount ?? 0, start: d.StartIndex ?? 0, items: (d.Items ?? []).map((i) => this.item(i)) };
  }

  async search(user: string, term: string, limit = 30): Promise<Item[]> {
    const q = new URLSearchParams({
      userId: this.uid(user), searchTerm: term, recursive: 'true',
      includeItemTypes: 'Movie,Series,Episode,Video', limit: String(limit),
      fields: LIST_FIELDS, enableUserData: 'true',
    });
    const d = await this.jf<{ Items: JfItem[] }>(user, `/Items?${q}`);
    return (d.Items ?? []).map((i) => this.item(i));
  }

  async itemDetail(user: string, id: string): Promise<ItemDetail> {
    const i = await this.jf<JfItem>(user, `/Items/${encodeURIComponent(id)}?userId=${this.uid(user)}&fields=${DETAIL_FIELDS}`);
    return this.detail(i);
  }

  async seasons(user: string, seriesId: string): Promise<Item[]> {
    const q = new URLSearchParams({ userId: this.uid(user), fields: LIST_FIELDS, enableUserData: 'true' });
    const d = await this.jf<{ Items: JfItem[] }>(user, `/Shows/${encodeURIComponent(seriesId)}/Seasons?${q}`);
    return (d.Items ?? []).map((i) => this.item(i));
  }

  async episodes(user: string, seriesId: string, seasonId?: string): Promise<Item[]> {
    const q = new URLSearchParams({ userId: this.uid(user), fields: LIST_FIELDS, enableUserData: 'true' });
    if (seasonId) q.set('seasonId', seasonId);
    const d = await this.jf<{ Items: JfItem[] }>(user, `/Shows/${encodeURIComponent(seriesId)}/Episodes?${q}`);
    return (d.Items ?? []).map((i) => this.item(i));
  }

  // ---- removing a YouTube download ----

  /** One video file, inside a downloader folder, that Jellyfin lets this person delete.
   *  A path with `..` in it is not inside the folder it starts with. */
  private removable(i: JfItem): boolean {
    const path = i.Path ?? '';
    return i.Type === 'Video' && i.CanDelete === true && path === posix.normalize(path)
      && this.cfg.youtubeRoots.some((root) => path.startsWith(`${root}/`) && path.length > root.length + 1);
  }

  /**
   * Delete a downloaded YouTube video: Jellyfin removes the file and its
   * sidecars. The downloader only fetches links it is sent, so it stays gone.
   * Looked up as the PERSON first (another person's hidden shelf is a 404, and
   * CanDelete is theirs), because the server credential could delete anything.
   */
  async removeVideo(user: string, id: string): Promise<{ id: string; name: string }> {
    const i = await this.jf<JfItem>(user, `/Items/${encodeURIComponent(id)}?userId=${this.uid(user)}&fields=Path,CanDelete`);
    if (!this.removable(i)) {
      throw new MediaError(403, 'forbidden', 'casa', 'Only downloaded YouTube videos you are allowed to delete can be removed');
    }
    await this.jf(user, `/Items/${encodeURIComponent(id)}`, { method: 'DELETE' }, false);
    return { id, name: i.Name };
  }

  /** The upstream URL for an image. Images on Jellyfin are anonymous, so the
   *  server token is not sent; casa's signature is what gates them. */
  imageUpstream(id: string, type: string, tag: string, width: number): string {
    this.needJellyfin();
    const q = new URLSearchParams({ tag, fillWidth: String(width), quality: '90' });
    return `${this.cfg.jellyfinUrl}/Items/${encodeURIComponent(id)}/Images/${type}?${q}`;
  }

  // ---- playback ----

  /**
   * Ask Jellyfin how this phone should play this item, and hand back a URL.
   *
   * The URL points straight at Jellyfin — the LAN address at home, the public
   * tunnel away — so video never flows through casa. It carries a Jellyfin
   * credential (that is how every Jellyfin client's HLS URL works): the
   * person's own token when configured, otherwise casa's server token.
   */
  async play(user: string, itemId: string, req: PlayRequest, onLan: boolean): Promise<PlaySession> {
    const uid = this.uid(user);
    const maxBitrate = onLan || req.quality === 'original' ? this.cfg.homeMaxBitrate : this.cfg.awayMaxBitrate;
    const body: Record<string, unknown> = {
      UserId: uid,
      DeviceProfile: iphoneProfile(maxBitrate),
      MaxStreamingBitrate: maxBitrate,
      EnableDirectPlay: true,
      EnableDirectStream: true,
      EnableTranscoding: true,
      AllowVideoStreamCopy: true,
      AllowAudioStreamCopy: true,
      AutoOpenLiveStream: true,
    };
    if (req.start_sec) body.StartTimeTicks = Math.round(req.start_sec * TICKS);
    // Jellyfin 10.11 silently ignores a chosen track unless the request also
    // names the media source (measured on CT102), so name the one the choice
    // was made from: the item's first, which is what itemDetail() lists.
    const chose = Number.isInteger(req.audio_index) || Number.isInteger(req.subtitle_index);
    const source = req.media_source_id ?? (chose ? (await this.mediaSources(user, itemId))[0]?.Id : undefined);
    if (source) body.MediaSourceId = source;
    // Only what the person chose. Never a default of ours.
    if (Number.isInteger(req.audio_index)) body.AudioStreamIndex = req.audio_index;
    if (Number.isInteger(req.subtitle_index)) body.SubtitleStreamIndex = req.subtitle_index;

    const [d, runtime] = await Promise.all([
      this.jf<{ MediaSources?: JfMediaSource[]; PlaySessionId?: string; ErrorCode?: string }>(
        user, `/Items/${encodeURIComponent(itemId)}/PlaybackInfo?userId=${uid}`,
        { method: 'POST', body: JSON.stringify(body) },
      ),
      this.runtimeOf(user, itemId),
    ]);
    if (d.ErrorCode) throw new MediaError(502, 'upstream_error', 'jellyfin', `Jellyfin cannot play this item (${d.ErrorCode})`);
    const src = (req.media_source_id && d.MediaSources?.find((m) => m.Id === req.media_source_id)) || d.MediaSources?.[0];
    if (!src || !d.PlaySessionId) throw new MediaError(502, 'upstream_error', 'jellyfin', 'Jellyfin returned no playable source for this item');

    const c = classify(src);
    const tok = this.cfg.people[user]?.token || this.cfg.jellyfinToken;
    let relPath: string;
    let kind: 'hls' | 'file';
    if (c.method === 'direct') {
      const q = new URLSearchParams({ static: 'true', mediaSourceId: src.Id, playSessionId: d.PlaySessionId, deviceId: `casa-${user}`, api_key: tok });
      if (src.ETag) q.set('Tag', src.ETag);
      relPath = `/Videos/${encodeURIComponent(itemId)}/stream.${(src.Container ?? 'mp4').split(',')[0]}?${q}`;
      kind = 'file';
    } else if (src.TranscodingUrl) {
      relPath = src.TranscodingUrl.startsWith('/') ? src.TranscodingUrl : `/${src.TranscodingUrl}`;
      kind = 'hls';
    } else {
      throw new MediaError(502, 'upstream_error', 'jellyfin', 'Jellyfin offered neither direct play nor a stream for this item');
    }
    const lan = this.cfg.jellyfinLanBase;
    const pub = this.cfg.jellyfinPublicBase;
    const primary = onLan ? lan : pub || lan;
    const other = onLan ? pub : lan;
    const { audio, subtitles } = Media.tracks(src);
    const subs = (src.MediaStreams ?? []).filter((s) => s.Type === 'Subtitle');
    this.runtimes.set(d.PlaySessionId, runtime);
    return {
      item_id: itemId,
      play_session_id: d.PlaySessionId,
      media_source_id: src.Id,
      ...c,
      kind,
      url: `${primary}${relPath}`,
      alt_url: other && other !== primary ? `${other}${relPath}` : null,
      network: onLan ? 'lan' : 'away',
      max_bitrate: maxBitrate,
      start_sec: req.start_sec ?? 0,
      runtime_sec: runtime,
      audio,
      subtitles: subtitles.map((t) => {
        const s = subs.find((x) => x.Index === t.index);
        return {
          ...t,
          delivery: s?.DeliveryMethod ?? null,
          url: s?.DeliveryMethod === 'External' && s.DeliveryUrl ? `${primary}${s.DeliveryUrl.startsWith('/') ? '' : '/'}${s.DeliveryUrl}` : null,
        };
      }),
      audio_index: Number.isInteger(req.audio_index) ? req.audio_index! : src.DefaultAudioStreamIndex ?? null,
      subtitle_index: Number.isInteger(req.subtitle_index) ? req.subtitle_index! : src.DefaultSubtitleStreamIndex ?? null,
    };
  }

  /** Fill in runtime once (PlaybackInfo does not carry it). */
  async runtimeOf(user: string, itemId: string): Promise<number | null> {
    const i = await this.jf<JfItem>(user, `/Items/${encodeURIComponent(itemId)}?userId=${this.uid(user)}`);
    return sec(i.RunTimeTicks);
  }

  private progressBody(r: ProgressReport, method?: PlayMethod) {
    return {
      ItemId: r.item_id,
      PlaySessionId: r.play_session_id,
      MediaSourceId: r.media_source_id ?? r.item_id,
      PositionTicks: Math.max(0, Math.round(r.position_sec * TICKS)),
      IsPaused: r.paused ?? false,
      CanSeek: true,
      ...(Number.isInteger(r.audio_index) ? { AudioStreamIndex: r.audio_index } : {}),
      ...(Number.isInteger(r.subtitle_index) ? { SubtitleStreamIndex: r.subtitle_index } : {}),
      PlayMethod: (method ?? r.method) === 'direct' ? 'DirectPlay' : (method ?? r.method) === 'remux' ? 'DirectStream' : 'Transcode',
    };
  }

  private owner: { at: number; id: string | null } | null = null;

  /**
   * Whose credential is CASA_JELLYFIN_TOKEN? null for a real API key (Jellyfin
   * answers /Users/Me with 400: a key has no user), otherwise that user's id.
   *
   * This matters. On 2026-12-02 casa's token was Devon's own user token, and a
   * playback report is credited to the token's user, not to `userId` — so
   * reporting Vida's film under it would have written her progress into
   * Devon's history. Re-checked hourly so a swapped key is noticed.
   */
  async serverTokenOwner(): Promise<string | null> {
    if (this.owner && Date.now() - this.owner.at < 3_600_000) return this.owner.id;
    this.needJellyfin();
    let res: Response;
    try {
      res = await this.f(`${this.cfg.jellyfinUrl}/Users/Me`, { headers: this.jfAuth(null), signal: AbortSignal.timeout(TIMEOUT) });
    } catch (e) {
      throw new MediaError(502, 'upstream_unreachable', 'jellyfin', `jellyfin is unreachable (${(e as Error).message})`);
    }
    let id: string | null = null;
    if (res.ok) {
      const me = (await res.json().catch(() => ({}))) as { Id?: string };
      id = (me.Id ?? '').replace(/-/g, '').toLowerCase() || null;
    } else if (res.status === 401) {
      throw new MediaError(502, 'upstream_error', 'jellyfin', "jellyfin refused casa's credential (HTTP 401)");
    }
    this.owner = { at: Date.now(), id };
    return id;
  }

  /**
   * How a person's playback reaches Jellyfin:
   *  - own_token:  their own token; Jellyfin credits them and keeps resume itself.
   *  - server_user: the server token IS theirs; same as above.
   *  - server_key: a real API key; the session has no user, so casa writes the
   *                person's resume point itself (UserData by userId).
   *  - withheld:   the server token belongs to SOMEBODY ELSE. The session report
   *                is withheld (it would land in the other person's history);
   *                casa still writes this person's resume point. Visible in
   *                every report response and in /status.
   */
  async reportMode(user: string): Promise<'own_token' | 'server_user' | 'server_key' | 'withheld'> {
    const p = this.person(user);
    if (p.token) return 'own_token';
    const owner = await this.serverTokenOwner();
    if (owner === null) return 'server_key';
    return owner === p.jellyfinUserId ? 'server_user' : 'withheld';
  }

  private async saveResume(user: string, r: ProgressReport, final: boolean, mode: string): Promise<void> {
    if (mode === 'own_token' || mode === 'server_user') return;
    let runtime = this.runtimes.get(r.play_session_id);
    if (runtime === undefined || runtime === null) {
      runtime = await this.runtimeOf(user, r.item_id);
      this.runtimes.set(r.play_session_id, runtime);
    }
    const w = resumeWrite(r.position_sec, runtime);
    if (!w) return;
    // Mid-play, never mark played; that is the stop's decision.
    if (!final && w.Played) return;
    await this.jf(user, `/UserItems/${encodeURIComponent(r.item_id)}/UserData?userId=${this.uid(user)}`, {
      method: 'POST',
      body: JSON.stringify({ ...w, LastPlayedDate: new Date().toISOString() }),
    });
  }

  async reportStart(user: string, r: ProgressReport): Promise<ReportResult> {
    const mode = await this.reportMode(user);
    if (mode !== 'withheld') await this.jf(user, '/Sessions/Playing', { method: 'POST', body: JSON.stringify(this.progressBody(r)) }, false);
    return reportResult(mode);
  }

  async reportProgress(user: string, r: ProgressReport): Promise<ReportResult> {
    const mode = await this.reportMode(user);
    if (mode !== 'withheld') await this.jf(user, '/Sessions/Playing/Progress', { method: 'POST', body: JSON.stringify({ ...this.progressBody(r), EventName: 'TimeUpdate' }) }, false);
    await this.saveResume(user, r, false, mode);
    return reportResult(mode);
  }

  /** Stopped also ends Jellyfin's ffmpeg for this session; never skip it. */
  async reportStopped(user: string, r: ProgressReport): Promise<ReportResult> {
    const mode = await this.reportMode(user);
    try {
      if (mode !== 'withheld') {
        await this.jf(user, '/Sessions/Playing/Stopped', { method: 'POST', body: JSON.stringify(this.progressBody(r)) }, false);
      } else {
        // Still stop the transcode, without a playstate report.
        await this.jf(null, `/Videos/ActiveEncodings?deviceId=casa-${encodeURIComponent(user)}&playSessionId=${encodeURIComponent(r.play_session_id)}`, { method: 'DELETE' }, false);
      }
      await this.saveResume(user, r, true, mode);
    } finally {
      this.runtimes.delete(r.play_session_id);
    }
    return reportResult(mode);
  }

  // ---- remote control of another Jellyfin client (Play on TV, src/tv-play.ts) ----
  //
  // These act with casa's SERVER credential: listing and driving other clients'
  // sessions is an administrator's job, and the TV's session belongs to whoever
  // is signed in on the TV, not to the casa person pressing the button.

  /** Every live session Jellyfin knows. */
  async sessions(): Promise<JfSession[]> {
    return (await this.jf<JfSession[]>(null, '/Sessions')) ?? [];
  }

  /** The item's media sources with their streams (for choosing audio/subtitles before PlayNow). */
  async mediaSources(user: string, id: string): Promise<JfMediaSource[]> {
    const i = await this.jf<JfItem>(user, `/Items/${encodeURIComponent(id)}?userId=${this.uid(user)}&fields=MediaSources,MediaStreams`);
    return i.MediaSources ?? [];
  }

  /** PlayNow on a remote session; extra ids are queued after the first. */
  async sessionPlay(sessionId: string, itemIds: string[], startTicks: number, streams?: { mediaSourceId?: string; audioIndex?: number; subtitleIndex?: number }): Promise<void> {
    const q = new URLSearchParams({ playCommand: 'PlayNow', itemIds: itemIds.join(',') });
    if (startTicks > 0) q.set('startPositionTicks', String(Math.round(startTicks)));
    if (streams?.mediaSourceId) q.set('mediaSourceId', streams.mediaSourceId);
    if (streams?.audioIndex !== undefined) q.set('audioStreamIndex', String(streams.audioIndex));
    if (streams?.subtitleIndex !== undefined) q.set('subtitleStreamIndex', String(streams.subtitleIndex));
    await this.jf(null, `/Sessions/${encodeURIComponent(sessionId)}/Playing?${q}`, { method: 'POST' }, false);
  }

  /** Pause, Unpause, PlayPause, Stop, Seek (absolute ticks), NextTrack, PreviousTrack. */
  async sessionPlaystate(sessionId: string, command: string, seekTicks?: number): Promise<void> {
    const q = seekTicks !== undefined ? `?seekPositionTicks=${Math.max(0, Math.round(seekTicks))}` : '';
    await this.jf(null, `/Sessions/${encodeURIComponent(sessionId)}/Playing/${encodeURIComponent(command)}${q}`, { method: 'POST' }, false);
  }

  /** A general command: VolumeUp, VolumeDown, ToggleMute. */
  async sessionCommand(sessionId: string, command: string): Promise<void> {
    await this.jf(null, `/Sessions/${encodeURIComponent(sessionId)}/Command/${encodeURIComponent(command)}`, { method: 'POST' }, false);
  }

  /** A general command with arguments: SetVolume {Volume}, SetAudioStreamIndex {Index}, SetSubtitleStreamIndex {Index}. */
  async sessionCommandWith(sessionId: string, name: string, args: Record<string, string>): Promise<void> {
    await this.jf(null, `/Sessions/${encodeURIComponent(sessionId)}/Command`, { method: 'POST', body: JSON.stringify({ Name: name, Arguments: args }) }, false);
  }

  /**
   * Write a resume point (or "watched") into THIS person's own Jellyfin user,
   * for playback that happened under someone else's session (the TV's).
   * Same thresholds as Jellyfin's: under 5% leaves the old point alone.
   */
  async writeResume(user: string, itemId: string, positionSec: number, played = false, at = new Date()): Promise<boolean> {
    const w = played ? { PlaybackPositionTicks: 0, Played: true } : resumeWrite(positionSec, await this.runtimeOf(user, itemId));
    if (!w) return false;
    await this.jf(user, `/UserItems/${encodeURIComponent(itemId)}/UserData?userId=${this.uid(user)}`, {
      method: 'POST',
      body: JSON.stringify({ ...w, LastPlayedDate: at.toISOString() }),
    });
    return true;
  }

  // ---- offline downloads (rules in src/movies-offline.ts) ----

  private async downloadSource(user: string, id: string, sourceId?: string): Promise<{ item: Item; src: JfMediaSource; runtime: number | null }> {
    const i = await this.jf<JfItem>(user, `/Items/${encodeURIComponent(id)}?userId=${this.uid(user)}&fields=${DETAIL_FIELDS}`);
    if (i.Type !== 'Movie' && i.Type !== 'Episode') throw new MediaError(400, 'bad_request', 'casa', 'only films and episodes can be downloaded');
    const src = sourceId ? i.MediaSources?.find((m) => m.Id === sourceId) : i.MediaSources?.[0];
    if (!src) throw new MediaError(404, 'not_found', 'jellyfin', 'Jellyfin has no file for this title');
    return { item: this.item(i), src, runtime: sec(i.RunTimeTicks) };
  }

  /** The sizes this title can be downloaded in, and its tracks. */
  async downloadChoices(user: string, id: string, audioIndex?: number) {
    const { item, src, runtime } = await this.downloadSource(user, id);
    const { audio, subtitles } = Media.tracks(src);
    return {
      item, options: downloadOptions(src, runtime, audioIndex),
      audio, subtitles: subtitles.filter((t) => !t.image),
      image_subtitles: subtitles.filter((t) => t.image).length,
    };
  }

  /**
   * Agree on one download and give the phone a ticket for it. Nothing runs on
   * Jellyfin yet: the phone queues it and calls downloadStart when its turn
   * comes, so a season does not hold a conversion open per episode.
   */
  async downloadTicket(user: string, id: string, req: { quality: DownloadQuality; audio_index?: number; subtitle_index?: number }) {
    if (this.cfg.signingSecret === '') throw new MediaError(503, 'not_configured', 'casa', 'CASA_SIGNING_SECRET is not set, so downloads are off');
    if (this.cfg.jellyfinPublicBase === '') throw new MediaError(503, 'not_configured', 'jellyfin', 'Jellyfin has no public https address configured, which iPhone downloads need');
    const { item, src, runtime } = await this.downloadSource(user, id);
    const plan = this.planOrThrow(src, runtime, req.quality, req.audio_index);
    const { audio, subtitles } = this.downloadTracks(src, req.audio_index, req.subtitle_index);
    const ticket: Ticket = { user, item: id, source: src.Id, quality: req.quality, audio: audio?.index, subtitle: subtitles?.index };
    return { ticket: mintTicket(this.cfg.signingSecret, ticket), person: user, item, ...plan, audio, subtitle: subtitles };
  }

  private planOrThrow(src: JfMediaSource, runtime: number | null, quality: DownloadQuality, audio?: number): DownloadPlan {
    const plan = planDownload(src, runtime, quality, audio);
    if ('unavailable' in plan) throw new MediaError(422, 'unavailable', 'casa', plan.unavailable);
    return plan;
  }

  private downloadTracks(src: JfMediaSource, audioIndex?: number, subtitleIndex?: number): { audio: Track | null; subtitles: Track | null } {
    const t = Media.tracks(src);
    const audio = audioIndex === undefined ? null : t.audio.find((x) => x.index === audioIndex);
    if (audio === undefined) throw new MediaError(400, 'bad_request', 'casa', 'this file has no such audio track');
    if (subtitleIndex === undefined || subtitleIndex < 0) return { audio, subtitles: null };
    const s = src.MediaStreams?.find((x) => x.Index === subtitleIndex && x.Type === 'Subtitle');
    if (!s) throw new MediaError(400, 'bad_request', 'casa', 'this file has no such subtitle track');
    if (!textSubtitle(s)) throw new MediaError(422, 'unavailable', 'casa', 'these subtitles are pictures, which cannot be saved with a download');
    return { audio, subtitles: t.subtitles.find((x) => x.index === subtitleIndex)! };
  }

  /** The phone's turn has come: check the limits, then ask Jellyfin for the stream. */
  async downloadStart(t: Ticket, phone: string) {
    const uid = this.uid(t.user);
    const { item, src, runtime } = await this.downloadSource(t.user, t.item, t.source);
    const plan = this.planOrThrow(src, runtime, t.quality, t.audio);
    const { subtitles } = this.downloadTracks(src, t.audio, t.subtitle);
    const lease = this.leases.take(t.user, phone, item.name, plan.estimated_bytes);
    if ('busy' in lease) throw new MediaError(409, 'busy', 'casa', lease.busy);
    try {
      const disk = await this.jf<{ TranscodingTempFolder?: { FreeSpace?: number } }>(null, '/System/Info/Storage');
      const free = disk.TranscodingTempFolder?.FreeSpace;
      if (typeof free !== 'number') throw new MediaError(502, 'upstream_error', 'jellyfin', 'Jellyfin did not say how much disk space it has left');
      const need = plan.estimated_bytes + this.leases.reserved(lease.id) + DISK_FLOOR_BYTES;
      if (free < need) {
        throw new MediaError(507, 'no_space', 'jellyfin', `the media server has ${(free / 1e9).toFixed(1)} GB free and this download needs ${(need / 1e9).toFixed(1)} GB there while it runs`);
      }
      // Copying: no bitrate limit, or Jellyfin would convert after all.
      const max = plan.copy ? this.cfg.homeMaxBitrate : plan.video_bitrate;
      const d = await this.jf<{ MediaSources?: JfMediaSource[]; PlaySessionId?: string; ErrorCode?: string }>(
        t.user, `/Items/${encodeURIComponent(t.item)}/PlaybackInfo?userId=${uid}`,
        { method: 'POST', body: JSON.stringify({
          UserId: uid, MediaSourceId: src.Id, DeviceProfile: downloadProfile(plan, max), MaxStreamingBitrate: max,
          EnableDirectPlay: false, EnableDirectStream: false, EnableTranscoding: true,
          AllowVideoStreamCopy: true, AllowAudioStreamCopy: true,
          ...(t.audio === undefined ? {} : { AudioStreamIndex: t.audio }),
          SubtitleStreamIndex: t.subtitle ?? -1,
        }) },
      );
      const got = d.MediaSources?.find((m) => m.Id === src.Id);
      if (d.ErrorCode || !got?.TranscodingUrl || !d.PlaySessionId) {
        throw new MediaError(502, 'upstream_error', 'jellyfin', `Jellyfin offered no download stream for this title${d.ErrorCode ? ` (${d.ErrorCode})` : ''}`);
      }
      const c = classify(got);
      if (plan.copy && c.video_transcoded) {
        throw new MediaError(422, 'unavailable', 'jellyfin', `Jellyfin would convert this video instead of copying it (${c.reasons.join(', ')})`);
      }
      return {
        download_id: `${lease.id}.${d.PlaySessionId}`,
        url: `${this.cfg.jellyfinPublicBase}${downloadPath(got.TranscodingUrl, plan, downloadDevice(lease.id), subtitles !== null)}`,
        person: t.user, item, ...plan, method: c.method, subtitle: subtitles,
      };
    } catch (e) {
      this.leases.release(lease.id);
      throw e;
    }
  }

  /** Finished, failed or cancelled: free the place and Jellyfin's temporary copy. */
  async downloadEnd(downloadId: string): Promise<void> {
    const m = DOWNLOAD_ID.exec(downloadId);
    if (!m) throw new MediaError(400, 'bad_request', 'casa', 'not a download id');
    await this.jf(null, `/Videos/ActiveEncodings?deviceId=${downloadDevice(m[1]!)}&playSessionId=${m[2]}`, { method: 'DELETE' }, false);
    this.leases.release(m[1]!);
  }

  /**
   * What was watched on the phone while offline, oldest first. Safe to send
   * again: an event is applied only if it is later than what Jellyfin has, and
   * a partly watched one never makes a watched title unwatched.
   */
  async offlineProgress(events: Array<OfflineEvent & { to: Ticket }>, now = Date.now()): Promise<OfflineResult[]> {
    const out: OfflineResult[] = [];
    for (const e of [...events].sort((a, b) => Date.parse(a.occurred_at) - Date.parse(b.occurred_at))) {
      const at = Date.parse(e.occurred_at);
      const done = (result: OfflineResult['result'], reason?: string) => { out.push({ event_id: e.event_id, result, ...(reason ? { reason } : {}) }); };
      if (at > now + CLOCK_SKEW_MS) { done('rejected', 'the phone\'s clock was ahead, so this position cannot be placed in time'); continue; }
      try {
        const last = await this.lastPlayed(e.to.user, e.to.item);
        if (last !== null && at <= last) done('older');
        else done(await this.writeResume(e.to.user, e.to.item, e.position_sec, e.played, new Date(at)) ? 'applied' : 'ignored');
      } catch (err) {
        if (!(err instanceof MediaError) || err.code !== 'not_found') throw err;
        done('gone', 'this title is no longer in the library');
      }
    }
    return out;
  }

  /** When this person last played it, in ms; null if never. */
  protected async lastPlayed(user: string, id: string): Promise<number | null> {
    const i = await this.jf<JfItem>(user, `/Items/${encodeURIComponent(id)}?userId=${this.uid(user)}`);
    const at = Date.parse(i.UserData?.LastPlayedDate ?? '');
    return Number.isFinite(at) ? at : null;
  }

  // ---- Jellyseerr ----

  private async seerr<T>(user: string | null, path: string, init: RequestInit = {}): Promise<T> {
    this.needSeerr();
    const headers: Record<string, string> = { 'X-Api-Key': this.cfg.seerrKey, Accept: 'application/json' };
    if (init.body) headers['Content-Type'] = 'application/json';
    if (user !== null) headers['X-API-User'] = String(await this.seerrUser(user));
    return call<T>(this.f, 'jellyseerr', `${this.cfg.seerrUrl}/api/v1${path}`, { ...init, headers });
  }

  /** The person's Jellyseerr id: configured, or found by their Jellyfin user id. */
  async seerrUser(user: string): Promise<number> {
    const p = this.person(user);
    if (p.seerrUserId) return p.seerrUserId;
    const cached = this.seerrIds.get(p.jellyfinUserId);
    if (cached) return cached;
    const d = await this.seerr<{ results: Array<{ id: number; jellyfinUserId?: string }> }>(null, '/user?take=100');
    for (const u of d.results ?? []) {
      if (u.jellyfinUserId) this.seerrIds.set(u.jellyfinUserId.replace(/-/g, '').toLowerCase(), u.id);
    }
    const id = this.seerrIds.get(p.jellyfinUserId);
    if (!id) throw new MediaError(403, 'no_media_user', 'jellyseerr', `casa user "${user}" has no Jellyseerr account linked to their Jellyfin user`);
    return id;
  }

  /** Radarr + Sonarr download queues, keyed by TMDB id. null = not configured. */
  async queue(): Promise<QueueMap | null> {
    const haveR = this.cfg.radarrUrl !== '' && this.cfg.radarrKey !== '';
    const haveS = this.cfg.sonarrUrl !== '' && this.cfg.sonarrKey !== '';
    if (!haveR && !haveS) return null;
    if (this.queueCache && Date.now() - this.queueCache.at < 10_000) return this.queueCache.map;
    const map: QueueMap = new Map();
    const add = (key: string, size = 0, left = 0, eta: string | null = null) => {
      const cur = map.get(key) ?? { size: 0, left: 0, eta: null };
      cur.size += size; cur.left += left;
      if (eta && (!cur.eta || eta > cur.eta)) cur.eta = eta;
      map.set(key, cur);
    };
    type Q = { records: Array<{ size?: number; sizeleft?: number; estimatedCompletionTime?: string; movie?: { tmdbId?: number }; series?: { tmdbId?: number } }> };
    const jobs: Promise<void>[] = [];
    if (haveR) jobs.push(call<Q>(this.f, 'radarr', `${this.cfg.radarrUrl}/api/v3/queue?pageSize=200&includeMovie=true`, { headers: { 'X-Api-Key': this.cfg.radarrKey } })
      .then((q) => { for (const r of q.records ?? []) if (r.movie?.tmdbId) add(`movie:${r.movie.tmdbId}`, r.size, r.sizeleft, r.estimatedCompletionTime ?? null); }));
    if (haveS) jobs.push(call<Q>(this.f, 'sonarr', `${this.cfg.sonarrUrl}/api/v3/queue?pageSize=200&includeSeries=true`, { headers: { 'X-Api-Key': this.cfg.sonarrKey } })
      .then((q) => { for (const r of q.records ?? []) if (r.series?.tmdbId) add(`tv:${r.series.tmdbId}`, r.size, r.sizeleft, r.estimatedCompletionTime ?? null); }));
    await Promise.all(jobs);
    this.queueCache = { at: Date.now(), map };
    return map;
  }

  private discoverTitle(r: SeerrResult, queue: QueueMap | null, me: number | null): DiscoverTitle | null {
    if (r.mediaType !== 'movie' && r.mediaType !== 'tv') return null;
    const date = r.releaseDate ?? r.firstAirDate ?? '';
    return {
      type: r.mediaType,
      tmdb_id: r.id,
      title: r.title ?? r.name ?? r.originalTitle ?? '',
      year: /^\d{4}/.test(date) ? Number(date.slice(0, 4)) : null,
      overview: r.overview || null,
      poster: r.posterPath ? `${TMDB_IMG}/w342${r.posterPath}` : null,
      backdrop: r.backdropPath ? `${TMDB_IMG}/w1280${r.backdropPath}` : null,
      vote: r.voteAverage ?? null,
      status: titleStatus(r.mediaType, r.id, r.mediaInfo, queue, me),
    };
  }

  async discover(user: string, kind: string, page = 1): Promise<{ page: number; total_pages: number; results: DiscoverTitle[] }> {
    const PATHS: Record<string, string> = {
      trending: '/discover/trending', movies: '/discover/movies', tv: '/discover/tv',
      upcoming_movies: '/discover/movies/upcoming', upcoming_tv: '/discover/tv/upcoming',
    };
    const path = PATHS[kind];
    if (!path) throw new MediaError(400, 'bad_request', 'casa', `kind must be one of ${Object.keys(PATHS).join(', ')}`);
    const [d, queue, me] = await Promise.all([
      this.seerr<{ page: number; totalPages: number; results: SeerrResult[] }>(user, `${path}?page=${page}`),
      this.queue(),
      this.seerrUser(user),
    ]);
    return { page: d.page, total_pages: d.totalPages, results: (d.results ?? []).map((r) => this.discoverTitle(r, queue, me)).filter((x): x is DiscoverTitle => x !== null) };
  }

  async discoverSearch(user: string, q: string, page = 1): Promise<{ page: number; total_pages: number; results: DiscoverTitle[] }> {
    // Jellyseerr wants RFC3986 encoding; encodeURIComponent leaves !'()* bare.
    const enc = encodeURIComponent(q).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
    const [d, queue, me] = await Promise.all([
      this.seerr<{ page: number; totalPages: number; results: SeerrResult[] }>(user, `/search?query=${enc}&page=${page}`),
      this.queue(),
      this.seerrUser(user),
    ]);
    return { page: d.page, total_pages: d.totalPages, results: (d.results ?? []).map((r) => this.discoverTitle(r, queue, me)).filter((x): x is DiscoverTitle => x !== null) };
  }

  /** One title, with its status and (for a show) its seasons. */
  async title(user: string, type: 'movie' | 'tv', tmdbId: number): Promise<DiscoverTitle & { seasons?: Array<{ season: number; name: string; episodes: number; status: Availability }>; runtime_min: number | null; genres: string[] }> {
    const [d, queue, me] = await Promise.all([
      this.seerr<SeerrResult & { runtime?: number; episodeRunTime?: number[]; genres?: Array<{ name: string }>; seasons?: Array<{ seasonNumber: number; name: string; episodeCount: number }>; mediaInfo?: SeerrMediaInfo & { seasons?: Array<{ seasonNumber: number; status: number }> } }>(user, `/${type}/${tmdbId}`),
      this.queue(),
      this.seerrUser(user),
    ]);
    const base = this.discoverTitle({ ...d, id: tmdbId, mediaType: type }, queue, me)!;
    const out: DiscoverTitle & { seasons?: Array<{ season: number; name: string; episodes: number; status: Availability }>; runtime_min: number | null; genres: string[] } = {
      ...base,
      runtime_min: d.runtime ?? d.episodeRunTime?.[0] ?? null,
      genres: (d.genres ?? []).map((g) => g.name),
    };
    if (type === 'tv') {
      const seasonStatus = new Map((d.mediaInfo?.seasons ?? []).map((s) => [s.seasonNumber, s.status]));
      out.seasons = (d.seasons ?? []).filter((s) => s.seasonNumber > 0).map((s) => {
        const st = seasonStatus.get(s.seasonNumber);
        const status: Availability = st === 5 ? 'available' : st === 4 ? 'partial' : st === 2 || st === 3 ? 'requested' : 'not_available';
        return { season: s.seasonNumber, name: s.name, episodes: s.episodeCount, status };
      });
    }
    return out;
  }

  /**
   * File a request as the person. Jellyseerr applies their own permissions
   * (auto-approve or not) because it sees their user, not the API key's owner.
   */
  async request(user: string, type: 'movie' | 'tv', tmdbId: number, seasons?: number[] | 'all'): Promise<{ id: number; state: RequestState; status: TitleStatus }> {
    const body: Record<string, unknown> = { mediaType: type, mediaId: tmdbId };
    if (type === 'tv') body.seasons = seasons && seasons !== 'all' && seasons.length ? seasons : 'all';
    const r = await this.seerr<{ id: number; status: number; media?: SeerrMediaInfo }>(user, '/request', { method: 'POST', body: JSON.stringify(body) });
    const me = await this.seerrUser(user);
    const info: SeerrMediaInfo = { ...(r.media ?? {}), requests: [{ id: r.id, status: r.status, requestedBy: { id: me } }] };
    return { id: r.id, state: SEERR_REQ[r.status] ?? 'pending', status: titleStatus(type, tmdbId, info, await this.queue(), me) };
  }

  /** The person's own requests, newest first, with live status. */
  async myRequests(user: string, take = 30): Promise<Array<{ id: number; type: 'movie' | 'tv'; tmdb_id: number; title: string | null; poster: string | null; requested_at: string | null; status: TitleStatus }>> {
    const me = await this.seerrUser(user);
    const [d, queue] = await Promise.all([
      this.seerr<{ results: Array<{ id: number; type: 'movie' | 'tv'; status: number; createdAt?: string; media: SeerrMediaInfo & { tmdbId: number } }> }>(user, `/request?take=${take}&sort=added&requestedBy=${me}`),
      this.queue(),
    ]);
    const rows = d.results ?? [];
    // Request rows carry no title or poster; fetch them in parallel, a failure becomes null.
    const titles = await Promise.all(rows.map((r) =>
      this.seerr<{ title?: string; name?: string; posterPath?: string | null }>(user, `/${r.type}/${r.media.tmdbId}`)
        .then((t) => ({ title: t.title ?? t.name ?? null, poster: t.posterPath ? `${TMDB_IMG}/w185${t.posterPath}` : null }))
        .catch(() => null)));
    return rows.map((r, i) => ({
      id: r.id,
      type: r.type,
      tmdb_id: r.media.tmdbId,
      title: titles[i]?.title ?? null,
      poster: titles[i]?.poster ?? null,
      requested_at: r.createdAt ?? null,
      status: titleStatus(r.type, r.media.tmdbId, { ...r.media, requests: [{ id: r.id, status: r.status, requestedBy: { id: me }, createdAt: r.createdAt }] }, queue, me),
    }));
  }
}
