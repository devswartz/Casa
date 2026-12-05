/*
 * "Find Miley now" on a pet's card (src/pet-find.ts): live tracking for a few
 * minutes, buzzer, light. A self-contained module so map-view.js needs three
 * one-line hooks (create, html, click) plus setMap().
 *
 *  - Everything shown is the SERVER's answer (GET /api/v1/pets/:key/find). A
 *    button that fails says "Couldn't start live mode: <reason>" in the card
 *    and stays visible until the next try. A server without the Tractive
 *    entities says so ("not set up on this server"), never a dead button.
 *  - While anything is on, the status is re-read every 3 s and the live
 *    points are drawn as a trail on the map as they arrive.
 */
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const POLL_MS = 3000;

export const left = (untilMs, now) => {
  const s = Math.max(0, Math.round((untilMs - now) / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

/**
 * "Thu 2:47 PM", or just "2:47 PM" when it is today: when the collar itself
 * last spoke. The day is always said for an older time, a silence can be days.
 */
export function collarSince(ms, now = Date.now()) {
  const d = new Date(Number(ms));
  const clock = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return d.toDateString() === new Date(now).toDateString()
    ? clock : `${d.toLocaleDateString([], { weekday: 'short' })} ${clock}`;
}

/** The plain-words line for a collar that has gone quiet, or '' when it is reporting. */
export function collarLine(name, c, now = Date.now()) {
  if (!c || c.state === 'ok') return '';
  const first = String(name || 'her').split(/\s+/)[0];
  return c.report_ms == null
    ? `${first}’s collar has not reported yet`
    : `${first}’s collar hasn’t reported since ${collarSince(c.report_ms, now)}`;
}

/** Not a fault: at Home the collar saves power and Tractive switches live mode and the buzzer off. */
export function savingLine(name, st) {
  if (!st?.collar?.power_saving) return '';
  const first = String(name || 'her').split(/\s+/)[0];
  return `${first} is at Home and her collar is saving power, so live mode and the buzzer aren’t available until she leaves Home`;
}

/** Battery % and the collar's own last update, e.g. "Battery 44% · last update Thu 2:47 PM". */
export function collarFacts(c, now = Date.now()) {
  if (!c) return '';
  const bits = [];
  if (c.battery != null) bits.push(`Battery ${c.battery}%${c.charging ? ' (charging)' : ''}`);
  if (c.report_ms != null) bits.push(`last update ${collarSince(c.report_ms, now)}`);
  return bits.join(' · ');
}

/** The card's markup for one status. Pure, so it is testable in node. */
export function findHtml(name, st, err, busy, now = Date.now()) {
  if (!st) return '';
  const first = String(name || 'her').split(/\s+/)[0];
  if (!st.configured) {
    return `<p class="usrc" data-find-box>Find ${esc(first)} is not set up on this server${st.missing?.length ? ` (${esc(st.missing[0])} is not set)` : ''}.</p>`;
  }
  const saving = savingLine(name, st);
  const pill = (thing, label, on, until, cls = '') => on
    ? `<button class="map-pill" data-find="off:${thing}" type="button">${label} · ${left(until, now)} · Stop</button>`
    : `<button class="map-pill ${cls}" data-find="on:${thing}" type="button"${busy || saving ? ' disabled' : ''}>${label}</button>`;
  const bits = [pill('live', `Find ${esc(first)} now`, st.live.on, st.live.until_ms)];
  if (st.can.buzzer) bits.push(pill('buzzer', 'Buzzer', st.buzzer.on, st.buzzer.until_ms, 'quiet'));
  if (st.can.led) bits.push(pill('led', 'Light', st.led.on, st.led.until_ms, 'quiet'));
  const notes = [];
  if (saving) notes.push(`<p class="usrc">${esc(saving)}</p>`);
  const quiet = collarLine(name, st.collar, now);
  if (quiet) notes.push(`<p class="map-fail">${esc(quiet)}</p>`);
  const facts = collarFacts(st.collar, now);
  if (facts) notes.push(`<p class="usrc">${esc(facts)}</p>`);
  if (err) notes.push(`<p class="map-fail">${esc(err)}</p>`);
  for (const k of ['live', 'buzzer', 'led']) {
    if (st[k].off_error) notes.push(`<p class="map-fail">Couldn’t turn off ${k === 'live' ? 'live mode' : k}: ${esc(st[k].off_error)}. Casa keeps trying.</p>`);
  }
  if (st.live.on) {
    notes.push(`<p class="usrc">${st.live.entity === 'on' ? 'Live: new points every few seconds.' : 'Asked the collar; waiting for it to switch to live.'}${st.last_point_ms ? ` Last point ${Math.max(0, Math.round((now - st.last_point_ms) / 1000))} s ago.` : ''}</p>`);
  }
  return `<span class="map-rowact" data-find-box style="grid-column:auto;margin:0 2px 12px">${bits.join('')}</span>${notes.join('')}`;
}

/** deps: { api, apiJson, paint }. Returns the hooks map-view.js calls. */
export function createFind({ api, apiJson, paint }) {
  const S = { key: null, st: null, err: null, busy: false, timer: null, map: null, L: null, layer: null, loading: false };
  const url = (k) => `/api/v1/pets/${encodeURIComponent(k)}/find`;

  const anyOn = () => !!S.st && (S.st.live?.on || S.st.buzzer?.on || S.st.led?.on);
  const drawTrail = () => {
    if (!S.map || !S.L) return;
    if (S.layer) { S.layer.remove(); S.layer = null; }
    const pts = S.st?.live?.on ? (S.st.points || []).map((p) => [p.lat, p.lon]) : [];
    if (pts.length < 2) return;
    S.layer = S.L.polyline(pts, { color: '#ff9f0a', weight: 4, opacity: 0.9, dashArray: '2 6', lineCap: 'round' }).addTo(S.map);
  };
  const stopPoll = () => { if (S.timer) clearInterval(S.timer); S.timer = null; };
  const load = async (k) => {
    try {
      S.st = await apiJson(url(k));
      S.key = k;
    } catch (e) {
      S.st = /→ 404/.test(String(e.message)) ? { hidden: true } : S.st;
    }
    drawTrail();
    if (anyOn() && !S.timer) S.timer = setInterval(() => { void load(k).then(paint); }, POLL_MS);
    if (!anyOn()) stopPoll();
  };

  return {
    /** The card's block for `p` ('' for people, for pets this server hides, and until the first answer). */
    html(p) {
      if (!p || p.kind !== 'tracker') return '';
      if (S.key !== p.key && !S.loading) { S.loading = true; load(p.key).then(() => { S.loading = false; paint(); }); return ''; }
      if (S.st?.hidden) return '';
      return findHtml(p.name, S.st, S.err, S.busy);
    },
    /** True when the click was ours. */
    click(ev) {
      const b = ev.target.closest('[data-find]');
      if (!b || !S.key) return false;
      const [act, thing] = b.dataset.find.split(':');
      S.busy = true; S.err = null; paint();
      void (async () => {
        try {
          const r = await api(url(S.key), { method: 'POST', body: JSON.stringify({ thing, on: act === 'on' }) });
          const d = await r.json().catch(() => ({}));
          if (!r.ok) { S.err = d.error || `HTTP ${r.status}`; if (d.status) S.st = d.status; } else S.st = d;
        } catch (e) { S.err = `${act === 'on' ? 'Couldn’t start' : 'Couldn’t stop'} ${thing === 'live' ? 'live mode' : thing}: ${e.message}`; }
        S.busy = false;
        await load(S.key);
        drawTrail();
        paint();
      })();
      return true;
    },
    /** After Leaflet exists: where the live trail is drawn. */
    setMap(L, map) { S.L = L; S.map = map; drawTrail(); },
    stop: stopPoll,
  };
}
