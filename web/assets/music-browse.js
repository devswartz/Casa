/*
 * Media -> Music -> Change music: browse like the Spotify app
 * (docs/music-browse.md). A full-height sheet over the Music page with a big
 * search bar always at the top (live results as you type, recent searches
 * when empty), three tabs (Home, Search, Your Library), detail pages (album,
 * playlist, artist, Liked Songs) with back navigation, a per-song "..." menu
 * (Play, Add to queue, Go to album / artist) and the Queue. Home leads with
 * Recently played: big tiles for the playlists/albums/artists played lately
 * and a row of the songs themselves (a tap plays one in the rooms picked).
 *
 * Recent searches are kept on this device per casa person
 * (localStorage `casa.music.searches.<user>`, at most RECENT_MAX, clearable);
 * with no known person nothing is kept.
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
import { esc } from './parts.js?v=129';
import { svg } from './icons.js?v=129';

const B = '/api/v1/music/browse';
export const TABS = [['home', 'Home'], ['search', 'Search'], ['library', 'Your Library']];
export const KINDS = [['', 'All'], ['track', 'Songs'], ['artist', 'Artists'], ['album', 'Albums'], ['playlist', 'Playlists']];
const TTL_MS = 5 * 60_000;
const SEARCH_WAIT_MS = 280;
export const RECENT_MAX = 8;
const GRID_MAX = 6;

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
  home: () => `<div class="mb-skel" aria-busy="true" aria-label="Loading"><i class="sk sk-big"></i><div class="mb-grid">${'<span class="mb-tile"><i class="sk sk-tile"></i><i class="sk sk-t"></i></span>'.repeat(6)}</div><i class="sk sk-h"></i><div class="mb-row">${[0, 1, 2].map(() => '<span class="mb-card"><i class="sk sk-sq"></i><i class="sk sk-t"></i><i class="sk sk-s"></i></span>').join('')}</div></div>`,
  shelves: () => `<div class="mb-skel" aria-busy="true" aria-label="Loading">${[0, 1, 2].map(() => `<i class="sk sk-h"></i><div class="mb-row">${[0, 1, 2].map(() => '<span class="mb-card"><i class="sk sk-sq"></i><i class="sk sk-t"></i><i class="sk sk-s"></i></span>').join('')}</div>`).join('')}</div>`,
  list: (n = 7) => `<div class="mb-skel" aria-busy="true" aria-label="Loading">${Array.from({ length: n }, () => '<div class="mb-srow"><i class="sk sk-a"></i><span><i class="sk sk-t"></i><i class="sk sk-s"></i></span></div>').join('')}</div>`,
  detail: () => `<div class="mb-skel" aria-busy="true" aria-label="Loading"><i class="sk sk-hero"></i><i class="sk sk-t c"></i><i class="sk sk-s c"></i>${skel.list(6).replace('mb-skel', 'mb-skel-in')}</div>`,
};

/** A card in a shelf (album, playlist, artist): opens its page. */
const cardArt = (c) => (c.kind === 'liked' ? art(null, 'liked', G.heart) : art(c.image));
function cardHtml(c) {
  return `<button type="button" class="mb-card${c.kind === 'artist' ? ' round' : ''}" data-bgo="${esc(c.kind)}:${esc(c.id)}">${cardArt(c)}<b>${esc(c.name)}</b><em>${esc(c.subtitle || '')}</em></button>`;
}
/** A big tile in Home's Recently played grid (album, playlist, artist, Liked Songs). */
function tileHtml(c) {
  return `<button type="button" class="mb-tile${c.kind === 'artist' ? ' round' : ''}" data-bgo="${esc(c.kind)}:${esc(c.id)}">${cardArt(c)}<b>${esc(c.name)}</b><em>${esc(c.kind === 'artist' ? 'Artist' : c.subtitle || '')}</em></button>`;
}
/** A recently played song: big art, a tap plays it now in the rooms picked. */
function songTileHtml(t, i) {
  return `<button type="button" class="mb-song" data-bplay="${i}" aria-label="Play ${esc(t.name)}${t.subtitle ? ` by ${esc(t.subtitle)}` : ''}">${art(t.image)}<i class="mb-sbadge" aria-hidden="true">${G.play}</i><b>${esc(t.name)}</b><em>${esc(t.subtitle || '')}</em></button>`;
}
const likedCard = (liked) => ({ kind: 'liked', id: '', uri: 'liked', name: 'Liked Songs', image: null,
  subtitle: liked && !isFail(liked) && typeof liked.total === 'number' ? `Playlist · ${liked.total} song${liked.total === 1 ? '' : 's'}` : 'Playlist' });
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

