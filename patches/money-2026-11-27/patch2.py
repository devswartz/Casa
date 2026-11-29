import io
p = "/opt/casa/src/money.ts"
s = io.open(p, encoding="utf-8").read()
def sub(old, new, label):
    global s
    assert s.count(old) == 1, "not found / not unique: " + label
    s = s.replace(old, new)

# --- Row gains a destination, Money gains the per-category breakdown ---
sub(
"interface Row { name: string; value: string; sub?: string; pct?: number; state?: State; head?: boolean }",
"interface Row { name: string; value: string; sub?: string; pct?: number; state?: State; head?: boolean; go?: string }",
"Row")

sub(
"""  spend: { total: string; label: string; rows: Row[] } | null;
  recent: Row[];""",
"""  spend: { total: string; label: string; rows: Row[] } | null;
  /** One entry per spending category, keyed by the slug its row links to. */
  categories: Record<string, { name: string; label: string; total: string; count: number; rows: Row[] }>;
  recent: Row[];""",
"Money iface")

# --- the staleness label was measuring the wrong clock ---
sub(
"""/**
 * Only worth a mention when it is old news. A row that says "synced today" on
 * every account is noise that pushes the useful part of the line off the end.
 */
const stale = (iso?: string): string | null => {
  if (!iso) return null;
  const days = Math.floor((Date.now() - Date.parse(iso)) / 86_400_000);
  return Number.isFinite(days) && days >= 2 ? `${days}d old` : null;
};""",
"""/**
 * How long this account has sat still.
 *
 * NOT how long since it synced — this used to say "16d old" next to cards that
 * had synced an hour earlier, which reads as a broken connection. `updated_at`
 * is ActiveRecord's row-touch time: a card with no new charges and an unchanged
 * balance is never written, so the timestamp stops moving while the sync keeps
 * succeeding. Sure's API exposes no last-synced-at, so the honest thing to
 * report is the quiet, not the sync. Seven days, because a card going a few
 * days without a charge is not news.
 */
const quiet = (iso?: string): string | null => {
  if (!iso) return null;
  const days = Math.floor((Date.now() - Date.parse(iso)) / 86_400_000);
  return Number.isFinite(days) && days >= 7 ? `no change in ${days}d` : null;
};""",
"stale fn")

sub("                TYPE_LABEL[a.account_type] ?? a.account_type, stale(a.updated_at)]",
    "                TYPE_LABEL[a.account_type] ?? a.account_type, quiet(a.updated_at)]",
    "stale call")

# --- a category row needs a stable destination ---
sub(
"""const TYPE_LABEL: Record<string, string> = {""",
"""/** "Dining & Restaurants" → "dining-restaurants". The client never computes
 *  this; it just follows the `go` it is handed. */
const slug = (name: string): string =>
  name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'other';

const TYPE_LABEL: Record<string, string> = {""",
"slug")

# --- keep the transactions per category, not just the totals ---
sub(
"""  const byCategory = new Map<string, number>();
  for (const t of spendRows) {
    const k = t.category?.name ?? 'Uncategorised';
    byCategory.set(k, (byCategory.get(k) ?? 0) + Math.abs(t.signed_amount_cents));
  }
  const cats = [...byCategory.entries()].sort((a, b) => b[1] - a[1]);
  const top = cats[0]?.[1] ?? 1;""",
"""  // Grouped once, and the transactions are kept rather than summed away: the
  // detail page is a tap on a row the browser already has, not a second round
  // trip to a Rails app that would have to re-read the whole month to answer.
  const byCategory = new Map<string, { cents: number; txns: Txn[] }>();
  for (const t of spendRows) {
    const k = t.category?.name ?? 'Uncategorised';
    const g = byCategory.get(k) ?? { cents: 0, txns: [] };
    g.cents += Math.abs(t.signed_amount_cents);
    g.txns.push(t);
    byCategory.set(k, g);
  }
  const cats = [...byCategory.entries()].sort((a, b) => b[1].cents - a[1].cents);
  const top = cats[0]?.[1].cents ?? 1;""",
"byCategory")

# --- the month's transactions, drawn the same way wherever they appear ---
sub(
"""  const monthName = monthStart.toLocaleString('en-US', { month: 'long' });""",
"""  const monthName = monthStart.toLocaleString('en-US', { month: 'long' });

  /** One transaction as a row: who, then when and where, then how much. */
  const txnRow = (t: Txn): Row => ({
    name: t.merchant?.name ?? t.name,
    value: (t.signed_amount_cents > 0 ? '+' : '') + money(Math.abs(t.signed_amount_cents)),
    sub: [new Date(`${t.date}T12:00:00`).toLocaleDateString([], { month: 'short', day: 'numeric' }),
          t.account ? splitName(t.account.name ?? '').name : null]
      .filter(Boolean).join(' \\u00b7 '),
    state: (t.signed_amount_cents > 0 ? 'ok' : undefined) as State | undefined,
  });

  // Every category, biggest first — not a top-eight. The tail is small by
  // definition, and a list you can open is a list that should be complete.
  const categories: Money['categories'] = {};
  for (const [name, g] of cats) {
    categories[slug(name)] = {
      name,
      label: `${monthName} so far`,
      total: money(g.cents),
      count: g.txns.length,
      rows: [...g.txns].sort((a, b) => (a.date < b.date ? 1 : -1)).map(txnRow),
    };
  }""",
"txnRow + categories")

sub(
"""    spend: cats.length
      ? {
        total: money(spent),
        label: `${monthName} so far`,
        rows: cats.slice(0, 8).map(([name, cents]) => ({
          name,
          value: money(cents),
          pct: (cents / top) * 100,
          sub: `${Math.round((cents / (spent || 1)) * 100)}% of spending`,""",
"""    categories,
    spend: cats.length
      ? {
        total: money(spent),
        label: `${monthName} so far`,
        rows: cats.map(([name, g]) => ({
          name,
          value: money(g.cents),
          pct: (g.cents / top) * 100,
          go: `money/${slug(name)}`,
          sub: `${Math.round((g.cents / (spent || 1)) * 100)}% of spending \\u00b7 ${g.txns.length} txn${g.txns.length === 1 ? '' : 's'}`,""",
"spend rows")

sub(
"""    recent: thisMonth.slice(0, 14).map((t) => ({
      name: t.merchant?.name ?? t.name,
      value: (t.signed_amount_cents > 0 ? '+' : '') + money(Math.abs(t.signed_amount_cents)),
      sub: [new Date(`${t.date}T12:00:00`).toLocaleDateString([], { month: 'short', day: 'numeric' }),
            t.category?.name, t.account ? splitName(t.account.name ?? '').name : null]
        .filter(Boolean).join(' · '),
      state: (t.signed_amount_cents > 0 ? 'ok' : undefined) as State | undefined,
    })),""",
"""    recent: thisMonth.slice(0, 14).map((t) => ({
      ...txnRow(t),
      sub: [new Date(`${t.date}T12:00:00`).toLocaleDateString([], { month: 'short', day: 'numeric' }),
            t.category?.name, t.account ? splitName(t.account.name ?? '').name : null]
        .filter(Boolean).join(' · '),
    })),""",
"recent")

io.open(p, "w", encoding="utf-8").write(s)
print("money.ts patched")
