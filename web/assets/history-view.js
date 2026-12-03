/*
 * Map → History: one person's day, drawn.
 *
 * #map/history[/<person>[/<YYYY-MM-DD>]]. The trail with its direction, a
 * start and end pin, a marker at every stop with the place and how long, a
 * replay that walks a dot along the day with the time beside it, and the
 * day's stops and trips as a list (tap one to focus it on the map).
 *
 * The data is GET /api/v1/people/:key/history (src/history.ts, segmented by
 * src/trips.ts) — the same segmentation the drive-summary push uses, so the
 * page and the push never disagree about a drive. It is gated exactly like
 * the timeline: a person this account may not see is a 404 and is simply not
 * offered.
 *
 * FAILS VISIBLY. A failed load says so, names the reason, offers Retry and
 * draws NO trail — an empty map after an error would read as "stayed home
 * all day". An empty day says that, in words.
 *
 * Its own module and its own Leaflet map, so map-view.js (several sessions
 * edit it) only grows a button. Leaflet itself is the same vendored bundle.
 */
import { esc } from './parts.js?v=29';
import { peopleClock, peopleDayWord, peopleHue, peopleToday } from './map-view.js?v=29';

const MPH = 2.2369363;
const M_PER_MI = 1609.344;
/** A silence this long splits the drawn line: a hole is never drawn as a road. */
export const HIST_GAP_MS = 20 * 60_000;
/** One replay of the whole day, in real seconds. */
const REPLAY_MS = 24_000;

/* ------------------------------------------------------------- words --- */

export const histMiles = (m) => {
  if (!Number.isFinite(m)) return '';
  const mi = Math.round((m / M_PER_MI) * 10) / 10;
  return mi >= 100 ? `${Math.round(mi)} mi` : `${mi.toFixed(1)} mi`;
};
export const histMph = (mps) => (Number.isFinite(mps) && mps !== null ? `${Math.round(mps * MPH)} mph` : '');
export function histDur(ms) {
  if (!Number.isFinite(ms)) return '';
  const m = Math.max(1, Math.round(ms / 60_000));
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60); const r = m % 60;
  return r ? `${h} h ${r} min` : `${h} h`;
}
const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
export function histShift(iso, by) {
  const [y, m, d] = String(iso).split('-').map(Number);
  return ymd(new Date(y, (m || 1) - 1, (d || 1) + by, 12));
}
const firstName = (s) => String(s || '').split(/\s+/)[0];

/** `map/history/vida/2026-12-01` → { key, day }. Anything malformed is dropped. */
export function histRoute(route) {
  const [, , key, day] = String(route || '').split('/');
  return {
    key: key && /^[\w.-]+$/.test(key) ? key : null,
    day: day && /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : null,
  };
}

/* ---------------------------------------------------------- geometry --- */

/** Track → drawable runs, split at silences. [[lat, lon], …][] */
export function histRuns(track, gapMs = HIST_GAP_MS) {
  const runs = [];
  let cur = [];
  for (let i = 0; i < (track || []).length; i++) {
    const p = track[i];
    if (!Number.isFinite(p.lat) || !Number.isFinite(p.lon)) continue;
    if (cur.length && p.ts - cur[cur.length - 1].ts > gapMs) { runs.push(cur); cur = []; }
    cur.push(p);
  }
  if (cur.length) runs.push(cur);
  return runs;
}

/** Where they were at `t`: interpolated between the two fixes around it. */
export function histPosAt(track, t) {
  if (!track || !track.length) return null;
  if (t <= track[0].ts) return { lat: track[0].lat, lon: track[0].lon, ts: track[0].ts };
  const last = track[track.length - 1];
  if (t >= last.ts) return { lat: last.lat, lon: last.lon, ts: last.ts };
  let lo = 0; let hi = track.length - 1;
  while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (track[mid].ts <= t) lo = mid; else hi = mid; }
  const a = track[lo]; const b = track[hi];
  // Across a silence the dot waits at the last fix rather than gliding through walls.
  if (b.ts - a.ts > HIST_GAP_MS) return { lat: a.lat, lon: a.lon, ts: t };
  const f = (t - a.ts) / (b.ts - a.ts || 1);
  return { lat: a.lat + (b.lat - a.lat) * f, lon: a.lon + (b.lon - a.lon) * f, ts: t };
}

