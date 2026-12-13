/*
 * More -> TV (#tv): a very simple remote for the living-room TV and the TV box.
 * Contract and what the box provides: docs/tv-control.md. Server: src/tv-control.ts.
 *
 *   ONE power button for the TV and the box together: On, Off, or "Turning on…"
 *   with the step it is on. Under it the apps and games. Tapping one while the
 *   TV or box is off turns them on first (the same job, its steps shown) and
 *   then opens it. The remote (arrows, OK, Back, Home, volume) appears only
 *   when everything is on; a Keyboard button appears only while an app runs.
 *
 * FAILS VISIBLY: every failure is said in plain words with the step that
 * failed and a Try again; a feature this casa is not set up for is left out
 * (or, for power, said). "On" is only ever "sent": the picture is not checked.
 *
 * Holding an arrow repeats it, ONE request at a time, never closer than 200 ms
 * (the TV box allows 40 presses per 5 s across ALL clients, so this page keeps
 * to ~25 per 5 s counting `repeat`). A long hold asks the box for repeat 2..3 per
 * request instead of sending more requests. It stops the moment a finger lifts,
 * and on a 429 it stops, pauses, and carries on at the next press.
 */
import { esc } from './parts.js?v=79';
import { svg } from './icons.js?v=79';

const POLL_MS = 1500;
const STATUS_MS = 10_000;
/** Holding an arrow: wait, then one request at a time with a pause between. */
export const HOLD_DELAY_MS = 420;
export const HOLD_GAP_MS = 200;
/** No two key requests closer than this (<= 5 per second), however fast the taps. */
export const MIN_GAP_MS = 200;
/** Presses (repeat counts N) this page sends per 5 s window; the box's cap is 40, shared. */
export const PRESS_BUDGET = 25;
export const BUDGET_WINDOW_MS = 5000;
/** After a 429: no sends for this long, then the next press resumes. */
export const BACKOFF_MS = 2000;
/** How long a key has been held -> presses per request (repeat:N on the box). */
export function repeatFor(heldMs) { return heldMs >= 2500 ? 3 : heldMs >= 1200 ? 2 : 1; }
const ARROWS = ['up', 'down', 'left', 'right'];

/** The job's own steps (the server sends them) marked done / now / next / bad. */
export function stepsHtml(job) {
  const steps = job.steps || [];
  const at = steps.findIndex((x) => x.key === (job.error?.step || job.step));
  return `<ol class="tv-steps">${steps.map((x, i) => {
    const st = job.state === 'done' ? 'done' : job.state === 'failed' ? (i < at ? 'done' : i === at ? 'bad' : 'next') : i < at ? 'done' : i === at ? 'now' : 'next';
    return `<li class="${st}"><i></i>${esc(x.label)}</li>`;
  }).join('')}</ol>`;
}

/** A running job (steps + the current line) or a failed one (reason, steps, Try again). Done shows nothing: the state says it. */
export function jobHtml(job) {
  if (!job || job.state === 'done') return '';
  if (job.state === 'failed') {
    return `<div class="tv-job bad" role="alert"><p>${esc(job.message)}</p>${stepsHtml(job)}<button type="button" data-retry-job>Try again</button></div>`;
  }
  return `<div class="tv-job busy" role="status">${stepsHtml(job)}<p>${esc(job.message)}</p>${(job.notes || []).map((n) => `<p class="tv-off">${esc(n)}</p>`).join('')}</div>`;
}

/** A game's icon over a letter tile: the letter is what shows when there is no icon or it fails. */
export function gameIcon(g, bad) {
  const letter = esc((String(g.title || g.id).trim()[0] || '?').toUpperCase());
  const img = g.icon && !bad?.has(g.id) ? `<img src="${esc(g.icon)}" alt="" loading="lazy" decoding="async" data-icon="${esc(g.id)}">` : '';
  return `<span class="tv-ic" aria-hidden="true"><b>${letter}</b>${img}</span>`;
}

