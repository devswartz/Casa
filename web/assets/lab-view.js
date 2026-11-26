/*
 * How the Lab page looks, with no knowledge of how it is fetched. Kept apart
 * from app.js on purpose: tools/design/lab_shot.mjs imports this exact module
 * to render the page to a file, so the design loop looks at the real markup
 * instead of a copy of it that drifts.
 */
import { svg } from './icons.js?v=16';

const esc = (s) => String(s).replace(/[&<>"]/g,
  (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

/*
 * The private page. No photograph and no friendly copy: this one is for
 * reading numbers, so it gets a blueprint ground, denser type and tabular
 * figures. It still shares the app's radii, glass and icons, so moving
 * between the two tabs does not feel like moving between two apps.
 *
 * Everything here arrives shaped from /api/v1/lab. The browser knows no
 * metric names, no entity ids and no units — see src/lab.ts for why.
 */
/** A sparkline: 40-ish points, no axes, just the shape of the last day. */
export function sparkline(values, state = 'ok') {
  if (!Array.isArray(values) || values.length < 3) return '';
  const w = 100, h = 24, lo = Math.min(...values), hi = Math.max(...values);
  const span = hi - lo || 1;
  const d = values.map((v, i) => {
    const x = (i / (values.length - 1)) * w;
    const y = h - 2 - ((v - lo) / span) * (h - 4);
    return `${i ? 'L' : 'M'}${x.toFixed(1)} ${y.toFixed(1)}`;
  }).join('');
  return `<svg class="spark ${state}" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" aria-hidden="true">
    <path class="fill" d="${d}L${w} ${h}L0 ${h}Z"/><path class="line" d="${d}"/></svg>`;
}

/**
 * A detail chart. The SVG holds only paths — it is stretched to the box with
 * preserveAspectRatio="none", which would distort any text inside it — so the
 * labels are HTML in the corners instead.
 */
export function chartBox(c) {
  const pts = (c.points || []).filter((p) => Number.isFinite(p.v));
  if (pts.length < 3) {
    return `<figure class="chart"><figcaption>${esc(c.label)}</figcaption>
      <div class="plot empty">no history yet</div></figure>`;
  }
  const w = 300, h = 80;
  const vals = pts.map((p) => p.v);
  let lo = Math.min(...vals), hi = Math.max(...vals);
  if (hi === lo) { hi += 1; lo -= 1; }
  const pad = (hi - lo) * 0.12;
  lo -= pad; hi += pad;
  const x = (i) => (i / (pts.length - 1)) * w;
  const y = (v) => h - ((v - lo) / (hi - lo)) * h;
  const d = pts.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)} ${y(p.v).toFixed(1)}`).join('');
  const hours = Math.round((pts[pts.length - 1].t - pts[0].t) / 3600);
  const span = hours >= 48 ? `${Math.round(hours / 24)} days` : `${hours} hours`;
  const last = pts[pts.length - 1].v;
  const fmt = (v) => (Math.abs(v) >= 100 ? Math.round(v) : Math.round(v * 10) / 10);
  return `<figure class="chart ${c.state || 'ok'}">
    <figcaption>${esc(c.label)}<b>${fmt(last)}<i>${esc(c.unit || '')}</i></b></figcaption>
    <div class="plot">
      <svg viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" aria-hidden="true">
        <path class="fill" d="${d}L${w} ${h}L0 ${h}Z"/>
        <path class="line" d="${d}"/>
      </svg>
      <span class="hi">${fmt(Math.max(...vals))}</span>
      <span class="lo">${fmt(Math.min(...vals))}</span>
    </div>
    <span class="axis"><em>${span} ago</em><em>now</em></span>
  </figure>`;
}

export function labCard(p) {
  const spark = sparkline(p.spark, p.state);
  const bars = (p.bars || []).map((b) => `<span class="bar ${b.state || 'ok'}">
      <em>${esc(b.label)}</em>
      <span class="track"><i style="width:${Math.max(1, Math.min(100, b.pct)).toFixed(1)}%"></i></span>
      <s>${esc(b.sub || Math.round(b.pct) + '%')}</s></span>`).join('');
  const dots = (p.dots || []).map((d) => `<span class="dot ${d.ok ? 'ok' : 'bad'}"
      title="${esc(d.label)}${d.sub ? ' · ' + esc(d.sub) : ''}">${esc(d.label)}</span>`).join('');
  return `<button class="pcard ${p.state || 'ok'}${p.wide ? ' wide' : ''}" data-panel="${esc(p.key)}" type="button">
    <span class="phd">${svg(p.icon)}<em>${esc(p.title)}</em><i class="pdot"></i></span>
    <span class="pval">${esc(p.value)}${p.unit ? `<u>${esc(p.unit)}</u>` : ''}</span>
    ${p.sub ? `<span class="psub">${esc(p.sub)}</span>` : ''}
    ${spark ? `<span class="pspark">${spark}</span>` : ''}
    ${bars ? `<span class="pbars">${bars}</span>` : ''}
    ${dots ? `<span class="pdots">${dots}</span>` : ''}
  </button>`;
}

export function labOverviewHtml(panels, at) {
  const ps = panels || [];
  const bad = ps.filter((p) => p.state === 'bad');
  const warn = ps.filter((p) => p.state === 'warn');
  const head = bad.length ? ['bad', `${bad.map((p) => p.title).join(', ')} need${bad.length === 1 ? 's' : ''} a look`]
    : warn.length ? ['warn', `${warn.map((p) => p.title).join(', ')} running warm`]
    : ['ok', 'Everything is behaving'];
  const when = at ? new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
  return `<div class="labhd ${head[0]}"><i></i><b>${esc(head[1])}</b><s>${esc(when)}</s></div>
    <div class="pgrid">${ps.map(labCard).join('')}</div>`;
}

export function labDetailHtml(d) {
  const stats = d.stats.map((s) => `<span class="stat ${s.state || ''}">
      <em>${esc(s.label)}</em><b>${esc(s.value)}${s.unit ? `<u>${esc(s.unit)}</u>` : ''}</b>
      ${s.sub ? `<s>${esc(s.sub)}</s>` : ''}</span>`).join('');
  const rows = d.rows.map((r) => (r.head
    ? `<li class="head">${esc(r.name)}</li>`
    : `<li class="${r.state || ''}">
      ${r.img ? `<img class="poster" src="${esc(r.img)}" alt="" loading="lazy">` : ''}
      <span class="rn"><b>${esc(r.name)}</b>${r.sub ? `<s>${esc(r.sub)}</s>` : ''}
        ${Number.isFinite(r.pct) ? `<span class="track"><i style="width:${Math.max(1, Math.min(100, r.pct)).toFixed(1)}%"></i></span>` : ''}
      </span>
      <span class="rv">${esc(r.value)}</span></li>`)).join('');
  return `<div class="dhd">
      <button class="back" data-back="1" type="button">${svg('chevron_left')}<span>Lab</span></button>
      <h2>${esc(d.title)}</h2>
      ${d.subtitle ? `<p>${esc(d.subtitle)}</p>` : ''}
    </div>
    ${stats ? `<div class="stats n${d.stats.length}">${stats}</div>` : ''}
    ${d.charts.map(chartBox).join('')}
    ${rows ? `<ul class="rows">${rows}</ul>` : ''}
    ${d.note ? `<p class="note">${esc(d.note)}</p>` : ''}`;
}

