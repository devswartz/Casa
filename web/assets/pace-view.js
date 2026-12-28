/* The combined weekly pace card (src/pace-summary.ts, overview.pace): one verdict, one line, a bar per account. */
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const when = (t) => new Date(t).toLocaleString('en-US', { weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false }).replace(',', '');
const ago = (ms) => { const h = ms / 3_600_000; return h < 1 ? `${Math.max(1, Math.round(ms / 60_000))}m` : `${Math.round(h)}h`; };
const left = (t, now) => { const h = Math.max(0, (t - now) / 3_600_000); return h < 36 ? `${Math.round(h)}h` : `${Math.round(h / 24)}d`; };

function rowHtml(a, now) {
  if (!a.ok) return `<div class="pcrow nod"><span>${esc(cap(a.name))}</span><u></u><b>no data: ${esc(a.why)}</b></div>`;
  const d = a.pace_pct == null ? '–' : `${a.pace_pct}%`;
  // The reading itself, rounded like every other 7-day figure (windowView's pct). `full` only decides how
  // old a reading may be; it must not print 100% for a 97-99% reading.
  const used = `${Math.round(a.used * 100)}%`;
  return `<div class="pcrow ${a.word === 'ahead' ? 'hot' : a.word === 'behind' ? 'cool' : ''}" title="${esc(cap(a.name))}: used ${Math.round(a.used * 100)}% of its week, should be ~${Math.round(a.expected * 100)}% by now (pace ${d}, 100% = on pace); aims to run dry ${esc(when(a.dry_by))}, resets ${esc(when(a.resets))}">
    <span>${esc(cap(a.name))} <small>${used}</small></span><div class="ptrack"><u style="width:${Math.round((a.width ?? 1) * 100)}%;--p:${Math.round(a.used * 100)}%;--m:${Math.round(a.expected * 100)}%"><i></i></u></div><b><em class="d">${esc(d)}</em> · ${esc(left(a.resets, now))}${a.age_ms != null ? ` <small>(${ago(a.age_ms)} old)</small>` : ''}</b></div>`;
}

export function paceCardHtml(ov, now = Date.now()) {
  const p = ov?.pace;
  if (!p) return '';
  const chip = p.forecast_warn ? `<button type="button" class="pfc" data-pace-more aria-label="Capacity warning, show detail">Capacity warning</button>` : '';
  return `<div class="pcard ${esc(p.verdict)}">
    <div class="pcmain" data-usage role="button" tabindex="0" aria-label="Weekly pace: ${esc(p.line)}">
    <h4><em>${esc(p.label)}</em>${p.detail ? `<b>${esc(p.detail)}</b>` : ''}</h4>
    ${p.verdict === 'nodata' ? `<p class="pact">${esc(p.line)}</p>` : p.status ? `<p class="pact">${esc(p.status)}</p>` : ''}
    ${p.uncounted ? `<p class="pact">${esc(p.uncounted)}</p>` : ''}
    <div class="pcrows">${p.accounts.map((a) => rowHtml(a, now)).join('')}</div></div>
    <div class="pfoot"><s>weekly pace, all accounts${p.estimated ? ' <i class="pest" title="Allowance weights are defaults, not measured">estimated</i>' : ''}</s>${chip}</div>
    ${p.forecast_warn ? `<p class="pmore" hidden>${esc(p.forecast_text || 'Demand is expected to outrun the weekly allowance: limits are likely.')}</p>` : ''}</div>`;
}

/** The one-line chip (desktop sidebar). */
export function paceChipHtml(ov) {
  const p = ov?.pace;
  if (!p) return '';
  return `<div class="pchip ${esc(p.verdict)}" title="${esc(p.line)}"><em>${esc(p.label)}</em><span>${esc(p.pace_pct == null ? 'weekly pace' : `${p.pace_pct}% of pace`)}</span></div>`;
}
