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
  /** Balances, as of today whatever month is being looked at. */
  stats: Stat[];
  accounts: Row[];
  /** Every category a transaction can be moved to, for the picker. */
  picker: { id: string; name: string }[];
  /** The figures at the top of the page, each opened by its own tile. Same
   *  shape as a category page, so one renderer draws both. */
  breakdowns: Record<string, { name: string; caption: string; rows: Row[] }>;
  /** This month, the same shape `/finance/month` answers for any other — or,
   *  when Sure would not give this month's transactions, the reason why. A
   *  failed fetch is never drawn as a quiet month. */
  month: MonthView | MonthError;
  note?: string;
}

/** One calendar month of money in and out. See monthView. */
export interface MonthView {
  /** `YYYY-MM`, what the arrows send back. */
  key: string;
  /** "November 2026". */
  label: string;
  current: boolean;
  /** The neighbouring months, or null where there is nothing to go to: no
   *  later month than this one, and nothing in Sure before the earliest. */
  prev: string | null;
  next: string | null;
  /** In, out, and what was left. */
  stats: Stat[];
  spend: { total: string; label: string; rows: Row[] } | null;
  /** One entry per spending category, keyed by the slug its row links to. */
  categories: Record<string, { name: string; label: string; total: string; count: number; rows: Row[] }>;
  /** The month's own tiles (income, all spending), opened like a category. */
  breakdowns: Record<string, { name: string; caption: string; rows: Row[] }>;
  /** The transactions: the latest few for the month in progress (the old
   *  "Recent"), every one of them for a month that is over. */
  list: { title: string; caption: string; rows: Row[] };
  /** Said on the page when the month is incomplete for a known reason. */
  warning?: string;
}