/**
 * Home, Spotify-style: Recently played first and big (a grid of what was
 * played from, then a row of the songs), then Your playlists with Liked Songs
 * first, then Your albums / Your artists. Without the recent permission the
 * Re-link prompt shows there and Your playlists + Liked Songs take the grid.
 * `d` is GET /browse/home.
 */
export function homeHtml(d) {
  if (!d) return skel.home();
  if (d.error) return failHtml(d);
  const sh = Object.fromEntries((d.shelves || []).map((x) => [x.id, x]));
  const recent = sh.recent;
  const songs = d.recent_tracks;
  const haveRecent = recent && !isFail(recent) && recent.items?.length;
  const liked = isFail(d.liked) ? null : likedCard(d.liked);
  const mine = sh.playlists && !isFail(sh.playlists) ? sh.playlists.items || [] : [];
  const parts = [];
  // Recently played: what it was played from, as big tiles.
  let top;
  if (haveRecent) top = `<div class="mb-grid">${recent.items.slice(0, GRID_MAX).map(tileHtml).join('')}</div>`;
  else if (recent && isFail(recent)) top = failHtml(recent);
  else top = `<p class="mb-dim">${esc(recent?.reason || 'Nothing played recently.')}</p>`;
  parts.push(`<section class="mb-hot" aria-labelledby="mb-h-recent"><h2 class="mb-big" id="mb-h-recent">Recently played</h2>${top}`);
  // ... and the songs themselves (a relink prompt above already says why if they are missing).
  if (songs && !isFail(songs) && songs.items?.length) {
    parts.push(`<h3 class="mb-sub">Songs</h3><div class="mb-row mb-songs">${songs.items.map(songTileHtml).join('')}</div>`);
  } else if (songs && isFail(songs) && !isFail(recent)) parts.push(failHtml(songs));
  parts.push('</section>');
  // Your playlists, Liked Songs first. They take the big grid when Recently played has nothing to show.
  const cards = [...(liked ? [liked] : []), ...mine];
  let pl;
  if (sh.playlists && isFail(sh.playlists)) pl = `${liked ? `<div class="mb-grid">${tileHtml(liked)}</div>` : ''}${failHtml(sh.playlists)}`;
  else if (!cards.length) pl = `<p class="mb-dim">${esc(sh.playlists?.reason || 'No playlists yet.')}</p>`;
  else pl = haveRecent ? `<div class="mb-row">${cards.map(cardHtml).join('')}</div>` : `<div class="mb-grid">${cards.slice(0, GRID_MAX * 2).map(tileHtml).join('')}</div>`;
  parts.push(`<section class="mb-shelf"><h3>Your playlists</h3>${pl}${isFail(d.liked) ? failHtml(d.liked) : ''}</section>`);
  for (const k of ['albums', 'artists']) if (sh[k]) parts.push(shelfHtml(sh[k]));
  if (d.note) parts.push(`<p class="mb-dim mb-foot">${esc(d.note)}</p>`);
  return parts.join('');
}

