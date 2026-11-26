/* Casa — the home app.
 *
 * Auth is OIDC authorization-code + PKCE against Pocket ID, run in the page;
 * the token lives in sessionStorage only. Everything else is the Home screen:
 * it renders whatever /api/v1/rooms returns, so the curated list and the
 * policy decide what exists, never this file.
 */
import { svg } from './icons.js?v=17';
import { labDetailHtml, labOverviewHtml } from './lab-view.js?v=17';
import { cameraDetailHtml, camerasHtml, playerHtml } from './cameras-view.js?v=17';
import { moneyHtml, moneyLockedHtml } from './money-view.js?v=17';
import { askHtml } from './ask-view.js?v=17';

const IDP = {};
const S = { token: null, me: null, data: null, states: new Map(), ws: null, view: 'home', route: 'home' };

const $ = (id) => document.getElementById(id);
const boot = (m) => { const b = $('boot-msg'); if (b) b.textContent = m; };
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

/* ------------------------------------------------------------------ auth */
const b64url = (b) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const rand = (n = 32) => b64url(crypto.getRandomValues(new Uint8Array(n)));
const challenge = async (v) => b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(v)));

async function discover() {
  const r = await fetch('/api/v1/public/oidc');
  if (!r.ok) throw new Error('no identity provider is configured');
  Object.assign(IDP, await r.json());
}

async function login({ stepUp = false, resume = null } = {}) {
  const verifier = rand(40), state = rand(16);
  sessionStorage.setItem('pkce', verifier);
  sessionStorage.setItem('state', state);
  if (resume) sessionStorage.setItem('resume', JSON.stringify(resume));
  const p = new URLSearchParams({
    client_id: IDP.client_id, response_type: 'code',
    redirect_uri: location.origin + '/auth/callback',
    scope: 'openid profile email', state, nonce: rand(12),
    code_challenge: await challenge(verifier), code_challenge_method: 'S256',
  });
  // A step-up is a brand-new ceremony: the server only accepts an auth_time
  // inside its window, so prompt=login + max_age=0 is the whole gate.
  if (stepUp) { p.set('prompt', 'login'); p.set('max_age', '0'); }
  location.assign(`${IDP.authorization_endpoint}?${p}`);
}

async function finishLogin() {
  const q = new URLSearchParams(location.search);
  if (q.get('error')) throw new Error(q.get('error_description') || q.get('error'));
  const code = q.get('code');
  if (!code) throw new Error('no authorization code came back');
  if (q.get('state') !== sessionStorage.getItem('state')) throw new Error('state mismatch — sign-in stopped');
  const body = new URLSearchParams({
    grant_type: 'authorization_code', code,
    redirect_uri: location.origin + '/auth/callback',
    client_id: IDP.client_id, code_verifier: sessionStorage.getItem('pkce') || '',
  });
  const r = await fetch(IDP.token_endpoint, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body,
  });
  if (!r.ok) throw new Error('token exchange failed (' + r.status + ')');
  const t = await r.json();
  if (!t.id_token) throw new Error('no id_token in the response');
  sessionStorage.setItem('tok', t.id_token);
  sessionStorage.removeItem('pkce'); sessionStorage.removeItem('state');
  const resume = sessionStorage.getItem('resume');
  sessionStorage.removeItem('resume');
  history.replaceState({}, '', '/');
  return resume ? JSON.parse(resume) : null;
}

/* ------------------------------------------------------------------- api */
async function api(path, opts = {}) {
  const r = await fetch(path, {
    ...opts,
    headers: {
      ...(opts.headers || {}), Authorization: 'Bearer ' + S.token,
      ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
    },
  });
  if (r.status === 401) { sessionStorage.removeItem('tok'); await login(); throw new Error('session expired'); }
  return r;
}
const apiJson = async (p, o) => { const r = await api(p, o); if (!r.ok) throw new Error(`${p} → ${r.status}`); return r.json(); };

function banner(msg, kind) {
  document.querySelectorAll('.banner').forEach((b) => b.remove());
  if (!msg) return;
  const b = document.createElement('div');
  b.className = 'banner' + (kind ? ' ' + kind : '');
  b.textContent = msg;
  $('view-home').prepend(b);
  if (kind === 'ok') setTimeout(() => b.remove(), 2600);
}