const NOT_SET_UP = (what) => `<p class="tv-off">${esc(what)} isn't set up on this casa.</p>`;

/** Does the box have an app (not the home screen) open? Unknown counts as yes: the box may be older. */
export const appRunning = (s) => s?.activity?.kind !== 'launcher';

/** A status older than this is not shown as live (same as the server's). */
export const STALE_MS = 120_000;
const hhmm = (ms) => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const seenLine = (ms) => (ms ? `Last seen ${hhmm(ms)}` : 'Not seen yet');

/**
 * The two quiet rows under the power button (coloured dot + words) and, only when
 * useful, a muted line: what is playing and when the box will sleep. Never shows
 * an old answer as live: a failed or stale status is "Not responding" + "Last seen".
 * `m.statusAt` = when casa last answered this page (ms); `m.nowMs` = clock, for tests.
 */
export function statusHtml(m) {
  const s = m.status, d = s?.display;
  if (!s || !d || (!d.tv && !d.box)) return '';
  const t = m.nowMs ?? Date.now();
  const lost = !!m.statusErr || (m.statusAt && t - m.statusAt > STALE_MS);
  const row = (label, r, why) => {
    if (!r) return '';
    const bad = lost || r.dot === 'bad';
    const dot = lost ? 'bad' : r.dot;
    const word = lost ? 'Not responding' : r.word;
    const note = lost ? `${m.statusErr ? "casa can't be reached" : 'no recent answer'} · ${seenLine(m.statusAt)}`
      : r.dot === 'bad' ? [r.reason, r.seen_at ? seenLine(r.seen_at) : ''].filter(Boolean).join(' · ') : '';
    return `<li class="tv-st ${dot}" data-row="${why}"><i class="tv-dot" aria-hidden="true"></i><span class="tv-lbl">${label}</span><b>${esc(word)}</b>${bad && note ? `<small>${esc(note)}</small>` : ''}</li>`;
  };
  // A power job that is waking the box: show it, whatever the last status said.
  const waking = !lost && m.job?.state === 'running' && (m.job.step === 'box_wake' || m.job.step === 'open') && d.box && d.box.dot !== 'ok';
  const box = waking ? { ...d.box, dot: 'working', word: 'Waking…', reason: null } : d.box;
  const extra = [];
  if (!lost && box?.dot === 'ok') {
    if (d.playing) extra.push(esc(d.playing));
    if (d.sleeps_in_min) extra.push(`Sleeps in ${d.sleeps_in_min} min when idle`);
  }
  return `<ul class="tv-status" aria-label="TV and TV box status">${row('TV', d.tv, 'tv')}${row('TV box', box, 'box')}</ul>${extra.length ? `<p class="tv-extra">${extra.join(' · ')}</p>` : ''}`;
}

