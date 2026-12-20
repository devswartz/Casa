/*
 * THE MAP'S FUN SET, the browser half (server: src/fun.ts, words:
 * src/fun-text.ts). Pure markup helpers for the marker, the row and the
 * card, the homecoming burst, and the Map → Fun screen (mountFun()).
 *
 * Every animation here is CSS only (fun.css): transform and opacity, no
 * layout, no timers per marker, and none at all under
 * prefers-reduced-motion. A marker's markup changes only when its mood
 * changes, so map-view.js's "setIcon only on new markup" rule still holds.
 */
import { esc } from './parts.js?v=116';

const num = (v) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
/** ~15 mph, the server's DRIVE_MPS. */
export const DRIVE_MPS = 6.7;

/**
 * The status to show: the person's own, else null.
 *
 * NEVER the automatic "🚗 Driving" one (docs/map-review.md §4.4, A4): the
 * live speed chip ("38 mph") is the driving signal, on the pin's label and in
 * the dock, and a bubble and a chip saying "Driving" beside it said the same
 * thing twice more.
 */
export function shownStatus(p) {
  const f = p && p.fun;
  if (!f || p.paused && !f.status) return null;
  return f.status || null;
}

const statusWords = (s) => `${s.emoji ? `${s.emoji} ` : ''}${s.text || ''}`.trim();

/** The bubble above a marker. Fanned out beside others (`tight`): the emoji alone. */
export function statusBubbleHtml(p, tight = false) {
  const s = shownStatus(p);
  if (!s) return '';
  const words = tight && s.emoji ? s.emoji : statusWords(s);
  return `<s class="fun-bub${s.auto ? ' auto' : ''}" title="${esc(statusWords(s))}">${esc(words)}</s>`;
}

/** The chip beside a name in the dock list. */
export function statusChipHtml(p) {
  const s = shownStatus(p);
  return s ? `<span class="fun-chip${s.auto ? ' auto' : ''}">${esc(statusWords(s))}</span>` : '';
}

/**
 * The marker's mood, a class list: 'fun-drive' while moving at car speed on a
 * fresh fix, 'fun-zzz' parked at Home late at night (22:00–06:00 on the
 * viewer's clock), 'fun-arrive' for the first five minutes at a place.
 * Nothing for a paused person, a stale reading or a pet's collar at night.
 */
export function moodOf(p, now = Date.now(), hour = new Date(now).getHours()) {
  if (!p || p.paused || p.stale || num(p.last_ms) == null) return [];
  const mps = num(p.speed_mps);
  if (mps != null && mps >= DRIVE_MPS) return ['fun-drive'];
  const out = [];
  const since = num(p.since_ms);
  if (p.place_id && since != null && now - since >= 0 && now - since < 5 * 60_000) out.push('fun-arrive');
  if (p.place_id === 'home' && p.kind !== 'tracker' && (hour >= 22 || hour < 6)) out.push('fun-zzz');
  return out;
}

/** What rides on the marker for a mood: the zzz badge. */
export const moodBadgeHtml = (mood) => (mood.includes('fun-zzz') ? '<em class="fun-z" aria-hidden="true"><i>z</i><i>z</i><i>z</i></em>' : '');

/** Streak lines for the person card. */
export function streaksHtml(p) {
  const s = (p && p.fun && p.fun.streaks) || [];
  return s.length ? `<ul class="fun-streaks">${s.map((x) => `<li><span aria-hidden="true">${esc(x.emoji)}</span>${esc(x.text)}</li>`).join('')}</ul>` : '';
}

/** The card's fun strip: status, streaks, and Set / Clear status. */
export function funCardHtml(p) {
  if (!p || !p.fun) return '';
  const s = shownStatus(p);
  const own = p.fun.status;
  const btns = [];
  if (p.can_status) btns.push(`<button class="map-pill quiet" data-fun-open="status" type="button">${own ? 'Change status' : 'Set a status'}</button>`);
  if (own && p.can_clear_status) btns.push(`<button class="map-pill quiet" data-fun-clear="${esc(p.key)}" type="button">Clear status</button>`);
  if (!s && !btns.length && !(p.fun.streaks || []).length) return '';
  return `<div class="fun-card">${s ? `<p class="fun-cardst${s.auto ? ' auto' : ''}">${esc(statusWords(s))}${!s.auto && own && own.until_ms ? `<s>until ${esc(untilWord(own.until_ms))}</s>` : ''}</p>` : ''}
    ${s && s.auto && own ? `<p class="fun-cardst">${esc(statusWords(own))}</p>` : ''}
    ${streaksHtml(p)}${btns.length ? `<span class="fun-btns">${btns.join('')}</span>` : ''}</div>`;
}

const untilWord = (ms) => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

/* ------------------------------------------------------------ place badges */

