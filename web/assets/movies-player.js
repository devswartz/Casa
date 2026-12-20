/*
 * Movies & TV: the player.
 *
 * One <video>, driven by POST /api/v1/movies/items/:id/play. The bytes come
 * straight from Jellyfin (the response's `url`), never through casa. Safari and
 * the iOS web view play HLS natively; everywhere else hls.js is loaded on first
 * use from /assets/vendor/. Progress is reported to Jellyfin as the phone
 * plays — playing once, progress every 10 s and on pause/resume/seek, stopped
 * on close, end and page hide — because that is what saves the resume point and
 * what stops Jellyfin's ffmpeg.
 *
 * Nothing here picks a track unless the person did. A failure (the play call,
 * the stream, the progress report) is drawn on screen with its reason.
 */
import { esc } from './parts.js?v=117';
import { svg } from './icons.js?v=117';
import { errorHtml, methodBadges, normError, playBody, reportBody, trackSelect } from './movies-view.js?v=117';

const REPORT_EVERY_MS = 10_000;
const HLS_SRC = '/assets/vendor/hls.min.js?v=117';

let hlsLoad = null;
/** hls.js, loaded once. Resolves to the Hls class, or null where MSE is unavailable. */
function loadHls() {
  if (window.Hls) return Promise.resolve(window.Hls);
  hlsLoad ??= new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = HLS_SRC;
    s.onload = () => resolve(window.Hls);
    s.onerror = () => { hlsLoad = null; reject(new Error('Could not load the video player library (hls.js).')); };
    document.head.append(s);
  });
  return hlsLoad;
}

const headers = { 'X-Casa': '1', 'Content-Type': 'application/json' };

/**
 * Open the player.
 *   api    casa's fetch wrapper (handles sign-out)
 *   itemId the Jellyfin item to play
 *   title / sub   what to show in the top bar
 *   opts   {audio, subtitle, start, quality, network}: only what the person chose
 *   onClose  called after the player is torn down, with the last position
 * Returns { close }.
 */