/* --------------------------------------------------------------- actions */
async function act(entityId, service, data) {
  const r = await api('/api/v1/action', {
    method: 'POST', body: JSON.stringify({ entity_id: entityId, service, data, source: 'ui' }),
  });
  if (r.status === 403) {
    const e = await r.json().catch(() => ({}));
    if (e.error === 'step_up_required') {
      confirmSheet({
        title: 'Confirm with your passkey',
        body: `${friendly(entityId)} needs a fresh passkey check — being signed in is not enough.`,
        yes: 'Continue',
        onYes: () => login({ stepUp: true, resume: { entityId, service, data } }),
      });
      return false;
    }
  }
  if (!r.ok) { banner(`That did not work. ${friendly(entityId)} is unchanged.`); return false; }
  return true;
}

function confirmSheet({ title, body, yes = 'Confirm', onYes }) {
  $('sheet-title').textContent = title;
  $('sheet-body').textContent = body;
  $('sheet-yes').textContent = yes;
  $('sheet').hidden = false;
  $('sheet-yes').onclick = () => { $('sheet').hidden = true; onYes(); };
  $('sheet-no').onclick = () => { $('sheet').hidden = true; };
}

const friendly = (id) => {
  for (const r of S.data?.rooms || []) for (const e of r.entities) if (e.entity_id === id) return e.name;
  return id;
};

/* ------------------------------------------------------------- rendering */
const ON = new Set(['on', 'open', 'playing', 'cleaning', 'heat', 'cool', 'heat_cool']);
/* Rooms in the order they matter here, not alphabetically. The API sorts by
   name, which buries the Living Room under Basement and Bonus Room. */
const ROOM_ORDER = ['Living Room', 'Basement', 'Master Bedroom', 'Dining Room', 'Bonus Room', 'Office'];
const roomRank = (a) => { const i = ROOM_ORDER.indexOf(a); return i < 0 ? ROOM_ORDER.length : i; };
const ICON_HUE = {
  lightbulb: ['38 95%', true], local_fire_department: ['14 92%', false], mode_heat: ['8 88%', false],
  mode_fan: ['192 75%', true], cleaning_services: ['258 62%', false], tv: ['284 64%', false],
  weekend: ['28 70%', false], outlet: ['202 85%', false], power_settings_new: ['202 85%', false],
};
const hueOf = (e) => ICON_HUE[e.icon] || ['38 95%', true];

function shortName(name, area) {
  let n = String(name).replace(/^Channel \d+ /, '');
  if (n.toLowerCase().startsWith(area.toLowerCase())) n = n.slice(area.length).trim() || n;
  return n;
}

function live(e) {
  const s = S.states.get(e.entity_id);
  return s ? { state: s.state, attributes: s.attributes || {} } : { state: e.state, attributes: e.attributes || {} };
}

function levelOf(e) {
  const b = live(e).attributes.brightness;
  return e.dimmable && typeof b === 'number' ? Math.max(1, Math.round((b / 255) * 100)) : null;
}

function tile(e, area, wide) {
  const l = live(e);
  const dead = l.state === 'unavailable';
  const action = e.domain === 'script' || e.domain === 'scene';
  const on = !dead && ON.has(l.state);
  const [hue, darkInk] = hueOf(e);
  const lvl = on ? levelOf(e) : null;
  let label = dead ? 'Offline' : on ? 'On' : 'Off';
  if (action) label = 'Turn off';
  if (e.domain === 'vacuum') label = l.state === 'docked' ? 'Docked' : l.state;
  const cls = ['tile', on ? 'on' : '', dead ? 'dead' : '', wide ? 'wide' : '',
               action ? 'act' : '', darkInk ? 'darkink' : ''].filter(Boolean).join(' ');
  // Beside the icon sits either the slider or the state word, never both: the
  // slider already says what "35%" said, and dropping the line shortens the tile.
  const ctl = lvl
    ? `<span class="lvl" role="slider" aria-label="Brightness" aria-valuemin="1" aria-valuemax="100"
         aria-valuenow="${lvl}" tabindex="0" style="--p:${lvl}"><i></i><u></u></span>`
    : `<s>${esc(label)}</s>`;
  return `<button class="${cls}" style="--h:${hue}" data-entity="${esc(e.entity_id)}" data-domain="${e.domain}"
            ${e.step_up_required ? 'data-secure="1"' : ''} ${e.dimmable ? 'data-dim="1"' : ''} type="button">
      <span class="chip">${svg(e.icon)}</span>
      <b class="nm">${esc(shortName(e.name, area))}</b>
      ${ctl}
    </button>`;
}

