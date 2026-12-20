/**
 * Can Frigate still serve what it has STORED, per camera?
 *
 * The live picture and the stored one live on different disks. On 2026-12-19
 * and again on 2026-12-20 04:16 the USB DAS re-enumerated; the host remounted
 * the 1 TB drive on its new device name, but CT106's bind mount
 * (`/media/frigate`) stayed pinned to the old, shut-down superblock. Frigate
 * kept answering `/api/config` and `latest.jpg` with 200, kept detecting and
 * logging events, and silently discarded every recording segment, while every
 * ended event's snapshot answered 404 "Live frame not available" in 54 B. The
 * Cameras page showed live tiles and a list of broken thumbnails; nothing said
 * the house had stopped recording.
 *
 * So this asks the question directly: for each camera, does the newest ENDED
 * event that claims a snapshot actually serve an image? Events still in
 * progress are skipped on purpose: Frigate serves those from memory, so they
 * answer 200 even with no disk at all (that is how back_door kept "passing").
 *
 * One orphaned event (open when Frigate restarted, `has_snapshot` true, no
 * file behind it) is not a storage fault, so a camera is `ok` if ANY of its
 * newest few ended events serves; it is `fault` only when none does.
 *
 * The result is cached briefly: /api/v1/cameras is polled by the page and
 * this costs a handful of small requests to Frigate.
 */
import { env } from './config.js';

export type StorageState = 'ok' | 'fault' | 'unknown';

export interface CameraStorage {
  camera: string;
  state: StorageState;
  /** Plain words for the page: what is wrong, or why we cannot tell. */
  detail: string | null;
  /** The event that proved it either way, when there was one. */
  event_id: string | null;
}

export interface StorageReport {
  checked_ms: number;
  /** True when any camera is `fault`. `unknown` alone is not a fault. */
  fault: boolean;
  cameras: CameraStorage[];
}

interface EventLite { id: string; camera: string; end_time: number | null; has_snapshot: boolean }

export interface ProbeDeps {
  base: string;
  fetch: typeof fetch;
  now: () => number;
  /** How many ended events per camera to try before calling it a fault. */
  tries?: number;
}

const TIMEOUT = 8_000;

async function getEvents(d: ProbeDeps, camera: string): Promise<EventLite[]> {
  const q = new URLSearchParams({ cameras: camera, limit: '20', has_snapshot: '1' });
  const r = await d.fetch(`${d.base}/api/events?${q}`, { signal: AbortSignal.timeout(TIMEOUT) });
  if (!r.ok) throw new Error(`events: HTTP ${r.status}`);
  return (await r.json()) as EventLite[];
}

/** One tiny frame: enough to prove a file is behind the event. */
async function serves(d: ProbeDeps, id: string): Promise<{ ok: boolean; said: string }> {
  const r = await d.fetch(`${d.base}/api/events/${encodeURIComponent(id)}/snapshot.jpg?height=48&quality=50`,
    { signal: AbortSignal.timeout(TIMEOUT) });
  const type = r.headers.get('content-type') ?? '';
  const body = Buffer.from(await r.arrayBuffer());
  const ok = r.ok && type.startsWith('image/') && body.byteLength > 0;
  return { ok, said: ok ? '' : `${r.status} ${body.subarray(0, 120).toString().trim()}` };
}

export async function probeCamera(d: ProbeDeps, camera: string): Promise<CameraStorage> {
  const tries = d.tries ?? 3;
  let events: EventLite[];
  try {
    events = await getEvents(d, camera);
  } catch (err) {
    return { camera, state: 'unknown', detail: `Frigate did not list events: ${(err as Error).message}`, event_id: null };
  }
  // Frigate's `cameras=` filter is trusted, but checked: a mixed list must not
  // let one camera's good event vouch for another.
  const ended = events.filter((e) => e.camera === camera && e.has_snapshot && e.end_time != null).slice(0, tries);
  if (!ended.length) {
    return { camera, state: 'unknown', detail: 'no finished event with a snapshot to check', event_id: null };
  }
  let last = '';
  for (const e of ended) {
    try {
      const s = await serves(d, e.id);
      if (s.ok) return { camera, state: 'ok', detail: null, event_id: e.id };
      last = `${e.id}: ${s.said}`;
    } catch (err) {
      last = `${e.id}: ${(err as Error).message}`;
    }
  }
  return {
    camera, state: 'fault', event_id: ended[0]!.id,
    detail: `Saved snapshots are not loading (${ended.length} newest tried; last ${last}). `
      + 'Frigate storage on CT106 (/media/frigate) is likely unreadable, so recording has probably stopped too.',
  };
}

export async function probeStorage(d: ProbeDeps, cameras: string[]): Promise<StorageReport> {
  const out = await Promise.all(cameras.map((c) => probeCamera(d, c)));
  return { checked_ms: d.now(), fault: out.some((c) => c.state === 'fault'), cameras: out };
}

/* ------------------------------------------------------- cached, live --- */

const TTL_MS = 120_000;
let cache: { at: number; key: string; p: Promise<StorageReport> } | null = null;

/** The live probe against env.frigateUrl, shared for TTL_MS. Never throws. */
export function frigateStorage(cameras: string[], now = Date.now()): Promise<StorageReport> {
  const key = [...cameras].sort().join(',');
  if (cache && cache.key === key && now - cache.at < TTL_MS) return cache.p;
  const p = probeStorage({ base: env.frigateUrl, fetch, now: () => Date.now() }, cameras)
    .catch((err) => ({ checked_ms: Date.now(), fault: false,
      cameras: cameras.map((c) => ({ camera: c, state: 'unknown' as const, detail: String(err), event_id: null })) }));
  cache = { at: now, key, p };
  return p;
}
