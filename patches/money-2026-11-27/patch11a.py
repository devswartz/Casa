import io

def edit(path, pairs):
    s = io.open(path, encoding="utf-8").read()
    for old, new, label in pairs:
        assert s.count(old) == 1, "%s: not found/not unique: %s" % (path, label)
        s = s.replace(old, new)
    io.open(path, "w", encoding="utf-8").write(s)
    print("patched", path)

edit("/opt/casa/src/money.ts", [
(
"interface Stat { label: string; value: string; unit?: string; sub?: string; state?: State }",
"interface Stat { label: string; value: string; unit?: string; sub?: string; state?: State; go?: string }",
"Stat.go"),
(
"""  /** Every category a transaction can be moved to, for the picker. */
  picker: { id: string; name: string }[];""",
"""  /** Every category a transaction can be moved to, for the picker. */
  picker: { id: string; name: string }[];
  /** The figures at the top of the page, each opened by its own tile. Same
   *  shape as a category page, so one renderer draws both. */
  breakdowns: Record<string, { name: string; caption: string; rows: Row[] }>;""",
"Money.breakdowns"),
(
"""  return {
    net: money(assets - debts),
    liquid: money(liquid),""",
"""  // The top figures, each one openable. Built from rows the page already has,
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
    breakdowns,""",
"breakdowns"),
(
"""      { label: 'Assets', value: money(assets) },
      { label: 'Debts', value: money(debts), state: debts > 0 ? 'warn' : 'ok' },
      { label: `Spent in ${monthName}`, value: money(spent),
        sub: `${spendRows.length} transactions` },
      { label: `Income in ${monthName}`, value: money(income) },""",
"""      { label: 'Assets', value: money(assets), go: 'money/assets' },
      { label: 'Debts', value: money(debts), state: debts > 0 ? 'warn' : 'ok', go: 'money/debts' },
      { label: `Spent in ${monthName}`, value: money(spent),
        sub: `${spendRows.length} transactions`, go: 'money/all-spending' },
      { label: `Income in ${monthName}`, value: money(income), go: 'money/income' },""",
"stats go"),
(
"""const LIQUID_SUBTYPES = new Set([""",
"""/** Plain words for the subtypes this household actually has. */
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

const LIQUID_SUBTYPES = new Set([""",
"labels"),
])

