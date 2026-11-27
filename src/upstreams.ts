import { Readable } from 'node:stream';
import { env } from './config.js';

const TIMEOUT = 15_000;

async function getJson<T>(url: string, headers: Record<string, string> = {}): Promise<T> {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(TIMEOUT) });
  if (!res.ok) throw new Error(`${url} -> ${res.status}`);
  return (await res.json()) as T;
}

/** Pass an upstream binary response (image/video) straight through. */
export async function proxyBytes(
  url: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; contentType: string; body: Buffer }> {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(30_000) });
  const body = Buffer.from(await res.arrayBuffer());
  return {
    status: res.status,
    contentType: res.headers.get('content-type') ?? 'application/octet-stream',
    body,
  };
}

/**
 * Pipe an upstream response straight through, without buffering it.
 *
 * `proxyBytes` reads the whole body first, which is correct for a JPEG and
 * fatal for an endless MJPEG stream — it would sit there filling memory
 * forever. This hands the socket to the client and, crucially, aborts the
 * upstream the moment the client goes away: a phone that locks its screen
 * must not leave Frigate encoding frames for nobody.
 */
export async function proxyStream(
  url: string,
  reply: { raw: NodeJS.WritableStream & { on(ev: string, fn: () => void): unknown } },
  headers: Record<string, string> = {},
): Promise<{ status: number; contentType: string; body: NodeJS.ReadableStream | null }> {
  const ac = new AbortController();
  reply.raw.on('close', () => ac.abort());
  const res = await fetch(url, { headers, signal: ac.signal });
  const body = res.body ? (Readable.fromWeb(res.body as never) as NodeJS.ReadableStream) : null;
  return {
    status: res.status,
    contentType: res.headers.get('content-type') ?? 'application/octet-stream',
    body,
  };
}

// ---------------------------------------------------------------- Frigate ---
export interface FrigateEvent {
  id: string;
  camera: string;
  label: string;
  start_time: number;
  end_time: number | null;
  has_clip: boolean;
  has_snapshot: boolean;
  zones: string[];
  top_score?: number;
  data?: { score?: number };
}

export const frigate = {
  enabled: () => env.frigateUrl !== '',
  async cameras(): Promise<string[]> {
    const cfg = await getJson<{ cameras: Record<string, unknown> }>(`${env.frigateUrl}/api/config`);
    return Object.keys(cfg.cameras ?? {});
  },
  async events(opts: { camera?: string; limit?: number; label?: string } = {}) {
    const p = new URLSearchParams({ limit: String(opts.limit ?? 20) });
    if (opts.camera) p.set('cameras', opts.camera);
    if (opts.label) p.set('labels', opts.label);
    return getJson<FrigateEvent[]>(`${env.frigateUrl}/api/events?${p}`);
  },
  snapshotUrl: (camera: string) => `${env.frigateUrl}/api/${encodeURIComponent(camera)}/latest.jpg?h=720`,
  /**
   * The live view, as MJPEG.
   *
   * Not a choice so much as the only thing that reaches a phone from here:
   * go2rtc's own port (1984) is not published off CT106, so WebRTC and MSE
   * are unreachable, and the Cloudflare tunnel carries no UDP anyway. Frigate
   * re-encodes from the already-decoded stream, so another viewer costs the
   * camera nothing — the RTSP slots stay with go2rtc.
   *
   * Measured from CT117: ~1.4 Mbit/s at the default, ~4.8 at 10fps/720p.
   */
  liveUrl: (camera: string, fps = 6, height = 720) =>
    `${env.frigateUrl}/api/${encodeURIComponent(camera)}?fps=${fps}&h=${height}&bbox=0&timestamp=0&zones=0&motion=0&regions=0`,
  eventSnapshotUrl: (id: string) => `${env.frigateUrl}/api/events/${encodeURIComponent(id)}/snapshot.jpg?h=480`,
  eventClipUrl: (id: string) => `${env.frigateUrl}/api/events/${encodeURIComponent(id)}/clip.mp4`,

  /* ---- the continuous recording, for as long as Frigate still has it ---- */

  /**
   * Every retained segment in a window, with real epoch bounds.
   *
   * `after`/`before` are not optional in practice: without them Frigate
   * returns only the LAST HOUR, which looked exactly like "the archive only
   * has an hour in it". Three days covers a two-day retention and its edges.
   */
  async recordings(camera: string, hours = 72): Promise<Array<{ start_time: number; end_time: number; motion?: number }>> {
    const now = Math.floor(Date.now() / 1000);
    const q = `after=${now - hours * 3600}&before=${now}`;
    return getJson(`${env.frigateUrl}/api/${encodeURIComponent(camera)}/recordings?${q}`);
  },
  /**
   * HLS for a time range. The playlist's segment URIs are RELATIVE, so a
   * proxy that keeps the same path prefix needs to rewrite nothing — which is
   * why the footage routes are shaped `.../:start/:end/:file`.
   */
  vodUrl: (camera: string, start: number, end: number, file = 'index.m3u8') =>
    `${env.frigateUrl}/vod/${encodeURIComponent(camera)}/start/${start}/end/${end}/${encodeURIComponent(file)}`,
  /** A plain mp4 of a range, for browsers with no native HLS. */
  rangeClipUrl: (camera: string, start: number, end: number) =>
    `${env.frigateUrl}/api/${encodeURIComponent(camera)}/start/${start}/end/${end}/clip.mp4`,
};