/** Badge kinds that are not editor kinds, drawn by glyph here. */
const EXTRA_GLYPH = { town: 'location_city', food: 'restaurant' };
/**
 * The glyph for a place on the map: its editor kind when it has one (not
 * 'other'), else the server's `badge` guess, else the generic pin.
 */
export function badgeGlyph(pl, placeGlyph) {
  if (pl && pl.icon && pl.icon !== 'other') return placeGlyph(pl.icon);
  const b = pl && pl.badge;
  if (b && EXTRA_GLYPH[b]) return EXTRA_GLYPH[b];
  return placeGlyph(b || pl?.icon);
}

/* -------------------------------------------------------------- homecoming */

const SEEN_KEY = 'casa.fun.cheered';
const TOASTS = ['Welcome home, {who}! 🎉', '{who} is back home! 🏠✨', 'Look who’s home: {who}! 🎊'];

/**
 * Which rows deserve a cheer right now: a homecoming the server marked big,
 * the viewer has celebrations on, and this browser has not cheered it yet.
 * `seen` is a Set of "key@at" (persisted by the caller). Pure.
 */
export function cheersDue(people, prefs, seen) {
  if (!prefs || prefs.celebrate === false) return [];
  return (people || []).filter((p) => !p.paused && p.fun && p.fun.homecoming && p.fun.homecoming.big
    && !seen.has(`${p.key}@${p.fun.homecoming.at_ms}`));
}

export function loadSeen(store = globalThis.localStorage) {
  try { return new Set(JSON.parse(store?.getItem(SEEN_KEY) || '[]')); } catch { return new Set(); }
}
export function saveSeen(seen, store = globalThis.localStorage) {
  try { store?.setItem(SEEN_KEY, JSON.stringify([...seen].slice(-50))); } catch { /* private mode */ }
}

export function toastText(p, i = 0) {
  const who = String(p.name || p.key || '').split(/\s+/)[0];
  return TOASTS[Math.abs(i) % TOASTS.length].replace('{who}', who);
}

/**
 * The burst: a toast plus 18 confetti bits, removed after 3.2 s. Under
 * reduced motion the bits are simply not drawn (the toast still shows).
 */
export function burst(host, text) {
  if (!host) return;
  const reduce = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  const el = document.createElement('div');
  el.className = 'fun-burst';
  el.setAttribute('role', 'status');
  const bits = reduce ? '' : Array.from({ length: 18 }, (_, i) =>
    `<i style="--a:${(i * 20) % 360}deg;--d:${60 + (i * 37) % 70}px;--h:${(i * 47) % 360}"></i>`).join('');
  el.innerHTML = `<div class="fun-confetti" aria-hidden="true">${bits}</div><p class="fun-toast">${esc(text)}</p>`;
  host.appendChild(el);
  setTimeout(() => el.remove(), 3200);
}

/* --------------------------------------------------------- the Fun screen */

const n1 = (v) => (v >= 10 ? String(Math.round(v)) : (Math.round(v * 10) / 10).toString());

/** The Week in review card. */
export function recapHtml(r) {
  if (!r) return '<section class="ucard palerts fun-recap"><h3><b>Week in review</b></h3><p class="usrc">loading…</p></section>';
  if (r.error) return `<section class="ucard palerts fun-recap"><h3><b>Week in review</b></h3><div class="palert bad">Could not load the week: ${esc(r.error)}</div></section>`;
  const people = r.people || [];
  const sup = (r.superlatives || []).map((s) => `<li class="fun-sup"><span class="fun-supe" aria-hidden="true">${esc(s.emoji)}</span><b>${esc(s.title)}</b><s>${esc(String(s.name).split(/\s+/)[0])} · ${esc(s.why)}</s></li>`).join('');
  const row = (p) => `<tr><th scope="row">${esc(String(p.name).split(/\s+/)[0])}</th><td>${n1(p.miles)} mi</td><td>${p.drives}</td><td>${n1(p.longest_mi)} mi</td><td>${p.top_mph == null ? '–' : `${p.top_mph} mph`}</td><td>${n1(p.home_h)} h</td><td>${p.places && p.places[0] ? esc(p.places[0].name) : '–'}</td></tr>`;
  const h = r.household || {};
  const span = `${new Date(r.from_ms).toLocaleDateString([], { month: 'short', day: 'numeric' })} – ${new Date(r.to_ms).toLocaleDateString([], { month: 'short', day: 'numeric' })}`;
  return `<section class="ucard palerts fun-recap"><h3><b>Week in review</b><s>${esc(span)}</s></h3>
    ${people.length ? `<p class="fun-house"><b>${n1(h.miles || 0)}</b> miles together · <b>${h.drives || 0}</b> drives${h.top_place ? ` · favourite spot <b>${esc(h.top_place.name)}</b>` : ''}</p>
    ${r.together && r.together.line ? `<p class="fun-house">Together this week: <b>${esc(r.together.line)}</b></p>` : ''}
    ${sup ? `<ul class="fun-sups">${sup}</ul>` : '<p class="usrc">A quiet week — no awards this time.</p>'}
    <div class="fun-tablewrap"><table class="fun-table"><thead><tr><th></th><th>Miles</th><th>Drives</th><th>Longest</th><th>Top speed</th><th>Home</th><th>Most visited</th></tr></thead>
    <tbody>${people.map(row).join('')}</tbody></table></div>` : '<p class="usrc">Nobody to show this week.</p>'}
    <p class="usrc">The past 7 days. Paused time is left out, and anyone can hide their own stats below.</p></section>`;
}

