/*
 * The footage timeline: one day of continuous recording you can actually find
 * something in.
 *
 * The page it replaces was a grid of hour cells that all said "full hour",
 * which told you nothing, and a native scrub bar over an hour of 1440p,
 * which told you nothing either until it had buffered. This draws the day's
 * own shape from the motion scores Frigate keeps per 10 seconds, pins the
 * alerts on it, and scrubs Frigate's hourly timelapse — 4 MB for an hour,
 * frames carrying their real timestamps, so seeking the file is seeking the
 * hour and the scan speed can be anything we choose.
 *
 * No fetching and no DOM here, so tools/design can render the real page to a
 * file. The transport, the pointer handling and the <video> live in app.js.
 */
import { svg } from './icons.js?v=123';
import { esc } from './parts.js?v=123';

export const SPEEDS = [20, 60, 200, 600];

const pad = (n) => String(n).padStart(2, '0');

/** 9:14:20 pm — the house runs on 12-hour clocks everywhere else. */
export function clockOf(ts, tz) {
  return new Date(ts * 1000).toLocaleTimeString('en-US', {
    timeZone: tz, hour: 'numeric', minute: '2-digit', second: '2-digit',
  }).toLowerCase().replace(/\s/g, ' ');
}

export function tlDayLabel(day) {
  const [y, m, d] = day.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const diff = Math.round((today - dt) / 86400000);
  if (diff === 0) return 'Today';
  if (diff === 1) return 'Yesterday';
  /* "Thu 26", not the locale's "26 Thu": composed rather than formatted,
     because the chip is 92px wide and the weekday has to come first. */
  return `${dt.toLocaleDateString([], { weekday: 'short' })} ${dt.getDate()}`;
}

const hours = (secs) => (secs >= 3600 ? `${Math.round(secs / 3600)}h` : `${Math.round(secs / 60)}m`);

/* ------------------------------------------------------------- day strip ---
 *
 * Each day carries its own 24-hour histogram, which is the entire reason this
 * is better than a list of dates: a quiet Thursday looks quiet before you
 * open it. Square-rooted, because one windy hour would otherwise flatten the
 * other twenty-three into nothing.
 */
function dayShape(shape) {
  const peak = Math.max(1, ...shape);
  const bars = shape.map((v, i) => {
    const h = Math.sqrt(v / peak) * 12;
    return `<rect x="${(i * 2).toFixed(2)}" y="${(12 - h).toFixed(2)}" width="1.3" height="${Math.max(0.6, h).toFixed(2)}" rx=".5"/>`;
  }).join('');
  return `<svg class="tlshape" viewBox="0 0 48 12" preserveAspectRatio="none" aria-hidden="true">${bars}</svg>`;
}

function dayStrip(days, day) {
  if (!days || !days.length) return '';
  return `<div class="tldays">${days.map((d) => `<button class="tlday${d.day === day ? ' on' : ''}"
      data-tl-day="${esc(d.day)}" type="button">
      <b>${esc(tlDayLabel(d.day))}</b>
      ${dayShape(d.shape || [])}
      <s>${esc(hours(d.seconds))} recorded</s>
      ${d.events ? `<u>${d.events}</u>` : ''}
    </button>`).join('')}</div>`;
}

/* ---------------------------------------------------------------- ribbon ---*/

const W = 1000;

