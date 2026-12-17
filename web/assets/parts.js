/*
 * The pieces every instrument page is built from: stat tiles, charts, row
 * lists, bars and dots. Lab, Money and Cameras all draw with these, which is
 * why a number looks the same wherever it appears.
 *
 * Kept free of fetching and of the DOM so tools/design/*.mjs can render a page
 * to a file with the real code instead of a copy of it.
 */
import { svg } from './icons.js?v=104';

export const esc = (s) => String(s).replace(/[&<>"]/g,
  (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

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
  const fmt = (v) => (Math.abs(v) >= 100 ? Math.round(v) : Math.round(v * 10) / 10);
  /*
   * A chart headline is the latest sample by default, which is what a level
   * wants: "Pool used" or "On disk" mean the size right now. A rate measured
   * over a named window does not — "Draw, last day" showing the current watts
   * just repeats the Now tile. Those charts send `mean`, and it is labelled so
   * it cannot be read as a live figure.
   */
  const avg = Number.isFinite(c.mean);
  const head = avg
    ? `<em>avg</em>${fmt(c.mean)}`
    : `${fmt(pts[pts.length - 1].v)}`;
  return `<figure class="chart ${c.state || 'ok'}">
    <figcaption>${esc(c.label)}<b>${head}<i>${esc(c.unit || '')}</i></b></figcaption>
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


/** A bar with a label on the left and its own caption on the right. */
export function barsHtml(bars) {
  return (bars || []).map((b) => `<span class="bar ${b.state || 'ok'}">
      <em>${esc(b.label)}</em>
      <span class="track"><i style="width:${Math.max(1, Math.min(100, b.pct)).toFixed(1)}%"></i></span>
      <s>${esc(b.sub || Math.round(b.pct) + '%')}</s></span>`).join('');
}

export function dotsHtml(dots) {
  return (dots || []).map((d) => `<span class="dot ${d.ok ? 'ok' : 'bad'}"
      title="${esc(d.label)}${d.sub ? ' · ' + esc(d.sub) : ''}">${esc(d.label)}</span>`).join('');
}

/** A grid of small labelled figures. The count drives the column rule; a tile
 *  with `go` opens a route and says so with a chevron on its label. */
export function statsHtml(stats) {
  if (!stats || !stats.length) return '';
  const cells = stats.map((s) => `<span class="stat ${s.state || ''}"${s.go ? ` data-go="${esc(s.go)}"` : ''}>
      <em>${esc(s.label)}${s.go ? svg('chevron_right') : ''}</em>
      <b>${esc(s.value)}${s.unit ? `<u>${esc(s.unit)}</u>` : ''}</b>
      ${s.sub ? `<s>${esc(s.sub)}</s>` : ''}</span>`).join('');
  return `<div class="stats n${stats.length}">${cells}</div>`;
}

/**
 * A list of rows. A row with `head` is a heading, not a row; `pct` draws a
 * bar under the name; `img` puts a thumbnail in front of it; `go` makes it
 * open a route, and `txn` makes it a transaction something can be done to.
 */
export function rowsHtml(rows, cls = '') {
  if (!rows || !rows.length) return '';
  const items = rows.map((r) => (r.head
    ? `<li class="head">${esc(r.name)}</li>`
    : `<li class="${r.state || ''}"${r.go ? ` data-go="${esc(r.go)}"` : ''}${r.txn ? ` data-txn="${esc(r.txn)}"` : ''}>
      ${r.img ? `<img class="poster" src="${esc(r.img)}" alt="" loading="lazy">` : ''}
      <span class="rn"><b>${esc(r.name)}</b>${r.sub ? `<s>${esc(r.sub)}</s>` : ''}
        ${Number.isFinite(r.pct) ? `<span class="track"><i style="width:${Math.max(1, Math.min(100, r.pct)).toFixed(1)}%"></i></span>` : ''}
      </span>
      <span class="rv">${esc(r.value)}${r.go ? svg('chevron_right') : ''}</span></li>`)).join('');
  return `<ul class="rows ${cls}">${items}</ul>`;
}

/** The back chevron every detail page starts with. */
export function detailHead(title, subtitle, backLabel) {
  return `<div class="dhd">
      <button class="back" data-back="1" type="button">${svg('chevron_left')}<span>${esc(backLabel)}</span></button>
      <h2>${esc(title)}</h2>
      ${subtitle ? `<p>${esc(subtitle)}</p>` : ''}
    </div>`;
}