/** The whole page from a model: { status, statusErr, statusAt, job, note, kb, badIcons }. */
export function tvHtml(m) {
  const s = m.status;
  const cap = s?.configured || {};
  const head = `<div class="dhd"><button class="back" data-back type="button">${svg('chevron_right')}More</button><h2>TV</h2>
    <p>${esc(s?.name || 'Living Room TV')}</p></div>`;
  if (!s) {
    return `${head}${m.statusErr ? `<div class="tv-err" role="alert">${esc(m.statusErr)}<button type="button" data-retry>Try again</button></div>` : '<p class="empty">loading…</p>'}`;
  }
  const job = m.job;
  const running = job?.state === 'running';
  const on = s.power_state === 'on';
  const boxUp = !!s.launcher?.ok;
  const word = running ? (job.kind === 'off' ? 'Turning off…' : 'Turning on…') : on ? 'On' : 'Off';
  const power = !cap.power && !cap.launcher ? NOT_SET_UP('The TV')
    : `<button class="tv-power-btn ${on && !running ? 'on' : ''} ${running ? 'busy' : ''}" data-power="${on ? 'off' : 'on'}" type="button" ${cap.power && !running ? '' : 'disabled'} aria-live="polite">${svg('power_settings_new')}<b>${esc(word)}</b><small>${running ? 'Please wait' : on ? 'Tap to turn off' : 'Tap to turn on'}</small></button>
      ${!cap.power ? NOT_SET_UP('TV power') : ''}${jobHtml(job)}`;
  const tiles = !cap.launcher ? '' : `<section class="tv-apps" data-sec="apps"><h3>Apps and games</h3><div class="tv-tiles">
      <button class="tv-tile" data-tile="jellyfin" type="button">${svg('play_arrow')}<span>Jellyfin</span></button>
      ${s.games.map((g) => `<button class="tv-tile" data-game="${esc(g.id)}" type="button">${gameIcon(g, m.badIcons)}<span>${esc(g.title)}</span></button>`).join('')}
    </div>${s.games_error && boxUp ? `<p class="tv-off" role="alert">Games: ${esc(s.games_error)}</p>` : ''}</section>`;
  const key = (k, label, cls = '', hold = false) =>
    `<button class="tv-key ${cls}" data-key="${k}" ${hold ? 'data-hold' : ''} type="button" aria-label="${esc(label)}">${k.length < 6 && cls.startsWith('arrow') ? svg('arrow_upward') : esc(label)}</button>`;
  const volume = cap.volume
    ? `<div class="tv-vol" role="group" aria-label="Volume"><button class="tv-key" data-vol="up" type="button" aria-label="Volume up">Vol +</button><button class="tv-key" data-vol="mute" type="button">Mute</button><button class="tv-key" data-vol="down" type="button" aria-label="Volume down">Vol −</button></div>`
    : '';
  const live = on && boxUp && !running;
  const remote = !live ? '' : `<section class="tv-remote" data-sec="remote">
    <div class="tv-rc"><div class="tv-pad" role="group" aria-label="Remote">
      ${key('up', 'Up', 'arrow up', true)}${key('left', 'Left', 'arrow left', true)}${key('ok', 'OK', 'okk')}${key('right', 'Right', 'arrow right', true)}${key('down', 'Down', 'arrow down', true)}
    </div>${volume}</div>
    <div class="tv-row">${key('back', 'Back')}${key('home', 'Home')}${appRunning(s) ? `<button class="tv-key" data-kb type="button" aria-expanded="${m.kb ? 'true' : 'false'}">Keyboard</button>` : ''}</div>
    ${m.kb && appRunning(s) ? `<form class="tv-text" data-text><input name="t" type="text" maxlength="200" placeholder="Type on the TV" autocomplete="off" autocapitalize="none" spellcheck="false" aria-label="Type on the TV"><button type="submit">Send</button></form>` : ''}
    </section>`;
  const note = m.note ? `<p class="tv-note ${m.note.bad ? 'bad' : ''}" role="${m.note.bad ? 'alert' : 'status'}">${esc(m.note.text)}${m.note.bad && m.retry ? ' <button type="button" data-retry-note>Try again</button>' : ''}</p>` : '';
  // Order is the design: power, apps and games, the remote (only while on).
  return `${head}<section class="tv-power" data-sec="power">${power}${statusHtml(m)}</section>${note}${tiles}${remote}`;
}

/** The reason out of an error reply, or what we know of one that is not ours. */
export function reasonOf(status, body) {
  const r = body && typeof body === 'object' && body.reason;
  if (r) return String(r);
  // casa always sends a reason; these are for a reply that is not casa's (a proxy, an old build).
  if (status === 429) return 'Too fast: easing off.';
  if (status === 409) return "The TV box can't do that on this screen.";
  if (status === 501) return 'The TV box does not support this yet.';
  if (status === 503) return 'The TV box has no input device.';
  const e = body && typeof body === 'object' && body.error;
  return e ? String(e).replace(/_/g, ' ') : `casa answered HTTP ${status}`;
}

