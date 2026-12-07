/*
 * Movies & TV: the pure half. Everything here turns a server shape (see
 * docs/movies-tv-api.md) into HTML or into a request body, and nothing here
 * fetches or touches the DOM, so test/movies-view.test.mjs can run it in Node.
 * The controller (routes, fetching, state) is movies-tab.js; the player is
 * movies-player.js.
 *
 * Two rules run through every function:
 *   - An error is shown, with its reason. There is no code path that turns a
 *     failed call into an empty list (errorHtml is the only way a failure is
 *     drawn, and `emptyHtml` is only ever given a SUCCESSFUL empty response).
 *   - Track pickers start on "Default" and a body only names a track when the
 *     person actually chose one, so the file's own defaults stand.
 */
import { esc } from './parts.js?v=64';
import { svg } from './icons.js?v=64';
import { sampleNoteHtml } from './media-view.js?v=64';

/**
 * What goes inside an .mv-art box: a placeholder (glyph + title) underneath and
 * the lazy picture on top. A picture that fails is removed by media-view.js's
 * wireArt(), uncovering the placeholder; the box's aspect ratio never changes.
 */
export function pic(url, label = '', { glyph = 'movie', eager = false, photo = false } = {}) {
  return `<span class="md-ph" aria-hidden="true">${svg(glyph)}${label ? `<em>${esc(label)}</em>` : ''}</span>${url
    ? `<img ${eager ? '' : 'loading="lazy" '}decoding="async" alt="" src="${esc(url)}" data-art="1"${photo ? ' data-photo="1"' : ''}>` : ''}`;
}

/* ------------------------------------------------------------- helpers -- */

/** A signed image path with a width. TMDB https URLs (Discover) pass through. */
export function img(url, w = 320) {
  if (!url) return '';
  return url.startsWith('/api/v1/s/movies/img/') ? `${url}${url.includes('?') ? '&' : '?'}w=${w}` : url;
}

/** 5025 -> "1h 24m", 90 -> "1m". */
export function runtime(sec) {
  if (!sec || sec < 60) return '';
  const m = Math.round(sec / 60);
  return m >= 60 ? `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m` : `${m}m`;
}

/** 754 -> "12:34", 3725 -> "1:02:05". */
export function clock(sec) {
  const s = Math.max(0, Math.floor(sec || 0));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  const p = (n) => String(n).padStart(2, '0');
  return h ? `${h}:${p(m)}:${p(r)}` : `${m}:${p(r)}`;
}

/** "S1 · E4" for an episode, '' otherwise. */
export const epTag = (it) => (it.type === 'Episode' && it.season != null && it.episode != null
  ? `S${it.season} · E${it.episode}` : '');

/** Can this item be pressed Play on, as it is? */
export const playable = (it) => ['Movie', 'Episode', 'Video'].includes(it?.type);

/** Worth offering "Resume"? The server already drops anything under 5%; 90%+ counts as watched. */
export const resumable = (it) => Boolean(it && it.position_sec > 0 && !it.played && (it.progress_pct ?? 0) < 90);

/* -------------------------------------------------------------- errors -- */

const SERVICE = { tv: 'TV', audiobookshelf: 'Audiobookshelf', jellyfin: 'Jellyfin', jellyseerr: 'Jellyseerr', radarr: 'Radarr', sonarr: 'Sonarr', casa: 'Casa' };

/**
 * Normalise anything thrown into {error, service, reason}. The server's own
 * body wins; a body that is not ours (a proxy page, a 500) still gets a reason.
 */
export function normError(status, body) {
  if (body && typeof body === 'object' && body.error && (body.reason || body.service)) {
    return { error: String(body.error), service: body.service || 'casa', status,
      reason: body.reason || `${body.error} (HTTP ${status})` };
  }
  // A framework refusal (e.g. Fastify's {error: 'Unsupported Media Type'}) is
  // casa's own fault, not the TV's or Jellyfin's: say that, and keep the code.
  if (body && typeof body === 'object' && body.error) {
    return { error: 'casa_bug', service: 'casa', status,
      reason: `Casa couldn't handle that request (HTTP ${status}: ${String(body.error).slice(0, 80)}). This is a casa bug, not your TV or Jellyfin.` };
  }
  return { error: 'unexpected', service: 'casa', status,
    reason: `Casa answered HTTP ${status} with something unexpected.` };
}