function ribbon(data) {
  const span = Math.max(1, data.end - data.start);
  const at = (t) => ((t - data.start) / span) * W;
  const bw = W / Math.max(1, data.bars.length);

  /* Three different nothings, and conflating them is how you conclude
     footage is missing when it is simply still:
       .n  outside the recording entirely — most of today is the future
       .g  a bucket that only partly survived: a retention edge or a crash
       (bare) a quiet minute, which is not a fault at all */
  const none = [
    data.first > data.start ? `<rect class="n" x="0" y="0" width="${at(data.first).toFixed(2)}" height="100"/>` : '',
    data.last < data.end ? `<rect class="n" x="${at(data.last).toFixed(2)}" y="0" width="${(W - at(data.last)).toFixed(2)}" height="100"/>` : '',
  ].join('');
  const gaps = data.bars.filter((b) => b.s < 240 && b.t >= data.first && b.t < data.last).map((b) =>
    `<rect class="g" x="${at(b.t).toFixed(2)}" y="0" width="${bw.toFixed(2)}" height="100"/>`).join('');

  const peak = Math.max(1, data.peak);
  const bars = data.bars.filter((b) => b.m > 0).map((b) => {
    const h = Math.max(1.5, Math.sqrt(b.m / peak) * 100);
    return `<rect class="m" x="${at(b.t).toFixed(2)}" y="${(100 - h).toFixed(2)}" width="${bw.toFixed(2)}" height="${h.toFixed(2)}"/>`;
  }).join('');

  /* Three-hourly rules. Rects rather than lines: the SVG is stretched with
     preserveAspectRatio="none", which would make a 1px stroke 1px wide in
     one axis and something else in the other. */
  let grid = '';
  for (let t = data.start; t < data.end; t += 3 * 3600) {
    grid += `<rect class="r" x="${at(t).toFixed(2)}" y="0" width="1" height="100"/>`;
  }

  const marks = (data.markers || []).map((m) =>
    `<rect class="k ${m.sev === 'alert' ? 'alert' : 'det'}" x="${Math.max(0, at(m.t) - 1.5).toFixed(2)}"
       y="0" width="${Math.max(3, at(m.end) - at(m.t)).toFixed(2)}" height="10"/>`).join('');

  const labels = [0, 6, 12, 18].map((h) => {
    const t = data.start + h * 3600;
    return `<em style="left:${((at(t) / W) * 100).toFixed(2)}%">${h === 0 ? '12a' : h === 12 ? '12p' : h > 12 ? `${h - 12}p` : `${h}a`}</em>`;
  }).join('');

  return `<div class="tlribbon" data-tl-scrub="1">
    <svg class="tlbars" viewBox="0 0 ${W} 100" preserveAspectRatio="none" aria-hidden="true">
      ${none}${gaps}${grid}${bars}
    </svg>
    <svg class="tlmarks" viewBox="0 0 ${W} 10" preserveAspectRatio="none" aria-hidden="true">${marks}</svg>
    <i class="tlhead" style="left:0%"></i>
    <span class="tlhours">${labels}</span>
  </div>`;
}

/* ------------------------------------------------------------- the page ---*/

export function timelineHtml(t) {
  const { camera, cameras, days, day, data, speed, playing, hopMode, tz } = t;
  const cams = (cameras || []).map((c) => `<button class="pill${c.name === camera ? ' on' : ''}"
      data-older-cam="${esc(c.name)}" type="button">${esc(prettyName(c.name))}</button>`).join('');

  if (!days) return `<div class="pills">${cams}</div><p class="empty">loading…</p>`;
  if (!days.length) {
    return `<div class="pills">${cams}</div>
      <p class="empty">Nothing recorded on this camera yet.</p>`;
  }

  const body = !data ? '<p class="empty">loading that day…</p>' : `
    <div class="tlview">
      <video class="tlvid" playsinline muted preload="auto" disablepictureinpicture></video>
      <img class="tlsharp on" alt="" decoding="async"
        data-at="${Math.floor(t.playhead)}"
        src="/api/v1/footage/${encodeURIComponent(camera)}/frame/${Math.floor(t.playhead)}?h=720">
      <span class="tlclock"><b>${esc(clockOf(t.playhead, tz))}</b><s>${esc(tlDayLabel(day))}</s></span>
      <span class="tlspeed"${playing ? '' : ' hidden'}>${speed}&times;</span>
      ${data.coverage < 0.97 ? `<span class="tlgap">${Math.round((1 - data.coverage) * 100)}% missing</span>` : ''}
    </div>
    ${ribbon(data)}
    <div class="tltrans">
      <button class="tlb" data-tl-hop="-1" type="button" aria-label="Previous">${svg('chevron_left')}</button>
      <button class="tlb big" data-tl-play="1" type="button" aria-label="${playing ? 'Pause' : 'Play'}">${
        svg('play_arrow', playing ? 'off' : '')}${svg('pause', playing ? '' : 'off')}</button>
      <button class="tlb" data-tl-hop="1" type="button" aria-label="Next">${svg('chevron_right')}</button>
      <button class="tlb spd" data-tl-speed="1" type="button">${speed}&times;</button>
      <button class="tlb watch" data-tl-watch="1" type="button">${svg('play_arrow')}Watch 1&times;</button>
    </div>
    <div class="pills tlhop">
      <span class="tlhl">Jump to</span>
      <button class="pill${hopMode === 'motion' ? ' on' : ''}" data-tl-hopmode="motion" type="button">Motion
        <i>${data.runs.length}</i></button>
      <button class="pill${hopMode === 'events' ? ' on' : ''}${data.markers.length ? '' : ' off'}"
        data-tl-hopmode="events" type="button">Events <i>${data.markers.length}</i></button>
    </div>`;

  return `<div class="pills">${cams}</div>${dayStrip(days, day)}<div class="tl">${body}</div>`;
}

/** front_door -> Front Door. Kept local so this module imports only drawing. */
export function prettyName(name) {
  return String(name).split('_').map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
}

export { pad };
