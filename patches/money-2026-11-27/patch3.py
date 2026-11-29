import io
p = "/opt/casa/web/assets/money-view.js"
s = io.open(p, encoding="utf-8").read()

old = "import { esc, rowsHtml, statsHtml } from './parts.js?v=21';"
new = "import { detailHead, esc, rowsHtml, statsHtml } from './parts.js?v=21';"
assert s.count(old) == 1
s = s.replace(old, new)

old2 = """/** What the tab shows before the passkey, and after a refusal. */"""
new2 = """/**
 * One category, opened from the Spending list. Every transaction behind the
 * number, newest first — the whole point of tapping the row is to find the
 * charge you did not recognise, so nothing is summarised or truncated here.
 */
export function moneyCategoryHtml(c) {
  return `${detailHead(c.name, `${esc(c.label)} · ${esc(c.total)} · ${c.count} transaction${c.count === 1 ? '' : 's'}`, 'Money')}
    <section class="block">
      ${rowsHtml(c.rows)}
    </section>`;
}

/** What the tab shows before the passkey, and after a refusal. */"""
assert s.count(old2) == 1
s = s.replace(old2, new2)
io.open(p, "w", encoding="utf-8").write(s)
print("money-view.js patched")

# ------------------------------------------------------------------ app.js
p = "/opt/casa/web/assets/app.js"
s = io.open(p, encoding="utf-8").read()

old = "import { moneyHtml, moneyLockedHtml } from './money-view.js?v=21';"
new = "import { moneyCategoryHtml, moneyHtml, moneyLockedHtml } from './money-view.js?v=21';"
assert s.count(old) == 1
s = s.replace(old, new)

old = """async function renderMoney() {
  const el = $('view-money');
  const paint = () => {
    el.innerHTML = MONEY.locked ? moneyLockedHtml(MONEY.err)
      : MONEY.data ? moneyHtml(MONEY.data)
      : `<p class="empty">${esc(MONEY.err || 'loading…')}</p>`;
  };
  el.onclick = (ev) => {
    if (ev.target.closest('[data-unlock]')) login({ stepUp: true, resume: { view: 'money' } });
  };
  paint();

  const r = await api('/api/v1/finance/overview');"""
new = """async function renderMoney(sub) {
  const el = $('view-money');
  const paint = () => {
    const cat = sub && MONEY.data && MONEY.data.categories ? MONEY.data.categories[sub] : null;
    el.innerHTML = MONEY.locked ? moneyLockedHtml(MONEY.err)
      : cat ? moneyCategoryHtml(cat)
      : MONEY.data ? moneyHtml(MONEY.data)
      : `<p class="empty">${esc(MONEY.err || 'loading…')}</p>`;
  };
  el.onclick = (ev) => {
    if (ev.target.closest('[data-unlock]')) return login({ stepUp: true, resume: { view: 'money' } });
    if (ev.target.closest('[data-back]')) return history.back();
    // A category row carries its own destination, so this stays true however
    // the categories are named or ordered.
    const go = ev.target.closest('[data-go]');
    if (go) location.hash = go.dataset.go;
  };
  paint();

  // A detail page is a view of the month the browser is already holding.
  // Re-fetching on every tap in and back would walk Sure's paginated
  // transactions four pages at a time for a number that cannot have changed.
  if (sub && MONEY.data) return;

  const r = await api('/api/v1/finance/overview');"""
assert s.count(old) == 1, "renderMoney block"
s = s.replace(old, new)

old = "  if (S.view === 'money') paint();"
new = "  if (S.view === 'money') paint();"
assert s.count(old) == 1

old = "  else if (view === 'money') renderMoney();"
new = "  else if (view === 'money') renderMoney(sub || null);"
assert s.count(old) == 1
s = s.replace(old, new)

io.open(p, "w", encoding="utf-8").write(s)
print("app.js patched")