/** A visible error with its reason. `retry` adds the button. */
export function errorHtml(e, { retry = true } = {}) {
  const err = e && e.reason ? e : { service: 'casa', error: 'error', reason: String(e?.message || e || 'Something went wrong.') };
  return `<div class="mv-err" role="alert">
    <b>${esc(SERVICE[err.service] || err.service)} problem</b>
    <p>${esc(err.reason)}</p>
    ${retry ? '<button type="button" data-retry="1">Try again</button>' : ''}
  </div>`;
}

/** A SUCCESSFUL response with nothing in it. Never used for a failure. */
export const emptyHtml = (msg) => `<p class="mv-empty">${esc(msg)}</p>`;

export const loadingHtml = (msg = 'Loading…') => `<p class="mv-empty mv-loading">${esc(msg)}</p>`;

/* --------------------------------------------------------------- status -- */

/** The per-title chip: Available / Downloading 42% / Requested / Not available yet. */
export function statusChip(st, { cls = '' } = {}) {
  if (!st) return '';
  const pct = st.state === 'downloading' && Number.isFinite(st.percent)
    ? `<i class="mv-bar" style="--p:${Math.max(0, Math.min(100, st.percent))}%"></i>` : '';
  return `<span class="mv-chip ${esc(st.state)} ${cls}">${esc(st.label)}${pct}</span>`;
}

/** What a play response's `method` is called on the badge. */
export const METHOD = { direct: 'Direct', remux: 'Remux', audio_transcode: 'Audio transcode', transcode: 'Transcode' };

/** Badge(s) for a PlaySession: the method, plus Burn-in when subtitles are drawn into the picture. */
export function methodBadges(s) {
  if (!s) return '';
  const m = s.method in METHOD ? s.method : 'transcode';
  const cls = { direct: 'ok', remux: 'ok', audio_transcode: 'warn', transcode: 'bad' }[m];
  return `<span class="mv-badge ${cls}" title="${esc((s.reasons || []).join('; '))}">${METHOD[m]}</span>`
    + (s.burn_in ? '<span class="mv-badge warn" title="Image subtitles are drawn into the video">Burn-in</span>' : '');
}

/* ---------------------------------------------------------------- cards -- */

function progressBar(it) {
  return it.progress_pct > 0 && !it.played
    ? `<i class="mv-prog" style="--p:${Math.min(100, it.progress_pct)}%"></i>` : '';
}

/** A poster card for a library item. */
export function posterCard(it, { badge = '' } = {}) {
  const p = it.images?.poster;
  const tag = epTag(it);
  return `<a class="mv-card" href="#movies/item/${esc(it.id)}">
    <span class="mv-art">${pic(p ? img(p, 320) : '', it.series_name || it.name, { glyph: it.type === 'Series' || it.type === 'Episode' ? 'tv' : 'movie' })}
      ${it.played ? `<s class="mv-seen">${svg('check')}</s>` : ''}
      ${it.unplayed_count ? `<s class="mv-count">${it.unplayed_count}</s>` : ''}
      ${badge}${progressBar(it)}</span>
    <b>${esc(it.series_name || it.name)}</b>
    <small>${esc(tag ? `${tag} · ${it.name}` : (it.year || ''))}</small>
  </a>`;
}

/** A wide card for the Continue Watching / Next Up rails. */
export function wideCard(it) {
  const t = it.images?.thumb || it.images?.backdrop || it.images?.poster;
  const left = it.position_sec && it.runtime_sec ? runtime(it.runtime_sec - it.position_sec) : '';
  return `<a class="mv-card wide" href="#movies/item/${esc(it.id)}">
    <span class="mv-art">${pic(t ? img(t, 480) : '', it.series_name || it.name, { glyph: it.type === 'Episode' ? 'tv' : 'movie' })}
      <s class="mv-play">${svg('play_arrow')}</s>${progressBar(it)}</span>
    <b>${esc(it.series_name || it.name)}</b>
    <small>${esc([epTag(it), it.type === 'Episode' ? it.name : '', left ? `${left} left` : ''].filter(Boolean).join(' · '))}</small>
  </a>`;
}

/** A Discover card: TMDB poster, status chip. */
export function discoverCard(t) {
  return `<a class="mv-card" href="#movies/title/${esc(t.type)}/${esc(t.tmdb_id)}">
    <span class="mv-art">${pic(t.poster, t.title, { glyph: t.type === 'tv' ? 'tv' : 'movie' })}
      ${statusChip(t.status, { cls: 'corner' })}</span>
    <b>${esc(t.title)}</b><small>${esc([t.type === 'tv' ? 'Show' : 'Movie', t.year].filter(Boolean).join(' · '))}</small>
  </a>`;
}

