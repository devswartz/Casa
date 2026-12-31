/*
 * Map → Place alerts → Smart alerts: arriving soon, hasn't left, somewhere
 * new, phone gone quiet (and back online), and late.
 *
 * Pure HTML from GET /api/v1/smart-alerts (src/smart-alerts-routes.ts) plus
 * its own wiring, mountSmart(), so app.js needs only a route and one call.
 * Everything here is the signed-in person's OWN settings. Every switch
 * starts off. A change is written at once and the page repaints from the
 * server's answer, so it never shows a setting the server did not store.
 */
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

const clock = (hm) => {
  const [h, m] = String(hm).split(':').map(Number);
  return `${h % 12 === 0 ? 12 : h % 12}${m ? `:${String(m).padStart(2, '0')}` : ''} ${h < 12 ? 'AM' : 'PM'}`;
};
/** The words for each option value the server offers. */
export const OPT_LABEL = {
  eta: (v) => `${v} min away`,
  not_left: (v) => (v[0] === 't' ? `after ${clock(v.slice(1))}` : `after ${v.slice(1)} h there`),
  new_place: (v) => `not visited in ${v} days`,
  quiet: (v) => (v === '60' ? 'quiet 1 hour' : `quiet ${Number(v) / 60} hours`),
  low_batt: (v) => `at ${v}% or less`,
};

export function smartHtml(d, note = null) {
  const head = `<div class="chead"><button class="back" data-back type="button" aria-label="Back"><svg viewBox="0 0 24 24"><path d="M15 5l-7 7 7 7" fill="none" stroke="currentColor" stroke-width="2"/></svg></button>
    <span class="chead-t"><b>Smart alerts</b><s>A heads-up when someone is nearly there, or when something looks unusual</s></span></div>`;
  if (!d) return head + '<p class="empty">loading…</p>';
  if (d.error) return head + `<div class="palert bad"><b>Could not load smart alerts</b> ${esc(d.error)}</div>`;
  const on = new Set((d.on || []).map((r) => `${r.person}|${r.kind}|${r.place_id ?? ''}`));
  const probs = [];
  if (d.mode === 'dry-run') probs.push('Dry run: casa works out each alert and logs it, but sends nothing.');
  if (d.mode === 'off') probs.push('Alerts are switched off on the server.');
  if (!d.devices) probs.push('This account has no phone registered for notifications. Open casa on your iPhone and allow notifications.');
  const optOf = (person, kind) => d.opts?.[person]?.[kind] ?? d.options?.[kind]?.dflt ?? '';
  const box = (person, kind, place, label) => `<label class="pa-tog"><input type="checkbox" data-sa="${esc(person)}" data-kind="${kind}"${place ? ` data-place="${esc(place)}"` : ''}${on.has(`${person}|${kind}|${place ?? ''}`) ? ' checked' : ''}><span>${label}</span></label>`;
  const select = (person, kind, label) => `<label class="sa-opt"><span>${label}</span><select data-sopt="${kind}" data-sa="${esc(person)}">${(d.options?.[kind]?.values || [])
    .map((v) => `<option value="${esc(v)}"${v === optOf(person, kind) ? ' selected' : ''}>${esc(OPT_LABEL[kind](v))}</option>`).join('')}</select></label>`;
  const homeName = (d.places || []).find((q) => q.id === d.home)?.name || 'Home';
  /* A chip per place rather than a row per place (docs/map-review.md §4.7):
     a person × place × kind matrix was ~7,100 px tall on a phone and cut
     place names short. Same switches, same data attributes. */
  const chip = (person, kind, q) => `<label class="sa-chip"><input type="checkbox" data-sa="${esc(person)}" data-kind="${kind}" data-place="${esc(q.id)}"${on.has(`${person}|${kind}|${q.id}`) ? ' checked' : ''}><span>${esc(q.name)}</span></label>`;
  const count = (k) => (d.on || []).filter((r) => r.person === k).length;
  /* One card per person, folded: the first person who is not you starts
     open — the one this page is mostly about — and the rest show a count. */
  const firstOther = (d.people || []).find((p) => !p.self);
  const person = (p) => {
    const k = p.key;
    const n = count(k);
    const places = d.places || [];
    const open = firstOther && p.key === firstOther.key;
    return `<details class="ucard palerts sa-card"${open ? ' open' : ''}><summary><b>${esc(p.self ? 'You' : p.name)}</b><s>${n ? `${n} on` : 'all off'}${p.self ? ' · only if you want these about yourself' : ''}</s></summary>
      ${places.length ? `<div class="sa-kind"><span class="sa-k">Nearly there<s>tell me ${select(k, 'eta', '')}</s></span>
        <div class="sa-chips">${places.map((q) => chip(k, 'eta', q)).join('')}</div></div>
      <div class="sa-kind"><span class="sa-k">Hasn’t left<s>tell me ${select(k, 'not_left', '')}</s></span>
        <div class="sa-chips">${places.map((q) => chip(k, 'not_left', q)).join('')}</div></div>`
        : '<p class="usrc">No saved places yet. Add one on the Map.</p>'}
      <div class="pa-row sa-row">${box(k, 'new_place', null, 'Somewhere new')}${select(k, 'new_place', '')}</div>
      ${d.offline && k in d.offline ? `<div class="pa-row sa-row"><label class="pa-tog"><input type="checkbox" data-sa="${esc(k)}" data-kind="offline"${d.offline[k] ? ' checked' : ''}><span>Phone offline</span></label></div>` : ''}
      ${d.options?.quiet ? `<div class="pa-row sa-row">${box(k, 'quiet', null, 'Phone gone quiet')}${select(k, 'quiet', '')}</div>` : ''}
      <div class="pa-row sa-row">${box(k, 'late', null, `Not at ${esc(homeName)} by`)}<label class="sa-opt"><span></span><input type="time" data-sopt="late" data-sa="${esc(k)}" value="${esc(optOf(k, 'late') || '22:00')}" aria-label="Not home by"></label></div>
      <div class="pa-row sa-row">${box(k, 'low_batt', null, p.pet ? 'Collar battery low' : 'Battery low')}${select(k, 'low_batt', '')}</div>
      ${p.pet ? `<div class="pa-row sa-row">${box(k, 'pet_left', null, `Left ${esc(homeName)}`)}</div>
      <div class="pa-row sa-row">${box(k, 'pet_alone_out', null, `Left ${esc(homeName)} without Devon or Vida`)}</div>` : ''}
    </details>`;
  };
  const others = (d.people || []).filter((p) => !p.self);
  const me = (d.people || []).filter((p) => p.self);
  const q = d.quiet;
  return `${head}
    ${probs.map((t) => `<div class="palert bad">${esc(t)}</div>`).join('')}
    ${note ? `<p class="usrc ${note.ok ? '' : 'uerr'}">${esc(note.text)}</p>` : ''}
    ${others.map(person).join('')}
    ${me.map(person).join('')}
    <section class="ucard palerts"><h3><b>How these work</b></h3>
      <p class="usrc"><b>Soon</b> is a rough estimate from distance and recent speed, sent once per trip, only while they are clearly driving toward the place.
      <b>Hasn’t left</b> is sent once a day (or once a stay). <b>Somewhere new</b> means stopped 15+ minutes somewhere not visited in the chosen days, and names only the nearest saved place.
      ${d.offline ? '<b>Phone offline</b> (on unless you turn it off) is sent once when Casa has heard nothing from their phone for 12 hours, or when location was turned off; you hear again when it is back.' : ''}
      ${d.options?.quiet ? '<b>Phone gone quiet</b> means no location update while they were on the move or away from a saved place; you hear again when it is back.' : ''}
      <b>Not home by</b> is sent once that evening. <b>Battery low</b> is sent once per discharge cycle, on a fresh reading and only when not charging; if it comes during quiet hours you hear when they end.
      <b>Left Home</b> and <b>without Devon or Vida</b> (Miley only) need a fresh collar and, for the second, fresh phones: if either is old you hear “can’t tell” rather than a guess.</p>
      <p class="usrc">Nothing is sent from old or fuzzy location data, or while someone has paused sharing. Quiet hours from Place alerts apply${q ? ` (${esc(q.start)} to ${esc(q.end)})` : ' (off now)'}.</p>
    </section>`;
}

