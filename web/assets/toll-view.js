/*
 * More → Toll route (docs/toll-route.md): the ways to a place compared by time and tolls.
 * The server finds the routes on our own road and price data (src/toll/); Apple Maps or Google
 * Maps then does the navigation, steered by a few "route points" in the link.
 * FAILS VISIBLY: missing data, an unknown toll price and a route the map app may not follow all say so.
 */
import { svg } from './icons.js?v=129';
import { esc } from './parts.js?v=129';

export const money = (cents) => `$${(Math.abs(cents) / 100).toFixed(2)}`;
export const span = (min) => { const m = Math.max(0, Math.round(min)); return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ''}`; };
/** The slider: 0 = every dollar counts ($5 an hour), 100 = every minute counts ($60 an hour). */
export const hourOf = (pos) => Math.round(5 * 12 ** (pos / 100));
export const posOf = (dollars) => Math.max(0, Math.min(100, Math.round((100 * Math.log(Math.max(5, dollars) / 5)) / Math.log(12))));
export const today = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
/** "41.88, -87.63" typed or pasted. */
export function coords(text) { const m = /^\s*\(?(-?\d{1,2}(?:\.\d+)?)\s*,\s*(-?\d{1,3}(?:\.\d+)?)\)?\s*$/.exec(text); if (!m) return null; const lat = Number(m[1]), lon = Number(m[2]); return Math.abs(lat) <= 90 && Math.abs(lon) <= 180 ? { name: `${lat}, ${lon}`, lat, lon } : null; }

/** What the tolls line says. An unknown price is never shown as a total, let alone as free. */
export function tollText(r) {
  if (r.unknown.length) return `${r.cents ? `${money(r.cents)} + ` : ''}price unknown`;
  return r.cents ? money(r.cents) : 'No tolls';
}
export function compareText(r) {
  if (r.unknown.length) return r.worthBelow === null ? '' : r.worthBelow > 0 ? `Better than the best pick only if the unknown toll is under ${money(r.worthBelow)}.` : 'Not better than the best pick, whatever the unknown toll is.';
  if (r.slower === null || r.tags.includes('fastest')) return '';
  const later = Math.round(r.slower), saves = Math.round(r.saves);
  const cash = saves >= 1 ? `saves ${money(saves)} in tolls and fuel` : saves <= -1 ? `costs ${money(saves)} more in tolls and fuel` : 'costs the same';
  return `${later ? `${span(later)} longer` : 'As fast'}, ${cash}, compared with the fastest.`;
}
const TAG = { pick: 'Best pick for you', fastest: 'Fastest', cheapest: 'Lowest tolls' };
const FIT = { 'over-budget': 'Over your toll budget', 'too-slow': 'Over your time limit', unknown: 'Price unknown: not counted in your budget' };
const link = (url, text, cls = '') => (/^https:\/\//.test(url) ? `<a class="tlbtn ${cls}" href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(text)}</a>` : '');

export function routeHtml(r, i, all) {
  // "Fastest" is about routes with a known price; say so when an unpriced one is faster.
  const blind = all.some((x) => x.unknown.length && x.minutes < r.minutes);
  const tags = r.tags.map((t) => `<span class="tltag ${t}">${t === 'fastest' && blind ? 'Fastest with known tolls' : TAG[t]}</span>`).join('');
  const n = r.points.length, cmp = compareText(r);
  const steer = r.follows === 'no' ? '<p class="tlwarn">A map app cannot be kept on this route with a few points. The buttons only open the trip; the app will choose its own way. Follow the roads above by hand.</p>'
    : `<p class="${r.follows === 'unsure' ? 'tlwarn' : 'tlsub'}">${r.follows === 'unsure' ? 'The map app may not follow this route.' : 'The map app should follow this route.'} ${n ? `The link has ${n} route point${n > 1 ? 's' : ''}, shown as ${n > 1 ? 'stops' : 'a stop'}: you do not need to stop there.` : 'No route points needed.'}</p>`;
  return `<article class="tlcard${r.tags.includes('pick') ? ' best' : ''}" data-route="${i}">
    <div class="tltags">${tags}${FIT[r.fit] ? `<span class="tltag bad">${FIT[r.fit]}</span>` : ''}</div>
    <div class="tlnums"><div><b>${span(r.minutes)}</b><span>${Math.round(r.miles)} miles</span></div><div class="${r.unknown.length ? 'unk' : ''}"><b>${esc(tollText(r))}</b><span>tolls</span></div><div><b>~${money(r.fuelCents)}</b><span>fuel</span></div></div>
    <p class="tlroads">${r.roads.map(esc).join(' <i>›</i> ')}</p>
    ${r.unknown.length ? `<p class="tlwarn">No verified price for: ${r.unknown.map(esc).join(', ')}.</p>` : ''}
    ${cmp ? `<p class="tlsub">${esc(cmp)}</p>` : ''}
    ${steer}
    <div class="tlgo">${link(r.apple, r.follows === 'no' ? 'Open trip in Apple Maps' : 'Open in Apple Maps', 'pri')}${link(r.google, r.follows === 'no' ? 'Open trip in Google Maps' : 'Open in Google Maps')}</div>
    ${r.tolls.length || n ? `<details><summary>Tolls and route points</summary>${r.tolls.length ? `<ul>${r.tolls.map((t) => `<li><span>${esc(t.name)}</span><b>${t.cents === null ? 'price unknown' : money(t.cents)}</b></li>`).join('')}</ul>` : ''}${n ? `<ul>${r.points.map((p, k) => `<li><span>Route point ${k + 1}: ${esc(p.road || 'road')}</span><b>${p.lat.toFixed(4)}, ${p.lon.toFixed(4)}</b></li>`).join('')}</ul>` : ''}</details>` : ''}
  </article>`;
}
export function resultsHtml(a) {
  if (!a) return '';
  return `<p class="tlfinal">Apple/Google Maps has the final say on the route.</p>
    ${a.notes.map((n) => `<p class="tlwarn card">${esc(n)}</p>`).join('')}
    ${a.routes.map(routeHtml).join('')}
    <p class="tlsub foot">Times and fuel are estimates, without live traffic. Toll prices for ${esc(a.day)}${a.sources.length ? `: ${a.sources.map((s) => (/^https:\/\//.test(s.url) ? `<a href="${esc(s.url)}" target="_blank" rel="noopener noreferrer">${esc(s.name)}</a>` : esc(s.name))).join(', ')}` : ''}. Roads: © <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">OpenStreetMap contributors</a>${a.mapDate ? `, ${esc(a.mapDate)}` : ''}.</p>`;
}
const HERE = 'Current location';
export function savedHtml(list) {
  if (!list.length) return '<p class="tlsub">None yet. Find routes, then tap Save this trip.</p>';
  return list.map((r) => `<div class="tlsaved"><button type="button" data-open="${r.id}"><b>${esc(r.name)}</b><span>${esc(r.from ? r.from.name : HERE)} › ${esc(r.to.name)}</span></button><button type="button" class="tlx" data-del="${r.id}" aria-label="Delete ${esc(r.name)}">${svg('close')}</button></div>`).join('');
}
const tidy = (v) => (v === null || v === undefined ? '' : String(v));

