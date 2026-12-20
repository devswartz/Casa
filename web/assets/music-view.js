/*
 * Media -> Music (#music): music by ROOM, FLOOR and GROUP, Sonos-like.
 * Design: docs/music-rooms.md. Server: src/music-routes.ts (zones, via Home
 * Assistant's Alexa Devices) and src/spotify-routes.ts (what plays).
 *
 *   #music   the chosen zone (now playing, controls, volume, each member's
 *            volume), Rooms by floor, Alexa groups, search, your playlists
 *
 * Tap a room or group, then a playlist or song: it plays there, exactly,
 * through Spotify Connect (a group plays in Alexa's own sync). Each person
 * links THEIR OWN Spotify (Devon and Vida separately); nothing is shared.
 *
 * FAILS VISIBLY: Home Assistant unreachable, group members unknown, Spotify
 * not set up / not linked / not Premium / unreachable, a zone Spotify does not
 * list: each shows casa's plain reason where the list or control would be. A
 * zone Spotify does not list is woken through Alexa first when it can be
 * (server side, up to ~15 s), else may "play by search" (HA asks Alexa by name; not
 * exact), only when ticked, and labelled so.
 *
 * The *Html helpers are pure (no DOM, no fetch) so test/spotify.test.mjs runs them in Node.
 */
import { esc } from './parts.js?v=116';
import { svg } from './icons.js?v=116';

const KINDS = [['tracks', 'Songs'], ['albums', 'Albums'], ['artists', 'Artists'], ['playlists', 'Playlists']];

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

const note = (text, bad = true) => `<p class="mu-note${bad ? ' bad' : ''}" role="${bad ? 'alert' : 'status'}">${esc(text)}</p>`;
const cover = (url, glyph = 'music_note') => `<span class="mu-art">${url ? `<img loading="lazy" decoding="async" alt="" src="${esc(url)}">` : svg(glyph)}</span>`;

/** The link card: not set up, not linked, or linked (with who and whether Premium). */
export function accountHtml(st) {
  if (!st) return '';
  if (!st.configured) return `<div class="mu-card">${note(st.reason || 'Spotify is not set up on this casa yet.')}</div>`;
  if (!st.linked) {
    return `<div class="mu-card"><p>${esc(st.reason || 'Your Spotify is not linked yet.')} Link your own Spotify account to play it on the Echo Dots.</p>
      <button type="button" class="mu-btn" data-link>${svg('music_note')}<span>Link Spotify</span></button></div>`;
  }
  const a = st.account || {};
  return `<div class="mu-card mu-acct"><span>Spotify: <b>${esc(a.display_name || 'linked')}</b>${a.premium === false ? ' (not Premium)' : ''}</span>
    <button type="button" class="mu-btn ghost" data-unlink>Unlink</button>
    ${st.reason ? note(st.reason) : ''}</div>`;
}

/* ------------------------------------------------------------------ rooms */

const pct = (v) => (typeof v === 'number' ? Math.round(v) : null);

/** What a zone is doing, in a few words. */
export function zoneLine(z) {
  if (z.state === 'unavailable') return 'Unavailable in Home Assistant';
  if (z.title && (z.state === 'playing' || z.state === 'paused')) return `${z.state === 'paused' ? 'Paused · ' : ''}${z.title}${z.artist ? ` · ${z.artist}` : ''}`;
  return z.state === 'playing' ? 'Playing' : z.state === 'paused' ? 'Paused' : 'Nothing playing';
}

const slider = (z, attr = 'data-zvol') => (pct(z.volume) === null
  ? '<span class="mu-dim">no volume</span>'
  : `<label class="mu-vol mu-zvol"><input type="range" min="0" max="100" step="1" value="${pct(z.volume)}" ${attr}="${esc(z.id)}" aria-label="${esc(z.name)} volume"><output>${pct(z.volume)}</output></label>`);

