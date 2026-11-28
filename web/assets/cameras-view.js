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
import { svg } from './icons.js?v=20';
import { detailHead, esc } from './parts.js?v=20';

/* Frigate tracks person, car, dog and cat; this house has no cat, so the
   filter was a pill that always came back empty. Frigate still TRACKS cats —
   a neighbour's cat in the yard is still recorded, it just has no pill of its
   own and shows up under All. */
const LABELS = [['all', 'All'], ['person', 'People'], ['car', 'Cars'], ['dog', 'Dogs']];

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

/*
 * A still, repainted every 9s. Deliberately not the moving picture: two MJPEG
 * streams side by side is 3-10 Mbit/s for a page you are only glancing at.
 * The moving picture is one tap away, full screen, one camera at a time.
 */
const liveTile = (c, big) => `<button class="cam${big ? ' big' : ''}" data-cam="${esc(c.name)}" type="button">
    <img src="${esc(c.snapshot)}" alt="${esc(prettyCam(c.name))}" data-live="${esc(c.snapshot)}">
    <span class="camlabel"><i></i>${esc(prettyCam(c.name))}</span>
    <span class="camplay" data-watch="${esc(c.name)}">${svg('play_arrow')}<b>Live</b></span>
  </button>`;

const filterBar = (filter) => `<div class="pills">${LABELS.map(([k, label]) =>
  `<button class="pill${filter === k ? ' on' : ''}" data-filter="${k}" type="button">${label}</button>`).join('')}</div>`;

