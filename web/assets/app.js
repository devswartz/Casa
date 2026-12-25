/* Casa — the home app.
 *
 * Auth is a server-side session: the browser holds an httpOnly cookie it
 * cannot read, and this file holds no credential at all. Everything else is
 * the Home screen:
 * it renders whatever /api/v1/rooms returns, so the curated list and the
 * policy decide what exists, never this file.
 */
import './shell.js?v=134';   // desktop sidebar furniture, keyboard, service worker — see shell.js
import { hueOf, svg } from './icons.js?v=134';
import { labDetailHtml, labLibraryCardHtml, labOverviewHtml } from './lab-view.js?v=134';
import { buildsCardHtml, buildsDetailHtml, shipSheetHtml } from './builds-view.js?v=134';
import { maintCaseDetailHtml, maintHtml } from './maint-view.js?v=134';
import { cameraDetailHtml, camerasHtml, liveHtml, olderHtml, playerHtml } from './cameras-view.js?v=134';
import { SPEEDS, clockOf } from './timeline-view.js?v=134';
import { doorFacts, settle, resultText } from './doors.js?v=134';
import { moneyCategoryHtml, moneyHtml, moneyLockedHtml, monthStub } from './money-view.js?v=134';
import { moneyReceiptsHtml } from './receipts-view.js?v=134';
import { appDetailHtml, appsHtml } from './apps-view.js?v=134';
import { actionFailure, detailHtml } from './thing-view.js?v=134';
import { clampLevel, createLevelControl, intent, levelFromX, levelOfState, thumbX } from './slider.js?v=134';
import { createMoviesTab } from './movies-tab.js?v=134';
import { apiHeaders } from './api-headers.js?v=134';
import { createBooksTab } from './books-tab.js?v=134';
import { createBooksPlayer } from './books-player.js?v=134';
import { SECTION_KEY, pickSection, sectionOf, switcherHtml } from './media-view.js?v=134';
import { createMapTab, standDownIfRevoked } from './map-view.js?v=134';
import {
  ago, askHtml, attachVerdict, composerHtml, composerModel, isHeic, MAX_IMAGES, extComposer, extHeadHtml, extViewState, agentOpen, latestTodos, listHtml, logHtml, machineName, md, mergeSessions, wakeButtonHtml, wakeResultHtml,
  browseRowsHtml, newHtml, newProjectHtml, sessionHeadHtml, todoHtml,
} from './claude-view.js?v=134';
import { archiveConfirm, archivedHtml, deleteConfirm, handoffDocHtml, handoffSheetHtml, handoffTarget, movedHtml } from './handoff-view.js?v=134';
import { foldNeeds, needsCount, tabBadgeHtml, wireNeeds } from './needs-view.js?v=134';
import { startBadge, badgeHtml as imBadgeHtml } from './imessage-badge.js?v=134';
import { createNotifier } from './imessage-notify.js?v=134';
import { defaultsHtml, teamPageHtml, teamStripHtml, workerHeadHtml } from './team-view.js?v=134';
import { drainConfirm, machinesSectionHtml, pauseConfirm, updateConfirm } from './machines-view.js?v=134';
import { followDom } from './claude-scroll.js?v=134';
import { connLine, liveSocket } from './claude-live.js?v=134';
import { DraftStore, draftKey, enterSends, guardComposerFocus, patchComposer, restoreText } from './composer.js?v=134';
import { goBack, goTo, landOn, replaceWith } from './claude-nav.js?v=134';
import { ChatCache, earlierQuery, syncQuery } from './claude-cache.js?v=134';
import { askManagerDraft, compactDone, compactSize, composerChipsHtml, limitBanner, readAlongHtml, sessionSheetHtml } from './session-sheet.js?v=134';
import { loadAgentPrefs, localAgentPrefs, pickAgentPrefs, saveAgentPrefs } from './agent-visibility.js?v=134';
import { meterHtml, settingsHtml, sideUsageHtml, usageHtml } from './usage-view.js?v=134';
import { alertsHtml } from './alerts-view.js?v=134';
import { mountFun } from './fun-view.js?v=134';
/* Docs, History, Smart alerts and Wrapped are opened rarely, so they are NOT
   static imports: they load on first use (lazyView / lazyMount below) and stay
   out of the start-up download and the server's modulepreload list
   (src/static.ts). */
import { archiveAllCopy, archiveItems, terminalsHtml, terminalsModel, wireSwipe } from './terminals-view.js?v=134';

const S = { me: null, data: null, states: new Map(), ws: null, view: 'home', route: 'home' };

/* The page behind a tile. `sel` is the set of rooms picked for a vacuum —
   a UI intention, so it lives here and never goes to the server until the
   person presses Clean. */
const THING = { id: null, data: null, sel: [], err: null, timer: 0, pending: 0 };

const $ = (id) => document.getElementById(id);
const boot = (m) => { const b = $('boot-msg'); if (b) b.textContent = m; };
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

/* ------------------------------------------------------------------ auth */
/*
 * There is none, in here. The authorization-code exchange runs on the server
 * and the browser holds an httpOnly `casa_sid` cookie it cannot read — see
 * src/session.ts. This file therefore has no token, no PKCE and no refresh
 * logic; signing in is a navigation, and staying signed in is the cookie.
 *
 * `next` brings you back to the tab you were on, and `resume` (an action you
 * were part way through when a passkey was demanded) rides in sessionStorage,
 * which is fine: it is a UI intention, not a credential.
 */
function login({ stepUp = false, resume = null } = {}) {
  if (resume) sessionStorage.setItem('resume', JSON.stringify(resume));
  const next = '/' + (location.hash || '');
  location.assign(`/auth/login?next=${encodeURIComponent(next)}${stepUp ? '&stepup=1' : ''}`);
}

function takeResume() {
  const r = sessionStorage.getItem('resume');
  sessionStorage.removeItem('resume');
  return r ? JSON.parse(r) : null;
}

async function logout() {
  MOVIES.signedOut();
  await fetch('/auth/logout', {
    method: 'POST', credentials: 'same-origin', headers: { 'X-Casa': '1' },
  }).catch(() => {});
  location.assign('/');
}

/* ------------------------------------------------------------------- api */
async function api(path, opts = {}) {
  const method = (opts.method || 'GET').toUpperCase();
  const r = await fetch(path, { ...opts, credentials: 'same-origin', headers: apiHeaders(method, opts) });
  if (r.status === 401) { login(); throw new Error('signed out'); }
  return r;
}
const apiJson = async (p, o) => { const r = await api(p, o); if (!r.ok) throw new Error(`${p} → ${r.status}`); return r.json(); };

let LAST_BANNER = null; // the newest problem banner, so a failed send can repeat it beside the composer
function banner(msg, kind) {
  document.querySelectorAll('.banner').forEach((b) => b.remove());
  if (!msg) return;
  if (kind !== 'ok') LAST_BANNER = { msg };
  const b = document.createElement('div');
  b.className = 'banner' + (kind ? ' ' + kind : '');
  b.textContent = msg;
  // Whichever tab is in front — it used to always land on Home, so a banner
  // raised from Lab was written into a hidden section and never seen.
  ($('view-' + S.view) || $('view-home')).prepend(b);
  if (kind === 'ok') setTimeout(() => b.remove(), 2600);
}

/* --------------------------------------------------------------- actions */
/** `wanted`: false once a later tap replaced this one, so its refusal is no news. */
async function act(entityId, service, data, wanted = () => true) {
  let r;
  try {
    r = await api('/api/v1/action', {
      method: 'POST', body: JSON.stringify({ entity_id: entityId, service, data, source: 'ui' }),
    });
  } catch (err) {
    banner(`${friendly(entityId)}: casa did not answer (${err.message}).`);
    return false;
  }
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
  if (!r.ok) {
    const why = actionFailure(friendly(entityId), await r.json().catch(() => null));
    if (wanted()) banner(why);
    return false;
  }
  return true;
}

/**
 * A sheet that asks "which one", rather than "are you sure". Its own overlay,
 * not confirmSheet's, because that one's card has a fixed shape and this one
 * needs a scrolling list in the middle of it.
 */
function pickSheet({ title, note, options, onPick }) {
  $('pick-title').textContent = title;
  $('pick-note').textContent = note || '';
  $('pick-note').hidden = !note;
  $('pick-list').innerHTML = options.map((o) =>
    `<li data-pick="${esc(o.id)}"><span class="rn"><b>${esc(o.name)}</b></span></li>`).join('');
  $('pick').hidden = false;
  $('pick-list').onclick = (ev) => {
    const li = ev.target.closest('[data-pick]');
    if (!li) return;
    $('pick').hidden = true;
    onPick(li.dataset.pick);
  };
  $('pick-no').onclick = () => { $('pick').hidden = true; };
}

function confirmSheet({ title, body, yes = 'Confirm', onYes, onNo }) {
  $('sheet-title').textContent = title;
  $('sheet-body').textContent = body;
  $('sheet-yes').textContent = yes;
  $('sheet').hidden = false;
  $('sheet-yes').onclick = () => { $('sheet').hidden = true; onYes(); };
  $('sheet-no').onclick = () => { $('sheet').hidden = true; onNo?.(); };
}

/* window.confirm() for the views. Never the native one: the CasaHub web view has
   no dialog delegate, so there it shows nothing and answers "cancel". */
const askSheet = (body, yes) => new Promise((done) => confirmSheet({ title: `${yes}?`, body, yes, onYes: () => done(true), onNo: () => done(false) }));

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
const VACUUM_WORD = {
  docked: 'Docked', cleaning: 'Cleaning', returning: 'Heading back', paused: 'Paused',
  error: 'Needs a hand', idle: 'Idle', unavailable: 'Offline',
};

function shortName(name, area) {
  let n = String(name).replace(/^Channel \d+ /, '');
  if (n.toLowerCase().startsWith(area.toLowerCase())) n = n.slice(area.length).trim() || n;
  return n;
}

function live(e) {
  const s = S.states.get(e.entity_id);
  return s ? { state: s.state, attributes: s.attributes || {} } : { state: e.state, attributes: e.attributes || {} };
}

/* A slider being dragged (or just let go of) is the source of truth for its own
   tile until the server's echo has settled; see slider.js. */
const SLIDERS = new Map();
function levelOf(e) {
  const c = SLIDERS.get(e.entity_id);
  if (c?.active && c.shown != null) return c.shown;
  return e.dimmable ? levelOfState(live(e)) : null;
}

/* Exported so tools/design/shot.mjs can photograph real tiles with real
   glyphs and real hues, rather than a copy of this markup that drifts. */
export function tile(e, area, wide) {
  const l = live(e);
  const dead = l.state === 'unavailable';
  const action = e.domain === 'script' || e.domain === 'scene';
  const on = !dead && ON.has(l.state);
  const [hue, darkInk] = hueOf(e);
  const lvl = on ? levelOf(e) : null;
  let label = dead ? 'Offline' : on ? 'On' : 'Off';
  if (action) label = 'Turn off';
  // Guest-facing copy: `returning` and `error` are Home Assistant's words,
  // not words anyone says. The tile opens the robot's own page anyway.
  if (e.domain === 'vacuum') label = VACUUM_WORD[l.state] || 'Idle';
  const cls = ['tile', on ? 'on' : '', dead ? 'dead' : '', wide ? 'wide' : '',
               action ? 'act' : '', darkInk ? 'darkink' : ''].filter(Boolean).join(' ');
  // Beside the icon sits either the slider or the state word, never both: the
  // slider already says what "35%" said, and dropping the line shortens the tile.
  const ctl = lvl
    ? `<span class="lvl" role="slider" aria-label="Brightness" aria-valuemin="1" aria-valuemax="100"
         aria-valuenow="${lvl}" aria-valuetext="${lvl}%" tabindex="0" style="--p:${lvl}"><i></i><u></u></span>`
    : `<s>${esc(label)}</s>`;
  return `<button class="${cls}" style="--h:${hue}" data-entity="${esc(e.entity_id)}" data-domain="${e.domain}"
            ${e.step_up_required ? 'data-secure="1"' : ''} ${e.dimmable ? 'data-dim="1"' : ''} type="button">
      <span class="chip">${svg(e.icon)}</span>
      <b class="nm">${esc(shortName(e.name, area))}</b>
      ${ctl}
    </button>`;
}

function renderHome() {
  // `home/<entity_id>` is a thing's own page; it owns the view while it is up.
  if (String(S.route).includes('/')) return paintThing();
  // Rebuilding Home replaces the slider under the finger (pointer capture is
  // lost, the thumb jumps). Hold the repaint until the drag is over; the
  // reconcile after release repaints.
  if ([...SLIDERS.values()].some((c) => c.dragging)) return;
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

  // Plain text: document.title shows markup literally (it read "Casa — <b>1 on</b> · …").
  const bits = [
    lit.length ? `${lit.length} on` : 'Nothing on',
    unlocked.length ? `${shortName(unlocked[0].name, 'Outside').toLowerCase()} unlocked` : 'everything locked',
    gOpen ? 'garage open' : 'garage closed',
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
  // The TV remote (#tv) is a Home card, not a More entry (Devon, 2026-12-17). Same gate as Play on TV
  // (the `media` surface: Devon and Vida, src/tv-routes.ts), so Vida sees it too.
  const tvCard = (S.me?.surfaces || []).some((x) => x.name === 'media')
    ? `<button class="climate glass tvcard" data-go="tv" type="button"><span class="chip">${svg('tv')}</span>
      <span class="ct"><b>TV</b><s>Power, apps and remote</s></span>${svg('chevron_right')}</button>` : '';
  document.title = 'Casa — ' + bits.filter(Boolean).join(' · ');
  $('view-home').innerHTML = `
    <div class="house glass">
      <button class="hc ${unlocked.length ? 'warn' : 'ok'}" data-act="lock" type="button">
        <span class="chip">${svg('lock')}</span>
        <b>${unlocked.length ? 'Unlocked' : 'Locked'}</b><s>${unlocked.length ? 'Lock or unlock' : 'Front &amp; back'}</s></button>
      <button class="hc ${gOpen ? 'warn' : ''}" data-act="garage" type="button">
        <span class="chip">${svg('garage')}</span>
        <b>${gOpen ? 'Open' : 'Closed'}</b><s>Garage</s></button>
      <button class="hc lights" data-act="alloff" type="button">
        <span class="chip">${svg('lightbulb')}</span><b>All off</b><s>Lights</s></button>
    </div>
    ${tvCard}
    ${climate ? `<section class="climate glass" data-thing="${esc(climate.entity_id)}">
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
    <p class="whoami">Signed in as ${esc(S.me?.user || '')}<button data-signout="1" type="button">Sign out</button></p>
  `;
  $('view-home').dataset.lockUp = lockUp ? lockUp.entity_id : '';
  $('view-home').dataset.allOff = allOff ? allOff.entity_id : '';
  $('view-home').dataset.garage = garage ? garage.entity_id : '';
  $('view-home').dataset.locks = locks.map((e) => e.entity_id).join(',');
  $('view-home').dataset.climate = climate ? climate.entity_id : '';
}

/* ------------------------------------------------------------- a thing --
 *
 * The page behind a tile, for the two domains that have more to say than
 * on/off. It is a route (`home/<entity_id>`), not an overlay, so the phone's
 * back gesture leaves it the way it leaves a Lab panel.
 *
 * Everything it shows is shaped by /api/v1/thing/:id. Everything it does goes
 * back out through act() — the same policy, step-up and audit path as a tap
 * on the Home screen.
 */
function paintThing() {
  const el = $('view-home');
  if (THING.err) { el.innerHTML = `<p class="empty">${esc(THING.err)}</p>`; return; }
  // A failed tap raises its banner and then repaints to put the old chip back:
  // the banner has to survive that, and the 30-second re-read after it.
  const said = el.querySelector(':scope > .banner');
  el.innerHTML = detailHtml(THING.data, THING.sel);
  if (said) el.prepend(said);
}

async function renderThing(id) {
  if (THING.id !== id) { THING.id = id; THING.data = null; THING.sel = []; banner(); }
  THING.err = null;
  paintThing();
  try {
    const d = await apiJson('/api/v1/thing/' + encodeURIComponent(id));
    if (THING.id !== id) return;                    // navigated away mid-fetch
    THING.data = d;
    // Drop a room that has gone (a remapped vacuum) rather than cleaning it.
    if (d.kind === 'vacuum') {
      const live = new Set(d.rooms.map((r) => r.area_id));
      THING.sel = THING.sel.filter((a) => live.has(a));
    }
  } catch (err) {
    THING.err = /404/.test(err.message) ? 'That is not something you can open.' : err.message;
  }
  if (S.view === 'home' && THING.id === id) paintThing();

  // A robot part way through a room changes every few seconds; a thermostat
  // does not. Both are cheap, and the page is only up while it is looked at.
  clearInterval(THING.timer);
  THING.timer = setInterval(() => {
    if (S.view !== 'home' || !THING.id || document.hidden) return;
    refreshThing();
  }, THING.data?.busy ? 10_000 : 30_000);
}

/** Re-read the open page without blanking it. */
async function refreshThing() {
  const id = THING.id;
  if (!id) return;
  clearTimeout(THING.pending);
  try {
    const d = await apiJson('/api/v1/thing/' + encodeURIComponent(id));
    if (THING.id !== id || S.view !== 'home') return;
    THING.data = d;
    paintThing();
  } catch { /* the periodic timer will try again */ }
}

/** Taps inside a thing's page. */
async function thingClick(ev) {
  const d = THING.data;
  if (!d) return;
  const id = d.entity_id;

  const room = ev.target.closest('[data-room]');
  if (room) {
    const a = room.dataset.room;
    THING.sel = THING.sel.includes(a) ? THING.sel.filter((x) => x !== a) : [...THING.sel, a];
    paintThing();
    return;
  }
  if (ev.target.closest('[data-clean]')) {
    if (!THING.sel.length) return;
    const names = d.rooms.filter((r) => THING.sel.includes(r.area_id)).map((r) => r.name);
    const ok = await act(id, 'clean_area', { cleaning_area_id: [...THING.sel] });
    if (ok) {
      banner(names.length === 1 ? `Off to the ${names[0].toLowerCase()}.` : `Off to clean ${names.length} rooms.`, 'ok');
      THING.sel = [];
      setTimeout(refreshThing, 2500);
    }
    return;
  }
  const vac = ev.target.closest('[data-vac]');
  if (vac) {
    const service = vac.dataset.vac;
    if (await act(id, service)) setTimeout(refreshThing, 2000);
    return;
  }
  /* One-of-many settings. The chosen chip latches NOW and the re-read is the
     real answer, because the robot is polled: a suction change took 25
     seconds to come back through Home Assistant, and a chip that springs
     back to the old value in the meantime looks like a failed tap. */
  const pick = [
    ['fan', 'set_fan_speed', 'fan_speed', 'fan_speed'],
    ['mode', 'set_hvac_mode', 'hvac_mode', 'mode'],
    ['fanmode', 'set_fan_mode', 'fan_mode', 'fan_mode'],
    ['preset', 'set_preset_mode', 'preset_mode', 'preset'],
  ].map(([attr, service, arg, field]) => [ev.target.closest(`[data-${attr}]`), attr, service, arg, field])
    .find(([el]) => el);
  if (pick) {
    const [el, attr, service, arg, field] = pick;
    const chosen = el.dataset[attr];
    const was = d[field];
    d[field] = chosen;
    banner();                     // the last tap's failure is not this one's
    paintThing();
    // The answer may take ten seconds (a preset is confirmed first): by then the
    // page may be gone, re-read, or a later tap may be the one that counts.
    const tap = THING.tap = {};
    const last = () => THING.tap === tap;
    if (await act(id, service, { [arg]: chosen }, last)) setTimeout(refreshThing, 4000);
    else if (last() && S.view === 'home' && THING.id === id && THING.data) {
      THING.data[field] = was;
      paintThing();
      refreshThing();             // `was` may itself be a tap that never took
    }
    return;
  }

  const temp = ev.target.closest('[data-temp]');
  if (temp && d.kind === 'climate') {
    const [which, byRaw] = temp.dataset.temp.split(':');
    const by = Number(byRaw);
    const t = d.target;
    const clamp = (v) => Math.max(t.min, Math.min(t.max, v));
    // heat_cool keeps the pair in low/high and leaves `temperature` null, so
    // both ends must be sent together or HA rejects the call.
    const data = t.kind === 'range'
      ? {
        target_temp_low: clamp(Math.round(t.low) + (which === 'low' ? by : 0)),
        target_temp_high: clamp(Math.round(t.high) + (which === 'high' ? by : 0)),
      }
      : { temperature: clamp(Math.round(t.value ?? 70) + by) };
    if (t.kind === 'range' && data.target_temp_low >= data.target_temp_high) return;
    // Move the number now; the refresh a moment later is the real answer.
    if (t.kind === 'range') { t.low = data.target_temp_low; t.high = data.target_temp_high; }
    else t.value = data.temperature;
    paintThing();
    if (await act(id, 'set_temperature', data)) setTimeout(refreshThing, 1500);
  }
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
    if (ev.target.closest('[data-signout]')) return logout();
    if (ev.target.closest('[data-back]')) return history.back();
    // A thing's own page is a different set of controls entirely.
    if (String(S.route).includes('/')) return thingClick(ev);
    const tvc = ev.target.closest('[data-go="tv"]');
    if (tvc) { show_('tv'); return; }
    const hc = ev.target.closest('[data-act]');
    if (hc) return houseAction(hc.dataset.act);
    // The climate card opens its page; its +/− steppers are handled above and
    // never reach here, so the two do not fight over the same tap.
    const thing = ev.target.closest('[data-thing]');
    if (thing) { location.hash = 'home/' + thing.dataset.thing; return; }
    if (ev.target.closest('.lvl')) return;   // the slider owns its own taps
    const t = ev.target.closest('.tile');
    if (!t || t.dataset.dragged === '1') return;
    await tileAction(t);
  });
  /* Brightness: see slider.js for the rules, styles.css (.lvl) for the look.
   *
   * A visible horizontal slider inside the lit tile. `touch-action: pan-y` lets
   * the page scroll when you drag up and down over it while horizontal movement
   * is ours. A touch only becomes a drag once it has moved 4px and MORE sideways
   * than up or down (slider.js `intent`); until then it may still be a tap, which
   * jumps to that level, and if it goes vertical first it is a scroll and this
   * touch changes nothing. Once it is a drag, touchmove's default is prevented so
   * the browser cannot take the touch for a scroll halfway through (on iOS that
   * arrived as a pointercancel after the first value had gone out). A mouse
   * starts at once.
   */
  const trackOf = (id) => $('view-home').querySelector(`.tile[data-entity="${CSS.escape(id)}"] .lvl`);
  const ctlFor = (tile) => {
    const id = tile.dataset.entity;
    let c = SLIDERS.get(id);
    if (c) return c;
    c = createLevelControl({
      send: (pct) => act(id, 'turn_on', { brightness_pct: pct }),
      now: () => performance.now(),
      setTimer: (fn, ms) => setTimeout(fn, ms),
      clearTimer: (h) => clearTimeout(h),
      interval: 120,
      onValue: (v) => {
        const el = trackOf(id);
        if (!el) return;
        el.style.setProperty('--p', String(v));
        el.setAttribute('aria-valuenow', String(v));
        el.setAttribute('aria-valuetext', v + '%');
        el.closest('.tile').dataset.pct = v + '%';      // the readout (styles.css)
      },
    });
    SLIDERS.set(id, c);
    return c;
  };
  // Once the light has reported the value (or the hold ran out) the server's own
  // value is what the tile shows. The confirming push repaints Home by itself;
  // this is for the hold running out with no push at all.
  const reconcile = (id) => setTimeout(() => {
    const c = SLIDERS.get(id);
    if (c?.active) return reconcile(id);
    if (S.view !== 'home') return;
    const had = document.activeElement?.closest?.('.tile[data-entity]')?.dataset.entity;
    renderHome();                            // rebuilds the tile, which drops data-pct
    if (had) trackOf(had)?.focus({ preventScroll: true });
  }, 400);
  const finish = async (id, c, cancelled = false) => {
    const r = await (cancelled ? c.cancel() : c.end());
    // A failure: act() raised the banner and the thumb is already back on the last
    // accepted value. No repaint here, which would wipe the banner it just raised.
    if (!r.ok) { delete trackOf(id)?.closest('.tile')?.dataset.pct; return; }
    reconcile(id);
  };
  let slide = null;
  const begin = (s, ev) => {
    s.live = true;
    s.c.begin(s.from);
    s.c.move(levelFromX(ev.clientX, s.rect, { grab: s.grab }));
  };
  $('view-home').addEventListener('pointerdown', (ev) => {
    const track = ev.target.closest('.lvl');
    if (!track || (ev.pointerType === 'mouse' && ev.button !== 0) || slide) return;
    ev.stopPropagation();
    const tile = track.closest('.tile');
    const rect = track.getBoundingClientRect();
    const from = Number(track.getAttribute('aria-valuenow')) || 1;
    // Grabbing the thumb keeps its offset from the finger; anywhere else jumps.
    const tx = rect.left + thumbX(from, rect.width);
    const grab = Math.abs(ev.clientX - tx) <= 22 ? ev.clientX - tx : 0;
    slide = { track, tile, c: ctlFor(tile), id: tile.dataset.entity, pid: ev.pointerId, rect, grab, from, x0: ev.clientX, y0: ev.clientY, live: false, scroll: false };
    track.setPointerCapture?.(ev.pointerId);
    if (ev.pointerType === 'mouse') { ev.preventDefault(); begin(slide, ev); }
  });
  $('view-home').addEventListener('pointermove', (ev) => {
    if (!slide || ev.pointerId !== slide.pid) return;
    if (slide.scroll) return;
    if (!slide.live) {
      const k = intent(ev.clientX - slide.x0, ev.clientY - slide.y0);
      if (k === 'scroll') slide.scroll = true;      // the page's; this touch sends nothing, not even a tap
      if (k === 'slide') begin(slide, ev);
      return;
    }
    slide.c.move(levelFromX(ev.clientX, slide.rect, { grab: slide.grab }));
  });
  // Non-passive on purpose: preventDefault is what stops a scroll starting mid-drag.
  $('view-home').addEventListener('touchmove', (ev) => { if (slide?.live && ev.cancelable) ev.preventDefault(); }, { passive: false });
  const up = (ev) => {
    if (!slide || ev.pointerId !== slide.pid) return;
    const s = slide; slide = null;
    s.tile.dataset.dragged = '1';              // the click that follows is not a tap on the tile
    setTimeout(() => { s.tile.dataset.dragged = '0'; }, 120);
    if (s.scroll) return;                      // it was a scroll: nothing was sent, nothing changes
    if (ev.type === 'pointercancel') {         // the browser took the touch: send nothing more
      if (s.live) finish(s.id, s.c, true);     // ...but show what was already sent, not the start
      return;
    }
    if (!s.live) { s.grab = 0; begin(s, ev); }     // a tap: jump to that level
    finish(s.id, s.c);
  };
  for (const e of ['pointerup', 'pointercancel']) $('view-home').addEventListener(e, up);
  // Keyboard, because a slider that only works by touch is not a control.
  const keyTimers = new Map();
  $('view-home').addEventListener('keydown', (ev) => {
    const track = ev.target.closest?.('.lvl');
    if (!track) return;
    const now = Number(track.getAttribute('aria-valuenow'));
    const to = { ArrowRight: now + 5, ArrowUp: now + 5, ArrowLeft: now - 5, ArrowDown: now - 5,
      PageUp: now + 10, PageDown: now - 10, Home: 1, End: 100 }[ev.key];
    if (to == null) return;
    ev.preventDefault();
    const tile = track.closest('.tile');
    const id = tile.dataset.entity;
    const c = ctlFor(tile);
    if (!c.dragging) c.begin(now);
    c.move(clampLevel(to));
    clearTimeout(keyTimers.get(id));
    keyTimers.set(id, setTimeout(() => { keyTimers.delete(id); finish(id, c); }, 250));
  });
}

async function tileAction(t) {
  const id = t.dataset.entity, domain = t.dataset.domain;
  const e = { entity_id: id, domain };
  const on = t.classList.contains('on');
  if (t.dataset.secure) {
    return confirmSheet({
      title: `${on ? 'Turn off' : 'Turn on'} ${friendly(id)}?`,
      body: 'This one is confirmed every time, then checked against your passkey.',
      yes: on ? 'Turn off' : 'Turn on',
      onYes: () => act(id, on ? 'turn_off' : 'turn_on'),
    });
  }
  if (domain === 'script' || domain === 'scene') { if (await act(id, 'turn_on')) banner(`${friendly(id)} — done.`, 'ok'); return; }
  // A vacuum opens its page instead of toggling: "docked" is not the useful
  // thing to know about it, and one tap should not send it off round the
  // whole house when the room you meant is one of nine.
  if (domain === 'vacuum') { location.hash = 'home/' + id; return; }
  if (domain === 'media_player') return act(id, 'media_play_pause');
  await act(id, on ? 'turn_off' : 'turn_on');
}

/**
 * The doors: each lock with what Home Assistant says it is now, and the move
 * that undoes it. Locking is one tap; UNLOCKING is always confirmed first (an
 * in-page sheet, not window.confirm). Either way the answer shown is what the
 * lock REPORTS afterwards, or a plain failure; never "done" on a guess.
 * Who and when is already on the audit row of POST /api/v1/action.
 */
function doorsSheet() {
  const h = $('view-home').dataset;
  const doors = (h.locks || '').split(',').filter(Boolean).map((id) => ({ id, name: friendly(id) }));
  const paint = () => {
    $('pick-title').textContent = 'Doors';
    const anyUnlocked = doors.some((d) => live({ entity_id: d.id, state: '' }).state !== 'locked');
    $('pick-note').hidden = false;
    $('pick-note').textContent = doors.length ? 'What each lock reports right now.' : 'No locks are available.';
    const html = doors.map((d) => {
      const f = doorFacts(live({ entity_id: d.id, state: '' }).state);
      const btn = (v, label) => `<button type="button" class="dbtn ${v === 'unlock' ? 'un' : ''}" data-door="${esc(d.id)}" data-do="${v}">${label}</button>`;
      return `<li class="door ${f.tone}"><span class="rn"><b>${esc(d.name)}</b><s>${esc(f.word)}</s></span>
        <span class="dacts">${f.canLock ? btn('lock', 'Lock') : ''}${f.canUnlock ? btn('unlock', 'Unlock') : ''}</span></li>`;
    }).join('') + (anyUnlocked && h.lockUp
      ? `<li class="door"><span class="rn"><b>Lock everything</b><s>The Lock up shortcut</s></span>
         <span class="dacts"><button type="button" class="dbtn" data-lockall="1">Lock up</button></span></li>` : '');
    if ($('pick-list').dataset.html !== html) { $('pick-list').dataset.html = html; $('pick-list').innerHTML = html; }
  };
  const run = async (id, verb) => {
    const name = friendly(id);
    $('pick').hidden = true;
    banner(`${verb === 'unlock' ? 'Unlocking' : 'Locking'} ${name}…`, 'ok');
    if (!await act(id, verb)) return;            // act() already said why, in words
    const r = await settle(() => live({ entity_id: id, state: '' }).state, verb === 'unlock' ? 'unlocked' : 'locked');
    banner(resultText(name, verb, r), r.ok ? 'ok' : '');
  };
  paint();
  $('pick').hidden = false;
  $('pick-no').onclick = () => { $('pick').hidden = true; };
  $('pick-list').onclick = (ev) => {
    if (ev.target.closest('[data-lockall]')) {
      $('pick').hidden = true;
      return (async () => {
        if (!await act(h.lockUp, 'turn_on')) return;
        const bad = [];
        for (const d of doors) {
          const r = await settle(() => live({ entity_id: d.id, state: '' }).state, 'locked');
          if (!r.ok) bad.push(resultText(d.name, 'lock', r));
        }
        banner(bad.length ? bad.join(' ') : 'Everything is locked.', bad.length ? '' : 'ok');
      })();
    }
    const b = ev.target.closest('[data-door]');
    if (!b) return;
    const id = b.dataset.door, verb = b.dataset.do;
    if (verb === 'lock') return run(id, 'lock');
    $('pick').hidden = true;
    confirmSheet({
      title: `Unlock ${friendly(id)}?`,
      body: 'The door will unlock. This is always confirmed first, and is recorded with your name.',
      yes: 'Unlock', onYes: () => run(id, 'unlock'),
    });
  };
  // The locks report while the sheet is open (locking -> locked): keep the words true.
  clearInterval(doorsSheet.t);
  doorsSheet.t = setInterval(() => { if ($('pick').hidden) clearInterval(doorsSheet.t); else paint(); }, 800);
}

async function houseAction(kind) {
  const h = $('view-home').dataset;
  if (kind === 'alloff') { if (await act(h.allOff, 'turn_on')) banner('All lights off.', 'ok'); return; }
  if (kind === 'garage') {
    const open = h.garage && ON.has(live({ entity_id: h.garage, state: '' }).state);
    return confirmSheet({
      title: open ? 'Close the garage?' : 'Open the garage?',
      body: 'The garage is always confirmed before it moves.',
      yes: open ? 'Close' : 'Open',
      onYes: () => act(h.garage, open ? 'close_cover' : 'open_cover'),
    });
  }
  if (kind === 'lock') return doorsSheet();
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
  // No credential in the URL: the cookie rides along on a same-origin upgrade.
  const ws = new WebSocket(`${proto}://${location.host}/api/v1/stream`);
  S.ws = ws;
  let pending = null;
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.type === 'snapshot') for (const s of m.states) S.states.set(s.entity_id, s);
    else if (m.type === 'state') S.states.set(m.state.entity_id, m.state);
    // A slider let go of holds its value until the light reports it (slider.js `echo`).
    for (const s of m.type === 'snapshot' ? m.states : m.type === 'state' ? [m.state] : []) SLIDERS.get(s.entity_id)?.echo(levelOfState(s));
    // A thing's page is built server-side from its whole machine — the dock,
    // the consumables, the current room — so a change to it is a re-read, not
    // a repaint. Debounced, because a vacuum setting off fires several.
    if (THING.id && m.type === 'state' && m.state.entity_id === THING.id) {
      clearTimeout(THING.pending);
      THING.pending = setTimeout(refreshThing, 1200);
    }
    // A person or a tracker moving is People's cue to re-read itself at once,
    // rather than waiting out the rest of its 20-second poll.
    if (m.type === 'state') MAP.onState(m.state.entity_id);
    // ...and casa's OWN push, for the points Home Assistant never sees: the
    // iOS collector writes straight into casa's store, so a drive produced no
    // state event of any kind and the dot only moved on the timer. The frame
    // carries the person keys this viewer is allowed to see and nothing else.
    // See src/nudge.ts. An unknown `type` is ignored by everything above it,
    // which is what lets a phone running a cached copy of this file keep
    // working.
    if (m.type === 'people') MAP.onPush(m.keys);
    // Coalesce: HA can burst a dozen changes when a scene runs.
    clearTimeout(pending);
    pending = setTimeout(() => { if (S.view === 'home') renderHome(); }, 120);
  };
  ws.onclose = () => setTimeout(openStream, 4000);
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
const LAB = { panels: null, actions: [], links: [], detail: null, key: null, at: 0, timer: 0, err: null, lib: undefined, builds: undefined, ship: null };