export const rail = (title, cards, more = '') => cards.length
  ? `<section class="mv-sec"><h3>${esc(title)}${more}</h3><div class="mv-rail">${cards.join('')}</div></section>` : '';

/* ------------------------------------------------------------- pickers -- */

/** One option label for a track: "English · EAC3 5.1 (default)". */
export function trackLabel(t) {
  const lang = t.language ? String(t.language).toUpperCase() : '';
  const parts = [t.title || lang || `Track ${t.index}`, t.codec ? String(t.codec).toUpperCase() : '',
    t.channels ? (t.channels === 6 ? '5.1' : t.channels === 8 ? '7.1' : t.channels === 2 ? 'stereo' : `${t.channels}ch`) : ''];
  const flags = [t.default ? 'default' : '', t.forced ? 'forced' : '', t.image ? 'image, burned in' : '', t.external ? 'external' : '']
    .filter(Boolean);
  return parts.filter(Boolean).join(' · ') + (flags.length ? ` (${flags.join(', ')})` : '');
}

/**
 * An audio or subtitle <select>. The first option is the empty value —
 * "Default" — and is the one selected unless `chosen` names a track, so
 * leaving it alone changes nothing about what the file would have played.
 */
export function trackSelect(name, label, tracks, chosen, { off = false } = {}) {
  const none = off ? 'Default (Jellyfin decides)' : 'Default (the file’s choice)';
  return `<label class="mv-pick"><span>${esc(label)}</span>
    <select data-pick="${esc(name)}">
      <option value=""${chosen == null ? ' selected' : ''}>${none}</option>
      ${off ? `<option value="off"${chosen === 'off' ? ' selected' : ''}>Off</option>` : ''}
      ${tracks.map((t) => `<option value="${t.index}"${String(chosen) === String(t.index) ? ' selected' : ''}>${esc(trackLabel(t))}</option>`).join('')}
    </select></label>`;
}

/**
 * The POST /items/:id/play body. A track key is present ONLY when the person
 * picked one ('' / null / undefined mean "not picked"); "off" is the one pick
 * that is not a track, and it is sent as subtitle_index -1 (Jellyfin's "none").
 */
export function playBody({ audio, subtitle, start, quality, network, mediaSource } = {}) {
  const b = {};
  if (audio != null && audio !== '') b.audio_index = Number(audio);
  if (subtitle === 'off') b.subtitle_index = -1;
  else if (subtitle != null && subtitle !== '') b.subtitle_index = Number(subtitle);
  if (start > 0) b.start_sec = Math.floor(start);
  if (quality === 'original') b.quality = 'original';
  if (network === 'lan' || network === 'away') b.network = network;
  if (mediaSource) b.media_source_id = mediaSource;
  return b;
}

/** The body of a playback report; one shape for playing, progress and stopped. */
export function reportBody(s, video) {
  return {
    item_id: s.item_id, play_session_id: s.play_session_id, media_source_id: s.media_source_id,
    position_sec: Math.round((video.currentTime || 0) * 10) / 10, paused: Boolean(video.paused),
    audio_index: s.audio_index ?? null, subtitle_index: s.subtitle_index ?? null, method: s.method,
  };
}

/* -------------------------------------------------------------- screens -- */

const SORTS = [['name', 'Name'], ['added', 'Recently added'], ['year', 'Year'], ['rating', 'Rating'], ['played', 'Last watched']];

/** The row of sections plus the search box, at the top of every root screen. */
export function topBar(tab, q = '') {
  const t = (k, l) => `<a class="${tab === k ? 'on' : ''}" href="#movies${k === 'library' ? '' : '/' + k}">${l}</a>`;
  return `<header class="mv-top">
    <nav class="mv-seg">${t('library', 'Library')}${t('discover', 'Discover')}${t('requests', 'Requests')}</nav>
    ${tab === 'requests' ? '' : `<form class="mv-search" data-search="${tab}">
      <span>${svg('search')}</span>
      <input type="search" name="q" value="${esc(q)}" enterkeyhint="search" autocomplete="off" autocapitalize="off"
        placeholder="${tab === 'discover' ? 'Find something to request' : 'Search your library'}">
    </form>`}
  </header>`;
}

