/*
 * Map → Place alerts: arrival/departure pushes for saved places.
 *
 * Pure HTML from GET /api/v1/place-alerts (src/place-alerts-routes.ts); the
 * wiring is renderAlerts() in app.js. Everything here is the signed-in
 * person's OWN settings. Every toggle starts off. Your own arrivals are listed
 * last under "You", and are off unless you switch them on here.
 */
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

/**
 * `drives` is GET /api/v1/drive-summaries (or null while loading / an older
 * server): the "push a summary after their drives" switch, which used to sit
 * above the content on the History page (docs/map-review.md A11). It rides in
 * each person's card here, beside the other pushes about them.
 */
function driveRow(drives, p) {
  if (!drives) return '';
  if (drives.error) return `<p class="usrc uerr">Drive summaries: could not load your setting (${esc(drives.error)}).</p>`;
  const row = (drives.people || []).find((x) => x.key === p.key);
  if (!row) return '';
  return `<div class="pa-row sa-row"><label class="pa-tog"><input type="checkbox" data-dsum="${esc(p.key)}"${row.on ? ' checked' : ''}><span>Drive summaries</span></label><s class="pa-sub">distance, time, top speed after each drive</s></div>`;
}

export function alertsHtml(d, note = null, drives = null) {
  const head = `<div class="chead"><button class="back" data-back type="button" aria-label="Back"><svg viewBox="0 0 24 24"><path d="M15 5l-7 7 7 7" fill="none" stroke="currentColor" stroke-width="2"/></svg></button>
    <span class="chead-t"><b>Place alerts</b><s>A notification when someone arrives at or leaves a saved place</s></span></div>`;
  if (!d) return head + '<p class="empty">loading…</p>';
  if (d.error) return head + `<div class="palert bad"><b>Could not load place alerts</b> ${esc(d.error)}</div>`;
  const on = new Map((d.prefs || []).map((p) => [`${p.person}|${p.place_id}`, p]));
  const probs = [];
  if (d.mode === 'dry-run') probs.push('Dry run: casa works out each alert and logs it, but sends nothing.');
  if (d.mode === 'off') probs.push('Place alerts are switched off on the server.');
  if (!d.devices) probs.push('This account has no phone registered for notifications. Open casa on your iPhone and allow notifications.');
  if (d.status?.error) probs.push(`Last delivery failed (${new Date(d.status.at).toLocaleString()}): ${d.status.error}`);
  const others = (d.people || []).filter((p) => !p.self);
  const me = (d.people || []).filter((p) => p.self);
  const person = (p) => `<section class="ucard palerts"><h3><b>${esc(p.self ? 'You' : p.name)}</b>${p.self ? '<s>only if you want your own arrivals too</s>' : ''}</h3>
    ${(d.places || []).length ? (d.places || []).map((q) => {
      const pr = on.get(`${p.key}|${q.id}`) || { arrive: false, leave: false };
      const box = (kind, label) => `<label class="pa-tog"><input type="checkbox" data-palert="${esc(p.key)}" data-place="${esc(q.id)}" data-kind="${kind}"${pr[kind] ? ' checked' : ''}><span>${label}</span></label>`;
      return `<div class="pa-row"><span class="pa-name">${esc(q.name)}</span>${box('arrive', 'Arrives')}${box('leave', 'Leaves')}</div>`;
    }).join('') : '<p class="usrc">No saved places yet. Add one on the Map.</p>'}
    ${driveRow(drives, p)}
  </section>`;
  const q = d.quiet;
  return `${head}
    ${probs.map((t) => `<div class="palert bad">${esc(t)}</div>`).join('')}
    ${note ? `<p class="usrc ${note.ok ? '' : 'uerr'}">${esc(note.text)}</p>` : ''}
    ${others.map(person).join('')}
    ${me.map(person).join('')}
    <section class="ucard palerts"><button class="pa-row sa-link" data-fun-link type="button"><span class="pa-name">Fun</span><s>Status, streaks, week in review, homecoming cheers</s><i aria-hidden="true">›</i></button></section>
    <section class="ucard palerts"><button class="pa-row sa-link" data-smart type="button"><span class="pa-name">Smart alerts</span><s>Arriving soon, hasn’t left, somewhere new, phone gone quiet, late</s><i aria-hidden="true">›</i></button></section>
    <section class="ucard palerts"><h3><b>Quiet hours</b><s>${q ? `on, ${esc(q.start)} to ${esc(q.end)}` : 'off'}</s></h3>
      <form class="cform" data-form="pquiet">
        <label>From<input name="start" type="time" value="${esc(q?.start || '22:00')}"></label>
        <label>To<input name="end" type="time" value="${esc(q?.end || '07:00')}"></label>
        <button class="cnew" type="submit">${q ? 'Save' : 'Turn on'}</button>
        ${q ? '<button class="cnew" type="button" data-pquiet-off>Turn off</button>' : ''}
      </form>
      <p class="usrc">No place alerts reach you between these times. They are not saved up for later.</p>
    </section>
    <section class="ucard palerts"><h3><b>Test</b></h3>
      <button class="cnew" type="button" data-ptest>Send a test notification to my phone</button>
      <p class="usrc">An alert needs the person to stay a few minutes before it is sent, so a drive past is ignored. Alerts never include a location, only the person and the place.</p>
    </section>`;
}
