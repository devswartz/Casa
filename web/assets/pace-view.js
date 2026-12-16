/* The combined weekly pace card (src/pace-summary.ts, overview.pace): one verdict, one line, a bar per account. */
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const when = (t) => new Date(t).toLocaleString('en-US', { weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false }).replace(',', '');
const ago = (ms) => { const h = ms / 3_600_000; return h < 1 ? `${Math.max(1, Math.round(ms / 60_000))}m` : `${Math.round(h)}h`; };
const left = (t, now) => { const h = Math.max(0, (t - now) / 3_600_000); return h < 36 ? `${Math.round(h)}h` : `${Math.round(h / 24)}d`; };

function rowHtml(a, now) {
  if (!a.ok) return `<div class="pcrow nod"><span>${esc(cap(a.name))}</span><u></u><b>no data: ${esc(a.why)}</b></div>`;
  return `<div class="pcrow ${a.word === 'ahead' ? 'hot' : a.word === 'behind' ? 'cool' : ''}" title="${esc(cap(a.name))}: used ${Math.round(a.used * 100)}%, should be ~${Math.round(a.expected * 100)}% by now; aims to run dry ${esc(when(a.dry_by))}, resets ${esc(when(a.resets))}">
    <span>${esc(cap(a.name))}</span><u style="--p:${Math.round(a.used * 100)}%;--m:${Math.round(a.expected * 100)}%"><i></i></u><b>${a.full ? `100% used · resets in ${esc(left(a.resets, now))}` : `${Math.round(a.used * 100)}% · resets ${esc(left(a.resets, now))}${a.age_ms != null ? ` (as of ${ago(a.age_ms)} ago)` : ''}`}</b></div>`;
}

export function paceCardHtml(ov, now = Date.now()) {
  const p = ov?.pace;
  if (!p) return '';
  return `<button type="button" class="pcard ${esc(p.verdict)}" data-usage aria-label="Weekly pace: ${esc(p.label)}. ${esc(p.line)}">
    <h4><em>${esc(p.label)}</em><s>weekly pace, all accounts${p.estimated ? ' · estimated weights' : ''}</s></h4><p>${esc(p.line)}</p>
    <div class="pcrows">${p.accounts.map((a) => rowHtml(a, now)).join('')}</div></button>`;
}

/** The one-line chip (desktop sidebar). */
export function paceChipHtml(ov) {
  const p = ov?.pace;
  if (!p) return '';
  return `<div class="pchip ${esc(p.verdict)}" title="${esc(p.line)}"><em>${esc(p.label)}</em><span>${esc(p.gap_pts == null ? 'weekly pace' : `${p.gap_pts > 0 ? '+' : ''}${p.gap_pts} pts vs pace`)}</span></div>`;
}