export const backBar = (label = 'Back') => `<header class="mv-top"><button type="button" class="mv-back" data-back="1">${svg('chevron_left')}<span>${esc(label)}</span></button></header>`;

export function libraryHomeHtml(h, { tv = false } = {}) {
  const libs = h.libraries.length ? `<section class="mv-sec"><h3>Libraries</h3><div class="mv-libs">${h.libraries.map((l) =>
    `<a href="#movies/lib/${esc(l.id)}"><span class="mv-art lthumb">${pic(l.images?.thumb || l.images?.backdrop || l.images?.poster ? img(l.images.thumb || l.images.backdrop || l.images.poster, 160) : '', '', { glyph: l.kind === 'tvshows' ? 'tv' : 'movie' })}</span><span class="lname">${esc(l.name)}</span>${svg('chevron_right')}</a>`).join('')}</div></section>` : '';
  const any = h.resume.length || h.next_up.length || h.latest.length;
  return (h.sample ? sampleNoteHtml('films and shows', 'Playback, progress and requests work') : '') + libs
    + rail('Continue watching', h.resume.map(tv ? tvWideCard : wideCard))
    + rail('Next up', h.next_up.map(wideCard))
    + rail('Latest', h.latest.map((i) => posterCard(i)))
    + (any || h.libraries.length ? '' : emptyHtml('Jellyfin has no libraries for you yet.'));
}

export function gridHtml(items, empty = 'Nothing here.') {
  return items.length ? `<div class="mv-grid">${items.map((i) => posterCard(i)).join('')}</div>` : emptyHtml(empty);
}

export function libraryHeadHtml(name, sort, unplayed) {
  return `<div class="mv-bar2"><h2>${esc(name)}</h2>
    <label class="mv-sort"><select data-sort="1" aria-label="Sort">${SORTS.map(([k, l]) =>
      `<option value="${k}"${k === sort ? ' selected' : ''}>${l}</option>`).join('')}</select></label>
    <button type="button" class="mv-toggle${unplayed ? ' on' : ''}" data-unplayed="1">Unwatched</button></div>`;
}

export const moreHtml = (shown, total) => (shown < total
  ? `<button type="button" class="mv-more" data-more="1">Show more <small>${shown} of ${total}</small></button>`
  : `<p class="mv-end">${total} item${total === 1 ? '' : 's'}</p>`);

export const kindChips = (cur) => `<div class="mv-chips">${[['trending', 'Trending'], ['movies', 'Movies'], ['tv', 'TV'],
  ['upcoming_movies', 'Soon: films'], ['upcoming_tv', 'Soon: TV']].map(([k, l]) =>
  `<a class="${k === cur ? 'on' : ''}" href="#movies/discover/${k}">${l}</a>`).join('')}</div>`;

/** Hero shared by library detail and Discover title pages. */
function hero(backdrop, poster, title, meta, extra = '') {
  return `<section class="mv-hero">
    ${backdrop ? `<div class="mv-bg" style="background-image:url('${esc(backdrop)}')"></div>` : ''}
    <div class="mv-hrow">
      <span class="mv-art tall">${pic(poster, title, { eager: true, photo: true })}</span>
      <div class="mv-htxt"><h2>${esc(title)}</h2><p class="mv-meta">${meta}</p>${extra}</div>
    </div></section>`;
}

const dot = (a) => a.filter(Boolean).map(esc).join(' · ');