// --------------------------------------------------------------- Jellyfin ---
export interface JfItem {
  Id: string;
  Name: string;
  Type: string;
  SeriesName?: string;
  ProductionYear?: number;
  UserData?: { PlayedPercentage?: number };
  RunTimeTicks?: number;
}

const jfHeaders = () => ({ Authorization: `MediaBrowser Token="${env.jellyfinToken}"` });

export const jellyfin = {
  enabled: () => env.jellyfinUrl !== '' && env.jellyfinToken !== '',
  async latest(limit = 12): Promise<JfItem[]> {
    return getJson<JfItem[]>(
      `${env.jellyfinUrl}/Users/${env.jellyfinUserId}/Items/Latest?Limit=${limit}&EnableImages=true`,
      jfHeaders(),
    );
  },
  async resume(limit = 8): Promise<JfItem[]> {
    const d = await getJson<{ Items: JfItem[] }>(
      `${env.jellyfinUrl}/Users/${env.jellyfinUserId}/Items/Resume?Limit=${limit}`,
      jfHeaders(),
    );
    return d.Items ?? [];
  },
  imageUrl: (id: string) =>
    `${env.jellyfinUrl}/Items/${encodeURIComponent(id)}/Images/Primary?maxHeight=400&quality=85`,
  headers: jfHeaders,

  /** Devices currently signed in to Jellyfin — the things you can cast to. */
  async sessions(): Promise<JfSession[]> {
    const all = await getJson<JfSession[]>(`${env.jellyfinUrl}/Sessions`, jfHeaders());
    return all.filter((s) => s.DeviceName && s.Id);
  },

  async playOn(sessionId: string, itemId: string): Promise<number> {
    const res = await fetch(
      `${env.jellyfinUrl}/Sessions/${encodeURIComponent(sessionId)}/Playing` +
        `?itemIds=${encodeURIComponent(itemId)}&playCommand=PlayNow`,
      { method: 'POST', headers: jfHeaders(), signal: AbortSignal.timeout(TIMEOUT) },
    );
    return res.status;
  },

  /** PlayPause | Stop | NextTrack | PreviousTrack */
  async command(sessionId: string, command: string): Promise<number> {
    const res = await fetch(
      `${env.jellyfinUrl}/Sessions/${encodeURIComponent(sessionId)}/Playing/${encodeURIComponent(command)}`,
      { method: 'POST', headers: jfHeaders(), signal: AbortSignal.timeout(TIMEOUT) },
    );
    return res.status;
  },
};

export interface JfSession {
  Id: string;
  DeviceName: string;
  Client: string;
  UserName?: string;
  SupportsRemoteControl?: boolean;
  NowPlayingItem?: {
    Id: string; Name: string; SeriesName?: string; Type: string; RunTimeTicks?: number;
  };
  PlayState?: { PositionTicks?: number; IsPaused?: boolean };
}

// ------------------------------------------------------------- Prometheus ---
/**
 * Named queries only. Accepting raw PromQL from a browser would let any
 * signed-in user read every series the homelab exposes, which is precisely
 * the thing the policy layer exists to prevent.
 */
export const PROM_QUERIES: Record<string, string> = {
  cpu_by_container: 'topk(8, sum by (name) (rate(container_cpu_usage_seconds_total{name!=""}[5m])) * 100)',
  mem_by_container: 'topk(8, sum by (name) (container_memory_working_set_bytes{name!=""}) / 1024 / 1024)',
  host_load: 'node_load1',
  host_mem_available_pct:
    '100 * node_memory_MemAvailable_bytes / node_memory_MemTotal_bytes',
  host_fs_used_pct:
    '100 - (100 * sum by (mountpoint) (node_filesystem_avail_bytes{fstype!~"tmpfs|overlay"}) / sum by (mountpoint) (node_filesystem_size_bytes{fstype!~"tmpfs|overlay"}))',
  up_targets: 'sum by (job) (up)',
};

export const prometheus = {
  enabled: () => env.prometheusUrl !== '',
  async instant(name: string) {
    const q = PROM_QUERIES[name];
    if (!q) throw new Error(`unknown query: ${name}`);
    const d = await getJson<{ data: { result: unknown[] } }>(
      `${env.prometheusUrl}/api/v1/query?query=${encodeURIComponent(q)}`,
    );
    return d.data?.result ?? [];
  },
  queries: () => Object.keys(PROM_QUERIES),
};

// ------------------------------------------------------------------- Sure ---
const sureHeaders = () => ({ 'X-Api-Key': env.sureKey });

export const sure = {
  enabled: () => env.sureUrl !== '' && env.sureKey !== '',
  accounts: () => getJson<unknown>(`${env.sureUrl}/api/v1/accounts`, sureHeaders()),
  budgets: () => getJson<unknown>(`${env.sureUrl}/api/v1/budgets`, sureHeaders()),
  transactions: (perPage = 25, page = 1) =>
    getJson<unknown>(
      `${env.sureUrl}/api/v1/transactions?per_page=${perPage}&page=${page}`,
      sureHeaders(),
    ),
};
