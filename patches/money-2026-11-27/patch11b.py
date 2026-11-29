import io

def edit(path, pairs):
    s = io.open(path, encoding="utf-8").read()
    for old, new, label in pairs:
        assert s.count(old) == 1, "%s: not found/not unique: %s" % (path, label)
        s = s.replace(old, new)
    io.open(path, "w", encoding="utf-8").write(s)
    print("patched", path)

edit("/opt/casa/web/assets/parts.js", [
(
"""export function statsHtml(stats) {
  if (!stats || !stats.length) return '';
  const cells = stats.map((s) => `<span class="stat ${s.state || ''}">
      <em>${esc(s.label)}</em><b>${esc(s.value)}${s.unit ? `<u>${esc(s.unit)}</u>` : ''}</b>
      ${s.sub ? `<s>${esc(s.sub)}</s>` : ''}</span>`).join('');""",
"""export function statsHtml(stats) {
  if (!stats || !stats.length) return '';
  const cells = stats.map((s) => `<span class="stat ${s.state || ''}"${s.go ? ` data-go="${esc(s.go)}"` : ''}>
      <em>${esc(s.label)}${s.go ? svg('chevron_right') : ''}</em>
      <b>${esc(s.value)}${s.unit ? `<u>${esc(s.unit)}</u>` : ''}</b>
      ${s.sub ? `<s>${esc(s.sub)}</s>` : ''}</span>`).join('');""",
"statsHtml go"),
(
"""/** A grid of small labelled figures. The count drives the column rule. */""",
"""/** A grid of small labelled figures. The count drives the column rule; a tile
 *  with `go` opens a route and says so with a chevron on its label. */""",
"statsHtml doc"),
])

edit("/opt/casa/web/assets/money-view.js", [
(
"""      <span class="main"><em>Net worth</em><b>${esc(d.net)}</b></span>
      ${d.liquid ? `<span class="aside"><em>Liquid</em><b>${esc(d.liquid)}</b></span>` : ''}""",
"""      <span class="main"${d.breakdowns?.['net-worth'] ? ' data-go="money/net-worth"' : ''}>
        <em>Net worth${d.breakdowns?.['net-worth'] ? svg('chevron_right') : ''}</em>
        <b>${esc(d.net)}</b></span>
      ${d.liquid ? `<span class="aside"${d.breakdowns?.liquid ? ' data-go="money/liquid"' : ''}>
        <em>Liquid${d.breakdowns?.liquid ? svg('chevron_right') : ''}</em>
        <b>${esc(d.liquid)}</b></span>` : ''}""",
"hero go"),
(
"import { detailHead, esc, rowsHtml, statsHtml } from './parts.js?v=21';",
"""import { detailHead, esc, rowsHtml, statsHtml } from './parts.js?v=21';
import { svg } from './icons.js?v=21';""",
"svg import"),
(
"""export function moneyCategoryHtml(c) {
  return `${detailHead(c.name, `${esc(c.label)} · ${esc(c.total)} · ${c.count} transaction${c.count === 1 ? '' : 's'}`, 'Money')}""",
"""export function moneyCategoryHtml(c) {
  const caption = c.caption
    ?? `${c.label} · ${c.total} · ${c.count} transaction${c.count === 1 ? '' : 's'}`;
  return `${detailHead(c.name, caption, 'Money')}""",
"caption"),
])

edit("/opt/casa/web/assets/app.js", [
(
"    const cat = sub && MONEY.data && MONEY.data.categories ? MONEY.data.categories[sub] : null;",
"""    const d = MONEY.data;
    // A spending category, or one of the figures at the top of the page — the
    // same shape either way, so one renderer draws both.
    const cat = sub && d ? (d.categories?.[sub] ?? d.breakdowns?.[sub] ?? null) : null;""",
"lookup"),
(
"""  if (sub && MONEY.data && MONEY.data.categories && !MONEY.data.categories[sub]) {""",
"""  if (sub && MONEY.data && MONEY.data.categories
      && !MONEY.data.categories[sub] && !MONEY.data.breakdowns?.[sub]) {""",
"empty guard"),
])

edit("/opt/casa/web/assets/styles.css", [
(
""".stats.n4{grid-template-columns:repeat(2, 1fr)}""",
"""/* A tile that opens something. The chevron rides on the label, not the value,
   so the figures stay aligned down the column. */
.stat[data-go]{cursor:pointer}
.stat[data-go]:active{transform:scale(.99)}
.stat[data-go] em{display:flex;align-items:center;justify-content:space-between;gap:6px}
.stat[data-go] em svg{flex:none;width:14px;height:14px;opacity:.75;margin-right:-2px}
.stats.n4{grid-template-columns:repeat(2, 1fr)}""",
"stat go css"),
(
""".hero .main{min-width:0}""",
""".hero .main{min-width:0}
.hero [data-go]{cursor:pointer}
.hero [data-go]:active{transform:scale(.99)}
.hero em svg{width:13px;height:13px;vertical-align:-1px;margin-left:3px;opacity:.7}""",
"hero go css"),
])
