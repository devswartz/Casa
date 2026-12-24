/**
 * Offline downloads for the CasaHub app: the rules, kept apart from the
 * Jellyfin calls (src/movies.ts) and the routes (src/movies-routes.ts).
 * Design: docs/manager/offline-downloads.md. Contract: docs/movies-tv-api.md.
 *
 * The phone downloads an HLS stream straight from Jellyfin. casa answers a few
 * small JSON questions and keeps no video, and no list of what is on a phone.
 */
import { randomBytes } from 'node:crypto';
import { sign, verify } from './sign.js';
import {
  IMAGE_SUBTITLES, IPHONE_RANGES, iphoneProfile, type DeviceProfile, type ProfileCondition,
} from './media-profile.js';
import type { JfMediaSource, JfStream } from './movies.js';

// ---------------------------------------------------------------- quality ---

export type DownloadQuality = 'standard' | 'small' | 'original';
export const DOWNLOAD_QUALITIES: DownloadQuality[] = ['standard', 'small', 'original'];

/** 'original' keeps the file's own video, so only for files up to this size:
 *  Jellyfin holds the whole copy on its root disk while the phone fetches it. */
export const ORIGINAL_MAX_BYTES = 6_000_000_000;
/** A source up to this much over the target is copied: re-encoding it would
 *  cost quality and time to save next to nothing. */
const COPY_SLACK = 1.25;

/**
 * `nominal` is the bitrate we want. `gate` is Jellyfin's own rule
 * (ResolutionNormalizer, 10.11.11): whatever MaxWidth asks for, an H.264
 * conversion comes out a size smaller unless its bitrate, scaled to 30 fps,
 * is ABOVE this. Measured on CT102: 4 Mbit/s with MaxWidth=1920 gave 720p.
 */
const SIZES = {
  standard: { width: 1920, height: 1080, nominal: 4_000_000, gate: 6_000_000 },
  small: { width: 1280, height: 720, nominal: 2_000_000, gate: 3_000_000 },
} as const;

/** The lowest video bitrate, at or above nominal, that really gives this size. */
export function videoRate(quality: 'standard' | 'small', fps: number | null | undefined): number {
  const f = fps && fps > 0 ? fps : 30;
  const scale = f <= 30 ? f / 30 : Math.sqrt(f / 30);
  const { nominal, gate } = SIZES[quality];
  return Math.max(nominal, Math.ceil((gate * scale * 1.01) / 1000) * 1000);
}

const video = (src: JfMediaSource): JfStream | undefined => src.MediaStreams?.find((s) => s.Type === 'Video');
const audioOf = (src: JfMediaSource, index?: number): JfStream | undefined => {
  const all = (src.MediaStreams ?? []).filter((s) => s.Type === 'Audio');
  return all.find((s) => s.Index === (index ?? src.DefaultAudioStreamIndex)) ?? all[0];
};
const DOWNLOAD_AUDIO = ['aac', 'eac3', 'ac3'];

/** Can the phone play this video as it is? Jellyfin has the final say. */
function playableAsIs(v: JfStream): boolean {
  const range = v.VideoRangeType || 'SDR';
  if (v.IsInterlaced) return false;
  if (v.Codec === 'h264') return (v.BitDepth ?? 8) <= 8 && range === 'SDR';
  return v.Codec === 'hevc' && (v.BitDepth ?? 8) <= 10 && IPHONE_RANGES.includes(range);
}

export interface DownloadPlan {
  quality: DownloadQuality;
  /** The file's own video, untouched. False: converted to H.264. */
  copy: boolean;
  /** Height of the picture the phone gets. */
  height: number | null;
  video_bitrate: number;
  estimated_bytes: number;
}

