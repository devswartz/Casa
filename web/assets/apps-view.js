/*
 * Apps: dashboards for the things I run that are not the house.
 *
 * Deliberately the same components as Lab — the same stat tiles, charts and
 * row lists — because they are the same kind of page. What changes is the
 * accent and the fact that each card is a product, not a subsystem.
 */
import { svg } from './icons.js?v=129';
import { chartBox, detailHead, esc, rowsHtml, sparkline, statsHtml } from './parts.js?v=129';

function appCard(a) {
  return `<button class="acard ${a.state || 'ok'}" data-app="${esc(a.key)}" type="button">
    <span class="ahd">${svg(a.icon)}<em>${esc(a.name)}</em><i class="pdot"></i></span>
    <span class="pval">${esc(a.value)}${a.unit ? `<u>${esc(a.unit)}</u>` : ''}</span>
    ${a.sub ? `<span class="psub">${esc(a.sub)}</span>` : ''}
    ${a.spark ? `<span class="pspark">${sparkline(a.spark, a.state)}</span>` : ''}
  </button>`;
}

export function appsHtml(apps, at) {
  if (!apps.length) {
    return '<p class="empty">No apps to show here yet.</p>';
  }
  const bad = apps.filter((a) => a.state === 'bad');
  const warn = apps.filter((a) => a.state === 'warn');
  const head = bad.length ? ['bad', `${bad.map((a) => a.name).join(', ')} is down`]
    : warn.length ? ['warn', `${warn.map((a) => a.name).join(', ')} needs a look`]
    : ['ok', apps.length === 1 ? 'Notivelo is healthy' : 'Everything is serving'];
  const when = at ? new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
  return `<div class="labhd ${head[0]}"><i></i><b>${esc(head[1])}</b><s>${esc(when)}</s></div>
    <div class="agrid">${apps.map(appCard).join('')}</div>`;
}

export function appDetailHtml(d) {
  if (d.notivelo) return notiveloHtml(d);
  return detailHead(d.title, d.subtitle, 'More')
    + statsHtml(d.stats)
    + d.charts.map(chartBox).join('')
    + rowsHtml(d.rows)
    + (d.note ? `<p class="note">${esc(d.note)}</p>` : '');
}

/* ------------------------------------------------------------- Notivelo ---
 *
 * People first, then whether it is up, then whether it has room. The
 * per-environment rows and the deeper metrics are the same tiles, charts and
 * rows as before, folded into a <details> that the SERVER opens when a fault
 * lives in there — the browser only draws what it is told.
 *
 * A block whose source did not answer draws as an error with the reason. It
 * never draws zeros: "0 active" from a dead exporter is a confident wrong
 * number, and this page exists to be believed.
 */

const sec = (title, sub, body, cls = '') => `<section class="nsec ${cls}">
    <h3>${esc(title)}${sub ? `<s>${esc(sub)}</s>` : ''}</h3>${body}</section>`;

const unavailable = (what, why) => `<div class="nerr bad"><i></i><span><b>${esc(what)} unavailable</b>
    <s>${esc(why)}</s></span></div>`;

function faultsHtml(faults) {
  if (!faults.length) return '';
  return `<ul class="nfaults">${faults.map((f) => `<li class="${f.state}"><i></i><span>${esc(f.text)}</span></li>`)
    .join('')}</ul>`;
}

/** A row of small squares, one per day; darker = more activity. */
function stripHtml(counts, dayKeys, unit) {
  if (!counts) return '';
  const max = Math.max(1, ...counts);
  return `<span class="nstrip" aria-hidden="true">${counts.map((n, i) => {
    const a = n ? 0.28 + 0.72 * (n / max) : 0;
    return `<i${n ? ` style="--k:${a.toFixed(2)}"` : ''} title="${esc(dayKeys?.[i] || '')}: ${n} ${unit}${n === 1 ? '' : 's'}"></i>`;
  }).join('')}</span>`;
}

const WHEN = { today: 'Active today', week: 'This week', month: 'This month', older: 'Earlier', never: 'Never edited' };
const WHEN_SEEN = { ...WHEN, never: 'Not seen yet' };