export function createTv({ host, api, go, now = Date.now, timers = { setTimeout: (...a) => setTimeout(...a), clearTimeout: (t) => clearTimeout(t), setInterval: (...a) => setInterval(...a), clearInterval: (t) => clearInterval(t) } }) {
  const S = { status: null, statusAt: 0, statusErr: null, job: null, note: null, kb: false, retry: null, on: false, token: 0, badIcons: new Set() };
  let pollT = null, statusT = null, holdT = null, holding = null, holdSince = 0;
  let inflight = false, pending = null, lastSent = -Infinity, backoffUntil = 0;
  const sent = []; // [at, presses] inside the budget window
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
      S.status = st; S.statusErr = null; S.statusAt = now();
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

  /** Power, or a tile tap: a job to follow (202), or done at once (200). Any failure is said, with Try again. */
  async function start(path, body) {
    S.retry = () => start(path, body);
    S.note = null;
    try {
      const r = await call(path, body);
      if (r && Array.isArray(r.steps)) {
        S.job = r; paint();
        if (r.state === 'running') follow(r.id); else refresh();
      } else { S.job = null; paint(); refresh(); }
    } catch (e) { say(e.message, true); }
  }

  const say = (text, bad = false) => { S.note = { text, bad }; paint(); };

  /** ms to wait so `n` more presses keep this page inside PRESS_BUDGET per window. */
  function budgetWait(n) {
    const t = now();
    while (sent.length && t - sent[0][0] >= BUDGET_WINDOW_MS) sent.shift();
    let sum = sent.reduce((a, [, w]) => a + w, 0);
    if (sum + n <= PRESS_BUDGET) return 0;
    for (const [at, w] of sent) { sum -= w; if (sum + n <= PRESS_BUDGET) return at + BUDGET_WINDOW_MS - t; }
    return BUDGET_WINDOW_MS;
  }

  /** One request to the box: a key, `n` presses (repeat:n) in it. Never two in flight. */
  async function press(key, n = 1) {
    if (inflight) { pending = { key, n }; return; }
    inflight = true;
    const wait = Math.max(0, MIN_GAP_MS - (now() - lastSent), backoffUntil - now(), budgetWait(n));
    if (wait) await new Promise((r) => timers.setTimeout(r, wait));
    lastSent = now();
    sent.push([lastSent, n]);
    try {
      await call('/api/v1/tv/nav', n > 1 ? { key, repeat: n } : { key });
      if (S.note) { S.note = null; paint(); }
    } catch (e) {
      stopHold();
      pending = null;
      // The box said "too fast": stop, pause, and let the next press resume.
      if (e.status === 429) backoffUntil = now() + BACKOFF_MS;
      // The same refusal is shown once, not repainted on every press.
      if (!(S.note?.bad && S.note.text === e.message)) say(e.message, true);
    } finally {
      inflight = false;
      if (pending) { const p = pending; pending = null; press(p.key, p.n); }
    }
  }

  function startHold(key, hold) {
    stopHold();
    press(key);
    if (!hold) return;
    holding = key; holdSince = now();
    const loop = async () => {
      if (holding !== key) return;
      await press(key, ARROWS.includes(key) ? repeatFor(now() - holdSince) : 1);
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
      if (t.dataset.retryJob !== undefined || t.dataset.retryNote !== undefined) return void S.retry?.();
      if (t.dataset.kb !== undefined) { S.kb = !S.kb; paint(); if (S.kb) el().querySelector('[data-text] input')?.focus?.(); return; }
      if (t.dataset.power) return void start('/api/v1/tv/power', { action: t.dataset.power });
      if (t.dataset.tile || t.dataset.game) {
        const label = (t.querySelector('span:last-child')?.textContent || '').trim();
        return void start('/api/v1/tv/launch', t.dataset.tile ? { tile: t.dataset.tile, label } : { game: t.dataset.game, label });
      }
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
    // An icon that will not load falls back to its letter tile, and is not retried on every repaint.
    root.addEventListener('error', (ev) => {
      const id = ev.target?.dataset?.icon;
      if (id) { S.badIcons.add(id); ev.target.remove(); }
    }, true);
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