function renderHome() {
  const d = S.data;
  if (!d) return;
  const all = d.rooms.flatMap((r) => r.entities.map((e) => ({ ...e, area: r.area })));
  const locks = all.filter((e) => e.domain === 'lock');
  const garage = all.find((e) => e.domain === 'cover');
  const climate = all.find((e) => e.domain === 'climate');
  const shortcuts = all.filter((e) => e.area === 'Shortcuts');
  const lockUp = shortcuts.find((e) => /lock up/i.test(e.name));
  const allOff = shortcuts.find((e) => /all lights off/i.test(e.name));
  const levels = shortcuts.filter((e) => /upstairs lights off|basement off/i.test(e.name));

  const unlocked = locks.filter((e) => live(e).state !== 'locked');
  const gOpen = garage && live(garage).state !== 'closed';
  const lit = all.filter((e) => !['lock', 'cover', 'climate', 'script', 'scene'].includes(e.domain)
                                && ON.has(live(e).state));
  const cTemp = climate ? live(climate).attributes : {};
  const now = cTemp.current_temperature;

  const bits = [
    lit.length ? `<b>${lit.length} on</b>` : 'Nothing on',
    unlocked.length ? `<em>${esc(shortName(unlocked[0].name, 'Outside').toLowerCase())} unlocked</em>` : 'everything locked',
    gOpen ? '<em>garage open</em>' : 'garage closed',
    now != null ? `${Math.round(now)}°` : '',
  ].filter(Boolean);

  const rooms = d.rooms
    .filter((r) => r.area !== 'Shortcuts')
    .map((r) => ({ area: r.area, ents: r.entities.filter((e) => !['lock', 'cover', 'climate'].includes(e.domain)) }))
    .filter((r) => r.ents.length)
    .sort((a, b) => roomRank(a.area) - roomRank(b.area) || a.area.localeCompare(b.area));

  // No title and no status line: the card below says "locked / closed / all
  // off" better than a sentence repeating it, and the temperature is in the
  // climate row. `bits` is still computed for the document title.
  document.title = 'Casa — ' + bits.filter(Boolean).join(' · ');
  $('view-home').innerHTML = `
    <div class="house glass">
      <button class="hc ${unlocked.length ? 'warn' : 'ok'}" data-act="lock" type="button">
        <span class="chip">${svg('lock')}</span>
        <b>${unlocked.length ? 'Unlocked' : 'Locked'}</b><s>${unlocked.length ? 'Lock up' : 'Front &amp; back'}</s></button>
      <button class="hc ${gOpen ? 'warn' : ''}" data-act="garage" type="button">
        <span class="chip">${svg('garage')}</span>
        <b>${gOpen ? 'Open' : 'Closed'}</b><s>Garage</s></button>
      <button class="hc lights" data-act="alloff" type="button">
        <span class="chip">${svg('lightbulb')}</span><b>All off</b><s>Lights</s></button>
    </div>
    ${climate ? `<section class="climate glass">
      <span class="chip warm">${svg('thermostat')}</span>
      <span class="ct"><b>${now != null ? Math.round(now) : '—'}<i>°F</i></b>
        <s>${esc(climateLabel(cTemp, live(climate).state))}</s></span>
      <span class="stp"><em data-act="cool">−</em><em data-act="warm">+</em></span>
    </section>` : ''}
    ${rooms.map((r) => `<section class="room"><h2>${esc(r.area)}<span>${
        r.ents.filter((e) => ON.has(live(e).state)).length ? r.ents.filter((e) => ON.has(live(e).state)).length + ' on' : ''
      }</span></h2><div class="grid">${
        r.ents.map((e, i) => tile(e, r.area, r.ents.length % 2 === 1 && i === r.ents.length - 1)).join('')
      }</div></section>`).join('')}
    ${levels.length ? `<section class="room"><h2>Lights off</h2><div class="grid">${
      levels.map((e) => `<button class="tile act wide2" style="--h:150 50%" data-entity="${esc(e.entity_id)}"
        data-domain="${e.domain}" type="button"><span class="chip">${svg('power_settings_new')}</span>
        <b class="nm">${esc(e.name.replace(/ Lights Off| Off/i, ''))}</b></button>`).join('')
    }</div></section>` : ''}
  `;
  $('view-home').dataset.lockUp = lockUp ? lockUp.entity_id : '';
  $('view-home').dataset.allOff = allOff ? allOff.entity_id : '';
  $('view-home').dataset.garage = garage ? garage.entity_id : '';
  $('view-home').dataset.locks = locks.map((e) => e.entity_id).join(',');
  $('view-home').dataset.climate = climate ? climate.entity_id : '';
}

