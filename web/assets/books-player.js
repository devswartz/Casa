/*
 * Audiobooks: the player. One per page, created once by app.js and kept for
 * the life of the page, so a book keeps playing while the person moves around
 * Media (and the rest of casa). It owns two things on <body>:
 *   #bk-mini    the mini-player bar above the tab bar (shown on Media screens)
 *   #bk-player  the full player sheet
 *
 * A book is a timeline of one or more audio files (docs/books-api.md: an mp3
 * per chapter for most books, one m4b for a few). Everything here speaks in
 * BOOK seconds; a track's own time is `book - track.offset_sec`. Two <audio>
 * elements take turns: while one plays, the next file is loaded into the other
 * so the hand-over at a file boundary is a swap, not a fetch (near-gapless; see
 * the limits note at the bottom).
 *
 * Progress goes to Audiobookshelf through casa: every 15 s while playing, and
 * on pause, after a seek, on close and on page hide. time_listened_sec is
 * wall-clock listening, never the distance seeked. A failed sync is shown in
 * the player and the bar ("Not saved: <reason>"), never swallowed.
 *
 * In the CasaHub iOS shell the sound comes from a native AVQueuePlayer
 * (ios/Casa/BookAudio.swift) instead, so a book keeps playing, and moves from
 * file to file, with the phone locked. The page then sends it the book and the
 * controls (window.webkit.messageHandlers.casaAudio) and hears back positions
 * (window.casaAudioEvent); everything else here, the UI and the sync, is the
 * same. `localStorage['casa.books.native'] = '0'` forces the web player.
 */
import { svg } from './icons.js?v=132';
import { wireArt } from './media-view.js?v=132';
import { wirePhotos } from './photo-viewer.js?v=132';
import {
  SPEEDS, chapterAt, chaptersPop, clampSpeed, clock, coverUrl, editionBook, editionsWith, errorHtml, miniHtml, nextChapterTarget, normSession,
  playerHtml, prevChapterTarget, sleepPop, sleepText, speedLabel, speedPop, trackAt,
} from './books-view.js?v=132';
import { normError } from './movies-view.js?v=132';

const P = '/api/v1/books';
const SYNC_EVERY_MS = 15_000;
export const SPEED_KEY = 'casa.books.speed';
// The iOS shell's native player, when present (absent in every browser).
const NATIVE = nativeBridge();
// ABS keeps one open session per person AND device, so the app's player and a
// browser tab do not close each other's sessions.
const DEVICE = NATIVE ? 'casa-ios' : 'casa-web';
const BACK = 15, FWD = 30;

