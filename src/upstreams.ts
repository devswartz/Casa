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

/**
 * Pipe an upstream response through, honouring the client's Range header.
 *
 * `<video>` seeking in an mp4 is byte-range seeking: Safari in particular
 * will not scrub a file whose server answered 200 to a ranged request. The
 * timelapse previews are the whole point of the timeline, so the range has
 * to survive the proxy — header in, 206 and content-range back out.
 */
export async function proxyRange(
  url: string,
  reply: { raw: NodeJS.WritableStream & { on(ev: string, fn: () => void): unknown } },
  range: string | undefined,
): Promise<{
  status: number;
  contentType: string;
  contentRange: string | null;
  contentLength: string | null;
  body: NodeJS.ReadableStream | null;
}> {
  const ac = new AbortController();
  reply.raw.on('close', () => ac.abort());
  const res = await fetch(url, {
    headers: range ? { range } : {},
    signal: ac.signal,
  });
  return {
    status: res.status,
    contentType: res.headers.get('content-type') ?? 'application/octet-stream',
    contentRange: res.headers.get('content-range'),
    contentLength: res.headers.get('content-length'),
    body: res.body ? (Readable.fromWeb(res.body as never) as NodeJS.ReadableStream) : null,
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
  /**
   * A still frame from a camera, for a tile.
   *
   * **The resize parameter is `height`, not `h`.** Frigate 0.18 renamed it and
   * ignores the old name in silence: `?h=720` comes back 200, with the full
   * 2560x1440 frame. That landed here on 2026-11-13 with the 0.18.2 container
   * and cost two weeks of "the clips are slow" — see `eventSnapshotUrl`.
   */
  snapshotUrl: (camera: string, height = 720) =>
    `${env.frigateUrl}/api/${encodeURIComponent(camera)}/latest.jpg?height=${height}`,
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
   *
   * `height`, not `h` — 0.18 renamed it here too, so for two weeks every
   * viewer silently got the 640x360 default however much the page asked for.
   * Measured on back_door, 5 s samples: the default and `height=360` are both
   * 1.7 Mbit/s, 540 is 3.2, 720 is 4.7. **`quality` does nothing on this
   * route** (720 at quality 55, 70 and unset are all 4.7): MJPEG here is
   * height and fps, and nothing else.
   *
   * 4.7 Mbit/s is 21% of this house's 22.1 Mbit/s upload, so the route picks
   * the default by where the viewer is — see `live` in routes.ts.
   */
  liveUrl: (camera: string, fps = 6, height = 720) =>
    `${env.frigateUrl}/api/${encodeURIComponent(camera)}?fps=${fps}&height=${height}&bbox=0&timestamp=0&zones=0&motion=0&regions=0`,
  /**
   * The still frame for one event.
   *
   * `height` for the same reason as above, and a `quality` because these are
   * fetched by the dozen: a clip list asks for twenty or thirty at once. With
   * the ignored `h=480`, one screen of the list was **42 MB** of full-size
   * JPEG (860 KB a frame at the back door, 2 MB at the front), and every
   * server-side timing looked fine — the seconds were spent flushing those
   * bytes to a phone, which is counted inside `responseTime` and nowhere
   * else. At `height=240&quality=70` the same screen is 0.7 MB.
   *
   * So: anything that touches this asserts on BYTES, never on the status code.
   */
  eventSnapshotUrl: (id: string, height = 480, quality = 70) =>
    `${env.frigateUrl}/api/events/${encodeURIComponent(id)}/snapshot.jpg?height=${height}&quality=${quality}`,
  eventClipUrl: (id: string) => `${env.frigateUrl}/api/events/${encodeURIComponent(id)}/clip.mp4`,

  /* ---- the continuous recording, for as long as Frigate still has it ---- */

  /**
   * Every retained segment in a window, with real epoch bounds.
   *
   * `after`/`before` are not optional in practice: without them Frigate
   * returns only the LAST HOUR, which looked exactly like "the archive only
   * has an hour in it". The window must cover the whole retention and its
   * edges: eight days for the seven Frigate now keeps.
   */
  async recordings(camera: string, hours = 192): Promise<Array<{ start_time: number; end_time: number; motion?: number }>> {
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

  /* ---------------- what the timeline is built from ---------------- */

  /**
   * Per-day, per-hour counts for every day still retained — one small call.
   *
   * This is the fix for a picker where every hour looked identical: the hour
   * rows carry their own motion, object and event counts, so "nothing
   * happened between two and three" is visible without opening it. Frigate
   * buckets by LOCAL day, hence the timezone.
   */
  async recordingsSummary(camera: string, tz: string): Promise<FrigateDaySummary[]> {
    return getJson<FrigateDaySummary[]>(
      `${env.frigateUrl}/api/${encodeURIComponent(camera)}/recordings/summary?timezone=${encodeURIComponent(tz)}`,
    );
  },

  /**
   * Every 10-second segment in a window, with its motion score.
   *
   * A day is ~8,600 of these and 1.7 MB on the wire, almost all of it the
   * `motion_heatmap` grid nothing here uses. It is cheap for the server (90
   * ms on the LAN) and far too much for a phone, so it is aggregated before
   * it leaves the house — see footage.ts.
   */
  async segments(camera: string, after: number, before: number): Promise<FrigateSegment[]> {
    return getJson<FrigateSegment[]>(
      `${env.frigateUrl}/api/${encodeURIComponent(camera)}/recordings?after=${Math.floor(after)}&before=${Math.ceil(before)}`,
    );
  },

  /** Alert and detection spans — the marks worth jumping between. */
  async review(camera: string, after: number, before: number, limit = 500): Promise<FrigateReview[]> {
    const q = `cameras=${encodeURIComponent(camera)}&after=${Math.floor(after)}&before=${Math.ceil(before)}&limit=${limit}`;
    return getJson<FrigateReview[]>(`${env.frigateUrl}/api/review?${q}`);
  },

  /**
   * The hourly timelapse files Frigate already writes and nothing was using.
   *
   * Each is 320x180, ~184 frames spanning a real 3600-second timeline, about
   * 4 MB. Because the frames keep their true timestamps, seeking the file is
   * seeking the hour: that is what makes scrubbing a day feel instant, and
   * why the scan speed can be anything we like instead of whatever
   * `playbackRate` survives.
   */
  async previews(camera: string, after: number, before: number): Promise<FrigatePreview[]> {
    return getJson<FrigatePreview[]>(
      `${env.frigateUrl}/api/preview/${encodeURIComponent(camera)}/start/${Math.floor(after)}/end/${Math.ceil(before)}`,
    );
  },
  /** Only ever called with an `src` Frigate itself just handed us. */
  previewFileUrl: (src: string) => `${env.frigateUrl}${src}`,

  /**
   * A real frame from the continuous recording at any second.
   *
   * 2560x1440 by default and 473 kB of it; `height` is not optional in
   * practice. At 320 it is 46 kB in 185 ms, which is what lets the picture
   * sharpen the moment a scrub stops moving.
   */
  frameUrl: (camera: string, ts: number, height: number) =>
    `${env.frigateUrl}/api/${encodeURIComponent(camera)}/recordings/${Math.floor(ts)}/snapshot.jpg?height=${height}`,
};

export interface FrigateDaySummary {
  day: string;
  events: number;
  hours: Array<{ hour: string; events: number; motion: number; objects: number; duration: number }>;
}

export interface FrigateSegment {
  start_time: number;
  end_time: number;
  motion?: number;
  objects?: number;
  duration?: number;
}

export interface FrigateReview {
  id: string;
  camera: string;
  start_time: number;
  end_time: number | null;
  severity: 'alert' | 'detection' | string;
  has_been_reviewed?: boolean;
  data?: { objects?: string[]; sub_labels?: string[]; zones?: string[]; thumb_time?: number };
}

export interface FrigatePreview {
  camera: string;
  src: string;
  type: string;
  start: number;
  end: number;
}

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

/**
 * The one upstream call that writes. Sure wants the body nested under
 * `transaction`, and answers with the updated row — which is what gets
 * returned, so a caller can show what actually landed rather than what it
 * hoped for.
 */
async function sendJson<T>(
  url: string, method: string, body: unknown, headers: Record<string, string> = {},
): Promise<T> {
  const res = await fetch(url, {
    method,
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`${method} ${url} -> ${res.status}${detail ? ` ${detail.slice(0, 200)}` : ''}`);
  }
  return (await res.json()) as T;
}

export const sure = {
  enabled: () => env.sureUrl !== '' && env.sureKey !== '',
  accounts: () => getJson<unknown>(`${env.sureUrl}/api/v1/accounts?per_page=100`, sureHeaders()),
  budgets: () => getJson<unknown>(`${env.sureUrl}/api/v1/budgets`, sureHeaders()),
  /**
   * `range` is Sure's own filter, both ends inclusive, as calendar dates. Sure
   * answers a date that does not exist (`2026-06-31`) with a 500, caps
   * `per_page` at 100 (asking for more silently gives 25), and serves the
   * LAST page again for any page past the end, so walk by `total_pages`.
   */
  transactions: (perPage = 25, page = 1, range?: { start: string; end: string }) =>
    getJson<unknown>(
      `${env.sureUrl}/api/v1/transactions?per_page=${perPage}&page=${page}`
        + (range ? `&start_date=${range.start}&end_date=${range.end}` : ''),
      sureHeaders(),
    ),
  categories: () =>
    getJson<unknown>(`${env.sureUrl}/api/v1/categories?per_page=100`, sureHeaders()),
  /** `null` clears the category. Sure locks the attribute on write, so a rule
   *  will not later overwrite a choice a person made by hand. */
  setCategory: (id: string, categoryId: string | null) =>
    sendJson<{ category?: { id: string; name: string } | null }>(
      `${env.sureUrl}/api/v1/transactions/${encodeURIComponent(id)}`,
      'PATCH',
      { transaction: { category_id: categoryId } },
      sureHeaders(),
    ),
};