/** Initial bearing a→b in degrees, for the direction arrows. */
export function histBearing(a, b) {
  const r = Math.PI / 180;
  const y = Math.sin((b.lon - a.lon) * r) * Math.cos(b.lat * r);
  const x = Math.cos(a.lat * r) * Math.sin(b.lat * r) - Math.sin(a.lat * r) * Math.cos(b.lat * r) * Math.cos((b.lon - a.lon) * r);
  return ((Math.atan2(y, x) / r) + 360) % 360;
}

/** The fixes inside one segment. */
export const histSlice = (track, seg) => (track || []).filter((p) => p.ts >= seg.start_ms && p.ts <= seg.end_ms);

/* -------------------------------------------------------------- html --- */

const BACK = '<svg viewBox="0 0 24 24"><path d="M15 5l-7 7 7 7" fill="none" stroke="currentColor" stroke-width="2"/></svg>';
const CAR = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 16v2h2v-2h10v2h2v-6l-2-5H7l-2 5v4Zm2.5-1.5a1.5 1.5 0 1 1 0-3 1.5 1.5 0 0 1 0 3Zm9 0a1.5 1.5 0 1 1 0-3 1.5 1.5 0 0 1 0 3ZM7.6 9h8.8l1 2.5H6.6L7.6 9Z" fill="currentColor"/></svg>';
const WALK = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="13" cy="4.5" r="2" fill="currentColor"/><path d="m9 21 2.5-7 2.5 2.5V21M8 12l2-4.5 3.5 1 2 3.5 2.5 1" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const PIN = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 21s-6.5-6.1-6.5-11a6.5 6.5 0 0 1 13 0c0 4.9-6.5 11-6.5 11Z" fill="currentColor"/><circle cx="12" cy="10" r="2.4" fill="#0b0e15"/></svg>';

/** One row of the day's list. */
export function histSegHtml(s, i, sel) {
  const on = sel === i ? ' on' : '';
  if (s.kind === 'stop') {
    const end = s.open ? 'now' : peopleClock(s.end_ms);
    return `<li class="hseg stop${on}" data-hseg="${i}" role="button" tabindex="0">
      <span class="hseg-ic">${PIN}</span>
      <span class="hseg-t"><b>${esc(s.place_name)}</b><s>${esc(peopleClock(s.start_ms))} – ${esc(end)} · ${esc(histDur(s.dwell_ms))}${s.open ? ' so far' : ''}</s></span></li>`;
  }
  const facts = [histMiles(s.distance_m), histDur(s.duration_ms)];
  if (s.avg_mps != null) facts.push(`avg ${histMph(s.avg_mps)}`);
  if (s.top_mps != null) facts.push(`top ${histMph(s.top_mps)}`);
  return `<li class="hseg move ${s.kind}${on}" data-hseg="${i}" role="button" tabindex="0">
    <span class="hseg-ic">${s.kind === 'drive' ? CAR : WALK}</span>
    <span class="hseg-t"><b>${esc(s.from.place_name)} → ${esc(s.to.place_name)}${s.ended ? '' : ' <em>in progress</em>'}</b>
      <s>${esc(peopleClock(s.start_ms))} – ${esc(peopleClock(s.end_ms))}</s>
      <span class="hseg-stats">${facts.filter(Boolean).map((f) => `<i>${esc(f)}</i>`).join('')}</span></span></li>`;
}

function prefHtml(st, name) {
  const p = st.pref;
  if (!p) return '';
  if (p.error) return `<p class="hist-pref bad">Drive summaries: could not load your setting (${esc(p.error)}).</p>`;
  const row = (p.people || []).find((x) => x.key === st.key);
  if (!row) return '';
  const who = row.self ? 'my own drives' : `${esc(firstName(name))}’s drives`;
  const notes = [];
  if (p.mode === 'dry-run') notes.push('Dry run on the server: summaries are logged, not sent.');
  if (p.mode === 'off') notes.push('Alerts are switched off on the server.');
  if (p.quiet) notes.push(`Held during your quiet hours (${esc(p.quiet.start)}–${esc(p.quiet.end)}).`);
  return `<label class="hist-pref"><input type="checkbox" data-hpref="${esc(st.key)}"${row.on ? ' checked' : ''}>
    <span><b>Push a summary after ${who}</b><s>${notes.length ? notes.join(' ') : 'Distance, time and top speed, once each drive ends.'}</s></span></label>`;
}