/** One room or group row: tap to make it where music plays; play/pause and volume right here. */
export function zoneRow(z, sel, Z) {
  const on = sel === z.id;
  const pp = z.state === 'playing' || z.state === 'paused'
    ? `<button type="button" class="mu-zpp" data-zcmd="${z.state === 'playing' ? 'pause' : 'resume'}" data-z="${esc(z.id)}" aria-label="${z.state === 'playing' ? 'Pause' : 'Play'} ${esc(z.name)}">${svg(z.state === 'playing' ? 'pause' : 'play_arrow')}</button>` : '';
  const members = z.kind === 'group'
    ? (z.members ? z.members.map((m) => Z?.byId?.get(m)?.name || m).join(', ') : 'members unknown')
    : '';
  return `<div class="mu-zone${on ? ' on' : ''}${z.playing ? ' playing' : ''}">
    <button type="button" class="mu-zsel" data-zone="${esc(z.id)}" aria-pressed="${on}">
      ${svg(z.kind === 'group' ? 'group' : 'speaker')}<span><b>${esc(z.name)}</b><em>${esc(zoneLine(z))}</em>${members ? `<em class="mu-mem">${esc(members)}</em>` : ''}${z.spotify_id ? '' : z.can_wake ? '<em class="mu-nosp">Wakes when played</em>' : '<em class="mu-nosp">Not on Spotify</em>'}</span></button>
    ${pp}${slider(z)}</div>`;
}

/** Index the GET /zones answer: byId over rooms and groups. */
export function indexZones(Z) {
  if (!Z || Z.error) return Z;
  const byId = new Map([...(Z.rooms || []), ...(Z.groups || [])].map((z) => [z.id, z]));
  return { ...Z, byId };
}

/**
 * The Rooms list, grouped by floor, then the Alexa groups. `Z` is GET /zones
 * (indexed), or { error }. `showHidden` lists hidden zones too.
 */
export function zonesHtml(Z, sel, showHidden = false) {
  if (!Z) return `<p class="mu-dim">Finding the rooms…</p>`;
  if (Z.error) return note(Z.error);
  const vis = (z) => showHidden || !z.hidden;
  const notes = [Z.spotify?.reason ? note(`Spotify: ${Z.spotify.reason}`) : '', Z.members_reason ? note(Z.members_reason) : ''].join('');
  const placed = new Set();
  const floors = (Z.floors || []).map((f) => {
    const rooms = f.rooms.map((id) => Z.byId.get(id)).filter((z) => z && vis(z));
    rooms.forEach((z) => placed.add(z.id));
    const g = f.group ? Z.byId.get(f.group) : null;
    const head = g
      ? `<button type="button" class="mu-btn ghost mu-floorplay" data-zone="${esc(g.id)}">Whole floor: ${esc(g.name)}</button>`
      : '';
    return `<div class="mu-floor"><div class="mu-fhd"><h4>${esc(f.name)}</h4>${head}</div>
      ${f.reason && !g ? `<p class="mu-dim mu-fwhy">${esc(f.reason)}</p>` : ''}
      ${rooms.length ? rooms.map((z) => zoneRow(z, sel, Z)).join('') : '<p class="mu-dim">Every room here is hidden.</p>'}</div>`;
  }).join('');
  const other = (Z.rooms || []).filter((z) => !placed.has(z.id) && vis(z) && !(Z.floors || []).some((f) => f.rooms.includes(z.id)));
  const groups = (Z.groups || []).filter(vis);
  const hidden = [...(Z.rooms || []), ...(Z.groups || [])].filter((z) => z.hidden).length;
  return `${notes}${floors}
    ${other.length ? `<div class="mu-floor"><div class="mu-fhd"><h4>${(Z.floors || []).length ? 'Other rooms' : 'Rooms'}</h4></div>${other.map((z) => zoneRow(z, sel, Z)).join('')}</div>` : ''}
    <div class="mu-floor"><div class="mu-fhd"><h4>Groups</h4></div>
      ${groups.length ? groups.map((z) => zoneRow(z, sel, Z)).join('') : '<p class="mu-dim">No Alexa speaker groups.</p>'}
      <p class="mu-dim mu-group">Groups play in sync on every speaker in them. Make a new group in the Alexa app: Devices &gt; + &gt; Combine speakers &gt; Multi-room music. Casa picks it up by itself.</p></div>
    ${hidden ? `<button type="button" class="mu-btn ghost mu-hidden" data-showhidden>${showHidden ? 'Hide the hidden ones' : `Show ${hidden} hidden`}</button>` : ''}`;
}

/**
 * The chosen zone: what plays there, transport, volume, each member's own
 * volume for a group, and why it cannot take exact Spotify items (with the
 * optional "play by search" fallback).
 */