/** Library item page. `sel` = {audio, subtitle} picks, null when untouched. */
export function itemHtml(d, sel = {}, { tv = false } = {}) {
  const v = d.media?.video;
  const info = d.media ? dot([d.media.container?.toUpperCase(), v ? `${v.width}×${v.height}` : '', v?.codec?.toUpperCase(),
    v?.range && v.range !== 'SDR' ? v.range : '', d.media.size_bytes ? `${(d.media.size_bytes / 1e9).toFixed(1)} GB` : '']) : '';
  const meta = dot([epTag(d), d.series_name && d.type === 'Episode' ? d.series_name : '', d.year, d.rating, runtime(d.runtime_sec),
    d.community_rating ? `★ ${Number(d.community_rating).toFixed(1)}` : '']);
  const can = playable(d);
  const buttons = can ? `<div class="mv-acts">
      ${resumable(d) ? `<button type="button" class="mv-go" data-play="resume">${svg('play_arrow')}Resume ${clock(d.position_sec)}</button>
        <button type="button" class="mv-alt" data-play="start">Start over</button>`
        : `<button type="button" class="mv-go" data-play="start">${svg('play_arrow')}${d.played ? 'Watch again' : 'Play'}</button>`}
      ${tv ? tvButton(d.id) : ''}
    </div>` : '';
  const picks = can && d.media && (d.media.audio.length > 1 || d.media.subtitles.length)
    ? `<div class="mv-picks">
        ${d.media.audio.length > 1 ? trackSelect('audio', 'Audio', d.media.audio, sel.audio) : ''}
        ${d.media.subtitles.length ? trackSelect('subtitle', 'Subtitles', d.media.subtitles, sel.subtitle, { off: true }) : ''}
      </div>` : '';
  return hero(img(d.images?.backdrop, 780), img(d.images?.poster, 480), d.name, meta, buttons)
    + `<section class="mv-body">
      ${picks}
      ${d.tagline ? `<p class="mv-tag">${esc(d.tagline)}</p>` : ''}
      ${d.overview ? `<p class="mv-over">${esc(d.overview)}</p>` : ''}
      ${d.genres?.length ? `<p class="mv-genres">${d.genres.map((g) => `<span>${esc(g)}</span>`).join('')}</p>` : ''}
      ${info ? `<p class="mv-info">${info}</p>` : ''}
      ${d.type === 'Episode' && d.series_id ? `<a class="mv-link" href="#movies/item/${esc(d.series_id)}">All of ${esc(d.series_name || 'the series')}${svg('chevron_right')}</a>` : ''}
      ${d.type === 'BoxSet' ? '<p class="mv-note">This is a collection. Its titles are in the library lists.</p>' : ''}
      ${d.people?.length ? `<p class="mv-cast">${d.people.slice(0, 8).map((p) => `<span>${esc(p.name)}${p.role ? `<small>${esc(p.role)}</small>` : ''}</span>`).join('')}</p>` : ''}
    </section>`;
}

export function episodeRow(e, { tv = false } = {}) {
  const t = e.images?.thumb;
  const row = `<button type="button" class="mv-ep" data-ep="${esc(e.id)}">
    <span class="mv-art">${pic(t ? img(t, 320) : '', '', { glyph: 'tv' })}
      <s class="mv-play">${svg('play_arrow')}</s>${progressBar(e)}</span>
    <span class="mv-et"><b>${e.episode != null ? `${e.episode}. ` : ''}${esc(e.name)}</b>
      <small>${esc(dot([runtime(e.runtime_sec), e.played ? 'Watched' : '', resumable(e) ? `Resume ${clock(e.position_sec)}` : '']))}</small>
      ${e.overview ? `<em>${esc(e.overview)}</em>` : ''}</span>
  </button>`;
  // The TV button sits BESIDE the row's button (a button cannot hold a button).
  return tv ? `<div class="mv-epw">${row}<button type="button" class="mv-tvchip" data-tv="${esc(e.id)}"
    aria-label="Play ${esc(epLabel(e))} on TV" title="Play on TV">${svg('tv')}</button></div>` : row;
}

const epLabel = (e) => dot([e.season != null && e.episode != null ? `S${e.season} · E${e.episode}` : '', e.name]);

/**
 * A series' "Up next": the episode this person is partway through, else their
 * next up (GET /series/:id/next). Plays on the phone, or on the TV.
 */
export function nextEpisodeHtml(e, { tv = false } = {}) {
  if (!e) return '';
  const resume = resumable(e);
  return `<div class="mv-next">
    <small>${resume ? 'Continue' : 'Up next'}</small>
    <b>${esc(epLabel(e))}</b>
    <div class="mv-acts">
      <button type="button" class="mv-go" data-ep="${esc(e.id)}">${svg('play_arrow')}${resume ? `Resume ${clock(e.position_sec)}` : 'Play'}</button>
      ${tv ? tvButton(e.id) : ''}
    </div>
  </div>`;
}

export function seasonsHtml(seasons, cur) {
  return `<div class="mv-chips seasons">${seasons.map((s) =>
    `<button type="button" class="${s.id === cur ? 'on' : ''}" data-season="${esc(s.id)}">${esc(s.name)}</button>`).join('')}</div>`;
}

