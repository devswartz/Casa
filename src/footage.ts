/*
 * The timeline behind "Older recordings → Footage".
 *
 * The old picker was a grid of hour cells that all said "full hour", so the
 * only way to find anything was to open hours at random and drag a native
 * scrub bar. Everything needed to do better was already on CT106 and unused:
 *
 *   SUMMARY    per-day, per-hour motion/object/event counts — one tiny call,
 *              and the reason a day strip can show its own shape.
 *   SEGMENTS   every 10 seconds of recording with a motion score. 8,600 a day
 *              and 1.7 MB of heatmaps nothing here reads, so it is aggregated
 *              into 288 five-minute bars and a list of motion runs BEFORE it
 *              goes near a phone.
 *   REVIEW     alert/detection spans with their objects — the marks worth
 *              jumping between, which is how you find something without
 *              scanning for it at all.
 *   PREVIEWS   Frigate's own hourly timelapse: 320x180, ~184 frames carrying
 *              their real timestamps across a 3600-second timeline, 4 MB.
 *              Seeking the file is seeking the hour.
 *
 * Nothing here transcodes and nothing here is stored. The whole day document
 * is about 15 kB.
 */
import { env } from './config.js';
import { frigate, type FrigatePreview, type FrigateSegment } from './upstreams.js';

/** Five minutes. 288 bars is about one per 1.4 px of phone, which is the
 *  resolution a thumb can scrub meaningfully. */
const BAR_SEC = 300;

export interface FootageBar {
  /** epoch of the bucket start */
  t: number;
  /** motion score, summed over the bucket */
  m: number;
  /** seconds of footage actually present — short means a gap */
  s: number;
}

export interface FootageRun {
  start: number;
  end: number;
  peak: number;
}

export interface FootageMarker {
  id: string;
  t: number;
  end: number;
  sev: string;
  objs: string[];
  subs: string[];
  /** the second Frigate itself thinks is most representative */
  thumb: number;
}

export interface FootageDay {
  camera: string;
  day: string;
  start: number;
  end: number;
  bars: FootageBar[];
  peak: number;
  runs: FootageRun[];
  markers: FootageMarker[];
  previews: Array<{ start: number; end: number; url: string }>;
  /**
   * Fraction of the RECORDED SPAN that survived — holes, not edges.
   *
   * Against the whole calendar day this read "47% recorded" at lunchtime,
   * which is not a fault, it is the afternoon not having happened yet; and
   * "54%" on the oldest retained day, which is just where the window ends.
   * Measured between the first and last second that exists, it only moves
   * when footage is genuinely missing from the middle.
   */
  coverage: number;
  /** first and last second that actually exists — today's day is mostly
   *  future, and a scrubber that runs past the recording is a dead zone */
  first: number;
  last: number;
  /** the motion score a bar has to beat to count as a run */
  threshold: number;
}

/* ------------------------------------------------------------ local time ---
 *
 * Frigate buckets recordings by LOCAL day and hour, so this has to agree with
 * it exactly or an hour lands on the wrong date. Doing it with Intl rather
 * than a timezone library means no dependency and no stale zone data; two
 * passes settle the offset even on the two days a year it changes mid-day.
 */
function offsetSec(epoch: number, tz: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(new Date(epoch * 1000));
  const n = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
  const asIfUtc = Date.UTC(n('year'), n('month') - 1, n('day'), n('hour') % 24, n('minute'), n('second')) / 1000;
  return asIfUtc - epoch;
}

export function dayStart(day: string, tz = env.tz): number {
  const [y, m, d] = day.split('-').map(Number);
  if (!y || !m || !d) throw new Error(`bad day: ${day}`);
  const naive = Date.UTC(y, m - 1, d, 0, 0, 0) / 1000;
  let at = naive;
  for (let i = 0; i < 2; i += 1) at = naive - offsetSec(at, tz);
  return at;
}

/** The next local midnight — not `+86400`, which is wrong twice a year. */
export function dayEnd(day: string, tz = env.tz): number {
  const next = new Date((dayStart(day, tz) + 36 * 3600) * 1000);
  const label = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(next);
  return dayStart(label, tz);
}

