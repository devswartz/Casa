/*
 * Movies & TV: the tab. Routes, fetching and state; every pixel it draws comes
 * from movies-view.js and the player from movies-player.js.
 *
 *   #movies                       library home (Continue, Next up, Latest, libraries)
 *   #movies/lib/<id>              a library as a grid (sort, unwatched, show more)
 *   #movies/find/<q>              library search
 *   #movies/item/<id>             a movie, series or episode
 *   #movies/discover[/<kind>]     Jellyseerr browse        #movies/discover/find/<q>
 *   #movies/title/<type>/<tmdb>   a title that may not be in the library yet
 *   #movies/requests              this person's own requests
 *
 * Every screen is one `go()` call. A failed fetch becomes errorHtml with the
 * server's reason; a successful empty one becomes emptyHtml. They never mix.
 */
import {
  backBar, discoverCard, emptyHtml, episodeRow, errorHtml, gridHtml, itemHtml, kindChips,
  filterByTitle, libraryHeadHtml, libraryHomeHtml, loadingHtml, moreHtml, normError, requestBody, requestsHtml,
  nextEpisodeHtml, removeHtml, resumable, seasonsHtml, titleHtml, topBar, tvInlineHtml, tvMiniHtml, tvPlayBody, tvSheetHtml,
} from './movies-view.js?v=131';
import { createDownloads, dlButton, dlChip, nextEpisodes, seasonButtons } from './movies-downloads.js?v=131';
import { openPlayer } from './movies-player.js?v=131';
import { svg } from './icons.js?v=131';
import { wireArt } from './media-view.js?v=131';
import { wirePhotos } from './photo-viewer.js?v=131';

const PAGE = 60;
const P = '/api/v1/movies';