export function createBooksPlayer({ api, onChange = () => {}, onFinish = () => {} }) {
  let S = null;                 // the loaded book: { book, sess, tracks, chapters, duration, ti, listened, ... }
  let speed = clampSpeed(safeGet(SPEED_KEY));
  let sleep = null;             // { mode: 'min', minutes, until } | { mode: 'chapter', chapter }
  let visible = false;          // the mini bar is only drawn on Media screens
  let dragging = false;
  let timer = 0, ticker = 0, seekSync = 0;
  // Opening a book is serialised: a second tap waits for the first to finish
  // (its session opened and, if superseded, closed again), and only the latest
  // tap still waiting runs. `gen` names the latest.
  let gen = 0, chain = Promise.resolve();

  const els = [mkAudio(), mkAudio()];
  let ai = 0;                   // which element is live
  const live = () => els[ai];
  const spare = () => els[1 - ai];
  let spareFor = -1;            // the track index the spare element has loaded

  const mini = document.createElement('div');
  mini.id = 'bk-mini'; mini.className = 'bk-mini'; mini.hidden = true;
  const sheet = document.createElement('div');
  sheet.id = 'bk-player'; sheet.className = 'bkp'; sheet.hidden = true;
  // The two <audio> elements live in the page (hidden) rather than detached, so
  // the page's own tools and tests can find them; they draw nothing.
  const holder = document.createElement('div');
  holder.hidden = true; holder.className = 'bk-audio';
  holder.append(...els);
  document.body.append(mini, sheet, holder);
  wireArt(mini); wireArt(sheet); wirePhotos(sheet);

  function mkAudio() {
    const a = new Audio();
    a.preload = 'auto';
    a.setAttribute('playsinline', '');
    a.dataset.books = '1';
    for (const ev of ['play', 'pause', 'timeupdate', 'ended', 'error', 'waiting', 'playing', 'ratechange', 'loadedmetadata']) {
      a.addEventListener(ev, (e) => onAudio(a, e));
    }
    return a;
  }

  /* --------------------------------------------------------------- calls -- */
  async function call(path, body, extra = {}) {
    let r;
    try { r = await api(path, { method: 'POST', body: JSON.stringify(body), ...extra }); } catch (e) {
      if (e.message === 'signed out') throw e;
      throw { error: 'unreachable', service: 'casa', reason: `Could not reach casa (${e.message}).` };
    }
    const j = await r.json().catch(() => null);
    if (!r.ok) throw normError(r.status, j);
    return j;
  }

  /* ------------------------------------------------------------ position -- */
  const pos = () => {
    if (!S) return 0;
    if (NATIVE) return Math.max(0, Math.min(S.duration || Infinity, nat.at));
    const t = S.tracks[S.ti];
    return t ? Math.min(S.duration, t.offset_sec + (live().currentTime || 0)) : 0;
  };
  const playing = () => Boolean(S && (NATIVE ? nat.playing : !live().paused));

  /** Load at a book position, on whichever player this page uses. */
  function loadAt(at, autoplay) {
    if (NATIVE) return nativeLoad(at, autoplay);
    const i = trackAt(S.tracks, at);
    return loadTrack(i, at - S.tracks[i].offset_sec, autoplay);
  }

  function loadTrack(i, within, autoplay) {
    const t = S.tracks[i];
    if (!t) return;
    S.ti = i;
    let el;
    const swapped = spareFor === i;
    if (swapped) { ai = 1 - ai; el = live(); } else { el = live(); el.src = t.url; }
    spareFor = -1;
    if (!swapped) { spare().removeAttribute('src'); spare().load(); }
    el.playbackRate = speed;
    const go = () => {
      try { el.currentTime = Math.max(0, within); } catch { /* not seekable yet */ }
      if (!autoplay) return;
      el.play().then(() => { if (swapped) { spare().removeAttribute('src'); spare().load(); } }, (e) => {
        // iOS may refuse to start a second element from the background: fall back to the first one.
        if (swapped && live() === el) { el.removeAttribute('src'); ai = 1 - ai; live().src = t.url; live().playbackRate = speed; live().play().catch((e2) => fail({ service: 'casa', reason: `The browser would not start playback (${e2.message}). Tap play.` }, true)); return; }
        fail({ service: 'casa', reason: `The browser would not start playback (${e.message}). Tap play.` }, true);
      });
    };
    if (el.readyState >= 1) go(); else el.addEventListener('loadedmetadata', go, { once: true });
    if (el.readyState < 1) el.load();
  }

  function seek(t) {
    if (!S || !S.tracks.length) return;
    t = Math.max(0, Math.min(S.duration - 0.25, t));
    const i = trackAt(S.tracks, t);
    const within = t - S.tracks[i].offset_sec;
    if (NATIVE) { nat.at = t; send({ op: 'seek', at: t }); }
    else if (i === S.ti && live().readyState >= 1) live().currentTime = within;
    else loadTrack(i, within, playing());
    clearTimeout(seekSync);
    seekSync = setTimeout(() => sync('seek'), 1200);
    paint();
  }

  /* --------------------------------------------------------- audio events -- */
  let lastTick = 0;
  function onAudio(a, e) {
    // An element emptied by leave() still delivers the events its old file had
    // queued (pause, a timeupdate at 0); they arrive in order before the next
    // file's loadedmetadata, possibly after the next edition's session is open.
    if (a.stale) { if (e.type !== 'loadedmetadata') return; a.stale = false; }
    // Nothing from an element while a book is being left or opened: the old
    // file's last events must never land on (or pause) the next one.
    if (a !== live() || !S || !S.sess || S.leaving) return;
    switch (e.type) {
      case 'timeupdate': {
        const now = performance.now();
        if (!a.paused && lastTick) S.listened += Math.min(2, (now - lastTick) / 1000);   // real time, never a seek
        lastTick = a.paused ? 0 : now;
        prepareNext();
        if (sleep?.mode === 'chapter' && chapterAt(S.chapters, pos()) !== sleep.chapter) { sleep = null; pause('sleep'); }
        paint(); break;
      }
      case 'play': case 'playing':
        lastTick = performance.now(); S.err = null; S.stalled = false; startSync(); paint(); break;
      case 'pause':
        lastTick = 0;
        if (!a.ended) { stopSync(); sync('pause'); }
        paint(); break;
      case 'waiting': S.stalled = true; paint(); break;
      case 'ended':
        if (S.ti + 1 < S.tracks.length) { loadTrack(S.ti + 1, 0, true); }
        else { stopSync(); S.ended = true; sync('end'); paint(); }
        break;
      case 'ratechange': if (a.playbackRate !== speed) a.playbackRate = speed; break;
      case 'error': recover(`media error ${a.error?.code ?? '?'}`); break;
      default: paint();
    }
  }

  /** Load the next file into the spare element while this one plays its last 30 s. */
  function prepareNext() {
    const n = S.ti + 1;
    if (n >= S.tracks.length || spareFor === n) return;
    const t = live();
    if (t.duration && t.duration - t.currentTime < 30) {
      spareFor = n;
      spare().src = S.tracks[n].url;
      spare().playbackRate = speed;
      spare().load();
    }
  }

  /**
   * A track failed to load. The signed URLs last 24 h and a 403 looks like any
   * other media error from here, so open a fresh session once at the same spot;
   * if that fails too, say so.
   */
  async function recover(why) {
    if (S.retried) return fail({ service: 'audiobookshelf', reason: `The audio file would not play (${why}). Try again, or check Audiobookshelf.` }, true);
    const s = S;
    s.retried = true;
    const at = pos();
    try {
      const sess = normSession(await call(`${P}/items/${encodeURIComponent(s.book.id)}/play`, { device: DEVICE }));
      if (S !== s || s.leaving) return quietClose(sess.session_id);
      Object.assign(s, { sess, tracks: sess.tracks });
      loadAt(at, true);
    } catch (e) { if (S === s) fail(e, true); }
  }

  function fail(e, stop) {
    S.err = e;
    if (stop) pause();
    paint();
  }

  /* ------------------------------------------------- native (iOS shell) -- */
  // What the native player last told us. `playing` is what the UI shows (set at
  // once on a tap); `was` is the last state the player itself reported, so a
  // pause it reports is still seen as a change and synced.
  const nat = { load: 0, at: 0, playing: false, was: false, heard: 0 };

  function send(m) {
    try { NATIVE.postMessage(m); } catch (e) { if (S) fail({ service: 'casa', reason: `The app's audio player did not answer (${e.message}).` }); }
  }

  function nativeLoad(at, autoplay) {
    const abs = (u) => new URL(u, location.href).href;
    nat.load += 1; nat.at = at; nat.heard = 0; nat.playing = autoplay; nat.was = false;
    send({
      op: 'load', load: nat.load, at, play: autoplay, rate: speed, duration: S.duration,
      title: S.book.title || '', author: S.book.author || '',
      artwork: S.book.cover ? abs(coverUrl(S.book.cover)) : null,
      tracks: S.tracks.map((t) => ({ url: abs(t.url), offset: t.offset_sec, duration: t.duration_sec })),
      chapters: S.chapters.map((c) => ({ start: c.start_sec, end: c.end_sec, title: c.title || '' })),
    });
    sendSleep();
  }

  /** The sleep timer runs in the native player too: page timers stop in the background. */
  function sendSleep() {
    if (!NATIVE || !S?.sess) return;
    if (!sleep) return send({ op: 'sleep' });
    if (sleep.mode === 'min') return send({ op: 'sleep', seconds: Math.max(1, (sleep.until - Date.now()) / 1000) });
    const c = S.chapters[sleep.chapter];
    return send(c ? { op: 'sleep', at: c.end_sec } : { op: 'sleep' });
  }

  function onNative(ev) {
    if (!S || !ev || ev.load !== nat.load) return;          // a late event from a previous book
    if (Number.isFinite(ev.at)) nat.at = ev.at;
    if (Number.isFinite(ev.listened)) { const d = ev.listened - nat.heard; if (d > 0) S.listened += d; nat.heard = ev.listened; }
    const was = nat.was;
    nat.was = nat.playing = Boolean(ev.playing);
    S.stalled = Boolean(ev.stalled);
    const hidden = document.visibilityState === 'hidden';
    if (ev.kind === 'error') { nat.was = nat.playing = false; recover(ev.reason || 'the app could not load it'); return; }
    if (ev.kind === 'sleep') { clearTimeout(sleep?.t); sleep = null; }
    if (ev.kind === 'ended') { stopSync(); S.ended = true; sync('end', { keepalive: hidden }); paint(); return; }
    if (nat.playing && !was) { lastSyncAt = Date.now(); S.err = null; startSync(); }
    else if (!nat.playing && was) { stopSync(); sync('pause', { keepalive: hidden }); }
    else if (ev.kind === 'seeked') sync('seek', { keepalive: hidden });     // a lock-screen skip or scrub
    // In the background this event is the only thing that runs the page, so it also carries the 15 s sync.
    else if (nat.playing && Date.now() - lastSyncAt >= SYNC_EVERY_MS) sync('tick', { keepalive: hidden });
    if (sleep?.mode === 'chapter' && chapterAt(S.chapters, pos()) !== sleep.chapter) { sleep = null; pause(); }
    paint();
  }
  if (NATIVE) window.casaAudioEvent = onNative;

  /* ----------------------------------------------------------------- sync -- */
  function startSync() { if (!timer) timer = setInterval(() => sync('tick'), SYNC_EVERY_MS); }
  function stopSync() { clearInterval(timer); timer = 0; }

  let lastSyncAt = 0;
  const round = (t) => Math.round(t * 10) / 10;
  /**
   * Save the position. Saves for one book run one after another (s.q), so a
   * tick already on its way can never land after the final close. Everything
   * after an await touches `s`, the book it was for, never whatever `S` is by
   * then (an edition switched to meanwhile).
   */
  async function sync(why, { keepalive = false } = {}) {
    const s = S;
    if (!s?.sess || s.leaving) return;
    lastSyncAt = Date.now();
    const body = { position_sec: round(pos()), time_listened_sec: Math.round(s.listened) };
    const took = s.listened;
    s.q = (s.q || Promise.resolve()).then(() => save(s, 'sync', body, keepalive)).then(() => {
      s.listened = Math.max(0, s.listened - took); s.syncErr = null; s.savedAt = Date.now();
    }, (e) => { s.syncErr = e; });
    await s.q;
    if (S === s) paint();
    return why;
  }

  /**
   * One sync/close call. A 404 means ABS no longer has the session open (it
   * expired, ABS restarted, or another open from this device closed it): open
   * a fresh session for the same edition and save into that, rather than fail
   * every 15 s with nothing saved.
   */
  async function save(s, kind, body, keepalive = false) {
    const extra = keepalive ? { keepalive: true } : {};
    try { return await call(`${P}/playback/${kind}`, { session_id: s.sess.session_id, ...body }, extra); } catch (e) {
      if (e?.status !== 404 || keepalive) throw e;
      const fresh = normSession(await call(`${P}/items/${encodeURIComponent(s.book.id)}/play`, { device: DEVICE }));
      s.sess = { ...s.sess, session_id: fresh.session_id };
      return call(`${P}/playback/${kind}`, { session_id: fresh.session_id, ...body }, extra);
    }
  }

  /** Close a session this page opened but never used (a superseded open): no position is saved. */
  function quietClose(sid) {
    call(`${P}/playback/close`, { session_id: sid }).catch(() => { /* ABS closes it anyway at this device's next open */ });
  }

  /**
   * Leave the loaded book for good: its sound stops at once (both <audio>
   * elements emptied, or the native player paused and its late events
   * dropped), then its position is saved and its ABS session closed. Resolves
   * to the failure, if any, so the caller can show it; never throws, so a
   * failed close never blocks what comes next.
   */
  async function leave({ keepalive = false } = {}) {
    const s = S;
    if (!s || s.leaving) return null;
    const at = round(pos());
    s.leaving = true;
    stopSync(); clearTimeout(seekSync); lastTick = 0;
    if (NATIVE) { if (s.sess) send({ op: 'pause' }); nat.load += 1; nat.playing = nat.was = false; nat.heard = 0; }
    else { for (const a of els) { a.stale = true; a.pause(); a.removeAttribute('src'); a.load(); } spareFor = -1; }
    s.at = at;
    await s.q;                       // a save already on its way lands first, never after the close
    if (!s.sess) return null;
    try { await save(s, 'close', { position_sec: at, time_listened_sec: Math.round(s.listened) }, keepalive); return null; } catch (e) { return e; } finally { s.sess = null; }
  }

  addEventListener('pagehide', () => { if (S) { leave({ keepalive: true }); if (NATIVE) send({ op: 'stop' }); } });
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden' && S) sync('hidden', { keepalive: true }); });
  // Anything else starting to play (the Movies & TV player) pauses the book.
  document.addEventListener('play', (e) => { if (S && e.target instanceof HTMLMediaElement && !e.target.dataset.books) pause('other'); }, true);

  /* ------------------------------------------------------------- controls -- */
  function play() {
    if (!S) return;
    if (!S.sess) { if (!S.opening) start(S.book); return; }   // still opening; or the open failed / the page hid and closed it: open again
    if (S.ended) { S.ended = false; seek(0); }
    if (NATIVE) { if (S.sess) { nat.playing = true; send({ op: 'play' }); paint(); } return; }
    live().playbackRate = speed;
    live().play().catch((e) => fail({ service: 'casa', reason: `The browser would not start playback (${e.message}).` }));
  }
  function pause() {
    if (!S) return;
    if (NATIVE) { nat.playing = false; send({ op: 'pause' }); paint(); } else live().pause();
  }
  const toggle = () => (playing() ? pause() : play());

  function setSpeed(v) {
    speed = clampSpeed(v);
    safeSet(SPEED_KEY, String(speed));
    for (const a of els) a.playbackRate = speed;
    if (NATIVE && S?.sess) send({ op: 'rate', rate: speed });
    paint();
  }

  function setSleep(k) {
    clearTimeout(sleep?.t);
    if (k === 'off') sleep = null;
    else if (k === 'chapter') sleep = S?.chapters.length ? { mode: 'chapter', chapter: chapterAt(S.chapters, pos()) } : null;
    else {
      const minutes = Number(k);
      sleep = { mode: 'min', minutes, until: Date.now() + minutes * 60_000 };
      sleep.t = setTimeout(() => { sleep = null; pause(); paint(); }, minutes * 60_000);
    }
    sendSleep();
    paint();
  }

  /* -------------------------------------------------------- media session -- */
  function mediaSession() {
    const ms = navigator.mediaSession;
    if (!ms || !S || NATIVE) return;      // the native player owns the lock screen
    const art = S.book.cover ? [{ src: new URL(coverUrl(S.book.cover), location.href).href, sizes: '512x512', type: 'image/jpeg' }] : [];
    const ch = S.chapters[chapterAt(S.chapters, pos())];
    try {
      ms.metadata = new MediaMetadata({ title: S.book.title, artist: S.book.author || '', album: ch ? ch.title : (S.book.series || ''), artwork: art });
    } catch { /* old WebKit */ }
    const h = {
      play: () => play(), pause: () => pause(),
      seekbackward: (d) => seek(pos() - (d?.seekOffset || BACK)),
      seekforward: (d) => seek(pos() + (d?.seekOffset || FWD)),
      seekto: (d) => { if (d?.seekTime != null) seek(d.seekTime); },
      previoustrack: S.chapters.length > 1 ? () => seek(prevChapterTarget(S.chapters, pos())) : null,
      nexttrack: S.chapters.length > 1 ? () => { const n = nextChapterTarget(S.chapters, pos()); if (n != null) seek(n); } : null,
    };
    for (const [k, fn] of Object.entries(h)) { try { ms.setActionHandler(k, fn); } catch { /* unsupported action */ } }
  }
  let msChapter = -2;
  function positionState() {
    const ms = navigator.mediaSession;
    if (!ms || !S || NATIVE) return;
    ms.playbackState = playing() ? 'playing' : 'paused';
    const c = chapterAt(S.chapters, pos());
    if (c !== msChapter) { msChapter = c; mediaSession(); }
    try { if (S.duration > 0) ms.setPositionState({ duration: S.duration, position: Math.min(S.duration, pos()), playbackRate: speed }); } catch { /* bad state */ }
  }

  /* ---------------------------------------------------------------- paint -- */
  const $ = (root, r) => root.querySelector(`[data-r="${r}"]`);

  function paint() {
    if (!S) return;
    const t = pos();
    const ci = chapterAt(S.chapters, t);
    const ch = S.chapters[ci];
    const on = playing();
    const problem = S.err ? S.err.reason : S.syncErr ? `Not saved: ${S.syncErr.reason}` : '';
    // mini
    mini.hidden = !visible || !sheet.hidden;
    document.body.classList.toggle('bk-mini-on', !mini.hidden);
    const mt = mini.querySelector('[data-m="toggle"]');
    if (mt) { mt.innerHTML = svg(on ? 'pause' : 'play_arrow'); mt.setAttribute('aria-label', on ? 'Pause' : 'Play'); }
    const ms = $(mini, 'msub');
    if (ms) { ms.textContent = problem || (ch ? ch.title : S.book.author); ms.classList.toggle('bad', Boolean(problem)); }
    const mp = $(mini, 'mprog');
    if (mp) mp.style.setProperty('--p', `${S.duration ? (t / S.duration) * 100 : 0}%`);
    // full
    if (!sheet.hidden) {
      const tg = sheet.querySelector('[data-p="toggle"]');
      tg.innerHTML = svg(on ? 'pause' : 'play_arrow'); tg.setAttribute('aria-label', on ? 'Pause' : 'Play');
      tg.classList.toggle('busy', Boolean(S.stalled && on));
      if (!dragging) { $(sheet, 'seek').value = String(Math.round(t)); $(sheet, 'pos').textContent = clock(t); }
      $(sheet, 'fill').style.width = `${S.duration ? ((dragging ? Number($(sheet, 'seek').value) : t) / S.duration) * 100 : 0}%`;
      $(sheet, 'left').textContent = `-${clock((S.duration - t) / speed)}`;
      $(sheet, 'chleft').textContent = ch && ch.end_sec > t ? `${clock((ch.end_sec - t) / speed)} left in chapter` : '';
      $(sheet, 'chapter').textContent = ch ? ch.title : '';
      $(sheet, 'speed').textContent = speedLabel(speed);
      $(sheet, 'sleep').textContent = sleep ? sleepText(sleep) : 'Sleep';
      sheet.querySelector('[data-p="sleep"]').classList.toggle('on', Boolean(sleep));
      sheet.querySelector('[data-p="prevch"]').disabled = S.chapters.length < 2;
      sheet.querySelector('[data-p="nextch"]').disabled = nextChapterTarget(S.chapters, t) == null;
      const msg = $(sheet, 'msg');
      msg.hidden = !problem;
      if (problem) msg.innerHTML = errorHtml(S.err || { ...S.syncErr, reason: `Progress not saved to Audiobookshelf: ${S.syncErr.reason}` }, { retry: Boolean(S.err) });
    }
    positionState();
    onChange();
  }

  function drawSheet() {
    sheet.innerHTML = playerHtml(S.book, S.chapters, S.duration);
    paint();
  }
  function drawMini() { mini.innerHTML = miniHtml(S.book); paint(); }

  /* --------------------------------------------------------------- events -- */
  sheet.addEventListener('click', (ev) => {
    const t = ev.target;
    const p = t.closest('[data-p]')?.dataset.p;
    const pop = $(sheet, 'pop');
    if (p === 'collapse') return collapse();
    if (p === 'toggle') return toggle();
    if (p === 'finish') { const id = S.book.id; collapse(); return onFinish(id); }
    if (p === 'back') return seek(pos() - BACK);
    if (p === 'fwd') return seek(pos() + FWD);
    if (p === 'prevch') return seek(prevChapterTarget(S.chapters, pos()));
    if (p === 'nextch') { const n = nextChapterTarget(S.chapters, pos()); if (n != null) seek(n); return; }
    if (p === 'speed') { pop.innerHTML = speedPop(speed); pop.hidden = false; return; }
    if (p === 'sleep') { pop.innerHTML = sleepPop(sleep); pop.hidden = false; return; }
    if (p === 'chapters') { pop.innerHTML = chaptersPop(S.chapters, chapterAt(S.chapters, pos())); pop.hidden = false;
      pop.querySelector('.on')?.scrollIntoView({ block: 'center' }); return; }
    const ed = t.closest('[data-edition]');
    if (ed) {
      // Another narrator: this one's position is saved (start closes its session), the other resumes from its own.
      const to = (S.book.editions || []).find((e) => e.id === ed.dataset.edition);
      if (to && to.id !== S.book.id) start(editionBook(S.book, to));
      return;
    }
    if (p === 'pop-close' || t === pop) { pop.hidden = true; return; }
    const sp = t.closest('[data-speed]'); if (sp) { setSpeed(sp.dataset.speed); pop.innerHTML = speedPop(speed); return; }
    const sl = t.closest('[data-sleep]'); if (sl) { setSleep(sl.dataset.sleep); pop.hidden = true; return; }
    const j = t.closest('[data-jump]'); if (j) { seek(S.chapters[Number(j.dataset.jump)].start_sec); pop.hidden = true; if (!playing()) play(); return; }
    if (t.closest('[data-retry]')) {
      // No session yet (the play call failed): ask again. Otherwise reload where we were.
      if (!S.sess) { start(S.book); return; }
      S.err = null; S.retried = false; seek(pos()); play();
    }
  });
  sheet.addEventListener('input', (ev) => {
    if (ev.target.dataset.r !== 'seek') return;
    dragging = true;
    $(sheet, 'pos').textContent = clock(Number(ev.target.value));
    paint();
  });
  sheet.addEventListener('change', (ev) => {
    if (ev.target.dataset.r !== 'seek') return;
    dragging = false;
    seek(Number(ev.target.value));
  });
  mini.addEventListener('click', (ev) => {
    const m = ev.target.closest('[data-m]')?.dataset.m;
    if (m === 'toggle') return toggle();
    if (m === 'back') return seek(pos() - BACK);
    if (m === 'open') return expand();
  });

  function expand() {
    if (!S) return;
    sheet.hidden = false;
    document.body.classList.add('bkp-open');
    drawSheet();
  }
  function collapse() {
    sheet.hidden = true;
    document.body.classList.remove('bkp-open');
    paint();
  }

  /** Every second while something is showing a clock (sleep countdown, position). */
  function tickOn() { if (!ticker) ticker = setInterval(() => { if (S && (sleep || playing())) paint(); }, 1000); }

  /* ----------------------------------------------------------------- open -- */
  /**
   * Start a book. `book` is a normalised Book (books-view.js). The session's
   * position_sec is ABS's resume point for this person; `at` overrides it
   * (a chapter tapped on the book page).
   */
  function start(book, opts = {}) {
    const my = ++gen;
    const run = chain.then(() => (my === gen ? open(book, opts, my) : undefined));
    chain = run.catch(() => {});
    return run;
  }

  async function open(book, { at = null, expand: show = true } = {}, my) {
    if (S && S.book.id === book.id && S.sess && !S.leaving) { if (at != null) seek(at); if (!playing()) play(); if (show) expand(); return; }
    let note = null;
    if (S) {
      // Another book or edition: this one is silenced, saved and closed first.
      const old = S;
      const e = await leave();
      if (e) note = { ...e, reason: `the ${edLabel(old.book)} position was not saved (${e.reason})` };
      if ((book.editions || []).some((x) => x.id === old.book.id)) book = { ...book, editions: editionsWith(book.editions, old.book.id, old.at) };
      if (my !== gen) return;        // tapped again meanwhile: that tap opens instead
    }
    const s = S = { book, sess: null, tracks: [], chapters: book.chapters || [], duration: book.duration_sec || 0, ti: 0, listened: 0, err: null, syncErr: note, opening: true };
    nat.at = 0;
    drawMini();
    if (show) expand();
    paintLoading(true);
    try {
      const raw = await call(`${P}/items/${encodeURIComponent(book.id)}/play`, { device: DEVICE });
      const sess = normSession(raw);
      if (my !== gen || S !== s) { quietClose(sess.session_id); return; }
      if (!sess.tracks.length) { quietClose(sess.session_id); throw { service: 'audiobookshelf', reason: 'Audiobookshelf returned no audio files for this book.' }; }
      Object.assign(s, { sess, tracks: sess.tracks, chapters: sess.chapters.length ? sess.chapters : s.chapters, duration: sess.duration_sec || s.duration });
      if (!(sess.current_sec === 0 && book.progress?.finished)) s.book = { ...s.book, editions: editionsWith(s.book.editions, book.id, sess.current_sec) };
      const from = at != null ? at : sess.current_sec;
      // "End of chapter" means this edition's chapter now; its numbering is not the old one's.
      if (sleep?.mode === 'chapter') sleep.chapter = chapterAt(s.chapters, from);
      s.opening = false;
      if (!sheet.hidden) drawSheet(); else drawMini();
      loadAt(from, true);
      msChapter = -2; mediaSession(); tickOn();
    } catch (e) {
      if (S === s) {
        // Shown in the player with Retry; the edition chips stay, so the one
        // just left (saved above) is one tap away. Nothing keeps sounding.
        s.opening = false; s.err = e;
        if (NATIVE) send({ op: 'stop' });
        paint();
      }
    } finally { if (my === gen) paintLoading(false); }
  }
  const edLabel = (b) => (b.editions || []).find((e) => e.id === b.id)?.label || b.title;
  function paintLoading(on) { sheet.classList.toggle('loading', on); mini.classList.toggle('loading', on); }

  /** Stop and forget the book (saves the position first). Resolves to that save's failure, if any. */
  async function stop() {
    if (!S) return null;
    const s = S, my = ++gen;         // an open still on its way closes its session instead
    clearTimeout(sleep?.t); sleep = null;
    const failed = await leave();
    if (my !== gen || S !== s) return failed;    // another book was tapped meanwhile
    if (NATIVE) send({ op: 'stop' });
    S = null; mini.hidden = true; collapse(); document.body.classList.remove('bk-mini-on'); onChange();
    return failed;
  }

  return {
    start, expand, collapse, stop, play, pause, seek, setSpeed, setSleep,
    /** Media screens show the bar; others do not (the book keeps playing). */
    setVisible(v) { visible = v; if (S) paint(); else mini.hidden = true; if (!v) collapse(); },
    /** What is loaded, for the book page to mark "Now playing" and its chapter. */
    now: () => (S ? { id: S.book.id, sec: pos(), playing: playing() } : null),
    isOpen: () => !sheet.hidden,
    get speed() { return speed; },
    SPEEDS,
    _els: els,
  };
}

function nativeBridge() {
  const b = globalThis.window?.webkit?.messageHandlers?.casaAudio;
  return b && safeGet('casa.books.native') !== '0' ? b : null;
}
function safeGet(k) { try { return localStorage.getItem(k); } catch { return null; } }
function safeSet(k, v) { try { localStorage.setItem(k, v); } catch { /* private mode */ } }

/*
 * Known limits of the web player (the iOS shell uses its native player instead):
 *   - In a WKWebView it needs the app's `audio` background mode and a .playback
 *     audio session to keep playing with the screen locked (the shell has both
 *     since 2026-12-02). Safari / a home screen web app usually continue.
 *   - The hand-over between files swaps two pre-loaded <audio> elements: a few
 *     tens of ms of gap is possible, and in the background iOS may refuse to
 *     start the second element; the 'ended' handler then reuses the first.
 *   - Timers (15 s sync, sleep timer) are throttled while the page is hidden,
 *     so a sleep timer can fire late in the background; the position is still
 *     synced on pause.
 */
