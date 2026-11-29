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

interface Stat { label: string; value: string; unit?: string; sub?: string; state?: State; go?: string }
interface Row { name: string; value: string; sub?: string; pct?: number; state?: State; head?: boolean; go?: string; txn?: string }
type State = 'ok' | 'warn' | 'bad' | 'idle';

export interface Money {
  net: string;
  /** Spendable without a penalty or an unusual sale. See LIQUID_SUBTYPES. */
  liquid: string;
  stats: Stat[];
  accounts: Row[];
  spend: { total: string; label: string; rows: Row[] } | null;
  /** One entry per spending category, keyed by the slug its row links to. */
  categories: Record<string, { name: string; label: string; total: string; count: number; rows: Row[] }>;
  /** Every category a transaction can be moved to, for the picker. */
  picker: { id: string; name: string }[];
  /** The figures at the top of the page, each opened by its own tile. Same
   *  shape as a category page, so one renderer draws both. */
  breakdowns: Record<string, { name: string; caption: string; rows: Row[] }>;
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
  account?: { name?: string; account_type?: string };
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

/** "Dining & Restaurants" → "dining-restaurants". The client never computes
 *  this; it just follows the `go` it is handed. */
const slug = (name: string): string =>
  name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'other';

/**
 * What could be reached in a week without a penalty or a sale that is not
 * ordinary: cash, plus investments held in a taxable account.
 *
 * Keyed off `subtype`, which Sure's accounts API does expose — unlike the
 * tax-advantaged flag its own budget uses. Listed positively rather than
 * excluding retirement types, so an account whose subtype is unrecognised
 * (or missing) is left OUT: under-counting what you can spend is the safe
 * direction to be wrong in. `hsa` and `cd` are deliberately absent — one is
 * spendable only on health, the other is locked until it matures.
 */
/** Plain words for the subtypes this household actually has. */
const SUBTYPE_LABEL: Record<string, string> = {
  checking: 'Checking', savings: 'Savings', money_market: 'Money market',
  brokerage: 'Brokerage', ira: 'Traditional IRA', roth_ira: 'Roth IRA',
  simple_ira: 'SIMPLE IRA', '401k': '401(k)', hsa: 'HSA', cd: 'Certificate of deposit',
  single_family_home: 'Single family home',
};

/** Why an asset is left out, said plainly on the Liquid page. */
const WHY_NOT_LIQUID: Record<string, string> = {
  ira: 'retirement — a penalty to reach before 59½',
  roth_ira: 'retirement — a penalty to reach before 59½',
  simple_ira: 'retirement — a penalty to reach before 59½',
  '401k': 'retirement — a penalty to reach before 59½',
  hsa: 'spendable on health costs only',
  cd: 'locked until it matures',
  single_family_home: 'you would have to sell it',
};

const LIQUID_SUBTYPES = new Set([
  'checking', 'savings', 'money_market',
  'brokerage', 'mutual_fund', 'non-registered', 'ugma', 'utma',
]);

const TYPE_LABEL: Record<string, string> = {
  depository: 'Cash', investment: 'Investment', credit_card: 'Credit card',
  loan: 'Loan', crypto: 'Crypto', other_asset: 'Asset', other_liability: 'Debt',
  property: 'Property', vehicle: 'Vehicle',
};

/**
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

  const [accRes, txns, catRes] = await Promise.all([
    sure.accounts() as Promise<{ accounts?: Account[] }>,
    since(startISO).catch(() => [] as Txn[]),
    // Only needed for the picker, so a failure here costs the ability to
    // recategorise, not the page.
    (sure.categories() as Promise<{ categories?: { id: string; name: string }[] }>)
      .catch(() => ({ categories: [] })),
  ]);
  const picker = (catRes.categories ?? [])
    .map((c) => ({ id: c.id, name: c.name }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const accounts = (accRes.accounts ?? []).filter((a) => a.status !== 'archived');

  const assets = accounts.filter((a) => a.classification === 'asset')
    .reduce((s, a) => s + a.balance_cents, 0);
  const debts = accounts.filter((a) => a.classification === 'liability')
    .reduce((s, a) => s + a.balance_cents, 0);
  const liquid = accounts
    .filter((a) => a.classification === 'asset' && LIQUID_SUBTYPES.has(a.subtype ?? ''))
    .reduce((s, a) => s + a.balance_cents, 0);

  // This month, so far. Two things are classified as expenses but are not
  // household spending, and both have to go before any total is believable.
  //
  // A credit-card payment carries a `transfer` link to the card it pays off —
  // counting it would bill every swipe twice, once at the till and once at the
  // statement.
  //
  // A brokerage account's internal legs are the other one. A core-account sweep
  // reads as a four-figure expense and its matching redemption as four-figure
  // income; a SIMPLE IRA payroll deferral never touches this household's cash
  // at all. Sure drops tax-advantaged accounts from its own budget outright,
  // but its API exposes neither that flag nor the per-entry `excluded` one, so
  // key off the account type instead: nothing inside an investment account is
  // money this house can spend. The cost is the few dollars of dividends those
  // accounts pay, which are reinvested rather than spendable.
  const thisMonth = txns.filter((t) => t.date >= startISO);
  const household = (t: Txn): boolean =>
    !t.transfer && t.account?.account_type !== 'investment';
  const real = thisMonth.filter(household);
  const spendRows = real.filter((t) => t.classification === 'expense');
  const income = real.filter((t) => t.classification === 'income')
    .reduce((s, t) => s + Math.abs(t.signed_amount_cents), 0);
  const spent = spendRows.reduce((s, t) => s + Math.abs(t.signed_amount_cents), 0);

  // Grouped once, and the transactions are kept rather than summed away: the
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
  const top = cats[0]?.[1].cents ?? 1;

  const monthName = monthStart.toLocaleString('en-US', { month: 'long' });

  /** One transaction as a row: who, then when and where, then how much. The
   *  id rides along so a tap can move it to another category. */
  const txnRow = (t: Txn): Row => ({
    txn: t.id,
    name: t.merchant?.name ?? t.name,
    value: (t.signed_amount_cents > 0 ? '+' : '') + money(Math.abs(t.signed_amount_cents)),
    sub: [new Date(`${t.date}T12:00:00`).toLocaleDateString([], { month: 'short', day: 'numeric' }),
          t.account ? splitName(t.account.name ?? '').name : null]
      .filter(Boolean).join(' \u00b7 '),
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
  }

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
                TYPE_LABEL[a.account_type] ?? a.account_type, quiet(a.updated_at)]
            .filter(Boolean).join(' · '),
          state: (cls === 'liability' && a.balance_cents > 0 ? 'warn' : undefined) as State | undefined,
        };
      }),
    ];
  };

  // The top figures, each one openable. Built from rows the page already has,
  // so opening one is a redraw rather than another walk through Sure.
  const liquidRows = accounts.filter((a) => a.classification === 'asset');
  const count = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;
  const asOf = (total: string, n: number) => `as of today · ${total} · ${count(n, 'account')}`;
  const assetRows = group('asset', 'What you have');
  const debtRows = group('liability', 'What you owe');
  const incomeTxns = real.filter((t) => t.classification === 'income');
  const breakdowns: Money['breakdowns'] = {
    'net-worth': {
      name: 'Net worth',
      caption: `${money(assets)} of assets less ${money(debts)} of debts`,
      rows: [...assetRows, ...debtRows],
    },
    assets: {
      name: 'Assets',
      caption: asOf(money(assets), assetRows.length - 1),
      rows: assetRows.slice(1),
    },
    debts: {
      name: 'Debts',
      caption: asOf(money(debts), debtRows.length - 1),
      rows: debtRows.slice(1),
    },
    liquid: {
      name: 'Liquid',
      caption: asOf(money(liquid), liquidRows.filter((a) => LIQUID_SUBTYPES.has(a.subtype ?? '')).length),
      // Both halves, because "why is my own money not in this number" is the
      // question the page exists to answer.
      rows: [
        { name: 'Counted', value: '', head: true },
        ...liquidRows.filter((a) => LIQUID_SUBTYPES.has(a.subtype ?? ''))
          .sort((a, b) => b.balance_cents - a.balance_cents)
          .map((a) => ({
            name: splitName(a.name).name,
            value: money(a.balance_cents),
            sub: [a.institution_name, SUBTYPE_LABEL[a.subtype ?? ''] ?? a.subtype].filter(Boolean).join(' · '),
          })),
        { name: 'Not counted', value: '', head: true },
        ...liquidRows.filter((a) => !LIQUID_SUBTYPES.has(a.subtype ?? ''))
          .sort((a, b) => b.balance_cents - a.balance_cents)
          .map((a) => ({
            name: splitName(a.name).name,
            value: money(a.balance_cents),
            sub: WHY_NOT_LIQUID[a.subtype ?? ''] ?? 'not readily spendable',
            state: 'idle' as State,
          })),
      ],
    },
    income: {
      name: `Income in ${monthName}`,
      caption: `${monthName} so far · ${money(income)} · ${count(incomeTxns.length, 'transaction')}`,
      rows: [...incomeTxns].sort((a, b) => (a.date < b.date ? 1 : -1)).map(txnRow),
    },
    'all-spending': {
      name: `Spent in ${monthName}`,
      caption: `${monthName} so far · ${money(spent)} · ${count(spendRows.length, 'transaction')}`,
      rows: [...spendRows].sort((a, b) => (a.date < b.date ? 1 : -1)).map((t) => ({
        ...txnRow(t),
        sub: [new Date(`${t.date}T12:00:00`).toLocaleDateString([], { month: 'short', day: 'numeric' }),
              t.category?.name ?? 'Uncategorised'].join(' · '),
      })),
    },
  };

  return {
    net: money(assets - debts),
    liquid: money(liquid),
    breakdowns,
    stats: [
      { label: 'Assets', value: money(assets), go: 'money/assets' },
      { label: 'Debts', value: money(debts), state: debts > 0 ? 'warn' : 'ok', go: 'money/debts' },
      { label: `Spent in ${monthName}`, value: money(spent),
        sub: `${spendRows.length} transactions`, go: 'money/all-spending' },
      { label: `Income in ${monthName}`, value: money(income), go: 'money/income' },
    ],
    accounts: [...group('asset', 'What you have'), ...group('liability', 'What you owe')],
    categories,
    picker,
    spend: cats.length
      ? {
        total: money(spent),
        label: `${monthName} so far`,
        rows: cats.map(([name, g]) => ({
          name,
          value: money(g.cents),
          pct: (g.cents / top) * 100,
          go: `money/${slug(name)}`,
          sub: `${Math.round((g.cents / (spent || 1)) * 100)}% of spending \u00b7 ${g.txns.length} txn${g.txns.length === 1 ? '' : 's'}`,
          // Whatever SimpleFIN did not label. Shown, because dropping it would
          // understate the month — but muted, because it is not a category.
          state: (name === 'Uncategorised' ? 'idle' : undefined) as State | undefined,
        })),
      }
      : null,
    recent: thisMonth.slice(0, 14).map((t) => ({
      ...txnRow(t),
      sub: [new Date(`${t.date}T12:00:00`).toLocaleDateString([], { month: 'short', day: 'numeric' }),
            t.category?.name, t.account ? splitName(t.account.name ?? '').name : null]
        .filter(Boolean).join(' · '),
    })),
    note: 'Sure on CT108, fed by SimpleFIN. Balances are as of each bank’s last sync, not live. '
      + 'Spending leaves out transfers between your own accounts, so a card payment is not counted twice, '
      + 'and leaves out trades inside your investment accounts, which are not money you can spend. '
      + 'Liquid is cash plus taxable investments — retirement accounts and the house are not in it.',
  };
}