/**
 * Wire the screen into `el`. `ctx`: { api, apiJson, back(), current() } from
 * app.js. Returns a promise that settles once the first load has painted.
 */
export function mountSmart(el, ctx, state = mountSmart.state) {
  const paint = () => { el.innerHTML = smartHtml(state.data, state.note); };
  const put = async (body) => {
    const r = await ctx.api('/api/v1/smart-alerts', { method: 'PUT', body: JSON.stringify(body) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) { state.note = { ok: false, text: d.error || `HTTP ${r.status}` }; paint(); return; }
    state.data = d; state.note = null; paint();
  };
  el.onclick = (ev) => { if (ev.target.closest('[data-back]')) ctx.back(); };
  el.onchange = (ev) => {
    const t = ev.target;
    if (t.matches('input[type="checkbox"][data-sa]')) {
      void put({ person: t.dataset.sa, kind: t.dataset.kind, place_id: t.dataset.place, on: t.checked });
    } else if (t.matches('[data-sopt]') && t.value) {
      void put({ person: t.dataset.sa, kind: t.dataset.sopt, opt: t.value });
    }
  };
  paint();
  return ctx.apiJson('/api/v1/smart-alerts')
    .then((d) => { state.data = d; }, (err) => { state.data = { error: err.message }; })
    .then(() => { if (ctx.current()) paint(); });
}
mountSmart.state = { data: null, note: null };
