/**
 * The Money surface, shaped server-side like the Lab panels are.
 *
 * Sure's API is thorough and nested — `{accounts:{accounts:[…]}}`,
 * `{transactions:{transactions:[…],pagination:{}}}` — and it returns both cents
 * and pre-formatted strings. Everything here turns that into the small set of
 * shapes the UI already knows how to draw, so the browser never learns what a
 * `signed_amount_cents` is.
 *
 * This surface is admin-only AND step-up gated by the policy file. The gate is
 * in routes.ts; nothing in this file may be reached without passing it.
 */
import { sure } from './upstreams.js';

interface Stat { label: string; value: string; unit?: string; sub?: string; state?: State }
interface Row { name: string; value: string; sub?: string; pct?: number; state?: State; head?: boolean }
type State = 'ok' | 'warn' | 'bad' | 'idle';

export interface Money {
  net: string;
  stats: Stat[];
  accounts: Row[];
  spend: { total: string; label: string; rows: Row[] } | null;
  recent: Row[];
  note?: string;
}

interface Account {
  id: string; name: string; balance_cents: number; classification: 'asset' | 'liability';
  account_type: string; subtype?: string; status?: string; institution_name?: string;
  updated_at?: string;
}

interface Txn {
  id: string; date: string; amount_cents: number; signed_amount_cents: number;
  name: string; classification: 'expense' | 'income' | string;
  account?: { name?: string };
  category?: { name?: string; color?: string } | null;
  merchant?: { name?: string } | null;
  transfer?: unknown | null;
}

