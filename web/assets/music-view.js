/*
 * Media -> Music (#music): Spotify on the house's speakers (Echo Dots) through
 * Spotify Connect. Design and setup: docs/spotify.md. Server: src/spotify-routes.ts.
 *
 *   #music   now playing + controls, speaker picker, search, your playlists
 *
 * Each person links THEIR OWN Spotify (Devon and Vida separately); nothing is
 * shared. Connect plays on one speaker at a time, and the page says so.
 *
 * FAILS VISIBLY: not set up, not linked, not Premium, Spotify unreachable, no
 * speakers, no active speaker: each shows casa's plain reason where the list
 * or control would be. Nothing is ever an empty list standing in for an error.
 *
 * The *Html helpers are pure (no DOM, no fetch) so test/spotify.test.mjs runs them in Node.
 */
import { esc } from './parts.js?v=114';
import { svg } from './icons.js?v=114';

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

/** Now playing and the controls. `now` is GET /now, or { error } when it failed. */
export function nowHtml(now, vol) {
  if (!now) return `<div class="mu-card mu-now"><p class="mu-dim">Reading what plays…</p></div>`;
  if (now.error) return `<div class="mu-card mu-now">${note(now.error)}</div>`;
  const it = now.item;
  const dev = now.device;
  // Spotify's actions.disallows: a refused command is shown disabled, not offered and then failed.
  const no = new Set(Array.isArray(now.disallows) ? now.disallows : []);
  const off = (k) => (no.has(k) ? ' disabled' : '');
  // With nothing loaded there is nothing to resume or skip (Spotify answers "Restriction violated"):
  // start from a playlist or a song instead.
  const controls = it ? `<div class="mu-ctl">
      <button type="button" data-cmd="previous" aria-label="Previous"${off('skipping_prev')}>${svg('skip_previous')}</button>
      <button type="button" class="mu-pp" data-cmd="${now.playing ? 'pause' : 'play'}" aria-label="${now.playing ? 'Pause' : 'Play'}"${off(now.playing ? 'pausing' : 'resuming')}>${svg(now.playing ? 'pause' : 'play_arrow')}</button>
      <button type="button" data-cmd="next" aria-label="Next"${off('skipping_next')}>${svg('skip_next')}</button></div>` : '';
  const v = typeof vol === 'number' ? vol : dev?.volume_percent;
  const volume = dev && dev.supports_volume && typeof v === 'number'
    ? `<label class="mu-vol"><span>Volume</span><input type="range" min="0" max="100" step="1" value="${Math.round(v)}" data-vol aria-label="Volume"><output>${Math.round(v)}</output></label>`
    : dev ? `<p class="mu-dim">${esc(dev.name)} does not let Spotify set its volume.</p>` : '';
  return `<div class="mu-card mu-now">
    ${it ? `<div class="mu-np">${cover(it.image)}<div><b>${esc(it.name)}</b><span>${esc(it.subtitle || '')}</span>
      ${dev ? `<em>${now.playing ? 'Playing' : 'Paused'} on ${esc(dev.name)}${it.duration_ms ? ` · ${fmtTime(now.progress_ms)} / ${fmtTime(it.duration_ms)}` : ''}</em>` : ''}</div></div>`
      : `<p class="mu-dim">${esc(now.reason || 'Nothing is playing.')}</p>`}
    ${now.active ? controls + volume : ''}</div>`;
}

