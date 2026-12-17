/*
 * CASA WRAPPED, the browser half (server: src/wrapped.ts, words:
 * src/wrapped-text.ts). #map/wrapped[/me|together[/<year>[/<month>]]].
 *
 * Phone-first: swipeable story cards (CSS scroll-snap, so it is a native
 * swipe) over a scrollable summary of the same numbers. Dark app theme.
 *
 * THE HEAT-MAP draws NO TILES. It is a self-contained dot-density canvas on a
 * dark, tile-less background: every ~275 m cell the person has been in is a
 * soft glow, brighter for more fixes (log scale), with Home and the saved
 * places labelled. Deliberate: it needs no tile proxy, no Leaflet and no
 * Map-tab code, so it cannot clash with the Map's own redesign, and it works
 * offline. "Around town" frames the cells holding 97% of the fixes so one far
 * trip does not shrink Home to a dot; "Everywhere" frames all of them.
 *
 * Everything dynamic is escaped. A thin or failed answer is stated in words
 * (never a card of zeros), with Retry on a failure.
 */
import { esc } from './parts.js?v=105';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const int = (v) => Math.round(num(v)).toLocaleString('en-US');
const mi = (v) => { const n = num(v); return n >= 100 ? int(n) : n.toFixed(1).replace(/\.0$/, ''); };
const NB = '\u00a0';
const hrs = (v) => { const h = num(v); if (h < 1) return `${Math.round(h * 60)}${NB}min`; return h < 10 ? `${h.toFixed(1).replace(/\.0$/, '')}${NB}h` : `${int(h)}${NB}h`; };

/** `map/wrapped/together/2026/11` → { scope, year, month }; anything malformed falls back to the default. */
export function parseWrappedRoute(route) {
  const [, , scope, year, month] = String(route || '').split('/');
  const out = { scope: scope === 'together' ? 'together' : 'me', year: null, month: null };
  if (/^\d{4}$/.test(year || '')) out.year = Number(year);
  if (out.year !== null && /^\d{1,2}$/.test(month || '') && Number(month) >= 1 && Number(month) <= 12) out.month = Number(month);
  return out;
}
export const wrappedRoute = (scope, year, month) => `map/wrapped${scope === 'together' || year ? `/${scope}` : ''}${year ? `/${year}${month ? `/${month}` : ''}` : ''}`;

// ------------------------------------------------------------------ heat ---

/**
 * Project the cells onto a w×h canvas. `mode` 'town' frames `heat.focus`,
 * 'all' frames `heat.bbox`. Longitude is scaled by cos(latitude) so the
 * picture is not stretched. Pure; returns what to draw.
 */
export function projectHeat(heat, mode, w, h) {
  const box = heat && (mode === 'all' ? heat.bbox : heat.focus || heat.bbox);
  if (!heat || !box || !(heat.cells || []).length) return { dots: [], home: null, places: [] };
  const k = Math.cos(((box.s + box.n) / 2) * Math.PI / 180);
  const padLat = Math.max(0.004, (box.n - box.s) * 0.08);
  const padLon = Math.max(0.004, (box.e - box.w) * 0.08);
  const s = box.s - padLat, n = box.n + padLat, west = box.w - padLon, e = box.e + padLon;
  const spanX = (e - west) * k, spanY = n - s;
  const scale = Math.min(w / spanX, h / spanY);
  const ox = (w - spanX * scale) / 2, oy = (h - spanY * scale) / 2;
  const px = (lon) => ox + (lon - west) * k * scale;
  const py = (lat) => oy + (n - lat) * scale;
  const max = Math.log1p(Math.max(...heat.cells.map((c) => c.n)));
  const cell = 0.0025 * scale;
  const dots = [];
  for (const c of heat.cells) {
    const x = px(c.lon), y = py(c.lat);
    if (x < 0 || x > w || y < 0 || y > h) continue;
    dots.push({ x, y, r: Math.max(2.5, cell * 1.15), t: Math.log1p(c.n) / (max || 1) });
  }
  const inside = (p) => p.x >= 0 && p.x <= w && p.y >= 0 && p.y <= h;
  const home = heat.home ? { x: px(heat.home.lon), y: py(heat.home.lat) } : null;
  const places = (heat.places || []).map((p) => ({ name: p.name, id: p.id, x: px(p.lon), y: py(p.lat) })).filter(inside);
  return { dots, home: home && inside(home) ? home : null, places };
}

