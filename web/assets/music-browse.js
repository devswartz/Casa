/*
 * Media -> Music -> Change music: browse like the Spotify app
 * (docs/music-browse.md). A full-height sheet over the Music page with three
 * tabs (Home, Search, Your Library), detail pages (album, playlist, artist,
 * Liked Songs) with back navigation, a per-song "..." menu (Play, Add to
 * queue, Go to album / artist) and the Queue.
 *
 * Server: /api/v1/music/browse/* (src/music-browse.ts). Playing goes through
 * PUT /api/v1/music/play with the ROOMS picked at the top of the sheet, and
 * its answer (the new room state) is handed back to the Music page.
 *
 * Rooms only: nothing here names a speaker, Alexa group or Spotify device.
 * Each person browses THEIR OWN Spotify (the server acts as the signed-in
 * person).
 *
 * FAILS VISIBLY: a part Spotify refused shows its reason in place of the list,
 * a missing permission shows "Re-link Spotify to enable ...", and a play or
 * queue that fails says why inside the sheet.
 *
 * The *Html helpers and playBody() are pure (no DOM, no fetch): tests run them in Node.
 */
import { esc } from './parts.js?v=118';
import { svg } from './icons.js?v=118';

const B = '/api/v1/music/browse';
export const TABS = [['home', 'Home'], ['search', 'Search'], ['library', 'Your Library']];
export const KINDS = [['', 'All'], ['track', 'Songs'], ['artist', 'Artists'], ['album', 'Albums'], ['playlist', 'Playlists']];
const TTL_MS = 5 * 60_000;
const SEARCH_WAIT_MS = 280;

/* Glyphs the shared table does not have; same currentColor rules as icons.js. */
const G = {
  home: svg('home'),
  search: svg('search'),
  lib: '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M4 3v18M9 3v18M14 4l5 16.5"/></svg>',
  queue: '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M3 6h13M3 12h13M3 18h8"/><path d="M17 15v6l4-3z" fill="currentColor"/></svg>',
  more: '<svg viewBox="0 0 24 24" aria-hidden="true" fill="currentColor"><circle cx="5" cy="12" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="19" cy="12" r="2"/></svg>',
  down: '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>',
  heart: '<svg viewBox="0 0 24 24" aria-hidden="true" fill="currentColor"><path d="M12 21s-7.5-4.6-9.6-9.3C.9 8.3 3 4.5 6.7 4.5c2.1 0 3.6 1.1 5.3 3 1.7-1.9 3.2-3 5.3-3 3.7 0 5.8 3.8 4.3 7.2C19.5 16.4 12 21 12 21z"/></svg>',
  shuffle: '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M16 4h4v4M4 20 20 4M20 16v4h-4M15 15l5 5M4 4l5 5"/></svg>',
  play: svg('play_arrow'),
  pause: svg('pause'),
  back: svg('chevron_left'),
  speaker: svg('speaker'),
  note: svg('music_note'),
  person: '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><circle cx="12" cy="8" r="4"/><path d="M4 21c1.5-4 4.5-6 8-6s6.5 2 8 6"/></svg>',
};

/* ------------------------------------------------------------------ pure parts */