/** What this quality means for this file, or the reason it cannot be had. */
export function planDownload(
  src: JfMediaSource, runtimeSec: number | null, quality: DownloadQuality, audioIndex?: number,
): DownloadPlan | { unavailable: string } {
  const v = video(src);
  if (!v) return { unavailable: 'Jellyfin lists no video in this file' };
  if (!runtimeSec || runtimeSec <= 0) return { unavailable: 'Jellyfin does not know how long this is, so its size cannot be estimated' };
  const a = audioOf(src, audioIndex);
  const audioRate = a && DOWNLOAD_AUDIO.includes(a.Codec ?? '') ? Math.min(a.BitRate ?? 256_000, 768_000) : 256_000;
  const bytes = (rate: number) => Math.round((rate * runtimeSec) / 8);
  const asIs = playableAsIs(v);
  const srcRate = v.BitRate ?? src.Bitrate ?? (src.Size ? (src.Size * 8) / runtimeSec : Infinity);
  const copied = (): DownloadPlan => {
    const est = bytes(srcRate + audioRate);
    return {
      quality, copy: true, height: v.Height ?? null, video_bitrate: srcRate,
      estimated_bytes: src.Size ? Math.min(est, src.Size) : est,
    };
  };
  if (quality === 'original') {
    if (!asIs) return { unavailable: 'an iPhone cannot play the original video; choose another quality' };
    if (!src.Size) return { unavailable: 'Jellyfin does not know the size of the original file' };
    if (src.Size > ORIGINAL_MAX_BYTES) {
      return { unavailable: `the original is ${(src.Size / 1e9).toFixed(1)} GB; originals can be downloaded up to ${ORIGINAL_MAX_BYTES / 1e9} GB` };
    }
    return copied();
  }
  // Measured on CT102 (10.11.11): this machine has no AV1 decoder, and Jellyfin's
  // software path hands the HDR colours on unconverted, so the copy looks washed out.
  if (v.Codec === 'av1' && (v.VideoRangeType || 'SDR') !== 'SDR') {
    return { unavailable: 'the server cannot convert AV1 video in HDR without spoiling its colours' };
  }
  const size = SIZES[quality];
  const rate = videoRate(quality, v.RealFrameRate ?? v.AverageFrameRate);
  if (asIs && (v.Width ?? Infinity) <= SIZES.standard.width && srcRate <= rate * COPY_SLACK) return copied();
  const scale = Math.min(1, size.width / (v.Width || size.width), size.height / (v.Height || size.height));
  return {
    quality, copy: false, height: v.Height ? 2 * Math.round((v.Height * scale) / 2) : null,
    video_bitrate: rate, estimated_bytes: bytes(rate + audioRate),
  };
}

/** The choices worth offering: a second name for the same copied file is not one. */
export function downloadOptions(src: JfMediaSource, runtimeSec: number | null, audioIndex?: number): Array<DownloadPlan | { quality: DownloadQuality; unavailable: string }> {
  const out = DOWNLOAD_QUALITIES.map((quality) => ({ quality, ...planDownload(src, runtimeSec, quality, audioIndex) }));
  const std = out[0]!;
  if (!('copy' in std) || !std.copy) return out;
  return out.filter((o) => o.quality === 'standard' || (o.quality === 'small' && 'copy' in o && !o.copy));
}

/** Only text subtitles can be saved beside the video. */
export const textSubtitle = (s: JfStream): boolean =>
  s.Type === 'Subtitle' && !IMAGE_SUBTITLES.includes((s.Codec ?? '').toLowerCase());

/** The phone, described for a download: HLS only, and never burn anything in. */
export function downloadProfile(plan: DownloadPlan, maxBitrate: number): DeviceProfile {
  const base = iphoneProfile(maxBitrate);
  const max = (Property: string, n: number): ProfileCondition => ({ Condition: 'LessThanEqual', Property, Value: String(n), IsRequired: false });
  const size = plan.quality === 'small' ? SIZES.small : SIZES.standard;
  return {
    ...base,
    Name: 'casa iPhone download',
    DirectPlayProfiles: [],
    TranscodingProfiles: base.TranscodingProfiles.map((t) => ({
      ...t,
      // H.264 first: it is what a conversion makes. HEVC is there to be copied.
      VideoCodec: plan.copy ? 'h264,hevc' : 'h264',
      AudioCodec: DOWNLOAD_AUDIO.join(','),
      BreakOnNonKeyFrames: false,
    })),
    CodecProfiles: plan.copy
      ? base.CodecProfiles
      : [...base.CodecProfiles, { Type: 'Video', Conditions: [max('Width', size.width), max('Height', size.height)] }],
    SubtitleProfiles: base.SubtitleProfiles.filter((s) => s.Method === 'Hls'),
  };
}

/** Jellyfin's stream URL, with the bitrate and subtitles this download needs. */
export function downloadPath(transcodingUrl: string, plan: DownloadPlan, deviceId: string, subtitle: boolean): string {
  const [path, query = ''] = transcodingUrl.split('?');
  const q = new URLSearchParams(query);
  for (const k of [...q.keys()]) if (k.toLowerCase() === 'deviceid') q.delete(k);
  q.set('DeviceId', deviceId);
  if (!plan.copy) q.set('VideoBitrate', String(plan.video_bitrate));
  if (subtitle) q.set('SubtitleMethod', 'Hls');
  return `${path!.startsWith('/') ? '' : '/'}${path}?${q}`;
}

// ---------------------------------------------------------------- tickets ---

/**
 * A ticket lets one phone fetch ONE title for ONE person, and report where
 * they stopped watching it. It exists because a queue runs while the app is in
 * the background, where there is no web page and so no session cookie, and
 * because lifting that cookie into native code was ruled out for the location
 * collector (src/devicecreds.ts). It also fixes the person: whoever is signed
 * in later, this download's position goes to whoever asked for it.
 */
