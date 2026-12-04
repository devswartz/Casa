/*
 * More -> TV (#tv): a quick remote for the living-room TV and the TV box.
 * Contract and what the box provides: docs/tv-control.md. Server: src/tv-control.ts.
 *
 *   Order    power, remote (d-pad + volume), now, apps, text: the arrows are never below the tiles.
 *   Power   On / Off (a Home Assistant job casa runs in the background; this
 *           page polls it and shows each step) and "HDMI 2".
 *   Now     one plain line from the TV box.
 *   Apps    Jellyfin, each game the box lists, and Home (close the app).
 *   Remote  d-pad, OK, Back, Home, play/pause, a text box, volume and mute.
 *
 * FAILS VISIBLY: an unreachable TV box or Home Assistant prints its reason; a
 * feature this casa is not set up for says "not set up" and its button is
 * off. "On, HDMI 2" is only ever "sent, signal not confirmed".
 *
 * Holding an arrow repeats it, ONE request at a time (the next goes out when
 * the last came back, never a storm), and stops the moment a finger lifts.
 */
import { esc } from './parts.js?v=51';
import { svg } from './icons.js?v=51';

const POLL_MS = 1500;
const STATUS_MS = 10_000;
/** Holding an arrow: wait, then one press at a time with a pause between. */
export const HOLD_DELAY_MS = 420;
export const HOLD_GAP_MS = 140;
/** No two key presses closer than this, however fast the taps. */
export const MIN_GAP_MS = 60;

export const STEPS = {
  on: [['turning_on', 'Turning on'], ['waiting', 'Warming up'], ['selecting_input', 'Selecting HDMI 2']],
  input: [['selecting_input', 'Selecting HDMI 2']],
  off: [['turning_off', 'Turning off']],
};

/** "Turning on" -> a list marking what is done, current and next. */
export function stepsHtml(job) {
  const steps = STEPS[job.kind] || [];
  const at = steps.findIndex(([k]) => k === job.step);
  return `<ol class="tv-steps">${steps.map(([k, label], i) => {
    const st = job.state === 'done' ? 'done' : job.state === 'failed' ? (i < at ? 'done' : i === at ? 'bad' : 'next') : i < at ? 'done' : i === at ? 'now' : 'next';
    return `<li class="${st}"><i></i>${esc(label)}</li>`;
  }).join('')}</ol>`;
}

export function jobHtml(job) {
  if (!job) return '';
  const cls = job.state === 'failed' ? 'bad' : job.state === 'done' ? 'ok' : 'busy';
  return `<div class="tv-job ${cls}" role="${job.state === 'failed' ? 'alert' : 'status'}">${stepsHtml(job)}<p>${esc(job.message)}</p></div>`;
}

const NOT_SET_UP = (what) => `<p class="tv-off">${esc(what)} isn't set up on this casa.</p>`;