/*
 * Lab → Builds (web/assets/builds-view.js, docs/builds.md). `LAB.builds` is
 * GET /api/builds: undefined while loading, null when not this person's (404:
 * no card), {err} when it failed (said on the card).
 */
async function loadBuilds(app = null) {
  try {
    const r = await api('/api/builds' + (app ? '?app=' + encodeURIComponent(app) : ''));
    if (r.status === 404 && !app) return null;
    const d = await r.json().catch(() => ({}));
    if (!r.ok) return { err: d.reason || d.error || `HTTP ${r.status}` };
    return d;
  } catch (e) { return { err: e.message }; }
}

/* The Ship sheet lives in the Lab view itself, so a repaint redraws it from LAB.ship. */
function shipPaint(el) {
  el.querySelector('[data-bsheet]')?.remove();
  if (LAB.ship) el.insertAdjacentHTML('beforeend', shipSheetHtml(LAB.ship));
}

async function shipClick(ev, el) {
  const open = ev.target.closest('[data-bship]');
  if (open) {
    const key = open.dataset.bship;
    const row = (LAB.builds?.apps || []).find((r) => r.key === key);
    LAB.ship = { app: key, name: row?.name || key, refs: ['main'], ref: 'main', msg: 'Loading tags…', kind: '' };
    shipPaint(el);
    try {
      const r = await api(`/api/builds/${encodeURIComponent(key)}/refs`);
      const d = await r.json().catch(() => ({}));
      if (LAB.ship?.app !== key) return true;
      LAB.ship = { ...LAB.ship, refs: d.refs || ['main'], msg: r.ok ? '' : `Tags unavailable (${d.reason || r.status}); main only.`, kind: r.ok ? '' : 'bad' };
    } catch (e) { if (LAB.ship) LAB.ship = { ...LAB.ship, msg: `Tags unavailable: ${e.message}`, kind: 'bad' }; }
    shipPaint(el);
    return true;
  }
  const sheet = ev.target.closest('[data-bsheet]');
  if (!sheet) return false;
  if (ev.target.closest('[data-bno]') || ev.target === sheet) { const done = LAB.ship?.done; LAB.ship = null; shipPaint(el); if (done) renderLab(LAB.key); return true; }
  if (ev.target.closest('[data-byes]') && LAB.ship && !LAB.ship.busy) {
    const ref = sheet.querySelector('[data-bref]')?.value || 'main';
    LAB.ship = { ...LAB.ship, ref, busy: true, msg: 'Asking GitHub to start the workflow…', kind: '' };
    shipPaint(el);
    try {
      const r = await api(`/api/builds/${encodeURIComponent(LAB.ship.app)}/dispatch`, { method: 'POST', body: JSON.stringify({ ref }) });
      const d = await r.json().catch(() => ({}));
      LAB.ship = r.ok
        ? { ...LAB.ship, busy: false, done: true, kind: 'ok', url: d.url, msg: `Started from ${d.ref}.${d.note ? ' ' + d.note : ''} The row shows it as queued until the pipeline reports.` }
        : { ...LAB.ship, busy: false, kind: 'bad', msg: `Not started: ${d.reason || d.error || `HTTP ${r.status}`}` };
    } catch (e) { LAB.ship = { ...LAB.ship, busy: false, kind: 'bad', msg: `Not started: ${e.message}` }; }
    shipPaint(el);
    return true;
  }
  return true;
}

/*
 * Renewing the agent's login. Three taps, a browser trip, and a paste.
 *
 * The URL is kept on LAB.detail so a repaint cannot lose it, and the Lab
 * auto-refresh is suppressed on this page for the same reason — being halfway
 * through this with a dead credential is the worst possible moment to have the
 * page redraw itself.
 *
 * Returns true when it handled the event.
 */
async function agentFlowClick(ev, paint) {
  const root = ev.target.closest('[data-aflow]');
  if (!root) return false;
  const msg = (t, cls) => {
    const el = root.querySelector('[data-amsg]');
    if (el) { el.textContent = t || ''; el.className = `amsg${cls ? ' ' + cls : ''}`; }
  };
  const run = async (btn, path, body) => {
    btn.disabled = true;
    msg('Working…');
    try {
      const r = await api(path, { method: 'POST', body: JSON.stringify(body || {}) });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) { msg(d.detail || d.error || `That failed (${r.status}).`, 'bad'); return null; }
      return d;
    } catch (e) {
      msg(e.message, 'bad');
      return null;
    } finally {
      btn.disabled = false;
    }
  };

  const start = ev.target.closest('[data-astart]');
  if (start) {
    msg('Asking claude-agent for a sign-in link — this can take 15 seconds.');
    const d = await run(start, '/api/v1/agent/flow/start');
    if (d) {
      if (!d.url) { msg(d.detail || 'The service started a flow but gave no link.', 'bad'); return true; }
      LAB.detail = { ...LAB.detail, flowState: { url: d.url, age: d.age ?? 0 } };
      paint();
      banner('Sign-in link ready.', 'ok');
    }
    return true;
  }

  const copy = ev.target.closest('[data-acopy]');
  if (copy) {
    const url = LAB.detail?.flowState?.url;
    if (url) {
      try {
        await navigator.clipboard.writeText(url);
        msg('Link copied.', 'ok');
      } catch {
        // Clipboard is permission-gated in a web view; the link is right there.
        msg('Could not copy — long-press the link instead.', 'bad');
      }
    }
    return true;
  }

  const submit = ev.target.closest('[data-asubmit]');
  if (submit) {
    const input = root.querySelector('[data-acode]');
    const code = (input?.value || '').trim();
    if (!code) { msg('Paste the code Claude gave you first.', 'bad'); return true; }
    const d = await run(submit, '/api/v1/agent/flow/code', { code });
    if (d) {
      if (input) input.value = '';
      const l = d.login || {};
      if (l.expired || !l.readable) {
        msg(d.flow?.detail || 'The code was not accepted. Start again and use a fresh link.', 'bad');
      } else {
        const days = l.days_left == null ? null : Math.floor(l.days_left);
        msg(`Signed in. The login now lasts ${days == null ? 'a while' : days + ' days'}.`, 'ok');
        banner('Agent login renewed.', 'ok');
        LAB.detail = { ...LAB.detail, flowState: null };
        // Re-read so the stats row above agrees with the message.
        renderLab('agent');
      }
    }
    return true;
  }

  const cancel = ev.target.closest('[data-acancel]');
  if (cancel) {
    const d = await run(cancel, '/api/v1/agent/flow/cancel');
    if (d) {
      LAB.detail = { ...LAB.detail, flowState: null };
      paint();
      msg('Flow cancelled. The existing login is untouched.', 'ok');
    }
    return true;
  }

  return false;
}

/* Lab → Maintenance: a case's timeline is fetched when it is opened. */
async function maintCase(d) {
  const box = d.querySelector('[data-mdetail]');
  if (!box || box.dataset.loaded) return;
  box.dataset.loaded = '1';
  try { box.innerHTML = maintCaseDetailHtml(await apiJson('/api/v1/maint/cases/' + d.dataset.mcase)); }
  catch (err) { box.innerHTML = `<p class="empty">${esc(err.message)}</p>`; }
}