/** Your Library: Liked Songs pinned, then playlists, albums or artists. */
export function libraryHtml(d, filter = 'playlists') {
  if (!d) return skel.list();
  if (d.error) return failHtml(d);
  const chips = `<div class="mb-chips" role="group" aria-label="Show">${[['playlists', 'Playlists'], ['albums', 'Albums'], ['artists', 'Artists']].map(([k, l]) => `<button type="button" class="mb-chip${filter === k ? ' on' : ''}" data-blib="${k}" aria-pressed="${filter === k}">${l}</button>`).join('')}</div>`;
  const p = d[filter];
  const list = isFail(p) ? failHtml(p) : p?.items?.length ? p.items.map(rowHtml).join('') : `<p class="mb-dim">${esc(p?.reason || 'Nothing here yet.')}</p>`;
  return `<h2 class="mb-big">Your Library</h2>${chips}${filter === 'playlists' ? (isFail(d.liked) ? failHtml(d.liked) : likedRow(d.liked)) : ''}<div class="mb-list">${list}</div>`;
}

/**
 * The search bar at the very top of the sheet, on every page: a big rounded
 * field (16px text so iOS does not zoom), a clear button while there is text.
 */
export function searchBarHtml(q = '') {
  return `<form class="mb-search" data-bsearch role="search"><span class="mb-sicon">${G.search}</span><input id="mb-q" type="search" placeholder="Search Spotify" value="${esc(q)}" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false" enterkeyhint="search" aria-label="Search Spotify"><button type="button" class="mb-clear" data-bclear aria-label="Clear search"${q ? '' : ' hidden'}>×</button></form>`;
}

/** Recent searches (newest first) with a remove button each and Clear. */
export function recentSearchesHtml(list) {
  if (!list?.length) return '<p class="mb-dim mb-hint">Search for songs, artists, albums and playlists on Spotify.</p>';
  return `<section class="mb-sec mb-recents"><div class="mb-rhead"><h3>Recent searches</h3><button type="button" class="mb-link" data-brclear>Clear</button></div>
    <div class="mb-list">${list.map((q, i) => `<div class="mb-rrow"><button type="button" class="mb-rq" data-brq="${i}"><span class="mb-art sm">${G.search}</span><b>${esc(q)}</b></button><button type="button" class="mb-more" data-brdel="${i}" aria-label="Remove ${esc(q)}">×</button></div>`).join('')}</div></section>`;
}

/** A query added to recent searches: newest first, once (case-insensitive), at most `max`. */
export function rememberSearch(list, q, max = RECENT_MAX) {
  const t = String(q || '').trim().replace(/\s+/g, ' ').slice(0, 200);
  const old = Array.isArray(list) ? list.filter((x) => typeof x === 'string') : [];
  if (!t) return old.slice(0, max);
  return [t, ...old.filter((x) => x.toLowerCase() !== t.toLowerCase())].slice(0, max);
}
/** Where one person's recent searches live on this device; none without a person. */
export const recentsKey = (user) => (user ? `casa.music.searches.${user}` : null);

