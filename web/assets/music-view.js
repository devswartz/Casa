/*
 * Media -> Music (#music): one thing playing, in the ROOMS you choose.
 * Design: docs/music-rooms.md. Server: src/music-rooms.ts via /api/v1/music
 * (rooms, floors, now playing) and src/spotify-routes.ts (search, playlists,
 * recent, liked, link).
 *
 *   Now playing   this person's Spotify, wherever it plays (started here, on a
 *                 phone, by voice): art, title, seek, shuffle/prev/play/next/
 *                 repeat, and Change music (search, playlists, recent, liked).
 *   Where         rooms by floor as big toggles, each with its own volume;
 *                 Everywhere / floor chips, All off, and one volume for all.
 *                 Turning a room on joins the music; "Only here" moves it.
 *
 * Rooms and floors only: the page never names a speaker, group or Spotify
 * device (the server never sends one). Each person links THEIR OWN Spotify.
 *
 * FAILS VISIBLY: Spotify not set up / not linked / not answering, Home
 * Assistant unreachable, a room that cannot play: each shows casa's plain
 * reason where the control would be.
 *
 * The *Html helpers are pure (no DOM, no fetch) so tests run them in Node.
 */
import { esc } from './parts.js?v=130';
import { svg } from './icons.js?v=130';
import { createBrowse } from './music-browse.js?v=130';

const KINDS = [['tracks', 'Songs'], ['albums', 'Albums'], ['artists', 'Artists'], ['playlists', 'Playlists']];
export const TABS = [['search', 'Search'], ['playlists', 'Playlists'], ['recent', 'Recent'], ['liked', 'Liked']];
const POLL_MS = 3000;
const AGAIN_MS = 1500;

/** A casa error body → its plain reason. */
export function reasonOf(data, status) {
  if (data && typeof data.reason === 'string' && data.reason) return data.reason;
  if (data && typeof data.error === 'string' && data.error !== 'not_found') return data.error;
  return status === 404 ? 'Music is not available to you on this casa.' : `casa answered HTTP ${status}`;
}