async function renderLab(key = null) {
  const el = $('view-lab');
  LAB.key = key;
  const paint = () => {
    if (LAB.err) {
      el.innerHTML = `<p class="empty">${esc(LAB.err)}</p>`;
      return;
    }
    // Lab → Maintenance: read-only, its own renderer (maint-view.js). A push
    // deep link casa://lab/maintenance/case/<id> opens that case.
    if (key === 'maintenance') {
      const m = /^#?lab\/maintenance\/case\/(\d+)/.exec(location.hash);
      const open = [...el.querySelectorAll('details.mnt-case[open]')].map((x) => Number(x.dataset.mcase));
      el.innerHTML = maintHtml(LAB.detail, Date.now(), m ? Number(m[1]) : null);
      for (const id of open) { const d = el.querySelector(`details[data-mcase="${id}"]`); if (d) d.open = true; }
      for (const d of el.querySelectorAll('details.mnt-case[open]')) void maintCase(d);
      return;
    }
    if (key === 'builds') el.innerHTML = buildsDetailHtml(LAB.builds, LAB.detail?.events || []);
    else if (key) el.innerHTML = LAB.detail ? labDetailHtml(LAB.detail) : '<p class="empty">loading…</p>';
    else el.innerHTML = LAB.panels ? labOverviewHtml(LAB.panels, LAB.at, LAB.actions, LAB.links) + buildsCardHtml(LAB.builds) : '<p class="empty">loading…</p>';
    shipPaint(el);
  };

  // <details> toggle does not bubble: one capturing listener, added once.
  if (!el.dataset.mtoggle) {
    el.dataset.mtoggle = '1';
    el.addEventListener('toggle', (ev) => { if (ev.target.matches?.('details.mnt-case') && ev.target.open) void maintCase(ev.target); }, true);
    // The Library card's pictures fade in; one that fails is dropped, leaving its type label.
    el.addEventListener('load', (ev) => { if (ev.target.classList?.contains('libtimg')) ev.target.classList.add('in'); }, true);
    el.addEventListener('error', (ev) => { if (ev.target.classList?.contains('libtimg')) ev.target.remove(); }, true);
  }

  // Wired before the fetch, so a tap during the first load is not swallowed.
  el.onclick = async (ev) => {
    if (ev.target.closest('[data-back]')) { history.back(); return; }
    if (await shipClick(ev, el)) return;
    // The one thing Lab does rather than shows. It is a real Claude Code
    // session on CT105, so the button says what happened and then goes quiet:
    // the script returns nothing to report, and the session is connected to
    // from the Claude app, not from here.
    // A `goto` action just opens a panel. Checked before the service action so
    // a button carrying neither id cannot fall through to `act(undefined)`.
    const go = ev.target.closest('[data-labgoto]');
    if (go) { ev.preventDefault(); location.hash = 'lab/' + go.dataset.labgoto; return; }
    const run = ev.target.closest('[data-labact]');
    if (run) {
      run.disabled = true;
      const ok = await act(run.dataset.labact, run.dataset.service || 'turn_on');
      run.disabled = false;
      banner(ok ? 'Agent starting on claude-agent.' : 'That did not start.', ok ? 'ok' : undefined);
      return;
    }
    if (await agentFlowClick(ev, paint)) return;
    const card = ev.target.closest('[data-panel]');
    if (card) location.hash = 'lab/' + card.dataset.panel;
  };

  // Show what is already known immediately; a tab switch should never blank.
  if (key && LAB.detail?.key !== key) LAB.detail = null;
  LAB.err = null;
  paint();

  try {
    if (key === 'maintenance') {
      LAB.detail = { ...(await apiJson('/api/v1/maint/overview')), key: 'maintenance' };
    } else if (key === 'builds') {
      const b = await loadBuilds();
      LAB.builds = b;
      if (b === null) throw new Error('404');
      // Every app's recent events, newest first, for the list under the card.
      const evs = await Promise.all((b.apps || []).map((a) => loadBuilds(a.key).then((x) => x?.events || [])));
      LAB.detail = { key: 'builds', events: evs.flat().sort((x, y) => y.at - x.at) };
    } else if (key) {
      LAB.detail = await apiJson('/api/v1/lab/' + encodeURIComponent(key));
    } else {
      const d = await apiJson('/api/v1/lab');
      LAB.panels = d.panels;
      LAB.actions = d.actions || [];
      LAB.links = d.links || [];
      LAB.at = d.generated || Date.now();
      LAB.builds = await loadBuilds();
    }
  } catch (err) {
    LAB.err = /404/.test(err.message) ? 'That panel is not available to you.' : err.message;
  }
  if (S.view === 'lab' && LAB.key === key) paint();

  // Numbers go stale fast and this page exists to be watched.
  clearInterval(LAB.timer);
  LAB.timer = setInterval(() => {
    if (S.view !== 'lab' || document.hidden) return;
    // Never on the agent-login page: a repaint there would throw away a live
    // flow and whatever is half-typed into the code box, and the only number
    // on it moves once a day.
    if (LAB.key === 'agent') return;
    // Nor under an open Ship sheet: its result must stay readable.
    if (LAB.ship) return;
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
const CAM = { list: null, clips: [], filter: 'all', key: null, timer: 0, err: null,
              live: null, quality: 'high', wake: null,
              /* the `older` page: which store, which camera, which day, and
                 that day's contents once fetched. `tl` is the footage
                 timeline, which keeps its own playhead because the transport
                 mutates the DOM in place rather than re-rendering — a
                 re-render would throw away the <video> and its buffer. */
              older: { mode: 'clips', camera: null, day: null, archive: null,
                       items: null, loading: false,
                       tl: { days: null, day: null, data: null, playhead: 0, speed: 200,
                             playing: false, hopMode: 'motion', tz: 'America/Chicago',
                             timer: 0, sharpTimer: 0, src: null, scrubbing: false } } };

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
  if (key !== 'older') tlTeardown();
  CAM.key = key;
  const paint = () => {
    if (CAM.err) { el.innerHTML = `<p class="empty">${esc(CAM.err)}</p>`; return; }
    if (!CAM.list) { el.innerHTML = '<p class="empty">loading…</p>'; return; }
    if (key === 'older') {
      el.innerHTML = olderHtml({ ...CAM.older, cameras: CAM.list });
      /* The timeline's <video>, playhead and pointer handlers belong to the
         nodes that were just created, so they are attached here and nowhere
         else. */
      if (CAM.older.mode === 'footage') tlMount();
      return;
    }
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
    if (ev.target.closest('[data-older]')) { location.hash = 'cameras/older'; return; }
    if (key === 'older' && await olderClick(ev)) return;
    const clip = ev.target.closest('[data-clip]');
    if (clip && clip.dataset.src) { openPlayer(clip.dataset.title, clip.dataset.src); return; }
    // The play badge opens the moving picture; the rest of the tile opens
    // that camera's own page, which is where its clips are.
    const watch = ev.target.closest('[data-watch]');
    if (watch) { ev.stopPropagation(); openLive(watch.dataset.watch); return; }
    const cam = ev.target.closest('[data-cam]');
    if (cam && !key) location.hash = 'cameras/' + cam.dataset.cam;
  };

  paint();
  try {
    CAM.err = null;
    if (!CAM.list) CAM.list = await apiJson('/api/v1/cameras');
    if (key === 'older') { paint(); await ensureOlder(); }
    else await loadClips();
  } catch (err) {
    CAM.err = err.message;
  }
  if (S.view === 'cameras' && CAM.key === key) paint();
}

/* ------------------------------------------------------ older recordings --
 *
 * Two stores, one page: the clip archive on the DAS (months of events) and
 * the continuous recording Frigate holds, which is now seven days of
 * everything. Both are plain authenticated routes — a same-origin <video>
 * sends the session cookie itself, and an HLS playlist's segment URIs are
 * relative, so a signed URL could not survive them anyway.
 */
async function ensureOlder() {
  const o = CAM.older;
  if (!o.camera) o.camera = CAM.list?.[0]?.name ?? null;
  if (!o.camera) return;

  if (o.mode === 'clips') {
    if (!o.archive) {
      const all = await apiJson('/api/v1/archive');
      o.archive = (all.find((a) => a.camera === o.camera) || {}).days || [];
    }
    if (o.day && !o.items) {
      o.items = await apiJson(`/api/v1/archive/${encodeURIComponent(o.camera)}/${encodeURIComponent(o.day)}`);
    }
    return;
  }

  const t = o.tl;
  if (!t.days) {
    const d = await apiJson('/api/v1/footage/' + encodeURIComponent(o.camera) + '/days');
    t.days = d.days || [];
    t.tz = d.tz || t.tz;
    if (!t.day || !t.days.some((x) => x.day === t.day)) t.day = t.days[0]?.day ?? null;
  }
  if (t.day && t.data?.day !== t.day) {
    t.data = await apiJson(`/api/v1/footage/${encodeURIComponent(o.camera)}/day/${encodeURIComponent(t.day)}`);
    t.playhead = openingMoment(t.data);
    t.playing = false;
  }
}

/**
 * Where a day opens.
 *
 * Not midnight: a day that opens on eight hours of an empty driveway teaches
 * you nothing and is exactly the dead end the hour grid used to be. The first
 * alert if the day has one, otherwise the busiest five minutes in it — so the
 * first thing on screen is the thing most likely to be looked for.
 */
function openingMoment(d) {
  if (!d) return 0;
  if (d.markers?.length) return d.markers[0].thumb || d.markers[0].t;
  let best = null;
  for (const b of d.bars || []) if (!best || b.m > best.m) best = b;
  return best && best.m > 0 ? Math.min(best.t + 150, d.last ?? d.end) : (d.first ?? d.start);
}

/* ----------------------------------------------------------- the transport --
 *
 * The <video> is never played. It holds Frigate's hourly timelapse, whose
 * ~184 frames carry their real timestamps across a 3600-second timeline, so
 * `currentTime = playhead - previewStart` lands on the right moment exactly.
 * Stepping that by hand every 100 ms gives any speed we like and behaves the
 * same in every browser, which `playbackRate` does not: Safari quietly
 * refuses most of the range, and above about 8x no decoder keeps up with real
 * footage anyway. At 200x one tick is one preview frame, which is the point
 * where scanning stops being a slideshow.
 */
const TL_EL = () => $('view-cameras');

function tlSeek(ts, force = false) {
  const t = CAM.older.tl, d = t.data;
  if (!d) return;
  /* Clamp to what exists, not to the calendar day. Most of today is the
     future: a scrubber that runs into it answers with a removed <video> and
     a 404 frame, which reads as broken rather than as "nothing happened
     yet". */
  t.playhead = Math.min(d.last ?? d.end - 1, Math.max(d.first ?? d.start, ts));
  const el = TL_EL();
  const head = el.querySelector('.tlhead');
  if (head) head.style.left = (((t.playhead - d.start) / (d.end - d.start)) * 100).toFixed(3) + '%';
  const clock = el.querySelector('.tlclock b');
  if (clock) clock.textContent = clockOf(t.playhead, t.tz);

  const vid = el.querySelector('.tlvid');
  const p = (d.previews || []).find((x) => t.playhead >= x.start && t.playhead < x.end);
  if (vid) {
    if (!p) {
      /* No timelapse for this hour — it aged out with the recording, or the
         hour is a gap. The sharp frame carries the page instead of a black
         box. */
      if (t.src) { t.src = null; vid.removeAttribute('src'); vid.load(); }
    } else {
      if (force || t.src !== p.url) { t.src = p.url; vid.src = p.url; }
      tlVideoSeek(vid, t.playhead - p.start);
    }
  }
  tlSharpSoon();
}

/** currentTime before metadata is a no-op, so wait for it exactly once. */
function tlVideoSeek(vid, off) {
  if (!Number.isFinite(off) || off < 0) return;
  if (vid.readyState >= 1) { try { vid.currentTime = off; } catch { /* seeking a dead src */ } return; }
  vid.onloadedmetadata = () => { try { vid.currentTime = off; } catch { /* ignore */ } };
}

/*
 * The timelapse is 320x180 and looks it. Frigate will cut a real frame from
 * the recording at any second for 46 kB, so the picture sharpens as soon as
 * the scrub stops moving: blurry while you hunt, crisp when you have found
 * it. Only when parked — asking for one per 100 ms tick would be 36,000
 * frame requests for a day of scanning.
 */
function tlSharpSoon() {
  const t = CAM.older.tl;
  clearTimeout(t.sharpTimer);
  const img = TL_EL().querySelector('.tlsharp');
  /* Only drop it if it is the wrong second: the first paint already carries
     the frame at the opening moment, and blinking it off and straight back on
     is a flash for nothing. */
  const want = String(Math.floor(t.playhead));
  if (img && img.dataset.at !== want) img.classList.remove('on');
  if (t.playing || t.scrubbing) return;
  if (img && img.dataset.at === want && img.complete) { img.classList.add('on'); return; }
  t.sharpTimer = setTimeout(tlSharp, 320);
}

function tlSharp() {
  const t = CAM.older.tl;
  const img = TL_EL().querySelector('.tlsharp');
  if (!img || t.playing) return;
  const at = Math.floor(t.playhead);
  img.onload = () => img.classList.add('on');
  img.onerror = () => img.classList.remove('on');
  img.dataset.at = String(at);
  img.src = `/api/v1/footage/${encodeURIComponent(CAM.older.camera)}/frame/${at}?h=720`;
}

/** Play/pause state and the speed label, mutated in place. */
function tlChrome() {
  const t = CAM.older.tl, el = TL_EL();
  const btn = el.querySelector('[data-tl-play]');
  if (btn) {
    const icons = btn.querySelectorAll('svg');
    if (icons[0]) icons[0].classList.toggle('off', t.playing);
    if (icons[1]) icons[1].classList.toggle('off', !t.playing);
    btn.setAttribute('aria-label', t.playing ? 'Pause' : 'Play');
  }
  const badge = el.querySelector('.tlspeed');
  if (badge) { badge.textContent = t.speed + '\u00d7'; badge.hidden = !t.playing; }
  const spd = el.querySelector('[data-tl-speed]');
  if (spd) spd.textContent = t.speed + '\u00d7';
}

function tlPlay() {
  const t = CAM.older.tl;
  if (!t.data) return;
  if (t.playhead >= (t.data.last ?? t.data.end) - 2) tlSeek(t.data.first ?? t.data.start);
  t.playing = true;
  tlChrome();
  clearInterval(t.timer);
  t.timer = setInterval(() => {
    /* A background tab must not keep seeking: it would hold the connection
       open and drain the phone for a picture nobody is looking at. */
    if (S.view !== 'cameras' || CAM.key !== 'older' || document.hidden) { tlPause(); return; }
    const next = t.playhead + t.speed / 10;
    const stop = t.data.last ?? t.data.end - 1;
    if (next >= stop) { tlSeek(stop); tlPause(); return; }
    tlSeek(next);
  }, 100);
}

function tlPause() {
  const t = CAM.older.tl;
  clearInterval(t.timer);
  t.timer = 0;
  t.playing = false;
  tlChrome();
  tlSharpSoon();
}

/**
 * The thing that actually finds footage: hop, do not scan.
 *
 * Motion runs come from the segment scores at the 90th percentile of the
 * day's own noise, so a windy night does not become a hop every ten seconds.
 * Events are Frigate's own review items, which is the precise list when what
 * you want is a person rather than a branch.
 */
function tlHop(dir) {
  const t = CAM.older.tl, d = t.data;
  if (!d) return;
  const list = t.hopMode === 'events'
    ? (d.markers || []).map((m) => m.thumb || m.t)
    : (d.runs || []).map((r) => r.start);
  if (!list.length) return;
  const EPS = 2;
  const next = dir > 0
    ? list.find((x) => x > t.playhead + EPS)
    : list.slice().reverse().find((x) => x < t.playhead - EPS);
  if (next === undefined) return;
  tlPause();
  tlSeek(next);
}

/** Half an hour of the real recording from here, in the ordinary player. */
function tlWatch() {
  const t = CAM.older.tl, d = t.data;
  if (!d) return;
  tlPause();
  const start = Math.floor(t.playhead);
  const end = Math.min(Math.floor(d.end), start + 1800);
  openFootage(CAM.older.camera, start, end, clockOf(start, t.tz));
}

/** Dragging the ribbon IS the scan. One pointer, captured, so a finger that
 *  slides off the bar keeps scrubbing instead of stopping dead. */
function tlBindScrub() {
  const rib = TL_EL().querySelector('[data-tl-scrub]');
  if (!rib) return;
  const t = CAM.older.tl;
  const posOf = (ev) => {
    const r = rib.getBoundingClientRect();
    const f = Math.min(1, Math.max(0, (ev.clientX - r.left) / r.width));
    return t.data.start + f * (t.data.end - t.data.start);
  };
  rib.onpointerdown = (ev) => {
    if (!t.data) return;
    ev.preventDefault();
    try { rib.setPointerCapture(ev.pointerId); } catch { /* mouse without capture */ }
    t.scrubbing = true;
    tlPause();
    tlSeek(posOf(ev));
  };
  rib.onpointermove = (ev) => { if (t.scrubbing) tlSeek(posOf(ev)); };
  const done = () => { if (!t.scrubbing) return; t.scrubbing = false; tlSharpSoon(); };
  rib.onpointerup = done;
  rib.onpointercancel = done;
}

/** Re-attach to a freshly rendered page. */
function tlMount() {
  const t = CAM.older.tl;
  if (!t.data) return;
  tlBindScrub();
  tlChrome();
  tlSeek(t.playhead, true);
}

/** Stop the clock and let go of the file. A 4 MB mp4 still downloading for a
 *  page nobody is on is the same bug as a live stream left running. */
function tlTeardown() {
  const t = CAM.older.tl;
  clearInterval(t.timer); t.timer = 0;
  clearTimeout(t.sharpTimer);
  t.playing = false;
  t.scrubbing = false;
  const vid = TL_EL().querySelector('.tlvid');
  if (vid) { vid.removeAttribute('src'); vid.load(); }
  t.src = null;
}

/**
 * Returns true when the tap belonged to this page.
 *
 * Every branch either changes state and asks for ONE re-render, or mutates
 * the DOM in place. It used to call a loader that re-rendered, and the
 * re-render called the loader — mutual recursion with no base case, so
 * opening a day rebuilt the DOM (and all its images) forever. The server was
 * answering in 120 ms while the phone sat at 100% CPU for ten seconds;
 * nothing in the API timings could ever have shown it.
 */
async function olderClick(ev) {
  const o = CAM.older, t = o.tl;

  const mode = ev.target.closest('[data-older-mode]');
  if (mode) {
    if (mode.dataset.olderMode !== o.mode) tlTeardown();
    o.mode = mode.dataset.olderMode; o.day = null; o.items = null;
    await renderCameras('older');
    return true;
  }
  const cam = ev.target.closest('[data-older-cam]');
  if (cam) {
    tlTeardown();
    o.camera = cam.dataset.olderCam;
    o.archive = null; o.day = null; o.items = null;
    t.days = null; t.day = null; t.data = null;
    await renderCameras('older');
    return true;
  }

  /* ---- the timeline, which re-renders as little as it can ---- */
  const tday = ev.target.closest('[data-tl-day]');
  if (tday) {
    if (tday.dataset.tlDay !== t.day) { tlTeardown(); t.day = tday.dataset.tlDay; t.data = null; }
    await renderCameras('older');
    return true;
  }
  if (ev.target.closest('[data-tl-play]')) { if (t.playing) tlPause(); else tlPlay(); return true; }
  const hop = ev.target.closest('[data-tl-hop]');
  if (hop) { tlHop(Number(hop.dataset.tlHop)); return true; }
  if (ev.target.closest('[data-tl-speed]')) {
    t.speed = SPEEDS[(SPEEDS.indexOf(t.speed) + 1) % SPEEDS.length];
    tlChrome();
    return true;
  }
  if (ev.target.closest('[data-tl-watch]')) { tlWatch(); return true; }
  const hm = ev.target.closest('[data-tl-hopmode]');
  if (hm) {
    t.hopMode = hm.dataset.tlHopmode;
    for (const b of TL_EL().querySelectorAll('[data-tl-hopmode]')) {
      b.classList.toggle('on', b.dataset.tlHopmode === t.hopMode);
    }
    return true;
  }
  /* The ribbon is driven by pointer events; swallow its click so nothing
     below it treats a scrub as a tap on the page. */
  if (ev.target.closest('[data-tl-scrub]')) return true;

  const day = ev.target.closest('[data-older-day]');
  if (day) {
    o.day = o.day === day.dataset.olderDay ? null : day.dataset.olderDay;
    o.items = null;
    await renderCameras('older');
    return true;
  }
  return false;
}

/**
 * An hour of continuous footage, at 1x.
 *
 * HLS where the browser has it (Safari and the iOS shell do, natively), and a
 * plain mp4 of the same range where it does not — no player library either
 * way. Frigate builds both on the fly from the segments on its SSD.
 */
function openFootage(camera, start, end, title) {
  const base = `/api/v1/footage/${encodeURIComponent(camera)}/${start}/${end}`;
  const hls = document.createElement('video').canPlayType('application/vnd.apple.mpegurl');
  openPlayer(`${title} · ${new Date(start * 1000).toLocaleDateString([], { month: 'short', day: 'numeric' })}`,
             hls ? `${base}/index.m3u8` : `${base}/clip.mp4`);
}

/* ---------------------------------------------------------------- live --
 *
 * Full screen, one camera, the moving picture. It lives in the same overlay
 * the clip player uses, so there is exactly one thing that can be on top of
 * the app.
 *
 * Two rules learnt the hard way elsewhere in this file: the cache-buster is
 * `&t=` (the signed URL already has a query string), and the stream MUST be
 * torn down on close — an <img> holding an MJPEG connection keeps Frigate
 * encoding frames for a screen nobody is looking at.
 */
async function openLive(camera) {
  if (!CAM.list) return;
  // One history entry for the whole live session, so the phone's back gesture
  // closes the picture instead of leaving the app.
  if (!CAM.pushed) { CAM.pushed = true; history.pushState({ live: 1 }, '', location.hash || '#cameras'); }
  CAM.live = camera;
  const p = $('player');
  p.className = 'player live';
  p.innerHTML = liveHtml(camera, CAM.list, CAM.quality);
  p.hidden = false;
  p.onclick = (ev) => {
    if (ev.target.closest('[data-closelive]')) { closeLive(); return; }
    const other = ev.target.closest('[data-watch]');
    if (other) { openLive(other.dataset.watch); return; }
    const q = ev.target.closest('[data-quality]');
    if (q) { CAM.quality = q.dataset.quality; openLive(CAM.live); return; }
    // A 16:9 picture in a portrait phone letterboxes hard. Tapping it fills
    // the screen instead, cropping the sides — the usual bargain.
    const pic = ev.target.closest('.liveimg');
    if (pic) pic.classList.toggle('fill');
  };
  // The screen going to sleep mid-watch is the one thing that makes a live
  // view useless. Best-effort: not every browser has it, and a denied request
  // must not break the page.
  try { CAM.wake = await navigator.wakeLock?.request('screen'); } catch { CAM.wake = null; }
  try { await p.requestFullscreen?.(); } catch { /* iOS has none for a div; the overlay already fills it */ }
}

function closeLive(fromPop = false) {
  const p = $('player');
  if (!p || p.hidden) { CAM.pushed = false; return; }
  // Drop the <img> before hiding: clearing src is what actually closes the
  // connection, and hiding alone leaves it streaming.
  for (const img of p.querySelectorAll('img')) { img.src = ''; img.remove(); }
  p.hidden = true;
  p.innerHTML = '';
  p.className = 'player';
  CAM.live = null;
  try { CAM.wake?.release?.(); } catch { /* already gone */ }
  CAM.wake = null;
  if (document.fullscreenElement) document.exitFullscreen?.().catch(() => {});
  const pushed = CAM.pushed;
  CAM.pushed = false;
  if (pushed && !fromPop) history.back();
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
const MONEY = { data: null, locked: false, err: null, sel: null, months: {} };
/** The Money tab's Receipts block, per month key (docs/receipts.md). `off`: this
 *  person has no receipts (Kitchen closed to them), so the block is not drawn. */
const MRX = { by: {}, err: {}, busy: false, off: false, asked: {} };

/*
 * Earlier months. `sel` is the month chosen with the arrows (null = this one,
 * which rides in the overview); `months` holds each one fetched, or the reason
 * it could not be. Both live only as long as the page: a reload is back on
 * this month, which is where the page is meant to open.
 */
const shownMonth = () => {
  const now = MONEY.data?.month;
  if (!MONEY.sel || !now) return now ?? null;
  return MONEY.months[MONEY.sel] ?? monthStub(MONEY.sel, now.key);
};

async function loadMonth(key) {
  const stub = monthStub(key, MONEY.data?.month?.key ?? key);
  let r;
  try {
    r = await api(`/api/v1/finance/month?m=${encodeURIComponent(key)}`);
  } catch (e) {
    // Offline, or signed out: still an answer for this month, not a spinner.
    MONEY.months[key] = { ...stub, loading: false, error: `${stub.label} could not be loaded: ${e.message}` };
    return;
  }
  if (r.status === 403) {
    MONEY.locked = true;
    MONEY.err = 'Your passkey confirms it is you before any balance is shown.';
    return;
  }
  const body = await r.json().catch(() => null);
  // The server's error carries the reason and the arrows; anything else that
  // is not a month still says which month and what came back.
  MONEY.months[key] = r.ok && body?.key ? body
    : body?.error ? { ...stub, ...body, loading: false }
    : { ...stub, loading: false, error: `${stub.label} is unavailable (${r.status}).` };
}

/**
 * Move one transaction to another category. Sure's API has no way to create a
 * rule, so this is a one-off correction and the sheet says as much rather than
 * letting the next month's charge come as a surprise.
 */
function recategorise(id, label) {
  const cats = MONEY.data?.picker || [];
  if (!cats.length) return;
  pickSheet({
    title: label,
    note: 'Applies to this transaction only — it does not teach Sure a rule, '
      + 'so the next charge from here still needs sorting.',
    options: [...cats, { id: '', name: 'No category' }],
    onPick: async (categoryId) => {
      const r = await api(`/api/v1/finance/transactions/${encodeURIComponent(id)}/category`, {
        method: 'POST', body: JSON.stringify({ category_id: categoryId || null }),
      });
      // Every total on the page moves with this, so nothing is patched in
      // place: the month is fetched again and redrawn from the server's shape.
      MONEY.data = null;
      MONEY.months = {};
      if (!r.ok) MONEY.err = `That change did not stick (${r.status}).`;
      renderMoney(String(S.route).split('/')[1] || null);
    },
  });
}

async function renderMoney(sub) {
  const el = $('view-money');
  // Receipts may have been confirmed in Kitchen since: read them again on each visit (what is held stays on screen meanwhile).
  if (!sub) MRX.asked = {};
  const paint = () => {
    const d = MONEY.data;
    // A spending category, or one of the figures at the top of the page — the
    // same shape either way, so one renderer draws both. Categories and the
    // in/out tiles belong to the month on screen; the balances, to today.
    const m = shownMonth();
    const cat = sub && d
      ? (m?.categories?.[sub] ?? m?.breakdowns?.[sub] ?? d.breakdowns?.[sub] ?? null) : null;
    el.innerHTML = MONEY.locked ? moneyLockedHtml(MONEY.err)
      : cat ? moneyCategoryHtml(cat)
      : MONEY.data ? moneyHtml(MONEY.data, m) + receiptsBlock(m?.key || MONEY.data.month?.key)
      : `<p class="empty">${esc(MONEY.err || 'loading…')}</p>`;
  };
  /** Receipts for the month on screen: drawn from what is held, fetched once per month. */
  const receiptsBlock = (key) => {
    if (MRX.off || !key) return '';
    if (!MRX.asked[key]) { MRX.asked[key] = true; loadMoneyReceipts(key); }
    return `<section class="block" id="money-receipts">${moneyReceiptsHtml(MRX.by[key], MRX.err[key], MRX.busy)}</section>`;
  };
  const loadMoneyReceipts = async (key) => {
    try {
      const r = await api(`/api/v1/receipts/money/summary?m=${encodeURIComponent(key)}`);
      if (r.status === 404) { MRX.off = true; } else if (!r.ok) {
        const d = await r.json().catch(() => null);
        MRX.err[key] = `Receipts are unavailable: ${d?.error || `casa answered HTTP ${r.status}`}.`;
        MRX.asked[key] = false;
      } else { MRX.by[key] = await r.json(); MRX.err[key] = null; }
    } catch (e) { MRX.err[key] = `Receipts are unavailable (${e?.message || e}).`; MRX.asked[key] = false; }
    if (S.view === 'money' && !String(S.route).split('/')[1]) paint();
  };
  el.onchange = async (ev) => {
    const inp = ev.target.closest('[data-money-receipt]');
    const file = inp?.files?.[0];
    if (!file) return;
    const key = shownMonth()?.key || MONEY.data?.month?.key;
    MRX.busy = true; MRX.err[key] = null; paint();
    try {
      const r = await api('/api/v1/receipts?from=money', { method: 'POST', headers: { 'Content-Type': file.type || 'application/octet-stream' }, body: file });
      const d = await r.json().catch(() => null);
      const id = d?.receipt?.id ?? d?.receipt_id;
      // Read or not, the receipt opens in Kitchen -> Receipts: the draft to check, or the reason it failed.
      if (id) { MRX.by = {}; MRX.asked = {}; location.hash = `kitchen/receipts/${id}`; }
      else MRX.err[key] = d?.error || `The receipt was not added (HTTP ${r.status}).`;
    } catch (e) { MRX.err[key] = `The receipt was not added (${e?.message || e}).`; }
    MRX.busy = false;
    if (S.view === 'money') paint();
  };
  el.onclick = (ev) => {
    if (ev.target.closest('[data-unlock]')) return login({ stepUp: true, resume: { view: 'money' } });
    if (ev.target.closest('[data-back]')) return history.back();
    const mo = ev.target.closest('[data-month]');
    if (mo) return pickMonth(mo.dataset.month);
    // A category row carries its own destination, so this stays true however
    // the categories are named or ordered.
    const go = ev.target.closest('[data-go]');
    if (go) return location.hash = go.dataset.go;
    const tx = ev.target.closest('[data-txn]');
    if (tx) recategorise(tx.dataset.txn, tx.querySelector('.rn b')?.textContent || 'This transaction');
  };
  el.onkeydown = (ev) => {
    const mo = ev.key === 'Enter' && ev.target.closest('[data-month]');
    if (mo) pickMonth(mo.dataset.month);
  };
  /** An arrow, or "back to this month" (an empty key). Drawn at once with the
   *  month's name; the figures follow when Sure answers. A month already
   *  fetched is not fetched again — it is over, it cannot have changed. */
  const pickMonth = async (key) => {
    const now = MONEY.data?.month?.key;
    MONEY.sel = key && key !== now ? key : null;
    paint();
    const want = MONEY.sel;
    if (!want || MONEY.months[want]) return;
    await loadMonth(want);
    // Only redraw if this is still the month asked for and the list is still
    // what is on screen: a quick run of taps paints the last one, not each.
    if (S.view === 'money' && MONEY.sel === want && !String(S.route).split('/')[1]) paint();
  };
  paint();

  // A detail page is a view of the month the browser is already holding.
  // Re-fetching on every tap in and back would walk Sure's paginated
  // transactions again for a number that cannot have changed.
  if (sub && MONEY.data) return;

  const r = await api('/api/v1/finance/overview');
  if (r.status === 403) {
    MONEY.locked = true;
    MONEY.err = 'Your passkey confirms it is you before any balance is shown.';
  } else if (r.status === 404) {
    // 404 = no finance service is configured on this server. Not an error to
    // show raw; on the reviewer demo, say why there is nothing here.
    MONEY.locked = false;
    MONEY.err = S.me?.via === 'demo'
      ? 'The demo house has no finance service connected, so there are no balances to show. On a household\'s own server, Money shows its accounts, net worth and spending.'
      : 'Money is not connected on this server.';
  } else if (!r.ok) {
    MONEY.locked = false;
    MONEY.err = `Money is unavailable (${r.status}).`;
  } else {
    MONEY.locked = false;
    MONEY.err = null;
    MONEY.data = await r.json();
  }
  // A past month on screen when the page was re-read (after a recategorise)
  // is read again too, so its totals move with the change.
  if (MONEY.data && MONEY.sel && !MONEY.months[MONEY.sel]) await loadMonth(MONEY.sel);
  // A category that has just been emptied out has no page left to show.
  const m = shownMonth();
  if (sub && MONEY.data && !m?.categories?.[sub] && !m?.breakdowns?.[sub]
      && !MONEY.data.breakdowns?.[sub]) {
    return void (location.hash = 'money');
  }
  if (S.view === 'money') paint();
}

/* ---------------------------------------------------------------- movies */
// Movies & TV (docs/movies-tv-api.md). Gated on the `media` surface; its screens and
// player live in movies-tab.js, movies-view.js and movies-player.js.
const MOVIES = createMoviesTab({ $, api });

/* ----------------------------------------------------------------- media */
// The Media tab (Devon, 2026-12-03): Audiobooks (#books…) and Movies & TV
// (#movies…) behind one tab, with an always-visible switch between them at the
// top. `#media` opens whichever this device used last; Audiobooks until then.
// The audiobook player outlives every screen: it is made once, here, and keeps
// playing when the person leaves Media (its bar shows only on Media screens).
const BOOKS_PLAYER = createBooksPlayer({ api, onChange: () => BOOKS.playerChanged(),
  // The player's "Mark finished": the book page is where it happens and where a failure shows.
  onFinish: (id) => { location.hash = `books/item/${id}`; BOOKS.setFinished(id, true); } });
const BOOKS = createBooksTab({ $, api, player: BOOKS_PLAYER });
const mediaSection = () => { try { return pickSection(localStorage.getItem(SECTION_KEY)); } catch { return 'books'; } };
function mediaChrome(view) {
  const sec = sectionOf(view);
  let bar = $('media-switch');
  if (!bar) {
    bar = document.createElement('div');
    bar.id = 'media-switch';
    bar.className = 'md-bar';
    $('app').append(bar);
  }
  bar.hidden = !sec;
  document.body.classList.toggle('md-on', Boolean(sec));
  if (sec) {
    bar.innerHTML = switcherHtml(sec);
    try { localStorage.setItem(SECTION_KEY, sec); } catch { /* private mode */ }
  }
  BOOKS_PLAYER.setVisible(Boolean(sec));
  MOVIES.setVisible(Boolean(sec));
}

/* ------------------------------------------------------------------ apps */
/*
 * The tab that used to be Ask. Same shape as Lab — cards, then a detail each —
 * because an app dashboard and a subsystem panel are the same kind of page.
 *
 * The chat endpoint it replaced is still there and still tested; it just has
 * no tab, because in three weeks of running it answered nothing but my own
 * verification script.
 */
const APPS = { list: null, detail: null, key: null, at: 0, timer: 0, err: null, more: null, lib: undefined };

async function renderApps(key = null) {
  const el = $('view-apps');
  APPS.key = key;
  const paint = () => {
    if (APPS.err) { el.innerHTML = `<p class="empty">${esc(APPS.err)}</p>`; return; }
    if (key) {
      el.innerHTML = APPS.detail ? appDetailHtml(APPS.detail) : '<p class="empty">loading…</p>';
      // The 60-second refresh repaints the page. A "more" section the person
      // opened or closed by hand stays that way; untouched, the server decides.
      const more = el.querySelector('details.nmore');
      if (more) {
        if (APPS.more != null) more.open = APPS.more;
        // A click, not `toggle`: a <details> parsed with `open` fires toggle by
        // itself, which would latch the server's choice as if it were the person's.
        more.querySelector('summary').onclick = () => { APPS.more = !more.open; };
      }
    } else {
      const allowed = new Set((S.me.surfaces || []).map((x) => x.name));
      const links = MORE_LINKS.filter(([, , , surf]) => allowed.has(surf));
      const top = links.length ? `<div class="agrid mlinks">${links.map(([route, label, ic, , sub]) =>
        `<button class="acard idle" data-go="${route}" type="button"><span class="ahd">${svg(ic)}<em>${esc(label)}</em>${svg('chevron_right')}</span><span class="psub">${esc(sub)}</span></button>`).join('')}</div>` : '';
      // No app dashboards (the reviewer demo's invented house has none): with
      // links above, say nothing rather than print an empty "Apps" section.
      const apps = !allowed.has('apps') ? ''
        : APPS.list ? (APPS.list.length || !top ? appsHtml(APPS.list, APPS.at) : '')
        : '<p class="empty">loading…</p>';
      // The Library card (Devon only: /me says so), above the links.
      const lib = S.me.library === true ? `<div class="pgrid">${labLibraryCardHtml(APPS.lib)}</div>` : '';
      el.innerHTML = lib + top + (top && apps ? '<h3 class="mhd">Apps</h3>' : '') + apps;
    }
  };

  el.onclick = (ev) => {
    if (ev.target.closest('[data-back]')) { history.back(); return; }
    const go = ev.target.closest('[data-go]');
    if (go) { location.hash = go.dataset.go; return; }
    const card = ev.target.closest('[data-app]');
    if (card) location.hash = 'apps/' + card.dataset.app;
  };

  if (key && APPS.detail?.key !== key) { APPS.detail = null; APPS.more = null; }
  APPS.err = null;
  paint();

  try {
    if (key) APPS.detail = await apiJson('/api/v1/apps/' + encodeURIComponent(key));
    else if (!(S.me.surfaces || []).some((x) => x.name === 'apps')) { /* More with no app dashboards: links only */ }
    else {
      const d = await apiJson('/api/v1/apps');
      APPS.list = d.apps;
      APPS.at = d.generated || Date.now();
    }
    if (!key && S.me.library === true) {
      try { APPS.lib = await apiJson('/api/v1/library'); } catch (e) { APPS.lib = { err: e.message }; }
    }
  } catch (err) {
    APPS.err = /404/.test(err.message) ? 'That app is not available to you.' : err.message;
  }
  if (S.view === 'apps' && APPS.key === key) paint();

  clearInterval(APPS.timer);
  APPS.timer = setInterval(() => {
    if (S.view !== 'apps' || document.hidden) return;
    renderApps(APPS.key);
  }, 60_000);
}

/* ------------------------------------------------------------------- map */
/*
 * The family map. Everything it does — the markup, the Leaflet instance, the
 * dock, the places sheet — lives in map-view.js; this is the whole of it in
 * here, deliberately, because several sessions edit this file at once.
 *
 * THE TAB IS CALLED Map AND THE API IS CALLED `people`, and the asymmetry is
 * on purpose rather than half a rename: the resource is people, a map is one
 * view of them, and a renamed SURFACE would fail silently. The tab is
 * rendered only when `S.me.surfaces` carries `people`, and `config/policy.yaml`
 * is gitignored config that lives on the box — so a surface rename out of
 * step with a deploy would not error, the tab would simply not be there. See
 * docs/design/map/plan.md §1.
 *
 * A 404 from the API takes the tab away too: the house convention is that a
 * thing you may not have does not appear, and a 403 would confirm it exists.
 */
const MAP = createMapTab({
  host: () => $('view-map'),
  api,
  apiJson,
  banner,
  confirmSheet,
  me: () => S.me,
  visible: () => S.view === 'map' && S.route !== 'map/alerts' && S.route !== 'map/smart' && !String(S.route).startsWith('map/fun') && !String(S.route).startsWith('map/history') && !String(S.route).startsWith('map/wrapped') && !document.hidden,
  go: (route) => { location.hash = route; },
  onDenied: () => { renderTabs(); if (S.view === 'map') show_('home'); },
});
/* A view module loaded on first show, with the same show/hide shape as the
   view itself. Only the latest show() paints once it arrives; a module that
   cannot load says so in the view rather than leaving it blank (browsers
   remember a failed import for the page's lifetime, so the fix is a reload). */
function lazyView(load, host) {
  let view = null, loading = null, want = null, seq = 0;
  return {
    show(route) {
      want = route;
      if (view) return view.show(route);
      const mine = ++seq;
      loading ||= load().then((v) => (view = v), (e) => { loading = null; throw e; });
      return loading.then(() => { if (mine === seq && want !== null) return view.show(want); }, (e) => {
        const h = host();
        if (mine === seq && want !== null && h) h.innerHTML = `<p class="empty">This page could not load (${esc(e?.message || e)}). Check the connection and reload Casa.</p>`;
      });
    },
    hide() { want = null; view?.hide(); },
  };
}
/* The same for a page that mounts itself: mount(el, ctx) once its module is in. */
const lazyMount = (load, what) => (...a) => load().then((mount) => mount(...a), (e) => {
  const h = a[0];
  if (h) h.innerHTML = `<p class="empty">${what} could not load (${esc(e?.message || e)}). Check the connection and reload Casa.</p>`;
});
const mountSmart = lazyMount(() => import('./smart-alerts-view.js?v=134').then((m) => m.mountSmart), 'Smart alerts');
const mountWrapped = lazyMount(() => import('./wrapped-view.js?v=134').then((m) => m.mountWrapped), 'Wrapped');
/* Map → History (#map/history[/person[/day]]): its own module and map. */
// Lab → Docs (docs/docs-reader.md). #docs and #docs/<root>/<path>[#section]; the path is
// case-sensitive, so these routes are the one place the hash is not lower-cased.
const DOCS = lazyView(() => import('./docs-view.js?v=134').then((m) => m.createDocs({ host: () => $('view-docs'), apiJson, go: (route) => { location.hash = route; } })), () => $('view-docs'));
// #kitchen/add?url=… (a share or a Shortcut) keeps its query's case: links are case-sensitive.
const routeKey = (h) => (/^(docs|imessage)(\/|$)/i.test(h) ? h.replace(/^imessage/i, 'imessage')
  : /^kitchen\/add\?/i.test(h) ? 'kitchen/add' + h.slice(11) : h.toLowerCase());
// Lab → Library (docs/library.md): #library and #library/<id>[/<rev>]; ids are lower-case hex.
const LIBRARY = lazyView(() => import('./library-view.js?v=134').then((m) => m.createLibrary({ host: () => $('view-library'), api, apiJson, go: (route) => { location.hash = route; } })), () => $('view-library'));
// More → Messages (docs/imessage.md): #imessage[/<chat guid>|/new]. Chat guids keep their case (routeKey).
const IMESSAGE = lazyView(() => import('./imessage-view.js?v=134').then((m) => m.createIMessage({ host: () => $('view-imessage'), notifier: IMNOTE, api, apiJson, go: (route) => { location.hash = route; } })), () => $('view-imessage'));
// More -> Kitchen: recipes, shopping list and week plan (docs/kitchen.md).
const KITCHEN = lazyView(() => import('./kitchen-view.js?v=134').then((m) => m.createKitchen({ host: () => $('view-kitchen'), api, confirm: askSheet, go: (route) => { location.hash = route; } })), () => $('view-kitchen'));
// Media -> Music (#music): Spotify on the Echo Dots via Spotify Connect (docs/spotify.md).
const MUSIC = lazyView(() => import('./music-view.js?v=134').then((m) => m.createMusic({ host: () => $('view-music'), api, confirm: askSheet, go: (route) => { location.hash = route; } })), () => $('view-music'));
const TV = lazyView(() => import('./tv-view.js?v=134').then((m) => m.createTv({ host: () => $('view-tv'), api, go: (route) => { location.hash = route; } })), () => $('view-tv'));
const HISTORY = lazyView(() => import('./history-view.js?v=134').then((m) => m.createHistory({ host: () => $('view-history'), api, apiJson, go: (route) => { location.hash = route; } })), () => $('view-history'));

/* ---------------------------------------------------------------- claude */
/*
 * Claude Code from the phone. Rendering lives in claude-view.js; this is the
 * wiring: one WebSocket for live frames, a fetch for replay, and the forms.
 *
 * Replay is by sequence number. Every event the server stores has a `seq`; a
 * live frame that is not exactly the next one (a dropped socket, a phone that
 * slept) triggers a fetch of everything after the last one we have, so a
 * reconnect loses nothing and a pending approval reappears on its own. A read
 * is the NEWEST page (src/claude.ts page): when it says `gap`, it replaces the
 * log instead of extending it, and "Earlier" reads back from its first seq.
 *
 * The socket is claude-live.js: it pings, and drops a link that does not
 * answer (half-open after the phone slept or changed network), and every
 * (re)open resyncs. Coming back to the page (visibilitychange, pageshow,
 * focus, online) resyncs by fetch AND probes the socket. While the link is
 * not live, the chat head says so (.cconn): a chat never sits silently stale.
 */
const CL = {
  available: null, ov: null, route: null, sid: null, session: null, online: true,
  events: [], lastSeq: 0, earlier: 0, gen: 0, pending: [], delta: '', live: null, syncing: null, syncAgain: false, synced: 0, connTimer: 0, connDown: 0,
  draft: { text: '', images: [], files: [] }, dkey: null, slash: null, commands: [], // the draft is DRAFTS.get(dkey): see composer.js
  // Sessions found on each machine, by runner id: { sessions, at, loading, error }.
  // The list merges them with casa's own; the open one is `extView`.
  ext: {}, extView: null, extPoll: 0, extTick: 0,
  term: { machine: 'all', open: new Set(), unwire: null }, // the Terminals page (terminals-view.js)
  form: {}, sending: false,
  np: { form: {}, st: {}, browse: null }, // New project: the form's values and {busy, error}
  closed: {}, // list groups the viewer collapsed, by key; outlives every repaint
  agents: loadAgentPrefs(),   // 'Hide agents that report to a manager' (this device's copy; the account's choice replaces it, claudeSyncAgentPrefs)
  ui: { edit: false, older: false, agentsPanel: false, agentsOpen: {} }, // the home's Projects section in Edit (Archive / Hide project on each row)
  team: null, teamTimer: 0, teamSaved: null, // the open session's team (strip, worker head)
  follow: null, listY: null, sideY: 0, // see claude-scroll.js / claude-nav.js
};
const DRAFTS = new DraftStore((() => { try { return localStorage; } catch { return null; } })());
// A focus the page took from the typist is given back (composer.js says why).
guardComposerFocus(document, window, () => (S.view === 'claude' ? $('cl-comp')?.querySelector('textarea[data-input]') : null));
/** Point the composer at the draft for `key`: each session keeps its own, through navigation and reloads. */
function claudeUseDraft(key) {
  CL.dkey = key;
  CL.draft = DRAFTS.get(key);
  CL.slash = null;
}

/*
 * THE iOS SHELL'S NATIVE COMPOSER (ios/Casa/Composer*.swift).
 *
 * Inside CasaHub the input row is a native SwiftUI bar: the real keyboard,
 * dictation, autocorrect, paste, photos and camera. This page keeps drawing
 * the conversation and everything above the row (notes, chips, the slash
 * menu); the row itself is hidden (body.ncomp). The two halves talk through
 * one message handler and one small API:
 *
 *   page -> shell  casaComposer.postMessage({ type: 'state', open: false })
 *                  casaComposer.postMessage({ type: 'state', open: true, key,
 *                    placeholder, enabled, canAttach, busy, sending, draft,
 *                    prefill, maxImages })
 *   shell -> page  window.casaComposer.send({ key, text, images: [{mime,data}] }) -> Promise<bool>
 *                  window.casaComposer.input({ key, text })   (every edit: slash menu, reload guard)
 *                  window.casaComposer.stop()
 *
 * send() goes through claudeSend, the same path as the web Send. The shell
 * holds the draft per session; `draft` is only adopted for a session it has
 * none for, or when `prefill` says the page put it there (Ask manager, a
 * slash command). Detected by the handler's presence, so Safari, a desktop
 * browser and an older CasaHub build all keep the web composer.
 */
const NATIVE_BRIDGE = window.webkit?.messageHandlers?.casaComposer || null;
const NATIVE_COMPOSER = !!NATIVE_BRIDGE;
if (NATIVE_COMPOSER) document.documentElement.classList.add('ncomp');
let nativeLast = '';
function nativeComposerSync(force = false) {
  if (!NATIVE_COMPOSER) return;
  const c = S.view === 'claude' ? $('cl-comp') : null;
  // An empty #cl-comp is a chat still loading: keep the bar as it is rather than flicker.
  if (c && !c.firstElementChild) return;
  const ta = c?.querySelector('textarea[data-input]');
  const m = CL.compModel;
  const msg = ta && m ? {
    type: 'state', open: true, key: CL.dkey, placeholder: m.placeholder,
    enabled: !m.blocked, canAttach: !m.noAttach, busy: m.busy && !m.blocked, sending: CL.sending,
    draft: CL.draft.text || '', prefill: !!CL.nativePrefill, maxImages: MAX_IMAGES,
  } : { type: 'state', open: false };
  CL.nativePrefill = false;
  const json = JSON.stringify(msg);
  if (!force && json === nativeLast) return;
  nativeLast = json;
  try { NATIVE_BRIDGE.postMessage(msg); } catch { /* the shell went away: nothing to tell */ }
}
if (NATIVE_COMPOSER) {
  window.casaComposer = {
    async send({ key, text = '', images = [] } = {}) {
      if (key !== CL.dkey) { banner('Not sent: that chat is no longer open.'); return false; }
      const imgs = (Array.isArray(images) ? images : []).filter((i) => i && typeof i.data === 'string' && /^image\/(jpeg|png|gif|webp)$/.test(i.mime)).slice(0, MAX_IMAGES);
      return claudeSend(undefined, { text: String(text), images: imgs, files: [] });
    },
    input({ key, text = '' } = {}) {
      const d = DRAFTS.get(key);
      d.text = String(text);
      DRAFTS.save(key);
      if (key !== CL.dkey) return;
      const m = /^\/(\S*)$/.exec(d.text);
      const slash = m ? m[1] : null;
      if (slash !== CL.slash) { CL.slash = slash; claudePaintComposer(); }
    },
    stop() { if (CL.sid) claudePost('interrupt'); },
  };
}

async function probeClaude() {
  if (!(S.me.surfaces || []).some((s) => s.name === 'claude')) { CL.available = false; return; }
  try {
    const r = await api('/api/v1/claude');
    CL.available = r.ok;
    if (r.ok) CL.ov = await r.json();
  } catch { CL.available = false; }
  renderTabs();
  if (CL.available) claudeSyncAgentPrefs();
}

/**
 * 'Hide agents' is the account's choice (GET/PUT /api/v1/claude/view-prefs).
 * This device's copy paints first; the server's replaces it. An account that
 * never chose takes this device's old per-device choice.
 */
async function claudeSyncAgentPrefs() {
  try {
    const d = await apiJson('/api/v1/claude/view-prefs');
    const { prefs, push } = pickAgentPrefs(d.hide_agents, localAgentPrefs());
    CL.agents = prefs; saveAgentPrefs(prefs);
    if (push) claudePutAgentPrefs(prefs);
    claudeRepaintLists();
  } catch { /* offline or an older server: this device's copy stands */ }
}
function claudePutAgentPrefs(p) {
  api('/api/v1/claude/view-prefs', { method: 'PUT', body: JSON.stringify({ hide_agents: p }) })
    .then((r) => { if (!r.ok) banner(`'Hide agents' was not saved to your account (${r.status}); it applies on this device only.`); })
    .catch(() => banner("'Hide agents' was not saved to your account (offline); it applies on this device only."));
}

function claudeSocket() {
  CL.live ||= liveSocket({
    url: () => `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/api/v1/claude/stream`,
    onOpen: () => { claudeFocus(); if (CL.sid) claudeSync(); },
    onFrame: (f) => { try { claudeFrame(f); } catch (err) { console.warn('claude frame', err); } },
    onState: () => claudePaintConn(),
    // Retried only while the page is in use; the next visit reopens it.
    want: () => S.view === 'claude',
    visible: () => !document.hidden,
  });
  // Opens one when there is none; otherwise asks whether the one there still
  // answers (half-open while the page sat on another tab shows now, not at the next ping).
  CL.live.probe();
}

function claudeFocus() {
  CL.live?.send({ type: 'focus', sid: S.view === 'claude' ? CL.sid : null, visible: !document.hidden });
}

/**
 * Back on the page: the transcript by fetch at once (whatever the socket's
 * health), and the socket asked whether it is still alive.
 */
function claudeResume() {
  if (document.hidden || S.view !== 'claude') return;
  claudeSocket();
  if (CL.sid) claudeSync();
}
addEventListener('visibilitychange', () => { claudeFocus(); claudeResume(); });
// bfcache restore (Safari): the page comes back as it was, sockets closed or not.
addEventListener('pageshow', (e) => { if (e.persisted) claudeResume(); });
addEventListener('online', claudeResume);
// A desktop window coming back to the front: at most every 10 s, it fires often.
let resumedAt = 0;
addEventListener('focus', () => { if (Date.now() - resumedAt > 10_000) { resumedAt = Date.now(); claudeResume(); } });

/**
 * The chat head's status line says when the link is down, and since when
 * (".cconn"), so a chat never sits silently stale. Shown only after a second
 * down, so a reconnect that just works is invisible; claudePaintHead repaints it.
 */
function claudePaintConn() {
  clearTimeout(CL.connTimer);
  const line = connLine(CL.live?.state || 'idle', Math.max(CL.live?.heard || 0, CL.synced));
  const s = $('cl-head')?.querySelector('.chead-t s');
  let el = s?.querySelector('.cconn');
  if (!line) { el?.remove(); CL.connDown = 0; return; }
  CL.connDown ||= Date.now();
  const wait = CL.connDown + 1000 - Date.now();
  if (wait > 0) { CL.connTimer = setTimeout(claudePaintConn, wait + 20); return; }
  if (!s) return;
  if (!el) { el = document.createElement('em'); el.className = 'cconn'; el.setAttribute('role', 'status'); s.prepend(el); }
  el.textContent = `${line} · `; // first: the line ellipsizes at its end
  CL.connTimer = setTimeout(claudePaintConn, 5000); // keeps "N s ago" honest
}
// A new deploy while the app sat in the background. The iOS shell (WKWebView) has
// no service worker and iOS resumes the suspended page as it was, so without this
// Devon keeps running yesterday's code until he force-quits. On return to the
// foreground, at most once a minute: if the server's index names a different
// asset version than the one this page loaded, reload, unless something typed
// would be lost (any non-empty textarea or text input); then wait for the next return.
const LOADED_V = new URL(import.meta.url).searchParams.get('v');
let versionCheckedAt = 0;
addEventListener('visibilitychange', async () => {
  if (document.hidden || !LOADED_V || Date.now() - versionCheckedAt < 60_000) return;
  versionCheckedAt = Date.now();
  try {
    const html = await (await fetch('/', { cache: 'no-store', credentials: 'same-origin' })).text();
    const live = /app\.js\?v=([0-9a-z]+)/.exec(html)?.[1];
    if (!live || live === LOADED_V) return;
    // A chat draft's text is kept across the reload (composer.js) and, in the
    // iOS shell, lives natively; only its attachments are memory-only.
    const typing = [...document.querySelectorAll('textarea, input[type="text"], input:not([type])')]
      .some((el) => el.value && el.value.trim() && !el.matches('[data-input]'));
    if (!typing && !DRAFTS.unsavedAttachments() && !CL.sending) location.reload();
  } catch { /* offline: try again on the next return */ }
});
// The Claude tab's badge, seen from another tab: the socket only lives while Claude is open, so re-read on return.
addEventListener('visibilitychange', async () => {
  if (document.hidden || S.view === 'claude' || CL.available !== true) return;
  try { CL.ov = await apiJson('/api/v1/claude'); claudeBadge(); } catch { /* the badge keeps its last count */ }
});

/** A session frame into the overview the home is drawn from. */
function claudeMergeSession(s) {
  if (!CL.ov) return;
  const i = CL.ov.sessions.findIndex((x) => x.id === s.id);
  if (i >= 0) CL.ov.sessions[i] = s; else CL.ov.sessions.unshift(s);
  CL.ov.sessions.sort((a, b) => b.last_activity - a.last_activity);
}

function claudeFrame(f) {
  // Another tab is up: the socket stays open for the tab's badge, so keep what
  // it says, and paint and fetch nothing. renderClaude repaints from CL.ov on return.
  if (S.view !== 'claude') {
    if (f.type === 'overview') { CL.ov = f; claudeBadge(); }
    if (f.type === 'session') claudeMergeSession(f.session);
    return;
  }
  if (f.type === 'meter') { if (f.sid === CL.sid) { CL.meter = { ...(CL.meter || {}), ...f.meter }; usagePaintMeter(); } return; }
  if (f.type === 'overview') {
    CL.ov = f;
    claudeBadge();
    if (CL.sid) { CL.online = !!(f.runners || []).find((r) => r.id === CL.session?.runner)?.online; claudePaintHead(); claudePaintComposer(); }
    if (CL.extView) claudePaintExt();
    claudePaintSide();
    if (!CL.sid && CL.route === 'claude') claudePaintList();
    usagePaintMachines();
    if (CL.route === 'claude/new') claudeWakePaint();
    if (S.view === 'claude') claudeLoadExt();
    return;
  }
  if (f.type === 'session') {
    claudeMergeSession(f.session);
    if (f.session.id === CL.sid) {
      const changed = CL.session?.status !== f.session.status || CL.session?.mode !== f.session.mode || CL.session?.title !== f.session.title || CL.session?.moved_to !== f.session.moved_to
        || CL.session?.resume_state !== f.session.resume_state || CL.session?.resume_at !== f.session.resume_at;
      CL.session = f.session;
      if (changed) { claudePaintHead(); claudePaintComposer(); }
    }
    // A member of the open team moved: refresh the panel (throttled).
    const rootId = CL.team?.root?.id;
    if (rootId && (f.session.root_id === rootId || f.session.id === rootId)) claudeLoadTeam(false);
    claudePaintSide();
    if (!CL.sid && CL.route === 'claude') claudePaintList();
    return;
  }
  if (f.type === 'delta' && f.sid === CL.sid) {
    CL.delta += f.text;
    const live = $('cl-live');
    if (live) { live.hidden = false; live.textContent = CL.delta; CL.follow?.changed(); }
    return;
  }
  if (f.type === 'ev' && f.sid === CL.sid) {
    if (f.seq <= CL.lastSeq) return;
    if (f.seq !== CL.lastSeq + 1) { claudeSync(); return; }
    claudeAccept([{ seq: f.seq, ts: f.ts, e: f.e }], true);
  }
}

function claudeAccept(list, live = false) {
  for (const x of list) {
    CL.events.push(x);
    CL.lastSeq = x.seq;
    const e = x.e;
    if (e.k === 'ask' && !CL.pending.some((a) => a.rid === e.rid)) CL.pending.push(e);
    if (e.k === 'answered') CL.pending = CL.pending.filter((a) => a.rid !== e.rid);
    if (e.k === 'text' || e.k === 'tool' || e.k === 'turn') CL.delta = '';
    if (e.k === 'commands') CL.commands = e.list || [];
  }
  // A burst of streamed events (a tool and its result, a turn's end) is one
  // repaint at the next frame, not one full rebuild of the log per event.
  if (!live) { claudePaintLog(); return; }
  if (CL.paintFrame) return;
  const sid = CL.sid;
  CL.paintFrame = requestAnimationFrame(() => { CL.paintFrame = 0; if (CL.sid === sid) claudePaintLog(); });
}

/**
 * Bring the open chat up to date from its last seq. One read at a time: a call
 * while one is in flight runs once more after it, from the seq it left.
 */
function claudeSync() {
  if (CL.syncing) { CL.syncAgain = true; return CL.syncing; }
  CL.syncing = (async () => {
    try {
      do { CL.syncAgain = false; await claudeSync_(); } while (CL.syncAgain);
    } finally { CL.syncing = null; }
  })();
  return CL.syncing;
}

async function claudeSync_() {
  const sid = CL.sid;
  if (!sid) return;
  const gen = CL.gen;
  try {
    const d = await apiJson(`/api/v1/claude/sessions/${sid}${syncQuery(CL.lastSeq)}`);
    if (sid !== CL.sid) return;
    // The log was reset (the chat reopened) while this read was out: its `after` no longer fits; read again.
    if (gen !== CL.gen) { CL.syncAgain = true; return; }
    CL.session = d.session;
    CL.online = d.online;
    CL.pending = d.pending;
    CL.team = d.team || null;
    CL.synced = Date.now();
    CL.syncedSid = sid; // from here on what the page holds is the server's: claudePaintLog keeps it in CHATS
    if (d.commands) CL.commands = d.commands;
    claudePaintTeam();
    if (d.gap) {
      // More happened than one read holds (a long session opening, or a page
      // asleep across a page of events): this page replaces the log, so the
      // newest turns show and no hole sits in the middle.
      CL.events = []; CL.lastSeq = 0; CL.gen++;
      CL.earlier = d.events[0]?.seq > 1 ? d.events[0].seq : 0;
    } else if (!CL.events.length) CL.earlier = 0;
    const fresh = d.events.filter((x) => x.seq > CL.lastSeq);
    if (fresh.length) claudeAccept(fresh); else claudePaintLog();
    claudePaintHead();
    claudePaintComposer();
    claudePaintConn();
    usageLoadMeter(sid);
  } catch (err) {
    if (/404/.test(err.message)) { CHATS.drop(sid); history.replaceState({}, '', '#claude'); show_('claude', false); return; } // gone: the list, without a dead entry behind it
    banner(`Could not load the session: ${err.message}`);
  }
}

/** "Earlier": the page of history before the first event shown, kept above it. */
async function claudeLoadEarlier(btn) {
  const sid = CL.sid;
  if (!sid || !CL.earlier) return;
  if (btn) btn.disabled = true;
  try {
    const d = await apiJson(`/api/v1/claude/sessions/${sid}${earlierQuery(CL.earlier)}`);
    if (sid !== CL.sid) return;
    const first = CL.events[0]?.seq ?? Infinity;
    const older = d.events.filter((x) => x.seq < first);
    CL.events = [...older, ...CL.events];
    CL.earlier = d.gap && older.length ? older[0].seq : 0;
    // Keep the reader where they were: what was on screen stays put as rows go in above it.
    const y0 = document.scrollingElement.scrollHeight;
    claudePaintLog();
    scrollBy(0, document.scrollingElement.scrollHeight - y0);
  } catch (err) {
    banner(`Could not load earlier messages: ${err.message}`);
    if (btn) btn.disabled = false;
  }
}

const wide = () => matchMedia('(min-width:1024px)').matches;
/** Chats opened recently, painted at once when opened again (claude-cache.js). */
const CHATS = new ChatCache();

function claudePaintSide() {
  const side = $('cl-side');
  if (side && claudeListBusy()) { CL.listDirty = true; return; }
  if (side) side.innerHTML = listHtml(CL.ov, CL.ext, Date.now(), CL.closed, claudeListUi());
}

/** What the home draws beyond the overview: whether Projects is in Edit, and whether its older rows are open. */
function claudeListUi() {
  return { edit: CL.ui.edit, older: CL.ui.older, oldArch: CL.ui.oldArch, agents: CL.agents, agentsPanel: CL.ui.agentsPanel, agentsOpen: CL.ui.agentsOpen };
}

/**
 * The home on its own (a phone), or, on a computer, the three columns of
 * mockup 07: the nav, the home column (#cl-side) and an empty chat column
 * until a project is picked. A reader typing an answer into a Needs-you card
 * is never repainted under their fingers: the repaint waits for focusout.
 */
function claudePaintList() {
  const el = $('view-claude');
  if (claudeListBusy()) { CL.listDirty = true; return; }
  if (wide()) {
    if (!el.classList.contains('split') || !$('cl-side') || !$('cl-pick')) {
      el.classList.add('split');
      el.innerHTML = `<div class="cside" id="cl-side"></div><div class="cmain"><div class="cpick" id="cl-pick"><b>Pick a project</b><span>Its conversation opens here.</span></div></div>`;
    }
    claudePaintSide();
    return;
  }
  el.classList.remove('split');
  el.innerHTML = listHtml(CL.ov, CL.ext, Date.now(), CL.closed, claudeListUi());
}

/** Focus in a Needs-you card's form: a repaint now would drop the caret. */
function claudeListBusy() {
  const a = document.activeElement;
  return !!(a && a.closest?.('.cn') && a.matches('input, textarea'));
}

/** The Needs-you cards' clicks (needs-view.js), wired once on the page that holds them. */
function claudeWireNeeds(el) {
  if (CL.needsWired === el) return;
  CL.needsWired = el;
  wireNeeds(el, {
    needs: () => foldNeeds(CL.ov?.needs, CL.agents),
    post: async (sid, body) => {
      const r = await api(`/api/v1/claude/sessions/${encodeURIComponent(sid)}/answer`, { method: 'POST', body: JSON.stringify(body) });
      const d = await r.json().catch(() => ({}));
      return { ok: r.ok, detail: d.detail || d.error || (r.ok ? '' : String(r.status)) };
    },
    open: (sid) => claudeGo(`claude/${sid}`),
    repaint: () => claudeRepaintLists(),
    error: (text) => banner(text),
  });
  el.addEventListener('focusout', () => setTimeout(() => {
    if (CL.listDirty && !claudeListBusy()) { CL.listDirty = false; claudeRepaintLists(); }
  }, 0));
}

/** The Claude tab's badge: how many things need Devon (overview.needs). */
function claudeBadge() {
  const b = document.querySelector('#tabs [data-view="claude"]');
  if (!b) return;
  b.querySelector('.tabbadge')?.remove();
  b.insertAdjacentHTML('beforeend', tabBadgeHtml(needsCount(CL.ov, CL.agents)));
  sideUsagePaint(); // every overview refresh already lands here: the sidebar follows it, no extra fetch
}

function claudeRepaintLists() {
  claudeBadge();
  if (claudeListBusy()) { CL.listDirty = true; return; }
  claudePaintSide();
  usagePaintMachines();
  if (!CL.sid && CL.route === 'claude') claudePaintList();
  if (CL.route === 'claude/terminals') claudePaintTerminals();
  if (CL.route === 'claude/archive') claudePaintArchive();
}

/**
 * The sessions each online machine has that casa did not start. Fetched when
 * the list shows and every 30 s while it does; a failed fetch keeps the last
 * good list and says so in that machine's popover.
 */
function claudeLoadExt(force = false) {
  const now = Date.now();
  for (const r of (CL.ov?.runners || []).filter((x) => x.online)) {
    const cur = CL.ext[r.id] || {};
    if (cur.loading || (!force && cur.at && now - cur.at < 30_000)) continue;
    CL.ext[r.id] = { ...cur, loading: true };
    const pages = cur.pages || 1;
    apiJson(`/api/v1/claude/external?runner=${encodeURIComponent(r.id)}&offset=0&limit=${60 * pages}`)
      .then((d) => { CL.ext[r.id] = { sessions: d.sessions || [], at: Date.now(), older: !!d.older, next: 60 * pages, pages }; })
      .catch((err) => { CL.ext[r.id] = { ...cur, loading: false, error: err.message, at: Date.now() }; })
      .finally(() => { claudeRepaintLists(); if (CL.extView) claudePaintExt(); });
  }
}

/** The list's entry for the open terminal session: its title, project and cwd. */
function claudeExtItem() {
  const v = CL.extView;
  return v ? mergeSessions(CL.ov, CL.ext).find((i) => i.kind === 'ext' && i.id === v.id && i.runner === v.runner) || null : null;
}

function claudeExtState() {
  const v = CL.extView;
  const r = (CL.ov?.runners || []).find((x) => x.id === v.runner);
  return { r, state: extViewState(v.x, !!r?.online) };
}

function claudePaintExt() {
  const v = CL.extView;
  if (!v) return;
  const { state } = claudeExtState();
  const h = $('cl-head');
  if (h) h.innerHTML = extHeadHtml({ runner: v.runner, item: claudeExtItem(), state, ov: CL.ov });
  const log = $('cl-log');
  const events = v.x?.events || [];
  if (log && log.dataset.n !== String(events.length)) {
    log.dataset.n = String(events.length);
    log.innerHTML = events.length ? logHtml(events.map((e, n) => ({ seq: n + 1, e }))) : v.x ? '<p class="empty">Nothing to show yet.</p>' : '<p class="empty">loading…</p>';
    CL.follow?.changed();
  }
  claudePaintComposer();
}

/** Read it (history + is it live). While live, read again every 10 s: watching is the point. */
async function claudeReadExt(route) {
  const v = CL.extView;
  if (!v) return;
  clearTimeout(CL.extPoll);
  const cwd = claudeExtItem()?.cwd || v.cwd;
  try {
    v.x = await apiJson(`/api/v1/claude/external/${encodeURIComponent(v.runner)}/${encodeURIComponent(v.id)}${cwd ? `?cwd=${encodeURIComponent(cwd)}` : ''}`);
  } catch (err) { v.x = { ...(v.x || {}), error: err.message }; }
  if (CL.route !== route) return;
  claudePaintExt();
  if (v.x?.live || v.x?.error) CL.extPoll = setTimeout(() => { if (CL.route === route && !document.hidden) claudeReadExt(route); }, 10_000);
}

/** The first message to a terminal session takes it over, then sends: one tap, no modal. */
async function claudeSendExt(text, images, files, post) {
  const v = CL.extView;
  const item = claudeExtItem();
  const cwd = item?.cwd || v.cwd || '';
  const r = await post(`/api/v1/claude/external/${encodeURIComponent(v.runner)}/${encodeURIComponent(v.id)}/takeover`,
    { confirm: true, cwd, title: item?.title || 'Terminal session' });
  const d = await r.json().catch(() => ({}));
  if (!r.ok && d.error !== 'already_in_casa') {
    banner(`Not sent: ${d.detail || d.error || r.status}`);
    claudeReadExt(CL.route); // it may have turned out to be live: show that
    return false;
  }
  const sid = d.id || v.id;
  const m = await post(`/api/v1/claude/sessions/${sid}/message`, { text, images, files });
  const ok = m.ok;
  if (!ok) { const e = await m.json().catch(() => ({})); banner(`Not sent: ${e.detail || e.error || m.status}`); }
  // It is casa's now: drop it from the machine's list until the next fetch says so too.
  const x = CL.ext[v.runner];
  if (x?.sessions) x.sessions = x.sessions.filter((s) => s.id !== v.id);
  claudeReplace(`claude/${sid}`);
  return ok;
}

function claudeCommands() {
  if (CL.commands.length) return CL.commands;
  return (CL.ov?.runners || []).find((r) => r.id === (CL.session?.runner || CL.form.runner))?.commands
    || (CL.ov?.runners || [])[0]?.commands || [];
}

function claudePaintHead() {
  const h = $('cl-head');
  if (h && CL.session) h.innerHTML = sessionHeadHtml(CL.session, CL.ov, CL.online);
  claudePaintConn();
  sessionSheetPaint();
}

/* ---- teams: the panel in a manager's (or worker's) view ---- */
const claudeIsManager = () => CL.session?.role === 'manager' && !CL.session?.parent_id;

function claudePaintTeam() {
  const el = $('cl-team');
  if (!el) return;
  const s = CL.session;
  if (!s || (!s.parent_id && s.role !== 'manager')) { el.innerHTML = ''; return; }
  // The strip replaced the in-chat Team panel (redesign chunk 8/10): the team page has every worker and the project defaults.
  el.innerHTML = `${s.parent_id ? workerHeadHtml(s, CL.team) : ''}${teamStripHtml(CL.team, { self: s.id, max: wide() ? 6 : 2 })}`;
}

/** A project's team defaults (manager mode, ask before deploy, model tiers), as the team page edits them. */
function claudeProjectDefs(runner, project) {
  return (CL.ov?.projects || []).find((p) => p.runner === runner && p.project === project)
    || { runner, project, manager_default: false, ask_deploy: false, models: { light: 'haiku', standard: 'sonnet', heavy: 'opus' } };
}

/** The team page's body: the workers, then (for a top manager) the project's defaults, open after a save. */
function claudeTeamPageHtml(t) {
  const root = t?.root;
  const defs = root && root.role === 'manager' && !root.parent_id && root.runner && root.project ? claudeProjectDefs(root.runner, root.project) : null;
  const saved = CL.teamSaved;
  const limSaved = CL.limitsSaved;
  CL.teamSaved = null;
  CL.limitsSaved = null;
  const keep = $('cl-teampage')?.querySelector('details.cdefs')?.open;
  // The machine's live team limits for this project (runner op project_limits), when its runner reports them.
  const lim = defs ? ((CL.ov?.runners || []).find((r) => r.id === root.runner)?.project_limits || []).find((x) => x.name === root.project) || null : null;
  const d = defs ? defaultsHtml(defs, saved, lim, limSaved) : '';
  return `${teamPageHtml(t)}${saved || limSaved || keep ? d.replace('<details class="cdefs">', '<details class="cdefs" open>') : d}`;
}

/** The team digest (meters come from the scanner, so it is fetched, not pushed). At most every 3 s. */
function claudeLoadTeam(now = true) {
  const sid = CL.sid;
  if (!sid || !CL.session || (!CL.session.parent_id && CL.session.role !== 'manager')) return;
  clearTimeout(CL.teamTimer);
  CL.teamTimer = setTimeout(async () => {
    try {
      const t = await apiJson(`/api/v1/claude/sessions/${sid}/team`);
      if (sid !== CL.sid) return;
      CL.team = t;
      claudePaintTeam();
    } catch { /* the last good panel stays; the next frame retries */ }
  }, now ? 0 : 3000);
}

async function claudeTeamDefaults(form) {
  const fd = new FormData(form);
  const body = {
    manager_default: fd.get('manager_default') === 'on', ask_deploy: fd.get('ask_deploy') === 'on',
    models: Object.fromEntries(['light', 'standard', 'heavy'].map((k) => [k, String(fd.get(k) || '').trim()]).filter(([, v]) => v)),
  };
  const r = await api(`/api/v1/claude/projects/${encodeURIComponent(form.dataset.runner)}/${encodeURIComponent(form.dataset.project)}`, { method: 'PUT', body: JSON.stringify(body) });
  const d = await r.json().catch(() => ({}));
  if (r.ok && CL.ov) {
    CL.ov.projects = [...(CL.ov.projects || []).filter((p) => !(p.runner === d.runner && p.project === d.project)), d];
  }
  CL.teamSaved = r.ok ? { ok: true, text: 'Saved. New workers and managers use these.' } : { ok: false, text: `Not saved: ${d.detail || d.error || r.status}` };
  if ($('cl-teampage') && CL.teamPage) $('cl-teampage').innerHTML = claudeTeamPageHtml(CL.teamPage);
}

/** Save a project's team limits live (PATCH …/projects/:project/limits): a changed number sets it, a cleared field drops the live value. */
async function claudeTeamLimits(form) {
  const body = {};
  let bad = '';
  for (const el of form.querySelectorAll('input[name]')) {
    const v = el.value.trim();
    if (!v) { if (el.dataset.had) body[el.name] = null; continue; }
    const n = Number(v);
    if (!Number.isFinite(n)) { bad = `${el.name}: ${v} is not a number`; break; }
    body[el.name] = n;
  }
  if (!bad && !Object.keys(body).length) bad = 'nothing to change';
  if (bad) CL.limitsSaved = { ok: false, text: `Not saved: ${bad}` };
  else {
    try {
      const r = await api(`/api/v1/claude/runners/${encodeURIComponent(form.dataset.runner)}/projects/${encodeURIComponent(form.dataset.project)}/limits`, { method: 'PATCH', body: JSON.stringify(body) });
      const d = await r.json().catch(() => ({}));
      if (r.ok) {
        const x = (CL.ov?.runners || []).find((y) => y.id === form.dataset.runner);
        if (x && Array.isArray(d.project_limits)) x.project_limits = d.project_limits;
        CL.limitsSaved = { ok: true, text: 'Saved. The next worker uses these.' };
      } else CL.limitsSaved = { ok: false, text: `Not saved: ${d.detail || d.error || r.status}` };
    } catch (err) { CL.limitsSaved = { ok: false, text: `Not saved: ${err?.message || 'network error'}` }; }
  }
  if ($('cl-teampage') && CL.teamPage) $('cl-teampage').innerHTML = claudeTeamPageHtml(CL.teamPage);
}

function claudePaintLog() {
  if (CL.paintFrame) { cancelAnimationFrame(CL.paintFrame); CL.paintFrame = 0; }
  const log = $('cl-log');
  if (!log) return;
  if (CL.sid && CL.syncedSid === CL.sid) {
    CHATS.put(CL.sid, { events: CL.events, lastSeq: CL.lastSeq, earlier: CL.earlier, session: CL.session, team: CL.team, commands: CL.commands, online: CL.online });
  }
  const open = [...log.querySelectorAll('details:not(.csteps)')].map((d) => d.open);
  const openSteps = new Set([...log.querySelectorAll('details.csteps[open]')].map((d) => d.dataset.key));
  log.innerHTML = logHtml(CL.events);
  log.querySelectorAll('details:not(.csteps)').forEach((d, i) => { if (i < open.length) d.open = open[i]; });
  log.querySelectorAll('details.csteps').forEach((d) => { if (openSteps.has(d.dataset.key)) d.open = true; });
  const ear = $('cl-earlier');
  if (ear) ear.innerHTML = CL.earlier ? `<button class="cearlier" data-earlier type="button">Earlier messages</button>` : '';
  const lim = $('cl-limit');
  if (lim) lim.innerHTML = limitBanner(CL.events);
  const todos = latestTodos(CL.events);
  const t = $('cl-todo');
  if (t) { t.innerHTML = todos && todos.length ? todoHtml(todos, true) : ''; }
  const live = $('cl-live');
  if (live) { live.hidden = !CL.delta; live.textContent = CL.delta; }
  const pend = $('cl-pend');
  if (pend) {
    const keep = new Map([...pend.querySelectorAll('form[data-rid]')].map((f) => [f.dataset.rid, f]));
    const want = CL.pending.map((a) => a.rid);
    // Rebuild only when the set of questions changed: a half-typed answer survives every repaint.
    if (want.join() !== [...keep.keys()].join()) pend.innerHTML = CL.pending.map(askHtml).join('');
  }
  CL.follow?.changed(); // follows only while the reader is at the bottom
}

/** The machine chosen in New, when it is asleep: starting wakes it and holds the first message (no attachments). */
const claudeNewAsleep = () => $('view-claude')?.querySelector('form[data-form="new"]')?.dataset.asleep || '';

function claudePaintComposer() {
  const c = $('cl-comp');
  if (!c) { nativeComposerSync(); return; }
  claudePaintComposer_(c);
  claudeWatchComposer(c);
  nativeComposerSync();
}
function claudePaintComposer_(c) {
  const isNew = CL.route === 'claude/new';
  // A worker is read-only: no input at all, one solid line saying why.
  if (!isNew && !CL.extView && CL.session?.parent_id) { c.innerHTML = readAlongHtml(claudeManagerOf(CL.session)?.title); return; }
  if (!isNew && !CL.extView && CL.session?.moved_to) {
    c.innerHTML = movedHtml(CL.session, (CL.ov?.sessions || []).find((x) => x.id === CL.session.moved_to)?.title);
    return;
  }
  let ext = null;
  if (CL.extView) {
    const { r, state } = claudeExtState();
    ext = { online: !!r?.online, ...extComposer(state, machineName(r, CL.ov) || CL.extView.runner, CL.extView.x) };
  }
  const opts = {
    online: isNew ? !claudeNewAsleep() : ext ? ext.online : CL.online,
    // A casa session's message is held while its machine is offline (src/claude.ts send).
    queue: isNew || (!ext && !CL.session?.parent_id),
    status: isNew || ext ? 'idle' : CL.session?.status,
    lock: ext?.lock || (!isNew && CL.session?.kind === 'handoff_writer' ? 'A handoff writer: read-only. Its card shows how the hand off went.' : null),
  };
  CL.compModel = composerModel(opts);
  // Patched, never replaced: the textarea and the buttons under a finger keep
  // their identity through every live update (composer.js says why).
  // Focus and caret outlive a rebuilt box: if the textarea has to be made anew, the new one takes over.
  const was = c.querySelector('textarea[data-input]');
  const keep = was && document.activeElement === was ? [was.selectionStart, was.selectionEnd, was.selectionDirection || 'none'] : null;
  const { ta, fresh } = patchComposer(c, composerHtml({
    ...opts,
    draft: CL.draft, commands: claudeCommands(), slash: CL.slash, sending: CL.sending,
    notice: ext?.notice || null,
    chips: isNew ? '' : composerChipsHtml({ s: CL.extView ? null : CL.session, ov: CL.ov, meter: CL.meter, ext: !!CL.extView }),
  }));
  if (ta) {
    if (fresh) { ta.value = CL.draft.text || ''; autosize(ta); }
    if (fresh && keep && !ta.disabled && !NATIVE_COMPOSER) { ta.focus({ preventScroll: true }); try { ta.setSelectionRange(...keep); } catch { /* none */ } }
    if (CL.focusDraft != null && !ta.disabled && !NATIVE_COMPOSER) {
      const at = typeof CL.focusDraft === 'number' ? CL.focusDraft : ta.value.length;
      CL.focusDraft = null;
      ta.focus(); ta.setSelectionRange(at, at);
    }
  }
}

/** The page keeps room for the composer, however tall it grows (images, notes, a long draft). */
function claudeWatchComposer(c) {
  const el = c.firstElementChild;
  if (CL.compWatched === el) return;
  CL.compWatched = el;
  CL.compRO?.disconnect();
  CL.compRO = new ResizeObserver(() => {
    const h = el.isConnected ? el.getBoundingClientRect().height : 0;
    if (h) document.body.style.setProperty('--ccomp-h', `${Math.ceil(h)}px`);
  });
  if (el) CL.compRO.observe(el);
}

function autosize(t) { t.style.height = 'auto'; t.style.height = `${Math.min(t.scrollHeight, innerHeight * 0.38)}px`; }

/** Phone photos: downscaled and re-encoded before they leave, so a 12 MP
 *  photo is ~300 KB and inside the API's 5 MB-per-image limit. */
function shrinkImage(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const k = Math.min(1, 1568 / Math.max(img.width, img.height));
      const cv = document.createElement('canvas');
      cv.width = Math.round(img.width * k); cv.height = Math.round(img.height * k);
      const cx = cv.getContext('2d'); cx.fillStyle = '#fff'; cx.fillRect(0, 0, cv.width, cv.height);
      cx.drawImage(img, 0, 0, cv.width, cv.height);
      URL.revokeObjectURL(url);
      const dataUrl = cv.toDataURL('image/jpeg', 0.86);
      resolve({ mime: 'image/jpeg', data: dataUrl.split(',')[1], preview: dataUrl });
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error(`${file.name} is not an image this browser can read`)); };
    img.src = url;
  });
}

