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
  bytes: number;
}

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
  return out.filter((d) => d.clips > 0);
}

export async function archiveClips(camera: string, day: string): Promise<ArchiveClip[]> {
  if (!ok(camera, day)) return [];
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
    let bytes = 0;
    try { bytes = (await stat(join(env.archiveDir, camera, day, file))).size; } catch { /* keep 0 */ }
    clips.push({
      id: id!,
      camera,
      day,
      label: label!,
      time: `${hh}:${mm}:${ss}`,
      start: Number(String(id).split('.')[0]) || 0,
      file,
      bytes,
    });
  }
  return clips.sort((a, b) => b.time.localeCompare(a.time));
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
  for (let n = 0; n < 4; n++) void next();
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