const tog = (scope, key, on, label, sub = '') => `<label class="pa-row fun-tog"><span class="pa-name">${label}${sub ? `<s>${sub}</s>` : ''}</span>
  <span class="pa-tog"><input type="checkbox" data-fun-scope="${scope}" data-fun-key="${key}"${on ? ' checked' : ''} aria-label="${esc(label)}"></span></label>`;

/** Map → Fun → Casa Wrapped (wrapped-view.js): the year in review. */
const wrappedLinkHtml = () => `<section class="ucard palerts"><button class="pa-row sa-link" data-wrapped-link type="button"><span class="pa-name">Casa Wrapped ✨</span><s>Your year in review: miles, places, nights away, a heat-map</s><i aria-hidden="true">›</i></button></section>`;

export function funHtml(d, recap, note = null) {
  const head = `<div class="chead"><button class="back" data-back type="button" aria-label="Back"><svg viewBox="0 0 24 24"><path d="M15 5l-7 7 7 7" fill="none" stroke="currentColor" stroke-width="2"/></svg></button>
    <span class="chead-t"><b>Fun</b><s>Statuses, streaks, the week in review and homecoming cheers</s></span></div>`;
  if (!d) return head + '<p class="empty">loading…</p>';
  if (d.error) return head + `<div class="palert bad"><b>Could not load Fun settings</b> ${esc(d.error)}</div>`;
  const probs = [];
  if (d.mode === 'dry-run') probs.push('Dry run: the weekly recap is worked out and logged, but not sent.');
  if (d.mode === 'off') probs.push('Pushes are switched off on the server.');
  const st = d.status;
  const p = d.person;
  const v = d.viewer || {};
  const presets = (d.presets || []).map((x) => `<button class="fun-preset" data-fun-preset data-emoji="${esc(x.emoji)}" data-text="${esc(x.text)}" type="button">${esc(x.emoji)} ${esc(x.text)}</button>`).join('');
  const forWord = { '1h': 'For 1 hour', today: 'Until tonight', cleared: 'Until I clear it' };
  const status = d.me ? `<section class="ucard palerts fun-status" id="fun-status"><h3><b>Your status</b><s>${st ? `${esc(`${st.emoji} ${st.text}`.trim())}` : 'none set'}</s></h3>
      <div class="fun-presets">${presets}</div>
      <form class="cform fun-form" data-form="fstatus">
        <label class="fun-emo">Emoji<input name="emoji" maxlength="16" value="${esc(st?.emoji || '')}" placeholder="😀" autocomplete="off"></label>
        <label class="fun-text">Status<input name="text" maxlength="30" value="${esc(st?.text || '')}" placeholder="Pizza night" autocomplete="off"></label>
        <label class="fun-for">How long<select name="for">${(d.status_for || ['1h', 'today', 'cleared']).map((k) => `<option value="${k}"${k === 'today' ? ' selected' : ''}>${forWord[k] || k}</option>`).join('')}</select></label>
        <span class="fun-formbtns"><button class="cnew" type="submit">Set status</button>${st ? '<button class="cnew quiet" data-fun-clearme type="button">Clear</button>' : ''}</span>
      </form>
      <p class="usrc">Shown on your map marker and card to everyone who can see you on the map.</p></section>` : '';
  const me = p ? `<section class="ucard palerts"><h3><b>About me</b><s>what others see</s></h3>
      ${tog('person', 'streaks', p.streaks, 'Streaks on my card', 'gym days in a row, home by a time')}
      <label class="pa-row fun-tog"><span class="pa-name">Home-by time<s>for the home streak</s></span><input class="fun-time" type="time" data-fun-scope="person" data-fun-key="home_by" value="${esc(p.home_by)}" aria-label="Home-by time"></label>
      ${tog('person', 'hide_stats', p.hide_stats, 'Hide my stats', 'leave me out of every recap and streak')}</section>` : '';
  const days = (d.weekdays || []).map((w, i) => `<option value="${i}"${i === v.recap_day ? ' selected' : ''}>${esc(w)}</option>`).join('');
  const mine = `<section class="ucard palerts"><h3><b>For me</b></h3>
      ${tog('viewer', 'celebrate', v.celebrate !== false, 'Celebrate homecomings on the map', 'confetti when someone gets home from a long trip')}
      ${tog('viewer', 'celebrate_push', !!v.celebrate_push, 'Cheer in Home arrival alerts', 'adds “back from a big trip 🎉” to Place alerts')}
      ${tog('viewer', 'recap_push', !!v.recap_push, 'Weekly recap notification')}
      <div class="sa-opts"><label class="sa-opt"><span>Day</span><select data-fun-scope="viewer" data-fun-key="recap_day">${days}</select></label>
        <label class="sa-opt"><span>Time</span><input type="time" data-fun-scope="viewer" data-fun-key="recap_time" value="${esc(v.recap_time || '18:00')}"></label></div>
      ${!d.devices && v.recap_push ? '<div class="palert bad">This account has no phone registered for notifications.</div>' : ''}
      <p class="usrc">Quiet hours from Place alerts apply${d.quiet ? ` (${esc(d.quiet.start)} to ${esc(d.quiet.end)})` : ' (off now)'}.</p></section>`;
  return `${head}${probs.map((t) => `<div class="palert bad">${esc(t)}</div>`).join('')}
    ${note ? `<p class="usrc ${note.ok ? '' : 'uerr'}">${esc(note.text)}</p>` : ''}
    ${wrappedLinkHtml()}${status}${recapHtml(recap)}${me}${mine}`;
}