/** Discover title page. `pick` is the Set of season numbers ticked, or 'all'. */
export function titleHtml(d, pick = 'all', busy = false, msg = null) {
  const st = d.status;
  const meta = dot([d.type === 'tv' ? 'Show' : 'Movie', d.year, d.runtime_min ? `${d.runtime_min}m` : '',
    d.vote ? `★ ${Number(d.vote).toFixed(1)}` : '']);
  const canPlay = st.library_item_id && (st.state === 'available' || st.state === 'partial');
  const requestable = st.state === 'not_available' || (d.type === 'tv' && st.state !== 'available');
  const seasons = d.type === 'tv' && d.seasons?.length && requestable
    ? `<fieldset class="mv-seasons"><legend>Seasons to request</legend>
        <label class="all"><input type="checkbox" data-all="1"${pick === 'all' ? ' checked' : ''}> All seasons</label>
        ${d.seasons.map((s) => {
          const locked = s.status === 'available' || s.status === 'requested';
          return `<label class="${locked ? 'locked' : ''}"><input type="checkbox" data-season-n="${s.season}"
            ${locked ? 'disabled' : ''}${pick === 'all' || (pick instanceof Set && pick.has(s.season)) ? ' checked' : ''}>
            ${esc(s.name)} <small>${s.episodes} ep · ${s.status === 'available' ? 'in library' : s.status === 'requested' ? 'requested' : s.status === 'partial' ? 'partly there' : 'not yet'}</small></label>`;
        }).join('')}</fieldset>` : '';
  const none = pick instanceof Set && pick.size === 0;
  const acts = `<div class="mv-acts">
      ${canPlay ? `<button type="button" class="mv-go" data-playlib="${esc(st.library_item_id)}">${svg('play_arrow')}Play</button>` : ''}
      ${requestable ? `<button type="button" class="${canPlay ? 'mv-alt' : 'mv-go'}" data-request="1"${busy || none ? ' disabled' : ''}>${svg('add')}${busy ? 'Requesting…' : d.type === 'tv' ? 'Request' : 'Request'}</button>` : ''}
    </div>`;
  return hero(d.backdrop, d.poster, d.title, meta, `<p class="mv-statusrow">${statusChip(st)}${st.eta ? `<small>${esc(st.eta)}</small>` : ''}</p>${acts}`)
    + `<section class="mv-body">
      ${msg ? (msg.error ? errorHtml(msg, { retry: false }) : `<p class="mv-ok">${esc(msg.text)}</p>`) : ''}
      ${seasons}
      ${d.overview ? `<p class="mv-over">${esc(d.overview)}</p>` : ''}
      ${d.genres?.length ? `<p class="mv-genres">${d.genres.map((g) => `<span>${esc(g)}</span>`).join('')}</p>` : ''}
    </section>`;
}

/** The body for POST /requests from the title page's state. */
export function requestBody(d, pick) {
  const b = { type: d.type, tmdb_id: d.tmdb_id };
  if (d.type === 'tv') b.seasons = pick === 'all' ? 'all' : [...pick].sort((a, c) => a - c);
  return b;
}

export function requestsHtml(list) {
  if (!list.length) return emptyHtml('You have not requested anything yet. Find something in Discover.');
  return `<ul class="mv-reqs">${list.map((r) => `<li><a href="#movies/title/${esc(r.type)}/${esc(r.tmdb_id)}">
    <span class="mv-art rthumb">${pic(r.poster, '', { glyph: r.type === 'tv' ? 'tv' : 'movie' })}</span>
    <span class="rtxt"><b>${esc(r.title)}</b><small>${esc(dot([r.type === 'tv' ? 'Show' : 'Movie', r.requested_at ? new Date(r.requested_at).toLocaleDateString([], { month: 'short', day: 'numeric' }) : '']))}</small></span>
    ${statusChip(r.status)}</a></li>`).join('')}</ul>`;
}

/* ---------------------------------------------------------- play on TV -- */
// Server side: src/tv-play.ts. The tab shows these only when GET /tv says
// `enabled` (a casa with no TV configured, and the reviewer demo, never do).

/** The detail-page button. */
export const tvButton = (id) =>
  `<button type="button" class="mv-alt mv-tv" data-tv="${esc(id)}">${svg('tv')}Play on TV</button>`;

/** A Continue Watching card with a TV button beside it (a button cannot sit inside the card's link). */
export const tvWideCard = (it) => `<div class="mv-cw">${wideCard(it)}<button type="button" class="mv-tvchip" data-tv="${esc(it.id)}"
  aria-label="Play ${esc(it.series_name || it.name)} on TV" title="Play on TV">${svg('tv')}</button></div>`;