function climateLabel(attrs, state) {
  if (state === 'off') return 'Off';
  const a = attrs.hvac_action;
  if (a === 'heating') return 'Heating';
  if (a === 'cooling') return 'Cooling';
  if (attrs.target_temp_low != null) return `Holds ${Math.round(attrs.target_temp_low)}–${Math.round(attrs.target_temp_high)}°`;
  return 'Idle';
}

/* ---------------------------------------------------------- interactions */
function wire() {
  $('view-home').addEventListener('click', async (ev) => {
    const hc = ev.target.closest('[data-act]');
    if (hc) return houseAction(hc.dataset.act);
    if (ev.target.closest('.lvl')) return;   // the slider owns its own taps
    const t = ev.target.closest('.tile');
    if (!t || t.dataset.dragged === '1') return;
    await tileAction(t);
  });
  /* Brightness.
   *
   * This was a vertical drag on the tile, which simply does not work on a
   * phone: the browser claims vertical movement for scrolling and never
   * delivers the move events. It is now a visible horizontal slider inside
   * the lit tile, with `touch-action: pan-y` so the page still scrolls when
   * you drag up and down over it. Tap anywhere on the track to jump.
   */
  let slide = null;
  const levelFromX = (track, clientX) => {
    const r = track.getBoundingClientRect();
    return Math.max(1, Math.min(100, Math.round(((clientX - r.left) / r.width) * 100)));
  };
  const paint = (track, lvl) => {
    track.style.setProperty('--p', String(lvl));   // fill and knob both read --p
    track.setAttribute('aria-valuenow', String(lvl));
  };
  $('view-home').addEventListener('pointerdown', (ev) => {
    const track = ev.target.closest('.lvl');
    if (!track) return;
    ev.preventDefault();
    ev.stopPropagation();
    slide = { track, id: track.closest('.tile').dataset.entity };
    track.setPointerCapture?.(ev.pointerId);
    slide.lvl = levelFromX(track, ev.clientX);
    paint(track, slide.lvl);
  });
  $('view-home').addEventListener('pointermove', (ev) => {
    if (!slide) return;
    slide.lvl = levelFromX(slide.track, ev.clientX);
    paint(slide.track, slide.lvl);
  });
  const endSlide = async () => {
    if (!slide) return;
    const { id, lvl, track } = slide;
    slide = null;
    track.closest('.tile').dataset.dragged = '1';
    await act(id, 'turn_on', { brightness_pct: lvl });
    setTimeout(() => { track.closest('.tile').dataset.dragged = '0'; }, 120);
  };
  for (const e of ['pointerup', 'pointercancel']) $('view-home').addEventListener(e, endSlide);
  // Keyboard, because a slider that only works by touch is not a control.
  $('view-home').addEventListener('keydown', async (ev) => {
    const track = ev.target.closest?.('.lvl');
    if (!track) return;
    const step = ev.key === 'ArrowRight' ? 5 : ev.key === 'ArrowLeft' ? -5 : 0;
    if (!step) return;
    ev.preventDefault();
    const lvl = Math.max(1, Math.min(100, Number(track.getAttribute('aria-valuenow')) + step));
    paint(track, lvl);
    await act(track.closest('.tile').dataset.entity, 'turn_on', { brightness_pct: lvl });
  });
}