/** The whole page from a model: { status, statusErr, job, note, pending }. */
export function tvHtml(m) {
  const s = m.status;
  const cap = s?.configured || {};
  const running = m.job?.state === 'running';
  const launcherOk = !!s?.launcher?.ok;
  const head = `<div class="dhd"><button class="back" data-back type="button">${svg('chevron_right')}More</button><h2>TV</h2>
    <p>${esc(s?.name || 'Living Room TV')}</p></div>`;
  if (!s) {
    return `${head}${m.statusErr ? `<div class="tv-err" role="alert">${esc(m.statusErr)}<button type="button" data-retry>Try again</button></div>` : '<p class="empty">loading…</p>'}`;
  }
  const power = !cap.power && !cap.input ? NOT_SET_UP('Power')
    : `<div class="tv-row">
        <button class="tv-big" data-power="on" type="button" ${cap.power && !running ? '' : 'disabled'}>${svg('power_settings_new')}<span>On</span></button>
        <button class="tv-big off" data-power="off" type="button" ${cap.power && !running ? '' : 'disabled'}>${svg('power_settings_new')}<span>Off</span></button>
        <button class="tv-big" data-input="2" type="button" ${cap.input && !running ? '' : 'disabled'}>${svg('tv')}<span>HDMI 2</span></button>
      </div>${jobHtml(m.job)}`;
  const box = !launcherOk
    ? `<div class="tv-err" role="alert">${esc(s.launcher.error || 'TV box not reachable.')}<button type="button" data-retry>Try again</button></div>`
    : '';
  const now = launcherOk && s.now ? `<p class="tv-now">${esc(s.now)}</p>` : '';
  const tiles = !launcherOk ? '' : `<section class="tv-apps" data-sec="apps"><h3>Apps and games</h3><div class="tv-tiles">
      <button class="tv-tile" data-tile="jellyfin" type="button">${svg('play_arrow')}<span>Jellyfin</span></button>
      ${s.games.map((g) => `<button class="tv-tile" data-game="${esc(g.id)}" type="button"><span>${esc(g.title)}</span></button>`).join('')}
      <button class="tv-tile home" data-home type="button">${svg('home')}<span>Home screen</span></button>
    </div>${s.games_error ? `<p class="tv-off" role="alert">Games: ${esc(s.games_error)}</p>` : ''}</section>`;
  const key = (k, label, cls = '', hold = false) =>
    `<button class="tv-key ${cls}" data-key="${k}" ${hold ? 'data-hold' : ''} type="button" aria-label="${esc(label)}">${k.length < 6 && cls.startsWith('arrow') ? svg('arrow_upward') : esc(label)}</button>`;
  // Volume sits beside the d-pad so one thumb reaches both without scrolling.
  const volume = cap.volume
    ? `<div class="tv-vol" role="group" aria-label="Volume"><button class="tv-key" data-vol="up" type="button" aria-label="Volume up">Vol +</button><button class="tv-key" data-vol="mute" type="button">Mute</button><button class="tv-key" data-vol="down" type="button" aria-label="Volume down">Vol −</button></div>`
    : `<div class="tv-vol">${NOT_SET_UP('Volume')}</div>`;
  const remote = !launcherOk ? '' : `<section class="tv-remote" data-sec="remote"><h3>Remote</h3>
    <div class="tv-rc"><div class="tv-pad" role="group" aria-label="Remote">
      ${key('up', 'Up', 'arrow up', true)}${key('left', 'Left', 'arrow left', true)}${key('ok', 'OK', 'okk')}${key('right', 'Right', 'arrow right', true)}${key('down', 'Down', 'arrow down', true)}
    </div>${volume}</div>
    <div class="tv-row">${key('back', 'Back')}${key('home', 'Home')}${key('menu', 'Menu')}${key('play_pause', 'Play / pause')}</div>
    ${m.note ? `<p class="tv-note ${m.note.bad ? 'bad' : ''}" role="${m.note.bad ? 'alert' : 'status'}">${esc(m.note.text)}</p>` : ''}</section>`;
  const text = !launcherOk ? '' : `<section class="tv-type" data-sec="text"><h3>Type on the TV</h3>
    <form class="tv-text" data-text><input name="t" type="text" maxlength="200" placeholder="Type on the TV" autocomplete="off" autocapitalize="none" spellcheck="false" aria-label="Type on the TV"><button type="submit">Send</button></form></section>`;
  // Order is the design: power, remote (+ volume), now, apps and games, text.
  return `${head}<section class="tv-power" data-sec="power">${power}</section>${box}${remote}${now}${tiles}${text}`;
}

/** The reason out of an error reply, or what we know of one that is not ours. */
export function reasonOf(status, body) {
  const r = body && typeof body === 'object' && (body.reason || body.error);
  return r ? String(r) : `casa answered HTTP ${status}`;
}