const TV_STEPS = [
  ['preparing', 'Getting the TV box ready'],
  ['tv_on', 'Turning on the TV'],
  ['starting_jellyfin', 'Starting Jellyfin'],
  ['sending', 'Sending'],
];

/** The POST /tv/play body. */
export const tvPlayBody = (id, fromStart = false) => (fromStart ? { item_id: id, from_start: true } : { item_id: id });

/**
 * The bottom sheet: progress while a job runs, the reason when it failed, the
 * mini remote once something plays. `job` and `status` are server shapes
 * (docs/movies-tv-api.md "Play on TV"); `err` is a normalised fetch error.
 */
export function tvSheetHtml({ job = null, status = null, err = null, name = 'Living Room TV' } = {}) {
  const head = (title, sub = '') => `<header class="mvtv-h"><div><b>${esc(title)}</b>${sub ? `<small>${esc(sub)}</small>` : ''}</div>
    <button type="button" class="mvtv-x" data-tvx="1" aria-label="Close">${svg('close')}</button></header>`;
  if (err) return head(name) + errorHtml(err, { retry: false });
  if (job && job.state === 'failed') {
    return head(job.error?.code === 'busy' ? 'The TV box is busy' : "Couldn't play on the TV", job.item_name)
      + `<div class="mv-err" role="alert"><p>${esc(job.message)}</p></div>
      <div class="mv-acts"><button type="button" class="mv-alt" data-tvretry="1">Try again</button></div>`;
  }
  if (job && job.state === 'running') {
    const at = TV_STEPS.findIndex(([k]) => k === job.step);
    return head(`Playing on ${name}…`, job.item_name)
      + `<ol class="mvtv-steps">${TV_STEPS.map(([k, label], i) =>
        `<li class="${i < at ? 'done' : i === at ? 'now' : ''}">${esc(i === at ? job.message : label)}</li>`).join('')}</ol>
      <p class="mvtv-fine">This takes about half a minute. You can lock the phone; it carries on.</p>`;
  }
  const s = status?.session;
  const np = s?.now_playing;
  const warn = (job?.warnings || []).map((w) => `<p class="mv-note">${esc(w)}</p>`).join('');
  const note = status?.note ? `<p class="mvtv-fine">${esc(status.note)}</p>` : '';
  if (!s) {
    return head(name) + warn + `<p class="mv-empty">Jellyfin isn't open on the TV.</p>
      <div class="mv-acts"><button type="button" class="mv-alt" data-tvhome="1">${svg('home')}TV box home</button></div>`;
  }
  const title = np ? (np.series_name ? `${np.series_name} · ${np.name}` : np.name) : 'Nothing playing';
  const pos = s.position_sec != null && np?.runtime_sec ? `${clock(s.position_sec)} / ${clock(np.runtime_sec)}` : '';
  const bar = s.position_sec != null && np?.runtime_sec
    ? `<i class="mvtv-bar" style="--p:${Math.min(100, (100 * s.position_sec) / np.runtime_sec).toFixed(1)}%"></i>` : '';
  return head(np ? `Playing on ${name}` : name, title) + warn
    + (np ? `${bar}<p class="mvtv-pos">${esc(pos)}${s.paused ? ' · Paused' : ''}</p>
    <div class="mvtv-remote">
      <button type="button" data-tvc="seek" data-s="-30" aria-label="Back 30 seconds">−30</button>
      <button type="button" class="big" data-tvc="playpause" aria-label="${s.paused ? 'Play' : 'Pause'}">${svg(s.paused ? 'play_arrow' : 'pause')}</button>
      <button type="button" data-tvc="seek" data-s="30" aria-label="Forward 30 seconds">+30</button>
    </div>
    <div class="mvtv-row">
      ${s.can_volume ? `<button type="button" data-tvc="volume_down" aria-label="Volume down">Vol −</button>
      <button type="button" data-tvc="volume_up" aria-label="Volume up">Vol +</button>` : ''}
      <button type="button" data-tvc="next" aria-label="Next">${svg('skip_next')}</button>
      <button type="button" data-tvc="stop" aria-label="Stop">${svg('stop')}</button>
    </div>` : '<p class="mv-empty">Jellyfin is open on the TV.</p>')
    + `<div class="mv-acts"><button type="button" class="mv-alt" data-tvhome="1">${svg('power_settings_new')}Done watching</button></div>` + note;
}