export function zoneCardHtml(z, Z, bySearch = false) {
  if (!z) return `<div class="mu-card mu-now"><p class="mu-dim">Tap a room or group to play music there.</p></div>`;
  const live = z.state === 'playing' || z.state === 'paused';
  const ctl = live ? `<div class="mu-ctl">
      <button type="button" data-zcmd="previous" data-z="${esc(z.id)}" aria-label="Previous">${svg('skip_previous')}</button>
      <button type="button" class="mu-pp" data-zcmd="${z.state === 'playing' ? 'pause' : 'resume'}" data-z="${esc(z.id)}" aria-label="${z.state === 'playing' ? 'Pause' : 'Play'}">${svg(z.state === 'playing' ? 'pause' : 'play_arrow')}</button>
      <button type="button" data-zcmd="next" data-z="${esc(z.id)}" aria-label="Next">${svg('skip_next')}</button>
      <button type="button" data-zcmd="stop" data-z="${esc(z.id)}" aria-label="Stop">${svg('stop')}</button></div>` : '';
  const members = z.kind === 'group' && z.members?.length
    ? `<div class="mu-members">${z.members.map((m) => Z?.byId?.get(m)).filter(Boolean).map((m) => `<div class="mu-member"><span>${esc(m.name)}</span>${slider(m)}</div>`).join('')}</div>` : '';
  const why = z.spotify_id ? '' : `${note(z.reason || `${z.name} is not on Spotify's speaker list.`, !z.can_wake)}
    ${z.can_search ? `<label class="mu-bysearch"><input type="checkbox" data-bysearch${bySearch ? ' checked' : ''}> Play by search instead <span class="mu-dim">(Alexa finds the name on Spotify; not exact)</span></label>` : ''}`;
  const dv = z.kind === 'room' ? `<div class="mu-prefs">
      ${z.default_volume !== null && z.default_volume !== undefined
        ? `<span class="mu-dim">Starts at ${z.default_volume}%</span><button type="button" class="mu-btn ghost" data-defvol="clear">Clear</button>`
        : pct(z.volume) !== null ? `<button type="button" class="mu-btn ghost" data-defvol="${pct(z.volume)}">Start at ${pct(z.volume)}% each time</button>` : ''}
      <button type="button" class="mu-btn ghost" data-hide="${z.hidden ? 'show' : 'hide'}">${z.hidden ? 'Show in list' : 'Hide from list'}</button></div>`
    : `<div class="mu-prefs"><button type="button" class="mu-btn ghost" data-hide="${z.hidden ? 'show' : 'hide'}">${z.hidden ? 'Show in list' : 'Hide from list'}</button></div>`;
  return `<div class="mu-card mu-now">
    <div class="mu-np">${cover(z.art, z.kind === 'group' ? 'group' : 'speaker')}<div><em>Playing in</em><b>${esc(z.name)}</b><span>${esc(zoneLine(z))}</span></div></div>
    ${ctl}${pct(z.volume) !== null ? `<div class="mu-zmain">${z.kind === 'group' ? '<span class="mu-dim">All</span>' : ''}${slider(z)}</div>` : ''}${members}${why}${dv}</div>`;
}

/** What Alexa is asked for in "play by search": the item's own words. */
export function phraseOf(x) {
  const by = (x.subtitle || '').split(' · ')[0];
  if (x.kind === 'playlist') return `${x.name} playlist`;
  if (x.kind === 'artist') return x.name;
  return by ? `${x.name} by ${by}` : x.name;
}

/** One row of results or playlists. Tracks play alone; the rest play as a whole. */
function itemRow(x) {
  const play = x.kind === 'track' ? `data-track="${esc(x.uri)}"` : `data-ctx="${esc(x.uri)}"`;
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

const SEL_KEY = 'casa.music.zone';

export function createMusic({ host, api, go, confirm: ask = (m) => globalThis.confirm(m) }) {
  const store = globalThis.localStorage;
  const S = { on: false, st: null, stErr: null, Z: null, sel: null, bySearch: false, showHidden: false, pls: null, q: '', res: null, busy: false, note: null, dragging: false };
  try { S.sel = store?.getItem(SEL_KEY) || null; } catch { /* private mode */ }
  let timer = null;
  const volTimers = new Map();
  const el = () => host();

  async function call(path, opts = {}) {
    let r;
    try { r = await api(path, opts); } catch (e) { throw new Error(`Casa can't be reached (${e?.message || e}).`); }
    let data = null;
    try { data = await r.json(); } catch { /* not JSON */ }
    if (!r.ok) { const err = new Error(reasonOf(data, r.status)); err.status = r.status; err.code = data?.error; err.data = data; throw err; }
    return data;
  }
  const send = (method, path, body) => call(path, { method, body: JSON.stringify(body ?? {}) });
  const fail = (e) => ({ error: e?.message || String(e) });
  const zone = () => (S.Z?.byId ? S.Z.byId.get(S.sel) : null) || null;
  const zp = (id, what) => `/api/v1/music/zones/${encodeURIComponent(id)}/${what}`;

  /** The zone to show first: the remembered one, else the one playing, else the first on Spotify. */
  function pickSel() {
    if (!S.Z?.byId) return;
    if (S.sel && S.Z.byId.has(S.sel)) return;
    const all = [...S.Z.rooms, ...S.Z.groups];
    S.sel = (all.find((z) => z.playing) || all.find((z) => z.spotify_id && !z.hidden) || all[0] || {}).id || null;
  }

  function paint() {
    const h = el();
    if (!h || !S.on) return;
    const linked = S.st?.configured && S.st?.linked;
    const focus = document.activeElement?.id === 'mu-q';
    const z = zone();
    h.innerHTML = `<div class="dhd"><h2>Music</h2><button type="button" class="mu-btn ghost mu-refresh" data-refresh aria-label="Refresh">${svg('replay')}</button></div>
      ${S.note ? note(S.note.text, S.note.bad) : ''}
      ${S.stErr ? `<div class="mu-card">${note(S.stErr)}</div>` : accountHtml(S.st)}
      ${S.Z && !S.Z.error ? zoneCardHtml(z, S.Z, S.bySearch) : ''}
      <h3>Rooms</h3>${zonesHtml(S.Z, S.sel, S.showHidden)}
      ${linked ? `<h3>Search${z ? ` <span class="mu-in">plays in ${esc(z.name)}</span>` : ''}</h3><form class="mu-search" data-search><input id="mu-q" type="search" placeholder="Songs, albums, artists, playlists" value="${esc(S.q)}" autocomplete="off" enterkeyhint="search"><button type="submit" class="mu-btn" aria-label="Search">${svg('search')}</button></form>
        ${S.busy ? '<p class="mu-dim">Searching…</p>' : resultsHtml(S.res)}
        <h3>Your playlists</h3>${playlistsHtml(S.pls)}` : ''}`;
    if (focus) { const i = h.querySelector('#mu-q'); i?.focus(); i?.setSelectionRange?.(i.value.length, i.value.length); }
  }

  async function loadZones(fresh = false) {
    try { S.Z = indexZones(await call(`/api/v1/music/zones${fresh ? '?fresh=1' : ''}`)); pickSel(); } catch (e) { S.Z = fail(e); }
  }
  async function load(fresh = false) {
    try { S.st = await call('/api/v1/spotify/status'); S.stErr = null; } catch (e) { S.st = null; S.stErr = e.message; }
    paint();
    const linked = S.st?.configured && S.st?.linked;
    await Promise.all([loadZones(fresh), linked ? (async () => { try { S.pls = await call('/api/v1/spotify/playlists'); } catch (e) { S.pls = fail(e); } })() : null]);
    paint();
  }

  const say = (text, bad = true) => { S.note = { text, bad }; paint(); };
  async function act(fn) {
    S.note = null;
    try {
      const r = await fn();
      if (r?.note || r?.volume_note) say([r.note, r.volume_note].filter(Boolean).join(' '), Boolean(r.volume_note));
      else if (S.note) { S.note = null; paint(); } // a "Waking…" note set while it ran
    }
    catch (e) { say(e.message); }
    // HA and Spotify take a moment to reflect a change.
    setTimeout(async () => { if (!S.on) return; await loadZones(); paint(); }, 1500);
  }

  /** Play an item on the chosen zone: exact through Spotify, or by search when asked to. */
  function playItem(body, phrase) {
    const z = zone();
    if (!z) return say('Tap a room or group first: that is where it plays.');
    if (!z.spotify_id) {
      if (S.bySearch && z.can_search) return void act(() => send('PUT', zp(z.id, 'play'), { search: phrase }));
      if (!z.can_wake) return say(`${z.reason || `${z.name} is not on Spotify's speaker list.`}${z.can_search ? ' Tick "Play by search instead" to let Alexa find it by name.' : ''}`);
      // casa wakes it through Alexa first (up to ~15 s), then plays exactly; a failure comes back with its reason.
      act(() => send('PUT', zp(z.id, 'play'), body));
      return say(`Waking ${z.name} through Alexa, then playing…`, false);
    }
    return void act(() => send('PUT', zp(z.id, 'play'), body));
  }

  function itemByUri(uri) {
    const lists = [S.res?.tracks, S.res?.albums, S.res?.artists, S.res?.playlists, S.pls?.playlists];
    for (const l of lists) { const x = (l || []).find((i) => i.uri === uri); if (x) return x; }
    return null;
  }

  function onClick(ev) {
    const t = ev.target.closest('button');
    if (!t || !el()?.contains(t)) return;
    if (t.hasAttribute('data-refresh')) return void load(true);
    if (t.hasAttribute('data-link')) {
      return void call('/api/v1/spotify/link', { method: 'POST', body: '{}' }).then((r) => { location.href = r.url; }, (e) => say(e.message));
    }
    if (t.hasAttribute('data-unlink')) {
      if (!ask('Unlink your Spotify from Casa? You can link it again any time.')) return;
      return void call('/api/v1/spotify/link', { method: 'DELETE' }).then(() => { S.pls = S.res = null; load(true); }, (e) => say(e.message));
    }
    if (t.hasAttribute('data-showhidden')) { S.showHidden = !S.showHidden; return void paint(); }
    if (t.dataset.zone) {
      S.sel = t.dataset.zone; S.bySearch = false; S.note = null;
      try { store?.setItem(SEL_KEY, S.sel); } catch { /* private mode */ }
      return void paint();
    }
    if (t.dataset.zcmd && t.dataset.z) return void act(() => send('PUT', zp(t.dataset.z, t.dataset.zcmd), {}));
    if (t.dataset.hide && zone()) return void act(() => send('PUT', zp(zone().id, 'prefs'), { hidden: t.dataset.hide === 'hide' }));
    if (t.dataset.defvol && zone()) return void act(() => send('PUT', zp(zone().id, 'prefs'), { default_volume: t.dataset.defvol === 'clear' ? null : Number(t.dataset.defvol) }));
    if (t.dataset.track) { const x = itemByUri(t.dataset.track); return void playItem({ uris: [t.dataset.track] }, x ? phraseOf(x) : ''); }
    if (t.dataset.ctx) { const x = itemByUri(t.dataset.ctx); return void playItem({ context_uri: t.dataset.ctx }, x ? phraseOf(x) : ''); }
  }

  async function onSubmit(ev) {
    if (!ev.target.matches?.('[data-search]')) return;
    ev.preventDefault();
    S.q = ev.target.querySelector('#mu-q')?.value.trim() || '';
    if (!S.q) return;
    S.busy = true; paint();
    try { S.res = await call(`/api/v1/spotify/search?${new URLSearchParams({ q: S.q })}`); } catch (e) { S.res = fail(e); }
    S.busy = false; paint();
  }

  function onInput(ev) {
    if (ev.target.matches?.('[data-bysearch]')) { S.bySearch = ev.target.checked; return; }
    const id = ev.target.getAttribute?.('data-zvol');
    if (!id) return;
    const v = Number(ev.target.value);
    const out = ev.target.parentElement?.querySelector('output');
    if (out) out.textContent = String(v);
    S.dragging = true;
    clearTimeout(volTimers.get(id));
    volTimers.set(id, setTimeout(() => {
      volTimers.delete(id);
      S.dragging = volTimers.size > 0;
      send('PUT', zp(id, 'volume'), { percent: v }).then(() => setTimeout(async () => { if (!S.on || S.dragging) return; await loadZones(); paint(); }, 1500), (e) => say(e.message));
    }, 300));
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
  }

  return {
    show() {
      S.on = true;
      wire();
      load();
      clearInterval(timer);
      // Rooms change on their own (Alexa, other people): poll gently while the page is open.
      timer = setInterval(async () => {
        if (!S.on || document.hidden || S.dragging || document.activeElement?.matches?.('[data-zvol],#mu-q')) return;
        await loadZones(); paint();
      }, 5000);
    },
    hide() { S.on = false; clearInterval(timer); timer = null; },
  };
}