async function tileAction(t) {
  const id = t.dataset.entity, domain = t.dataset.domain;
  const e = { entity_id: id, domain };
  const on = t.classList.contains('on');
  if (t.dataset.secure) {
    return confirmSheet({
      title: `${on ? 'Turn off' : 'Turn on'} ${friendly(id)}?`,
      body: 'This is a physical-security control. It is confirmed every time, then checked against your passkey.',
      yes: on ? 'Turn off' : 'Turn on',
      onYes: () => act(id, on ? 'turn_off' : 'turn_on'),
    });
  }
  if (domain === 'script' || domain === 'scene') { if (await act(id, 'turn_on')) banner(`${friendly(id)} — done.`, 'ok'); return; }
  if (domain === 'vacuum') return act(id, on ? 'return_to_base' : 'start');
  if (domain === 'media_player') return act(id, 'media_play_pause');
  await act(id, on ? 'turn_off' : 'turn_on');
}

async function houseAction(kind) {
  const h = $('view-home').dataset;
  if (kind === 'alloff') { if (await act(h.allOff, 'turn_on')) banner('All lights off.', 'ok'); return; }
  if (kind === 'garage') {
    const open = h.garage && ON.has(live({ entity_id: h.garage, state: '' }).state);
    return confirmSheet({
      title: open ? 'Close the garage?' : 'Open the garage?',
      body: 'The garage is confirmed every time, then checked against your passkey.',
      yes: open ? 'Close' : 'Open',
      onYes: () => act(h.garage, open ? 'close_cover' : 'open_cover'),
    });
  }
  if (kind === 'lock') {
    const ids = (h.locks || '').split(',').filter(Boolean);
    const anyUnlocked = ids.some((id) => live({ entity_id: id, state: '' }).state !== 'locked');
    if (anyUnlocked) {
      return confirmSheet({
        title: 'Lock the house?', body: 'Locks both doors. Checked against your passkey.',
        yes: 'Lock up', onYes: () => act(h.lockUp, 'turn_on'),
      });
    }
    return confirmSheet({
      title: 'Unlock both doors?',
      body: 'Unlocking is confirmed every time, then checked against your passkey.',
      yes: 'Unlock', onYes: async () => { for (const id of ids) await act(id, 'unlock'); },
    });
  }
  if (kind === 'warm' || kind === 'cool') {
    const id = $('view-home').dataset.climate;
    const a = live({ entity_id: id, state: '' }).attributes;
    const step = kind === 'warm' ? 1 : -1;
    // heat_cool keeps the setpoints in low/high; `temperature` is null there.
    if (a.target_temp_low != null) {
      await act(id, 'set_temperature', {
        target_temp_low: Math.round(a.target_temp_low) + step,
        target_temp_high: Math.round(a.target_temp_high),
      });
    } else if (a.temperature != null) {
      await act(id, 'set_temperature', { temperature: Math.round(a.temperature) + step });
    }
  }
}

/* ------------------------------------------------------------------ live */
function openStream() {
  if (S.ws) { try { S.ws.close(); } catch {} }
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const ws = new WebSocket(`${proto}://${location.host}/api/v1/stream?access_token=${encodeURIComponent(S.token)}`);
  S.ws = ws;
  let pending = null;
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.type === 'snapshot') for (const s of m.states) S.states.set(s.entity_id, s);
    else if (m.type === 'state') S.states.set(m.state.entity_id, m.state);
    // Coalesce: HA can burst a dozen changes when a scene runs.
    clearTimeout(pending);
    pending = setTimeout(() => { if (S.view === 'home') renderHome(); }, 120);
  };
  ws.onclose = () => setTimeout(() => { if (S.token) openStream(); }, 4000);
}

/* ------------------------------------------------------------------- lab */
/*
 * The private page. No photograph and no friendly copy: this one is for
 * reading numbers, so it gets a blueprint ground, denser type and tabular
 * figures. It still shares the app's radii, glass and icons, so moving
 * between the two tabs does not feel like moving between two apps.
 *
 * Everything here arrives shaped from /api/v1/lab. The browser knows no
 * metric names, no entity ids and no units — see src/lab.ts for why. How it
 * is drawn lives in lab-view.js, which the design loop imports directly.
 */