/** Paint the projection. Canvas 2D, no dependencies; sized by CSS, scaled for the device. */
export function drawHeat(canvas, heat, mode) {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const w = canvas.clientWidth || 300, h = canvas.clientHeight || 300;
  canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const bg = ctx.createRadialGradient(w / 2, h / 2, 10, w / 2, h / 2, Math.max(w, h) * 0.75);
  bg.addColorStop(0, '#141b2b'); bg.addColorStop(1, '#0a0d14');
  ctx.fillStyle = bg; ctx.fillRect(0, 0, w, h);
  ctx.strokeStyle = 'rgba(255,255,255,.045)'; ctx.lineWidth = 1;
  for (let x = 0; x < w; x += 40) { ctx.beginPath(); ctx.moveTo(x + 0.5, 0); ctx.lineTo(x + 0.5, h); ctx.stroke(); }
  for (let y = 0; y < h; y += 40) { ctx.beginPath(); ctx.moveTo(0, y + 0.5); ctx.lineTo(w, y + 0.5); ctx.stroke(); }
  const p = projectHeat(heat, mode, w, h);
  ctx.globalCompositeOperation = 'lighter';
  for (const d of p.dots.sort((a, b) => a.t - b.t)) {
    const hue = 215 - d.t * 190;                 // cool blue for a few fixes, warm orange for many
    const g = ctx.createRadialGradient(d.x, d.y, 0, d.x, d.y, d.r * 2.2);
    g.addColorStop(0, `hsla(${hue},95%,${52 + d.t * 14}%,${0.35 + d.t * 0.5})`);
    g.addColorStop(1, `hsla(${hue},95%,50%,0)`);
    ctx.fillStyle = g; ctx.beginPath(); ctx.arc(d.x, d.y, d.r * 2.2, 0, Math.PI * 2); ctx.fill();
  }
  ctx.globalCompositeOperation = 'source-over';
  ctx.font = '600 11px ui-rounded, system-ui, sans-serif'; ctx.textBaseline = 'middle';
  const taken = [];
  const label = (x, y, text, strong) => {
    const tw = ctx.measureText(text).width;
    const box = [x + 8, y - 8, x + 12 + tw, y + 8];
    if (box[2] > w - 4 || taken.some((t) => box[0] < t[2] && box[2] > t[0] && box[1] < t[3] && box[3] > t[1])) return;
    taken.push(box);
    ctx.fillStyle = strong ? '#fff' : 'rgba(255,255,255,.62)';
    ctx.shadowColor = 'rgba(0,0,0,.9)'; ctx.shadowBlur = 4;
    ctx.fillText(text, x + 10, y); ctx.shadowBlur = 0;
  };
  if (p.home) {
    ctx.strokeStyle = '#fff'; ctx.lineWidth = 2; ctx.beginPath(); ctx.arc(p.home.x, p.home.y, 5, 0, Math.PI * 2); ctx.stroke();
    label(p.home.x, p.home.y, 'Home', true);
  }
  for (const pl of p.places.slice(0, 12)) {
    if (pl.id === 'home') continue;
    ctx.fillStyle = 'rgba(255,255,255,.8)'; ctx.beginPath(); ctx.arc(pl.x, pl.y, 2.5, 0, Math.PI * 2); ctx.fill();
    label(pl.x, pl.y, pl.name, false);
  }
}

// ----------------------------------------------------------------- cards ---

const tile = (big, small) => `<div class="wr-tile"><b>${esc(big)}</b><span>${esc(small)}</span></div>`;
const first = (d, re) => (d.facts || []).find((f) => re.test(f)) || '';
const who = (d) => (d.scope === 'together' ? 'You two' : 'You');

