/*
 * Audiobooks: the screens. Routes, fetching and state; the HTML comes from
 * books-view.js and the audio from books-player.js (created once in app.js and
 * passed in, because it outlives every screen).
 *
 *   #books                  home: Continue listening, All audiobooks, Recently added, Series
 *   #books/lib              the library as a grid, with search and sort
 *   #books/series/<name>    one series, in order
 *   #books/item/<id>        a book: cover, people, description, chapters, play
 *
 * Every screen is one go(). A failed fetch is errorHtml with the server's
 * reason; only a successful empty answer is emptyHtml.
 */
import { esc } from './parts.js?v=129';
import { wireArt } from './media-view.js?v=129';
import { wirePhotos } from './photo-viewer.js?v=129';
import {
  backBar, countText, detailHtml, emptyHtml, errorHtml, filterSort, gridHtml, homeHtml, libraryHeadHtml,
  loadingHtml, normBook, normDetail, normProgress, serverSort,
} from './books-view.js?v=129';
import { normError } from './movies-view.js?v=129';

const P = '/api/v1/books';
const SORT_KEY = 'casa.books.sort';

export function createBooksTab({ $, api, player }) {
  const el = () => $('view-books');
  let nav = 0;
  let route = 'books';
  const B = {
    home: null,                                   // { continuing, recent, series }
    all: null, allSort: null,                     // every book, in the server's order for allSort
    q: '', sort: safeGet(SORT_KEY) || 'recent',
    byId: new Map(),                              // any Book seen, for the play buttons
    detail: null, shownChapter: -2, shownPlaying: null,
    playingId: null,                              // the book the player last had loaded
    mark: null,                                   // { id, busy, error }: Mark (un)finished
  };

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
  const keep = (list) => { for (const b of list) B.byId.set(b.id, b); return list; };
  function paint(at, html) { if (at === nav && el()) el().innerHTML = html; }

  /* -------------------------------------------------------------- screens -- */
  async function home(at) {
    paint(at, loadingHtml());
    try {
      const h = await call(`${P}/home`);
      B.home = {
        continuing: keep((h.continue_listening || []).map(normBook)),
        recent: keep((h.recent || []).map(normBook)),
        series: (h.series || []).map((s) => ({ ...s, books: keep((s.books || []).map(normBook)) })),
        sample: h.sample === true,
      };
      paint(at, homeHtml(B.home));
    } catch (e) { paint(at, errorHtml(e)); }
  }

  /** Every book, sorted by the server (the library is a few dozen; pages of 200). */
  async function loadAll(sort) {
    const ss = serverSort(sort);
    if (B.all && B.allSort === ss) return B.all;
    let items = [], total = Infinity;
    while (items.length < total) {
      const d = await call(`${P}/items?start=${items.length}&limit=200&sort=${ss}`);
      items = items.concat(d.items || []); total = d.total ?? items.length;
      if (!(d.items || []).length) break;
    }
    B.all = keep(items.map(normBook)); B.allSort = ss;
    return B.all;
  }

  function drawGrid() {
    const list = filterSort(B.all || [], B.q, B.sort);
    const g = el()?.querySelector('[data-grid]');
    if (g) g.innerHTML = gridHtml(list, B.q);
    const c = el()?.querySelector('[data-count]');
    if (c) c.textContent = countText(list.length, (B.all || []).length, B.q);
  }

  async function library(at) {
    const head = () => libraryHeadHtml(B.q, B.sort, 0, B.all?.length || 0);
    paint(at, head() + `<div data-grid="1">${B.all ? '' : loadingHtml()}</div>`);
    if (B.all) drawGrid();
    try {
      await loadAll(B.sort);
      if (at === nav) drawGrid();
    } catch (e) { const g = el()?.querySelector('[data-grid]'); if (at === nav && g) g.innerHTML = errorHtml(e); }
  }

  async function series(at, name) {
    paint(at, backBar('Audiobooks') + loadingHtml());
    try {
      if (!B.home) await home(-1);
      // The router lower-cases hashes, so match the name without case.
      const s = B.home?.series.find((x) => x.name.toLowerCase() === name.toLowerCase());
      paint(at, backBar('Audiobooks') + `<div class="mv-bar2"><h2>${esc(s?.name || name)}</h2></div>`
        + (s ? gridHtml(s.books) : emptyHtml('Audiobookshelf no longer has this series.')));
    } catch (e) { paint(at, backBar('Audiobooks') + errorHtml(e)); }
  }

  async function item(at, id) {
    paint(at, backBar() + loadingHtml());
    try {
      const d = normDetail(await call(`${P}/items/${encodeURIComponent(id)}`));
      B.detail = d; B.byId.set(d.id, { ...B.byId.get(d.id), ...d });
      drawDetail(at);
    } catch (e) { paint(at, backBar() + errorHtml(e)); }
  }
  function drawDetail(at = nav) {
    const now = player.now();
    B.shownPlaying = now?.id === B.detail.id;
    B.shownChapter = now?.id === B.detail.id ? chapterIdx(now.sec) : -2;
    const y = window.scrollY;
    paint(at, backBar() + detailHtml(B.detail, now, B.mark));
    window.scrollTo(0, y);
  }
  /** Refetch the book page quietly (no loading screen) when it shows one of `ids`' editions. */
  function refreshDetail(ids) {
    const d = B.detail;
    if (!d || !route.startsWith('books/item/') || !(d.editions || []).some((e) => ids.includes(e.id))) return;
    const at = nav;
    call(`${P}/items/${encodeURIComponent(d.id)}`).then((raw) => {
      if (at !== nav || B.detail !== d) return;
      B.detail = normDetail(raw); B.byId.set(B.detail.id, { ...B.byId.get(B.detail.id), ...B.detail });
      drawDetail(at);
    }, () => { /* the page keeps what it showed; the next visit fetches again and shows any error */ });
  }
  /* ------------------------------------------------------- mark finished -- */
  const onBookPage = (id) => route === `books/item/${id}` && B.detail?.id === id && el()?.classList.contains('on');
  /**
   * Mark this book (edition) finished, or take it back. A loaded book is
   * stopped first: its position is saved and its session closed, so no later
   * save from the player can undo the mark. A failure stays on the book page.
   */
  async function setFinished(id, finished) {
    if (B.mark?.busy) return;
    B.mark = { id, busy: true, error: null };
    if (onBookPage(id)) drawDetail();
    let unsaved = null;
    try {
      if (player.now()?.id === id) unsaved = await player.stop();
      const r = await call(`${P}/items/${encodeURIComponent(id)}/finished`, { method: 'POST', body: JSON.stringify({ finished }) });
      B.mark = null;
      const progress = normProgress(r.progress, B.byId.get(id)?.duration_sec);
      if (B.byId.has(id)) B.byId.set(id, { ...B.byId.get(id), progress });
      if (B.detail?.id === id) B.detail = { ...B.detail, progress, editions: B.detail.editions.map((e) => (e.id === id ? { ...e, progress } : e)) };
      B.all = null; B.allSort = null; B.home = null;
    } catch (e) {
      if (e.message === 'signed out') { B.mark = null; throw e; }
      B.mark = { id, busy: false, error: unsaved ? { ...e, reason: `${e.reason} Your last position was not saved either.` } : e };
    }
    // nav++: a fetch that started before the change must not draw over it.
    if (onBookPage(id)) { nav++; drawDetail(); if (!B.mark) refreshDetail([id]); }
    // Still loading, or elsewhere in Audiobooks: draw that screen again from the server.
    else if (el()?.classList.contains('on')) go(route);
  }
  const chapterIdx = (sec) => { const c = B.detail?.chapters || []; let i = -1; for (let k = 0; k < c.length; k++) if (sec >= c[k].start_sec) i = k; return i; };

  /* --------------------------------------------------------------- router -- */
  function go(r) {
    // A failure already seen on a book page is not carried to the next visit.
    if (r !== route && B.mark && !B.mark.busy && route === `books/item/${B.mark.id}`) B.mark = null;
    route = r;
    const at = ++nav;
    const [, a, b] = String(r).split('/');
    const dec = (x) => { try { return decodeURIComponent(x); } catch { return x; } };
    if (!a) return home(at);
    if (a === 'lib') return library(at);
    if (a === 'series' && b) return series(at, dec(String(r).split('/').slice(2).join('/')));
    if (a === 'item' && b) return item(at, dec(b));
    return home(at);
  }

  /** The player moved: keep the book page's "Now playing" and chapter mark honest. */
  function playerChanged() {
    const now = player.now();
    const id = now?.id ?? null;
    if (id !== B.playingId) {
      // Another book or edition took over, and the one before was saved as it
      // closed: lists and the book page's edition chips are out of date.
      const was = B.playingId;
      B.playingId = id;
      if (was) { B.all = null; B.allSort = null; refreshDetail([was, id]); }
    }
    if (!el() || !el().classList.contains('on') || !route.startsWith('books/item/') || !B.detail) return;
    const here = now?.id === B.detail.id;
    if (here !== B.shownPlaying || (here && chapterIdx(now.sec) !== B.shownChapter)) drawDetail();
  }

  /* --------------------------------------------------------------- events -- */
  function wire() {
    const v = el();
    if (v.dataset.wired) return;
    v.dataset.wired = '1';
    wireArt(v); wirePhotos(v);
    v.addEventListener('click', (ev) => {
      const t = ev.target;
      if (t.closest('[data-back]')) { ev.preventDefault(); return history.length > 1 ? history.back() : (location.hash = 'books'); }
      if (t.closest('[data-retry]')) return go(route);
      if (t.closest('[data-openplayer]')) return player.expand();
      const fin = t.closest('[data-finished]');
      if (fin && B.detail) return setFinished(B.detail.id, fin.dataset.finished === '1');
      const pb = t.closest('[data-playbook]');
      if (pb) {
        ev.preventDefault();
        const id = pb.dataset.playbook;
        const book = B.detail?.id === id ? B.detail : B.byId.get(id);
        if (book) player.start(book);
        return;
      }
      const ed = t.closest('[data-edition]');
      if (ed) { ev.preventDefault(); const id = ed.dataset.edition; if (id && id !== B.detail?.id) location.hash = `books/item/${encodeURIComponent(id)}`; return; }
      const ch = t.closest('[data-chapter]');
      if (ch && B.detail) return player.start(B.detail, { at: B.detail.chapters[Number(ch.dataset.chapter)].start_sec });
    });
    v.addEventListener('change', (ev) => {
      if (!ev.target.matches('[data-booksort]')) return;
      B.sort = ev.target.value; safeSet(SORT_KEY, B.sort);
      library(nav);
    });
    let typing = 0;
    v.addEventListener('input', (ev) => {
      if (!ev.target.closest('[data-booksearch]')) return;
      B.q = ev.target.value.trim();
      clearTimeout(typing); typing = setTimeout(drawGrid, 120);
    });
    v.addEventListener('submit', (ev) => {
      if (!ev.target.closest('[data-booksearch]')) return;
      ev.preventDefault();
      B.q = new FormData(ev.target).get('q').toString().trim();
      document.activeElement?.blur?.();
      drawGrid();
    });
  }

  return {
    show(r) { wire(); go(r); },
    hide() { nav++; },
    playerChanged,
    setFinished,
    /** Progress moved on another screen: refetch home/library next time. */
    stale() { B.all = null; B.allSort = null; },
  };
}

function safeGet(k) { try { return localStorage.getItem(k); } catch { return null; } }
function safeSet(k, v) { try { localStorage.setItem(k, v); } catch { /* private mode */ } }