const plural = (n, one, many = `${one}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

/** The total number of notes, with its 30-day shape beside it. */
function notesHtml(n) {
  if (!n) return '';
  if (n.total == null) {
    return `<div class="nerr warn"><i></i><span><b>Note count unavailable</b>
      <s>The exporter did not report how many notes there are.</s></span></div>`;
  }
  const d = n.delta;
  const trend = d == null ? '' : d === 0 ? 'no change in 30 days'
    : `${d > 0 ? '+' : '−'}${Math.abs(d).toLocaleString('en-US')} in 30 days`;
  const sub = [trend, n.trashed != null ? `${n.trashed.toLocaleString('en-US')} in the trash` : '']
    .filter(Boolean).join(' · ');
  return `<div class="nnotes"><span class="nnl"><em>Notes</em>
      <b>${n.total.toLocaleString('en-US')}</b>${sub ? `<s>${esc(sub)}</s>` : ''}</span>
    ${n.spark ? `<span class="nnspark">${sparkline(n.spark, 'ok')}</span>` : ''}</div>`;
}

/** One person's notes: a thin bar scaled to the busiest person, the count, and open tasks. */
function personNotes(p) {
  const tasks = p.tasks == null ? '' : ` · ${plural(p.tasks, 'open task')}`;
  const bar = p.notes == null ? '' : `<span class="track"><i style="width:${Math.max(1, Math.min(100, p.notesPct || 0)).toFixed(1)}%"></i></span>`;
  return `<span class="npn${p.notes == null ? ' none' : ''}"><s><b>${p.notes == null ? '—' : p.notes.toLocaleString('en-US')}</b> ${
    p.notes === 1 ? 'note' : 'notes'}${esc(tasks)}</s>${bar}</span>`;
}

function peopleHtml(u) {
  const seen = u.basis === 'seen';
  const when = seen ? WHEN_SEEN : WHEN;
  if (!u.people.length) return '<p class="nempty">No accounts yet.</p>';
  let last = null;
  const items = u.people.map((p) => {
    const head = p.when !== last ? `<li class="head">${esc(when[p.when] || '')}</li>` : '';
    last = p.when;
    return `${head}<li class="nperson ${p.state}">
      <span class="rn"><b>${esc(p.name)}${p.isNew ? '<em class="nnew">new</em>' : ''}</b>
        ${p.sub ? `<s>${esc(p.sub)}</s>` : ''}${u.notes?.perPerson ? personNotes(p) : ''}</span>
      <span class="nright"><span class="rv">${esc(p.last)}</span>${stripHtml(p.days, u.days, seen ? 'visit' : 'edit')}</span>
    </li>`;
  }).join('');
  return `<ul class="rows npeople">${items}</ul>`;
}

const DOW = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const HOUR = (h) => (h === 0 ? '12a' : h < 12 ? `${h}a` : h === 12 ? '12p' : `${h - 12}p`);

/** When people use it: weekday × hour, one hue, light to dark. */
function heatHtml(heat) {
  const max = Math.max(1, ...heat.flat());
  const rows = heat.map((row, d) => `<span class="nhrow"><em>${DOW[d]}</em>${row.map((n, h) => {
    const a = n ? 0.22 + 0.78 * (n / max) : 0;
    return `<i${n ? ` style="--k:${a.toFixed(2)}"` : ''} title="${DOW[d]} ${HOUR(h)}: ${n}"></i>`;
  }).join('')}</span>`).join('');
  const axis = `<span class="nhaxis"><em></em>${[0, 6, 12, 18].map((h) =>
    `<s style="grid-column:${h + 2}">${HOUR(h)}</s>`).join('')}</span>`;
  return `<div class="nheat">${rows}${axis}</div>`;
}

function usersHtml(u) {
  if (u.error) return sec('People', null, unavailable('User data', u.error));
  const a = u.active;
  const stats = statsHtml([
    { label: 'Today', value: String(a.day), sub: 'active' },
    { label: '7 days', value: String(a.week), sub: 'active' },
    { label: '30 days', value: String(a.month), sub: 'active' },
    { label: 'Accounts', value: String(u.total),
      sub: u.signups.week ? `${u.signups.week} new this week`
        : u.signups.month ? `${u.signups.month} new this month` : 'none new this month' },
  ]);
  const notes = notesHtml(u.notes)
    + (u.notes?.error ? `<div class="nerr warn"><i></i><span><b>Per-person notes unavailable</b><s>${esc(u.notes.error)}</s></span></div>` : '');
  const hist = u.historyError
    ? `<div class="nerr warn"><i></i><span><b>Activity history unavailable</b><s>${esc(u.historyError)}</s></span></div>`
    : u.heat
      ? `<figure class="chart nheatbox"><figcaption>${u.basis === 'seen' ? 'When people use it' : 'When people edit'}<b><i>last 30 days${
        u.historySince ? `, since ${esc(u.historySince)}` : ''}</i></b></figcaption>${heatHtml(u.heat)}</figure>`
      : '';
  const stale = u.staleNote
    ? `<div class="nerr warn"><i></i><span><b>Data may be out of date</b><s>${esc(u.staleNote)}</s></span></div>` : '';
  const note = stale + (u.seenNote ? `<p class="nnote">${esc(u.seenNote)}</p>` : '');
  // Reviewer accounts are left out server-side; this line keeps that visible.
  const excluded = u.excludedNote ? `<p class="nnote nexcl">${esc(u.excludedNote)}</p>` : '';
  return sec('People', u.basis === 'seen' ? 'active = opened the app' : 'active = created or edited something',
    stats + notes + note + peopleHtml(u) + excluded + hist);
}

const CAUSE = {
  tunnel: ['Tunnel or internet', 'app stayed up'],
  app: ['App down', 'health check failed too'],
  unknown: ['Cause unknown', 'no app health data'],
};

/** Outages people would have hit, newest first. Same 5-minute buckets as the strip. */
function outagesHtml(up) {
  const list = up.outages || [];
  const blips = up.blips ? ` · ${up.blips} brief blip${up.blips === 1 ? '' : 's'} not listed` : '';
  const head = `<li class="head">Outages${up.outagesSince ? ` since ${esc(up.outagesSince)}` : ''}${esc(blips)}</li>`;
  const cause = up.outageCauseError
    ? `<div class="nerr warn"><i></i><span><b>App-or-tunnel split unavailable</b><s>${esc(up.outageCauseError)}</s></span></div>`
    : '';
  if (!list.length) {
    return `${cause}<ul class="rows nouts">${head}<li class="nout ok"><span class="rn"><b>No outages since ${
      esc(up.outagesSince || 'records began')}</b></span></li></ul>`;
  }
  const items = list.map((o) => {
    const [what, why] = CAUSE[o.cause] || CAUSE.unknown;
    return `<li class="nout ${o.cause === 'app' || o.ongoing ? 'bad' : 'warn'}">
      <span class="rn"><b>${esc(o.when)}${o.ongoing ? '<em class="nnew">now</em>' : ''}</b>
        <s>${esc(what)} — ${esc(why)}</s></span>
      <span class="rv">${esc(o.duration)}${o.span ? `<s>${esc(o.span)}</s>` : ''}</span></li>`;
  }).join('');
  const more = up.outagesMore ? `<li class="nout more"><span class="rn"><s>${up.outagesMore} earlier outage${
    up.outagesMore === 1 ? '' : 's'} not shown</s></span></li>` : '';
  return `${cause}<ul class="rows nouts">${head}${items}${more}</ul>`;
}

function uptimeHtml(up) {
  if (up.error) return sec('Uptime', null, unavailable('Uptime', up.error));
  const stats = statsHtml(up.windows.map((w) => ({
    label: w.label, value: w.pct == null ? '—' : w.pct, unit: w.pct == null ? '' : '%',
    sub: [w.down, w.partial].filter(Boolean).join(' · '), state: w.state,
  })));
  const strip = `<div class="nupstrip" aria-label="Daily availability, last 30 days">${up.strip.map((s) =>
    `<i class="${s.state}" title="${esc(s.day)}: ${s.pct == null ? 'no data' : (s.pct * 100).toFixed(2) + '%'}"></i>`)
    .join('')}</div><span class="naxis"><em>30 days ago</em><em>today</em></span>`;
  const now = up.up
    ? '<span class="nnow ok"><i></i>Up now</span>'
    : '<span class="nnow bad"><i></i>Down now</span>';
  return sec('Uptime', 'production, from the internet',
    `<div class="nupbox">${now}${up.lastOutage ? `<s>${esc(up.lastOutage)}</s>` : '<s>No outage in 30 days</s>'}</div>`
      + stats + strip + outagesHtml(up));
}

function capacityHtml(c) {
  if (c.error) return sec('Capacity', null, unavailable('Capacity', c.error));
  return sec('Capacity', 'CT115', `<div class="nmeters">${c.meters.map((m) => `<div class="nmeter ${m.state}">
      <span class="nmh"><em>${esc(m.label)}</em><b>${esc(m.value)}</b></span>
      <span class="track"><i style="width:${Math.max(1, Math.min(100, m.pct)).toFixed(1)}%"></i></span>
      <s>${esc(m.sub)}</s>${m.hint ? `<s>${esc(m.hint)}</s>` : ''}</div>`).join('')}</div>`);
}

const MB = (v) => (v >= 1e9 ? `${(v / 1e9).toFixed(2)} GB` : v >= 1e6 ? `${(v / 1e6).toFixed(1)} MB`
  : v >= 1e3 ? `${Math.round(v / 1e3)} kB` : `${Math.round(v)} B`);
const GIB = (v) => `${(v / 1024 ** 3).toFixed(1)} GiB`;

/** Where Notivelo's own space goes: one proportional bar, then a row per part. */
function storageHtml(st) {
  if (!st) return '';
  const known = st.parts.filter((p) => p.bytes != null && p.share != null);
  const bar = known.length
    ? `<span class="nsbar" role="img" aria-label="${esc(known.map((p) => `${p.label} ${Math.round(p.share)}%`).join(', '))}">${
      known.map((p) => `<i class="${p.key}" style="flex-grow:${Math.max(p.share, 1.5).toFixed(2)}"></i>`).join('')}</span>`
    : '';
  const rows = st.parts.map((p) => `<li class="nspart">
      <i class="nsdot ${p.key}"></i>
      <span class="rn"><b>${esc(p.label)}</b><s>${esc(p.sub)}</s>${p.growth ? `<s class="ngrow">${esc(p.growth)}</s>` : ''}</span>
      <span class="rv">${p.bytes == null ? '—' : esc(MB(p.bytes))}<s>${p.share == null ? 'no figure' : `${p.share < 1 ? '<1' : Math.round(p.share)}%`}</s></span>
    </li>`).join('');
  const sys = (st.system ?? []).map((r) => `<li class="nspart${r.error ? ' nserr' : ''}">
      <i class="nsdot ${r.key}"></i>
      <span class="rn"><b>${esc(r.label)}</b><s>${esc(r.sub)}</s></span>
      <span class="rv">${r.bytes == null ? 'unavailable' : esc(GIB(r.bytes))}</span>
    </li>`).join('');
  const sysHtml = sys ? `<p class="nnote nsys"><b>On the server disk</b></p><ul class="nsparts">${sys}</ul>` : '';
  const per = st.perUser
    ? `<p class="nnote nper"><b>About ${esc(MB(st.perUser.bytes))} per active person</b> — database plus uploads, divided by the ${
      st.perUser.users} people active in 30 days. An average, and it includes the reviewer accounts' content.</p>`
    : '<p class="nnote nper"><b>Per person: —</b> needs both the database and uploads sizes and at least one active person.</p>';
  const server = st.server
    ? `<p class="nnote">Server disk, a separate pool: ${GIB(st.server.used)} of ${GIB(st.server.size)} used, mostly the system and program images; it does not grow with users.</p>` : '';
  const partial = st.partial ? '<p class="nnote">A part has no figure from the exporter, so the shares are of what is known.</p>' : '';
  return sec('Storage', 'where the space goes',
    `<div class="nspace">${st.total != null ? `<div class="nstot"><b>${esc(MB(st.total))}</b><s>Notivelo's own footprint</s></div>` : ''}${bar}
      <ul class="nsparts">${rows}</ul>${sysHtml}</div>${per}${partial}<p class="nnote">${esc(st.hint)}</p>${server}`);
}

function notiveloHtml(d) {
  const v = d.notivelo;
  const detailFaults = v.faults.filter((f) => f.detail);
  const more = `<details class="nmore"${v.open ? ' open' : ''}>
    <summary><span><b>Environments and deeper metrics</b><s>${esc(detailFaults.length
      ? `Opened: ${detailFaults.map((f) => f.text).join(' · ')}`
      : 'Staging, containers, requests, storage, backups — all quiet')}</s></span>${svg('chevron_right')}</summary>
    ${statsHtml(d.stats)}${d.charts.map(chartBox).join('')}${rowsHtml(d.rows)}
  </details>`;
  return `<div class="nv">${detailHead(d.title, d.subtitle, 'More')}
    ${faultsHtml(v.faults)}
    ${usersHtml(v.users)}
    ${uptimeHtml(v.uptime)}
    ${capacityHtml(v.capacity)}
    ${storageHtml(v.storage)}
    ${more}
    ${d.note ? `<p class="note">${esc(d.note)}</p>` : ''}</div>`;
}