/**
 * Wire the screen into `el`. `ctx`: { api, apiJson, back(), current(), me() }.
 * Every change is written at once and the page repaints from the answer.
 */
export function mountFun(el, ctx, state = mountFun.state) {
  const paint = () => { el.innerHTML = funHtml(state.data, state.recap, state.note); };
  const call = async (url, method, body) => {
    const r = await ctx.api(url, { method, body: body ? JSON.stringify(body) : undefined });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) { state.note = { ok: false, text: d.reason || d.error || `HTTP ${r.status}` }; paint(); return null; }
    return d;
  };
  const reload = async (note) => {
    try { state.data = await ctx.apiJson('/api/v1/fun'); state.note = note || null; } catch (err) { state.note = { ok: false, text: err.message }; }
    paint();
  };
  el.onclick = async (ev) => {
    if (ev.target.closest('[data-back]')) { ctx.back(); return; }
    if (ev.target.closest('[data-wrapped-link]')) { ctx.go?.('map/wrapped'); return; }
    const pre = ev.target.closest('[data-fun-preset]');
    if (pre) {
      const f = el.querySelector('form[data-form="fstatus"]');
      if (f) { f.emoji.value = pre.dataset.emoji; f.text.value = pre.dataset.text; f.text.focus(); }
      return;
    }
    if (ev.target.closest('[data-fun-clearme]') && state.data?.me) {
      if (await call(`/api/v1/people/${encodeURIComponent(state.data.me)}/status`, 'DELETE')) await reload({ ok: true, text: 'Status cleared.' });
    }
  };
  el.onsubmit = async (ev) => {
    const f = ev.target.closest('form[data-form="fstatus"]');
    if (!f) return;
    ev.preventDefault();
    if (await call(`/api/v1/people/${encodeURIComponent(state.data.me)}/status`, 'PUT', { emoji: f.emoji.value, text: f.text.value, for: f.for.value })) await reload({ ok: true, text: 'Status set.' });
  };
  el.onchange = async (ev) => {
    const t = ev.target;
    if (!t.matches('[data-fun-scope]')) return;
    let val = t.type === 'checkbox' ? t.checked : t.value;
    if (t.dataset.funKey === 'recap_day') val = Number(val);
    if (val === '') return;
    const d = await call('/api/v1/fun', 'PUT', { [t.dataset.funScope]: { [t.dataset.funKey]: val } });
    if (d) { state.data = d; state.note = null; paint(); if (t.dataset.funKey === 'hide_stats') void loadRecap(); }
  };
  const loadRecap = () => ctx.apiJson('/api/v1/fun/recap').then((r) => { state.recap = r; }, (err) => { state.recap = { error: err.message }; }).then(() => { if (ctx.current()) paint(); });
  paint();
  return Promise.all([
    ctx.apiJson('/api/v1/fun').then((d) => { state.data = d; }, (err) => { state.data = { error: err.message }; }),
    loadRecap(),
  ]).then(() => {
    if (!ctx.current()) return;
    paint();
    if (/status/.test(String(ctx.focus?.() || ''))) el.querySelector('#fun-status')?.scrollIntoView({ block: 'start' });
  });
}
mountFun.state = { data: null, recap: null, note: null };
