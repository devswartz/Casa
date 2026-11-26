/*
 * Cameras. Two live frames and the events Frigate recorded, nothing more:
 * clip review already has a good home in Frigate itself, and this page exists
 * so the question "who was at the door" takes one tap from a push.
 *
 * Images arrive as expiring signed URLs because an <img> cannot carry a bearer
 * token — the signature is the capability, and it is minted only after the
 * policy check. Live frames are cache-busted with `&t=`, never `?t=`: the
 * signed path already has a query string, and `?t=` would break the signature.
 */
import { svg } from './icons.js?v=17';
import { detailHead, esc } from './parts.js?v=17';

const LABELS = [['all', 'All'], ['person', 'People'], ['car', 'Cars'], ['dog', 'Dogs'], ['cat', 'Cats']];

export const prettyCam = (name) => name.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());

function when(ts) {
  const d = new Date(ts * 1000);
  const now = new Date();
  const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime() / 1000;
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (ts >= midnight) return { day: 'Today', time };
  if (ts >= midnight - 86400) return { day: 'Yesterday', time };
  return { day: d.toLocaleDateString([], { weekday: 'long', month: 'short', day: 'numeric' }), time };
}

const secs = (e) => (e.end && e.end > e.start ? Math.round(e.end - e.start) : null);

function clipRow(e, showCam) {
  const w = when(e.start);
  const d = secs(e);
  return `<li data-clip="${esc(e.id)}" data-src="${esc(e.clip || '')}"
      data-title="${esc(`${e.label} at the ${prettyCam(e.camera).toLowerCase()} · ${w.time}`)}">
    <img class="thumb" src="${esc(e.thumbnail)}" alt="" loading="lazy">
    <span class="rn">
      <b>${esc(e.label[0].toUpperCase() + e.label.slice(1))}${showCam ? ` · ${esc(prettyCam(e.camera))}` : ''}</b>
      <s>${esc(w.time)}${d ? ` · ${d}s` : ''}${e.score ? ` · ${Math.round(e.score * 100)}%` : ''}</s>
    </span>
    <span class="rv">${e.clip ? svg('play_arrow') : ''}</span>
  </li>`;
}

/** Events, newest first, split under Today / Yesterday / a date. */
function clipList(clips, showCam) {
  if (!clips.length) return '<p class="empty">Nothing recorded in this window.</p>';
  const out = [];
  let day = null;
  for (const e of clips) {
    const w = when(e.start);
    if (w.day !== day) { day = w.day; out.push(`<li class="head">${esc(day)}</li>`); }
    out.push(clipRow(e, showCam));
  }
  return `<ul class="rows clips">${out.join('')}</ul>`;
}

const liveTile = (c, big) => `<button class="cam${big ? ' big' : ''}" data-cam="${esc(c.name)}" type="button">
    <img src="${esc(c.snapshot)}" alt="${esc(prettyCam(c.name))}" data-live="${esc(c.snapshot)}">
    <span class="camlabel"><i></i>${esc(prettyCam(c.name))}</span>
  </button>`;

const filterBar = (filter) => `<div class="pills">${LABELS.map(([k, label]) =>
  `<button class="pill${filter === k ? ' on' : ''}" data-filter="${k}" type="button">${label}</button>`).join('')}</div>`;

export function camerasHtml({ cameras, clips, filter }) {
  return `<div class="cams">${cameras.map((c) => liveTile(c, cameras.length === 1)).join('')}</div>
    ${filterBar(filter)}
    ${clipList(clips, true)}`;
}

export function cameraDetailHtml({ camera, cameras, clips, filter }) {
  const c = cameras.find((x) => x.name === camera);
  if (!c) return '<p class="empty">No such camera.</p>';
  const last = clips[0] ? when(clips[0].start) : null;
  return detailHead(prettyCam(c.name), last ? `Last event ${last.day.toLowerCase()} at ${last.time}` : 'No recent events', 'Cameras')
    + `<div class="cams">${liveTile(c, true)}</div>`
    + filterBar(filter)
    + clipList(clips, false);
}

/** The clip player. One <video>, controls, and a tap anywhere else to close. */
export function playerHtml(title, src) {
  return `<div class="pwrap">
    <video src="${esc(src)}" controls autoplay playsinline preload="metadata"></video>
    <p>${esc(title)}</p>
  </div>`;
}