const readB64 = (file) => new Promise((resolve, reject) => {
  const r = new FileReader();
  r.onload = () => resolve(String(r.result).split(',')[1] || '');
  r.onerror = () => reject(r.error);
  r.readAsDataURL(file);
});

/** Picked, pasted or dropped files -> pending attachments. Never silent: every
 *  rejection lands in CL.draft.note, shown above the input. */
function claudeAddFiles(list) {
  const draft = CL.draft;
  const prev = draft.reading || Promise.resolve();
  draft.reading = prev.then(() => claudeReadFiles(draft, list));
  return draft.reading;
}
async function claudeReadFiles(draft, list) {
  const notes = [];
  draft.busy = true; draft.note = '';
  claudePaintComposer();
  for (const f of list) {
    const v = attachVerdict(f, draft.images.length);
    try {
      if (v === 'image') draft.images.push(await shrinkImage(f));
      else if (v === 'gif') { const data = await readB64(f); draft.images.push({ mime: 'image/gif', data, preview: `data:image/gif;base64,${data}` }); }
      else if (v === 'file') {
        if (f.size > 25 * 1024 * 1024) notes.push(`${f.name} is over 25 MB, so it was not attached.`);
        else draft.files.push({ name: f.name || 'file', data: await readB64(f) });
      } else notes.push(v.error);
    } catch (err) {
      notes.push(isHeic(f) ? `${f.name || 'That photo'} is a HEIC image this browser cannot convert. Choose it again from Photos (not Files), or share it as JPEG.` : (err.message || `Could not read ${f.name || 'a file'}.`));
    }
  }
  draft.busy = false; draft.note = notes.join(' ');
  if (draft === CL.draft) claudePaintComposer();
}