function monthsChart(d) {
  const bars = (d.chart && d.chart.bars) || [];
  if (!bars.length) return '';
  const max = Math.max(1, ...bars.map((b) => num(b.miles)));
  const w = 320, h = 120, gap = 3;
  const bw = (w - gap * (bars.length - 1)) / bars.length;
  const best = bars.reduce((a, b) => (num(b.miles) > num(a.miles) ? b : a), bars[0]);
  const rects = bars.map((b, i) => {
    const bh = Math.max(num(b.miles) > 0 ? 3 : 1, (num(b.miles) / max) * (h - 18));
    const x = i * (bw + gap);
    return `<rect class="wr-bar${b === best && num(b.miles) > 0 ? ' best' : ''}" x="${x.toFixed(1)}" y="${(h - 14 - bh).toFixed(1)}" width="${bw.toFixed(1)}" height="${bh.toFixed(1)}" rx="2"><title>${esc(b.label)}: ${esc(mi(b.miles))} mi, ${esc(int(b.trips))} trips</title></rect>`;
  }).join('');
  const every = bars.length > 14 ? 5 : 1;
  const labels = bars.map((b, i) => (i % every === 0 ? `<text x="${(i * (bw + gap) + bw / 2).toFixed(1)}" y="${h - 2}" text-anchor="middle">${esc(b.label)}</text>` : '')).join('');
  return `<svg class="wr-chart" viewBox="0 0 ${w} ${h}" role="img" aria-label="Miles driven by ${d.chart.unit}">${rects}${labels}</svg>
    <p class="wr-cap">${num(best.miles) > 0 ? `Busiest ${d.chart.unit === 'month' ? 'month' : 'day'}: ${esc(best.label)}, ${esc(mi(best.miles))} mi in ${esc(int(best.trips))} trips` : 'No driving in this stretch'}</p>`;
}