const LAB = { panels: null, detail: null, key: null, at: 0, timer: 0, err: null };

async function renderLab(key = null) {
  const el = $('view-lab');
  LAB.key = key;
  const paint = () => {
    if (LAB.err) {
      el.innerHTML = `<p class="empty">${esc(LAB.err)}</p>`;
      return;
    }
    if (key) el.innerHTML = LAB.detail ? labDetailHtml(LAB.detail) : '<p class="empty">loading…</p>';
    else el.innerHTML = LAB.panels ? labOverviewHtml(LAB.panels, LAB.at) : '<p class="empty">loading…</p>';
  };

  // Wired before the fetch, so a tap during the first load is not swallowed.
  el.onclick = (ev) => {
    if (ev.target.closest('[data-back]')) { history.back(); return; }
    const card = ev.target.closest('[data-panel]');
    if (card) location.hash = 'lab/' + card.dataset.panel;
  };

  // Show what is already known immediately; a tab switch should never blank.
  if (key && LAB.detail?.key !== key) LAB.detail = null;
  LAB.err = null;
  paint();

  try {
    if (key) {
      LAB.detail = await apiJson('/api/v1/lab/' + encodeURIComponent(key));
    } else {
      const d = await apiJson('/api/v1/lab');
      LAB.panels = d.panels;
      LAB.at = d.generated || Date.now();
    }
  } catch (err) {
    LAB.err = /404/.test(err.message) ? 'That panel is not available to you.' : err.message;
  }
  if (S.view === 'lab' && LAB.key === key) paint();

  // Numbers go stale fast and this page exists to be watched.
  clearInterval(LAB.timer);
  LAB.timer = setInterval(() => {
    if (S.view !== 'lab' || document.hidden) return;
    renderLab(LAB.key);
  }, 30_000);
}

/* --------------------------------------------------------------- cameras */
/*
 * Live frames plus whatever Frigate recorded. The signed image URLs last a
 * day, so the page re-paints the same URL with a `&t=` cache-buster rather
 * than re-fetching the list — `?t=` would land outside the signed path and
 * fail the signature, which is the kind of bug that only shows up live.
 */
const CAM = { list: null, clips: [], filter: 'all', key: null, timer: 0, err: null };

async function loadClips() {
  const q = new URLSearchParams({ limit: '40' });
  if (CAM.filter !== 'all') q.set('label', CAM.filter);
  if (CAM.key) q.set('camera', CAM.key);
  CAM.clips = await apiJson('/api/v1/clips?' + q);
}

function liveRefresh(el) {
  clearInterval(CAM.timer);
  CAM.timer = setInterval(() => {
    if (S.view !== 'cameras' || document.hidden) return;
    for (const img of el.querySelectorAll('img[data-live]')) {
      img.src = img.dataset.live + '&t=' + Date.now();
    }
  }, 9000);
}

async function renderCameras(key = null) {
  const el = $('view-cameras');
  CAM.key = key;
  const paint = () => {
    if (CAM.err) { el.innerHTML = `<p class="empty">${esc(CAM.err)}</p>`; return; }
    if (!CAM.list) { el.innerHTML = '<p class="empty">loading…</p>'; return; }
    el.innerHTML = key
      ? cameraDetailHtml({ camera: key, cameras: CAM.list, clips: CAM.clips, filter: CAM.filter })
      : camerasHtml({ cameras: CAM.list, clips: CAM.clips, filter: CAM.filter });
    liveRefresh(el);
  };

  el.onclick = async (ev) => {
    if (ev.target.closest('[data-back]')) { history.back(); return; }
    const f = ev.target.closest('[data-filter]');
    if (f) {
      CAM.filter = f.dataset.filter;
      await loadClips().catch((e) => { CAM.err = e.message; });
      paint();
      return;
    }
    const clip = ev.target.closest('[data-clip]');
    if (clip && clip.dataset.src) { openPlayer(clip.dataset.title, clip.dataset.src); return; }
    const cam = ev.target.closest('[data-cam]');
    if (cam && !key) location.hash = 'cameras/' + cam.dataset.cam;
  };

  paint();
  try {
    CAM.err = null;
    if (!CAM.list) CAM.list = await apiJson('/api/v1/cameras');
    await loadClips();
  } catch (err) {
    CAM.err = err.message;
  }
  if (S.view === 'cameras' && CAM.key === key) paint();
}