function claudeAttach(input) {
  const list = [...input.files];
  input.value = '';
  return claudeAddFiles(list);
}

/*
 * Send. The draft is cleared the moment Send is tapped, like any chat app, and
 * comes back (merged with anything typed since) if the send fails, with a
 * banner saying why. It used to be cleared only on success, by wiping the
 * textarea, which also wiped the next message if Devon had started typing it
 * while the first was in flight.
 *
 * `input` is {text, images, files}; the web composer reads its own, and the
 * iOS shell's native composer passes its own (window.casaComposer.send). One
 * implementation for both. Resolves true when the message was accepted.
 */
const SEND_TIMEOUT_MS = 120_000;

function claudeTakeDraft(draft) {
  const taken = { text: draft.text, images: draft.images, files: draft.files };
  draft.text = ''; draft.images = []; draft.files = []; draft.note = '';
  return taken;
}
function claudeGiveBack(key, draft, taken) {
  draft.text = restoreText(taken.text, draft.text);
  draft.images = [...taken.images, ...draft.images];
  draft.files = [...taken.files, ...draft.files];
  DRAFTS.save(key);
  if (draft === CL.draft) {
    const ta = $('cl-comp')?.querySelector('textarea[data-input]');
    if (ta) { ta.value = draft.text; autosize(ta); }
    nativeComposerSync(true);
  }
}

async function claudeSend(compactFirst, input = null) {
  if (CL.sending) return false; // the button shows it is busy
  const key = CL.dkey;
  const draft = CL.draft;
  const ta = $('cl-comp')?.querySelector('textarea[data-input]');
  if (!input && ta) draft.text = ta.value;
  // A photo still being read is part of this message: wait for it rather than send without it.
  if (!input && draft.busy) {
    CL.sending = true; claudePaintComposer();
    try { await draft.reading; } finally { CL.sending = false; }
  }
  const msg = input || { text: draft.text, images: draft.images, files: draft.files };
  const text = (msg.text || '').trim();
  if (!text && !msg.images?.length && !msg.files?.length) { if (!input && ta && !NATIVE_COMPOSER) ta.focus(); return false; }
  if (CL.route !== 'claude/new' && compactFirst === undefined && CL.meter?.resume?.on && CL.meter?.controllable) {
    return new Promise((resolve) => usageResumeSheet(() => resolve(claudeSend(true, input)), () => resolve(claudeSend(false, input))));
  }
  const images = (msg.images || []).map(({ mime, data }) => ({ mime, data }));
  const files = msg.files || [];
  const taken = input ? null : claudeTakeDraft(draft);
  const bannerBefore = LAST_BANNER;
  if (taken) {
    DRAFTS.save(key);
    CL.slash = null;
    if (ta) { ta.value = ''; autosize(ta); }
  }
  CL.sending = true;
  claudePaintComposer();
  let ok = false;
  const post = (path, body) => api(path, { method: 'POST', body: JSON.stringify(body), signal: AbortSignal.timeout(SEND_TIMEOUT_MS) });
  try {
    if (CL.extView) {
      if (extViewState(CL.extView.x, true) !== 'resumable') { banner('Not sent: this session is still running in its terminal.'); return false; }
      ok = await claudeSendExt(text, images, files, post);
      return ok;
    }
    if (CL.route === 'claude/new') {
      const form = $('view-claude').querySelector('form[data-form="new"]');
      const fd = new FormData(form);
      const body = { runner: fd.get('runner'), project: fd.get('project'), model: fd.get('model') || null, mode: fd.get('mode'), text, images, files, manager: fd.get('manager') === 'on' };
      const r = await post('/api/v1/claude/sessions', body);
      const d = await r.json().catch(() => ({}));
      if (!r.ok) { banner(`Not started: ${d.detail || d.error || r.status}`); return false; }
      ok = true;
      claudeReplace(`claude/${d.id}`);
      return true;
    }
    const r = await post(`/api/v1/claude/sessions/${CL.sid}/message`, { text, images, files, compact_first: compactFirst === true });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) { banner(r.status === 409 ? `Not sent — ${d.detail || 'the machine is offline'}` : `Not sent: ${d.detail || d.error || r.status}`); return false; }
    ok = true;
    return true;
  } catch (err) {
    const why = err?.name === 'TimeoutError' ? 'no answer from casa' : err?.message || 'network error';
    banner(`Not sent: ${why}. Your message is still in the box.`);
    return false;
  } finally {
    CL.sending = false;
    if (!ok && taken) {
      claudeGiveBack(key, draft, taken);
      // The banner sits at the top of the page, out of sight under a long
      // chat: say why beside the Send that was pressed, too.
      if (LAST_BANNER !== bannerBefore) draft.note = LAST_BANNER.msg;
    }
    claudePaintComposer();
  }
}

async function claudeAnswer(form, act) {
  const rid = form.dataset.rid;
  const kind = form.dataset.kind;
  const msg = form.querySelector('.cmsg')?.value.trim() || '';
  let body;
  if (act === 'deny') body = { rid, behavior: 'deny', message: msg || (kind === 'question' ? 'Devon skipped the question.' : undefined) };
  else if (kind === 'question') {
    const answers = {};
    const qs = CL.pending.find((a) => a.rid === rid)?.input?.questions || [];
    form.querySelectorAll('fieldset[data-q]').forEach((fs) => {
      const q = qs[Number(fs.dataset.q)];
      if (!q) return;
      const picked = [...fs.querySelectorAll('input:checked')].map((i) => i.value);
      const other = fs.querySelector('.cother')?.value.trim();
      if (other) picked.push(other);
      answers[q.question] = picked.join(', ') || '[No preference]';
    });
    body = { rid, behavior: 'allow', answers };
  } else if (kind === 'plan' && msg && act !== 'allow' && act !== 'allow-edits') body = { rid, behavior: 'deny', message: msg };
  else body = { rid, behavior: 'allow', then_mode: act === 'allow-edits' ? 'acceptEdits' : undefined };
  form.querySelectorAll('button').forEach((b) => { b.disabled = true; });
  const r = await api(`/api/v1/claude/sessions/${CL.sid}/answer`, { method: 'POST', body: JSON.stringify(body) });
  if (!r.ok) {
    const d = await r.json().catch(() => ({}));
    banner(`Not answered: ${d.detail || d.error || r.status}`);
    form.querySelectorAll('button').forEach((b) => { b.disabled = false; });
  }
}

async function claudePost(path, body) {
  const r = await api(`/api/v1/claude/sessions/${CL.sid}/${path}`, { method: 'POST', body: JSON.stringify(body || {}) });
  if (!r.ok) { const d = await r.json().catch(() => ({})); banner(`${path}: ${d.detail || d.error || r.status}`); }
  return r.ok;
}

/* Into and out of a session: claude-nav.js. The list's scroll (page, and the
   split view's sidebar) is kept so back lands where the reader left it. */
const CLNAV = { history, show: (route) => show_(route, false) };
function claudeKeepScroll() {
  if (CL.route === 'claude') CL.listY = scrollY;
  CL.sideY = $('cl-side')?.scrollTop ?? CL.sideY;
}
function claudeGo(route) { claudeKeepScroll(); goTo(route, CLNAV); }
function claudeReplace(route) { claudeKeepScroll(); replaceWith(route, CLNAV); }