const money = (cents: number): string => {
  const v = Math.abs(cents) / 100;
  const s = v >= 10_000
    ? `$${Math.round(v).toLocaleString('en-US')}`
    : `$${v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  return cents < 0 ? `−${s}` : s;
};

/** "Chase Freedom Unlimited (4283)" → "Chase Freedom Unlimited" + the last 4. */
function splitName(name: string): { name: string; tail: string | null } {
  const m = /^(.*?)\s*\(([^)]{3,6})\)\s*$/.exec(name);
  return m ? { name: m[1]!, tail: m[2]! } : { name, tail: null };
}

const TYPE_LABEL: Record<string, string> = {
  depository: 'Cash', investment: 'Investment', credit_card: 'Credit card',
  loan: 'Loan', crypto: 'Crypto', other_asset: 'Asset', other_liability: 'Debt',
};

/**
 * Only worth a mention when it is old news. A row that says "synced today" on
 * every account is noise that pushes the useful part of the line off the end.
 */
const stale = (iso?: string): string | null => {
  if (!iso) return null;
  const days = Math.floor((Date.now() - Date.parse(iso)) / 86_400_000);
  return Number.isFinite(days) && days >= 2 ? `${days}d old` : null;
};

/**
 * Sure pages transactions 100 at a time. Walk forward only until the rows fall
 * out of the window asked for — a month of this household's spending is a few
 * hundred rows, and fetching every page would be rude to a Rails app on a
 * container with 2 GB.
 */
async function since(startISO: string, maxPages = 4): Promise<Txn[]> {
  const out: Txn[] = [];
  for (let page = 1; page <= maxPages; page++) {
    const d = (await sure.transactions(100, page)) as { transactions?: Txn[] };
    const rows = d.transactions ?? [];
    out.push(...rows);
    if (rows.length < 100) break;
    const oldest = rows[rows.length - 1]?.date ?? '';
    if (oldest && oldest < startISO) break;
  }
  return out;
}

export async function moneyOverview(): Promise<Money> {
  const monthStart = new Date();
  monthStart.setDate(1);
  const startISO = monthStart.toISOString().slice(0, 10);

  const [accRes, txns] = await Promise.all([
    sure.accounts() as Promise<{ accounts?: Account[] }>,
    since(startISO).catch(() => [] as Txn[]),
  ]);
  const accounts = (accRes.accounts ?? []).filter((a) => a.status !== 'archived');

  const assets = accounts.filter((a) => a.classification === 'asset')
    .reduce((s, a) => s + a.balance_cents, 0);
  const debts = accounts.filter((a) => a.classification === 'liability')
    .reduce((s, a) => s + a.balance_cents, 0);

  // This month, so far. A credit-card payment is classified as an expense but
  // carries a `transfer` link to the card it pays off — counting it would bill
  // every swipe twice, once at the till and once at the statement.
  const thisMonth = txns.filter((t) => t.date >= startISO);
  const real = thisMonth.filter((t) => !t.transfer);
  const spendRows = real.filter((t) => t.classification === 'expense');
  const income = real.filter((t) => t.classification === 'income')
    .reduce((s, t) => s + Math.abs(t.signed_amount_cents), 0);
  const spent = spendRows.reduce((s, t) => s + Math.abs(t.signed_amount_cents), 0);

  const byCategory = new Map<string, number>();
  for (const t of spendRows) {
    const k = t.category?.name ?? 'Uncategorised';
    byCategory.set(k, (byCategory.get(k) ?? 0) + Math.abs(t.signed_amount_cents));
  }
  const cats = [...byCategory.entries()].sort((a, b) => b[1] - a[1]);
  const top = cats[0]?.[1] ?? 1;

  const monthName = monthStart.toLocaleString('en-US', { month: 'long' });

  const group = (cls: 'asset' | 'liability', head: string): Row[] => {
    const rows = accounts.filter((a) => a.classification === cls)
      .sort((a, b) => b.balance_cents - a.balance_cents);
    if (!rows.length) return [];
    return [
      { name: head, value: '', head: true },
      ...rows.map((a) => {
        const n = splitName(a.name);
        return {
          name: n.name,
          value: money(a.balance_cents),
          sub: [a.institution_name, n.tail ? `··${n.tail}` : null,
                TYPE_LABEL[a.account_type] ?? a.account_type, stale(a.updated_at)]
            .filter(Boolean).join(' · '),
          state: (cls === 'liability' && a.balance_cents > 0 ? 'warn' : undefined) as State | undefined,
        };
      }),
    ];
  };

  return {
    net: money(assets - debts),
    stats: [
      { label: 'Assets', value: money(assets) },
      { label: 'Debts', value: money(debts), state: debts > 0 ? 'warn' : 'ok' },
      { label: `Spent in ${monthName}`, value: money(spent),
        sub: `${spendRows.length} transactions` },
      { label: `Income in ${monthName}`, value: money(income) },
    ],
    accounts: [...group('asset', 'What you have'), ...group('liability', 'What you owe')],
    spend: cats.length
      ? {
        total: money(spent),
        label: `${monthName} so far`,
        rows: cats.slice(0, 8).map(([name, cents]) => ({
          name,
          value: money(cents),
          pct: (cents / top) * 100,
          sub: `${Math.round((cents / (spent || 1)) * 100)}% of spending`,
          // Whatever SimpleFIN did not label. Shown, because dropping it would
          // understate the month — but muted, because it is not a category.
          state: (name === 'Uncategorised' ? 'idle' : undefined) as State | undefined,
        })),
      }
      : null,
    recent: thisMonth.slice(0, 14).map((t) => ({
      name: t.merchant?.name ?? t.name,
      value: (t.signed_amount_cents > 0 ? '+' : '') + money(Math.abs(t.signed_amount_cents)),
      sub: [new Date(`${t.date}T12:00:00`).toLocaleDateString([], { month: 'short', day: 'numeric' }),
            t.category?.name, t.account ? splitName(t.account.name ?? '').name : null]
        .filter(Boolean).join(' · '),
      state: (t.signed_amount_cents > 0 ? 'ok' : undefined) as State | undefined,
    })),
    note: 'Sure on CT108, fed by SimpleFIN. Balances are as of each bank’s last sync, not live. '
      + 'Spending leaves out transfers between your own accounts, so a card payment is not counted twice.',
  };
}