/**
 * The whole panel, from state. Pure: the tests and the screenshots render it.
 * st = { people, key, day, today, data, err, loading, sel, playing, t, pref }
 */
export function historyHtml(st) {
  const people = st.people || [];
  const me = people.find((p) => p.key === st.key);
  const name = me ? me.name : st.key || '';
  const today = st.today || peopleToday();
  const atToday = st.day >= today;
  const chips = people.length > 1 ? `<div class="hist-people">${people.map((p, i) =>
    `<button class="hist-chip${p.key === st.key ? ' on' : ''}" data-hperson="${esc(p.key)}" type="button" style="--h:${esc(peopleHue(i))}">${esc(firstName(p.name))}</button>`).join('')}</div>` : '';
  const head = `<div class="hist-head">
    <button class="back" data-hback type="button" aria-label="Back to the map">${BACK}</button>
    <span class="hist-title"><b>History</b><s>${esc(name ? `${firstName(name)} · ` : '')}${esc(peopleDayWord(st.day))}</s></span></div>
    ${chips}
    <div class="hist-days">
      <button class="people-mapbtn" data-hday="${esc(histShift(st.day, -1))}" type="button" aria-label="Previous day">‹</button>
      <label class="hist-date"><span>${esc(peopleDayWord(st.day))}</span>
        <input type="date" data-hdate="1" value="${esc(st.day)}" max="${esc(today)}" aria-label="Pick a day"></label>
      <button class="people-mapbtn" data-hday="${esc(histShift(st.day, 1))}" type="button" aria-label="Next day"${atToday ? ' disabled' : ''}>›</button>
      ${atToday ? '' : `<button class="pill" data-hday="${esc(today)}" type="button">Today</button>`}
    </div>`;

  let body;
  if (st.peopleErr) {
    body = `<div class="hist-err" data-hist-err="1"><b>Could not load the household</b><span>${esc(st.peopleErr)}</span>
      <button class="pill" data-hretry type="button">Retry</button></div>`;
  } else if (!st.key) {
    body = '<p class="hist-empty">Nobody to show. People appear here once they are on the Map.</p>';
  } else if (st.err) {
    body = `<div class="hist-err" data-hist-err="1"><b>Could not load ${esc(firstName(name))}’s history</b><span>${esc(st.err)}</span>
      <button class="pill" data-hretry type="button">Retry</button></div>`;
  } else if (!st.data) {
    body = '<p class="hist-empty">Loading…</p>';
  } else if (!(st.data.track || []).length) {
    body = `<p class="hist-empty" data-hist-empty="1">No locations stored for ${esc(firstName(name))} on ${esc(peopleDayWord(st.day))}.${
      st.data.keep_days > 0 ? ` History is kept for ${esc(st.data.keep_days)} days.` : ''}</p>`;
  } else {
    const d = st.data;
    const segs = d.segments || [];
    const t = d.totals || {};
    const first = d.track[0].ts; const last = d.track[d.track.length - 1].ts;
    const now = Number.isFinite(st.t) ? st.t : first;
    const pct = last > first ? Math.round(((now - first) / (last - first)) * 1000) : 0;
    const stats = t.drives ? `<div class="hist-stats"><span><b>${esc(t.drives)}</b>drive${t.drives === 1 ? '' : 's'}</span>
      <span><b>${esc(histMiles(t.distance_m))}</b>driven</span><span><b>${esc(histDur(t.drive_ms))}</b>on the road</span>
      ${t.top_mps != null ? `<span><b>${esc(histMph(t.top_mps))}</b>top</span>` : ''}</div>` : '<p class="hist-note">No drives this day.</p>';
    body = `<div class="hist-replay">
        <button class="hist-play" data-hplay type="button" aria-label="${st.playing ? 'Pause' : 'Replay the day'}">${st.playing ? '❚❚' : '▶'}</button>
        <input type="range" min="0" max="1000" step="1" value="${pct}" data-hscrub="1" aria-label="Scrub through the day">
        <span class="hist-time" data-htime="1">${esc(peopleClock(now))}</span></div>
      ${stats}
      ${d.truncated ? '<p class="hist-note">A long day: the line is simplified.</p>' : ''}
      <ol class="hist-segs">${segs.length ? segs.map((s, i) => histSegHtml(s, i, st.sel)).join('') : '<li class="hist-note">Fixes, but no stop or trip long enough to list.</li>'}</ol>`;
  }
  return `<div class="hist-panel">${head}${prefHtml(st, name)}<div class="hist-body">${body}</div></div>
    <div class="hist-mapwrap"><div id="hist-stage" class="hist-stage"></div>
      <span class="people-attr">© OpenStreetMap contributors</span></div>`;
}