function claudeWire(el) {
  el.onclick = async (ev) => {
    const t = ev.target;
    if (t.closest('[data-back]')) { goBack(CLNAV); return; }
    const ag = t.closest('[data-agent]');
    if (ag) { const k = ag.dataset.agent; if (!agentOpen.delete(k)) agentOpen.add(k); claudePaintLog(); $('cl-log')?.querySelector(`[data-agent="${k}"]`)?.focus({ preventScroll: true }); return; }
    if (t.closest('[data-earlier]')) { claudeLoadEarlier(t.closest('[data-earlier]')); return; }
    if (t.closest('.cn')) return; // a Needs-you card: needs-view.js owns its clicks (claudeWireNeeds)
    const wa = t.closest('[data-wacct]');
    if (wa) {
      // Auto / <account> for new workers on that machine (runner/src/accounts.mjs).
      if (wa.disabled || wa.getAttribute('aria-pressed') === 'true') return;
      wa.disabled = true;
      try {
        const r = await api(`/api/v1/claude/runners/${encodeURIComponent(wa.dataset.wacctRunner)}/worker-account`, { method: 'POST', body: JSON.stringify({ mode: wa.dataset.wacct }) });
        if (!r.ok) { const d = await r.json().catch(() => ({})); banner(`New workers not switched: ${d.detail || d.error || r.status}`); }
      } catch (err) { banner(`New workers not switched: ${err?.message || 'network error'}`); }
      // The overview broadcast repaints with the runner's confirmed choice.
      claudeRepaintLists();
      return;
    }
    const wk = t.closest('[data-wake]');
    if (wk) { if (!wk.disabled) runnerWake(wk.dataset.wake); return; }
    const ru = t.closest('[data-rupdate]');
    if (ru) { if (!ru.disabled) runnerUpdateAsk(ru.dataset.rupdate); return; }
    // Update when idle (op drain) and its inline Cancel confirm.
    const rd = t.closest('[data-rdrain],[data-rdrain-cancel],[data-rdrain-stop],[data-rdrain-keep]');
    if (rd) { if (!rd.disabled) runnerDrainClick(rd); return; }
    // Update when idle, the gentle way (op pause) and its inline Cancel confirm.
    const rp = t.closest('[data-rpause],[data-rpause-cancel],[data-rpause-stop],[data-rpause-keep]');
    if (rp) { if (!rp.disabled) runnerPauseClick(rp); return; }
    if (t.closest('[data-agents-quick]')) { CL.agents = { ...CL.agents, on: !CL.agents.on }; saveAgentPrefs(CL.agents); claudePutAgentPrefs(CL.agents); claudeRepaintLists(); return; }
    if (t.closest('[data-agents-prefs]')) { CL.ui.agentsPanel = !CL.ui.agentsPanel; claudeRepaintLists(); return; }
    const agt = t.closest('[data-agents-toggle]');
    if (agt) { const id = agt.dataset.agentsToggle; CL.ui.agentsOpen[id] = !CL.ui.agentsOpen[id]; claudeRepaintLists(); return; }
    const agp = t.closest('[data-agpref]');
    if (agp) {
      const k = agp.dataset.agpref;
      if (k === 'on') CL.agents = { ...CL.agents, on: agp.checked };
      else if (k === 'flat') { const { flat, ...rest } = CL.agents; CL.agents = agp.checked ? { ...rest, flat: true } : rest; }
      else if (k === 'scope') CL.agents = { ...CL.agents, scope: agp.value };
      else CL.agents = { ...CL.agents, projects: agp.checked ? [...new Set([...CL.agents.projects, agp.value])] : CL.agents.projects.filter((x) => x !== agp.value) };
      saveAgentPrefs(CL.agents); claudePutAgentPrefs(CL.agents); claudeRepaintLists(); return;
    }
    if (t.closest('[data-proj-edit]')) { CL.ui.edit = !CL.ui.edit; claudeRepaintLists(); return; }
    if (t.closest('[data-arch-old],[data-arch-old-yes],[data-arch-old-cancel]')) { archiveOldClick(t); return; }
    if (t.closest('[data-proj-older]')) { CL.ui.older = !CL.ui.older; claudeRepaintLists(); return; }
    const bo = t.closest('[data-browse-open],[data-browse-go],[data-browse-pick],[data-browse-close],[data-browse-mk],[data-browse-mk-create],[data-browse-mk-cancel]');
    if (bo && t.closest('form[data-form="newproj"]')) { if (!bo.disabled) claudeBrowse(bo); return; }
    if (t.closest('[data-proj-new]')) { CL.np = { form: {}, st: {}, browse: null }; claudeGo('claude/newproject'); return; }
    if (t.closest('[data-terminals]')) { claudeGo('claude/terminals'); return; }
    if (t.closest('[data-archive-page]')) { claudeGo('claude/archive'); return; }
    if (t.closest('[data-latest]')) { CL.follow?.latest(); return; }
    if (archiveClick(t)) return;
    if (sessionSheetClick(t)) return;
    if (handoffClick(t)) return;
    if (usageClick(t)) return;
    const lf = t.closest('[data-lock-free]');
    if (lf) { lockFreeAsk(lf.dataset.lockFree, lf.dataset.lockWhat); return; }
    if (terminalsClick(t)) return;
    if (t.closest('[data-resume-cancel]')) {
      // Devon's "Don't resume": the runner turns it off; its event repaints the row and the header.
      void (async () => {
        const r = await api(`/api/v1/claude/sessions/${CL.sid}/autoresume/cancel`, { method: 'POST', body: '{}' });
        if (!r.ok) { const d = await r.json().catch(() => ({})); banner(`Auto-resume not cancelled: ${d.detail || d.error || r.status}`); }
      })();
      return;
    }
    const rl = t.closest('[data-resume-lost]');
    if (rl) {
      // Resume a lost worker (runner feature lost1): its own session, or a fresh one on its branch; its manager is told.
      rl.disabled = true;
      void (async () => {
        const r = await api(`/api/v1/claude/sessions/${encodeURIComponent(rl.dataset.resumeLost)}/resume-lost`, { method: 'POST', body: '{}' });
        if (!r.ok) { const d = await r.json().catch(() => ({})); banner(`Not resumed: ${d.detail || d.error || r.status}`); rl.disabled = false; }
        claudeLoadTeam();
      })();
      return;
    }
    if (t.closest('[data-wstop]')) {
      confirmSheet({ title: 'Stop this worker?', body: 'It stops now, and so do any workers under it. Its manager is told. Committed work stays on its branch.', yes: 'Stop', onYes: async () => {
        const r = await api(`/api/v1/claude/sessions/${CL.sid}/stop`, { method: 'POST', body: '{}' });
        if (!r.ok) { const d = await r.json().catch(() => ({})); banner(`Not stopped: ${d.detail || d.error || r.status}`); }
        claudeLoadTeam();
      } });
      return;
    }
    if (t.matches('[data-askdeploy]') || t.closest('form[data-form="tdefs"]') || t.closest('form[data-form="tlimits"]') || t.closest('details.cdefs > summary')) return; // handled on change / submit; no navigation
    const tp = t.closest('[data-team-page]');
    if (tp) { claudeGo(`claude/${tp.dataset.teamPage}/team`); return; }
    const row = t.closest('[data-sid]');
    if (row?.tagName === 'A') ev.preventDefault(); // a link to a team member: one history entry, not two
    if (row) { claudeGo(`claude/${row.dataset.sid}`); return; }
    if (t.closest('[data-new]')) { claudeGo('claude/new'); return; }
    const grp = t.closest('[data-group]');
    if (grp) {
      // Toggled in place, not repainted: the list may be in the sidebar or the main view.
      const open = grp.getAttribute('aria-expanded') !== 'true';
      if (open) delete CL.closed[grp.dataset.group]; else CL.closed[grp.dataset.group] = true;
      grp.setAttribute('aria-expanded', String(open));
      grp.closest('.cgroup').classList.toggle('shut', !open);
      grp.closest('.cgroup').querySelector('.cgb').hidden = !open;
      return;
    }
    const ext = t.closest('[data-ext-open]');
    if (ext) { claudeGo(`claude/ext/${ext.dataset.extOpen}`); return; }
    const cmd = t.closest('[data-cmd]');
    if (cmd) {
      CL.draft.text = `/${cmd.dataset.cmd} `;
      DRAFTS.save(CL.dkey);
      CL.slash = null;
      const ta = $('cl-comp').querySelector('textarea');
      if (ta) ta.value = CL.draft.text;
      if (NATIVE_COMPOSER) CL.nativePrefill = true; else CL.focusDraft = CL.draft.text.length;
      claudePaintComposer();
      return;
    }
    const rmi = t.closest('[data-rm-img]');
    if (rmi) { CL.draft.images.splice(Number(rmi.dataset.rmImg), 1); CL.draft.note = ''; claudePaintComposer(); return; }
    const rmf = t.closest('[data-rm-file]');
    if (rmf) { CL.draft.files.splice(Number(rmf.dataset.rmFile), 1); claudePaintComposer(); return; }
    if (t.closest('[data-send]')) { claudeSend(); return; }
    if (t.closest('[data-stop]')) { claudePost('interrupt'); return; }
    const act = t.closest('[data-act]');
    if (act && act.type === 'button') { claudeAnswer(act.closest('form'), act.dataset.act); return; }
    const title = t.closest('[data-rename]');
    if (title && !title.isContentEditable) {
      title.contentEditable = 'true';
      title.focus();
      document.getSelection()?.selectAllChildren(title);
      const done = async () => {
        title.contentEditable = 'false';
        const v = title.textContent.trim();
        if (v && v !== CL.session.title) await claudePost('rename', { title: v });
        else title.textContent = CL.session.title;
      };
      title.addEventListener('blur', done, { once: true });
      title.addEventListener('keydown', (k) => { if (k.key === 'Enter') { k.preventDefault(); title.blur(); } });
    }
  };
  el.onsubmit = (ev) => {
    ev.preventDefault();
    if (ev.target.matches('form[data-form="usettings"]')) { usageSaveSettings(ev.target); return; }
    if (ev.target.matches('form[data-form="tdefs"]')) { claudeTeamDefaults(ev.target); return; }
    if (ev.target.matches('form[data-form="tlimits"]')) { claudeTeamLimits(ev.target); return; }
    if (ev.target.matches('form[data-form="newproj"]')) { claudeAddProject(ev.target); return; }
    const f = ev.target.closest('form[data-rid]');
    if (f) claudeAnswer(f, 'answer');
  };
  const pasted = (ev) => [...(ev.clipboardData?.items || [])].filter((i) => i.kind === 'file' && /^image\//.test(i.type)).map((i) => i.getAsFile()).filter(Boolean);
  el.onpaste = (ev) => {
    if (!ev.target.matches?.('[data-input]')) return;
    const fs = pasted(ev);
    if (!fs.length) return; // plain text: leave the default paste alone
    ev.preventDefault();
    claudeAddFiles(fs.map((f, n) => (f.name && f.name !== 'image.png') || f.type !== 'image/png' ? f : new File([f], `pasted-${Date.now()}-${n}.png`, { type: f.type })));
  };
  el.ondragover = (ev) => { if (ev.target.closest?.('#cl-comp') && [...(ev.dataTransfer?.types || [])].includes('Files')) ev.preventDefault(); };
  el.ondrop = (ev) => {
    if (!ev.target.closest?.('#cl-comp') || ev.target.closest('.ccomp.off')) return;
    const fs = [...(ev.dataTransfer?.files || [])];
    if (!fs.length) return;
    ev.preventDefault();
    claudeAddFiles(fs);
  };
  el.onchange = (ev) => {
    const t = ev.target;
    if (t.matches('[data-proj-lead]')) { claudeSetLead(t); return; }
    if (t.matches('[data-attach]')) { claudeAttach(t); return; }
    if (t.matches('[data-askdeploy]')) { claudeAskDeploy(t.checked).then((ok) => { if (!ok) t.checked = !t.checked; }); return; }
    if (t.matches('[data-ctl="mode"]')) { claudePost('mode', { mode: t.value }); return; }
    if (t.matches('[data-ctl="model"]')) { if (t.value) claudePost('model', { model: t.value }); return; }
    if (t.name === 'runner' && t.closest('form[data-form="newproj"]')) {
      const fd = new FormData(t.closest('form'));
      CL.np = { form: { runner: fd.get('runner'), name: fd.get('name'), path: fd.get('path') }, st: {}, browse: null };
      renderClaude(CL.route);
      return;
    }
    if (t.closest('form[data-form="new"]')) {
      const fd = new FormData(t.closest('form'));
      CL.form = { runner: fd.get('runner'), project: fd.get('project'), model: fd.get('model'), mode: fd.get('mode'), manager: t.name === 'project' || t.name === 'runner' ? undefined : fd.get('manager') === 'on' };
      if (t.name === 'runner' || t.name === 'project') renderClaude(CL.route);
    }
  };
  el.oninput = (ev) => {
    const t = ev.target;
    if (t.matches('[data-browse-filter]')) { claudeBrowseFilter(t); return; }
    if (!t.matches('[data-input]')) return;
    autosize(t);
    CL.draft.text = t.value;
    DRAFTS.save(CL.dkey);
    const m = /^\/(\S*)$/.exec(t.value);
    const slash = m ? m[1] : null;
    if (slash !== CL.slash) { CL.slash = slash; claudePaintComposer(); }
  };
  el.onkeydown = (ev) => {
    if (claudeBrowseKey(ev)) return;
    // Enter sends on a hardware keyboard; on a phone, the send button does. Never mid-composition (an IME's Enter commits the word).
    if (ev.target.matches?.('[data-input]') && enterSends(ev)) { ev.preventDefault(); claudeSend(); }
  };
  // Send and Stop must not take focus from the input: on a phone that drops the
  // keyboard, the page jumps under the finger and the click lands elsewhere.
  el.onmousedown = (ev) => { if (ev.target.closest?.('#cl-comp [data-send], #cl-comp [data-stop]')) ev.preventDefault(); };
}

async function renderClaude(route) {
  const el = $('view-claude');
  if (CL.route !== route) closeSheets(); // a sheet belongs to the page it was opened on
  const moved = CL.route !== route;
  CL.route = route;
  claudeSocket();
  claudeWire(el);
  claudeWireNeeds(el);
  const parts = route.split('/');
  const sub = parts[1] || null;
  const isSession = !!sub && sub !== 'new' && sub !== 'newproject' && sub !== 'ext' && sub !== 'terminals' && sub !== 'archive';
  if (CL.follow) { CL.follow.stop(); CL.follow = null; }
  clearTimeout(CL.extPoll);
  if (sub !== 'ext') CL.extView = null;
  document.body.classList.toggle('csess', !!sub);
  if (!CL.extTick) CL.extTick = setInterval(() => { if (S.view === 'claude' && !document.hidden) claudeLoadExt(); }, 30_000);
  if (!CL.ov) { try { CL.ov = await apiJson('/api/v1/claude'); } catch (err) { el.innerHTML = `<p class="empty">${esc(err.message)}</p>`; return; } }
  if (CL.route !== route) return; // left (or moved on) while the overview loaded

  if (!sub) {
    CL.sid = null; CL.session = null;
    claudeFocus();
    claudePaintList();
    nativeComposerSync();
    claudeLoadExt();
    // Back from a session: where the reader left the list.
    if (CL.listY != null) { scrollTo(0, CL.listY); CL.listY = null; }
    return;
  }

  const split = wide();
  el.classList.toggle('split', split);
  const main = (html) => {
    el.innerHTML = split ? `<div class="cside" id="cl-side"></div><div class="cmain">${html}</div>` : html;
    nativeComposerSync(); // a page with no composer closes the native bar
    if (moved) scrollTo(0, 0); // a new page starts at its top (a chat then follows its log to the latest)
    claudePaintSide();
    const side = $('cl-side');
    if (side) side.scrollTop = CL.sideY;
    if (split) claudeLoadExt();
  };

  if (sub === 'archive') {
    CL.sid = null; CL.session = null;
    document.body.classList.remove('csess');
    claudeFocus();
    main('<div id="cl-archive"></div>');
    CL.archived = null;
    claudePaintArchive();
    claudeLoadArchived();
    return;
  }
  if (sub === 'terminals') {
    CL.sid = null; CL.session = null;
    document.body.classList.remove('csess');
    claudeFocus();
    main('<div id="cl-terms"></div>');
    CL.term.unwire?.();
    CL.term.unwire = wireSwipe($('cl-terms'), (key) => terminalsArchive([key]));
    claudePaintTerminals();
    claudeLoadExt();
    return;
  }
  if (sub === 'usage') {
    CL.sid = null; CL.session = null;
    document.body.classList.remove('csess');
    claudeFocus();
    if (parts[2] === 'settings') { main('<div id="cl-usage"></div>'); await usageLoadSettings(); return; }
    main('<div id="cl-usage"></div>');
    await usageLoad();
    return;
  }
  if (sub === 'handoff') {
    CL.sid = null; CL.session = null;
    claudeFocus();
    main('<div id="cl-hdoc" class="hdocwrap"></div>');
    await renderHandoffDoc(parts[2]);
    return;
  }
  if (sub === 'new') {
    CL.sid = null; CL.session = null; CL.commands = [];
    claudeUseDraft('new');
    main(`${newHtml(CL.ov, CL.form)}<div id="cl-comp"></div>`);
    claudePaintComposer();
    claudeFocus();
    return;
  }
  if (sub === 'newproject') {
    CL.sid = null; CL.session = null;
    claudeFocus();
    main(newProjectHtml(CL.ov, CL.np.form, CL.np.st, CL.np.browse));
    return;
  }
  if (sub === 'ext') {
    CL.sid = null; CL.session = null; CL.commands = [];
    const [runner, id] = parts.slice(2);
    if (CL.extView?.runner !== runner || CL.extView?.id !== id) {
      CL.extView = { runner, id, x: null, cwd: '' };
    }
    if (CL.dkey !== draftKey(route, CL.extView)) claudeUseDraft(draftKey(route, CL.extView));
    CL.extView.cwd = claudeExtItem()?.cwd || CL.extView.cwd;
    CL.meter = null;
    main(`<div id="cl-head"></div><div class="clog" id="cl-log"></div><button class="clatest" data-latest type="button" hidden>↓ Latest</button><div id="cl-comp"></div>`);
    CL.follow = followDom({ watch: [$('cl-log')], pend: null, pill: el.querySelector('[data-latest]'), root: el });
    claudePaintExt();
    usageLoadMeter(id, true); // read-only: casa does not run it (yet)
    claudeLoadExt(); // a reload lands here with no list: its cwd and title come from it
    await claudeReadExt(route);
    if (CL.route === route) CL.follow?.open();
    return;
  }
  if (isSession && parts[2] === 'team') {
    // The team page: every worker, grouped, with its latest line. Reads only; refreshed while it is open.
    CL.sid = null; CL.session = null;
    document.body.classList.remove('csess');
    claudeFocus();
    main('<div id="cl-teampage"><p class="empty">loading…</p></div>');
    const load = async () => {
      if (CL.route !== route) return;
      try {
        const t = await apiJson(`/api/v1/claude/sessions/${encodeURIComponent(sub)}/team`);
        // A repaint must not close the defaults form, nor drop what is being typed into it.
        if (CL.route === route && $('cl-teampage') && !$('cl-teampage').querySelector('form[data-form="tdefs"]')?.contains(document.activeElement)) { CL.teamPage = t; $('cl-teampage').innerHTML = claudeTeamPageHtml(t); }
      }
      catch (err) { if ($('cl-teampage')) $('cl-teampage').innerHTML = `<p class="empty">Could not load the team: ${esc(err.message)}</p>`; }
      clearTimeout(CL.teamPageTimer);
      CL.teamPageTimer = setTimeout(load, 5000);
    };
    clearTimeout(CL.teamPageTimer);
    await load();
    return;
  }
  if (isSession) {
    if (CL.sid !== sub) {
      CL.sid = sub; CL.session = null; CL.events = []; CL.lastSeq = 0; CL.earlier = 0; CL.gen++; CL.pending = []; CL.delta = '';
      CL.commands = []; CL.syncedSid = null;
      claudeUseDraft(sub);
      if (CL.prefill?.sid === sub) {
        // "Ask manager": its line goes first, the cursor after it; a draft already there is kept below.
        const had = CL.draft.text;
        CL.draft.text = had.trim() ? `${CL.prefill.text}\n${had}` : CL.prefill.text;
        DRAFTS.save(sub);
        CL.focusDraft = CL.prefill.text.length;
        CL.nativePrefill = true;
      }
      CL.prefill = null;
    }
    if (CL.meter?.session_id !== sub) CL.meter = null;
    if (CL.team && CL.team.root?.id !== sub && !(CL.team.members || []).some((m) => m.id === sub)) CL.team = null;
    main(`<div id="cl-head"></div><div id="cl-limit"></div><div id="cl-team"></div><div id="cl-todo"></div><div id="cl-earlier"></div><div class="clog" id="cl-log"></div><div class="clive" id="cl-live" hidden></div><div class="cpending" id="cl-pend"></div><button class="clatest" data-latest type="button" hidden>↓ Latest</button><div id="cl-comp"></div>`);
    // Opens on the latest message (or the open approval), and follows only while the reader is at the bottom.
    CL.follow = followDom({ watch: [$('cl-log'), $('cl-live'), $('cl-pend')], pend: $('cl-pend'), pill: el.querySelector('[data-latest]'), root: el });
    claudeFocus();
    // Paint at once, then catch up. A chat read before comes back as it was
    // left (CHATS); one never opened shows its head and composer from the
    // overview's row while its newest page loads. Approval cards wait for the
    // read: they only ever come from the server's current list.
    const hit = CHATS.get(sub);
    CL.gen++; CL.syncedSid = null; CL.pending = [];
    if (hit) {
      ({ events: CL.events, lastSeq: CL.lastSeq, earlier: CL.earlier, session: CL.session, team: CL.team, commands: CL.commands, online: CL.online } = hit);
    } else {
      CL.events = []; CL.lastSeq = 0; CL.earlier = 0;
      CL.session = (CL.ov?.sessions || []).find((x) => x.id === sub) || null;
      CL.online = !!(CL.ov?.runners || []).find((r) => r.id === CL.session?.runner)?.online;
    }
    if (CL.session) { claudePaintHead(); claudePaintTeam(); claudePaintComposer(); }
    if (hit) { claudePaintLog(); CL.follow?.open(); }
    else $('cl-log').innerHTML = '<p class="cloading">Loading…</p>';
    claudePaintConn();
    await claudeSync();
    if (!hit && CL.route === route) CL.follow?.open();
  }
}

/* ----------------------------------------------------------------- usage */
/*
 * The Usage view, the session meter and its nudges (rendering in
 * usage-view.js). Reads only; the two buttons that act — Compact and Fresh
 * start — go to the session's own runner, and only for sessions casa runs.
 */
CL.usage = null; CL.usageDays = 7; CL.meter = null; CL.usageSettings = null; CL.usageSaved = null;

async function usageLoad() {
  const el = $('cl-usage');
  if (!el) return;
  if (!CL.usage) el.innerHTML = usageHtml(null);
  try { CL.usage = await apiJson(`/api/v1/claude/usage?days=${CL.usageDays}`); } catch (err) { CL.usage = { error: err.message }; }
  if ($('cl-usage')) $('cl-usage').innerHTML = `${usageHtml(CL.usage)}<div id="cl-machines">${CL.usage?.error ? '' : machinesSectionHtml(CL.ov, CL.ext, Date.now(), { drainAsk: CL.drainAsk, pauseAsk: CL.pauseAsk })}</div>`;
}

/** The Usage page's Machines section follows the overview (a machine going offline, Auto/Personal/Work). */
function usagePaintMachines() {
  const m = $('cl-machines');
  if (m && CL.ov) m.innerHTML = machinesSectionHtml(CL.ov, CL.ext, Date.now(), { drainAsk: CL.drainAsk, pauseAsk: CL.pauseAsk });
}

/*
 * A machine's Update (machines-view.js, runner/src/update.mjs). Confirm first,
 * naming any live session there; a 409 from the runner's own count asks again
 * with its list. Progress and the result arrive with the overview.
 */
function runnerUpdateAsk(id, live) {
  const r = (CL.ov?.runners || []).find((x) => x.id === id);
  if (!r) return;
  const c = updateConfirm(r, CL.ov, live);
  confirmSheet({ title: c.title, body: c.body, yes: c.yes, onYes: () => runnerUpdateGo(id, c.force) });
}

/*
 * Update when idle (machines-view.js drainHtml, runner op drain): a sheet to
 * start it; Cancel asks again INLINE on the card (CL.drainAsk), never with
 * window.confirm. The state follows the overview (`runners[].drain`).
 */
function runnerDrainClick(el) {
  const d = el.dataset;
  if (d.rdrain) {
    const r = (CL.ov?.runners || []).find((x) => x.id === d.rdrain);
    if (!r) return;
    const c = drainConfirm(r, CL.ov);
    confirmSheet({ title: c.title, body: c.body, yes: c.yes, onYes: () => runnerDrainGo(d.rdrain, true) });
    return;
  }
  if (d.rdrainCancel) { CL.drainAsk = d.rdrainCancel; usagePaintMachines(); return; }
  if (d.rdrainKeep) { CL.drainAsk = null; usagePaintMachines(); return; }
  if (d.rdrainStop) { el.disabled = true; runnerDrainGo(d.rdrainStop, false); }
}

/*
 * Update when idle, pause then update (machines-view.js pauseHtml, runner op
 * pause): a sheet to start it; Cancel asks again INLINE on the card
 * (CL.pauseAsk). The state follows the overview (`runners[].pause`).
 */
function runnerPauseClick(el) {
  const d = el.dataset;
  if (d.rpause) {
    const r = (CL.ov?.runners || []).find((x) => x.id === d.rpause);
    if (!r) return;
    const c = pauseConfirm(r, CL.ov);
    confirmSheet({ title: c.title, body: c.body, yes: c.yes, onYes: () => runnerPauseGo(d.rpause, true, c.minutes) });
    return;
  }
  if (d.rpauseCancel) { CL.pauseAsk = d.rpauseCancel; usagePaintMachines(); return; }
  if (d.rpauseKeep) { CL.pauseAsk = null; usagePaintMachines(); return; }
  if (d.rpauseStop) { el.disabled = true; runnerPauseGo(d.rpauseStop, false); }
}

async function runnerPauseGo(id, on, minutes = 10) {
  try {
    const r = await api(`/api/v1/claude/runners/${encodeURIComponent(id)}/pause`, { method: 'POST', body: JSON.stringify(on ? { on: true, update: true, minutes } : { on: false }) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) banner(`${on ? 'Update when idle not started' : 'Pause not stopped'}: ${d.detail || d.error || r.status}`);
    else {
      const x = (CL.ov?.runners || []).find((y) => y.id === id);
      if (x) { x.pause = d.pause ?? null; if ('drain' in d) x.drain = d.drain ?? null; if (d.update) x.update = d.update; }
    }
  } catch (err) { banner(`${on ? 'Update when idle not started' : 'Pause not stopped'}: ${err?.message || 'network error'}`); }
  CL.pauseAsk = null;
  usagePaintMachines();
}

async function runnerDrainGo(id, on) {
  try {
    const r = await api(`/api/v1/claude/runners/${encodeURIComponent(id)}/drain`, { method: 'POST', body: JSON.stringify(on ? { on: true, update: true } : { on: false }) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) banner(`${on ? 'Update when idle not started' : 'Draining not stopped'}: ${d.detail || d.error || r.status}`);
    else {
      const x = (CL.ov?.runners || []).find((y) => y.id === id);
      if (x) { x.drain = d.drain ?? null; if (d.update) x.update = d.update; }
    }
  } catch (err) { banner(`${on ? 'Update when idle not started' : 'Draining not stopped'}: ${err?.message || 'network error'}`); }
  CL.drainAsk = null;
  usagePaintMachines();
}

async function runnerUpdateGo(id, force) {
  try {
    const r = await api(`/api/v1/claude/runners/${encodeURIComponent(id)}/update`, { method: 'POST', body: JSON.stringify({ force }) });
    const d = await r.json().catch(() => ({}));
    if (r.status === 409 && d.error === 'sessions_live' && !force) { runnerUpdateAsk(id, d.live || []); return; }
    if (!r.ok) banner(`Update not started: ${d.detail || d.error || r.status}`);
    else { const x = (CL.ov?.runners || []).find((y) => y.id === id); if (x) x.update = d; }
  } catch (err) { banner(`Update not started: ${err?.message || 'network error'}`); }
  usagePaintMachines();
}

/** Wake a sleeping machine (Wake-on-LAN, sent by another runner). Progress and the result arrive with the overview. */
async function runnerWake(id) {
  const name = machineName((CL.ov?.runners || []).find((x) => x.id === id) || { id }, CL.ov);
  try {
    const r = await api(`/api/v1/claude/runners/${encodeURIComponent(id)}/wake`, { method: 'POST', body: '{}' });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) banner(`${name} not woken: ${d.detail || d.error || r.status}`);
    else if (d.already_online) banner(`${name} is already online.`);
    else { const x = (CL.ov?.runners || []).find((y) => y.id === id); if (x && d.wake) x.wake = { ...(x.wake || {}), ...d.wake }; }
  } catch (err) { banner(`${name} not woken: ${err?.message || 'network error'}`); }
  claudeWakePaint();
}

/** Repaint what shows a wake: Machines, the Home bar, and New's notice (in place: the form keeps what was typed). */
function claudeWakePaint() {
  usagePaintMachines();
  if (CL.route === 'claude') claudePaintList();
  const form = CL.route === 'claude/new' ? $('view-claude').querySelector('form[data-form="new"]') : null;
  if (!form?.dataset.asleep) return;
  const r = (CL.ov?.runners || []).find((x) => x.id === form.dataset.asleep);
  // It came online (or the form's choice changed): the page is rebuilt for an online machine.
  if (!r || r.online) { renderClaude(CL.route); return; }
  const box = form.querySelector('[data-wakebox]');
  // (Same words as claude-view.js asleepNewText; not imported, so a cached claude-view.js cannot break this page.)
  if (box) box.innerHTML = `${esc(machineName(r, CL.ov))} is asleep. Starting wakes it; the chat begins when it is back (no attachments until then).${wakeResultHtml(r)}`;
}
// "Waking… 12 s" counts up between overviews.
setInterval(() => { if (S.view === 'claude' && !document.hidden && (CL.ov?.runners || []).some((r) => r.wake?.state === 'waiting')) claudeWakePaint(); }, 1000);

async function usageLoadSettings() {
  try { CL.usageSettings = await apiJson('/api/v1/claude/usage/settings'); } catch (err) { CL.usageSettings = { error: err.message }; }
  if ($('cl-usage')) $('cl-usage').innerHTML = settingsHtml(CL.usageSettings, CL.usageSaved);
  CL.usageSaved = null;
}

async function usageSaveSettings(form) {
  const fd = new FormData(form);
  const settings = Object.fromEntries([...fd.entries()].map(([k, v]) => [k, Number(v)]));
  const r = await api('/api/v1/claude/usage/settings', { method: 'PUT', body: JSON.stringify({ settings }) });
  const d = await r.json().catch(() => ({}));
  CL.usageSaved = r.ok ? { ok: true, text: 'Saved. Every device uses these now.' } : { ok: false, text: `Not saved: ${d.detail || d.error || r.status}` };
  if (r.ok) { CL.usageSettings = d; CL.usage = null; }
  if ($('cl-usage')) $('cl-usage').innerHTML = settingsHtml(CL.usageSettings, CL.usageSaved);
}

async function usageLoadMeter(sid, readOnly = false) {
  try {
    const m = await apiJson(`/api/v1/claude/usage/session/${encodeURIComponent(sid)}`);
    if (sid !== CL.sid && !CL.route?.endsWith(sid)) return;
    CL.meter = readOnly ? { ...m, controllable: false } : m;
  } catch (err) { CL.meter = { ok: false, error: `Usage unavailable: ${err.message}` }; }
  usagePaintMeter();
}

/** The meter now lives in the composer's chips and the ⋯ sheet, not in a block above the log. */
function usagePaintMeter() {
  claudePaintComposer();
  sessionSheetPaint();
}
// The meter's "active N min ago" and idle timers move with the clock.
setInterval(() => { if (S.view === 'claude' && CL.sid && !document.hidden) usageLoadMeter(CL.sid); }, 60_000);

function usageResumeSheet(compactFirst, sendAnyway) {
  const m = CL.meter;
  confirmSheet({
    title: 'Compact first?',
    body: `${m.resume.why}. Compacting first sends /compact and then your message.`,
    yes: 'Compact first',
    onYes: compactFirst,
  });
  const no = $('sheet-no');
  no.textContent = 'Send anyway';
  no.onclick = () => { $('sheet').hidden = true; no.textContent = 'Cancel'; sendAnyway(); };
  const yes = $('sheet-yes');
  const y = yes.onclick;
  yes.onclick = () => { no.textContent = 'Cancel'; y(); };
}

/** Devon takes a machine lock back from an agent (locks-view.js). The overview frame repaints the card. */
function lockFreeAsk(key, what) {
  const i = key.indexOf('/');
  confirmSheet({ title: 'Free this lock?', body: `${what}. The next in line gets it now. The agent that had it may still be at work there; it is told when it renews.`, yes: 'Free it', onYes: async () => {
    let r;
    try { r = await api('/api/v1/locks/release', { method: 'POST', body: JSON.stringify({ machine: key.slice(0, i), sid: key.slice(i + 1) }) }); } catch (e) { banner(`Not freed: ${e.message}`); return; }
    if (!r.ok) { const d = await r.json().catch(() => ({})); banner(`Not freed: ${d.reason || d.error || r.status}`); }
  } });
}

/** Clicks the usage pieces own. True when handled. */
function usageClick(t) {
  if (t.closest('[data-usage]')) { claudeGo('claude/usage'); return true; }
  const pm = t.closest('[data-pace-more]');
  if (pm) { const m = pm.closest('.pcard')?.querySelector('.pmore'); if (m) m.hidden = !m.hidden; return true; }
  if (t.closest('[data-usettings]')) { claudeGo('claude/usage/settings'); return true; }
  if (t.closest('[data-uback]')) { goBack(CLNAV); return true; }
  const d = t.closest('[data-udays]');
  if (d) { CL.usageDays = Number(d.dataset.udays); usageLoad(); return true; }
  if (t.closest('[data-ucompact]')) {
    confirmSheet({ title: 'Compact this session?', body: 'Claude Code summarises the conversation so far and continues from the summary. It runs in this session, on its subscription.', yes: 'Compact', onYes: async () => {
      const sid = CL.sid;
      const size = compactSize(CL.meter) ?? 0;
      banner('Compact: sending…', 'ok');
      let ok = false;
      try { ok = await claudePost('compact'); } catch (err) { banner(`compact: ${err.message}`); }
      if (ok) {
        // Visible state: queued behind the running turn, cleared once the conversation shrinks (or after 30 min).
        CL.compactQ = { sid, size, at: Date.now() };
        banner(CL.session && ['starting', 'running', 'waiting'].includes(CL.session.status) ? 'Will compact after this turn' : 'Compacting…', 'ok');
        usageLoadMeter(sid);
      }
    } });
    return true;
  }
  return false;
}

/* ------------------------------------------------------------- hand off */
/*
 * The Hand off sheet, the document view, the Archived filter and bulk
 * archive (rendering in handoff-view.js; the procedure is src/handoff.ts).
 * The sheet is its own element: it holds a form, not a yes/no.
 */
CL.hs = null; CL.archived = null;

function hsheetEl() {
  let el = $('hsheet');
  if (!el) {
    el = document.createElement('div');
    el.id = 'hsheet';
    el.className = 'sheet hsheetwrap';
    el.hidden = true;
    el.innerHTML = '<div class="card"></div>';
    document.body.appendChild(el);
    el.addEventListener('click', (ev) => {
      if (ev.target === el || ev.target.closest('[data-hcancel]')) { el.hidden = true; CL.hs = null; }
    });
    el.addEventListener('change', (ev) => {
      if (!CL.hs) return;
      const fd = new FormData(ev.target.closest('form'));
      const before = `${CL.hs.form.kind}|${CL.hs.form.runner}`;
      CL.hs.form = { kind: fd.get('kind') || 'same', project: fd.get('project'), runner: fd.get('runner'), mproject: ev.target.name === 'runner' ? null : fd.get('mproject'), commit_push: fd.get('commit_push') === 'on' };
      if (before !== `${CL.hs.form.kind}|${CL.hs.form.runner}`) handoffCheck();
      handoffPaint();
    });
    el.addEventListener('submit', (ev) => { ev.preventDefault(); handoffGo(); });
  }
  return el;
}

function handoffPaint() {
  const el = hsheetEl();
  if (!CL.hs) { el.hidden = true; return; }
  el.querySelector('.card').innerHTML = handoffSheetHtml({ ov: CL.ov, src: CL.hs.src, form: CL.hs.form, check: CL.hs.check, busy: CL.hs.busy });
  el.hidden = false;
}

/** For a move to another machine: what would be left behind. Asked fresh each time the target changes. */
async function handoffCheck() {
  const hs = CL.hs;
  if (!hs || hs.form.kind !== 'machine') { if (hs) hs.check = null; return; }
  const target = handoffTarget(hs.form, hs.src, CL.ov);
  hs.check = { loading: true };
  handoffPaint();
  const source = hs.src.kind === 'casa' ? { kind: 'casa', id: hs.src.id } : { kind: 'terminal', runner: hs.src.runner, cwd: hs.src.cwd };
  try {
    const r = await api('/api/v1/claude/handoff/check', { method: 'POST', body: JSON.stringify({ source, target }) });
    const d = await r.json().catch(() => ({}));
    if (CL.hs !== hs) return;
    hs.check = r.ok ? d : { error: d.detail || d.error || String(r.status) };
  } catch (err) { if (CL.hs === hs) hs.check = { error: err.message }; }
  handoffPaint();
}

function handoffOpen(src, kind = 'same') {
  CL.hs = { src, form: { kind: kind || 'same' }, check: null, busy: false };
  if (CL.hs.form.kind === 'machine') handoffCheck();
  handoffPaint();
}

async function handoffGo() {
  const hs = CL.hs;
  if (!hs || hs.busy) return;
  hs.busy = true;
  handoffPaint();
  const target = handoffTarget(hs.form, hs.src, CL.ov);
  const url = hs.src.kind === 'casa'
    ? `/api/v1/claude/sessions/${hs.src.id}/handoff`
    : `/api/v1/claude/external/${encodeURIComponent(hs.src.runner)}/${encodeURIComponent(hs.src.id)}/handoff`;
  const body = hs.src.kind === 'casa' ? { target, commit_push: !!hs.form.commit_push } : { target, cwd: hs.src.cwd, title: hs.src.title };
  const r = await api(url, { method: 'POST', body: JSON.stringify(body) });
  const d = await r.json().catch(() => ({}));
  CL.hs = null;
  handoffPaint();
  if (!r.ok) { banner(`Not handed off: ${d.detail || d.error || r.status}`); return; }
  // The progress card lives in the session doing the work: this one, or the terminal session's writer.
  if (d.card && d.card !== CL.sid) claudeGo(`claude/${d.card}`);
}

/** The Archive page (#claude/archive): archived chats and teams, terminal sessions, hidden projects. */
function claudePaintArchive() {
  const el = $('cl-archive');
  if (!el) return;
  el.innerHTML = `<div class="chead"><button class="back" data-back type="button" aria-label="Back">${svg('chevron_left')}<span>Back</span></button><span class="chead-t"><b>Archive</b><s>Nothing here is deleted; each can come back</s></span></div>${archivedHtml(CL.archived, Date.now(), ago)}`;
}

async function claudeLoadArchived() {
  try { CL.archived = await apiJson('/api/v1/claude/archived'); } catch (err) { CL.archived = { error: err.message }; }
  claudeRepaintLists();
}

async function claudeArchiveExt(list, archived = true) {
  let failed = 0;
  for (const { runner, id, cwd, title } of list) {
    const r = await api(`/api/v1/claude/external/${encodeURIComponent(runner)}/${encodeURIComponent(id)}/archive`, { method: 'POST', body: JSON.stringify({ archived, cwd, title }) });
    if (!r.ok) failed += 1;
  }
  if (failed) banner(`${failed} of ${list.length} not ${archived ? 'archived' : 'brought back'}`);
  for (const k of Object.keys(CL.ext)) CL.ext[k] = { ...CL.ext[k], at: 0 };
  claudeLoadExt(true);
  if (CL.route === 'claude/archive') claudeLoadArchived();
}

/*
 * Archive, delete, hide (src/claude-archive.ts). Archive asks the server what
 * it would stop first, so the confirmation's numbers are the server's.
 */
async function claudeArchive(id) {
  let plan;
  try { plan = await apiJson(`/api/v1/claude/sessions/${id}/archive`); } catch (err) { banner(`Not archived: ${err.message}`); return; }
  const s = (CL.session?.id === id ? CL.session : null) || (CL.ov?.sessions || []).find((x) => x.id === id) || { title: '' };
  const go = async (force) => {
    const r = await api(`/api/v1/claude/sessions/${id}/archive`, { method: 'POST', body: JSON.stringify({ archived: true, force }) });
    const d = await r.json().catch(() => ({}));
    if (r.status === 409 && d.error === 'runner_offline' && !force) {
      confirmSheet({ title: 'Archive without stopping?', body: `${d.detail}. Archive anyway? Whatever is still running there keeps running until that machine is back and it is stopped.`, yes: 'Archive anyway', onYes: () => go(true) });
      return;
    }
    if (!r.ok) { banner(`Not archived: ${d.detail || d.error || r.status}`); return; }
    banner(`Archived${d.ids > 1 ? ` ${d.ids} sessions` : ''}${d.stopped ? ` · ${d.stopped} worker${d.stopped === 1 ? '' : 's'} stopped` : ''}.`, 'ok');
    if (CL.sid === id || (CL.session && CL.session.root_id === id)) goBack(CLNAV);
  };
  confirmSheet({ ...archiveConfirm(s, plan), onYes: () => go(false) });
}

/** Bulk "archive finished workers older than 5 days": count first (dry run), then an inline confirm. */
async function archiveOldClick(t) {
  const post = (dry) => apiJson('/api/v1/claude/archive-old', { method: 'POST', body: JSON.stringify({ days: 5, dry_run: dry }) });
  const paint = (st) => { CL.ui.oldArch = st; claudeRepaintLists(); };
  if (t.closest('[data-arch-old-cancel]')) { paint(undefined); return; }
  try {
    if (t.closest('[data-arch-old]')) { paint({ busy: true }); const d = await post(true); paint({ n: d.count }); return; }
    paint({ ...CL.ui.oldArch, busy: true });
    const d = await post(false);
    paint(undefined);
    banner(`Archived ${d.count} finished worker${d.count === 1 ? '' : 's'}.`, 'ok');
    try { CL.ov = await apiJson('/api/v1/claude'); claudeRepaintLists(); } catch { /* the overview frame follows */ }
  } catch (err) { paint({ error: `Not archived: ${err.message}` }); }
}

async function claudeArchivedAct(path, opts, what) {
  const r = await api(path, opts);
  if (!r.ok) { const d = await r.json().catch(() => ({})); banner(`Not ${what}: ${d.detail || d.error || r.status}`); }
  claudeLoadArchived();
  return r.ok;
}

/**
 * New project: the runner checks the folder and lists it live (runner/src/projects.mjs).
 * Then New session opens on it with Manager on; a refusal stays on the form with the reason.
 */
/** Why a New-project call failed: casa's own reason, else a plain line for an edge/proxy error page. */
function npWhy(d, status) {
  const own = d && (d.detail || d.error);
  if (own) return own;
  return status >= 502 ? `casa could not be reached (HTTP ${status} from the web edge, no reason given); try again in a moment` : `HTTP ${status}`;
}
async function claudeAddProject(form) {
  const fd = new FormData(form);
  const runner = String(fd.get('runner') || '');
  const body = { name: String(fd.get('name') || '').trim(), path: String(fd.get('path') || '').trim() };
  const paint = (st) => { CL.np = { form: { runner, ...body }, st, browse: null }; if (CL.route === 'claude/newproject') renderClaude(CL.route); };
  paint({ busy: true });
  let d = {};
  try {
    const r = await api(`/api/v1/claude/runners/${encodeURIComponent(runner)}/projects`, { method: 'POST', body: JSON.stringify(body) });
    d = await r.json().catch(() => ({}));
    if (!r.ok) { paint({ error: npWhy(d, r.status) }); return; }
  } catch (err) { paint({ error: err?.message || 'network error' }); return; }
  try { CL.ov = await apiJson('/api/v1/claude'); } catch { /* the overview frame follows */ }
  CL.np = { form: {}, st: {}, browse: null };
  CL.form = { runner, project: d.project?.name || body.name, manager: true };
  if (CL.route === 'claude/newproject') claudeReplace('claude/new');
}

/** The last folder browsed on each machine, offered as the next starting point. */
const NP_LAST = 'casa.np.lastdir.';
const npLast = {
  get: (runner) => { try { return localStorage.getItem(NP_LAST + runner) || ''; } catch { return ''; } },
  set: (runner, path) => { try { if (path) localStorage.setItem(NP_LAST + runner, path); } catch { /* private mode: just not remembered */ } },
};

/**
 * Repaints New project (the picker lives in its form), then puts focus where
 * the next keystroke belongs (`focus`: a selector inside the sheet, else the
 * sheet itself so Esc works) and scrolls the breadcrumb to its end.
 */
async function npRepaint(focus) {
  if (CL.route !== 'claude/newproject') return;
  await renderClaude(CL.route);
  const sheet = document.querySelector('[data-browse-sheet]');
  if (!sheet) { if (focus) document.querySelector(focus)?.focus({ preventScroll: true }); return; }
  const crumbs = sheet.querySelector('[data-browse-crumbs]');
  if (crumbs) crumbs.scrollLeft = crumbs.scrollWidth;
  const f = (focus && sheet.querySelector(focus)) || sheet;
  f.focus({ preventScroll: true });
  if (f.matches?.('input[type="text"],input[type="search"]')) { const n = f.value.length; try { f.setSelectionRange(n, n); } catch { /* search inputs in some engines */ } }
}

/**
 * New project's folder picker (claude-view.js browseHtml). Keeps what was
 * typed in the form, asks the selected machine's runner for one folder's
 * sub-folders (GET …/runners/:r/dirs) and repaints. Opening starts at the
 * Folder box's path, else the last folder browsed on that machine, else home;
 * one that cannot be opened falls through to the next, and the sheet says so.
 * "Use" fills the Folder box. A stale answer (another folder or machine
 * tapped since) is dropped. An error stays on screen with its reason: never
 * an empty list.
 */
async function claudeBrowse(btn) {
  const form = btn.closest('form');
  const fd = new FormData(form);
  const runner = String(fd.get('runner') || '');
  CL.np.form = { runner, name: String(fd.get('name') || ''), path: String(fd.get('path') || '') };
  const b0 = CL.np.browse?.runner === runner ? CL.np.browse : null;
  if (btn.matches('[data-browse-close]')) { CL.np.seq = (CL.np.seq || 0) + 1; CL.np.browse = null; npRepaint('[data-browse-open]'); return; }
  if (btn.matches('[data-browse-pick]')) {
    if (b0?.path && !b0.error) { CL.np.form.path = b0.path; CL.np.st = {}; } // a new choice: the last refusal no longer applies
    CL.np.browse = null;
    npRepaint('[data-browse-open]');
    return;
  }
  if (btn.matches('[data-browse-mk]')) { if (b0) { b0.mk = { name: '' }; npRepaint('[data-browse-mk-name]'); } return; }
  if (btn.matches('[data-browse-mk-cancel]')) { if (b0) { b0.mk = null; npRepaint(); } return; }
  if (btn.matches('[data-browse-mk-create]')) { if (b0) claudeMakeDir(b0, btn.closest('[data-browse-sheet]')); return; }

  const opening = btn.matches('[data-browse-open]');
  const tries = opening ? [...new Set([CL.np.form.path.trim(), npLast.get(runner)].filter(Boolean)), ''] : [btn.dataset.browseGo ?? ''];
  const seq = (CL.np.seq = (CL.np.seq || 0) + 1);
  CL.np.browse = { ...(b0 || {}), runner, loading: true, error: '', filter: '', mk: null, notice: '' };
  npRepaint();
  const get = async (p) => {
    try {
      const r = await api(`/api/v1/claude/runners/${encodeURIComponent(runner)}/dirs${p ? `?path=${encodeURIComponent(p)}` : ''}`);
      const d = await r.json().catch(() => ({}));
      return r.ok && typeof d.path === 'string' ? d : { err: npWhy(d, r.status) };
    } catch (err) { return { err: err?.message || 'network error' }; }
  };
  let d = null;
  const missed = [];
  for (const p of tries) {
    d = await get(p);
    if (CL.np.seq !== seq) return;
    if (!d.err) break;
    missed.push({ p, err: d.err });
  }
  if (d.err) {
    // Show where it failed and why; Try again / Go home are offered.
    CL.np.browse = { ...CL.np.browse, path: tries.at(-1) || CL.np.browse.path || '', dirs: [], truncated: false, loading: false, error: d.err };
  } else {
    npLast.set(runner, d.path);
    const skipped = missed.filter((m) => m.p);
    CL.np.browse = { runner, ...d, loading: false, error: '', filter: '', mk: null, notice: skipped.length ? `Could not open ${skipped[0].p} (${skipped[0].err}); showing ${d.path} instead.` : '' };
  }
  npRepaint();
}

/**
 * New folder: POST …/runners/:r/dirs {parent, name}. On success the sheet
 * steps into the new folder and it becomes the Folder box's choice; on a
 * refusal the name stays with the runner's reason under it.
 */
async function claudeMakeDir(b, sheet) {
  const name = String(sheet?.querySelector('[data-browse-mk-name]')?.value || '').trim();
  if (!name) { b.mk = { name: '', error: 'type a name for the new folder' }; npRepaint('[data-browse-mk-name]'); return; }
  const runner = b.runner;
  const seq = (CL.np.seq = (CL.np.seq || 0) + 1);
  b.mk = { name, busy: true };
  npRepaint();
  let r; let d = {};
  try {
    r = await api(`/api/v1/claude/runners/${encodeURIComponent(runner)}/dirs`, { method: 'POST', body: JSON.stringify({ parent: b.path, name }) });
    d = await r.json().catch(() => ({}));
  } catch (err) { d = { detail: err?.message || 'network error' }; }
  if (CL.np.seq !== seq || CL.np.browse !== b) return;
  if (!r?.ok || typeof d.path !== 'string') { b.mk = { name, error: npWhy(d, r?.status) }; npRepaint('[data-browse-mk-name]'); return; }
  npLast.set(runner, d.path);
  CL.np.form.path = d.path;
  CL.np.st = {};
  CL.np.browse = { runner, ...d, loading: false, error: '', filter: '', mk: null, notice: `Created “${d.created || name}” and selected it. Tap Use, or make another folder inside it.` };
  npRepaint('[data-browse-pick]');
}

/** Typing in the picker's filter narrows the rows without repainting the sheet (focus and keyboard stay). */
function claudeBrowseFilter(input) {
  const b = CL.np.browse;
  if (!b) return;
  b.filter = input.value;
  const rows = input.closest('[data-browse-sheet]')?.querySelector('[data-browse-rows]');
  const r = (CL.ov?.runners || []).find((x) => x.id === b.runner);
  if (rows) { rows.innerHTML = browseRowsHtml(b, r?.projects || []); rows.scrollTop = 0; }
}

/**
 * Enter inside the picker: in the name field it creates, in the filter it
 * opens the only match; it never submits the New project form from inside
 * the sheet. (Esc is shell.js's: it clicks the sheet's [data-esc] button,
 * the New folder field's Cancel first, then the sheet's.)
 */
function claudeBrowseKey(ev) {
  const sheet = ev.target.closest?.('[data-browse-sheet]');
  if (!sheet || ev.isComposing) return false;
  if (ev.key !== 'Enter' || !ev.target.matches('input')) return false;
  ev.preventDefault();
  if (ev.target.matches('[data-browse-mk-name]')) sheet.querySelector('[data-browse-mk-create]:not([disabled])')?.click();
  else if (ev.target.matches('[data-browse-filter]')) {
    const rows = sheet.querySelectorAll('[data-browse-rows] [data-browse-go]');
    if (rows.length === 1) rows[0].click();
  }
  return true;
}

async function claudeHideProject(runner, project, hidden) {
  const r = await api(`/api/v1/claude/projects/${encodeURIComponent(runner)}/${encodeURIComponent(project)}/hide`, { method: 'POST', body: JSON.stringify({ hidden }) });
  if (!r.ok) { const d = await r.json().catch(() => ({})); banner(`Not ${hidden ? 'hidden' : 'shown'}: ${d.detail || d.error || r.status}`); return; }
  try { CL.ov = await apiJson('/api/v1/claude'); } catch { /* the overview frame follows */ }
  if (CL.route === 'claude/new') { CL.form = { ...CL.form, project: null }; renderClaude(CL.route); }
  if (CL.route === 'claude/archive') claudeLoadArchived();
}

/** Edit → "Reports to": a project's lead (src/claude-groups.ts). The overview frame repaints the list. */
async function claudeSetLead(sel) {
  const { runner, project } = sel.dataset;
  const r = await api(`/api/v1/claude/projects/${encodeURIComponent(runner)}/${encodeURIComponent(project)}/lead`, { method: 'PUT', body: JSON.stringify({ lead: sel.value || null }) });
  if (!r.ok) { const d = await r.json().catch(() => ({})); banner(`Not changed: ${d.detail || d.error || r.status}`); }
  try { CL.ov = await apiJson('/api/v1/claude'); claudeRepaintLists(); } catch { /* the overview frame follows */ }
}

/** Clicks the archive pieces own. True when handled. */
function archiveClick(t) {
  const ar = t.closest('[data-archive]');
  if (ar) { claudeArchive(ar.dataset.archive); return true; }
  const un = t.closest('[data-unarchive-sid]');
  if (un) { claudeArchivedAct(`/api/v1/claude/sessions/${un.dataset.unarchiveSid}/archive`, { method: 'POST', body: JSON.stringify({ archived: false }) }, 'brought back'); return true; }
  const del = t.closest('[data-delete-sid]');
  if (del) {
    const s = (CL.archived?.sessions || []).find((x) => x.id === del.dataset.deleteSid);
    confirmSheet({ ...deleteConfirm(s), onYes: () => claudeArchivedAct(`/api/v1/claude/sessions/${del.dataset.deleteSid}`, { method: 'DELETE' }, 'deleted') });
    return true;
  }
  const hide = t.closest('[data-hide-project]');
  if (hide) {
    const { hideRunner: runner, hideProject: project } = hide.dataset;
    confirmSheet({ title: `Hide ${project}?`, body: `It leaves the new-session picker and casa's project lists. Its sessions stay where they are, and its folder and its runner config are not touched. Archived → Hidden projects brings it back.`, yes: 'Hide', onYes: () => claudeHideProject(runner, project, true) });
    return true;
  }
  const unhide = t.closest('[data-unhide-project]');
  if (unhide) { claudeHideProject(unhide.dataset.hideRunner, unhide.dataset.unhideProject, false); return true; }
  return false;
}

/* ------------------------------------------------------- the ⋯ sheet --- */
/*
 * Model, permissions, ask-before-deploy, the context numbers, Hand off, Move
 * machine and Archive (rendering in session-sheet.js). Its own element, like
 * the hand-off sheet, and closed by the same rule: leaving the page closes it.
 */
CL.ss = false;

/** Every sheet that belongs to a page: closed whenever the route changes, so none can act on a session that is no longer on screen. */
function closeSheets() {
  if (CL.hs) { CL.hs = null; handoffPaint(); }
  if (CL.ss) { CL.ss = false; const el = $('ssheet'); if (el) el.hidden = true; }
}

function sessionSheetEl() {
  let el = $('ssheet');
  if (el) return el;
  el = document.createElement('div');
  el.id = 'ssheet';
  el.className = 'sheet hsheetwrap ssheetwrap';
  el.hidden = true;
  el.setAttribute('role', 'dialog');
  el.setAttribute('aria-label', 'Session options');
  el.innerHTML = '<div class="card"></div>';
  document.body.appendChild(el);
  el.onclick = (ev) => {
    const t = ev.target;
    if (ev.target === el) { closeSheets(); return; }
    const set = t.closest('[data-ss-set]');
    if (set) {
      if (set.disabled || set.getAttribute('aria-checked') === 'true') return;
      const name = set.dataset.ssSet;
      const v = set.dataset.v;
      if (CL.session) CL.session[name] = v; // optimistic; the next frame confirms
      sessionSheetPaint();
      claudePost(name, { [name]: v }).then((ok) => { if (!ok) claudeSync(); });
      return;
    }
    const b = t.closest('button');
    if (!b || b.disabled) return;
    closeSheets();
    if (archiveClick(t) || handoffClick(t) || usageClick(t)) return;
  };
  el.onchange = (ev) => {
    if (ev.target.matches('[data-ss-askdeploy]')) claudeAskDeploy(ev.target.checked).then((ok) => { if (!ok) ev.target.checked = !ev.target.checked; sessionSheetPaint(); });
  };
  return el;
}

function sessionSheetPaint() {
  if (!CL.ss) return;
  const el = sessionSheetEl();
  const ext = CL.extView ? { runner: CL.extView.runner, item: claudeExtItem(), state: claudeExtState().state } : null;
  if (!ext && !CL.session) { closeSheets(); return; }
  const open = el.querySelector('.card details')?.open;
  el.querySelector('.card').innerHTML = sessionSheetHtml({ s: CL.session, ov: CL.ov, online: ext ? !!claudeExtState().r?.online : CL.online, meter: CL.meter, events: CL.events, team: CL.team, ext, compactQ: compactPending() });
  if (open) el.querySelector('.card details')?.setAttribute('open', '');
  el.hidden = false;
}

function compactPending() {
  const q = CL.compactQ;
  if (!q) return false;
  if (q.sid !== CL.sid || Date.now() - q.at > 30 * 60_000 || compactDone(q, CL.meter)) { CL.compactQ = null; return false; }
  return true;
}

function sessionSheetOpen() { CL.ss = true; sessionSheetPaint(); }

/** Ask before deploy, for the manager on screen. Resolves true when the server took it. */
async function claudeAskDeploy(want) {
  const r = await api(`/api/v1/claude/sessions/${CL.sid}/team`, { method: 'POST', body: JSON.stringify({ ask_deploy: want }) });
  if (!r.ok) { const d = await r.json().catch(() => ({})); banner(`Not changed: ${d.detail || d.error || r.status}`); return false; }
  if (CL.team?.root) CL.team.root.ask_deploy = want;
  if (CL.session) CL.session.ask_deploy = want ? 1 : 0;
  claudePaintTeam();
  return true;
}

/** The manager a worker answers to: its parent, named from whatever list has it. */
function claudeManagerOf(s) {
  if (!s?.parent_id) return null;
  const pool = [CL.team?.root, ...(CL.team?.members || []), ...(CL.ov?.sessions || [])].filter(Boolean);
  return pool.find((x) => x.id === s.parent_id) || { id: s.parent_id, title: '' };
}

/** Clicks the chat's own furniture owns (view level). True when handled. */
function sessionSheetClick(t) {
  if (t.closest('[data-ssheet]')) { sessionSheetOpen(); return true; }
  if (t.closest('[data-ask-manager]') && CL.session?.parent_id) {
    // The manager's composer opens with "About <worker>: " already in it and the cursor after.
    CL.prefill = { sid: CL.session.parent_id, text: askManagerDraft(CL.session.title) };
    claudeGo(`claude/${CL.session.parent_id}`);
    return true;
  }
  return false;
}

/** Clicks the hand off pieces own. True when handled. */
function handoffClick(t) {
  if (t.closest('[data-handoff]') || (t.closest('[data-ufresh]') && CL.session)) {
    const s = CL.session;
    handoffOpen({ kind: 'casa', id: s.id, runner: s.runner, project: s.project, title: s.title, manager: s.role === 'manager' && !s.parent_id }, t.closest('[data-handoff]')?.dataset.kind);
    return true;
  }
  if (t.closest('[data-ext-handoff]') && CL.extView) {
    const it = claudeExtItem();
    handoffOpen({ kind: 'terminal', id: CL.extView.id, runner: CL.extView.runner, project: it?.project, cwd: it?.cwd || CL.extView.cwd, title: it?.title || 'Terminal session' });
    return true;
  }
  if (t.closest('[data-ext-archive]') && CL.extView) {
    const it = claudeExtItem();
    confirmSheet({ title: 'Archive this terminal session?', body: 'It leaves the list (Archived shows it, and can bring it back). The transcript on the machine is not touched.', yes: 'Archive', onYes: async () => {
      await claudeArchiveExt([{ runner: CL.extView.runner, id: CL.extView.id, cwd: it?.cwd, title: it?.title }]);
      goBack(CLNAV);
    } });
    return true;
  }
  const hd = t.closest('[data-hdoc]');
  if (hd) { claudeGo(`claude/handoff/${hd.dataset.hdoc}`); return true; }
  const un = t.closest('[data-unarchive]');
  if (un) {
    const [runner, id] = un.dataset.unarchive.split('/');
    claudeArchiveExt([{ runner, id }], false);
    return true;
  }
  return false;
}

/* ------------------------------------------------- the Terminals page --- */
const termRunner = (id) => (CL.ov?.runners || []).find((r) => r.id === id);

function claudePaintTerminals() {
  const el = $('cl-terms');
  if (!el) return;
  const items = mergeSessions(CL.ov, CL.ext);
  const runners = (CL.ov?.runners || []).filter((r) => r.online || CL.ext[r.id]?.sessions?.length);
  const machine = runners.some((r) => r.id === CL.term.machine) ? CL.term.machine : 'all';
  const exts = Object.values(CL.ext);
  el.innerHTML = terminalsHtml(terminalsModel(items, { machine }), {
    open: CL.term.open, machine, machines: runners.map((r) => ({ id: r.id, name: machineName(r, CL.ov) })),
    machineName: (id) => machineName(termRunner(id), CL.ov) || id, ago,
    loading: exts.some((x) => x.loading) && !items.some((i) => i.kind === 'ext'),
    older: runners.some((r) => (machine === 'all' || r.id === machine) && CL.ext[r.id]?.older),
    error: exts.find((x) => x.error)?.error ?? null,
  });
}

/** Rows to archive for a group or a swipe. The model decides what a row stands for (a folded chain, never a live one). */
function terminalsRows(group) {
  const m = terminalsModel(mergeSessions(CL.ov, CL.ext), { machine: CL.term.machine });
  return { today: m.today, scripts: m.scripts, earlier: m.earlierAll }[group] || [];
}

async function terminalsArchive(keys) {
  const m = terminalsModel(mergeSessions(CL.ov, CL.ext), { machine: CL.term.machine });
  const rows = [...m.today, ...m.scripts, ...m.earlierAll].filter((r) => keys.includes(`${r.runner}/${r.id}`));
  await terminalsArchiveRows(rows);
}

async function terminalsArchiveRows(rows) {
  const items = archiveItems(rows);
  if (!items.length) { claudePaintTerminals(); return; }
  // Gone from the page at once; a failure reloads the truth below.
  const gone = new Set(items.map((i) => `${i.runner}/${i.id}`));
  for (const k of Object.keys(CL.ext)) if (CL.ext[k]?.sessions) CL.ext[k] = { ...CL.ext[k], sessions: CL.ext[k].sessions.filter((x) => !gone.has(`${k}/${x.id}`)) };
  claudePaintTerminals();
  let failed = 0;
  for (const runner of new Set(items.map((i) => i.runner))) {
    const mine = items.filter((i) => i.runner === runner);
    try {
      const r = await api(`/api/v1/claude/external/${encodeURIComponent(runner)}/archive-many`, { method: 'POST', body: JSON.stringify({ items: mine.map(({ id, title, cwd }) => ({ id, title, cwd })) }) });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) failed += mine.length; else failed += d.rejected?.length || 0;
    } catch { failed += mine.length; }
  }
  if (failed) banner(`${failed} of ${items.length} not archived`);
  for (const k of Object.keys(CL.ext)) CL.ext[k] = { ...CL.ext[k], at: 0 };
  claudeLoadExt(true);
}

/** Clicks the Terminals page owns. True when handled. */
function terminalsClick(t) {
  if (CL.route !== 'claude/terminals') return false;
  const mach = t.closest('[data-term-machine]');
  if (mach) { CL.term.machine = mach.dataset.termMachine; claudePaintTerminals(); return true; }
  const mr = t.closest('[data-term-more]');
  if (mr) { const k = mr.dataset.termMore; if (CL.term.open.has(k)) CL.term.open.delete(k); else CL.term.open.add(k); claudePaintTerminals(); return true; }
  const fold = t.closest('[data-term-fold]');
  if (fold) { claudeGo(`claude/ext/${fold.dataset.termFold}`); return true; }
  const x = t.closest('[data-term-archive]');
  if (x) { terminalsArchive([x.dataset.termArchive]); return true; }
  const all = t.closest('[data-term-all]');
  if (all) {
    const group = all.dataset.termAll;
    const rows = terminalsRows(group);
    const label = { today: 'sessions from today', scripts: 'scripts and probes', earlier: 'earlier sessions' }[group];
    const mname = CL.term.machine === 'all' ? 'all' : machineName(termRunner(CL.term.machine), CL.ov);
    confirmSheet({ ...archiveAllCopy(label, rows, mname), yes: 'Archive all', onYes: () => terminalsArchiveRows(rows) });
    return true;
  }
  if (t.closest('[data-term-older]')) { for (const r of CL.ov?.runners || []) if (CL.ext[r.id]?.older && (CL.term.machine === 'all' || CL.term.machine === r.id)) claudeLoadExtPage(r.id); return true; }
  return false;
}

/** The next page of a machine's terminal sessions. */
async function claudeLoadExtPage(runner) {
  const cur = CL.ext[runner] || {};
  if (cur.loading) return;
  CL.ext[runner] = { ...cur, loading: true };
  claudeRepaintLists();
  try {
    const d = await apiJson(`/api/v1/claude/external?runner=${encodeURIComponent(runner)}&offset=${cur.next || 0}&limit=60`);
    const have = new Set((cur.sessions || []).map((s) => s.id));
    CL.ext[runner] = { ...cur, loading: false, sessions: [...(cur.sessions || []), ...(d.sessions || []).filter((s) => !have.has(s.id))], older: !!d.older, next: (d.offset || 0) + 60, pages: (cur.pages || 1) + 1 };
  } catch (err) { CL.ext[runner] = { ...cur, loading: false, error: err.message }; }
  claudeRepaintLists();
}

async function renderHandoffDoc(hid) {
  const el = $('cl-hdoc');
  if (!el) return;
  el.innerHTML = handoffDocHtml(null, md);
  let d;
  try { d = await apiJson(`/api/v1/claude/handoffs/${encodeURIComponent(hid)}`); } catch (err) { d = { error: err.message }; }
  if ($('cl-hdoc')) $('cl-hdoc').innerHTML = handoffDocHtml(d, md);
}

/* ---------------------------------------------------------- place alerts --
 * Map → Place alerts (the bell on the map, or a row in its Places sheet). The signed-in person's own arrival/departure push
 * settings; see web/assets/alerts-view.js and src/place-alerts-routes.ts.
 * A toggle writes immediately and repaints from the server's answer, so the
 * page never shows a setting the server did not store. */
const ALERTS = { data: null, note: null };
async function renderAlerts() {
  const el = $('view-alerts');
  const paint = () => { el.innerHTML = alertsHtml(ALERTS.data, ALERTS.note, ALERTS.drives); };
  const send = async (path, method, body) => {
    const r = await api(path, { method, body: body === undefined ? undefined : JSON.stringify(body) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) { ALERTS.note = { ok: false, text: d.error || `HTTP ${r.status}` }; paint(); return null; }
    return d;
  };
  el.onclick = async (ev) => {
    if (ev.target.closest('[data-back]')) { show_('map'); return; }
    if (ev.target.closest('[data-smart]')) { show_('map/smart'); return; }
    if (ev.target.closest('[data-fun-link]')) { show_('map/fun'); return; }
    if (ev.target.closest('[data-ptest]')) {
      const d = await send('/api/v1/place-alerts/test', 'POST', {});
      if (!d) return;
      ALERTS.data = d;
      ALERTS.note = d.dry_run ? { ok: true, text: 'Dry run: the test was logged, not sent.' }
        : d.failed ? { ok: false, text: `Test failed: ${(d.errors || []).join('; ')}` }
        : { ok: true, text: `Test sent to ${d.sent} device${d.sent === 1 ? '' : 's'}.` };
      paint();
      return;
    }
    if (ev.target.closest('[data-pquiet-off]')) {
      const d = await send('/api/v1/place-alerts/quiet', 'PUT', { start: null, end: null });
      if (d) { ALERTS.data = d; ALERTS.note = { ok: true, text: 'Quiet hours off.' }; paint(); }
    }
  };
  el.onchange = async (ev) => {
    const ds = ev.target.closest('input[data-dsum]');
    if (ds) {
      const d = await send('/api/v1/drive-summaries', 'PUT', { person: ds.dataset.dsum, on: ds.checked });
      if (d) ALERTS.drives = d;
      paint();
      return;
    }
    const box = ev.target.closest('input[data-palert]');
    if (!box) return;
    const row = box.closest('.pa-row');
    const val = (k) => row.querySelector(`input[data-kind="${k}"]`).checked;
    const d = await send('/api/v1/place-alerts/prefs', 'PUT', { person: box.dataset.palert, place_id: box.dataset.place, arrive: val('arrive'), leave: val('leave') });
    if (d) { ALERTS.data = d; ALERTS.note = null; }
    paint();
  };
  el.onsubmit = async (ev) => {
    if (!ev.target.matches('form[data-form="pquiet"]')) return;
    ev.preventDefault();
    const fd = new FormData(ev.target);
    const d = await send('/api/v1/place-alerts/quiet', 'PUT', { start: fd.get('start'), end: fd.get('end') });
    if (d) { ALERTS.data = d; ALERTS.note = { ok: true, text: 'Quiet hours saved.' }; paint(); }
  };
  paint();
  const [pa, ds] = await Promise.allSettled([apiJson('/api/v1/place-alerts'), apiJson('/api/v1/drive-summaries')]);
  ALERTS.data = pa.status === 'fulfilled' ? pa.value : { error: pa.reason?.message || String(pa.reason) };
  ALERTS.drives = ds.status === 'fulfilled' ? ds.value : { error: ds.reason?.message || String(ds.reason) };
  if (S.route === 'map/alerts') paint();
}

/* ----------------------------------------------------------------- shell */
// Five tabs. Cameras, Money and Lab live under More (Kitchen is a tab; it took Lab's slot, 2026-12-17) (Devon, 2026-12-02: condense the
// tabs). More is the old Apps page with their entries on top; its route is
// still `apps`, so app deep links (#apps/<key>) are unchanged, and #cameras and
// #money are still routes of their own: they light the More tab.
// Media (Devon, 2026-12-03) is a tab of its own, holding Audiobooks and Movies
// & TV; its routes are #books… and #movies…, which both light it, and #media
// opens the section this device used last.
// Messages (iMessage via BlueBubbles, docs/imessage.md) is a DESKTOP sidebar item
// directly below Claude, Devon only, never on a phone: renderTabs() leaves it out
// below 1024 px, desktop.css (loaded only from 1024 px) is what shows it, and
// show_() sends a narrow window that lands on #imessage home.
const TABS = [['home', 'Home', 'home'], ['map', 'Map', 'place'], ['media', 'Media', 'headphones'], ['kitchen', 'Kitchen', 'restaurant'],
              ['apps', 'More', 'grid_view'], ['claude', 'Claude', 'terminal'], ['imessage', 'Messages', 'forum']];
const imDesktop = () => S.me?.imessage === true && matchMedia('(min-width:1024px)').matches;
const IMB = { h: null, count: 0, fault: false };
// Desktop notifications (docs/imessage.md): desktop width only, fed by the badge's socket. Phones get none.
const IMNOTE = createNotifier({ go: (route) => { location.hash = route; } });
/** Starts / stops the sidebar badge with the window: it exists only while the item does. */
function imBadgeSync() {
  if (imDesktop()) {
    if (!IMB.h) IMB.h = startBadge({ apiJson, onFrame: (f) => { if (imDesktop()) IMNOTE.onFrame(f); }, onChange: (st) => { IMB.count = st.count; IMB.fault = st.fault; imBadgePaint(); } });
  } else if (IMB.h) { IMB.h.stop(); IMB.h = null; IMB.count = 0; IMB.fault = false; }
}
function imBadgePaint() {
  const b = document.querySelector('#tabs [data-view="imessage"]');
  if (!b) return;
  b.querySelector('.tabbadge')?.remove();
  b.insertAdjacentHTML('beforeend', imBadgeHtml(IMB.count, IMB.fault));
}
const UNDER_MORE = new Set(['apps', 'cameras', 'money', 'library', 'lab', 'docs']);
const UNDER_MEDIA = new Set(['media', 'books', 'movies', 'music']);
const MORE_LINKS = [['cameras', 'Cameras', 'videocam', 'cameras', 'Live, clips and timeline'],
                    ['money', 'Money', 'account_balance_wallet', 'finance', 'Balances and spending'],
                    // Lab (Devon, 2026-12-17) moved here from the tab bar; Kitchen took its slot. Same gate as before.
                    ['lab', 'Lab', 'monitoring', 'metrics', 'Metrics, docs and tools']];
// Place alerts (Devon, 2026-12-03) live inside the Map tab: #map/alerts, opened
// from the bell on the map. The old #alerts and casa://alerts land there too.

function renderTabs() {
  const allowed = new Set((S.me.surfaces || []).map((s) => s.name));
  const show = TABS.filter(([k]) => k === 'home'
    // 'map' the tab key, 'people' the surface — see the MAP block above.
    || (k === 'map' && allowed.has('people') && !MAP.denied())
    // Shared by Devon and Vida; /me's `kitchen` says whether this person may open it (src/kitchen-routes.ts).
    || (k === 'kitchen' && S.me.kitchen === true)
    || (k === 'media' && allowed.has('media'))
    || (k === 'apps' && (allowed.has('apps') || MORE_LINKS.some(([, , , surf]) => allowed.has(surf)) || S.me.library === true))
    // The surface AND a 200 from the API: absent (404) on an instance with no
    // runners, which is every instance but the house's own.
    || (k === 'claude' && allowed.has('claude') && CL.available === true)
    || (k === 'imessage' && imDesktop()));
  imBadgeSync();
  $('tabs').innerHTML = show.map(([k, label, ic]) =>
    `<button class="${k === S.view || (k === 'home' && S.view === 'tv') || (k === 'apps' && UNDER_MORE.has(S.view)) || (k === 'media' && UNDER_MEDIA.has(S.view)) ? 'sel' : ''}" data-view="${k}" type="button">${svg(ic)}<span>${label}</span>${k === 'claude' ? tabBadgeHtml(needsCount(CL.ov, CL.agents)) : k === 'imessage' ? imBadgeHtml(IMB.count, IMB.fault) : ''}</button>`).join('');
  // ONE listener on the stable #tabs (renderTabs and sideUsagePaint rewrite its
  // children, so nothing is bound to them). The usage block is checked FIRST and
  // the tab test is `button[data-view]`: <body> carries data-view too (the
  // current panel), so a bare `closest('[data-view]')` from inside the block
  // walks out of #tabs, matches <body>, "switches" to the current tab and the
  // usage click was swallowed (everywhere but the very first paint).
  $('tabs').onclick = (ev) => {
    if (ev.target.closest('[data-usage]')) { claudeGo('claude/usage'); return; } // the Details link's own path
    const b = ev.target.closest('button[data-view]');
    if (b) show_(b.dataset.view);   // always the tab's root, never its last detail
  };
  $('tabs').onkeydown = (ev) => { if ((ev.key === 'Enter' || ev.key === ' ') && ev.target.matches?.('[data-usage]')) { ev.preventDefault(); claudeGo('claude/usage'); } };
  sideUsagePaint();
}

/** The desktop sidebar's usage block, from the same overview the Claude page uses (CSS hides it on a phone). */
function sideUsagePaint() {
  const t = $('tabs');
  if (!t) return;
  t.querySelector('.sidehub')?.remove();
  t.insertAdjacentHTML('beforeend', sideUsageHtml(CL.ov, Date.now(), CL.available === true && (S.me.surfaces || []).some((s) => s.name === 'claude')));
}

function show_(route, push = true) {
  // A route is `tab` or `tab/detail` — Lab's panels are real history entries so
  // the phone's back gesture leaves a detail page the way you would expect.
  // #media is not a screen: it is whichever section this device used last.
  if (String(route).split('/')[0] === 'media') { route = mediaSection(); push = true; }
  if (route === 'alerts') { route = 'map/alerts'; push = true; }
  // Messages is desktop-only: a phone (or a narrowed window) that lands on it goes home.
  if (String(route).split('/')[0] === 'imessage' && !imDesktop()) { route = 'home'; push = true; }
  const [view, sub] = String(route).split('/');
  // Map → Place alerts is a screen of its own inside the Map tab.
  const panel = view === 'map' && sub === 'alerts' ? 'alerts' : view === 'map' && sub === 'smart' ? 'smart' : view === 'map' && sub === 'fun' ? 'fun' : view === 'map' && sub === 'history' ? 'history' : view === 'map' && sub === 'wrapped' ? 'wrapped' : view;
  S.route = route;
  S.view = view;
  // Deep links: the native shell turns casa://camera/front_door into a path,
  // and a plain #lab has to work too.
  if (push && location.hash.slice(1) !== route) history.replaceState({}, '', '#' + route);
  if (!$('view-' + panel)) { S.view = 'home'; S.route = 'home'; return show_('home', push); }
  for (const s of document.querySelectorAll('.view')) s.classList.toggle('on', s.id === 'view-' + panel);
  // Lab turns the photograph off — see the lab block in styles.css.
  document.body.dataset.view = panel;
  renderTabs();
  if (view !== 'home' || !sub) { clearInterval(THING.timer); THING.id = null; THING.data = null; THING.sel = []; }
  if (view === 'home') { if (sub) renderThing(sub); else renderHome(); }
  else if (view === 'lab') renderLab(sub || null);
  else if (view === 'cameras') renderCameras(sub || null);
  else if (view === 'money') renderMoney(sub || null);
  else if (view === 'movies') MOVIES.show(route);
  else if (view === 'books') BOOKS.show(route);
  else if (view === 'music') MUSIC.show(route);
  else if (view === 'apps') renderApps(sub || null);
  else if (view === 'tv') TV.show(route);
  else if (view === 'kitchen') KITCHEN.show(route);
  else if (panel === 'alerts') renderAlerts();
  // Map → Place alerts → Smart alerts: web/assets/smart-alerts-view.js wires itself.
  else if (panel === 'smart') mountSmart($('view-smart'), { api, apiJson, back: () => show_('map/alerts'), current: () => S.route === 'map/smart' });
  // Map → Fun (status, streaks, week in review): web/assets/fun-view.js wires itself.
  else if (panel === 'fun') mountFun($('view-fun'), { api, apiJson, go: (r) => show_(r), back: () => show_('map'), current: () => String(S.route).startsWith('map/fun'), focus: () => S.route });
  // Map → Fun → Casa Wrapped (year in review): web/assets/wrapped-view.js wires itself.
  else if (panel === 'wrapped') mountWrapped($('view-wrapped'), { api, go: (r) => show_(r), back: () => show_('map/fun'), route: () => S.route, current: () => String(S.route).startsWith('map/wrapped') });
  else if (panel === 'history') HISTORY.show(route);
  else if (panel === 'docs') DOCS.show(route);
  else if (panel === 'library') LIBRARY.show(route);
  else if (panel === 'imessage') IMESSAGE.show(route);
  else if (view === 'map') MAP.show(sub || null, route);
  else if (view === 'claude') renderClaude(route);
  if (view !== 'claude') { closeSheets(); document.body.classList.remove('csess'); if (CL.follow) { CL.follow.stop(); CL.follow = null; } if (CL.sid || CL.route) { CL.sid = null; CL.route = null; claudeFocus(); } nativeComposerSync(); }
  if (view !== 'cameras') { clearInterval(CAM.timer); closePlayer(); closeLive(); }
  if (view !== 'apps') clearInterval(APPS.timer);
  if (view !== 'movies') { MOVIES.closePlayer(); MOVIES.hide(); }
  if (view !== 'books') BOOKS.hide();
  if (view !== 'music') MUSIC.hide();
  mediaChrome(view);
  if (panel !== 'map') MAP.hide();
  if (view !== 'tv') TV.hide();
  if (view !== 'kitchen') KITCHEN.hide();
  if (panel !== 'history') HISTORY.hide();
  if (panel !== 'docs') DOCS.hide();
  if (panel !== 'library') LIBRARY.hide();
  if (panel !== 'imessage') IMESSAGE.hide();
}

/**
 * The sign-in screen, shown when the FIRST request of a visit finds no session.
 *
 * It used to bounce straight to the identity provider. That is one tap fewer
 * for the person who lives here, and a dead end for anyone who cannot complete
 * a passkey ceremony — App Store review among them: they would land on a
 * WebAuthn prompt with no way back and no address bar to escape it. A 401
 * LATER in a visit still redirects as before, so nothing changes mid-session.
 */
function signInScreen() {
  const b = $('boot');
  b.innerHTML = '';
  const wrap = document.createElement('div');
  wrap.className = 'signin';
  const h = document.createElement('b');
  h.textContent = 'casa';
  const go = document.createElement('button');
  go.type = 'button';
  go.className = 'signin-go';
  go.textContent = 'Sign in';
  go.onclick = () => login();
  const demo = document.createElement('a');
  demo.className = 'signin-demo';
  demo.href = 'https://demo.devswartz.com/auth/demo';
  demo.textContent = 'Reviewer demo';
  wrap.append(h, go, demo);
  b.append(wrap);
  b.hidden = false;
  $('app').hidden = true;
}

async function start() {
  // Ask once, quietly, so a visitor with no session gets a screen rather than
  // an immediate redirect to a passkey prompt.
  const probe = await fetch('/api/v1/me', { credentials: 'same-origin' }).catch(() => null);
  if (!probe || probe.status === 401) return signInScreen();
  boot('loading the house…');
  await bootUi();
  // An action or a tab that a passkey check interrupted, picked back up.
  const resume = takeResume();
  if (resume?.entityId) await act(resume.entityId, resume.service, resume.data);
  else if (resume?.view) show_(resume.view);
}

/* --------------------------------------------------------------- push ---
 * Registering this device for APNs.
 *
 * Only the native shell has a device token — iOS gives none to a web page —
 * so this is a no-op in Safari, which is where the app is usually opened.
 * The shell's half of the bridge is ios/Casa/WebShellView.swift: we ask by
 * posting {type:"deviceToken"}, and it answers by setting
 * window.casaDeviceToken and firing casa:devicetoken. It also fires that
 * event unprompted when APNs hands it a token later, which is the common
 * case on a first launch: the page is up well before the token exists.
 */
async function registerDevice() {
  const bridge = window.webkit?.messageHandlers?.casa;
  if (!bridge) return;                       // a browser, not the shell

  /*
   * Does the shell already hold a collector credential?
   *
   * This runs on every foreground, and minting revokes what it replaces — so
   * asking for a credential every time would 401 whatever background upload
   * was in flight across the foreground. The client recovers from that, but
   * routine 401s are where a real one hides, and faults here have to stay
   * visible. So we ask the shell and tell the server, which then neither
   * mints nor rotates (src/routes.ts, POST /api/v1/devices).
   *
   * The shell answers by setting window.casaCollector and firing
   * casa:collector — the same push it does on any state change. We always
   * ask rather than trusting a value left over from a previous foreground,
   * because a 401 in between will have cleared the credential.
   *
   * FALSE IS THE SAFE ANSWER and so it is the fallback for every way this
   * can fail — no answer, an older shell with no such key, a bridge that
   * throws. False means "mint one", which is what this did before; the other
   * direction would leave a phone holding nothing, with nothing to show for
   * it.
   *
   * WHY `want_collector` IS NOT SENT HERE. Enrolment is a deliberate tap on
   * your own card in the Map tab (`enrolCollector` in map-view.js), not
   * something a foreground does behind your back: that is the one place that
   * has the place list to hand down with it, and the one place a permission
   * prompt may honestly follow from. This call reports the shell's state and
   * nothing more, so the server knows not to rotate a credential out from
   * under an upload — the reason the flag exists.
   *
   * The consequence, which is deliberate but is a real limit: a phone that
   * loses its credential to a 401 does not silently get a new one on the next
   * foreground. It needs one tap. Wiring that would mean minting from a path
   * that cannot hand the result down, which is how a credential gets issued
   * and dropped.
   */
  const heldByShell = () => new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      removeEventListener('casa:collector', finish);
      clearTimeout(timer);
      resolve(window.casaCollector?.has_credential === true);
    };
    addEventListener('casa:collector', finish);
    const timer = setTimeout(finish, 1200);
    try {
      bridge.postMessage({ type: 'collectorStatus' });
    } catch (err) {
      console.warn('casa: the shell would not report its collector state:', err.message);
      finish();
    }
  });

  const send = async () => {
    const token = window.casaDeviceToken;
    if (!token) return false;
    // The server upserts on the token and refreshes last_seen, so repeating
    // this on every launch is deliberate: it is how a stale device ages out.
    try {
      const r = await apiJson('/api/v1/devices', {
        method: 'POST',
        body: JSON.stringify({
          token,
          name: window.casaDeviceName || 'iPhone',
          has_credential: await heldByShell(),
          /* What the collector says it is doing (set by the same answer), so
             the server's audit can answer "holding a pass but sending
             nothing: why?" (2026-12-07). */
          ...(window.casaCollector ? { collector: window.casaCollector } : {}),
        }),
      });
      if (!r.apns_configured) console.warn('casa: device registered, but APNs is not configured server-side');
      /*
       * THE ONE THING THIS CALL ACTS ON, rather than merely reporting.
       *
       * The response carries `collector_enabled`, and until 2026-11-29 this
       * function read it and dropped it. So a member switched back to
       * Home-Assistant-sourced positions had their credential revoked
       * server-side while their phone went on holding it, still authorized
       * for Always, until somebody opened the Map tab and tapped. Switching
       * the collector off has to reach the device without a tap, and this is
       * the only call that happens on every launch.
       *
       * It does not switch anything ON — that is still a deliberate tap, for
       * all the reasons above. It only ever stands down.
       */
      standDownIfRevoked({
        bridge,
        collectorEnabled: r?.collector_enabled,
        origin: location.origin,
      });
      return true;
    } catch (err) {
      // Never fatal. A house app that will not open because push failed is
      // worse than a house app without push.
      console.warn('casa: device registration failed:', err.message);
      return true;                           // do not retry a server refusal
    }
  };

  addEventListener('casa:devicetoken', () => { send(); });
  if (await send()) return;
  bridge.postMessage({ type: 'deviceToken' });
}