/** Search: type chips, then Top result, Songs, Artists, Albums, Playlists; recent searches when empty. */
export function searchHtml(r, { q = '', type = '', busy = false, recent = [] } = {}) {
  if (!q.trim()) return recentSearchesHtml(recent);
  const chips = `<div class="mb-chips" role="group" aria-label="Type">${KINDS.map(([k, l]) => `<button type="button" class="mb-chip${type === k ? ' on' : ''}" data-btype="${k}" aria-pressed="${type === k}">${l}</button>`).join('')}</div>`;
  let body;
  if (!r || (busy && r.q !== q)) body = skel.list(6);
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
  return `${chips}<div class="mb-results">${body}</div>`;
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
  if (d.error) return `<h2 class="mb-big">Queue</h2>${failHtml(d)}`;
  const one = (t) => `<div class="mb-track"><span class="mb-tmain">${art(t.image, 'sm')}<span><b>${esc(t.name)}</b><em>${esc(t.subtitle || '')}</em></span></span></div>`;
  return `<h2 class="mb-big">Queue</h2>${d.now ? `<section class="mb-sec"><h3>Now playing</h3><div class="mb-tracks now">${one(d.now)}</div></section>` : ''}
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
  if (view === 'home') return (!isFail(d.recent_tracks) && d.recent_tracks?.items) || [];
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
  // A recently played song plays now, in the playlist or album it was played from (the rest follows).
  if (view === 'home') return t.context ? { context_uri: t.context, offset_uri: t.uri } : { uris: [t.uri] };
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

/** A store that never throws (private mode, full disk): reading gives nothing, writing is skipped. */
const safeStore = (st) => ({
  get(k) { try { return JSON.parse(st?.getItem(k) ?? 'null'); } catch { return null; } },
  set(k, v) { try { st?.setItem(k, JSON.stringify(v)); } catch { /* not kept */ } },
  del(k) { try { st?.removeItem(k); } catch { /* nothing kept */ } },
});

/**
 * deps: host() → the Music view element; call(path, opts) → JSON or throws
 * Error(reason); state() → GET /music/state; target() → room ids to start
 * with; took(state) → give the page the new state;
 * tell(reason, detail) → the page shows a failure that came after the sheet was closed; labelOf(st, ids).
 */
export function createBrowse({ host, call, state, target, took, tell, labelOf, store = globalThis.localStorage }) {
  const S = { open: false, tab: 'home', stack: [], cache: new Map(), q: '', type: '', res: null, busy: false, lib: 'playlists', rooms: new Set(), roomsOpen: false, menu: null, toast: null, seq: 0, me: undefined, recent: [] };
  let timer = null, toastTimer = null, wired = null;
  const keep = safeStore(store);

  const cur = () => S.stack[S.stack.length - 1];
  const keyOf = (v) => (v.view === 'search' ? 'search' : `${v.view}:${v.id || ''}`);
  const urlOf = (v) => ({ home: `${B}/home`, library: `${B}/library`, liked: `${B}/liked`, queue: `${B}/queue`, album: `${B}/album/${v.id}`, playlist: `${B}/playlist/${v.id}`, artist: `${B}/artist/${v.id}` }[v.view]);
  const dataOf = (v) => (v.view === 'search' ? S.res : S.cache.get(keyOf(v))?.d ?? null);

  /** Who is browsing (GET /api/v1/me), once: recent searches are theirs alone. */
  async function whoami() {
    if (S.me !== undefined) return;
    S.me = null;
    try { S.me = (await call('/api/v1/me'))?.user || null; } catch { S.me = null; }
    const k = recentsKey(S.me);
    S.recent = k ? rememberSearch(keep.get(k), '') : [];
    if (S.open && cur()?.view === 'search' && !S.q) paint();
  }
  function remember(q) {
    const k = recentsKey(S.me);
    if (!k || !q.trim()) return;
    S.recent = rememberSearch(S.recent, q);
    keep.set(k, S.recent);
  }
  function forget(i) {
    const k = recentsKey(S.me);
    if (!k) return;
    S.recent = i === null ? [] : S.recent.filter((_, j) => j !== i);
    if (S.recent.length) keep.set(k, S.recent); else keep.del(k);
  }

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
      case 'search': return searchHtml(S.res, { q: S.q, type: S.type, busy: S.busy, recent: S.recent });
      case 'album': return albumHtml(d, playing);
      case 'playlist': return playlistHtml(d, playing);
      case 'artist': return artistHtml(d, playing);
      case 'liked': return likedHtml(d, playing);
      case 'queue': return queueHtml(d);
      default: return '';
    }
  }

  /**
   * The sheet is built once per opening; each paint fills its parts. The search
   * bar is never rebuilt, so typing, the caret and the keyboard are left alone.
   */
  function paint() {
    const b = box();
    if (!b) return;
    if (!S.open) { b.innerHTML = ''; S.shown = null; return; }
    let m = b.querySelector(':scope > .mb-sheet');
    if (!m) {
      b.innerHTML = `<div class="mb-sheet in" role="dialog" aria-modal="true" aria-label="Change music">
        <div class="mb-top"><span class="mb-lead"></span>${searchBarHtml(S.q)}<button type="button" class="mb-ic" data-bqueue aria-label="Queue">${G.queue}</button></div>
        <div class="mb-wherebar"></div><div class="mb-toastbox"></div>
        <div class="mb-body"></div><div class="mb-minibox"></div><nav class="mb-tabs" aria-label="Browse"></nav><div class="mb-menubox"></div></div>`;
      m = b.querySelector(':scope > .mb-sheet');
    } else m.classList.remove('in');
    const $ = (sel) => m.querySelector(sel);
    const st = state();
    const v = cur();
    const root = S.stack.length <= 1 && ROOT.has(v.view);
    $('.mb-lead').innerHTML = root ? `<button type="button" class="mb-ic" data-bclose aria-label="Close">${G.down}</button>` : `<button type="button" class="mb-ic" data-bback aria-label="Back">${G.back}</button>`;
    const input = $('#mb-q');
    if (input && input.value !== S.q) input.value = S.q;
    const clear = $('[data-bclear]');
    if (clear) clear.hidden = !S.q;
    $('[data-bqueue]').classList.toggle('on', v.view === 'queue');
    $('.mb-wherebar').innerHTML = roomsHtml(st, S.rooms, S.roomsOpen, labelOf(st, [...S.rooms]));
    $('.mb-toastbox').innerHTML = S.toast ? `<p class="mb-toast${S.toast.bad ? ' bad' : ''}" role="${S.toast.bad ? 'alert' : 'status'}">${esc(S.toast.text)}${S.toast.detail ? `<small class="mu-detail">${esc(S.toast.detail)}</small>` : ''}</p>` : '';
    const body = $('.mb-body');
    // Same page repainted: keep its scroll. Another page: its saved place (Back) or the top.
    const same = S.shown === v;
    const scroll = same ? body.scrollTop : 0;
    body.dataset.view = v.view;
    body.innerHTML = viewHtml(v, st);
    body.scrollTop = same ? scroll : v.restore ?? 0;
    v.restore = undefined;
    S.shown = v;
    $('.mb-minibox').innerHTML = miniHtml(st);
    const on = v.view === 'search' ? 'search' : S.tab;
    $('.mb-tabs').innerHTML = TABS.map(([k, l]) => `<button type="button" class="mb-tab${on === k ? ' on' : ''}" data-btab="${k}" aria-current="${on === k ? 'page' : 'false'}">${k === 'home' ? G.home : k === 'search' ? G.search : G.lib}<span>${l}</span></button>`).join('');
    $('.mb-menubox').innerHTML = menuHtml(S.menu?.t);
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
    const left = S.stack.pop();
    const v = cur();
    if (left.view === 'search' && !S.stack.some((x) => x.view === 'search')) clearSearch();
    v.restore = v.scroll;
    paint();
  }
  function clearSearch() { clearTimeout(timer); S.q = ''; S.res = null; S.busy = false; S.seq++; }
  function tab(k) {
    if (k !== 'search') clearSearch();
    S.tab = k;
    S.stack = [{ view: k, id: '' }];
    S.menu = null;
    paint();
    load(cur());
    if (k === 'search') box()?.querySelector('#mb-q')?.focus();
  }
  /** The bar was tapped on another page: search opens over it (Back returns there). */
  function toSearch() {
    if (cur()?.view === 'search') return;
    if (S.stack.length === 1 && S.tab === 'search') return;
    go('search');
  }

  function say(text, bad = false, ms = 2600, detail = '') {
    if (!S.open) { if (bad) tell?.(text, detail); return; }
    S.toast = text ? { text, bad, detail } : null;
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
      S.roomsOpen = false;
      if (shuffle || state()?.now?.shuffle) {
        const { note } = st || {};
        try { st = { ...await call('/api/v1/music/player/shuffle', { method: 'PUT', body: JSON.stringify({ on: shuffle }) }), note }; }
        catch (e) { return say(`Playing in ${where}, but shuffle did not turn ${shuffle ? 'on' : 'off'}: ${e.message}`, true, 0, e.detail); }
        took(st);
      }
      say(st?.note ? `Playing in ${where}. ${st.note}` : `Playing in ${where}`, false, st?.note ? 6000 : 2600);
    } catch (e) { say(e.message, true, 0, e.detail); }
  }

  async function enqueue(t) {
    S.menu = null;
    try {
      await call(`${B}/queue`, { method: 'POST', body: JSON.stringify({ uri: t.uri }) });
      S.cache.delete('queue:');
      say(`Added to queue: ${t.name}`);
    } catch (e) { say(e.message, true, 0, e.detail); }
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
    if (v.view === 'search' && S.q.trim() && (d.bgo !== undefined || d.bplay !== undefined || d.bmenu !== undefined)) remember(S.q);
    if (d.brq !== undefined) { const q = S.recent[Number(d.brq)]; if (q) { S.q = q; remember(q); S.res = null; search(); } return; }
    if (d.brdel !== undefined) { forget(Number(d.brdel)); return paint(); }
    if (d.brclear !== undefined) { forget(null); return paint(); }
    if (d.bqueue !== undefined) return v.view === 'queue' ? back() : go('queue');
    if (d.bmclose !== undefined) { S.menu = null; return paint(); }
    if (d.brooms !== undefined) { S.roomsOpen = !S.roomsOpen; return paint(); }
    if (d.broom) { if (S.rooms.has(d.broom)) S.rooms.delete(d.broom); else S.rooms.add(d.broom); if (S.toast?.bad) S.toast = null; return paint(); }
    if (d.bfloor) { const c = state()?.chips?.find((x) => x.id === d.bfloor); if (c) S.rooms = new Set(c.rooms); if (S.toast?.bad) S.toast = null; return paint(); }
    if (d.brelink !== undefined) return void call('/api/v1/spotify/link', { method: 'POST', body: '{}' }).then((r) => { location.href = r.url; }, (e) => say(e.message, true, 0, e.detail));
    if (d.bgo !== undefined) { const [kind, id] = d.bgo.split(':'); return go(kind, id); }
    if (d.blib) { S.lib = d.blib; return paint(); }
    if (d.btype !== undefined) { S.type = d.btype; S.res = null; return void search(); }
    if (d.bclear !== undefined) { clearSearch(); if (v.view !== 'search') toSearch(); else paint(); return box()?.querySelector('#mb-q')?.focus(); }
    if (d.bpp) return void call(`/api/v1/music/player/${d.bpp}`, { method: 'PUT', body: '{}' }).then((st) => { took(st); paint(); }, (e) => say(e.message, true, 0, e.detail));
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
    toSearch();
    const c = box()?.querySelector('[data-bclear]');
    if (c) c.hidden = !S.q;
    clearTimeout(timer);
    // Emptied: recent searches at once. Else live results once typing pauses.
    if (!S.q.trim()) { clearSearch(); S.q = ev.target.value; return paint(); }
    timer = setTimeout(search, SEARCH_WAIT_MS);
  }
  function onFocus(ev) { if (ev.target?.id === 'mb-q' && S.open) toSearch(); }
  function onSubmit(ev) {
    if (!ev.target.matches?.('[data-bsearch]')) return;
    ev.preventDefault();
    clearTimeout(timer);
    document.activeElement?.blur?.();
    remember(S.q);
    toSearch();
    search();
  }
  function onKey(e) { if (e.key === 'Escape' && S.open) back(); }

  function wire() {
    const h = host();
    if (!h || wired === h) return;
    wired = h;
    h.addEventListener('click', onClick);
    h.addEventListener('input', onInput);
    h.addEventListener('focusin', onFocus);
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
    whoami();
  }
  function close() {
    S.open = false; S.menu = null; S.toast = null;
    clearSearch();
    clearTimeout(timer); clearTimeout(toastTimer);
    paint();
  }
  /** The page got a fresh state (poll): update only the mini player, so typing and menus are left alone. */
  function fresh() {
    const m = S.open ? box()?.querySelector('.mb-minibox') : null;
    if (m) m.innerHTML = miniHtml(state());
  }
  return { open, close, fresh, get isOpen() { return S.open; } };
}