const note = (text, bad = true) => `<p class="mb-note${bad ? ' bad' : ''}" role="${bad ? 'alert' : 'status'}">${esc(text)}</p>`;
const fmt = (ms) => { if (typeof ms !== 'number' || ms < 0) return ''; const s = Math.round(ms / 1000); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
const art = (url, cls = '', glyph = G.note) => `<span class="mb-art${cls ? ` ${cls}` : ''}">${url ? `<img loading="lazy" decoding="async" alt="" src="${esc(url)}">` : glyph}</span>`;
const isFail = (p) => Boolean(p && typeof p.error === 'string');

/** A part that failed: the relink prompt for a missing permission, else the reason. */
export function failHtml(p) {
  if (p?.error === 'relink_needed') {
    return `<div class="mb-relink" role="status"><p>${esc(p.reason || 'Re-link Spotify to enable this.')}</p>
      <button type="button" class="mb-pill acc" data-brelink>Re-link Spotify</button></div>`;
  }
  return note(p?.reason || p?.error || 'Spotify did not answer.');
}

/** Loading placeholders shaped like what will come. */
export const skel = {
  shelves: () => `<div class="mb-skel" aria-busy="true" aria-label="Loading">${[0, 1, 2].map(() => `<i class="sk sk-h"></i><div class="mb-row">${[0, 1, 2].map(() => '<span class="mb-card"><i class="sk sk-sq"></i><i class="sk sk-t"></i><i class="sk sk-s"></i></span>').join('')}</div>`).join('')}</div>`,
  list: (n = 7) => `<div class="mb-skel" aria-busy="true" aria-label="Loading">${Array.from({ length: n }, () => '<div class="mb-srow"><i class="sk sk-a"></i><span><i class="sk sk-t"></i><i class="sk sk-s"></i></span></div>').join('')}</div>`,
  detail: () => `<div class="mb-skel" aria-busy="true" aria-label="Loading"><i class="sk sk-hero"></i><i class="sk sk-t c"></i><i class="sk sk-s c"></i>${skel.list(6).replace('mb-skel', 'mb-skel-in')}</div>`,
};

/** A card in a shelf (album, playlist, artist): opens its page. */
function cardHtml(c) {
  return `<button type="button" class="mb-card${c.kind === 'artist' ? ' round' : ''}" data-bgo="${esc(c.kind)}:${esc(c.id)}">${art(c.image)}<b>${esc(c.name)}</b><em>${esc(c.subtitle || '')}</em></button>`;
}
/** A row in a list (album, playlist, artist): opens its page. */
function rowHtml(c) {
  return `<button type="button" class="mb-lrow" data-bgo="${esc(c.kind)}:${esc(c.id)}">${art(c.image, c.kind === 'artist' ? 'round' : '')}<span><b>${esc(c.name)}</b><em>${esc(c.subtitle || '')}</em></span></button>`;
}
function likedRow(liked) {
  const n = liked && !isFail(liked) && typeof liked.total === 'number' ? `Playlist · ${liked.total} song${liked.total === 1 ? '' : 's'}` : 'Playlist';
  return `<button type="button" class="mb-lrow" data-bgo="liked:">${art(null, 'liked', G.heart)}<span><b>Liked Songs</b><em>${esc(n)}</em></span></button>`;
}

/**
 * One song. `i` is its place in the page's list (tapping plays from there);
 * `num` shows a track number instead of the art (albums).
 */
export function trackHtml(t, i, { num = false, playing = null } = {}) {
  const now = playing && playing === t.uri;
  return `<div class="mb-track${now ? ' now' : ''}">
    <button type="button" class="mb-tmain" data-bplay="${i}" aria-label="Play ${esc(t.name)}">${num ? `<span class="mb-num">${now ? G.speaker : i + 1}</span>` : art(t.image, 'sm')}
      <span><b>${esc(t.name)}</b><em>${t.explicit ? '<i class="mb-e" aria-label="Explicit">E</i>' : ''}${esc(t.subtitle || '')}</em></span></button>
    <button type="button" class="mb-more" data-bmenu="${i}" aria-label="More for ${esc(t.name)}">${G.more}</button></div>`;
}
const tracksHtml = (list, o) => `<div class="mb-tracks">${list.map((t, i) => trackHtml(t, i, o)).join('')}</div>`;

function shelfHtml(s) {
  const body = isFail(s) ? failHtml(s) : s.items?.length ? `<div class="mb-row">${s.items.map(cardHtml).join('')}</div>` : `<p class="mb-dim">${esc(s.reason || 'Nothing here yet.')}</p>`;
  return `<section class="mb-shelf"><h3>${esc(s.title)}</h3>${body}</section>`;
}

/** Home: Liked Songs and the shelves. `d` is GET /browse/home. */
export function homeHtml(d) {
  if (!d) return skel.shelves();
  if (d.error) return failHtml(d);
  const liked = isFail(d.liked) ? `<div class="mb-shelf">${failHtml(d.liked)}</div>` : `<div class="mb-quick">${likedRow(d.liked)}</div>`;
  return `${liked}${(d.shelves || []).map(shelfHtml).join('')}${d.note ? `<p class="mb-dim mb-foot">${esc(d.note)}</p>` : ''}`;
}

/** Your Library: Liked Songs pinned, then playlists, albums or artists. */
export function libraryHtml(d, filter = 'playlists') {
  if (!d) return skel.list();
  if (d.error) return failHtml(d);
  const chips = `<div class="mb-chips" role="group" aria-label="Show">${[['playlists', 'Playlists'], ['albums', 'Albums'], ['artists', 'Artists']].map(([k, l]) => `<button type="button" class="mb-chip${filter === k ? ' on' : ''}" data-blib="${k}" aria-pressed="${filter === k}">${l}</button>`).join('')}</div>`;
  const p = d[filter];
  const list = isFail(p) ? failHtml(p) : p?.items?.length ? p.items.map(rowHtml).join('') : `<p class="mb-dim">${esc(p?.reason || 'Nothing here yet.')}</p>`;
  return `${chips}${filter === 'playlists' ? (isFail(d.liked) ? failHtml(d.liked) : likedRow(d.liked)) : ''}<div class="mb-list">${list}</div>`;
}

/** Search: one box, type chips, then Top result, Songs, Artists, Albums, Playlists. */
export function searchHtml(r, { q = '', type = '', busy = false } = {}) {
  const box = `<form class="mb-search" data-bsearch role="search"><span class="mb-sicon">${G.search}</span><input id="mb-q" type="search" placeholder="What do you want to listen to?" value="${esc(q)}" autocomplete="off" autocapitalize="off" enterkeyhint="search" aria-label="Search Spotify">${q ? '<button type="button" class="mb-clear" data-bclear aria-label="Clear">×</button>' : ''}</form>`;
  const chips = `<div class="mb-chips" role="group" aria-label="Type">${KINDS.map(([k, l]) => `<button type="button" class="mb-chip${type === k ? ' on' : ''}" data-btype="${k}" aria-pressed="${type === k}">${l}</button>`).join('')}</div>`;
  let body;
  if (!q) body = '<p class="mb-dim mb-hint">Search for songs, artists, albums and playlists on Spotify.</p>';
  else if (!r || (busy && r.q !== q)) body = skel.list(6);
  else if (r.error) body = failHtml(r);
  else {
    const parts = [];
    if (r.top) {
      const t = r.top;
      const open = t.kind === 'track' ? `data-bplay="${r.tracks.findIndex((x) => x.uri === t.uri)}"` : `data-bgo="${esc(t.kind)}:${esc(t.id)}"`;
      parts.push(`<section class="mb-sec"><h3>Top result</h3><button type="button" class="mb-topres" ${open}>${art(t.image, t.kind === 'artist' ? 'round' : '')}<b>${esc(t.name)}</b><em>${esc(t.kind === 'track' ? `Song · ${t.subtitle}` : t.kind === 'artist' ? 'Artist' : `${t.kind === 'album' ? 'Album' : 'Playlist'} · ${t.subtitle}`)}</em></button></section>`);
    }
    const rows = (list) => list.map(rowHtml).join('');
    if (r.tracks?.length) parts.push(`<section class="mb-sec">${type ? '' : '<h3>Songs</h3>'}${tracksHtml(type ? r.tracks : r.tracks.slice(0, 4))}</section>`);
    for (const [k, title] of [['artists', 'Artists'], ['albums', 'Albums'], ['playlists', 'Playlists']]) {
      if (!r[k]?.length) continue;
      parts.push(type ? `<div class="mb-list">${rows(r[k])}</div>` : `<section class="mb-sec"><h3>${title}</h3><div class="mb-row">${r[k].map(cardHtml).join('')}</div></section>`);
    }
    body = parts.length ? parts.join('') : note(r.reason || `Spotify found nothing for "${q}".`, false);
  }
  return `${box}${chips}<div class="mb-results">${body}</div>`;
}

const actions = (canShuffle = true) => `<div class="mb-acts">
  ${canShuffle ? `<button type="button" class="mb-shuf" data-ball="shuffle" aria-label="Shuffle play">${G.shuffle}</button>` : ''}
  <button type="button" class="mb-bigplay" data-ball="play" aria-label="Play">${G.play}</button></div>`;
const hero = (img, title, lines, cls = '') => `<header class="mb-hero${cls ? ` ${cls}` : ''}">${art(img, 'hero', cls === 'liked' ? G.heart : G.note)}<h2>${esc(title)}</h2>${lines.filter(Boolean).map((l) => `<p>${l}</p>`).join('')}</header>`;
const listPart = (p, o) => (isFail(p) ? failHtml(p) : p?.items?.length ? tracksHtml(p.items, o) + (p.reason ? `<p class="mb-dim">${esc(p.reason)}</p>` : '') : `<p class="mb-dim">${esc(p?.reason || 'No songs.')}</p>`);

export function albumHtml(d, playing = null) {
  if (!d) return skel.detail();
  if (d.error) return failHtml(d);
  const a = d.album;
  const by = (a.artists || []).map((x) => `<button type="button" class="mb-link" data-bgo="artist:${esc(x.id)}">${esc(x.name)}</button>`).join(', ');
  const kind = a.type === 'single' ? 'Single' : a.type === 'compilation' ? 'Compilation' : 'Album';
  return `${hero(a.image, a.name, [by, esc([kind, a.year, a.total ? `${a.total} song${a.total === 1 ? '' : 's'}` : ''].filter(Boolean).join(' · '))])}${actions()}${listPart(d.tracks, { num: true, playing })}`;
}

export function playlistHtml(d, playing = null) {
  if (!d) return skel.detail();
  if (d.error) return failHtml(d);
  const p = d.playlist;
  const meta = [p.owner ? `By <b>${esc(p.owner)}</b>` : '', typeof p.total === 'number' ? `${p.total} song${p.total === 1 ? '' : 's'}` : ''].filter(Boolean).join(' · ');
  const tracks = d.tracks?.error === 'not_shared' ? note(d.tracks.reason, false) : listPart(d.tracks, { playing });
  return `${hero(p.image, p.name, [p.description ? `<span class="mb-desc">${esc(p.description)}</span>` : '', meta])}${actions()}${tracks}`;
}

export function artistHtml(d, playing = null) {
  if (!d) return skel.detail();
  if (d.error) return failHtml(d);
  const a = d.artist;
  const albums = isFail(d.albums) ? failHtml(d.albums) : d.albums?.items?.length ? `<div class="mb-row">${d.albums.items.map(cardHtml).join('')}</div>` : `<p class="mb-dim">${esc(d.albums?.reason || 'No albums.')}</p>`;
  return `${hero(a.image, a.name, [a.genres?.length ? esc(a.genres.join(' · ')) : 'Artist'], 'artist')}${actions()}
    <section class="mb-sec"><h3>Popular</h3>${listPart(d.popular, { playing })}</section>
    <section class="mb-sec"><h3>Albums</h3>${albums}</section>`;
}

export function likedHtml(d, playing = null) {
  if (!d) return skel.detail();
  if (d.error) return failHtml(d);
  if (isFail(d.tracks)) return `${hero(null, 'Liked Songs', [], 'liked')}${failHtml(d.tracks)}`;
  const n = d.tracks?.total;
  return `${hero(null, 'Liked Songs', [typeof n === 'number' ? `${n} song${n === 1 ? '' : 's'}` : ''], 'liked')}${actions()}${listPart(d.tracks, { playing })}`;
}

/** The Queue: what plays now, then what comes next. */
export function queueHtml(d) {
  if (!d) return skel.list(6);
  if (d.error) return failHtml(d);
  const one = (t) => `<div class="mb-track"><span class="mb-tmain">${art(t.image, 'sm')}<span><b>${esc(t.name)}</b><em>${esc(t.subtitle || '')}</em></span></span></div>`;
  return `${d.now ? `<section class="mb-sec"><h3>Now playing</h3><div class="mb-tracks now">${one(d.now)}</div></section>` : ''}
    <section class="mb-sec"><h3>Next up</h3>${d.next?.length ? `<div class="mb-tracks">${d.next.map(one).join('')}</div>` : `<p class="mb-dim">${esc(d.reason || 'Nothing comes next.')}</p>`}</section>`;
}

/** The "..." menu for one song. */
export function menuHtml(t) {
  if (!t) return '';
  const artist = t.artists?.[0];
  return `<div class="mb-menu" role="dialog" aria-modal="true" aria-label="${esc(t.name)}"><div class="mb-mscrim" data-bmclose></div>
    <div class="mb-mpanel"><div class="mb-mhd">${art(t.image, 'sm')}<span><b>${esc(t.name)}</b><em>${esc(t.subtitle || '')}</em></span></div>
      <button type="button" data-bmact="play">${G.play}<span>Play</span></button>
      <button type="button" data-bmact="queue">${G.queue}<span>Add to queue</span></button>
      ${t.album?.id ? `<button type="button" data-bmact="album">${G.note}<span>Go to album</span></button>` : ''}
      ${artist?.id ? `<button type="button" data-bmact="artist">${G.person}<span>Go to artist</span></button>` : ''}
      <button type="button" class="mb-mcancel" data-bmclose>Cancel</button></div></div>`;
}

/** The songs a page lists, in order, and the context they belong to (album/playlist). */
export function tracksOf(view, d) {
  if (!d || d.error) return [];
  if (view === 'search') return d.tracks || [];
  if (view === 'artist') return d.popular?.items || [];
  if (view === 'album' || view === 'playlist' || view === 'liked') return d.tracks?.items || [];
  return [];
}
export function contextOf(view, d) {
  if (view === 'album') return d?.album?.uri || null;
  if (view === 'playlist') return d?.playlist?.uri || null;
  if (view === 'artist') return d?.artist?.uri || null;
  return null;
}

/**
 * What PUT /api/v1/music/play gets for a tap. A song in an album or playlist
 * plays there (and the rest follows); a search hit plays in its album; Liked
 * Songs and an artist's popular songs play as a list from the one tapped.
 * `i` null = the page's Play button; `rnd` picks the first song for Shuffle.
 */
export function playBody(view, d, i, { shuffle = false, rnd = Math.random } = {}) {
  const list = tracksOf(view, d);
  const ctx = contextOf(view, d);
  if (i === null || i === undefined) {
    if (ctx && view !== 'artist') {
      if (shuffle && list.length) return { context_uri: ctx, offset_uri: list[Math.floor(rnd() * list.length)].uri };
      return { context_uri: ctx };
    }
    if (view === 'artist') return { context_uri: ctx };
    if (!list.length) return null;
    const start = shuffle ? Math.floor(rnd() * list.length) : 0;
    return { uris: [...list.slice(start), ...list.slice(0, start)].slice(0, 50).map((t) => t.uri) };
  }
  const t = list[i];
  if (!t) return null;
  if (ctx && view !== 'artist') return { context_uri: ctx, offset_uri: t.uri };
  if (view === 'search') return t.album?.uri ? { context_uri: t.album.uri, offset_uri: t.uri } : { uris: [t.uri] };
  return { uris: list.slice(i, i + 50).map((x) => x.uri) };
}

/** "Play in" at the top of the sheet: the rooms the next play goes to, changeable. */
export function roomsHtml(st, rooms, open, label) {
  // A room a floor chip already names alone (the Basement floor = the Basement room) shows once.
  const solo = new Set((st?.chips || []).filter((c) => c.rooms.length === 1).map((c) => `${c.rooms[0]}\n${c.name}`));
  const avail = (st?.rooms || []).filter((r) => !r.hidden && (r.can_play || r.on) && !solo.has(`${r.id}\n${r.name}`));
  const pill = `<button type="button" class="mb-where${rooms.size ? '' : ' none'}" data-brooms aria-expanded="${open}">${G.speaker}<span>${rooms.size ? `Plays in ${esc(label)}` : 'Pick rooms to play in'}</span>${G.down}</button>`;
  if (!open) return pill;
  const same = (l) => l.length === rooms.size && l.every((x) => rooms.has(x));
  return `${pill}<div class="mb-chips mb-rooms" role="group" aria-label="Play in">
    ${(st?.chips || []).map((c) => `<button type="button" class="mb-chip${same(c.rooms) ? ' on' : ''}" data-bfloor="${esc(c.id)}">${esc(c.name)}</button>`).join('')}
    ${avail.map((r) => `<button type="button" class="mb-chip${rooms.has(r.id) ? ' on' : ''}" data-broom="${esc(r.id)}" aria-pressed="${rooms.has(r.id)}">${esc(r.name)}</button>`).join('')}</div>`;
}

/** The mini player above the tabs: what plays and where, with play/pause. */
export function miniHtml(st) {
  const n = st?.now;
  if (!n) return '';
  return `<div class="mb-mini">${art(n.art, 'sm')}<button type="button" class="mb-mtext" data-bqueue><b>${esc(n.title || 'Something')}</b><em>${esc(n.label || '')}</em></button>
    <button type="button" class="mb-mpp" data-bpp="${n.playing ? 'pause' : 'resume'}" aria-label="${n.playing ? 'Pause' : 'Play'}">${n.playing ? G.pause : G.play}</button></div>`;
}

/* ------------------------------------------------------------------ the sheet */

const ROOT = new Set(['home', 'search', 'library']);
const TITLE = { home: 'Home', search: 'Search', library: 'Your Library', queue: 'Queue', liked: 'Liked Songs' };

/**
 * deps: host() → the Music view element; call(path, opts) → JSON or throws
 * Error(reason); state() → GET /music/state; target() → room ids to start
 * with; took(state) → give the page the new state; labelOf(st, ids).
 */
export function createBrowse({ host, call, state, target, took, labelOf }) {
  const S = { open: false, tab: 'home', stack: [], cache: new Map(), q: '', type: '', res: null, busy: false, lib: 'playlists', rooms: new Set(), roomsOpen: false, menu: null, toast: null, seq: 0 };
  let timer = null, toastTimer = null, wired = null;

  const cur = () => S.stack[S.stack.length - 1];
  const keyOf = (v) => (v.view === 'search' ? 'search' : `${v.view}:${v.id || ''}`);
  const urlOf = (v) => ({ home: `${B}/home`, library: `${B}/library`, liked: `${B}/liked`, queue: `${B}/queue`, album: `${B}/album/${v.id}`, playlist: `${B}/playlist/${v.id}`, artist: `${B}/artist/${v.id}` }[v.view]);
  const dataOf = (v) => (v.view === 'search' ? S.res : S.cache.get(keyOf(v))?.d ?? null);

  function box() {
    const h = host();
    if (!h) return null;
    let b = h.querySelector(':scope > [data-mb]');
    if (!b) { b = document.createElement('div'); b.setAttribute('data-mb', ''); h.appendChild(b); }
    return b;
  }

  async function load(v, force = false) {
    if (v.view === 'search') return;
    const k = keyOf(v);
    const c = S.cache.get(k);
    if (!force && c && c.d && !c.d.error && Date.now() - c.at < TTL_MS && v.view !== 'queue') return;
    S.cache.set(k, { d: null, at: Date.now() });
    paint();
    let d;
    try { d = await call(urlOf(v)); } catch (e) { d = { error: e.code || 'failed', reason: e.message }; }
    S.cache.set(k, { d, at: Date.now() });
    if (S.open) paint();
  }

  function viewHtml(v, st) {
    const d = dataOf(v);
    const playing = st?.now?.uri || null;
    switch (v.view) {
      case 'home': return homeHtml(d);
      case 'library': return libraryHtml(d, S.lib);
      case 'search': return searchHtml(S.res, { q: S.q, type: S.type, busy: S.busy });
      case 'album': return albumHtml(d, playing);
      case 'playlist': return playlistHtml(d, playing);
      case 'artist': return artistHtml(d, playing);
      case 'liked': return likedHtml(d, playing);
      case 'queue': return queueHtml(d);
      default: return '';
    }
  }

  function paint() {
    const b = box();
    if (!b) return;
    if (!S.open) { b.innerHTML = ''; S.shown = null; return; }
    const st = state();
    const v = cur();
    const root = ROOT.has(v.view);
    const focus = document.activeElement?.id === 'mb-q';
    const caret = focus ? document.activeElement.selectionStart : null;
    const body = b.querySelector('.mb-body');
    // Same page repainted: keep its scroll. Another page: its saved place (Back) or the top.
    const same = body && S.shown === v;
    const scroll = same ? body.scrollTop : 0;
    const enter = !body;
    const d = dataOf(v);
    const title = root || v.view === 'queue' || v.view === 'liked' ? TITLE[v.view]
      : d?.album?.name || d?.playlist?.name || d?.artist?.name || '';
    b.innerHTML = `<div class="mb-sheet${enter ? ' in' : ''}" role="dialog" aria-modal="true" aria-label="Change music">
      <div class="mb-top">
        ${root ? `<button type="button" class="mb-ic" data-bclose aria-label="Close">${G.down}</button>` : `<button type="button" class="mb-ic" data-bback aria-label="Back">${G.back}</button>`}
        <b class="mb-title${root ? ' big' : ''}">${esc(title)}</b>
        <button type="button" class="mb-ic${v.view === 'queue' ? ' on' : ''}" data-bqueue aria-label="Queue">${G.queue}</button></div>
      <div class="mb-wherebar">${roomsHtml(st, S.rooms, S.roomsOpen, labelOf(st, [...S.rooms]))}</div>
      ${S.toast ? `<p class="mb-toast${S.toast.bad ? ' bad' : ''}" role="${S.toast.bad ? 'alert' : 'status'}">${esc(S.toast.text)}</p>` : ''}
      <div class="mb-body" data-view="${esc(v.view)}">${viewHtml(v, st)}</div>
      ${miniHtml(st)}
      <nav class="mb-tabs" aria-label="Browse">${TABS.map(([k, l]) => `<button type="button" class="mb-tab${S.tab === k ? ' on' : ''}" data-btab="${k}" aria-current="${S.tab === k ? 'page' : 'false'}">${k === 'home' ? G.home : k === 'search' ? G.search : G.lib}<span>${l}</span></button>`).join('')}</nav>
      ${menuHtml(S.menu?.t)}</div>`;
    const nb = b.querySelector('.mb-body');
    if (nb) nb.scrollTop = same ? scroll : v.restore ?? 0;
    v.restore = undefined;
    S.shown = v;
    if (focus) { const i = b.querySelector('#mb-q'); if (i) { i.focus(); if (caret !== null) i.setSelectionRange(caret, caret); } }
  }

  function go(view, id = '') {
    const b = box()?.querySelector('.mb-body');
    if (cur()) cur().scroll = b?.scrollTop || 0;
    const v = { view, id };
    S.stack.push(v);
    S.menu = null;
    if (S.rooms.size) S.roomsOpen = false;
    paint();
    load(v);
  }
  function back() {
    if (S.menu) { S.menu = null; return paint(); }
    if (S.stack.length <= 1) return close();
    S.stack.pop();
    const v = cur();
    v.restore = v.scroll;
    paint();
  }
  function tab(k) {
    S.tab = k;
    S.stack = [{ view: k, id: '' }];
    S.menu = null;
    paint();
    load(cur());
    if (k === 'search') box()?.querySelector('#mb-q')?.focus();
  }

  function say(text, bad = false, ms = 2600) {
    S.toast = text ? { text, bad } : null;
    clearTimeout(toastTimer);
    if (text && !bad) toastTimer = setTimeout(() => { S.toast = null; if (S.open) paint(); }, ms);
    paint();
  }

  /** Play through the room model; the answer is the page's new state. */
  async function play(body, shuffle = false) {
    if (!body) return say('Nothing to play here.', true);
    if (!S.rooms.size) { S.roomsOpen = true; return say('Pick one or more rooms first.', true); }
    const rooms = [...S.rooms];
    const where = labelOf(state(), rooms);
    say(`Starting in ${where}…`, false, 60_000);
    try {
      let st = await call('/api/v1/music/play', { method: 'PUT', body: JSON.stringify({ ...body, rooms }) });
      took(st);
      if (shuffle || state()?.now?.shuffle) {
        st = await call('/api/v1/music/player/shuffle', { method: 'PUT', body: JSON.stringify({ on: shuffle }) });
        took(st);
      }
      S.roomsOpen = false;
      say(`Playing in ${where}`);
    } catch (e) { say(e.message, true); }
  }

  async function enqueue(t) {
    S.menu = null;
    try {
      await call(`${B}/queue`, { method: 'POST', body: JSON.stringify({ uri: t.uri }) });
      S.cache.delete('queue:');
      say(`Added to queue: ${t.name}`);
    } catch (e) { say(e.message, true); }
  }

  async function search() {
    const q = S.q.trim();
    if (!q) { S.res = null; S.busy = false; return paint(); }
    const n = ++S.seq;
    S.busy = true;
    paint();
    let r;
    try { r = await call(`${B}/search?${new URLSearchParams({ q, ...(S.type ? { type: S.type } : {}) })}`); } catch (e) { r = { error: e.code || 'failed', reason: e.message }; }
    if (n !== S.seq) return; // a newer search is on its way
    S.res = { ...r, q: S.q };
    S.busy = false;
    if (S.open) paint();
  }

  function onClick(ev) {
    const t = ev.target.closest('button,[data-bmclose]');
    const b = box();
    if (!t || !b?.contains(t) || !S.open) return;
    const d = t.dataset;
    const v = cur();
    if (d.bclose !== undefined) return close();
    if (d.bback !== undefined) return back();
    if (d.btab) return tab(d.btab);
    if (d.bqueue !== undefined) return v.view === 'queue' ? back() : go('queue');
    if (d.bmclose !== undefined) { S.menu = null; return paint(); }
    if (d.brooms !== undefined) { S.roomsOpen = !S.roomsOpen; return paint(); }
    if (d.broom) { if (S.rooms.has(d.broom)) S.rooms.delete(d.broom); else S.rooms.add(d.broom); if (S.toast?.bad) S.toast = null; return paint(); }
    if (d.bfloor) { const c = state()?.chips?.find((x) => x.id === d.bfloor); if (c) S.rooms = new Set(c.rooms); if (S.toast?.bad) S.toast = null; return paint(); }
    if (d.brelink !== undefined) return void call('/api/v1/spotify/link', { method: 'POST', body: '{}' }).then((r) => { location.href = r.url; }, (e) => say(e.message, true));
    if (d.bgo !== undefined) { const [kind, id] = d.bgo.split(':'); return go(kind, id); }
    if (d.blib) { S.lib = d.blib; return paint(); }
    if (d.btype !== undefined) { S.type = d.btype; S.res = null; return void search(); }
    if (d.bclear !== undefined) { S.q = ''; S.res = null; paint(); return box()?.querySelector('#mb-q')?.focus(); }
    if (d.bpp) return void call(`/api/v1/music/player/${d.bpp}`, { method: 'PUT', body: '{}' }).then((st) => { took(st); paint(); }, (e) => say(e.message, true));
    const data = dataOf(v);
    if (d.ball) return void play(playBody(v.view, data, null, { shuffle: d.ball === 'shuffle' }), d.ball === 'shuffle');
    if (d.bplay !== undefined) return void play(playBody(v.view, data, Number(d.bplay)));
    if (d.bmenu !== undefined) { const tr = tracksOf(v.view, data)[Number(d.bmenu)]; if (tr) { S.menu = { t: tr, i: Number(d.bmenu) }; paint(); } return; }
    if (d.bmact && S.menu) {
      const { t: tr, i } = S.menu;
      if (d.bmact === 'play') { S.menu = null; return void play(playBody(v.view, data, i)); }
      if (d.bmact === 'queue') return void enqueue(tr);
      if (d.bmact === 'album') return go('album', tr.album.id);
      if (d.bmact === 'artist') return go('artist', tr.artists[0].id);
    }
  }
  function onInput(ev) {
    if (ev.target?.id !== 'mb-q' || !S.open) return;
    S.q = ev.target.value;
    clearTimeout(timer);
    timer = setTimeout(search, SEARCH_WAIT_MS);
  }
  function onSubmit(ev) {
    if (!ev.target.matches?.('[data-bsearch]')) return;
    ev.preventDefault();
    clearTimeout(timer);
    document.activeElement?.blur?.();
    search();
  }
  function onKey(e) { if (e.key === 'Escape' && S.open) back(); }

  function wire() {
    const h = host();
    if (!h || wired === h) return;
    wired = h;
    h.addEventListener('click', onClick);
    h.addEventListener('input', onInput);
    h.addEventListener('submit', onSubmit);
    globalThis.addEventListener?.('keydown', onKey);
  }

  function open(where = 'home') {
    wire();
    S.open = true;
    S.rooms = new Set(target());
    S.roomsOpen = !S.rooms.size;
    S.toast = null;
    S.menu = null;
    for (const [k, c] of S.cache) if (Date.now() - c.at > TTL_MS) S.cache.delete(k);
    tab(where);
  }
  function close() {
    S.open = false; S.menu = null; S.toast = null;
    clearTimeout(timer); clearTimeout(toastTimer);
    paint();
  }
  /** The page got a fresh state (poll): update only the mini player, so typing and menus are left alone. */
  function fresh() {
    const m = S.open ? box()?.querySelector('.mb-sheet') : null;
    if (!m) return;
    const html = miniHtml(state());
    const old = m.querySelector('.mb-mini');
    if (old) { if (html) old.outerHTML = html; else old.remove(); }
    else if (html) m.querySelector('.mb-tabs')?.insertAdjacentHTML('beforebegin', html);
  }
  return { open, close, fresh, get isOpen() { return S.open; } };
}
