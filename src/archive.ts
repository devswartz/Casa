/*
 * Everything the cameras recorded that Frigate has already forgotten.
 *
 * Frigate keeps two days. Two older stores outlive it, and this module is the
 * only thing that knows where they are:
 *
 *   CLIPS      /archive/<camera>/<YYYY-MM-DD>/HHMMSS_<label>_<id>.mp4 (+ .jpg)
 *              copied nightly from Frigate by frigate-archive-events.sh on
 *              CT106, mounted here read-only. 6k clips back to September.
 *
 *   FOOTAGE    the continuous recording, which lives ONLY on CT106's SSD for
 *              two days and is served straight from Frigate's own VOD
 *              endpoints. Nothing older exists yet — see docs/cameras.md.
 *
 * Paths from the browser are never trusted: a camera, a day and a file name
 * each have to match a strict shape before they are joined to the root, so a
 * traversal cannot be spelled.
 */
import { createReadStream } from 'node:fs';
import { mkdir, readdir, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import sharp from 'sharp';
import { env } from './config.js';

/*
 * sharp runs on libuv's threadpool — and so does every fs call in Node.
 * Left alone it took all four threads, and a plain `readdir` of an archive
 * day queued behind a pile of image resizes: listing a day took 5 to 12
 * seconds while thumbnails were being made, which is exactly the lag that
 * made this page feel broken. One worker for resizing, a bigger pool for
 * everything else (UV_THREADPOOL_SIZE in docker-compose), and the listings
 * stay instant while thumbnails trickle in behind them.
 */
sharp.concurrency(1);
sharp.cache({ files: 0, memory: 32 });

const CAMERA = /^[a-z0-9_]+$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const FILE = /^\d{6}_[a-z0-9_]+_[A-Za-z0-9_.-]+\.(mp4|jpg)$/;

export interface ArchiveClip {
  id: string;
  camera: string;
  day: string;
  label: string;
  time: string;
  start: number;
  file: string;
}

/**
 * The archive is written once a night by a cron on CT106, so a listing is
 * good for far longer than a page view. Caching it also keeps a spun-down
 * DAS out of the request path entirely.
 */
const TTL_MS = 10 * 60 * 1000;
const dayCache = new Map<string, { at: number; value: Array<{ day: string; clips: number }> }>();
const clipCache = new Map<string, { at: number; value: ArchiveClip[] }>();
const fresh = <T>(c: Map<string, { at: number; value: T }>, key: string): T | null => {
  const hit = c.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value;
  return null;
};

const ok = (camera: string, day?: string, file?: string): boolean =>
  CAMERA.test(camera)
  && (day === undefined || DAY.test(day))
  && (file === undefined || FILE.test(file));

/** The absolute path, or null when the request could not name a real file. */
export function archivePath(camera: string, day: string, file: string): string | null {
  if (!ok(camera, day, file)) return null;
  return join(env.archiveDir, camera, day, file);
}

export async function archiveCameras(): Promise<string[]> {
  try {
    const entries = await readdir(env.archiveDir, { withFileTypes: true });
    return entries.filter((e) => e.isDirectory() && CAMERA.test(e.name)).map((e) => e.name).sort();
  } catch {
    return [];
  }
}

/** Newest first — the day you want is almost never September. */
export async function archiveDays(camera: string): Promise<Array<{ day: string; clips: number }>> {
  if (!ok(camera)) return [];
  const cached = fresh(dayCache, camera);
  if (cached) return cached;
  let days: string[];
  try {
    const entries = await readdir(join(env.archiveDir, camera), { withFileTypes: true });
    days = entries.filter((e) => e.isDirectory() && DAY.test(e.name)).map((e) => e.name);
  } catch {
    return [];
  }
  days.sort().reverse();
  const out: Array<{ day: string; clips: number }> = [];
  for (const day of days) {
    try {
      const files = await readdir(join(env.archiveDir, camera, day));
      out.push({ day, clips: files.filter((f) => f.endsWith('.mp4')).length });
    } catch {
      /* a day that vanished between listings is simply not offered */
    }
  }
  const value = out.filter((d) => d.clips > 0);
  dayCache.set(camera, { at: Date.now(), value });
  return value;
}

export async function archiveClips(camera: string, day: string): Promise<ArchiveClip[]> {
  if (!ok(camera, day)) return [];
  const key = `${camera}/${day}`;
  const cached = fresh(clipCache, key);
  if (cached) return cached;
  let files: string[];
  try {
    files = await readdir(join(env.archiveDir, camera, day));
  } catch {
    return [];
  }
  const clips: ArchiveClip[] = [];
  for (const file of files) {
    if (!file.endsWith('.mp4') || !FILE.test(file)) continue;
    // HHMMSS_label_<frigate id>.mp4 — the id itself carries the epoch start.
    const m = /^(\d{2})(\d{2})(\d{2})_([a-z0-9_]+)_(.+)\.mp4$/.exec(file);
    if (!m) continue;
    const [, hh, mm, ss, label, id] = m;
    // No stat() per file: nothing shows the size, and forty stats against a
    // sleeping USB array is a real cost for a number nobody reads.
    clips.push({
      id: id!,
      camera,
      day,
      label: label!,
      time: `${hh}:${mm}:${ss}`,
      start: Number(String(id).split('.')[0]) || 0,
      file,
    });
  }
  const value = clips.sort((a, b) => b.time.localeCompare(a.time));
  clipCache.set(key, { at: Date.now(), value });
  return value;
}

/**
 * A small JPEG for the grid, made once and kept.
 *
 * The archived snapshots are full camera frames — 1.4 MB each — so a day with
 * forty clips would hand a phone sixty megabytes of thumbnails. It also
 * saturated a headless browser badly enough to wedge the screenshot tool,
 * which is how it was noticed. Cached under the data dir, keyed by the
 * source's own name, so the DAS is read once per clip, ever.
 */
export async function thumbPath(camera: string, day: string, file: string): Promise<string | null> {
  const src = archivePath(camera, day, file);
  if (!src || !file.endsWith('.jpg')) return null;
  const out = join(env.dataDir, 'thumbs', camera, day, file);
  try {
    const [a, b] = await Promise.all([stat(src), stat(out).catch(() => null)]);
    if (b && b.size > 0 && b.mtimeMs >= a.mtimeMs) return out;
  } catch {
    return null;
  }
  try {
    await mkdir(dirname(out), { recursive: true });
    await sharp(src).rotate().resize({ width: 320, withoutEnlargement: true })
      .jpeg({ quality: 72, progressive: true }).toFile(out);
    return out;
  } catch {
    // A thumbnail is a nicety; fall back to the original rather than a hole.
    return src;
  }
}

/**
 * Make a day's thumbnails before anyone scrolls to them.
 *
 * The first one took five seconds — the DAS has to spin up and the source is
 * a 1.4 MB frame — so the grid would otherwise fill in slowly, from the top,
 * while the page looked broken. Fire-and-forget, four at a time, errors
 * ignored: it is a cache warm, not a request.
 */
export function warmThumbs(camera: string, day: string, files: string[]): void {
  let i = 0;
  const next = async (): Promise<void> => {
    const file = files[i++];
    if (!file) return;
    await thumbPath(camera, day, file).catch(() => null);
    return next();
  };
  for (let n = 0; n < 2; n++) void next();
}

/**
 * Make every thumbnail the archive will ever need, newest day first.
 *
 * Six thousand clips at ~16 KB is about a hundred megabytes and a few
 * minutes of one thread — once. After that the page never waits for an
 * image. Deliberately serial: this runs in the background of a live service,
 * and finishing slowly matters less than not competing with it.
 */
export async function warmAllThumbs(log: (m: string) => void = () => {}): Promise<void> {
  const cams = await archiveCameras();
  let made = 0;
  let seen = 0;
  for (const camera of cams) {
    for (const { day } of await archiveDays(camera)) {
      const clips = await archiveClips(camera, day);
      for (const c of clips) {
        seen++;
        const jpg = c.file.replace(/\.mp4$/, '.jpg');
        const out = join(env.dataDir, 'thumbs', camera, day, jpg);
        if (await stat(out).then((st) => st.size > 0).catch(() => false)) continue;
        await thumbPath(camera, day, jpg).catch(() => null);
        made++;
        // Let the event loop breathe between images.
        await new Promise((r) => setTimeout(r, 25));
      }
    }
  }
  log(`archive: thumbnails ready (${made} made, ${seen} clips)`);
}

/**
 * Serve a file from the archive, honouring Range.
 *
 * Safari will not scrub — and on some versions will not play at all — if the
 * server answers a ranged request with the whole file and a 200.
 *
 * Every path here RETURNS THE REPLY. An async Fastify handler that resolves
 * to `undefined` after `reply.send()` has already started a stream replaces
 * the body with nothing: the first version of this answered `200` with
 * `content-length: 0` and logged "stream closed prematurely".
 */
export async function sendArchiveFile(path: string, req: any, reply: any): Promise<any> {
  let size: number;
  try {
    size = (await stat(path)).size;
  } catch {
    return reply.code(404).send({ error: 'not_found' });
  }
  const type = path.endsWith('.jpg') ? 'image/jpeg' : 'video/mp4';
  const range = String(req.headers.range ?? '');
  const m = /^bytes=(\d*)-(\d*)$/.exec(range);
  if (m && (m[1] || m[2])) {
    const start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
    const end = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
    if (!(start >= 0 && end >= start && start < size)) {
      return reply.code(416).header('content-range', `bytes */${size}`).send();
    }
    return reply
      .code(206)
      .header('content-type', type)
      .header('accept-ranges', 'bytes')
      .header('content-range', `bytes ${start}-${end}/${size}`)
      .header('content-length', String(end - start + 1))
      .header('cache-control', 'private, max-age=86400')
      .send(createReadStream(path, { start, end }));
  }
  return reply
    .code(200)
    .header('content-type', type)
    .header('accept-ranges', 'bytes')
    .header('content-length', String(size))
    .header('cache-control', 'private, max-age=86400')
    .send(createReadStream(path));
}
