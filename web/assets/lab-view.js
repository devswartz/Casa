/*
 * How the Lab page looks. Kept apart from app.js on purpose:
 * tools/design/lab_shot.mjs imports this exact module to render the page to a
 * file, so the design loop looks at the real markup instead of a copy of it
 * that drifts.
 */
import { svg } from './icons.js?v=21';
import { barsHtml, chartBox, detailHead, dotsHtml, esc, rowsHtml, sparkline, statsHtml } from './parts.js?v=21';

export function labCard(p) {
  const spark = sparkline(p.spark, p.state);
  const bars = barsHtml(p.bars);
  const dots = dotsHtml(p.dots);
  return `<button class="pcard ${p.state || 'ok'}${p.wide ? ' wide' : ''}" data-panel="${esc(p.key)}" type="button">
    <span class="phd">${svg(p.icon)}<em>${esc(p.title)}</em><i class="pdot"></i></span>
    <span class="pval">${esc(p.value)}${p.unit ? `<u>${esc(p.unit)}</u>` : ''}</span>
    ${p.sub ? `<span class="psub">${esc(p.sub)}</span>` : ''}
    ${spark ? `<span class="pspark">${spark}</span>` : ''}
    ${bars ? `<span class="pbars">${bars}</span>` : ''}
    ${dots ? `<span class="pdots">${dots}</span>` : ''}
  </button>`;
}

/**
 * The things Lab can do, not show. Server-supplied: this file never names an
 * entity. One row, above the cards, because it is a verb among nouns.
 */
export function labActionsHtml(actions) {
  if (!actions || !actions.length) return '';
  return `<div class="pacts">${actions.map((a) => `
    <button class="pact" data-labact="${esc(a.entity_id)}" data-service="${esc(a.service)}" type="button">
      ${svg(a.icon || 'bolt')}<span><b>${esc(a.label)}</b>${a.sub ? `<s>${esc(a.sub)}</s>` : ''}</span>
    </button>`).join('')}</div>`;
}

export function labOverviewHtml(panels, at, actions) {
  const ps = panels || [];
  const bad = ps.filter((p) => p.state === 'bad');
  const warn = ps.filter((p) => p.state === 'warn');
  const head = bad.length ? ['bad', `${bad.map((p) => p.title).join(', ')} need${bad.length === 1 ? 's' : ''} a look`]
    : warn.length ? ['warn', `${warn.map((p) => p.title).join(', ')} running warm`]
    : ['ok', 'Everything is behaving'];
  const when = at ? new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
  return `<div class="labhd ${head[0]}"><i></i><b>${esc(head[1])}</b><s>${esc(when)}</s></div>
    ${labActionsHtml(actions)}
    <div class="pgrid">${ps.map(labCard).join('')}</div>`;
}

export function labDetailHtml(d) {
  return detailHead(d.title, d.subtitle, 'Lab')
    + statsHtml(d.stats)
    + d.charts.map(chartBox).join('')
    + rowsHtml(d.rows)
    + (d.note ? `<p class="note">${esc(d.note)}</p>` : '');
}