/** The speaker picker. `d` is GET /devices, or { error }. */
export function devicesHtml(d) {
  if (!d) return `<p class="mu-dim">Looking for speakers…</p>`;
  if (d.error) return note(d.error);
  const list = d.devices || [];
  const rows = list.map((x) => `<button type="button" class="mu-dev${x.is_active ? ' on' : ''}" ${x.id && !x.restricted ? `data-dev="${esc(x.id)}"` : 'disabled'} aria-pressed="${x.is_active}">
      ${svg(x.type === 'Speaker' ? 'speaker' : 'headphones')}<span><b>${esc(x.name)}</b><em>${esc(x.type)}${x.is_active ? ' · playing here' : ''}${x.restricted ? ' · Spotify cannot control this one' : ''}</em></span></button>`).join('');
  return `${list.length ? `<div class="mu-devs">${rows}</div>` : note(d.reason || 'Spotify sees no speakers.')}
    <p class="mu-dim mu-group">${esc(d.group_note || 'Spotify Connect plays on one speaker at a time.')}</p>`;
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

export function createMusic({ host, api, go, confirm: ask = (m) => globalThis.confirm(m) }) {
  const S = { on: false, st: null, stErr: null, now: null, devs: null, pls: null, q: '', res: null, busy: false, note: null, vol: null };
  let timer = null;
  let volTimer = null;
  const el = () => host();

  async function call(path, opts = {}) {
    let r;
    try { r = await api(path, opts); } catch (e) { throw new Error(`Casa can't be reached (${e?.message || e}).`); }
    let data = null;
    try { data = await r.json(); } catch { /* not JSON */ }
    if (!r.ok) { const err = new Error(reasonOf(data, r.status)); err.status = r.status; err.code = data?.error; throw err; }
    return data;
  }
  const send = (method, path, body) => call(path, { method, body: JSON.stringify(body ?? {}) });
  const fail = (e) => ({ error: e?.message || String(e) });

  function paint() {
    const h = el();
    if (!h || !S.on) return;
    const linked = S.st?.configured && S.st?.linked;
    const focus = document.activeElement?.id === 'mu-q';
    h.innerHTML = `<div class="dhd"><h2>Music</h2><button type="button" class="mu-btn ghost mu-refresh" data-refresh aria-label="Refresh">${svg('replay')}</button></div>
      ${S.note ? note(S.note.text, S.note.bad) : ''}
      ${S.stErr ? `<div class="mu-card">${note(S.stErr)}</div>` : accountHtml(S.st)}
      ${linked ? `${nowHtml(S.now, S.vol)}
        <h3>Speakers</h3>${devicesHtml(S.devs)}
        <h3>Search</h3><form class="mu-search" data-search><input id="mu-q" type="search" placeholder="Songs, albums, artists, playlists" value="${esc(S.q)}" autocomplete="off" enterkeyhint="search"><button type="submit" class="mu-btn" aria-label="Search">${svg('search')}</button></form>
        ${S.busy ? '<p class="mu-dim">Searching…</p>' : resultsHtml(S.res)}
        <h3>Your playlists</h3>${playlistsHtml(S.pls)}` : ''}`;
    if (focus) { const i = h.querySelector('#mu-q'); i?.focus(); i?.setSelectionRange?.(i.value.length, i.value.length); }
  }

  async function loadNow() {
    try { S.now = await call('/api/v1/spotify/now'); S.vol = null; } catch (e) { S.now = fail(e); }
  }
  async function loadDevices() {
    try { S.devs = await call('/api/v1/spotify/devices'); } catch (e) { S.devs = fail(e); }
  }
  async function load() {
    try { S.st = await call('/api/v1/spotify/status'); S.stErr = null; } catch (e) { S.st = null; S.stErr = e.message; }
    paint();
    if (!S.st?.configured || !S.st?.linked) return;
    await Promise.all([loadNow(), loadDevices(), (async () => { try { S.pls = await call('/api/v1/spotify/playlists'); } catch (e) { S.pls = fail(e); } })()]);
    paint();
  }

  const say = (text, bad = true) => { S.note = { text, bad }; paint(); };
  /** The speaker to aim a play at: the active one, else none (Spotify then says "no active device"). */
  const activeId = () => S.now?.device?.id || S.devs?.devices?.find((d) => d.is_active)?.id || undefined;

  async function act(fn) {
    S.note = null;
    try { await fn(); } catch (e) { say(e.message); }
    // Spotify takes a moment to reflect a change.
    setTimeout(async () => { if (!S.on) return; await Promise.all([loadNow(), loadDevices()]); paint(); }, 600);
  }

  function onClick(ev) {
    const t = ev.target.closest('button');
    if (!t || !el()?.contains(t)) return;
    if (t.hasAttribute('data-refresh')) return void load();
    if (t.hasAttribute('data-link')) {
      return void call('/api/v1/spotify/link', { method: 'POST', body: '{}' }).then((r) => { location.href = r.url; }, (e) => say(e.message));
    }
    if (t.hasAttribute('data-unlink')) {
      if (!ask('Unlink your Spotify from Casa? You can link it again any time.')) return;
      return void call('/api/v1/spotify/link', { method: 'DELETE' }).then(() => { S.now = S.devs = S.pls = S.res = null; load(); }, (e) => say(e.message));
    }
    if (t.dataset.dev) return void act(() => send('PUT', '/api/v1/spotify/transfer', { device_id: t.dataset.dev, play: true }));
    if (t.dataset.cmd) {
      const c = t.dataset.cmd;
      const device_id = activeId();
      if (c === 'play') return void act(() => send('PUT', '/api/v1/spotify/play', { device_id }));
      return void act(() => send(c === 'pause' ? 'PUT' : 'POST', `/api/v1/spotify/${c}`, { device_id }));
    }
    if (t.dataset.track) return void act(() => send('PUT', '/api/v1/spotify/play', { device_id: activeId(), uris: [t.dataset.track] }));
    if (t.dataset.ctx) return void act(() => send('PUT', '/api/v1/spotify/play', { device_id: activeId(), context_uri: t.dataset.ctx }));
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
    if (!ev.target.matches?.('[data-vol]')) return;
    const v = Number(ev.target.value);
    S.vol = v;
    const out = ev.target.parentElement?.querySelector('output');
    if (out) out.textContent = String(v);
    clearTimeout(volTimer);
    volTimer = setTimeout(() => {
      send('PUT', '/api/v1/spotify/volume', { percent: v, device_id: activeId() }).catch((e) => say(e.message));
    }, 250);
  }

  let wired = null;
  function wire() {
    const h = el();
    if (!h || wired === h) return;
    wired = h;
    h.addEventListener('click', onClick);
    h.addEventListener('submit', onSubmit);
    h.addEventListener('input', onInput);
  }

  return {
    show() {
      S.on = true;
      wire();
      load();
      clearInterval(timer);
      // Now playing moves on its own; poll gently while the page is open.
      timer = setInterval(async () => {
        if (!S.on || document.hidden || !S.st?.linked || document.activeElement?.matches?.('[data-vol]')) return;
        await loadNow(); paint();
      }, 10_000);
    },
    hide() { S.on = false; clearInterval(timer); timer = null; },
  };
}