async function bootUi() {
  boot('loading the house…');
  S.me = await apiJson('/api/v1/me');
  MOVIES.signedIn(S.me);
  S.data = await apiJson('/api/v1/rooms');
  for (const r of S.data.rooms) for (const e of r.entities) S.states.set(e.entity_id, { entity_id: e.entity_id, state: e.state, attributes: e.attributes });
  renderHome();
  renderTabs();
  wire();
  openStream();
  // A push lands on /claude/<id> (casa://claude/<id> through the native
  // shell's router); the app itself routes by hash.
  if (!location.hash && (/^\/(claude|map|alerts|docs)(\/|$)/.test(location.pathname) || /^\/imessage(\/|$)/.test(location.pathname))) history.replaceState({}, '', '/#' + location.pathname.slice(1));
  const want = routeKey(location.hash.slice(1) || '');
  // Landed straight in a session: the list goes underneath so back (and the swipe) reach it (claude-nav.js).
  if (want && want.split('/')[0] === 'claude') landOn(want, CLNAV);
  if (want && want !== 'home') show_(want, false);
  // Back closes the live picture first, and only then leaves the tab.
  addEventListener('popstate', () => { if (CAM.live) closeLive(true); });
  // Crossing the desktop breakpoint adds or removes the Messages item (and its badge).
  matchMedia('(min-width:1024px)').addEventListener('change', () => { if (S.view === 'imessage' && !imDesktop()) show_('home'); else renderTabs(); });
  addEventListener('hashchange', () => {
    const v = routeKey(location.hash.slice(1) || 'home');
    if (v !== S.route) show_(v, false);
  });
  $('boot').hidden = true;
  $('app').hidden = false;
  // After the UI is up: it must never delay the house appearing.
  registerDevice();
  probeClaude();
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