/* -------------------------------------------------------- what is real ---
 *
 * The policy says which cameras a person may see; it does not say which
 * cameras EXIST. Without this, `/footage/nosuchcam/days` sailed through the
 * gate, failed upstream, and answered 200 with an empty list — a camera that
 * is merely misspelled should not look like a camera that recorded nothing.
 * The list changes only when the config does, so it is held for five minutes.
 */
let cams: { at: number; value: string[] } | null = null;

export async function knownCamera(name: string): Promise<boolean> {
  if (!/^[a-z0-9_]{1,64}$/.test(name)) return false;
  if (!cams || Date.now() - cams.at > 5 * 60 * 1000) {
    const value = await frigate.cameras().catch(() => null);
    if (!value) return cams ? cams.value.includes(name) : false; // upstream down: trust the last list
    cams = { at: Date.now(), value };
  }
  return cams.value.includes(name);
}

/**
 * A well-formed day that is also a real one.
 *
 * `2026-13-45` matches the shape and then rolls over into February 2027, so
 * the shape alone silently answers for a different day than the one asked
 * for. The round trip is the check: format the epoch back in the same zone
 * and it has to come out as the string that went in.
 */
export function validDay(day: string, tz = env.tz): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  let at: number;
  try { at = dayStart(day, tz); } catch { return false; }
  const back = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date(at * 1000));
  return back === day;
}

/* ---------------------------------------------------------------- caching ---
 *
 * A day that is over can never change, and today's changes once every ten
 * seconds. Both are cheap to rebuild, but a phone flicking between days
 * should not make Frigate re-serve 1.7 MB each time.
 */
const DONE_TTL_MS = 6 * 60 * 60 * 1000;
const LIVE_TTL_MS = 45 * 1000;
const cache = new Map<string, { at: number; ttl: number; value: FootageDay }>();

/* ---------------------------------------------------------------- the day ---*/