export function camerasHtml({ cameras, clips, filter }) {
  return `<div class="cams">${cameras.map((c) => liveTile(c, cameras.length === 1)).join('')}</div>
    ${filterBar(filter)}
    ${clipList(clips, true)}
    <button class="olderlink" data-older="1" type="button">
      ${svg('schedule')}<span><b>Older recordings</b>
      <s>Archived clips, and the continuous footage Frigate still has</s></span>
      ${svg('chevron_right')}</button>`;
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

/* ----------------------------------------------------- older recordings --
 *
 * Two stores behind one page. CLIPS are the nightly archive on the DAS and go
 * back months; FOOTAGE is the continuous recording, which only exists for as
 * long as Frigate keeps it. The page says which is which rather than pretending
 * one list covers both.
 */
const dayLabel = (day) => {
  const [y, m, d] = day.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const diff = Math.round((today - dt) / 86400000);
  if (diff === 0) return 'Today';
  if (diff === 1) return 'Yesterday';
  return dt.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
};

const hourLabel = (h) => {
  const n = Number(h);
  return `${((n + 11) % 12) + 1} ${n < 12 ? 'am' : 'pm'}`;
};

const mins = (s) => (s >= 3540 ? 'full hour' : `${Math.round(s / 60)} min`);

/** "22:19:39" from an archived file name -> "10:19 pm". */
const clock12 = (hms) => {
  const [h, m] = String(hms).split(':').map(Number);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return hms;
  return `${((h + 11) % 12) + 1}:${String(m).padStart(2, '0')} ${h < 12 ? 'am' : 'pm'}`;
};

export function olderHtml({ mode, camera, cameras, day, archive, footage, items, loading }) {
  const cams = cameras.map((c) => `<button class="pill${c.name === camera ? ' on' : ''}"
      data-older-cam="${esc(c.name)}" type="button">${esc(prettyCam(c.name))}</button>`).join('');
  const days = mode === 'clips'
    ? (archive || []).map((d) => ({ day: d.day, sub: `${d.clips} clip${d.clips === 1 ? '' : 's'}` }))
    : (footage || []).map((d) => ({ day: d.day, sub: `${d.hours.length} hour${d.hours.length === 1 ? '' : 's'}` }));

  const body = loading ? '<p class="empty">loading…</p>'
    : !days.length ? `<p class="empty">${mode === 'clips'
        ? 'Nothing archived for this camera yet.'
        : 'Frigate keeps about two days of continuous recording, and none of it is here yet.'}</p>`
    : `<div class="daylist">${days.map((d) => `<button class="dayrow${d.day === day ? ' on' : ''}"
          data-older-day="${esc(d.day)}" type="button">
          <b>${esc(dayLabel(d.day))}</b><s>${esc(d.sub)}</s>${svg('chevron_right')}</button>
        ${d.day === day ? `<div class="daybody">${
          mode === 'clips' ? clipGrid(items) : hourGrid(items)}</div>` : ''}`).join('')}</div>`;

  return detailHead('Older recordings', mode === 'clips'
    ? 'Event clips kept on the archive drive, long after Frigate drops them.'
    : 'The continuous recording — everything, not just events — for as long as Frigate holds it.', 'Cameras')
    + `<div class="pills">
        <button class="pill${mode === 'clips' ? ' on' : ''}" data-older-mode="clips" type="button">Clips</button>
        <button class="pill${mode === 'footage' ? ' on' : ''}" data-older-mode="footage" type="button">Footage</button>
      </div>
      <div class="pills">${cams}</div>`
    + body;
}

function clipGrid(items) {
  if (!items) return '<p class="empty">loading…</p>';
  if (!items.length) return '<p class="empty">No clips that day.</p>';
  return `<div class="arcgrid">${items.map((c) => `<button class="arcclip"
      data-clip="${esc(c.id)}" data-src="${esc(c.clip)}"
      data-title="${esc(`${c.label} · ${clock12(c.time)}`)}" type="button">
      <img src="${esc(c.thumbnail)}" alt="" loading="lazy">
      <span><b>${esc(clock12(c.time))}</b><s>${esc(c.label)}</s></span>
    </button>`).join('')}</div>`;
}

function hourGrid(hours) {
  if (!hours) return '<p class="empty">loading…</p>';
  if (!hours.length) return '<p class="empty">Nothing recorded that day.</p>';
  return `<div class="hourgrid">${hours.map((h) => `<button class="hourcell"
      data-hour-start="${h.start}" data-hour-end="${h.end}"
      data-title="${esc(hourLabel(h.hour))}" type="button">
      <b>${esc(hourLabel(h.hour))}</b><s>${esc(mins(h.seconds))}</s></button>`).join('')}</div>`;
}

/**
 * The full-screen live view: one camera, edge to edge, in the moving picture.
 *
 * An <img> rather than a <video> because the stream is MJPEG — go2rtc's own
 * port is not published off CT106, so WebRTC and MSE cannot be reached, and
 * the tunnel carries no UDP. MJPEG costs more bandwidth and has no audio, but
 * it plays in every browser including iOS, needs no player library, and the
 * lag is about a second.
 *
 * `&t=` not `?t=`: the signed path already carries its query string.
 */
export function liveHtml(camera, cameras, quality) {
  const c = cameras.find((x) => x.name === camera);
  if (!c) return '<p class="empty">No such camera.</p>';
  const others = cameras.filter((x) => x.name !== camera);
  const q = quality === 'low' ? 'fps=4&h=480' : 'fps=8&h=720';
  return `<div class="livewrap">
    <img class="liveimg" src="${esc(c.live)}&${q}&t=${Date.now()}" alt="${esc(prettyCam(c.name))}">
    <div class="livebar top">
      <button class="livebtn" data-closelive="1" type="button" aria-label="Close">${svg('chevron_left')}</button>
      <span class="livename"><i></i>${esc(prettyCam(c.name))}</span>
      <button class="livebtn q" data-quality="${quality === 'low' ? 'high' : 'low'}" type="button">${
        quality === 'low' ? 'Low' : 'HD'}</button>
    </div>
    ${others.length ? `<div class="livebar bottom">${others.map((o) =>
      `<button class="livebtn wide" data-watch="${esc(o.name)}" type="button">${svg('videocam')}${esc(prettyCam(o.name))}</button>`).join('')}</div>` : ''}
  </div>`;
}

/** The clip player. One <video>, controls, and a tap anywhere else to close. */
export function playerHtml(title, src) {
  return `<div class="pwrap">
    <video src="${esc(src)}" controls autoplay playsinline preload="metadata"></video>
    <p>${esc(title)}</p>
  </div>`;
}