function openPlayer(title, src) {
  const p = $('player');
  p.innerHTML = playerHtml(title, src);
  p.hidden = false;
  p.onclick = (ev) => { if (!ev.target.closest('video')) closePlayer(); };
}
function closePlayer() {
  const p = $('player');
  p.hidden = true;
  p.innerHTML = '';     // stops playback and releases the stream
}

/* ----------------------------------------------------------------- money */
/*
 * Opening this tab costs a passkey. The 403 that says so is not an error to
 * show the user raw — it is the normal first state of the page, so it renders
 * as a lock screen with a button rather than a red banner.
 */
const MONEY = { data: null, locked: false, err: null };

async function renderMoney() {
  const el = $('view-money');
  const paint = () => {
    el.innerHTML = MONEY.locked ? moneyLockedHtml(MONEY.err)
      : MONEY.data ? moneyHtml(MONEY.data)
      : `<p class="empty">${esc(MONEY.err || 'loading…')}</p>`;
  };
  el.onclick = (ev) => {
    if (ev.target.closest('[data-unlock]')) login({ stepUp: true, resume: { view: 'money' } });
  };
  paint();

  const r = await api('/api/v1/finance/overview');
  if (r.status === 403) {
    MONEY.locked = true;
    MONEY.err = 'Your passkey confirms it is you before any balance is shown.';
  } else if (!r.ok) {
    MONEY.locked = false;
    MONEY.err = `Money is unavailable (${r.status}).`;
  } else {
    MONEY.locked = false;
    MONEY.err = null;
    MONEY.data = await r.json();
  }
  if (S.view === 'money') paint();
}

/* ------------------------------------------------------------------- ask */
const ASK = { messages: [], usage: '', busy: false, err: null, thread: `t-${Date.now()}` };

function renderAsk() {
  const el = $('view-ask');
  el.innerHTML = askHtml({ messages: ASK.messages, usage: ASK.usage, error: ASK.err });
  const form = el.querySelector('.askbar');
  const input = $('ask-input');
  form.onsubmit = (ev) => { ev.preventDefault(); send(input.value); };
  el.onclick = async (ev) => {
    const s = ev.target.closest('[data-say]');
    if (s) { send(s.dataset.say); return; }
    const c = ev.target.closest('[data-confirm]');
    if (c) {
      c.disabled = true;
      await act(c.dataset.confirm, c.dataset.service);
    }
  };
  // Stay at the newest message; the input is docked, so this is about the thread.
  const thread = el.querySelector('.thread');
  if (thread) thread.lastElementChild?.scrollIntoView({ block: 'end' });
}

async function send(text) {
  text = String(text || '').trim();
  if (!text || ASK.busy) return;
  ASK.busy = true;
  ASK.err = null;
  ASK.messages.push({ role: 'user', text });
  ASK.messages.push({ role: 'assistant', pending: true });
  renderAsk();
  try {
    const body = {
      thread_id: ASK.thread,
      // The server keeps no history, so the thread is replayed each turn. Only
      // the text goes back: cards are UI, and sending them would invite the
      // model to believe it had already been confirmed.
      messages: ASK.messages.filter((m) => !m.pending)
        .map((m) => ({ role: m.role, content: m.text })),
    };
    const r = await api('/api/v1/chat', { method: 'POST', body: JSON.stringify(body) });
    const d = await r.json().catch(() => ({}));
    ASK.messages.pop();
    if (r.status === 429) {
      ASK.err = 'The assistant has reached its budget for today.';
    } else if (!r.ok) {
      ASK.err = d.error || `The assistant failed (${r.status}).`;
    } else {
      ASK.messages.push({ role: 'assistant', text: d.text, cards: d.cards || [] });
      if (d.usage_today) {
        ASK.usage = `${(d.usage_today.input + d.usage_today.output).toLocaleString()} tokens today`;
      }
    }
  } catch (err) {
    ASK.messages.pop();
    ASK.err = err.message;
  }
  ASK.busy = false;
  renderAsk();
}