export interface MonthError {
  key: string; label: string; current: boolean; prev: string | null; next: string | null;
  error: string;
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

/** The figures' own links. The page looks a link up in the categories first, so
 *  a category called "Income" must not take the figure's. */
const FIGURE_LINKS = ['income', 'all-spending', 'net-worth', 'assets', 'debts', 'liquid'];

/** One link per category. Two names can slug alike ("食費" and "交通" both have
 *  no ASCII at all), and sharing a link would show one's transactions under
 *  the other's name. Numbered in name order, so a month always gives the same. */
function categoryLinks(names: string[]): Map<string, string> {
  const taken = new Set(FIGURE_LINKS);
  const links = new Map<string, string>();
  for (const name of [...names].sort()) {
    let link = slug(name);
    for (let n = 2; taken.has(link); n++) link = `${slug(name)}-${n}`;
    taken.add(link);
    links.set(name, link);
  }
  return links;
}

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

// ---------------------------------------------------------------- months ---

/** `YYYY-MM` for the month a date falls in, by this server's own calendar —
 *  NOT toISOString's, which put the evening of the 1st in the month before
 *  for anyone west of Greenwich. */
export const monthKey = (d: Date): string =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;

/** A month someone asked for, or null if it is not one. */
export const parseMonth = (s: unknown): string | null =>
  typeof s === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(s) ? s : null;

/** The month `n` away from `key`. */
export function shiftMonth(key: string, n: number): string {
  const [y, m] = key.split('-').map(Number) as [number, number];
  const d = new Date(Date.UTC(y, m - 1 + n, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

/** First and last calendar day, inclusive, as Sure's filter wants them. The
 *  last day is computed, never `-31`: Sure answers a date that does not exist
 *  with a 500. */
export function monthRange(key: string): { start: string; end: string } {
  const [y, m] = key.split('-').map(Number) as [number, number];
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { start: `${key}-01`, end: `${key}-${String(last).padStart(2, '0')}` };
}

const monthLabel = (key: string, style: 'long' | 'month' = 'long'): string => {
  const [y, m] = key.split('-').map(Number) as [number, number];
  return new Date(Date.UTC(y, m - 1, 15)).toLocaleString('en-US', {
    month: 'long', ...(style === 'long' ? { year: 'numeric' } : {}), timeZone: 'UTC',
  });
};

/** The most pages one month may take. A month here is a hundred-odd rows; a
 *  month that needs more than this is reported as cut short, not hidden. */
const MAX_PAGES = 10;

/**
 * Every transaction Sure has dated inside one month, using its own date
 * filter rather than walking back from today, so a month from last summer
 * costs what this one does.
 *
 * Throws on anything that is not a transaction list: the caller turns that
 * into an error on the page, never into an empty month.
 */
export async function monthTxns(key: string): Promise<{ txns: Txn[]; total: number }> {
  const range = monthRange(key);
  const seen = new Map<string, Txn>();
  let total = 0;
  for (let page = 1, pages = 1; page <= Math.min(pages, MAX_PAGES); page++) {
    const d = (await sure.transactions(100, page, range)) as {
      transactions?: unknown; pagination?: { total_count?: number; total_pages?: number };
    };
    if (!d || !Array.isArray(d.transactions)) {
      throw new Error('Sure answered without a list of transactions');
    }
    // Keyed by id: a sync landing mid-walk shifts rows between pages, and a
    // row seen twice must not be counted twice.
    for (const t of d.transactions as Txn[]) seen.set(t.id, t);
    pages = Number(d.pagination?.total_pages) || 1;
    total = Number(d.pagination?.total_count) || 0;
  }
  return { txns: [...seen.values()], total };
}

/** Whether Sure holds anything dated before this month. One row, one call:
 *  the back arrow stops at the first month there is data for. */
async function hasEarlier(key: string): Promise<boolean> {
  const d = (await sure.transactions(1, 1, {
    start: '2000-01-01', end: monthRange(shiftMonth(key, -1)).end,
  })) as { pagination?: { total_count?: number } };
  return Number(d?.pagination?.total_count) > 0;
}

/** One transaction as a row: who, then when and where, then how much. The id
 *  rides along so a tap can move it to another category. */
const day = (iso: string): string =>
  new Date(`${iso}T12:00:00`).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
const txnRow = (t: Txn): Row => ({
  txn: t.id,
  name: t.merchant?.name ?? t.name,
  value: (t.signed_amount_cents > 0 ? '+' : '') + money(Math.abs(t.signed_amount_cents)),
  sub: [day(t.date), t.account ? splitName(t.account.name ?? '').name : null]
    .filter(Boolean).join(' · '),
  state: (t.signed_amount_cents > 0 ? 'ok' : undefined) as State | undefined,
});
const newestFirst = (a: Txn, b: Txn): number => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0);
const count = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

/**
 * One month, shaped. Pure: the transactions in, the page out, so the tests can
 * hand it a month without a Sure.
 *
 * Two things are classified as expenses but are not household spending, and
 * both have to go before any total is believable.
 *
 * A credit-card payment carries a `transfer` link to the card it pays off —
 * counting it would bill every swipe twice, once at the till and once at the
 * statement.
 *
 * A brokerage account's internal legs are the other one. A core-account sweep
 * reads as a four-figure expense and its matching redemption as four-figure
 * income; a SIMPLE IRA payroll deferral never touches this household's cash at
 * all. Sure drops tax-advantaged accounts from its own budget outright, but its
 * API exposes neither that flag nor the per-entry `excluded` one, so key off
 * the account type instead: nothing inside an investment account is money this
 * house can spend. The cost is the few dollars of dividends those accounts pay,
 * which are reinvested rather than spendable.
 */
export function monthView(
  key: string, all: Txn[],
  o: { today?: Date; earlier?: boolean; total?: number } = {},
): MonthView {
  const today = monthKey(o.today ?? new Date());
  const current = key === today;
  const { start, end } = monthRange(key);
  const txns = all.filter((t) => t.date >= start && t.date <= end).sort(newestFirst);
  const name = monthLabel(key, 'month');
  const label = monthLabel(key);
  // The month in progress keeps its old wording; one that is over is named
  // with its year, because "March" alone is ambiguous by next spring.
  const span = current ? `${name} so far` : label;

  const household = (t: Txn): boolean =>
    !t.transfer && t.account?.account_type !== 'investment';
  const real = txns.filter(household);
  const spendRows = real.filter((t) => t.classification === 'expense');
  const incomeTxns = real.filter((t) => t.classification === 'income');
  const income = incomeTxns.reduce((s, t) => s + Math.abs(t.signed_amount_cents), 0);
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
  const links = categoryLinks([...byCategory.keys()]);

  // Every category, biggest first — not a top-eight. The tail is small by
  // definition, and a list you can open is a list that should be complete.
  const categories: MonthView['categories'] = {};
  for (const [cat, g] of cats) {
    categories[links.get(cat)!] = {
      name: cat, label: span, total: money(g.cents), count: g.txns.length,
      rows: g.txns.map(txnRow),
    };
  }

  const left = income - spent;
  const shown = current ? txns.slice(0, 14) : txns;
  const view: MonthView = {
    key, label, current,
    prev: o.earlier === false ? null : shiftMonth(key, -1),
    next: current || key > today ? null : shiftMonth(key, 1),
    stats: [
      { label: 'Money in', value: money(income), sub: count(incomeTxns.length, 'transaction'),
        go: 'money/income' },
      { label: 'Money out', value: money(spent), sub: count(spendRows.length, 'transaction'),
        go: 'money/all-spending' },
      { label: current ? 'Left so far' : 'Left over', value: money(left),
        state: left < 0 ? 'warn' : 'ok' },
    ],
    categories,
    breakdowns: {
      income: {
        name: `Income in ${name}`,
        caption: `${span} · ${money(income)} · ${count(incomeTxns.length, 'transaction')}`,
        rows: incomeTxns.map(txnRow),
      },
      'all-spending': {
        name: `Spent in ${name}`,
        caption: `${span} · ${money(spent)} · ${count(spendRows.length, 'transaction')}`,
        rows: spendRows.map((t) => ({
          ...txnRow(t), sub: [day(t.date), t.category?.name ?? 'Uncategorised'].join(' · '),
        })),
      },
    },
    spend: cats.length
      ? {
        total: money(spent),
        label: span,
        rows: cats.map(([cat, g]) => ({
          name: cat,
          value: money(g.cents),
          pct: (g.cents / top) * 100,
          go: `money/${links.get(cat)!}`,
          sub: `${Math.round((g.cents / (spent || 1)) * 100)}% of spending · ${g.txns.length} txn${g.txns.length === 1 ? '' : 's'}`,
          // Whatever SimpleFIN did not label. Shown, because dropping it would
          // understate the month — but muted, because it is not a category.
          state: (cat === 'Uncategorised' ? 'idle' : undefined) as State | undefined,
        })),
      }
      : null,
    list: {
      title: current ? 'Recent' : 'Transactions',
      caption: current ? 'this month' : `${label} · ${count(txns.length, 'transaction')}`,
      rows: shown.map((t) => ({
        ...txnRow(t),
        sub: [day(t.date), t.category?.name, t.account ? splitName(t.account.name ?? '').name : null]
          .filter(Boolean).join(' · '),
      })),
    },
  };
  // Sure's own count, against what came back. The page says when they differ
  // rather than presenting a partial month as the whole of it.
  if (o.total !== undefined && o.total > all.length) {
    view.warning = `Only ${all.length} of the ${o.total} transactions Sure has for ${label} were read, `
      + 'so these totals are short.';
  }
  return view;
}

/**
 * Any one month, fetched and shaped — what `/finance/month` answers. A Sure
 * that cannot be reached throws, and the route says why; it never comes back
 * as a month with nothing in it.
 */
export async function moneyMonth(key: string, today = new Date()): Promise<MonthView> {
  const [{ txns, total }, earlier] = await Promise.all([
    monthTxns(key),
    // Only decides whether the back arrow is offered. If Sure will not say,
    // offer it: the month behind it will then say for itself what is wrong.
    hasEarlier(key).catch(() => true),
  ]);
  return monthView(key, txns, { today, earlier, total });
}

/** A month that could not be read, in the shape the page draws as an error. */
export function monthError(key: string, e: unknown, today = new Date()): MonthError {
  const current = key === monthKey(today);
  return {
    key, label: monthLabel(key), current,
    prev: shiftMonth(key, -1), next: current ? null : shiftMonth(key, 1),
    // fetch's own message is just "fetch failed"; the cause names the refusal.
    error: `Sure did not return ${monthLabel(key)}: ${String((e as Error)?.message ?? e)}`
      + ((e as { cause?: { code?: string } })?.cause?.code ? ` (${(e as { cause: { code: string } }).cause.code})` : ''),
  };
}

export async function moneyOverview(today = new Date()): Promise<Money> {
  const key = monthKey(today);
  const [accRes, month, catRes] = await Promise.all([
    sure.accounts() as Promise<{ accounts?: Account[]; pagination?: { total_count?: number } }>,
    moneyMonth(key, today).catch((e) => monthError(key, e, today)),
    // Only needed for the picker, so a failure here costs the ability to
    // recategorise, not the page.
    (sure.categories() as Promise<{ categories?: { id: string; name: string }[] }>)
      .catch(() => ({ categories: [] })),
  ]);
  const picker = (catRes.categories ?? [])
    .map((c) => ({ id: c.id, name: c.name }))
    .sort((a, b) => a.name.localeCompare(b.name));
  // Without every account there is no net worth to show, only a wrong one.
  if (!Array.isArray(accRes.accounts)) throw new Error('Sure answered without a list of accounts');
  const total = accRes.pagination?.total_count ?? 0;
  if (total > accRes.accounts.length) throw new Error(`Sure sent only ${accRes.accounts.length} of its ${total} accounts`);
  const accounts = accRes.accounts.filter((a) => a.status !== 'archived');

  const assets = accounts.filter((a) => a.classification === 'asset')
    .reduce((s, a) => s + a.balance_cents, 0);
  const debts = accounts.filter((a) => a.classification === 'liability')
    .reduce((s, a) => s + a.balance_cents, 0);
  const liquid = accounts
    .filter((a) => a.classification === 'asset' && LIQUID_SUBTYPES.has(a.subtype ?? ''))
    .reduce((s, a) => s + a.balance_cents, 0);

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
  const asOf = (total: string, n: number) => `as of today · ${total} · ${count(n, 'account')}`;
  const assetRows = group('asset', 'What you have');
  const debtRows = group('liability', 'What you owe');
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
  };

  return {
    net: money(assets - debts),
    liquid: money(liquid),
    breakdowns,
    stats: [
      { label: 'Assets', value: money(assets), go: 'money/assets' },
      { label: 'Debts', value: money(debts), state: debts > 0 ? 'warn' : 'ok', go: 'money/debts' },
    ],
    accounts: [...group('asset', 'What you have'), ...group('liability', 'What you owe')],
    picker,
    month,
    note: 'Sure on CT108, fed by SimpleFIN. Balances are as of each bank’s last sync, not live. '
      + 'Money in and out leave out transfers between your own accounts, so a card payment is not counted twice, '
      + 'and leave out trades inside your investment accounts, which are not money you can spend. '
      + 'Liquid is cash plus taxable investments — retirement accounts and the house are not in it.',
  };
}