export function createMoviesTab({ $, api }) {
  const el = () => $('view-movies');
  let nav = 0;                       // bumps on every screen change; stale async results drop out
  let route = 'movies';
  let player = null;
  let shown = false;                 // the mini bar belongs to the Media tab only (set by app.js)
  const M = {
    lib: { id: null, name: '', sort: 'added', unplayed: false, text: '', items: [], total: 0 },
    disc: { kind: 'trending', page: 1, pages: 1, items: [] },
    item: null, sel: {}, season: null, eps: [], next: null, tv: false,
    title: null, pick: 'all', busy: false, msg: null, poll: 0,
  };

  /** fetch → JSON, or throw {error, service, reason}. 401 is casa's sign-in redirect. */
  async function call(path, opts) {
    let r;
    try { r = await api(path, opts); } catch (e) {
      if (e.message === 'signed out') throw e;
      throw { error: 'unreachable', service: 'casa', reason: `Could not reach casa (${e.message}).` };
    }
    const body = await r.json().catch(() => null);
    if (!r.ok) throw normError(r.status, body);
    return body;
  }
  const DL = createDownloads({ call, base: P, toast: (m) => toast(m) });
  const q = (o) => new URLSearchParams(Object.entries(o).filter(([, v]) => v != null && v !== '')).toString();

  /** Paint `html`, unless the person has moved on since `at`. */
  function paint(at, html) { if (at === nav && el()) { el().innerHTML = html; drawInline(); void drawDownloads(at); } }
  /** The way to the app's Downloads screen, on every top-level screen (errors too: that is when it is needed). */
  async function drawDownloads(at) {
    const top = el()?.querySelector('.mv-top');
    if (!top || !DL.native || !(await DL.on() || DL.any()) || at !== nav || top.querySelector('[data-dlscreen]')) return;
    top.insertAdjacentHTML('beforeend', `<button type="button" class="mv-alt mv-dlopen" data-dlscreen="1">${svg('download')}Downloads</button>`);
  }

  /* -------------------------------------------------------------- screens -- */
  async function home(at) {
    paint(at, topBar('library') + loadingHtml());
    try {
      const [h, tv] = await Promise.all([call(`${P}/home`), tvOn()]);
      paint(at, topBar('library') + libraryHomeHtml(h, { tv }));
    } catch (e) { paint(at, topBar('library') + errorHtml(e)); }
  }

  // The grid under the filter box: the typed title narrows what is loaded; "Show more" only when not filtering.
  const libBody = () => {
    const L = M.lib, f = filterByTitle(L.items, L.text);
    return gridHtml(f, L.text.trim() ? `Nothing in this library matches “${L.text.trim()}”.` : 'Nothing in this library.')
      + (!L.text.trim() && (L.items.length || L.total) ? moreHtml(L.items.length, L.total) : '');
  };
  /** Live filter: a filter needs the whole list, so the rest is fetched (200 at a time) the first time text is typed. */
  async function libFilter(text) {
    const L = M.lib, at = nav, id = L.id;
    L.text = text;
    const grid = () => { const g = el()?.querySelector('#mv-lgrid'); if (g && at === nav) g.innerHTML = libBody(); };
    grid();
    if (!text.trim()) return;
    try {
      while (L.id === id && at === nav && L.items.length < L.total && L.text.trim()) {
        const d = await call(`${P}/libraries/${encodeURIComponent(id)}/items?${q({ start: L.items.length, limit: 200, sort: L.sort, played: L.unplayed ? 'false' : '' })}`);
        if (!d.items.length) break;
        L.items = [...L.items, ...d.items]; L.total = d.total;
        grid();
      }
    } catch (e) { if (at === nav && el()) paint(at, backBar('Library') + errorHtml(e)); }
  }

  async function library(at, id) {
    const L = M.lib;
    if (L.id !== id) Object.assign(L, { id, name: '', sort: 'added', unplayed: false, text: '', items: [], total: 0 });
    const draw = (extra = '') => paint(at, backBar('Library') + libraryHeadHtml(L.name || 'Library', L.sort, L.unplayed, L.text)
      + `<div id="mv-lgrid">${libBody()}</div>` + extra);
    draw(L.items.length ? '' : loadingHtml());
    try {
      if (!L.name) {
        const libs = await call(`${P}/libraries`);
        L.name = libs.libraries.find((l) => l.id === id)?.name || 'Library';
      }
      const d = await call(`${P}/libraries/${encodeURIComponent(id)}/items?${q({ start: L.items.length, limit: L.text.trim() ? 200 : PAGE, sort: L.sort, played: L.unplayed ? 'false' : '' })}`);
      L.items = [...L.items, ...d.items]; L.total = d.total;
      draw();
    } catch (e) { paint(at, backBar('Library') + errorHtml(e)); }
  }

  async function librarySearch(at, text) {
    paint(at, topBar('library', text) + loadingHtml('Searching…'));
    try {
      const d = await call(`${P}/search?${q({ q: text })}`);
      paint(at, topBar('library', text) + gridHtml(d.items, `Nothing in the library matches “${text}”.`));
    } catch (e) { paint(at, topBar('library', text) + errorHtml(e)); }
  }

  async function item(at, id) {
    paint(at, backBar() + loadingHtml());
    try {
      const [d, tv, dl] = await Promise.all([call(`${P}/items/${encodeURIComponent(id)}`), tvOn(), DL.on()]);
      M.dl = dl;
      M.item = d; M.sel = {}; M.season = null; M.eps = []; M.next = null; M.tv = tv;
      paint(at, backBar() + itemHtml(d, M.sel, { tv, dl: dl ? dlButton(d.id, DL.has(d.id)) : '' }) + (d.type === 'Series' ? '<div id="mv-eps">' + loadingHtml('Loading episodes…') + '</div>' : ''));
      if (d.type === 'Series') await seasons(at, d);
    } catch (e) { paint(at, backBar() + errorHtml(e)); }
  }

  async function seasons(at, d) {
    const box = () => (at === nav ? document.getElementById('mv-eps') : null);
    try {
      // "next" = this person's episode: partway through, else next up. Its
      // failure only loses the shortcut; the seasons below still work.
      const [ss, nx] = await Promise.all([call(`${P}/series/${encodeURIComponent(d.id)}/seasons`),
        call(`${P}/series/${encodeURIComponent(d.id)}/next`).catch(() => ({ item: null }))]);
      if (!ss.items.length) { if (box()) box().innerHTML = emptyHtml('No seasons in the library yet.'); return; }
      M.next = nx.item || null;
      const nextSeason = M.next?.season;
      const first = ss.items.find((s) => s.season === nextSeason) || ss.items.find((s) => !s.played) || ss.items[0];
      M.seasonList = ss.items;
      await episodes(at, first.id);
    } catch (e) { if (box()) box().innerHTML = errorHtml(e); }
  }

  async function episodes(at, seasonId) {
    const box = () => (at === nav ? document.getElementById('mv-eps') : null);
    M.season = seasonId;
    const head = () => nextEpisodeHtml(M.next, { tv: M.tv }) + seasonsHtml(M.seasonList, seasonId) + (M.dl ? seasonButtons() : '');
    if (box()) box().innerHTML = head() + loadingHtml('Loading episodes…');
    try {
      const d = await call(`${P}/series/${encodeURIComponent(M.item.id)}/episodes?${q({ season_id: seasonId })}`);
      M.eps = d.items;
      if (box() && M.season === seasonId) {
        box().innerHTML = head()
          + (d.items.length ? `<div class="mv-eps">${d.items.map((e) => episodeRow(e, { tv: M.tv, dl: M.dl ? dlChip(e.id, DL.has(e.id), e.name) : '' })).join('')}</div>` : emptyHtml('No episodes in this season yet.'));
      }
    } catch (e) { if (box()) box().innerHTML = head() + errorHtml(e); }
  }

  /** After playing: the person's "Up next" and the season's watched marks have moved. */
  async function refreshSeries(at) {
    const nx = await call(`${P}/series/${encodeURIComponent(M.item.id)}/next`).catch(() => null);
    if (nx && at === nav) M.next = nx.item || null;
    if (M.season) await episodes(at, M.season);
  }

  /** Delete the YouTube video on screen; a failure stays beside the button with its reason. */
  async function removeVideo(at) {
    const d = M.item;
    const draw = (s) => { const box = el()?.querySelector('.mv-remove'); if (box && at === nav) box.innerHTML = removeHtml(s); };
    draw({ confirm: true, busy: true });
    try {
      await call(`${P}/items/${encodeURIComponent(d.id)}`, { method: 'DELETE' });
    } catch (e) { return draw({ confirm: true, error: e }); }
    M.lib.id = null;          // the cached library grid still lists it
    toast(`Removed “${d.name}”.`);
    if (at === nav) history.back();
  }

  /* ------------------------------------------------------------- discover -- */
  async function discover(at, kind, text, more = false) {
    const D = M.disc;
    const key = text ? `find:${text}` : kind;
    if (D.key !== key) Object.assign(D, { key, kind, page: 0, pages: 1, items: [] });
    const head = () => topBar('discover', text || '') + (text ? '' : kindChips(kind));
    const draw = () => paint(at, head() + (D.items.length ? `<div class="mv-grid">${D.items.map(discoverCard).join('')}</div>`
      : emptyHtml(text ? `Nothing found for “${text}”.` : 'Nothing to show.'))
      + (D.items.length && D.page < D.pages ? '<button type="button" class="mv-more" data-more="1">Show more</button>' : ''));
    if (!D.items.length) paint(at, head() + loadingHtml());
    else if (!more) return draw();
    try {
      const d = await call(text ? `${P}/discover/search?${q({ q: text, page: D.page + 1 })}` : `${P}/discover?${q({ kind, page: D.page + 1 })}`);
      const have = new Set(D.items.map((t) => `${t.type}${t.tmdb_id}`));
      D.items = [...D.items, ...d.results.filter((t) => !have.has(`${t.type}${t.tmdb_id}`))];
      D.page = d.page; D.pages = d.total_pages;
      draw();
    } catch (e) { paint(at, head() + errorHtml(e)); }
  }

  async function title(at, type, tmdb, quiet = false) {
    if (!quiet) { paint(at, backBar('Discover') + loadingHtml()); M.pick = 'all'; M.msg = null; M.busy = false; }
    try {
      const d = await call(`${P}/discover/${encodeURIComponent(type)}/${encodeURIComponent(tmdb)}`);
      M.title = d;
      if (at !== nav) return;
      drawTitle(at);
      clearTimeout(M.poll);
      // Downloads move; keep the chip honest while someone is watching it.
      if (['downloading', 'requested'].includes(d.status.state)) {
        M.poll = setTimeout(() => { if (at === nav && !document.hidden) title(at, type, tmdb, true); else if (at === nav) M.poll = setTimeout(() => title(at, type, tmdb, true), 5000); }, 15000);
      }
    } catch (e) { if (!quiet) paint(at, backBar('Discover') + errorHtml(e)); }
  }
  const drawTitle = (at) => paint(at, backBar('Discover') + titleHtml(M.title, M.pick, M.busy, M.msg));

  async function request(at) {
    const d = M.title;
    M.busy = true; M.msg = null; drawTitle(at);
    try {
      const r = await call(`${P}/requests`, { method: 'POST', body: JSON.stringify(requestBody(d, M.pick)) });
      M.msg = { text: r.status?.state === 'available' ? 'Already in the library.' : (r.status?.state === 'requested' ? 'Request sent.' : `Request sent. ${r.status?.label || ''}`.trim()) };
      M.busy = false;
      M.title = { ...d, status: r.status || d.status };
      M.disc.key = null;       // browse lists carry status chips; refetch them next time
      title(at, d.type, d.tmdb_id, true);
    } catch (e) { M.busy = false; M.msg = e; }
    drawTitle(at);
  }

  async function requests(at) {
    paint(at, topBar('requests') + loadingHtml());
    try {
      const d = await call(`${P}/requests`);
      paint(at, topBar('requests') + requestsHtml(d.requests));
    } catch (e) { paint(at, topBar('requests') + errorHtml(e)); }
  }

  /* ----------------------------------------------------------- play on TV -- */
  // src/tv-play.ts does the work as a job (~25 s); the sheet polls it, then
  // becomes the remote. The same remote also sits on the item page where
  // playback started (#mvtvi) and in a mini bar (#mvtvb) that stays on every
  // screen while a TV session is active. One status poll feeds all three; a
  // failure shows its reason; nothing is silent.
  const TV = { info: null, at: 0, job: null, status: null, err: null, item: null, timer: 0, open: false, got: 0, drag: false, clock: 0 };

  /** Is Play on TV set up? Cached for a minute; an error just hides the button. */
  async function tvOn() {
    if (!TV.info || Date.now() - TV.at > 60_000) {
      TV.at = Date.now();
      TV.info = call(`${P}/tv`).catch(() => ({ enabled: false }));
    }
    return Boolean((await TV.info).enabled);
  }
  const tvName = () => TV.status?.name || 'Living Room TV';
  const tvActive = () => Boolean(TV.status?.session?.now_playing && !TV.status.session.other);

  function sheet() {
    let s = document.getElementById('mvtv');
    if (!s) {
      s = document.createElement('div');
      s.id = 'mvtv';
      s.className = 'mvtv';
      s.setAttribute('role', 'dialog');
      s.setAttribute('aria-label', 'Play on TV');
      s.innerHTML = '<div class="mvtv-scrim" data-tvx="1"></div><div class="mvtv-card"></div>';
      document.body.appendChild(s);
      s.onclick = onRemoteClick;
      wireRemoteInputs(s);
    }
    return s;
  }
  /** True while a slider is being dragged or a menu is open: a redraw would snatch it. */
  const holding = () => TV.drag || Boolean(document.activeElement?.matches?.('.mvtv-pick select'));
  function drawSheet() {
    if (!TV.open) return;
    if (holding() && TV.job == null) return;
    sheet().querySelector('.mvtv-card').innerHTML = tvSheetHtml({ job: TV.job, status: TV.status, err: TV.err, name: tvName() });
  }
  function closeSheet() {
    TV.open = false;
    document.getElementById('mvtv')?.remove();
  }
  function toast(msg) {
    const t = document.createElement('div');
    t.className = 'mvtv-toast'; t.setAttribute('role', 'status'); t.textContent = msg;
    document.body.appendChild(t);
    setTimeout(() => t.remove(), 3200);
  }

  /** The mini bar: body-level, so it survives tab changes. Hidden while the web player is open. */
  function drawMini() {
    let b = document.getElementById('mvtvb');
    const html = shown && tvActive() && !player && !TV.open ? tvMiniHtml(TV.status) : '';
    if (!html) { b?.remove(); document.body.classList.remove('mvtvb-on'); return; }
    if (!b) {
      b = document.createElement('div');
      b.id = 'mvtvb'; b.className = 'mvtvb'; b.setAttribute('role', 'region'); b.setAttribute('aria-label', 'Playing on the TV');
      b.onclick = onRemoteClick;
      document.body.appendChild(b);
    }
    b.innerHTML = html;
    document.body.classList.add('mvtvb-on');
  }
  /** The panel on the page of the title that is playing on the TV (or a series with an episode playing). */
  function drawInline() {
    const v = el();
    const host = v && route.split('/')[1] === 'item' ? v.querySelector('.mv-body') : null;
    let box = document.getElementById('mvtvi');
    const html = host && M.item && TV.status ? tvInlineHtml(TV.status, M.item.id, M.item.type === 'Series' ? M.item.id : null, tvName()) : '';
    if (!html || !host) { box?.remove(); return; }
    if (holding() && box) return;
    if (!box) { box = document.createElement('div'); box.id = 'mvtvi'; host.prepend(box); wireRemoteInputs(box); box.onclick = onRemoteClick; }
    box.innerHTML = html;
  }
  const drawAll = () => { drawSheet(); drawMini(); drawInline(); tickClock(); };

  /** Between polls the position keeps moving (unless paused), so the bars are live to the second. */
  function tickClock() {
    clearInterval(TV.clock);
    if (!document.querySelector('[data-tvnow]')) return;
    const paint = () => {
      const dt = (Date.now() - TV.got) / 1000;
      for (const n of document.querySelectorAll('[data-tvnow]')) {
        const run = Number(n.dataset.tvrun), base = Number(n.dataset.tvpos);
        const pos = Math.min(run || Infinity, base + (n.dataset.tvpaused === '1' ? 0 : dt));
        const t = n.querySelector('[data-tvtime]');
        if (t && !TV.drag) t.textContent = clockText(pos);
        const r = n.querySelector('.mvtv-seek');
        if (r && !TV.drag) { r.value = String(Math.floor(pos)); r.style.setProperty('--p', `${run ? (100 * pos) / run : 0}%`); }
        if (n.classList.contains('mvtvb-p')) n.style.setProperty('--p', `${run ? (100 * pos) / run : 0}%`);
      }
    };
    TV.clock = setInterval(paint, 1000);
  }
  const clockText = (sec) => {
    const s = Math.max(0, Math.floor(sec)), h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
    const p = (n) => String(n).padStart(2, '0');
    return h ? `${h}:${p(m)}:${p(r)}` : `${m}:${p(r)}`;
  };

  async function playOnTv(id, fromStart = false) {
    TV.open = true; TV.err = null; TV.status = null; TV.item = id;
    TV.job = { state: 'running', step: 'preparing', message: 'Getting the TV box ready…', item_name: '' };
    drawAll();
    try {
      TV.job = await call(`${P}/tv/play`, { method: 'POST', body: JSON.stringify(tvPlayBody(id, fromStart)) });
    } catch (e) { TV.job = null; TV.err = e; return drawAll(); }
    drawAll();
    pollJob();
  }
  function pollJob() {
    clearTimeout(TV.timer);
    if (!TV.open || !TV.job || TV.job.state !== 'running') return;
    TV.timer = setTimeout(async () => {
      try {
        TV.job = await call(`${P}/tv/jobs/${encodeURIComponent(TV.job.id)}`);
      } catch (e) { TV.err = e; return drawAll(); }
      if (TV.job.state === 'done') {
        toast(TV.job.message);
        await refreshTv();
        return;
      }
      drawAll();
      pollJob();
    }, 1200);
  }
  /**
   * The TV as the remote sees it. Polled every 3 s while the sheet is open or
   * something is playing (5 s when the tab is in the background), and not at
   * all when there is nothing to show: the next check is a screen opening or a
   * Play on TV press.
   */
  async function refreshTv() {
    clearTimeout(TV.timer);
    if (!(await tvOn())) return;
    try { TV.status = await call(`${P}/tv`); TV.err = null; TV.got = Date.now(); } catch (e) { if (TV.open) TV.err = e; else TV.status = { ...(TV.status || {}), error: e.reason || 'casa could not be reached' }; }
    if (TV.job?.state === 'done') TV.job = { ...TV.job, state: 'shown' };
    drawAll();
    if (TV.open || tvActive()) TV.timer = setTimeout(refreshTv, document.hidden ? 5000 : 3000);
  }
  async function tvPost(path, body) {
    try {
      await call(`${P}/tv/${path}`, { method: 'POST', body: JSON.stringify(body || {}) });
      TV.err = null;
      return true;
    } catch (e) {
      // A refused press is said where the person is looking: the sheet, else a toast.
      if (TV.open) { TV.err = e; drawAll(); } else toast(e.reason || 'The TV did not answer.');
      return false;
    }
  }
  const press = async (body) => { if (await tvPost('control', body)) setTimeout(refreshTv, 600); else setTimeout(refreshTv, 1500); };

  async function onRemoteClick(ev) {
    const t = ev.target;
    if (t.closest('[data-tvx]')) { closeSheet(); drawMini(); return refreshAfterPlay(); }
    if (t.closest('[data-tvopen]')) { TV.open = true; TV.job = null; TV.err = null; drawAll(); refreshTv(); return; }
    if (t.closest('[data-tvretry]') && TV.item) return playOnTv(TV.item);
    const c = t.closest('[data-tvc]');
    if (c) {
      c.disabled = true;
      return press({ action: c.dataset.tvc, ...(c.dataset.s ? { seconds: Number(c.dataset.s) } : {}) });
    }
    if (t.closest('[data-tvhome]')) {
      t.closest('[data-tvhome]').disabled = true;
      if (await tvPost('home')) { closeSheet(); toast('Stopped. The TV box is back on its home screen.'); await refreshTv(); drawAll(); refreshAfterPlay(); }
    }
  }
  /** Sliders and menus: send on release / change, and hold redraws while a finger is on them. */
  function wireRemoteInputs(root) {
    const rel = () => setTimeout(() => { TV.drag = false; }, 400);
    root.addEventListener('pointerdown', (ev) => { if (ev.target.closest('.mvtv-seek,.mvtv-vol')) TV.drag = true; });
    root.addEventListener('pointerup', rel);
    root.addEventListener('pointercancel', rel);
    root.addEventListener('input', (ev) => {
      const r = ev.target.closest('.mvtv-seek,.mvtv-vol');
      if (!r) return;
      TV.drag = true;
      r.style.setProperty('--p', `${(100 * Number(r.value)) / Number(r.max || 1)}%`);
      const t = r.closest('[data-tvnow]')?.querySelector('[data-tvtime]');
      if (t && r.matches('.mvtv-seek')) t.textContent = clockText(Number(r.value));
    });
    root.addEventListener('change', (ev) => {
      const t = ev.target;
      if (t.matches('.mvtv-seek')) { rel(); return press({ action: 'seek_to', seconds: Number(t.value) }); }
      if (t.matches('.mvtv-vol')) { rel(); return press({ action: 'set_volume', value: Number(t.value) }); }
      if (t.matches('select[data-tvaudio]')) { t.blur(); return press({ action: 'set_audio', value: Number(t.value) }); }
      if (t.matches('select[data-tvsub]')) { t.blur(); return press({ action: 'set_subtitle', value: Number(t.value) }); }
    });
  }

  /* --------------------------------------------------------------- router -- */
  function go(r) {
    route = r;
    const at = ++nav;
    clearTimeout(M.poll);
    const [, a, b, c] = String(r).split('/').map((x) => (x == null ? x : decodeURIComponent(x)));
    // Raw (not decoded) rest, so a search containing "/" survives.
    const rest = (n) => decodeURIComponent(String(r).split('/').slice(n).join('/'));
    if (!a) return home(at);
    if (a === 'lib' && b) return library(at, b);
    if (a === 'find') return librarySearch(at, rest(2));
    if (a === 'item' && b) return item(at, b);
    if (a === 'discover' && b === 'find') return discover(at, 'trending', rest(3));
    if (a === 'discover') return discover(at, b || 'trending', '');
    if (a === 'title' && b && c) return title(at, b, c);
    if (a === 'requests') return requests(at);
    return home(at);
  }

  /* --------------------------------------------------------------- events -- */
  function playItem(id, name, sub, opts) {
    player?.close();
    player = openPlayer({ api, itemId: id, title: name, sub, opts, onClose: () => { player = null; drawMini(); refreshAfterPlay(); } });
    drawMini();
  }

  /** One title: already on the phone (in any state) opens the app's Downloads screen, else the sheet. */
  function download(id) {
    if (DL.has(id)) return DL.screen();
    const e = M.item?.id === id ? M.item : M.eps.find((x) => x.id === id);
    if (!e) return;
    const ep = e.type === 'Episode';
    return DL.open(ep ? `S${e.season} · E${e.episode} · ${e.name}` : e.name, [e], M.item?.id === id ? { audio: M.sel.audio, subtitle: M.sel.subtitle } : {});
  }
  function downloadMany(kind) {
    const has = (id) => Boolean(DL.has(id));
    if (kind === 'season') {
      const s = M.seasonList.find((x) => x.id === M.season);
      return DL.open(`${M.item.name} · ${s?.name || 'Season'}`, M.eps.filter((e) => !has(e.id)), { empty: M.eps.length ? 'Every episode of this season is already on this phone.' : 'There are no episodes here yet.' });
    }
    // From this person's next episode on, over season ends.
    const all = call(`${P}/series/${encodeURIComponent(M.item.id)}/episodes`).then((d) => nextEpisodes(d.items, M.next?.id, 3, has));
    return DL.open(`${M.item.name} · next episodes`, all, { empty: 'There are no unwatched episodes left to download.' });
  }

  // Resume points moved while the player was open; redraw what the screen shows.
  function refreshAfterPlay() {
    if (!el() || route.split('/')[0] !== 'movies') return;
    const [, a, b] = route.split('/');
    if (a === 'item' && b) { const at = ++nav; if (M.item?.type === 'Series') refreshSeries(at); else item(at, decodeURIComponent(b)); }
    else if (!a) go(route);
  }

  function wire() {
    const v = el();
    wireArt(v); wirePhotos(v);
    v.onclick = (ev) => {
      const t = ev.target;
      if (t.closest('[data-back]')) return history.back();
      if (t.closest('[data-retry]')) return go(route);
      const more = t.closest('[data-more]');
      if (more) {
        const at = nav, [, a, b, c] = route.split('/');
        more.disabled = true; more.textContent = 'Loading…';
        if (a === 'lib') return library(at, decodeURIComponent(b));
        if (a === 'discover') return discover(at, M.disc.kind, M.disc.key?.startsWith('find:') ? M.disc.key.slice(5) : '', true);
        return;
      }
      if (t.closest('[data-unplayed]')) { M.lib.unplayed = !M.lib.unplayed; M.lib.items = []; M.lib.total = 0; return library(nav, M.lib.id); }
      const rm = t.closest('[data-remove]');
      if (rm && M.item) {
        if (rm.dataset.remove === 'yes') return removeVideo(nav);
        const box = rm.closest('.mv-remove');
        if (box) box.innerHTML = removeHtml({ confirm: rm.dataset.remove === 'ask' });
        return;
      }
      const tvb = t.closest('[data-tv]');
      if (tvb) { ev.preventDefault(); return playOnTv(tvb.dataset.tv); }
      if (t.closest('[data-dlscreen]')) return DL.screen();
      const dl = t.closest('[data-dl]');
      if (dl) { ev.preventDefault(); return download(dl.dataset.dl); }
      const many = t.closest('[data-dlmany]');
      if (many) return downloadMany(many.dataset.dlmany);
      const p = t.closest('[data-play]');
      if (p && M.item) {
        const d = M.item;
        const start = p.dataset.play === 'resume' ? d.position_sec : 0;
        return playItem(d.id, d.series_name || d.name, d.type === 'Episode' ? `${d.name}` : '', { ...M.sel, start });
      }
      const ep = t.closest('[data-ep]');
      if (ep) {
        const e = M.eps.find((x) => x.id === ep.dataset.ep) || (M.next?.id === ep.dataset.ep ? M.next : null);
        if (e) return playItem(e.id, e.series_name || M.item?.name || '', `S${e.season} · E${e.episode} · ${e.name}`,
          { ...M.sel, start: resumable(e) ? e.position_sec : 0 });
      }
      const se = t.closest('[data-season]');
      if (se) return episodes(nav, se.dataset.season);
      const pl = t.closest('[data-playlib]');
      if (pl && M.title) return playLibraryItem(pl.dataset.playlib, M.title.title);
      if (t.closest('[data-request]')) return request(nav);
    };
    v.oninput = (ev) => { if (ev.target.matches('[data-lfilter]')) void libFilter(ev.target.value); };
    v.onchange = (ev) => {
      const t = ev.target;
      if (t.matches('[data-sort]')) { M.lib.sort = t.value; M.lib.items = []; M.lib.total = 0; return library(nav, M.lib.id); }
      const pk = t.closest('[data-pick]');
      if (pk) { M.sel[pk.dataset.pick] = pk.value === '' ? null : pk.value; return; }
      if (t.matches('[data-all]')) { M.pick = t.checked ? 'all' : new Set(); return drawTitle(nav); }
      if (t.matches('[data-season-n]')) {
        const open = (M.title.seasons || []).filter((s) => s.status !== 'available' && s.status !== 'requested').map((s) => s.season);
        const set = M.pick === 'all' ? new Set(open) : new Set(M.pick);
        const n = Number(t.dataset.seasonN);
        if (t.checked) set.add(n); else set.delete(n);
        M.pick = set.size === open.length ? 'all' : set;
        return drawTitle(nav);
      }
    };
    v.onsubmit = (ev) => {
      const f = ev.target.closest('[data-search]');
      if (!f) return;
      ev.preventDefault();
      const text = new FormData(f).get('q').toString().trim();
      document.activeElement?.blur?.();
      const base = f.dataset.search === 'discover' ? 'movies/discover' : 'movies';
      location.hash = text ? `${base}/find/${encodeURIComponent(text)}` : base;
    };
  }

  /** Play a title that Discover says is in the library: look it up for its name, then play. */
  function playLibraryItem(id, name) { playItem(id, name, '', {}); }

  // A TV session already running (started earlier, or from another device) gets its bar on any screen.
  setTimeout(() => { void refreshTv().catch(() => {}); }, 2500);

  return {
    /** Tells the iPhone app who is signed in: its Downloads show only that person's. */
    signedIn: DL.hello, signedOut: DL.signedOut,
    /** Called by app.js's router with the whole route, e.g. "movies/item/abc". */
    show(r) { wire(); go(r); void refreshTv(); },
    hide() { clearTimeout(M.poll); nav++; closeSheet(); DL.close(); drawMini(); drawInline(); },
    /** Close the player if it is open (the back gesture, a tab change). */
    closePlayer() { player?.close(); },
    playing: () => Boolean(player),
    /** The TV mini bar shows only on Media screens; polling carries on while hidden. */
    setVisible(v) { shown = Boolean(v); drawMini(); },
  };
}