/* ----------------------------------------------------------------- shell */
const TABS = [['home', 'Home', 'home'], ['cameras', 'Cameras', 'videocam'], ['lab', 'Lab', 'monitoring'],
              ['money', 'Money', 'account_balance_wallet'], ['ask', 'Ask', 'chat_bubble']];

function renderTabs() {
  const allowed = new Set((S.me.surfaces || []).map((s) => s.name));
  const show = TABS.filter(([k]) => k === 'home' || k === 'ask'
    || (k === 'cameras' && allowed.has('cameras')) || (k === 'lab' && allowed.has('metrics'))
    || (k === 'money' && allowed.has('finance')));
  $('tabs').innerHTML = show.map(([k, label, ic]) =>
    `<button class="${k === S.view ? 'sel' : ''}" data-view="${k}" type="button">${svg(ic)}<span>${label}</span></button>`).join('');
  $('tabs').onclick = (ev) => {
    const b = ev.target.closest('[data-view]');
    if (b) show_(b.dataset.view);   // always the tab's root, never its last detail
  };
}

function show_(route, push = true) {
  // A route is `tab` or `tab/detail` — Lab's panels are real history entries so
  // the phone's back gesture leaves a detail page the way you would expect.
  const [view, sub] = String(route).split('/');
  S.route = route;
  S.view = view;
  // Deep links: the native shell turns casa://camera/front_door into a path,
  // and a plain #lab has to work too.
  if (push && location.hash.slice(1) !== route) history.replaceState({}, '', '#' + route);
  if (!$('view-' + view)) { S.view = 'home'; S.route = 'home'; return show_('home', push); }
  for (const s of document.querySelectorAll('.view')) s.classList.toggle('on', s.id === 'view-' + view);
  // Lab turns the photograph off — see the lab block in styles.css.
  document.body.dataset.view = view;
  renderTabs();
  if (view === 'home') renderHome();
  else if (view === 'lab') renderLab(sub || null);
  else if (view === 'cameras') renderCameras(sub || null);
  else if (view === 'money') renderMoney();
  else if (view === 'ask') renderAsk();
  if (view !== 'cameras') { clearInterval(CAM.timer); closePlayer(); }
}

async function start() {
  boot('checking identity provider…');
  await discover();
  if (location.pathname === '/auth/callback') {
    boot('finishing sign-in…');
    const resume = await finishLogin();
    S.token = sessionStorage.getItem('tok');
    await bootUi();
    if (resume?.entityId) await act(resume.entityId, resume.service, resume.data);
    // A step-up taken to open a tab should land back on that tab, not on Home.
    else if (resume?.view) show_(resume.view);
    return;
  }
  S.token = sessionStorage.getItem('tok');
  if (!S.token) { boot('redirecting to sign in…'); await login(); return; }
  await bootUi();
}

async function bootUi() {
  boot('loading the house…');
  S.me = await apiJson('/api/v1/me');
  S.data = await apiJson('/api/v1/rooms');
  for (const r of S.data.rooms) for (const e of r.entities) S.states.set(e.entity_id, { entity_id: e.entity_id, state: e.state, attributes: e.attributes });
  renderHome();
  renderTabs();
  wire();
  openStream();
  const want = (location.hash.slice(1) || '').toLowerCase();
  if (want && want !== 'home') show_(want, false);
  addEventListener('hashchange', () => {
    const v = (location.hash.slice(1) || 'home').toLowerCase();
    if (v !== S.route) show_(v, false);
  });
  $('boot').hidden = true;
  $('app').hidden = false;
}

start().catch((err) => {
  const b = $('boot');
  b.innerHTML = '<b>casa</b>';
  const s = document.createElement('span');
  s.textContent = err.message || String(err);
  const again = document.createElement('button');
  again.type = 'button'; again.textContent = 'Try again';
  again.onclick = () => { sessionStorage.clear(); location.assign('/'); };
  b.append(s, again);
});