export interface Ticket {
  user: string;
  item: string;
  source: string;
  quality: DownloadQuality;
  audio?: number;
  subtitle?: number;
}

/** Long, because it also carries the watched position home from a phone copy. */
const TICKET_TTL_SEC = 400 * 86_400;
const ticketPath = (body: string) => `movies-download|${body}`;

export function mintTicket(secret: string, t: Ticket, nowMs = Date.now()): string {
  const body = Buffer.from(JSON.stringify([t.user, t.item, t.source, t.quality, t.audio ?? null, t.subtitle ?? null])).toString('base64url');
  const exp = Math.floor(nowMs / 1000) + TICKET_TTL_SEC;
  return `${body}.${exp}.${sign(secret, ticketPath(body), exp)}`;
}

export function readTicket(secret: string, raw: unknown): Ticket | null {
  if (typeof raw !== 'string' || raw.length > 2000) return null;
  const [body, exp, sig, extra] = raw.split('.');
  if (!body || !exp || !sig || extra !== undefined || !verify(secret, ticketPath(body), Number(exp), sig)) return null;
  const [user, item, source, quality, audio, subtitle] = JSON.parse(Buffer.from(body, 'base64url').toString()) as [string, string, string, DownloadQuality, number | null, number | null];
  return { user, item, source, quality, ...(audio === null ? {} : { audio }), ...(subtitle === null ? {} : { subtitle }) };
}

// ----------------------------------------------------------------- limits ---

/** Conversions Jellyfin may be holding for phones at once. */
export const MAX_ACTIVE = 2;
/** Left free on Jellyfin's disk whatever is being downloaded. */
export const DISK_FLOOR_BYTES = 5_000_000_000;
/** A phone that never reports back stops counting after this long. */
const LEASE_MS = 3 * 3_600_000;

export interface Lease { id: string; user: string; phone: string; title: string; bytes: number; until: number }

/**
 * Who is downloading right now: one per person, MAX_ACTIVE in all, because
 * Jellyfin keeps each whole conversion on its root disk until it ends. In
 * memory: after a casa restart the free-space check still protects the disk.
 */
export class DownloadLeases {
  private live = new Map<string, Lease>();
  constructor(private now: () => number = Date.now) {}

  private sweep() { for (const [id, l] of this.live) if (l.until <= this.now()) this.live.delete(id); }

  /** Take a place, or say in plain words why not. The same phone asking again
   *  replaces its earlier one: it runs one download at a time. */
  take(user: string, phone: string, title: string, bytes: number): Lease | { busy: string } {
    this.sweep();
    const mine = [...this.live.values()].find((l) => l.user === user);
    if (mine && mine.phone !== phone) return { busy: `your other device is downloading ${mine.title}; this one starts when that is done` };
    if (!mine && this.live.size >= MAX_ACTIVE) return { busy: `${MAX_ACTIVE} downloads are already running; this one starts when one is done` };
    if (mine) this.live.delete(mine.id);
    const lease: Lease = { id: randomBytes(9).toString('hex'), user, phone, title, bytes, until: this.now() + LEASE_MS };
    this.live.set(lease.id, lease);
    return lease;
  }

  /** Bytes other running downloads may still write to Jellyfin's disk. */
  reserved(exceptId: string): number {
    this.sweep();
    return [...this.live.values()].reduce((n, l) => n + (l.id === exceptId ? 0 : l.bytes), 0);
  }

  release(id: string) { this.live.delete(id); }
  get size() { this.sweep(); return this.live.size; }
}

/** Jellyfin device id of one download: its own, so ending it can never stop
 *  the person's streaming session (`casa-<user>`). */
export const downloadDevice = (leaseId: string) => `casa-dl-${leaseId}`;
export const DOWNLOAD_ID = /^([0-9a-f]{18})\.([0-9a-f]{32})$/;

// --------------------------------------------------------------- progress ---

export interface OfflineEvent { event_id: string; ticket: string; position_sec: number; played: boolean; occurred_at: string }
/**
 * applied  written to that person's Jellyfin user
 * older    Jellyfin already has something at least as new (or this very event)
 * ignored  under 5 % watched, which never moves a resume point
 * gone     the title has left the library; the phone copy still plays
 * rejected this event can never be applied; `reason` says why
 */
export type OfflineOutcome = 'applied' | 'older' | 'ignored' | 'gone' | 'rejected';
export interface OfflineResult { event_id: string; result: OfflineOutcome; reason?: string }

/** A phone clock this far ahead is wrong, and would beat every later play. */
export const CLOCK_SKEW_MS = 5 * 60_000;