export function createTv({ host, api, go, now = Date.now, timers = { setTimeout: (...a) => setTimeout(...a), clearTimeout: (t) => clearTimeout(t), setInterval: (...a) => setInterval(...a), clearInterval: (t) => clearInterval(t) } }) {
  const S = { status: null, statusErr: null, job: null, note: null, on: false, token: 0 };
  let pollT = null, statusT = null, holdT = null, holding = null;
  let inflight = false, pending = null, lastSent = 0;
  const el = () => host();
  const paint = () => {
    if (!S.on || !el()) return;
    // Keep what is being typed and the focus across a repaint.
    const typed = el().querySelector('[data-text] input')?.value ?? '';
    const focusKey = typeof document === 'undefined' ? null : document.activeElement?.closest?.('[data-key]')?.dataset.key;
    el().innerHTML = tvHtml(S);
    const inp = el().querySelector('[data-text] input');
    if (inp && typed) inp.value = typed;
    if (focusKey) el().querySelector(`[data-key="${focusKey}"]`)?.focus?.({ preventScroll: true });
  };

  async function call(path, body) {
    let r;
    try {
      r = await api(path, body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) });
    } catch (e) {
      throw new Error(`Casa can't be reached (${e?.message || e}).`);
    }
    let data = null;
    try { data = await r.json(); } catch { /* not JSON */ }
    if (!r.ok) { const err = new Error(reasonOf(r.status, data)); err.status = r.status; throw err; }
    return data;
  }

  async function refresh() {
    const mine = ++S.token;
    try {
      const st = await call('/api/v1/tv/status');
      if (mine !== S.token) return;
      S.status = st; S.statusErr = null;
      // A power job that was already running (another phone, a reload): follow it.
      if (st.power && (!S.job || S.job.id === st.power.id || st.power.state === 'running')) { S.job = st.power; if (st.power.state === 'running') follow(st.power.id); }
    } catch (e) {
      if (mine !== S.token) return;
      S.statusErr = e.message;
      if (e.status === 404 || e.status === 403) S.statusErr = 'The TV page is not available to this account.';
    }
    paint();
  }

  function follow(id) {
    if (pollT) return;
    const tick = async () => {
      pollT = null;
      if (!S.on) return;
      try {
        const j = await call(`/api/v1/tv/power/${id}`);
        S.job = j;
        paint();
        if (j.state === 'running') pollT = timers.setTimeout(tick, POLL_MS);
        else refresh();
      } catch (e) {
        S.job = { ...(S.job || {}), state: 'failed', step: 'failed', message: `Lost track of the TV job: ${e.message}` };
        paint();
      }
    };
    pollT = timers.setTimeout(tick, POLL_MS);
  }

  async function startJob(path, body) {
    try {
      S.job = await call(path, body);
      paint();
      if (S.job.state === 'running') follow(S.job.id);
    } catch (e) {
      S.job = { kind: 'on', state: 'failed', step: 'failed', message: e.message };
      paint();
    }
  }

  const say = (text, bad = false) => { S.note = { text, bad }; paint(); };

  async function press(key) {
    if (inflight) { pending = key; return; }
    inflight = true;
    const wait = Math.max(0, MIN_GAP_MS - (now() - lastSent));
    if (wait) await new Promise((r) => timers.setTimeout(r, wait));
    lastSent = now();
    try {
      await call('/api/v1/tv/nav', { key });
      if (S.note) { S.note = null; paint(); }
    } catch (e) {
      stopHold();
      pending = null;
      say(e.status === 429 ? 'Too fast: give it a moment.' : e.message, true);
    } finally {
      inflight = false;
      if (pending) { const k = pending; pending = null; press(k); }
    }
  }

  function startHold(key, hold) {
    stopHold();
    press(key);
    if (!hold) return;
    holding = key;
    const loop = async () => {
      if (holding !== key) return;
      await press(key);
      if (holding === key) holdT = timers.setTimeout(loop, HOLD_GAP_MS);
    };
    holdT = timers.setTimeout(loop, HOLD_DELAY_MS);
  }
  function stopHold() { holding = null; if (holdT) timers.clearTimeout(holdT); holdT = null; }

  async function act(label, path, body) {
    say(`${label}…`);
    try { await call(path, body); say(`${label}: done`); refresh(); } catch (e) { say(e.message, true); }
  }

  function wire() {
    const root = el();
    root.onclick = (ev) => {
      const t = ev.target.closest('button');
      if (!t) return;
      if (t.dataset.back !== undefined) return go('apps');
      if (t.dataset.retry !== undefined) { S.statusErr = null; S.status = null; paint(); return void refresh(); }
      if (t.dataset.power) return void startJob('/api/v1/tv/power', { action: t.dataset.power });
      if (t.dataset.input) return void startJob('/api/v1/tv/input', { hdmi: Number(t.dataset.input) });
      if (t.dataset.tile) return void act(`Opening ${t.textContent.trim()}`, '/api/v1/tv/launch', { tile: t.dataset.tile });
      if (t.dataset.game) return void act(`Starting ${t.textContent.trim()}`, '/api/v1/tv/launch', { game: t.dataset.game });
      if (t.dataset.home !== undefined) return void act('Going home', '/api/v1/tv/home', {});
      if (t.dataset.vol) return void act(`Volume ${t.dataset.vol}`, '/api/v1/tv/volume', { action: t.dataset.vol });
      // A keyboard "click" (detail 0) presses once; pointer presses came in on pointerdown.
      if (t.dataset.key && ev.detail === 0) press(t.dataset.key);
    };
    root.onpointerdown = (ev) => {
      const t = ev.target.closest('[data-key]');
      if (!t || ev.button > 0) return;
      ev.preventDefault();
      startHold(t.dataset.key, t.dataset.hold !== undefined);
    };
    for (const type of ['pointerup', 'pointercancel', 'pointerleave', 'lostpointercapture']) root.addEventListener(type, stopHold, true);
    root.onsubmit = async (ev) => {
      ev.preventDefault();
      const inp = ev.target.querySelector('input');
      const text = inp.value;
      if (!text) return;
      try { await call('/api/v1/tv/text', { text }); inp.value = ''; say('Typed on the TV'); } catch (e) { say(e.message, true); }
    };
  }

  return {
    show() {
      if (S.on) return;
      S.on = true;
      wire();
      paint();
      refresh();
      statusT = timers.setInterval(() => { if (S.job?.state !== 'running' && !holding) refresh(); }, STATUS_MS);
    },
    hide() {
      S.on = false; S.token++;
      stopHold();
      for (const t of [pollT]) if (t) timers.clearTimeout(t);
      pollT = null;
      if (statusT) timers.clearInterval(statusT);
      statusT = null;
    },
  };
}