export function openPlayer({ api, itemId, title, sub = '', opts = {}, onClose = () => {} }) {
  const root = document.createElement('div');
  root.className = 'mvp';
  root.innerHTML = `
    <header class="mvp-top">
      <button type="button" data-x="close" aria-label="Close">${svg('chevron_left')}</button>
      <span class="mvp-t"><b>${esc(title)}</b><small>${esc(sub)}</small></span>
      <span class="mvp-badges" data-r="badges"></span>
      <button type="button" data-x="gear" aria-label="Playback settings" hidden>${svg('sensors')}</button>
    </header>
    <video playsinline webkit-playsinline controls preload="auto"></video>
    <div class="mvp-msg" data-r="msg"><i class="mvp-spin"></i><span>Starting…</span></div>
    <div class="mvp-warn" data-r="warn" hidden></div>
    <div class="mvp-sheet" data-r="sheet" hidden></div>`;
  document.body.append(root);
  document.body.classList.add('mvp-open');

  const $ = (r) => root.querySelector(`[data-r="${r}"]`);
  const video = root.querySelector('video');
  const st = {
    s: null,            // the PlaySession
    opts: { ...opts },  // {audio, subtitle, quality, network}: what the person chose, nothing else
    hls: null, timer: 0, hide: 0,
    started: false,     // `playing` reported for this session
    stopped: false,     // `stopped` reported for this session
    triedAlt: false, gen: 0, closed: false,
  };

  const msg = (html) => { const m = $('msg'); m.innerHTML = html || ''; m.hidden = !html; };
  const warn = (text) => { const w = $('warn'); w.textContent = text || ''; w.hidden = !text; };
  const fail = (e) => msg(`${errorHtml(e, { retry: false })}<div class="mvp-acts">
    ${st.s?.alt_url && !st.triedAlt ? '<button type="button" data-x="alt">Try the other address</button>' : ''}
    <button type="button" data-x="again">Try again</button><button type="button" data-x="close">Close</button></div>`);

  /* ----------------------------------------------------------- reporting -- */
  /** Fire a report. keepalive lets `stopped` outlive the page; failures show. */
  async function report(kind, { keepalive = false } = {}) {
    if (!st.s) return;
    if (kind === 'stopped') { if (st.stopped) return; st.stopped = true; }
    try {
      const r = await fetch(`/api/v1/movies/playback/${kind}`, {
        method: 'POST', credentials: 'same-origin', headers, keepalive,
        body: JSON.stringify(reportBody(st.s, video)),
      });
      if (!r.ok) {
        const e = normError(r.status, await r.json().catch(() => null));
        if (!st.closed) warn(`Progress is not being saved: ${e.reason}`);
        return;
      }
      const j = await r.json().catch(() => ({}));
      if (!st.closed) warn(j.warning || '');
    } catch (e) {
      if (!st.closed && !keepalive) warn(`Progress is not being saved: could not reach casa (${e.message}).`);
    }
  }
  const tick = () => { clearInterval(st.timer); st.timer = setInterval(() => { if (!video.paused) report('progress'); }, REPORT_EVERY_MS); };

  /* ------------------------------------------------------------- loading -- */
  function teardownStream() {
    clearInterval(st.timer);
    if (st.hls) { st.hls.destroy(); st.hls = null; }
    video.removeAttribute('src');
    video.querySelectorAll('track').forEach((t) => t.remove());
    video.load();
  }

  async function attach(url, kind, start) {
    const seekOnce = () => { if (start > 0 && Math.abs(video.currentTime - start) > 2) video.currentTime = start; };
    if (kind === 'hls' && !video.canPlayType('application/vnd.apple.mpegurl')) {
      const Hls = await loadHls();
      if (!Hls?.isSupported()) throw Object.assign(new Error('This browser cannot play HLS video.'), { friendly: true });
      const h = new Hls({ startPosition: start > 0 ? start : -1, enableWorker: true });
      st.hls = h;
      h.on(Hls.Events.ERROR, (_e, d) => {
        if (!d.fatal) return;
        if (d.type === Hls.ErrorTypes.NETWORK_ERROR && d.details === 'manifestLoadError' || d.type === Hls.ErrorTypes.MEDIA_ERROR && !d.recoverable) {
          return fail({ service: 'jellyfin', reason: `The stream failed to load (${d.details}).` });
        }
        if (d.type === Hls.ErrorTypes.MEDIA_ERROR) return h.recoverMediaError();
        fail({ service: 'jellyfin', reason: `The stream stopped (${d.details}).` });
      });
      h.loadSource(url);
      h.attachMedia(video);
    } else {
      video.src = url;
      video.addEventListener('loadedmetadata', seekOnce, { once: true });
    }
    // A sidecar subtitle (direct play). HLS carries its text subtitles inside the manifest.
    for (const t of st.s.subtitles || []) {
      if (t.delivery !== 'External' || !t.url || t.index !== st.s.subtitle_index) continue;
      const el = document.createElement('track');
      Object.assign(el, { kind: 'subtitles', label: t.title || t.language || 'Subtitles', srclang: t.language || 'und', src: t.url, default: true });
      video.append(el);
    }
  }

  /** Ask casa how to play, then play it. `at` is where to start (seconds). */
  async function load(at) {
    const gen = ++st.gen;
    msg('<i class="mvp-spin"></i><span>Starting…</span>');
    teardownStream();
    st.started = false; st.stopped = false; st.triedAlt = false; st.s = null;
    let s;
    try {
      const r = await api(`/api/v1/movies/items/${encodeURIComponent(itemId)}/play`, {
        method: 'POST', body: JSON.stringify(playBody({ ...st.opts, start: at })),
      });
      const body = await r.json().catch(() => null);
      if (!r.ok) throw normError(r.status, body);
      s = body;
    } catch (e) {
      if (gen !== st.gen || st.closed) return;
      return fail(e.reason ? e : { service: 'casa', reason: `Could not reach casa (${e.message}).` });
    }
    if (gen !== st.gen || st.closed) return;
    st.s = s;
    $('badges').innerHTML = methodBadges(s) + `<span class="mvp-net" title="Streaming over the ${s.network === 'lan' ? 'home network' : 'internet'}">${s.network === 'lan' ? 'Home' : 'Away'}</span>`;
    root.querySelector('[data-x="gear"]').hidden = false;
    try { await attach(s.url, s.kind, s.start_sec || 0); } catch (e) {
      return fail({ service: 'casa', reason: e.message });
    }
    if (gen !== st.gen || st.closed) return;
    video.play().catch(() => msg('<span>Tap play to start.</span>')); // autoplay can be refused; the controls still work
  }

  /** Same item, same place, different choice (track, quality, network). */
  function restart() {
    const at = video.currentTime || st.s?.start_sec || 0;
    const old = st.s;
    if (old && st.started && !st.stopped) report('stopped');
    load(at);
  }

  async function useAlt() {
    if (!st.s?.alt_url) return;
    st.triedAlt = true;
    const at = video.currentTime || st.s.start_sec || 0;
    teardownStream();
    msg('<i class="mvp-spin"></i><span>Trying the other address…</span>');
    st.s = { ...st.s, url: st.s.alt_url, network: st.s.network === 'lan' ? 'away' : 'lan' };
    $('badges').innerHTML = methodBadges(st.s) + `<span class="mvp-net">${st.s.network === 'lan' ? 'Home' : 'Away'}</span>`;
    try { await attach(st.s.url, st.s.kind, at); video.play().catch(() => {}); } catch (e) { fail({ service: 'casa', reason: e.message }); }
  }

  /* -------------------------------------------------------------- events -- */
  video.addEventListener('playing', () => {
    msg('');
    if (!st.started) { st.started = true; report('playing'); } else report('progress');
    tick();
    clearTimeout(st.hide); st.hide = setTimeout(() => root.classList.add('quiet'), 3000);
  });
  video.addEventListener('waiting', () => { if (st.s && !video.paused) msg('<i class="mvp-spin"></i><span>Buffering…</span>'); });
  video.addEventListener('canplay', () => { if (!video.paused) msg(''); });
  video.addEventListener('pause', () => {
    root.classList.remove('quiet');
    if (st.started && !video.ended) report('progress');
  });
  video.addEventListener('seeked', () => { if (st.started) report('progress'); });
  video.addEventListener('ended', () => {
    report('stopped');
    msg('<span>Finished.</span><div class="mvp-acts"><button type="button" data-x="close">Close</button></div>');
  });
  video.addEventListener('error', () => {
    if (!st.s) return;
    const code = video.error?.code;
    fail({ service: 'jellyfin', reason: `The phone could not play this stream${code ? ` (media error ${code})` : ''}.` });
  });
  const reveal = () => { root.classList.remove('quiet'); clearTimeout(st.hide); if (!video.paused) st.hide = setTimeout(() => root.classList.add('quiet'), 3000); };
  root.addEventListener('pointerdown', reveal);
  root.addEventListener('mousemove', reveal);

  // Page hide: the page may never run again, so `stopped` goes out keepalive.
  // Coming back from the back/forward cache restarts the Jellyfin session.
  const onHide = () => { if (st.started) report('stopped', { keepalive: true }); };
  const onShow = (ev) => { if (ev.persisted && st.s && !st.closed) { st.stopped = false; if (!video.paused) report('playing'); } };
  const onVis = () => { if (document.hidden && st.started && !st.stopped) report('progress', { keepalive: true }); };
  window.addEventListener('pagehide', onHide);
  window.addEventListener('pageshow', onShow);
  document.addEventListener('visibilitychange', onVis);

  /* ----------------------------------------------------------- the sheet -- */
  function sheet() {
    const s = st.s; if (!s) return;
    const el = $('sheet');
    const chosenA = st.opts.audio ?? null, chosenS = st.opts.subtitle ?? null;
    el.innerHTML = `<div class="mvp-card">
      <h4>Playback</h4>
      <p class="mvp-how">${methodBadges(s)}</p>
      ${s.reasons?.length ? `<ul class="mvp-why">${s.reasons.map((r) => `<li>${esc(r)}</li>`).join('')}</ul>` : ''}
      ${(s.audio || []).length > 1 ? trackSelect('audio', 'Audio', s.audio, chosenA) : ''}
      ${(s.subtitles || []).length ? trackSelect('subtitle', 'Subtitles', s.subtitles, chosenS, { off: true }) : ''}
      <label class="mv-pick"><span>Quality</span><select data-pick="quality">
        <option value="auto"${st.opts.quality !== 'original' ? ' selected' : ''}>Auto${s.network === 'away' ? ' (capped for the connection)' : ''}</option>
        <option value="original"${st.opts.quality === 'original' ? ' selected' : ''}>Original (may buffer)</option></select></label>
      <label class="mv-pick"><span>Connection</span><select data-pick="network">
        <option value=""${!st.opts.network ? ' selected' : ''}>Automatic (${s.network === 'lan' ? 'at home' : 'away'})</option>
        <option value="lan"${st.opts.network === 'lan' ? ' selected' : ''}>At home</option>
        <option value="away"${st.opts.network === 'away' ? ' selected' : ''}>Away</option></select></label>
      <button type="button" data-x="sheetclose">Done</button></div>`;
    el.hidden = false;
  }

  root.addEventListener('change', (ev) => {
    const sel = ev.target.closest('[data-pick]'); if (!sel) return;
    const k = sel.dataset.pick, v = sel.value;
    if (k === 'audio') st.opts.audio = v === '' ? null : Number(v);
    else if (k === 'subtitle') st.opts.subtitle = v === '' ? null : v;
    else st.opts[k] = v === '' ? null : v;
    $('sheet').hidden = true;
    restart();
  });

  root.addEventListener('click', (ev) => {
    const b = ev.target.closest('[data-x]'); if (!b) return;
    const x = b.dataset.x;
    if (x === 'close') close();
    else if (x === 'gear') sheet();
    else if (x === 'sheetclose') $('sheet').hidden = true;
    else if (x === 'alt') useAlt();
    else if (x === 'again') load(video.currentTime || opts.start || 0);
  });
  const onKey = (ev) => { if (ev.key === 'Escape') close(); };
  document.addEventListener('keydown', onKey);

  /* --------------------------------------------------------------- close -- */
  function close() {
    if (st.closed) return;
    const pos = video.currentTime || 0;
    if (st.started) report('stopped', { keepalive: true });
    st.closed = true; st.gen++;
    window.removeEventListener('pagehide', onHide);
    window.removeEventListener('pageshow', onShow);
    document.removeEventListener('visibilitychange', onVis);
    document.removeEventListener('keydown', onKey);
    clearTimeout(st.hide);
    video.pause();
    teardownStream();
    root.remove();
    document.body.classList.remove('mvp-open');
    onClose(pos);
  }

  load(opts.start || 0);
  return { close };
}