/** The story cards for an ok answer: [{ id, html }]. Empty facts are skipped, never shown as zero. */
export function cardsOf(d) {
  if (!d || !d.ok) return [];
  const s = d.stats || {};
  const together = d.scope === 'together';
  const cards = [];
  const card = (id, cls, html) => cards.push({ id, html: `<article class="wr-card ${cls}" data-card="${id}">${html}</article>` });
  const title = d.period && d.period.label ? d.period.label : '';
  const names = (d.with || []).map((p) => String(p.name).split(/\s+/)[0]).join(' & ');
  card('hero', 'hero', `<p class="wr-kick">Casa Wrapped</p><p class="wr-big">${esc(title)}</p><h2>${esc(together ? `${names}, together` : 'Your year in review')}</h2>
    <p class="wr-sub">${esc(int(s.days_with_data))} days of history${d.period.partial ? ', so far' : ''}</p>
    ${(d.facts || [])[0] ? `<p class="wr-fact">${esc(d.facts[0])}</p>` : ''}<p class="wr-hint">Swipe →</p>`);
  if (!together && num(s.miles) >= 1) {
    card('miles', 'miles', `<p class="wr-kick">On the road</p><p class="wr-big">${esc(mi(s.miles))}<small> miles</small></p>
      <div class="wr-tiles">${tile(int(s.trips), 'trips')}${tile(hrs(s.drive_h), 'behind the wheel')}${s.top_mph ? tile(`${s.top_mph} mph`, 'top speed') : ''}${num(s.walk_miles) >= 1 ? tile(mi(s.walk_miles), 'miles walked') : ''}</div>
      ${d.longest_drive ? `<p class="wr-fact">Longest drive: ${esc(mi(d.longest_drive.miles))} mi, ${esc(d.longest_drive.from)} to ${esc(d.longest_drive.to)}, ${esc(d.longest_drive.label)}</p>` : ''}`);
  }
  if (together) {
    card('together', 'miles', `<p class="wr-kick">Time together</p><p class="wr-big">${esc(hrs(s.together_h))}</p>
      <div class="wr-tiles">${tile(hrs(s.together_home_h), 'together at home')}${tile(hrs(s.together_out_h), 'out and about')}${num(s.joint_miles) >= 1 ? tile(`${mi(s.joint_miles)} mi`, `${int(s.joint_drives)} drives side by side`) : ''}${num(s.household_miles) >= 1 ? tile(`${mi(s.household_miles)} mi`, 'household total') : ''}</div>
      ${d.most_together_day ? `<p class="wr-fact">Most together day: ${esc(d.most_together_day.label)}, ${esc(hrs(d.most_together_day.ms / 3_600_000))}</p>` : ''}`);
  }
  if ((d.chart.bars || []).some((b) => num(b.miles) > 0)) card('months', 'months', `<p class="wr-kick">${d.chart.unit === 'month' ? 'Month by month' : 'Day by day'}</p><h3>Miles driven${together ? ' by the household' : ''}</h3>${monthsChart(d)}`);
  if ((d.top_places || []).length) {
    const rows = d.top_places.slice(0, 5).map((p, i) => `<li><i>${i + 1}</i><span><b>${esc(p.name)}</b><s>${together ? esc(hrs(p.dwell_ms / 3_600_000)) : `${esc(int(p.visits))} visits · ${esc(hrs(p.dwell_ms / 3_600_000))}`}</s></span></li>`).join('');
    card('places', 'places', `<p class="wr-kick">${together ? 'Favourite places to be together' : 'Your top places'}</p><ol class="wr-top">${rows}</ol>
      ${(d.new_places || []).length ? `<p class="wr-fact">✨ ${esc(int(d.new_places.length))} new place${d.new_places.length === 1 ? '' : 's'}: ${esc(d.new_places.slice(0, 3).map((p) => p.name).join(', '))}</p>` : ''}
      ${!together && (d.top_areas || []).length ? `<p class="wr-fact">🧭 Out and about in ${esc(d.top_areas.slice(0, 3).map((a) => a.name).join(' · '))}</p>` : ''}
      ${!together && num(s.home_h) >= 1 ? `<p class="wr-fact">🏠 ${esc(hrs(s.home_h))} at home</p>` : ''}`);
  }
  if (d.nights && d.nights.away > 0) card('nights', 'nights', `<p class="wr-kick">Away from home</p><p class="wr-big">${esc(int(d.nights.away))}<small> night${d.nights.away === 1 ? '' : 's'}${together ? ' together' : ''}</small></p>
    ${d.nights.longest_stretch > 1 ? `<p class="wr-fact">Longest stretch: ${esc(int(d.nights.longest_stretch))} nights in a row</p>` : ''}
    ${num(d.nights.unknown) > 0 ? `<p class="wr-hint">${esc(int(d.nights.unknown))} night${d.nights.unknown === 1 ? '' : 's'} had no data and are not counted</p>` : ''}`);
  if (!together && d.busiest) card('busiest', 'busiest', `<p class="wr-kick">Busiest day</p><p class="wr-big">${esc(d.busiest.label)}</p><p class="wr-fact">${esc(mi(d.busiest.miles))} miles over ${esc(int(d.busiest.trips))} trips</p>`);
  if (d.heat && d.heat.cells && d.heat.cells.length) card('heat', 'heat', `<p class="wr-kick">Where ${together ? 'you two' : 'you'}'ve been</p>
    <canvas class="wr-canvas" data-wr-heat width="320" height="320" role="img" aria-label="Heat-map of where ${together ? 'you two' : 'you'} have been"></canvas>
    <div class="wr-seg" role="group" aria-label="Zoom"><button type="button" data-wr-zoom="town" class="on">Around town</button><button type="button" data-wr-zoom="all">Everywhere</button></div>
    <p class="wr-hint">${together ? 'Only places you both went' : 'Brighter means more time there'} · no map tiles</p>`);
  if (d.walks && d.walks.count > 0) card('walks', 'walks', `<p class="wr-kick">🐕 ${esc(d.walks.dog)}'s walks</p><p class="wr-big">${esc(int(d.walks.count))}<small> walks</small></p>
    <div class="wr-tiles">${tile(`${mi(d.walks.miles)} mi`, together ? 'walked together' : 'walked with you')}${tile(`${mi(d.walks.longest_mi)} mi`, 'longest')}</div>`);
  if ((d.facts || []).length > 1) card('facts', 'facts', `<p class="wr-kick">${who(d)}, in short</p><ul class="wr-facts">${d.facts.map((f) => `<li>${esc(f)}</li>`).join('')}</ul>`);
  return cards;
}