export async function footageDay(camera: string, day: string): Promise<FootageDay> {
  const key = `${camera}|${day}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < hit.ttl) return hit.value;

  const start = dayStart(day);
  const end = dayEnd(day);
  const [segs, review, previews] = await Promise.all([
    frigate.segments(camera, start, end).catch(() => [] as FrigateSegment[]),
    frigate.review(camera, start, end).catch(() => []),
    frigate.previews(camera, start, end).catch(() => [] as FrigatePreview[]),
  ]);

  const count = Math.max(1, Math.round((end - start) / BAR_SEC));
  const bars: FootageBar[] = Array.from({ length: count }, (_, i) => ({
    t: start + i * BAR_SEC, m: 0, s: 0,
  }));
  let recorded = 0;
  let first = Infinity;
  let last = -Infinity;
  for (const sg of segs) {
    if (sg.start_time < first) first = sg.start_time;
    if (sg.end_time > last) last = sg.end_time;
    const i = Math.floor((sg.start_time - start) / BAR_SEC);
    const bar = bars[i];
    if (!bar) continue;
    bar.m += sg.motion ?? 0;
    const secs = Math.max(0, Math.min(sg.duration ?? sg.end_time - sg.start_time, BAR_SEC));
    bar.s += secs;
    recorded += secs;
  }

  /*
   * What counts as "motion worth jumping to" cannot be a constant. A windy
   * night on an IR sensor scores thousands of segments and a still afternoon
   * scores none, so a fixed threshold either skips the day or stops at every
   * leaf. The 85th percentile of the day's own non-zero segments adapts to
   * both; the floor of 3 stops a dead-quiet day from making noise into news.
   */
  const nz = segs.map((s) => s.motion ?? 0).filter((v) => v > 0).sort((a, b) => a - b);
  const threshold = Math.max(3, nz.length ? nz[Math.min(nz.length - 1, Math.floor(nz.length * 0.90))]! : 0);

  /* Contiguous runs above it, closing a run only after a two-minute lull — a
   * person walking behind the car and back out is one thing to look at, not
   * three, and a gusting branch is one disturbance rather than forty. */
  const runs: FootageRun[] = [];
  const GAP = 120;
  for (const sg of segs) {
    if ((sg.motion ?? 0) < threshold) continue;
    const last = runs[runs.length - 1];
    if (last && sg.start_time - last.end <= GAP) {
      last.end = sg.end_time;
      last.peak = Math.max(last.peak, sg.motion ?? 0);
    } else {
      runs.push({ start: sg.start_time, end: sg.end_time, peak: sg.motion ?? 0 });
    }
  }
  /* A chevron is for hopping, not for enumerating: keep the strongest 250 and
   * put them back in time order. */
  const kept = runs.length > 250
    ? runs.slice().sort((a, b) => b.peak - a.peak).slice(0, 250).sort((a, b) => a.start - b.start)
    : runs;

  const markers: FootageMarker[] = review.map((r) => ({
    id: r.id,
    t: r.start_time,
    end: r.end_time ?? r.start_time,
    sev: r.severity,
    objs: r.data?.objects ?? [],
    subs: r.data?.sub_labels ?? [],
    thumb: r.data?.thumb_time ?? r.start_time,
  })).sort((a, b) => a.t - b.t);

  const value: FootageDay = {
    camera,
    day,
    start,
    end,
    bars,
    peak: Math.max(1, ...bars.map((b) => b.m)),
    runs: kept,
    markers,
    previews: previews.map((p) => ({
      start: p.start,
      end: p.end,
      url: `/api/v1/footage/${encodeURIComponent(camera)}/preview/${Math.floor(p.start)}/${Math.ceil(p.end)}`,
    })).sort((a, b) => a.start - b.start),
    coverage: Math.min(1, recorded / Math.max(1, (Number.isFinite(last) ? last : start) - (Number.isFinite(first) ? first : start))),
    first: Number.isFinite(first) ? Math.floor(first) : start,
    last: Number.isFinite(last) ? Math.floor(last) : start,
    threshold,
  };

  const live = Date.now() / 1000 < end;
  cache.set(key, { at: Date.now(), ttl: live ? LIVE_TTL_MS : DONE_TTL_MS, value });
  return value;
}

/* --------------------------------------------------------------- the days ---*/

export interface FootageDayRow {
  day: string;
  seconds: number;
  motion: number;
  objects: number;
  events: number;
  /** 24 motion totals, midnight first — the day's shape in one glance */
  shape: number[];
}

export async function footageDays(camera: string): Promise<FootageDayRow[]> {
  const summary = await frigate.recordingsSummary(camera, env.tz).catch(() => []);
  return summary.map((d) => {
    const shape = Array.from({ length: 24 }, () => 0);
    let seconds = 0; let motion = 0; let objects = 0; let events = 0;
    for (const h of d.hours ?? []) {
      const i = Number(h.hour) % 24;
      shape[i] = h.motion ?? 0;
      seconds += h.duration ?? 0;
      motion += h.motion ?? 0;
      objects += h.objects ?? 0;
      events += h.events ?? 0;
    }
    return { day: d.day, seconds: Math.round(seconds), motion, objects, events, shape };
  }).sort((a, b) => b.day.localeCompare(a.day));
}

/**
 * Resolve a preview window back to the file Frigate holds for it.
 *
 * The browser never names a file: it hands back a window this module gave it,
 * and Frigate is asked again which file covers that window. So a path cannot
 * be spelled from outside, and a `src` is only ever used as Frigate just
 * returned it.
 */
export async function previewUrl(camera: string, start: number, end: number): Promise<string | null> {
  const list = await frigate.previews(camera, start, end).catch(() => [] as FrigatePreview[]);
  const want = `/clips/previews/${camera}/`;
  const hit = list
    .filter((p) => p.camera === camera && typeof p.src === 'string' && p.src.startsWith(want) && !p.src.includes('..'))
    .sort((a, b) => Math.abs(a.start - start) - Math.abs(b.start - start))[0];
  return hit ? frigate.previewFileUrl(hit.src) : null;
}