export function createTolls({ host, api, locate = () => new Promise((ok, no) => (navigator.geolocation ? navigator.geolocation.getCurrentPosition(ok, no, { enableHighAccuracy: false, timeout: 12_000, maximumAge: 120_000 }) : no(new Error('not supported here')))), confirm: ask = (m) => globalThis.confirm(m) }) {
  const S = { on: false, built: false, prefs: null, saved: [], from: null, to: null, answer: null, trip: null, seq: 0, hitSeq: 0, field: 'to', hits: [] };
  let typing = null, saving = null;
  const el = () => host(), $ = (q) => el().querySelector(q);
  async function call(method, path, body) {
    let r; try { r = await api('/api/v1/tolls' + path, body === undefined ? { method } : { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); } catch (e) { throw new Error(`Casa can't be reached (${e?.message || e}).`); }
    let d = null; try { d = await r.json(); } catch { /* not JSON */ }
    if (!r.ok) throw new Error(d && typeof d.error === 'string' && d.error !== 'not_found' ? d.error : r.status === 404 ? 'Not found.' : `Casa answered with an error (${r.status}).`);
    return d;
  }
  const say = (text, bad = true) => { const n = $('[data-note]'); n.hidden = !text; n.textContent = text; n.className = bad ? 'tlwarn card' : 'tlsub card'; };

  function build() {
    el().innerHTML = `<div class="dhd"><button class="back" data-back type="button">${svg('chevron_left')}<span>More</span></button><h2>Toll route</h2><p>Compare ways by time and tolls, then open one in your map app. <span data-area></span></p></div>
      <p data-fault class="tlwarn card" role="alert" hidden></p>
      <form class="tlcard" autocomplete="off">
        <label><span>From</span><input data-f="from" type="text" placeholder="${HERE}" enterkeyhint="search" autocapitalize="words"></label>
        <label><span>To</span><input data-f="to" type="text" placeholder="Town, street or place" enterkeyhint="search" autocapitalize="words"></label>
        <div data-hits class="tlhits" hidden></div>
        <label><span>Day of the trip</span><input data-day type="date" value="${today()}"></label>
        <button class="tlbtn pri" data-find type="submit">Find routes</button>
      </form>
      <details class="tlcard" data-prefs><summary><b>Preferences</b><span data-sum></span></summary>
        <label class="wide"><span data-hourtext></span><input data-p="hour" type="range" min="0" max="100" step="1" aria-label="What an hour of your time is worth"></label><div class="tlends"><span>Save money</span><span>Save time</span></div>
        <div class="tlseg" role="group" aria-label="How you pay tolls"><button type="button" data-pay="tag">I-PASS / E-ZPass</button><button type="button" data-pay="cash">No tag</button></div>
        <div class="tlgrid">
          <label><span>Most to pay in tolls ($)</span><input data-p="maxToll" inputmode="decimal" placeholder="No limit"></label>
          <label><span>Longest drive (hours)</span><input data-p="maxMinutes" inputmode="decimal" placeholder="No limit"></label>
          <label><span>Miles per gallon</span><input data-p="mpg" inputmode="decimal"></label>
          <label><span>Fuel price ($ a gallon)</span><input data-p="gas" inputmode="decimal"></label>
        </div></details>
      <p data-note role="status" hidden></p>
      <div data-save hidden><button type="button" class="tlbtn" data-savetrip>Save this trip</button></div>
      <div data-results aria-live="polite"></div>
      <section class="tlcard"><h4>Saved trips</h4><div data-saved></div></section>`;
    S.built = true;
  }
  function paintPrefs() {
    const p = S.prefs; if (!p) return; const set = (k, v) => { const i = $(`[data-p="${k}"]`); if (i !== document.activeElement) i.value = v; };
    set('hour', posOf(p.hourValue)); set('maxToll', p.maxToll === null ? '' : tidy(p.maxToll / 100)); set('maxMinutes', p.maxMinutes === null ? '' : tidy(Math.round((p.maxMinutes / 60) * 100) / 100)); set('mpg', tidy(p.mpg)); set('gas', tidy(p.gas));
    $('[data-hourtext]').textContent = `An hour of your time is worth $${Math.round(p.hourValue)}`;
    for (const b of el().querySelectorAll('[data-pay]')) b.setAttribute('aria-pressed', String(b.dataset.pay === p.pay));
    $('[data-sum]').textContent = [`$${Math.round(p.hourValue)} an hour`, p.pay === 'tag' ? 'tag' : 'no tag', p.maxToll === null ? '' : `up to ${money(p.maxToll)}`, p.maxMinutes === null ? '' : `up to ${span(p.maxMinutes)}`].filter(Boolean).join(' · ');
  }
  const paintSaved = () => { $('[data-saved]').innerHTML = savedHtml(S.saved); };
  const paintAnswer = () => { $('[data-results]').innerHTML = resultsHtml(S.answer); $('[data-save]').hidden = !S.answer; };
  const clear = () => { S.seq++; S.answer = null; S.trip = null; paintAnswer(); busy(false); };
  const busy = (on) => { const b = $('[data-find]'); b.disabled = on; b.textContent = on ? 'Finding routes…' : 'Find routes'; };

  /* ---- places */
  function paintHits(text, note = '') {
    const box = $('[data-hits]'); const t = text.trim(); box.hidden = t.length < 2; if (box.hidden) { box.innerHTML = ''; return; }
    box.innerHTML = S.hits.map((h, i) => `<button type="button" data-hit="${i}"><b>${esc(h.name)}</b><span>${esc(h.detail)}${h.streetOnly ? ' · the street, not the house' : ''}</span></button>`).join('')
      + (note ? `<p class="tlsub">${esc(note)}</p>` : '')
      + (/\d/.test(t) && t.length >= 6 ? `<button type="button" data-exact><b>Look up the exact address</b><span>Sends only what you typed to the US Census address service</span></button>` : '');
  }
  async function look(text) {
    const n = ++S.hitSeq; S.hits = []; const c = coords(text); if (c) { S.hits = [{ ...c, detail: 'Coordinates' }]; return paintHits(text); } if (text.trim().length < 2) return paintHits('');
    try { const near = S.from ? [S.from.lat, S.from.lon] : undefined; const d = await call('POST', '/search', { q: text, near }); if (n !== S.hitSeq) return; S.hits = d.hits; paintHits(text, d.hits.length ? '' : 'Nothing found by that name in Illinois, Indiana or Ohio.'); } catch (e) { if (n === S.hitSeq) paintHits(text, e.message); }
  }
  async function exact() {
    const text = $(`[data-f="${S.field}"]`).value, n = ++S.hitSeq; S.hits = []; paintHits(text, 'Looking up the address…');
    try { const d = await call('POST', '/address', { q: text }); if (n !== S.hitSeq) return; S.hits = d.hits; paintHits(text, d.hits.length ? '' : 'The address service does not know that address.'); } catch (e) { if (n === S.hitSeq) paintHits(text, e.message); }
  }
  function choose(field, h) { S[field] = h && { name: h.name, lat: h.lat, lon: h.lon }; $(`[data-f="${field}"]`).value = h ? h.name : ''; S.hitSeq++; S.hits = []; paintHits(''); }

  /* ---- routes */
  async function start() {
    if ($('[data-f="from"]').value.trim()) { if (!S.from) throw new Error('Choose the start from the list.'); return S.from; }
    try { const p = await locate(); return { name: HERE, lat: p.coords.latitude, lon: p.coords.longitude, here: true }; } catch (e) { throw new Error(`Your location is not available (${e?.code === 1 ? 'not allowed' : e?.message || 'no answer'}). Type where you start instead.`); }
  }
  async function find(again = false) {
    const n = ++S.seq, to = again && S.trip ? S.trip.to : S.to; say(''); const day = $('[data-day]').value;
    if (!to) return say('Choose where you are going from the list.'); if (!day) return say('Choose the day of the trip.');
    busy(true);
    try { const from = again && S.trip ? S.trip.from : await start(); const trip = { from, to, day }; const a = await call('POST', '/routes', { ...trip, prefs: S.prefs ?? undefined }); if (n !== S.seq) return; S.trip = trip; S.answer = a; paintAnswer(); if (!again) $('[data-results]').scrollIntoView?.({ behavior: 'smooth', block: 'start' }); } catch (e) { if (n === S.seq) { S.answer = null; paintAnswer(); say(e.message); } } finally { if (n === S.seq) busy(false); }
  }
  /** A changed preference: keep it for next time, and rank the trip on screen again. */
  function prefer(patch) {
    if (!S.prefs) return;
    S.prefs = { ...S.prefs, ...patch }; paintPrefs(); clearTimeout(saving);
    saving = setTimeout(async () => { try { await call('PUT', '/prefs', S.prefs); if (S.trip) await find(true); } catch (e) { say(`Your preferences were not saved. ${e.message}`); } }, 450);
  }
  function readNumber(k, text) {
    const t = text.trim().replace(/^\$/, ''); const v = Number(t); const free = k === 'maxToll' || k === 'maxMinutes'; if (!t && free) return prefer({ [k]: null });
    if (!t || !Number.isFinite(v) || v < 0 || (k === 'maxMinutes' && (v <= 0 || v > 100)) || (k === 'maxToll' && v > 1000) || (k === 'mpg' && (v < 3 || v > 200)) || (k === 'gas' && v > 20)) { say('That number does not look right, so the last one is still used.'); return; }
    say(''); prefer({ [k]: k === 'maxToll' ? Math.round(v * 100) : k === 'maxMinutes' ? Math.round(v * 60) : v });
  }

  async function load() {
    const f = $('[data-fault]');
    try { const d = await call('GET', ''); f.hidden = d.ready; $('[data-area]').textContent = d.area ? `Covers ${d.area}.` : ''; f.textContent = d.ready ? '' : d.reason; $('[data-find]').disabled = !d.ready; S.prefs ??= d.prefs; S.saved = d.saved; paintPrefs(); paintSaved(); } catch (e) { f.hidden = false; f.textContent = e.message; }
  }
  function wire() {
    const h = el();
    h.oninput = (ev) => {
      const f = ev.target.dataset?.f; if (f) { S.field = f; S[f] = null; $('[data-hits]').dataset.for = f; ev.target.closest('label').after($('[data-hits]')); clearTimeout(typing); typing = setTimeout(() => look(ev.target.value), 180); return; }
      if (ev.target.dataset?.p === 'hour') prefer({ hourValue: hourOf(Number(ev.target.value)) });
    };
    h.onchange = (ev) => { const k = ev.target.dataset?.p; if (k && k !== 'hour') readNumber(k, ev.target.value); else if (ev.target.matches?.('[data-day]') && S.trip && ev.target.value) find(true); };
    h.onsubmit = (ev) => { ev.preventDefault(); if (!S.to && S.field === 'to' && S.hits.length === 1) choose('to', S.hits[0]); document.activeElement?.blur?.(); find(); };
    h.onclick = async (ev) => {
      const at = (q) => ev.target.closest(q); let b;
      if (at('[data-back]')) return void history.back();
      if ((b = at('[data-hit]'))) return choose(S.field, S.hits[Number(b.dataset.hit)]);
      if (at('[data-exact]')) return exact();
      if ((b = at('[data-pay]'))) return prefer({ pay: b.dataset.pay });
      if ((b = at('[data-savetrip]')) && S.trip) {
        b.disabled = true; const t = S.trip; try { const d = await call('POST', '/saved', { name: `${t.from.here ? 'To' : `${t.from.name} to`} ${t.to.name}`, from: t.from.here ? null : t.from, to: t.to, prefs: S.prefs }); S.saved = [d.saved, ...S.saved]; paintSaved(); say('Saved.', false); } catch (e) { say(`Not saved. ${e.message}`); } finally { b.disabled = false; } return;
      }
      if ((b = at('[data-del]'))) { const r = S.saved.find((x) => x.id === Number(b.dataset.del)); if (!r || !ask(`Delete "${r.name}"?`)) return; try { await call('DELETE', `/saved/${r.id}`); S.saved = S.saved.filter((x) => x !== r); paintSaved(); } catch (e) { say(`Not deleted. ${e.message}`); } return; }
      if ((b = at('[data-open]'))) { const r = S.saved.find((x) => x.id === Number(b.dataset.open)); if (!r) return; clear(); S.prefs = { ...r.prefs }; paintPrefs(); choose('from', r.from); choose('to', r.to); $('[data-day]').value = today(); el().scrollIntoView?.({ block: 'start' }); await find(); }
    };
  }
  return {
    show() { S.on = true; if (!S.built) { build(); wire(); } load(); },
    hide() { S.on = false; },
  };
}