/* -------------------------------------------------------- controller --- */

let leafletLoading = null;
function loadLeaflet() {
  if (window.L) return Promise.resolve(window.L);
  if (leafletLoading) return leafletLoading;
  leafletLoading = new Promise((resolve, reject) => {
    const css = document.createElement('link');
    css.rel = 'stylesheet'; css.href = '/assets/vendor/leaflet.css?v=29';
    const js = document.createElement('script');
    js.src = '/assets/vendor/leaflet.js?v=29';
    js.onload = () => (window.L ? resolve(window.L) : reject(new Error('leaflet defined no L')));
    js.onerror = () => { leafletLoading = null; reject(new Error('the map could not load')); };
    document.head.append(css, js);
  });
  return leafletLoading;
}

export function createHistory(deps) {
  const st = { people: null, peopleErr: null, key: null, day: peopleToday(), today: null, data: null, err: null, sel: null, playing: false, t: NaN, pref: null, seq: 0 };
  const m = { map: null, layers: [], dot: null, raf: 0, hue: '200 85%' };
  const host = () => deps.host();
  let wired = false;

  const paint = () => {
    const el = host();
    const prev = el.querySelector('.hist-body');
    const keep = prev ? prev.scrollTop : 0;
    const stage = el.querySelector('#hist-stage');
    // Keep the Leaflet element across repaints: only the panel is re-rendered.
    if (stage && m.map) {
      const tmp = document.createElement('div');
      tmp.innerHTML = historyHtml(st);
      el.querySelector('.hist-panel').replaceWith(tmp.querySelector('.hist-panel'));
    } else {
      el.innerHTML = historyHtml(st);
    }
    const body = el.querySelector('.hist-body');
    if (body) body.scrollTop = keep;
  };

  const setRoute = () => deps.go(`map/history/${st.key || ''}${st.key ? `/${st.day}` : ''}`.replace(/\/$/, ''));

  async function loadPeople() {
    try {
      const d = await deps.apiJson('/api/v1/people');
      st.people = (d.people || []).map((p) => ({ key: p.key, name: p.name, is_me: !!p.is_me }));
      st.peopleErr = null;
    } catch (e) { st.people = []; st.peopleErr = e.message || String(e); }
  }

  async function loadPref() {
    try { st.pref = await deps.apiJson('/api/v1/drive-summaries'); } catch (e) { st.pref = { error: e.message || String(e) }; }
  }

  async function loadDay() {
    st.loadedFor = `${st.key}|${st.day}`;
    const seq = ++st.seq;
    st.data = null; st.err = null; st.sel = null; stop(); st.t = NaN;
    paint(); clearMap();
    if (!st.key) return;
    try {
      const d = await deps.apiJson(`/api/v1/people/${encodeURIComponent(st.key)}/history?day=${encodeURIComponent(st.day)}`);
      if (seq !== st.seq) return;
      if (!d || !Array.isArray(d.track) || !Array.isArray(d.segments)) throw new Error('the server sent something that is not a day');
      st.data = d; st.today = d.today || st.today;
      st.t = d.track.length ? d.track[0].ts : NaN;
    } catch (e) {
      if (seq !== st.seq) return;
      st.err = e.message || String(e);
    }
    paint();
    await draw();
  }

  function clearMap() {
    for (const l of m.layers) l.remove();
    m.layers = [];
    m.dot = null;
  }

  async function draw() {
    const el = host().querySelector('#hist-stage');
    if (!el) return;
    let L;
    try { L = await loadLeaflet(); } catch (e) { st.err = st.err || e.message; paint(); return; }
    if (!m.map || m.map.getContainer() !== el) {
      if (m.map) m.map.remove();
      m.map = L.map(el, { attributionControl: false, zoomControl: false, minZoom: 3, maxZoom: 19, zoomSnap: 0.5 });
      L.tileLayer('/api/v1/tiles/{z}/{x}/{y}.png', { minZoom: 3, maxZoom: 19, className: 'people-tile map' }).addTo(m.map);
      m.map.setView([39.5, -95], 4);
    }
    m.map.invalidateSize({ animate: false });
    clearMap();
    // An error or no data draws NOTHING: never a misleading empty trail.
    if (st.err || !st.data || !st.data.track.length) return;
    const idx = (st.people || []).findIndex((p) => p.key === st.key);
    m.hue = peopleHue(Math.max(0, idx));
    const add = (l) => { l.addTo(m.map); m.layers.push(l); return l; };
    const color = `hsl(${m.hue} 62%)`;
    const track = st.data.track;
    const bounds = [];
    for (const run of histRuns(track)) {
      const line = run.map((p) => [p.lat, p.lon]);
      bounds.push(...line);
      add(L.polyline(line, { color: '#0b0e15', weight: 7, opacity: 0.55, interactive: false }));
      add(L.polyline(line, { color, weight: 4, opacity: 0.95, interactive: false }));
      // Direction: an arrow roughly every eighth of the run, at least 3 fixes apart.
      const every = Math.max(3, Math.floor(run.length / 8));
      for (let i = every; i < run.length - 1; i += every) {
        const deg = histBearing(run[i - 1], run[i + 1]);
        add(L.marker([run[i].lat, run[i].lon], { interactive: false, keyboard: false,
          icon: L.divIcon({ className: 'hist-arrow', html: `<i style="transform:rotate(${deg.toFixed(0)}deg);--h:${m.hue}"></i>`, iconSize: [16, 16] }) }));
      }
    }
    // Focused segment on top, brighter.
    const seg = st.sel != null ? st.data.segments[st.sel] : null;
    if (seg && seg.kind !== 'stop') {
      const line = histSlice(track, seg).map((p) => [p.lat, p.lon]);
      if (line.length > 1) add(L.polyline(line, { color: '#fff', weight: 6, opacity: 0.9, interactive: false }));
    }
    for (const s of st.data.segments) {
      if (s.kind !== 'stop') continue;
      add(L.marker([s.lat, s.lon], { keyboard: false,
        icon: L.divIcon({ className: 'hist-stop', html: `<span><b>${esc(s.place_name)}</b><s>${esc(histDur(s.dwell_ms))}</s></span>`, iconSize: [12, 12] }) }));
    }
    const a = track[0]; const z = track[track.length - 1];
    add(L.marker([a.lat, a.lon], { keyboard: false, icon: L.divIcon({ className: 'hist-pin start', html: `<span>Start ${esc(peopleClock(a.ts))}</span>`, iconSize: [16, 16] }) }));
    add(L.marker([z.lat, z.lon], { keyboard: false, icon: L.divIcon({ className: 'hist-pin end', html: `<span>End ${esc(peopleClock(z.ts))}</span>`, iconSize: [16, 16] }) }));
    m.dot = add(L.marker([a.lat, a.lon], { keyboard: false, zIndexOffset: 900, icon: L.divIcon({ className: 'hist-dot', html: `<i style="--h:${m.hue}"></i>`, iconSize: [18, 18] }) }));
    placeDot();
    const focus = seg ? (seg.kind === 'stop' ? [[seg.lat, seg.lon]] : histSlice(track, seg).map((p) => [p.lat, p.lon])) : bounds;
    if (focus.length === 1) m.map.setView(focus[0], 16);
    else if (focus.length) m.map.fitBounds(L.latLngBounds(focus), { paddingTopLeft: [40, 40], paddingBottomRight: [110, 40], maxZoom: 17 });   // room for the stop labels, which hang right
  }

  function placeDot() {
    if (!m.dot || !st.data) return;
    const p = histPosAt(st.data.track, st.t);
    if (p) m.dot.setLatLng([p.lat, p.lon]);
    const lab = host().querySelector('[data-htime]');
    if (lab) lab.textContent = peopleClock(st.t);
    const r = host().querySelector('[data-hscrub]');
    const tr = st.data.track;
    if (r && tr.length > 1 && document.activeElement !== r) r.value = String(Math.round(((st.t - tr[0].ts) / (tr[tr.length - 1].ts - tr[0].ts)) * 1000));
  }

  function stop() { st.playing = false; cancelAnimationFrame(m.raf); m.raf = 0; }
  function play() {
    const tr = st.data && st.data.track;
    if (!tr || tr.length < 2) return;
    const a = tr[0].ts; const z = tr[tr.length - 1].ts;
    if (!(st.t < z)) st.t = a;
    st.playing = true;
    let last = performance.now();
    const rate = (z - a) / REPLAY_MS;
    const frame = (now) => {
      if (!st.playing) return;
      st.t = Math.min(z, st.t + (now - last) * rate);
      last = now;
      placeDot();
      if (st.t >= z) { stop(); paint(); return; }
      m.raf = requestAnimationFrame(frame);
    };
    m.raf = requestAnimationFrame(frame);
  }

  function wire() {
    if (wired) return;
    wired = true;
    const el = host();
    el.addEventListener('click', async (ev) => {
      const t = ev.target;
      if (t.closest('[data-hback]')) { stop(); deps.go('map'); return; }
      if (t.closest('[data-hretry]')) { if (st.peopleErr) await loadPeople(); await loadDay(); return; }
      const who = t.closest('[data-hperson]');
      if (who) { st.key = who.dataset.hperson; setRoute(); await loadDay(); return; }
      const day = t.closest('[data-hday]');
      if (day && !day.disabled) { st.day = day.dataset.hday; setRoute(); await loadDay(); return; }
      if (t.closest('[data-hplay]')) { if (st.playing) stop(); else play(); paint(); placeDot(); return; }
      const seg = t.closest('[data-hseg]');
      if (seg && st.data) {
        const i = Number(seg.dataset.hseg);
        st.sel = st.sel === i ? null : i;
        const s = st.data.segments[i];
        if (s && st.sel !== null) { stop(); st.t = s.start_ms; }
        paint(); await draw();
      }
    });
    el.addEventListener('keydown', (ev) => {
      if ((ev.key === 'Enter' || ev.key === ' ') && ev.target.closest?.('[data-hseg]')) { ev.preventDefault(); ev.target.click(); }
    });
    el.addEventListener('input', (ev) => {
      if (!ev.target.matches?.('[data-hscrub]') || !st.data || !st.data.track.length) return;
      stop();
      const tr = st.data.track;
      st.t = tr[0].ts + (Number(ev.target.value) / 1000) * (tr[tr.length - 1].ts - tr[0].ts);
      placeDot();
      const b = host().querySelector('[data-hplay]');
      if (b) b.textContent = '▶';
    });
    el.addEventListener('change', async (ev) => {
      if (ev.target.matches?.('[data-hdate]') && ev.target.value) { st.day = ev.target.value; setRoute(); await loadDay(); return; }
      const box = ev.target.closest?.('input[data-hpref]');
      if (box) {
        try {
          const r = await deps.api('/api/v1/drive-summaries', { method: 'PUT', body: JSON.stringify({ person: box.dataset.hpref, on: box.checked }) });
          const d = await r.json().catch(() => ({}));
          if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
          st.pref = d;
        } catch (e) { st.pref = { ...(st.pref || {}), error: `not saved: ${e.message || e}` }; }
        paint();
      }
    });
  }

  return {
    async show(route) {
      wire();
      const r = histRoute(route);
      if (!st.people) { paint(); await loadPeople(); }
      const visible = (st.people || []).map((p) => p.key);
      st.key = r.key && visible.includes(r.key) ? r.key
        : st.key && visible.includes(st.key) ? st.key
        : ((st.people || []).find((p) => p.is_me) || (st.people || [])[0] || {}).key || null;
      st.day = r.day || st.day || peopleToday();
      // The page's own clicks move the hash too; that echo must not reload.
      const echo = st.shown && st.loadedFor === `${st.key}|${st.day}`;
      st.shown = true;
      if (echo) return;
      void loadPref().then(paint);
      await loadDay();
    },
    hide() { stop(); st.shown = false; },
  };
}