function summaryHtml(d) {
  const s = d.stats || {};
  const tog = d.scope === 'together';
  const tiles = tog
    ? [tile(hrs(s.together_h), 'together'), tile(hrs(s.together_home_h), 'at home together'), tile(`${mi(s.joint_miles)} mi`, 'side by side'), tile(`${mi(s.household_miles)} mi`, 'household driving'), tile(int(s.nights_away_together), 'nights away together'), tile(int(s.places_together), 'places together')]
    : [tile(`${mi(s.miles)} mi`, 'driven'), tile(int(s.trips), 'trips'), tile(`${mi(s.walk_miles)} mi`, 'walked'), tile(hrs(s.home_h), 'at home'), tile(int(d.nights.away), 'nights away'), tile(int(s.new_places), 'new places'), tile(int(s.places_visited), 'places visited'), tile(s.top_mph ? `${s.top_mph} mph` : '–', 'top speed')];
  const places = (d.top_places || []).length ? `<h3>${tog ? 'Places together' : 'Top places'}</h3><ol class="wr-top">${d.top_places.map((p, i) => `<li><i>${i + 1}</i><span><b>${esc(p.name)}</b><s>${tog ? esc(hrs(p.dwell_ms / 3_600_000)) : `${esc(int(p.visits))} visits · ${esc(hrs(p.dwell_ms / 3_600_000))}`}</s></span></li>`).join('')}</ol>` : '';
  return `<section class="wr-summary" aria-label="Summary"><h3>The whole ${esc(d.period.label)}</h3><div class="wr-tiles grid">${tiles.join('')}</div>
    ${(d.chart.bars || []).some((b) => num(b.miles) > 0) ? `<h3>Miles by ${esc(d.chart.unit)}</h3>${monthsChart(d)}` : ''}${places}
    ${(d.facts || []).length ? `<h3>Fun facts</h3><ul class="wr-facts">${d.facts.map((f) => `<li>${esc(f)}</li>`).join('')}</ul>` : ''}
    ${d.note ? `<p class="wr-hint">${esc(d.note)}</p>` : ''}
    <p class="wr-hint">Worked out from your location history on read. Paused time is left out.</p></section>`;
}

/** The whole page for a state { data, scope, year, month, loading, error }. */
export function wrappedHtml(st) {
  const d = st.data;
  const head = `<div class="chead"><button class="back" data-back type="button" aria-label="Back"><svg viewBox="0 0 24 24"><path d="M15 5l-7 7 7 7" fill="none" stroke="currentColor" stroke-width="2"/></svg></button>
    <span class="chead-t"><b>Casa Wrapped</b><s>${esc((d && d.period && d.period.label) || 'Your year in review')}</s></span></div>`;
  const years = (d && d.years) || [];
  const year = st.year || (d && d.period && d.period.year) || years[years.length - 1] || new Date().getFullYear();
  const thisYear = new Date().getFullYear();
  const maxMonth = year === thisYear ? new Date().getMonth() + 1 : 12;
  const bar = `<div class="wr-bar" role="group" aria-label="What to show">
    <div class="wr-seg"><button type="button" data-wr-scope="me"${st.scope === 'me' ? ' class="on"' : ''}>You</button><button type="button" data-wr-scope="together"${st.scope === 'together' ? ' class="on"' : ''}>Together</button></div>
    <div class="wr-years">${(years.includes(year) ? years : [...years, year].sort()).map((y) => `<button type="button" data-wr-year="${y}"${y === year ? ' class="on"' : ''}>${y}</button>`).join('')}
      <select data-wr-month aria-label="Month"><option value="">Whole year</option>${MONTHS.map((m, i) => `<option value="${i + 1}"${i + 1 === st.month ? ' selected' : ''}${i + 1 > maxMonth ? ' disabled' : ''}>${m}</option>`).join('')}</select></div></div>`;
  if (st.error) return `${head}${bar}<div class="wr-msg bad"><b>Could not load Wrapped</b><span>${esc(st.error)}</span><button type="button" data-wr-retry class="wr-btn">Retry</button></div>`;
  if (!d) return `${head}${bar}<p class="empty">working it out…</p>`;
  if (!d.ok) return `${head}${bar}<div class="wr-msg"><b>${esc(d.reason)}</b><span>Wrapped needs at least ${esc(int(d.needed))} days with location history in ${esc(d.period.label)}. It fills in by itself as the days go by.</span></div>`;
  const cards = cardsOf(d);
  return `${head}${bar}${d.note ? `<p class="wr-hint wr-note">${esc(d.note)}</p>` : ''}
    <div class="wr-story" data-wr-story tabindex="0" aria-label="Story cards, swipe sideways">${cards.map((c) => c.html).join('')}</div>
    <div class="wr-nav"><button type="button" data-wr-step="-1" aria-label="Previous card">‹</button><span class="wr-dots" data-wr-dots>${cards.map((c, i) => `<i${i === 0 ? ' class="on"' : ''}></i>`).join('')}</span><button type="button" data-wr-step="1" aria-label="Next card">›</button></div>
    ${summaryHtml(d)}`;
}

