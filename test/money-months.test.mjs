/*
 * Money, month by month (src/money.ts, web/assets/money-view.js): the month
 * selector, Sure's date-range filter, and the rule that a month Sure would not
 * give back is an error on the page, never an empty month. Synthetic data only;
 * global fetch stands in for Sure.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

process.env.CASA_SURE_URL = 'http://sure.test';
process.env.CASA_SURE_KEY = 'test-key';
const M = await import('../dist/money.js');
const V = await import('../web/assets/money-view.js');

const TODAY = new Date(2026, 11, 14, 20, 30); // 14 Dec 2026, evening, local
let n = 0;
const txn = (date, cents, o = {}) => ({
  id: `00000000-0000-0000-0000-${String(++n).padStart(12, '0')}`,
  date, amount_cents: Math.abs(cents), signed_amount_cents: cents,
  name: o.name ?? `Payee ${n}`, classification: cents < 0 ? 'expense' : 'income',
  account: { name: o.account ?? 'Chase Checking (1234)', account_type: o.type ?? 'depository' },
  category: o.cat === null ? null : { name: o.cat ?? 'Groceries' },
  merchant: o.merchant ? { name: o.merchant } : null,
  transfer: o.transfer ?? null,
  ...o.extra,
});

// ------------------------------------------------------------- calendar ---

test('month keys, ranges and steps are calendar-true', () => {
  assert.deepEqual(M.monthRange('2026-06'), { start: '2026-06-01', end: '2026-06-30' },
    'a 30-day month ends on the 30th — Sure 500s on 2026-06-31');
  assert.deepEqual(M.monthRange('2026-02'), { start: '2026-02-01', end: '2026-02-28' });
  assert.deepEqual(M.monthRange('2028-02'), { start: '2028-02-01', end: '2028-02-29' });
  assert.deepEqual(M.monthRange('2026-12'), { start: '2026-12-01', end: '2026-12-31' });
  assert.equal(M.shiftMonth('2026-01', -1), '2025-12');
  assert.equal(M.shiftMonth('2026-12', 1), '2027-01');
  assert.equal(M.monthKey(new Date(2026, 11, 1, 23, 59)), '2026-12', 'the evening of the 1st is still this month');
  for (const bad of ['2026-13', '2026-1', '26-01', '2026-00', '', null, undefined, '2026-01-01', ['2026-01']]) {
    assert.equal(M.parseMonth(bad), null, String(bad));
  }
  assert.equal(M.parseMonth('2026-11'), '2026-11');
  // the client steps months the same way, with no network
  assert.equal(V.shiftMonth('2026-01', -1), '2025-12');
  assert.deepEqual(V.monthStub('2026-11', '2026-12'),
    { key: '2026-11', label: 'November 2026', current: false, loading: true, prev: '2026-10', next: '2026-12' });
  assert.equal(V.monthStub('2026-12', '2026-12').next, null, 'nothing after this month');
});

// ----------------------------------------------------------- the month ---

const NOV = [
  txn('2026-11-30', -4200, { merchant: 'Hy-Vee', cat: 'Groceries' }),
  txn('2026-11-20', 250000, { name: 'Payroll', cat: 'Income' }),
  txn('2026-11-15', -1500, { merchant: 'Chipotle', cat: 'Dining' }),
  txn('2026-11-10', -800, { cat: null }),
  txn('2026-11-05', -6100, { merchant: 'Aldi', cat: 'Groceries' }),
  // not household money: a card payment and a brokerage sweep
  txn('2026-11-25', -90000, { name: 'Card payment', transfer: { id: 'x' } }),
  txn('2026-11-02', -500000, { name: 'Sweep', type: 'investment' }),
  // outside the month: Sure's filter is trusted, but a stray row must not count
  txn('2026-10-31', -99999, { cat: 'Groceries' }),
];

test('a past month: in, out, left over, every category and every transaction', () => {
  const m = M.monthView('2026-11', NOV, { today: TODAY, earlier: true, total: NOV.length });
  assert.equal(m.key, '2026-11');
  assert.equal(m.label, 'November 2026');
  assert.equal(m.current, false);
  assert.equal(m.prev, '2026-10');
  assert.equal(m.next, '2026-12');
  assert.deepEqual(m.stats.map((s) => [s.label, s.value]), [
    ['Money in', '$2,500.00'], ['Money out', '$126.00'], ['Left over', '$2,374.00']]);
  assert.equal(m.stats[1].sub, '4 transactions', 'transfer and sweep are not spending');
  // categories, biggest first; Uncategorised kept but muted
  assert.deepEqual(m.spend.rows.map((r) => [r.name, r.value]),
    [['Groceries', '$103.00'], ['Dining', '$15.00'], ['Uncategorised', '$8.00']]);
  assert.equal(m.spend.label, 'November 2026');
  assert.equal(m.spend.rows[2].state, 'idle');
  assert.equal(m.categories.groceries.rows.length, 2);
  assert.equal(m.categories.groceries.label, 'November 2026');
  // the list: every transaction in the month, newest first, out-of-month dropped
  assert.equal(m.list.title, 'Transactions');
  assert.equal(m.list.rows.length, 7);
  assert.equal(m.list.caption, 'November 2026 · 7 transactions');
  assert.deepEqual(m.list.rows.slice(0, 2).map((r) => [r.name, r.value, r.sub.split(' · ')[0]]),
    [['Hy-Vee', '$42.00', 'Nov 30'], ['Card payment', '$900.00', 'Nov 25']]);
  assert.equal(m.list.rows[2].value, '+$2,500.00');
  assert.ok(m.list.rows.every((r) => r.txn), 'each row can still be recategorised');
  assert.equal(m.breakdowns.income.rows.length, 1);
  assert.equal(m.breakdowns['all-spending'].name, 'Spent in November');
  assert.equal(m.warning, undefined);
});

test('the month in progress keeps "Recent", fourteen rows, and has no later month', () => {
  const many = Array.from({ length: 20 }, (_, i) => txn(`2026-12-${String(i + 1).padStart(2, '0')}`, -100));
  const m = M.monthView('2026-12', many, { today: TODAY });
  assert.equal(m.current, true);
  assert.equal(m.next, null);
  assert.equal(m.list.title, 'Recent');
  assert.equal(m.list.caption, 'this month');
  assert.equal(m.list.rows.length, 14);
  assert.equal(m.list.rows[0].sub.split(' · ')[0], 'Dec 20', 'newest first');
  assert.equal(m.spend.label, 'December so far');
  assert.equal(m.stats[2].label, 'Left so far');
  assert.equal(m.stats[2].state, 'warn', 'more out than in');
});

test('the back arrow stops where Sure has nothing earlier; a short read says so', () => {
  const m = M.monthView('2026-05', [txn('2026-05-29', -100)], { today: TODAY, earlier: false, total: 3 });
  assert.equal(m.prev, null);
  assert.match(m.warning, /Only 1 of the 3 transactions Sure has for May 2026/);
});

// ------------------------------------------------------- against "Sure" ---

function fakeSure(handler) {
  const calls = [];
  const orig = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const u = new URL(String(url));
    calls.push({ u, key: init?.headers?.['X-Api-Key'] });
    const out = await handler(u);
    if (out instanceof Error) throw out;
    if (typeof out === 'number') return new Response('{"error":"internal_server_error"}', { status: out });
    return Response.json(out);
  };
  return { calls, restore: () => { globalThis.fetch = orig; } };
}

const page = (rows, page, perPage, total) => ({
  transactions: rows, pagination: { page, per_page: perPage, total_count: total, total_pages: Math.max(1, Math.ceil(total / perPage)) },
});

test('a month is read with Sure\'s date filter, every page, each row once', async () => {
  const all = Array.from({ length: 230 }, (_, i) => txn(`2026-10-${String((i % 31) + 1).padStart(2, '0')}`, -100));
  const s = fakeSure((u) => {
    const pp = Number(u.searchParams.get('per_page'));
    if (pp === 1) return page([all[0]], 1, 1, 50); // "anything earlier?"
    const p = Number(u.searchParams.get('page'));
    // Sure serves the last page again for a page past the end; never ask for one
    assert.ok(p <= 3, `asked for page ${p} of 3`);
    // a row repeated across pages (a sync landing mid-walk) is counted once
    const rows = all.slice((p - 1) * 100, p * 100);
    if (p === 2) rows.push(all[0]);
    return page(rows, p, 100, all.length);
  });
  try {
    const m = await M.moneyMonth('2026-10', TODAY);
    const reads = s.calls.filter((c) => c.u.searchParams.get('per_page') === '100');
    assert.equal(reads.length, 3);
    for (const c of reads) {
      assert.equal(c.u.pathname, '/api/v1/transactions');
      assert.equal(c.u.searchParams.get('start_date'), '2026-10-01');
      assert.equal(c.u.searchParams.get('end_date'), '2026-10-31');
      assert.equal(c.key, 'test-key');
    }
    const probe = s.calls.find((c) => c.u.searchParams.get('per_page') === '1');
    assert.equal(probe.u.searchParams.get('end_date'), '2026-09-30', 'earlier = up to the day before');
    assert.equal(m.list.rows.length, 230);
    assert.equal(m.stats[1].value, '$230.00');
    assert.equal(m.prev, '2026-09');
    assert.equal(m.warning, undefined);
  } finally { s.restore(); }
});

test('a Sure that fails is an error with the reason, never an empty month', async () => {
  const s = fakeSure(() => 500);
  try {
    await assert.rejects(M.moneyMonth('2026-10', TODAY), /-> 500/);
  } finally { s.restore(); }
  const t = fakeSure(() => ({ error: 'not a list' }));
  try {
    await assert.rejects(M.moneyMonth('2026-10', TODAY), /without a list of transactions/);
  } finally { t.restore(); }
  const e = M.monthError('2026-10', Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } }), TODAY);
  assert.equal(e.error, 'Sure did not return October 2026: fetch failed (ECONNREFUSED)');
  assert.equal(e.prev, '2026-09');
  assert.equal(e.next, '2026-11', 'the arrows still work on an error');
  const html = V.monthHtml(e);
  assert.match(html, /role="alert">Sure did not return October 2026: fetch failed \(ECONNREFUSED\)/);
  assert.doesNotMatch(html, /no transactions/);
});

test('the overview keeps its balances when this month cannot be read, and says why', async () => {
  const s = fakeSure((u) => {
    if (u.pathname.endsWith('/accounts')) {
      return { accounts: [{ id: 'a', name: 'Checking (1234)', balance_cents: 100000, classification: 'asset',
        account_type: 'depository', subtype: 'checking' }] };
    }
    if (u.pathname.endsWith('/categories')) return { categories: [] };
    return 503;
  });
  try {
    const d = await M.moneyOverview(TODAY);
    assert.equal(d.net, '$1,000.00');
    assert.equal(d.month.key, '2026-12');
    assert.match(d.month.error, /^Sure did not return December 2026: .*-> 503/);
    const html = V.moneyHtml(d);
    assert.match(html, /role="alert">Sure did not return December 2026/);
    assert.match(html, /\$1,000\.00/);
    assert.doesNotMatch(html, /Money out/, 'no zero totals drawn over a failure');
  } finally { s.restore(); }
});

test('the overview asks Sure for this month only, by date', async () => {
  const s = fakeSure((u) => {
    if (u.pathname.endsWith('/accounts')) return { accounts: [] };
    if (u.pathname.endsWith('/categories')) return { categories: [{ id: 'c', name: 'Dining' }] };
    return page(u.searchParams.get('per_page') === '1' ? [] : [txn('2026-12-01', -500, { cat: 'Dining' })], 1, 100, 1);
  });
  try {
    const d = await M.moneyOverview(TODAY);
    const read = s.calls.find((c) => c.u.pathname.endsWith('/transactions') && c.u.searchParams.get('per_page') === '100');
    assert.equal(read.u.searchParams.get('start_date'), '2026-12-01');
    assert.equal(read.u.searchParams.get('end_date'), '2026-12-31');
    assert.equal(d.month.current, true);
    assert.equal(d.month.stats[1].value, '$5.00');
    assert.deepEqual(d.stats.map((x) => x.label), ['Assets', 'Debts']);
    assert.deepEqual(d.picker, [{ id: 'c', name: 'Dining' }]);
  } finally { s.restore(); }
});

test('a Sure answer without accounts is an error, never a net worth of $0', async () => {
  for (const answer of [{}, { accounts: null }, { error: 'x' }, []]) {
    const s = fakeSure((u) => (u.pathname.endsWith('/accounts') ? answer
      : u.pathname.endsWith('/categories') ? { categories: [] } : page([], 1, 100, 0)));
    try { await assert.rejects(M.moneyOverview(TODAY), /without a list of accounts/, JSON.stringify(answer)); } finally { s.restore(); }
  }
});

test('a Sure answer with only some of the accounts is an error, not a smaller net worth', async () => {
  const one = { id: 'a', name: 'A', balance_cents: 100, classification: 'asset', account_type: 'depository', subtype: 'checking' };
  const s = fakeSure((u) => (u.pathname.endsWith('/accounts') ? { accounts: [one], pagination: { total_count: 26 } }
    : u.pathname.endsWith('/categories') ? { categories: [] } : page([], 1, 100, 0)));
  try { await assert.rejects(M.moneyOverview(TODAY), /only 1 of its 26 accounts/); } finally { s.restore(); }
});

test('assets, debts and liquid add up, and archived accounts are left out', async () => {
  const acc = (id, cents, classification, subtype, o = {}) => ({ id, name: `Acct ${id}`, balance_cents: cents, classification, account_type: 'depository', subtype, ...o });
  const s = fakeSure((u) => {
    if (u.pathname.endsWith('/accounts')) {
      return { accounts: [acc('a', 100_050, 'asset', 'checking'), acc('b', 5_000_000, 'asset', '401k'), acc('c', 30_025, 'liability', 'credit_card'),
        acc('old', 999_999, 'asset', 'checking', { status: 'archived' })] };
    }
    return u.pathname.endsWith('/categories') ? { categories: [] } : page([], 1, 100, 0);
  });
  try {
    const d = await M.moneyOverview(TODAY);
    assert.deepEqual([d.net, d.liquid, ...d.stats.map((x) => x.value)], ['$50,700', '$1,000.50', '$51,001', '$300.25']);
    assert.ok(!JSON.stringify(d).includes('Acct old'));
  } finally { s.restore(); }
});

test('every spending row opens its own list, whatever the category is called', () => {
  const names = ['Dining & Restaurants', 'Dining Restaurants', 'Dining Restaurants 2', '食費', '交通', 'Income', 'All spending', 'Net worth', 'Assets', 'Debts', 'Liquid'];
  const rows = names.map((cat, i) => txn('2026-11-10', -(100 + i), { cat }));
  const m = M.monthView('2026-11', rows, { today: TODAY });
  assert.equal(m.spend.rows.length, names.length);
  for (const r of m.spend.rows) {
    const c = m.categories[r.go.replace('money/', '')];
    assert.deepEqual([c?.name, c?.total], [r.name, r.value], r.go);
  }
  // The page looks a link up in the categories first, so none may take a figure's name.
  for (const taken of ['income', 'all-spending', 'net-worth', 'assets', 'debts', 'liquid']) assert.equal(m.categories[taken], undefined, taken);
  // The same names give the same links whichever cost more that month.
  const links = (v) => Object.fromEntries(v.spend.rows.map((r) => [r.name, r.go]));
  const other = M.monthView('2026-11', names.map((cat, i) => txn('2026-11-10', -(900 - i), { cat })), { today: TODAY });
  assert.deepEqual(links(other), links(m));
});

// ------------------------------------------------------------------ page ---

test('the page: arrows, the month, in/out, spending and that month\'s list', () => {
  const m = M.monthView('2026-11', NOV, { today: TODAY, earlier: true, total: NOV.length });
  const html = V.monthHtml(m);
  assert.match(html, /<nav class="monthbar"/);
  assert.match(html, /data-month="2026-10"[^>]*aria-label="Earlier: October 2026"/);
  assert.match(html, /data-month="2026-12"[^>]*aria-label="Later: December 2026"/);
  assert.match(html, /<b>November 2026<\/b>/);
  assert.match(html, /data-month="" role="button"[^>]*>back to this month/);
  assert.match(html, /Money in/);
  assert.match(html, /<h3>Spending<span>November 2026 · \$126\.00/);
  assert.match(html, /<h3>Transactions<span>November 2026 · 7 transactions/);
  assert.doesNotMatch(html, /<h3>Recent/);

  const now = V.monthHtml(M.monthView('2026-12', [txn('2026-12-02', -100)], { today: TODAY }));
  assert.match(now, /<h3>Recent<span>this month/);
  assert.match(now, /class="mb-go" disabled\s+aria-label="No later month"/);
  assert.match(now, /<s>this month<\/s>/);

  const first = V.monthHtml(M.monthView('2026-05', [], { today: TODAY, earlier: false }));
  assert.match(first, /class="mb-go" disabled\s+aria-label="No earlier month"/);
  assert.match(first, /Sure has no transactions dated in May 2026/);

  assert.match(V.monthHtml(V.monthStub('2026-08', '2026-12')), /loading August 2026…/);
});

test('wiring: the route, the client and the asset version', () => {
  const routes = readFileSync(new URL('../src/routes.ts', import.meta.url), 'utf8');
  assert.match(routes, /'\/api\/v1\/finance\/month'/);
  assert.match(routes, /gate\(req, reply, 'finance'\);\n\s+if \(!p\) return;\n\s+if \(!sure\.enabled\(\)\) return notFound\(reply\);\n\s+const key = parseMonth/);
  assert.match(routes, /reply\.code\(502\)\.send\(monthError\(key, e\)\)/);
  const app = readFileSync(new URL('../web/assets/app.js', import.meta.url), 'utf8');
  assert.match(app, /\/api\/v1\/finance\/month\?m=/);
  assert.match(app, /moneyHtml\(MONEY\.data, m\)/);
  assert.match(app, /from '\.\/money-view\.js\?v=134'/);
  // the old silent fallback is gone: a failed read is not an empty month
  const src = readFileSync(new URL('../src/money.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /catch\(\(\) => \[\] as Txn\[\]\)/);
});