export const fmtTime = (ms) => {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '';
  const s = Math.floor(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

/* ------------------------------------------------------------------ volume */

/** An Echo moves in steps of 10 %: a reading closer than this to what was asked is the speaker agreeing. */
export const VOLUME_STEP = 10;

/**
 * The All rooms slider shows the LOUDEST room playing; moving it scales every
 * room by the same factor, so their balance stays (src/music-rooms.ts
 * masterScale). The server sends each room's `balance` (0..1, 1 = loudest).
 */
export const masterOf = (st) => {
  const v = (st?.rooms || []).filter((r) => r.on && typeof r.volume === 'number').map((r) => r.volume);
  return v.length ? Math.round(Math.max(...v)) : null;
};

/** Each room playing → its balance (from the server, else from the levels shown). */
export function balancesOf(st) {
  const on = (st?.rooms || []).filter((r) => r.on && typeof r.volume === 'number');
  const top = Math.max(0, ...on.map((r) => r.volume));
  return Object.fromEntries(on.map((r) => [r.id, typeof r.balance === 'number' ? r.balance : top > 0 ? r.volume / top : 1]));
}

/** Where a room goes when All rooms is at `master`: its balance times it, 0..100. */
export const scaled = (balance, master) => Math.round(Math.min(100, Math.max(0, balance * master)));

/**
 * What the sliders show: the state, with each slider the person moved kept at
 * THEIR value until the speaker agrees (within VOLUME_STEP) or `until` passes.
 * `pend` maps a room id, or '*' for All rooms, to { value, until, live, base? }:
 * `live` while the finger is down or the newest request is unanswered (never
 * settled then); `base` the rooms' balances when an All rooms drag began (its preview).
 * Pure: answers { st, master, settled: [keys the server now agrees on or that timed out] }.
 */
export function volumeView(st, pend, now = Date.now()) {
  if (!st?.rooms || !pend?.size) return { st, master: masterOf(st), settled: [] };
  const settled = [];
  const keep = (k, server) => {
    const p = pend.get(k);
    if (!p) return false;
    if (p.live) return true;
    if (now >= p.until || (typeof server === 'number' && Math.abs(server - p.value) < VOLUME_STEP)) { settled.push(k); return false; }
    return true;
  };
  const rooms = st.rooms.map((r) => ({ ...r }));
  const out = { ...st, rooms };
  const m = pend.get('*');
  const masterKept = m && keep('*', masterOf(st));
  if (masterKept && m.base) {
    for (const r of rooms) if (r.on && typeof r.volume === 'number' && !pend.has(r.id) && typeof m.base[r.id] === 'number') r.volume = scaled(m.base[r.id], m.value);
  }
  for (const r of rooms) if (typeof r.volume === 'number' && keep(r.id, r.volume)) r.volume = pend.get(r.id).value;
  return { st: out, master: masterKept ? m.value : masterOf(out), settled };
}

/** A line of plain words; `detail` (what was tried, which room, whose Spotify, who asked) small under it. */
const note = (text, bad = true, detail = '') => `<p class="mu-note${bad ? ' bad' : ''}" role="${bad ? 'alert' : 'status'}">${esc(text)}${detail ? `<small class="mu-detail">${esc(detail)}</small>` : ''}</p>`;
/** What the server says went wrong after a change was accepted (GET /state `problem`). */
export const problemHtml = (st) => (st?.problem?.reason ? note(st.problem.reason, true, st.problem.detail) : '');
const cover = (url, glyph = 'music_note', cls = '') => `<span class="mu-art${cls ? ` ${cls}` : ''}">${url ? `<img loading="lazy" decoding="async" alt="" src="${esc(url)}">` : svg(glyph)}</span>`;
/** Shuffle and repeat are not in the shared glyph table: drawn here, same currentColor rules. */
const GLYPH = {
  shuffle: '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M16 4h4v4M4 20 20 4M20 16v4h-4M15 15l5 5M4 4l5 5"/></svg>',
  repeat: '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 2l4 4-4 4"/><path d="M3 11V9a3 3 0 0 1 3-3h15M7 22l-4-4 4-4"/><path d="M21 13v2a3 3 0 0 1-3 3H3"/></svg>',
  volume: '<svg viewBox="0 0 24 24" aria-hidden="true" fill="currentColor"><path d="M4 9v6h4l5 4V5L8 9H4z"/><path d="M16 8.5a5 5 0 0 1 0 7" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',
};

/** The link card: not set up, not linked, or linked (with who and whether Premium). */
export function accountHtml(st) {
  if (!st) return '';
  if (!st.configured) return `<div class="mu-card">${note(st.reason || 'Spotify is not set up on this casa yet.')}</div>`;
  if (!st.linked) {
    return `<div class="mu-card"><p>${esc(st.reason || 'Your Spotify is not linked yet.')} Link your own Spotify account to play it in your rooms.</p>
      <button type="button" class="mu-btn" data-link>${svg('music_note')}<span>Link Spotify</span></button></div>`;
  }
  const a = st.account || {};
  return `<div class="mu-card mu-acct"><span>Spotify: <b>${esc(a.display_name || 'linked')}</b>${a.premium === false ? ' (not Premium)' : ''}</span>
    <button type="button" class="mu-btn ghost" data-unlink>Unlink</button>
    ${st.reason ? note(st.reason) : ''}</div>`;
}

/* ------------------------------------------------------------------ now playing */

/** Where the Change music sheet plays: the rooms on now, else the picked ones. */
export function targetOf(st, pick) {
  const on = st?.now?.rooms || [];
  return on.length ? on : [...(pick || [])];
}

/** Room ids in words, as the server says them: "Everywhere", a floor, or names. */
export function labelOf(st, ids) {
  if (!st || !ids.length) return '';
  const set = new Set(ids);
  const same = (l) => l.length === set.size && l.every((x) => set.has(x));
  const chip = (st.chips || []).find((c) => same(c.rooms));
  if (chip) return chip.name;
  const names = ids.map((id) => st.rooms.find((r) => r.id === id)?.name || id);
  if (names.length === 1) return names[0];
  if (names.length > 3) return `${names[0]} and ${names.length - 1} more rooms`;
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

/**
 * The Now Playing card. `st` is GET /state (or null while loading); `pick` the
 * rooms chosen while nothing plays; `progress` the interpolated position.
 */
export function nowHtml(st, pick = [], progress = null) {
  if (!st) return `<div class="mu-card mu-now"><p class="mu-dim">Asking Spotify what's playing…</p></div>`;
  const sp = st.spotify || {};
  if (!sp.configured) return accountHtml(sp);
  // One speaker pipe: whoever is signed in sees and controls what the rooms play.
  // Only picking new music needs your own Spotify (browsing is yours).
  const change = (label, cls = 'mu-btn ghost') => sp.linked
    ? `<button type="button" class="${cls} mu-change" data-change>${svg('search')}<span>${label}</span></button>`
    : `<p class="mu-dim mu-linkline">Link your Spotify to pick music. You can still control what plays.</p>
      <button type="button" class="${cls} mu-change" data-link>${svg('music_note')}<span>Link Spotify</span></button>`;
  const n = st.now;
  if (!n) {
    const where = labelOf(st, [...pick]);
    // The server gives another reason only when it could not see what plays: then "Nothing playing" would be a guess.
    const blind = st.idle_reason && st.idle_reason !== 'Nothing playing. Pick music and rooms.' ? st.idle_reason : null;
    return `<div class="mu-card mu-now mu-idle">
      <div class="mu-np">${cover(null, 'music_note', 'big')}<div><b>${blind ? "Can't see what's playing" : 'Nothing playing'}</b><span>${esc(blind || 'Pick music and rooms.')}</span></div></div>
      ${change(where ? `Pick music for ${esc(where)}` : 'Pick music', 'mu-btn')}</div>`;
  }
  const dis = new Set(n.disallows || []);
  const pos = typeof progress === 'number' ? progress : n.progress_ms;
  const dur = n.duration_ms;
  const seek = typeof dur === 'number' && dur > 0
    ? `<div class="mu-seek"><input type="range" min="0" max="${dur}" step="1000" value="${Math.min(dur, Math.max(0, pos || 0))}" data-seek aria-label="Position"${dis.has('seeking') ? ' disabled' : ''}>
        <div class="mu-times"><span data-pos>${fmtTime(pos || 0)}</span><span>${fmtTime(dur)}</span></div></div>` : '';
  const rep = n.repeat === 'track' ? 'track' : n.repeat === 'context' ? 'context' : 'off';
  return `<div class="mu-card mu-now${n.playing ? ' live' : ''}">
    <div class="mu-np">${cover(n.art, 'music_note', 'big')}<div>
      <b>${esc(n.title || 'Something')}</b><span>${esc([n.artist, n.album].filter(Boolean).join(' · '))}</span>
      <em class="mu-where${n.rooms?.length ? ' on' : ''}">${n.rooms?.length ? svg('speaker') : ''}${esc(n.playing || !n.rooms?.length ? n.label : `Paused · ${n.label}`)}</em>
      ${st.started_by ? `<small class="mu-by">Started by ${esc(st.started_by)}</small>` : ''}</div></div>
    ${seek}
    <div class="mu-ctl">
      <button type="button" class="mu-sm${n.shuffle ? ' on' : ''}" data-shuffle="${n.shuffle ? 'off' : 'on'}" aria-label="Shuffle" aria-pressed="${n.shuffle}"${dis.has('toggling_shuffle') ? ' disabled' : ''}>${GLYPH.shuffle}</button>
      <button type="button" data-player="previous" aria-label="Previous"${dis.has('skipping_prev') ? ' disabled' : ''}>${svg('skip_previous')}</button>
      <button type="button" class="mu-pp" data-player="${n.playing ? 'pause' : 'resume'}" aria-label="${n.playing ? 'Pause' : 'Play'}">${svg(n.playing ? 'pause' : 'play_arrow')}</button>
      <button type="button" data-player="next" aria-label="Next"${dis.has('skipping_next') ? ' disabled' : ''}>${svg('skip_next')}</button>
      <button type="button" class="mu-sm${rep !== 'off' ? ' on' : ''}" data-repeat="${rep === 'off' ? 'context' : rep === 'context' ? 'track' : 'off'}" aria-label="Repeat${rep === 'track' ? ' one' : rep === 'context' ? ' all' : ''}" aria-pressed="${rep !== 'off'}">${GLYPH.repeat}${rep === 'track' ? '<i>1</i>' : ''}</button>
    </div>
    ${change('Change music')}</div>`;
}

/* ------------------------------------------------------------------ where */

const STATUS_LINE = { playing: 'Playing', paused: 'Paused', off: 'Off', unavailable: 'Offline' };

/** A volume slider; --p paints the filled part of the track (kept current while it moves). */
const rangeHtml = (v, attrs) => `<input type="range" min="0" max="100" step="1" value="${v}" style="--p:${v}%" ${attrs}>`;

/** One room: a big toggle, what it is doing, its own volume. */
export function tileHtml(r, ctx) {
  const { live, pick, busy, edit } = ctx;
  const picked = !live && pick.has(r.id);
  const on = r.on || picked;
  const line = r.status === 'other'
    ? (r.other?.title ? `Also playing: ${r.other.title}` : 'Something else is playing')
    : r.note && r.status !== 'unavailable' ? r.note
    : picked ? 'Will play here' : STATUS_LINE[r.status] || 'Off';
  const dead = r.status === 'unavailable' || (!r.can_play && !r.on && r.status !== 'other');
  const vol = typeof r.volume === 'number' ? Math.round(r.volume) : null;
  const only = live && r.can_play && !(r.on && ctx.onCount === 1);
  const cls = ['mu-room', on ? 'on' : '', r.status === 'other' ? 'other' : '', dead ? 'dead' : '', busy.has(r.id) ? 'busy' : '', r.hidden ? 'hid' : ''].filter(Boolean).join(' ');
  if (edit) {
    return `<div class="${cls}"><div class="mu-rtop"><span class="mu-rname"><b>${esc(r.name)}</b><em>${r.hidden ? 'Hidden' : 'Shown'}</em></span></div>
      <button type="button" class="mu-btn ghost mu-hide" data-hide="${esc(r.id)}" data-to="${r.hidden ? 'show' : 'hide'}">${r.hidden ? 'Show' : 'Hide'}</button></div>`;
  }
  // Three separate targets: the room on/off (name row), Only/Move beside it, and a full-width slider row of its own.
  return `<div class="${cls}">
    <div class="mu-rhead"><button type="button" class="mu-rtop" data-room="${esc(r.id)}" aria-pressed="${on}"${dead ? ' disabled' : ''}>
      <span class="mu-dot" aria-hidden="true">${svg(r.status === 'other' ? 'music_note' : 'speaker')}</span>
      <span class="mu-rname"><b>${esc(r.name)}</b><em>${esc(line)}</em></span></button>
    ${only ? `<button type="button" class="mu-only" data-only="${esc(r.id)}" aria-label="Play only in ${esc(r.name)}">${r.on ? 'Only here' : 'Move here'}</button>` : ''}</div>
    <div class="mu-rbot">${vol === null ? '<span class="mu-dim">No volume</span>' : `${rangeHtml(vol, `data-rvol="${esc(r.id)}" aria-label="${esc(r.name)} volume"${dead ? ' disabled' : ''}`)}<output>${vol}</output>`}</div>
    ${r.volume_note ? `<p class="mu-vnote" role="alert">${esc(r.volume_note)}</p>` : ''}</div>`;
}

/**
 * The Where panel: chips, one volume for every room on, then each floor's
 * rooms. `pick` (a Set) is the rooms chosen while nothing plays.
 */
export function whereHtml(st, { pick = new Set(), busy = new Set(), edit = false, master: mv = null } = {}) {
  if (!st) return '<p class="mu-dim">Finding the rooms…</p>';
  const live = Boolean(st.now);
  const on = new Set((st.rooms || []).filter((r) => r.on).map((r) => r.id));
  const sel = live ? on : pick;
  const reason = st.rooms_reason ? note(st.rooms_reason) : '';
  if (!st.rooms?.length) return reason || note('casa found no rooms with a speaker in Home Assistant.');
  const same = (l) => l.length === sel.size && l.every((x) => sel.has(x));
  const chips = `<div class="mu-chips" role="group" aria-label="Quick rooms">
    ${(st.chips || []).map((c) => `<button type="button" class="mu-chip${sel.size && same(c.rooms) ? ' on' : ''}" data-chip="${esc(c.id)}" aria-pressed="${sel.size > 0 && same(c.rooms)}">${esc(c.name)}</button>`).join('')}
    ${sel.size ? `<button type="button" class="mu-chip off" data-alloff>${live ? 'All off' : 'Clear'}</button>` : ''}</div>`;
  const onVols = (st.rooms || []).filter((r) => r.on && typeof r.volume === 'number');
  const mval = typeof mv === 'number' ? Math.round(mv) : masterOf(st);
  const master = live && onVols.length > 1
    ? `<label class="mu-master">${GLYPH.volume}<span>All rooms</span>${rangeHtml(mval, 'data-master aria-label="Volume in every room playing"')}<output>${mval}</output></label>` : '';
  const ctx = { live, pick, busy, edit, onCount: on.size };
  const byId = new Map(st.rooms.map((r) => [r.id, r]));
  const shown = new Set();
  const floors = (st.floors || []).map((f) => {
    const rooms = f.rooms.map((id) => byId.get(id)).filter(Boolean);
    rooms.forEach((r) => shown.add(r.id));
    return `<section class="mu-floor"><h4>${esc(f.name)}</h4><div class="mu-grid">${rooms.map((r) => tileHtml(r, ctx)).join('')}</div></section>`;
  }).join('');
  const hidden = st.rooms.filter((r) => !shown.has(r.id));
  const quiet = st.via?.kind === 'group_quiet' && st.via.quiet?.length
    ? `<p class="mu-dim mu-quiet">${esc(labelOf(st, st.via.quiet))} ${st.via.quiet.length === 1 ? 'is' : 'are'} kept silent so the music stays in sync. Asking Alexa there will answer quietly until the music stops.</p>` : '';
  const editRows = edit && hidden.length ? `<section class="mu-floor"><h4>Hidden</h4><div class="mu-grid">${hidden.map((r) => tileHtml(r, ctx)).join('')}</div></section>` : '';
  return `${reason}${edit ? '' : chips}${edit ? '' : master}${floors}${editRows}${quiet}
    <button type="button" class="mu-btn ghost mu-edit" data-edit>${edit ? 'Done' : hidden.length ? `Edit rooms (${hidden.length} hidden)` : 'Edit rooms'}</button>`;
}

/* ------------------------------------------------------------------ change music */

/** One row of results or a list. Tracks play alone; the rest play as a whole. */
function itemRow(x) {
  const play = x.kind === 'track' || x.kind === 'episode' ? `data-track="${esc(x.uri)}"` : `data-ctx="${esc(x.uri)}"`;
  return `<button type="button" class="mu-item" ${play}>${cover(x.image, 'music_note')}<span><b>${esc(x.name)}</b><em>${esc(x.subtitle || '')}</em></span>${svg('play_arrow')}</button>`;
}

/** Search results. `r` is GET /search, or { error }. */
export function resultsHtml(r) {
  if (!r) return '';
  if (r.error) return note(r.error);
  const parts = KINDS.filter(([k]) => r[k]?.length).map(([k, label]) => `<h4>${label}</h4><div class="mu-list">${r[k].map(itemRow).join('')}</div>`);
  return parts.length ? parts.join('') : note(r.reason || 'Spotify found nothing.', false);
}

export function playlistsHtml(p) {
  if (!p) return `<p class="mu-dim">Reading your playlists…</p>`;
  if (p.error) return note(p.error);
  return p.playlists?.length ? `<div class="mu-list">${p.playlists.map(itemRow).join('')}</div>` : note(p.reason || 'No playlists.', false);
}

/** Recent or Liked: GET /spotify/recent|liked ({items, reason}) or { error }. */
export function itemsHtml(p, what) {
  if (!p) return `<p class="mu-dim">Reading ${what}…</p>`;
  if (p.error) return note(p.error);
  return p.items?.length ? `<div class="mu-list">${p.items.map(itemRow).join('')}</div>` : note(p.reason || 'Nothing here.', false);
}

/**
 * The Change music sheet: where it will play (room chips you can change), then
 * Search / Playlists / Recent / Liked. `sh` = { tab, q, res, busy, lists, rooms:Set }.
 */
export function sheetHtml(st, sh) {
  if (!sh) return '';
  const rooms = (st?.rooms || []).filter((r) => !r.hidden && (r.can_play || r.on));
  const picker = `<div class="mu-chips mu-to" role="group" aria-label="Play in">
    ${rooms.map((r) => `<button type="button" class="mu-chip${sh.rooms.has(r.id) ? ' on' : ''}" data-to="${esc(r.id)}" aria-pressed="${sh.rooms.has(r.id)}">${esc(r.name)}</button>`).join('')}</div>`;
  const label = labelOf(st, [...sh.rooms]);
  let body = '';
  if (sh.tab === 'search') {
    body = `<form class="mu-search" data-search><input id="mu-q" type="search" placeholder="Songs, albums, artists, playlists" value="${esc(sh.q || '')}" autocomplete="off" enterkeyhint="search"><button type="submit" class="mu-btn" aria-label="Search">${svg('search')}</button></form>
      ${sh.busy ? '<p class="mu-dim">Searching…</p>' : sh.res ? resultsHtml(sh.res) : '<p class="mu-dim">Search Spotify, or pick from your playlists, recent or liked songs.</p>'}`;
  } else if (sh.tab === 'playlists') body = playlistsHtml(sh.lists.playlists);
  else if (sh.tab === 'recent') body = itemsHtml(sh.lists.recent, 'what you played recently');
  else body = itemsHtml(sh.lists.liked, 'your Liked Songs');
  return `<div class="mu-sheet" role="dialog" aria-modal="true" aria-label="Change music"><div class="mu-scrim" data-close></div>
    <div class="mu-panel">
      <div class="mu-shd"><b>${sh.rooms.size ? `Play in ${esc(label)}` : 'Pick rooms to play in'}</b><button type="button" class="mu-x" data-close aria-label="Close">${svg('close')}</button></div>
      ${picker}
      ${sh.err ? note(sh.err) : ''}
      <div class="mu-tabs" role="tablist">${TABS.map(([k, l]) => `<button type="button" role="tab" class="mu-tab${sh.tab === k ? ' on' : ''}" data-tab="${k}" aria-selected="${sh.tab === k}">${l}</button>`).join('')}</div>
      <div class="mu-body">${body}</div></div></div>`;
}

/* ------------------------------------------------------------------ the page */

export function createMusic({ host, api, go, confirm: ask, timing = {} }) {
  const S = { on: false, st: null, err: null, note: null, pick: new Set(), busy: new Set(), edit: false, sheet: null, at: 0, drag: 0, lists: {}, dirty: false };
  /** Volume sends while sliding (ms apart), how long a let-go value outranks the speaker, a lost release. */
  const T = { throttle: 500, pending: 6000, stuck: 5000, poll: POLL_MS, again: AGAIN_MS, ...timing };
  let timer = null, ticker = null;
  /**
   * One per volume slider ('*' = All rooms): { drag, value, sent, seq, last, timer, input }.
   * `pend` (key → volumeView's pending) is what the sliders show until the speaker agrees.
   */
  const vol = new Map();
  const pend = new Map();
  const ctlOf = (k) => { if (!vol.has(k)) vol.set(k, { drag: false, value: null, sent: null, seq: 0, live: 0, last: 0, timer: null, input: 0 }); return vol.get(k); };
  /** A finger is on a slider (volume or seek): nothing repaints under it. */
  const dragging = () => S.seeking || [...vol.values()].some((c) => c.drag);
  const volBusy = () => dragging() || [...vol.values()].some((c) => c.timer || c.live);
  const el = () => host();
  void go;
  /* Change music: the Spotify-style browse sheet (music-browse.js). */
  const browse = createBrowse({ host: () => el(), call: (p, o) => call(p, o), state: () => S.st, target: () => targetOf(S.st, S.pick), took: (st) => { if (st?.rooms) take(st); paint(); }, tell: (text, detail) => say(text, true, detail), labelOf });

  async function call(path, opts = {}) {
    let r;
    try { r = await api(path, opts); } catch (e) { throw new Error(`Casa can't be reached (${e?.message || e}).`); }
    let data = null;
    try { data = await r.json(); } catch { /* not JSON */ }
    if (!r.ok) { const err = new Error(reasonOf(data, r.status)); err.status = r.status; err.code = data?.error; err.detail = data?.detail || ''; err.data = data; throw err; }
    return data;
  }
  const send = (method, path, body) => call(path, { method, body: JSON.stringify(body ?? {}) });
  const M = '/api/v1/music';

  function frame() {
    const h = el();
    if (!h) return null;
    if (!h.querySelector('[data-mu-main]')) h.innerHTML = '<div data-mu-main></div><div data-mu-sheet></div>';
    return h;
  }

  const progress = () => {
    const n = S.st?.now;
    if (!n || typeof n.progress_ms !== 'number') return null;
    const p = n.progress_ms + (n.playing ? Date.now() - S.at : 0);
    return typeof n.duration_ms === 'number' ? Math.min(p, n.duration_ms) : p;
  };

  function paint() {
    const h = frame();
    if (!h || !S.on) return;
    if (dragging()) { S.dirty = true; return; } // never re-render the slider under the finger
    S.dirty = false;
    const main = h.querySelector('[data-mu-main]');
    const sp = S.st?.spotify;
    const v = volumeView(S.st, pend);
    for (const k of v.settled) pend.delete(k);
    const focus = document.activeElement?.matches?.('[data-rvol],[data-master]') ? sliderSel(document.activeElement) : null;
    const linked = sp?.configured && sp?.linked;
    main.innerHTML = `<div class="dhd"><h2>Music</h2><button type="button" class="mu-btn ghost mu-refresh" data-refresh aria-label="Refresh">${svg('replay')}</button></div>
      ${S.note ? note(S.note.text, S.note.bad, S.note.detail) : ''}
      ${S.err && S.st ? note(`What you see here may be old. ${S.err}`) : ''}
      ${problemHtml(S.st)}
      ${S.err && !S.st ? `<div class="mu-card">${note(S.err)}</div>` : nowHtml(S.st, S.pick, progress())}
      ${S.st && (linked || S.st.rooms?.length) ? `<h3>Where</h3>${whereHtml(v.st, { pick: S.pick, busy: S.busy, edit: S.edit, master: v.master })}` : ''}
      ${linked ? `<div class="mu-foot">${accountHtml(sp)}${sp.missing_scopes?.length ? note('Parts of Change music need more Spotify permission: Unlink, then Link Spotify again.', false) : ''}</div>` : ''}`;
    browse.fresh();
    if (focus) main.querySelector(focus)?.focus?.({ preventScroll: true });
    // A kept value expires on its own: look again then, so the slider takes the speaker's word.
    clearTimeout(S.expire);
    const next = Math.min(...[...pend.values()].filter((p) => !p.live).map((p) => p.until));
    if (Number.isFinite(next)) S.expire = setTimeout(paint, Math.max(0, next - Date.now()) + 20);
  }
  const keyOf = (t) => t?.getAttribute?.('data-rvol') ?? (t?.hasAttribute?.('data-master') ? '*' : null);
  const sliderSel = (t) => { const k = keyOf(t); return k === '*' ? '[data-master]' : `[data-rvol="${globalThis.CSS?.escape ? CSS.escape(k) : k}"]`; };

  function paintSheet() {
    const h = frame();
    if (!h) return;
    const box = h.querySelector('[data-mu-sheet]');
    const focus = document.activeElement?.id === 'mu-q';
    const scroll = box.querySelector('.mu-body')?.scrollTop || 0;
    box.innerHTML = S.on ? sheetHtml(S.st, S.sheet) : '';
    const b = box.querySelector('.mu-body');
    if (b) b.scrollTop = scroll;
    if (focus) { const i = box.querySelector('#mu-q'); i?.focus(); i?.setSelectionRange?.(i.value.length, i.value.length); }
  }

  function take(st) {
    S.st = st; S.at = Date.now(); S.err = null; S.took = (S.took || 0) + 1;
    if (st?.now) S.pick.clear();
  }
  /** Read the state. An answer overtaken by a newer one (a change, another read) is dropped, not shown. */
  async function load(fresh = false) {
    const took = S.took;
    try {
      const st = await call(`${M}/state${fresh ? '?fresh=1' : ''}`);
      if (S.took === took) take(st);
    } catch (e) { if (S.took === took) S.err = e.message; }
    paint();
  }

  const say = (text, bad = true, detail = '') => { S.note = text ? { text, bad, detail } : null; paint(); };
  /** Run a change; the answer IS the new state. `ids` show as busy meanwhile. */
  async function act(fn, ids = [], slow = null) {
    S.note = slow ? { text: slow, bad: false } : null;
    ids.forEach((i) => S.busy.add(i));
    paint();
    try { const st = await fn(); if (st?.rooms) take(st); S.note = st?.note ? { text: st.note, bad: false } : null; }
    catch (e) { S.note = { text: e.message, bad: true, detail: e.detail }; }
    finally { ids.forEach((i) => S.busy.delete(i)); }
    paint();
    if (S.sheet) paintSheet();
    // Spotify reports a skip or a move a moment late: look again once it has caught up.
    clearTimeout(S.again);
    S.again = setTimeout(async () => {
      if (S.on && !S.busy.size && !volBusy()) await load(true);
    }, T.again);
  }

  const roomsOn = () => (S.st?.rooms || []).filter((r) => r.on).map((r) => r.id);
  const name = (id) => S.st?.rooms?.find((r) => r.id === id)?.name || 'that room';

  function toggleRoom(id) {
    const r = S.st?.rooms?.find((x) => x.id === id);
    if (!r) return;
    if (!S.st.now) { // nothing playing: choose where the next music goes
      if (S.pick.has(id)) S.pick.delete(id); else S.pick.add(id);
      return paint();
    }
    if (r.on || r.status === 'other') return void act(() => send('PUT', `${M}/rooms/${encodeURIComponent(id)}/off`), [id]);
    return void act(() => send('PUT', `${M}/rooms/${encodeURIComponent(id)}/on`), [id], `Starting the music in ${r.name}…`);
  }

  function setRooms(ids, words) {
    if (!S.st?.now) { S.pick = new Set(ids); return paint(); }
    const busy = [...new Set([...ids, ...roomsOn()])];
    return void act(() => send('PUT', `${M}/rooms`, { rooms: ids }), busy, ids.length ? `Moving the music to ${words}…` : null);
  }

  /* ---- the Change music sheet */
  async function loadList(tab) {
    const url = tab === 'playlists' ? '/api/v1/spotify/playlists' : `/api/v1/spotify/${tab}`;
    try { S.sheet.lists[tab] = await call(url); } catch (e) { S.sheet.lists[tab] = { error: e.message }; }
    if (S.sheet) paintSheet();
  }
  function openSheet() {
    const tgt = targetOf(S.st, S.pick);
    S.sheet = { tab: 'playlists', q: '', res: null, busy: false, err: null, rooms: new Set(tgt), lists: S.lists };
    paintSheet();
    if (!S.lists.playlists || S.lists.playlists.error) loadList('playlists');
  }
  function closeSheet() { S.sheet = null; paintSheet(); }
  function playFromSheet(body) {
    const sh = S.sheet;
    if (!sh.rooms.size) { sh.err = 'Pick one or more rooms first.'; return paintSheet(); }
    const rooms = [...sh.rooms];
    const where = labelOf(S.st, rooms);
    closeSheet();
    act(() => send('PUT', `${M}/play`, { ...body, rooms }), rooms, `Starting in ${where}…`);
  }

  function onClick(ev) {
    const t = ev.target.closest('button,[data-close]');
    if (!t || !el()?.contains(t)) return;
    const d = t.dataset;
    if (d.close !== undefined) return closeSheet();
    if (t.hasAttribute('data-refresh')) return void load(true);
    if (t.hasAttribute('data-link')) return void call('/api/v1/spotify/link', { method: 'POST', body: '{}' }).then((r) => { location.href = r.url; }, (e) => say(e.message, true, e.detail));
    if (t.hasAttribute('data-unlink')) {
      return void Promise.resolve(ask('Unlink your Spotify from Casa? You can link it again any time.', 'Unlink')).then((yes) => yes
        && call('/api/v1/spotify/link', { method: 'DELETE' }).then(() => { S.lists = {}; load(true); }, (e) => say(e.message, true, e.detail)));
    }
    if (t.hasAttribute('data-change')) return browse.open();
    if (d.player) return void act(() => send('PUT', `${M}/player/${d.player}`), [], d.player === 'resume' && !S.st?.now?.rooms?.length ? 'Starting…' : null);
    if (d.shuffle) return void act(() => send('PUT', `${M}/player/shuffle`, { on: d.shuffle === 'on' }));
    if (d.repeat) return void act(() => send('PUT', `${M}/player/repeat`, { mode: d.repeat }));
    if (d.room) return toggleRoom(d.room);
    if (d.only) return void act(() => send('PUT', `${M}/rooms/${encodeURIComponent(d.only)}/only`), [...new Set([d.only, ...roomsOn()])], `Moving the music to ${name(d.only)}…`);
    if (d.chip) { const c = S.st?.chips?.find((x) => x.id === d.chip); return c ? setRooms(c.rooms, c.name) : undefined; }
    if (t.hasAttribute('data-alloff')) return setRooms([], '');
    if (t.hasAttribute('data-edit')) { S.edit = !S.edit; return paint(); }
    if (d.hide) return void act(() => send('PUT', `${M}/rooms/${encodeURIComponent(d.hide)}/prefs`, { hidden: d.to === 'hide' }));
    if (!S.sheet) return;
    if (d.to) { if (S.sheet.rooms.has(d.to)) S.sheet.rooms.delete(d.to); else S.sheet.rooms.add(d.to); S.sheet.err = null; return paintSheet(); }
    if (d.tab) {
      S.sheet.tab = d.tab; paintSheet();
      if (d.tab !== 'search' && (!S.lists[d.tab] || S.lists[d.tab].error)) loadList(d.tab);
      if (d.tab === 'search') el()?.querySelector('#mu-q')?.focus();
      return;
    }
    if (d.track) return playFromSheet({ uris: [d.track] });
    if (d.ctx) return playFromSheet({ context_uri: d.ctx });
  }

  async function onSubmit(ev) {
    if (!ev.target.matches?.('[data-search]') || !S.sheet) return;
    ev.preventDefault();
    const sh = S.sheet;
    sh.q = ev.target.querySelector('#mu-q')?.value.trim() || '';
    if (!sh.q) return;
    sh.busy = true; paintSheet();
    try { sh.res = await call(`/api/v1/spotify/search?${new URLSearchParams({ q: sh.q })}`); } catch (e) { sh.res = { error: e.message }; }
    sh.busy = false;
    if (S.sheet === sh) { document.activeElement?.blur?.(); paintSheet(); }
  }

  /**
   * Sliders. Seek: the number moves at once, the position is sent on release.
   * Volume: the number moves at once; the level goes to the speaker at most
   * every T.throttle ms while sliding and always on release; only the newest
   * request's answer counts; after release the slider keeps the person's value
   * (pend) until the speaker agrees or T.pending passes. A failure says why and
   * the slider goes back to what the speaker really says.
   */
  function onInput(ev) {
    const t = ev.target;
    const out = t.parentElement?.querySelector('output');
    if (t.hasAttribute?.('data-seek')) {
      const p = t.parentElement?.querySelector('[data-pos]');
      if (p) p.textContent = fmtTime(Number(t.value));
      if (ev.type !== 'change') { S.drag = Date.now(); return; }
      S.drag = 0; S.seeking = false;
      return void act(() => send('PUT', `${M}/player/seek`, { position_ms: Number(t.value) }));
    }
    const key = keyOf(t);
    if (key === null) return;
    const v = Number(t.value);
    if (out) out.textContent = String(v);
    t.style?.setProperty?.('--p', `${v}%`);
    const c = ctlOf(key);
    c.value = v; c.input = Date.now();
    const p = pend.get(key);
    pend.set(key, { value: v, until: Infinity, live: true, base: key === '*' ? (c.base ?? p?.base ?? baseOf()) : undefined });
    if (key === '*') previewMaster(v);
    if (ev.type === 'change') return release(key);
    queue(key);
  }

  /** The balance an All rooms drag keeps (what the server says, at the moment the finger went down). */
  const baseOf = () => balancesOf(S.st);
  /** While the All rooms slider moves, every room's slider moves with it (no repaint under the finger). */
  function previewMaster() {
    const v = volumeView(S.st, pend).st;
    for (const r of v?.rooms || []) {
      if (!r.on || typeof r.volume !== 'number' || pend.has(r.id)) continue;
      const i = el()?.querySelector(`[data-rvol="${globalThis.CSS?.escape ? CSS.escape(r.id) : r.id}"]`);
      if (!i) continue;
      i.value = String(r.volume);
      i.style?.setProperty?.('--p', `${r.volume}%`);
      const o = i.parentElement?.querySelector('output');
      if (o) o.textContent = String(r.volume);
    }
  }

  function queue(key) {
    const c = ctlOf(key);
    if (c.timer) return; // the trailing send takes the newest value
    const wait = c.last + T.throttle - Date.now();
    if (wait <= 0) return sendVol(key);
    c.timer = setTimeout(() => { c.timer = null; sendVol(key); }, wait);
  }

  function sendVol(key) {
    const c = ctlOf(key);
    if (c.value === null) return;
    const seq = ++c.seq;
    c.live = seq; c.sent = c.value; c.last = Date.now();
    const v = c.value;
    const path = key === '*' ? `${M}/volume` : `${M}/rooms/${encodeURIComponent(key)}/volume`;
    send('PUT', path, { percent: v }).then((st) => {
      if (seq !== c.seq) return; // a newer level was sent: its answer counts, not this one
      c.live = 0;
      if (st?.rooms) take(st);
      settleLater(key);
      paint();
    }, (e) => {
      if (seq !== c.seq) return;
      c.live = 0;
      if (c.timer) { clearTimeout(c.timer); c.timer = null; }
      pend.delete(key);
      if (key === '*') for (const k of [...pend.keys()]) if (!ctlOf(k).drag && !ctlOf(k).live) pend.delete(k);
      S.note = { text: e.message, bad: true, detail: e.detail };
      paint();
      void load(); // back to what the speakers really say
    });
  }

  /** The finger is up and the newest level is answered: the person's value now waits for the speaker. */
  function settleLater(key) {
    const c = ctlOf(key);
    const p = pend.get(key);
    if (!p || c.drag || c.timer || c.live) return;
    pend.set(key, { ...p, live: false, until: Math.max((c.released || 0) + T.pending, Date.now() + 1500) });
  }

  function grab(ev) {
    const t = ev.target;
    if (t?.hasAttribute?.('data-seek')) { S.seeking = true; S.drag = Date.now(); return; }
    const key = keyOf(t);
    if (key === null || t.disabled) return;
    const c = ctlOf(key);
    c.drag = true; c.input = Date.now();
    if (key === '*') c.base = baseOf(); // the balance this drag keeps
  }
  function release(key) {
    const c = ctlOf(key);
    c.drag = false; c.released = Date.now(); c.base = null;
    if (c.timer) { clearTimeout(c.timer); c.timer = null; }
    if (c.value !== null && (c.value !== c.sent || !c.seq)) sendVol(key); // the final level, always
    else settleLater(key);
    if (S.dirty && !dragging()) paint();
  }
  /** Finger up anywhere (it may have slid off the slider), or the browser took the touch. */
  function letGo() {
    if (S.seeking) { S.seeking = false; }
    for (const [k, c] of vol) if (c.drag) release(k);
    if (S.dirty && !dragging()) paint();
  }

  function tick() {
    if (!S.on || !S.st?.now?.playing || Date.now() - S.drag < 1500) return;
    const h = el();
    const r = h?.querySelector('[data-seek]');
    const p = progress();
    if (r && p !== null && document.activeElement !== r) { r.value = String(p); const t = h.querySelector('[data-pos]'); if (t) t.textContent = fmtTime(p); }
  }

  let wired = null;
  function wire() {
    const h = el();
    if (!h || wired === h) return;
    wired = h;
    h.addEventListener('click', onClick);
    h.addEventListener('submit', onSubmit);
    h.addEventListener('input', onInput);
    h.addEventListener('change', onInput);
    for (const e of ['pointerdown', 'touchstart', 'mousedown']) h.addEventListener(e, grab, { passive: true });
    for (const e of ['pointerup', 'pointercancel', 'touchend', 'touchcancel', 'mouseup', 'blur']) globalThis.addEventListener?.(e, letGo, { passive: true });
    globalThis.addEventListener?.('keydown', (e) => { if (e.key === 'Escape' && S.sheet && S.on) closeSheet(); });
  }

  return {
    show() {
      S.on = true;
      wire();
      load();
      clearInterval(timer); clearInterval(ticker);
      // What plays and where changes on its own (phones, voice, other people): poll while open.
      timer = setInterval(async () => {
        // A release the page never heard (finger lifted outside the window): let go after T.stuck still.
        for (const [k, c] of vol) if (c.drag && Date.now() - c.input > T.stuck) release(k);
        if (S.seeking && Date.now() - S.drag > T.stuck) { S.seeking = false; if (S.dirty) paint(); }
        if (!S.on || document.hidden || S.busy.size || dragging() || Date.now() - S.drag < 2000) return;
        // A poll answer may be older than a level just set: the pending values (volumeView) outrank it.
        if (S.note?.bad === false) S.note = null;
        await load();
      }, T.poll);
      ticker = setInterval(tick, 1000);
    },
    hide() { S.on = false; S.sheet = null; browse.close(); clearTimeout(S.again); clearTimeout(S.expire); clearInterval(timer); clearInterval(ticker); timer = ticker = null; paintSheet(); },
  };
}
