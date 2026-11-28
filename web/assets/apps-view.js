/*
 * Apps: dashboards for the things I run that are not the house.
 *
 * Deliberately the same components as Lab — the same stat tiles, charts and
 * row lists — because they are the same kind of page. What changes is the
 * accent and the fact that each card is a product, not a subsystem.
 */
import { svg } from './icons.js?v=21';
import { chartBox, detailHead, esc, rowsHtml, sparkline, statsHtml } from './parts.js?v=21';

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
    return '<p class="empty">No apps yet. They get added one at a time, in src/apps.ts.</p>';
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
  return detailHead(d.title, d.subtitle, 'Apps')
    + statsHtml(d.stats)
    + d.charts.map(chartBox).join('')
    + rowsHtml(d.rows)
    + (d.note ? `<p class="note">${esc(d.note)}</p>` : '');
}