// ----------------------------------------------------------------- mount ---

/**
 * Wire the page into `el`. `ctx`: { api, back(), go(route), route(), current() }.
 * A newer request wins; an older answer arriving late is dropped.
 */
export function mountWrapped(el, ctx) {
  const r = parseWrappedRoute(ctx.route());
  const st = { data: null, scope: r.scope, year: r.year, month: r.month, error: null };
  let token = 0;
  let zoom = 'town';
  const heat = () => { const c = el.querySelector('[data-wr-heat]'); if (c && st.data && st.data.heat) drawHeat(c, st.data.heat, zoom); };
  const paint = () => { el.innerHTML = wrappedHtml(st); zoom = 'town'; requestAnimationFrame(heat); };
  const load = async () => {
    const mine = ++token;
    st.data = null; st.error = null; paint();
    const q = new URLSearchParams({ scope: st.scope });
    if (st.year) q.set('year', st.year);
    if (st.month) q.set('month', st.month);
    try {
      // ctx.api, not apiJson: the server's own reason ("…database is locked") is what the person should read.
      const r = await ctx.api(`/api/v1/wrapped?${q}`);
      const d = await r.json().catch(() => null);
      if (!r.ok) throw new Error((d && d.error) || `HTTP ${r.status}`);
      if (mine === token) st.data = d;
    } catch (err) { if (mine === token) st.error = err.message || 'request failed'; }
    if (mine === token && ctx.current()) paint();
  };
  const go = () => ctx.go(wrappedRoute(st.scope, st.year, st.month));
  const story = () => el.querySelector('[data-wr-story]');
  const step = (n) => { const s = story(); if (s) s.scrollBy({ left: n * s.clientWidth, behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' }); };
  el.onclick = (ev) => {
    const t = ev.target;
    if (t.closest('[data-back]')) { ctx.back(); return; }
    if (t.closest('[data-wr-retry]')) { void load(); return; }
    const sc = t.closest('[data-wr-scope]'); if (sc) { st.scope = sc.dataset.wrScope; go(); return; }
    const yr = t.closest('[data-wr-year]'); if (yr) { st.year = Number(yr.dataset.wrYear); st.month = null; go(); return; }
    const z = t.closest('[data-wr-zoom]');
    if (z) { zoom = z.dataset.wrZoom; el.querySelectorAll('[data-wr-zoom]').forEach((b) => b.classList.toggle('on', b === z)); heat(); return; }
    const sp = t.closest('[data-wr-step]'); if (sp) step(Number(sp.dataset.wrStep));
  };
  el.onchange = (ev) => { if (ev.target.matches('[data-wr-month]')) { st.month = ev.target.value ? Number(ev.target.value) : null; if (!st.year && st.data) st.year = st.data.period.year; go(); } };
  el.onkeydown = (ev) => { if (ev.key === 'ArrowRight') step(1); else if (ev.key === 'ArrowLeft') step(-1); };
  // scroll does not bubble: listen in the capture phase, one listener per page element.
  if (el._wrScroll) el.removeEventListener('scroll', el._wrScroll, true);
  el._wrScroll = (ev) => {
    const s = ev.target;
    if (!s.matches || !s.matches('[data-wr-story]')) return;
    const i = Math.round(s.scrollLeft / Math.max(1, s.clientWidth));
    el.querySelectorAll('[data-wr-dots] i').forEach((d, k) => d.classList.toggle('on', k === i));
  };
  el.addEventListener('scroll', el._wrScroll, { capture: true, passive: true });
  return load();
}
