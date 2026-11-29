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
"""export interface Money {
  net: string;""",
"""export interface Money {
  net: string;
  /** Spendable without a penalty or an unusual sale. See LIQUID_SUBTYPES. */
  liquid: string;""",
"Money.liquid"),
(
"""const TYPE_LABEL: Record<string, string> = {""",
"""/**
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
const LIQUID_SUBTYPES = new Set([
  'checking', 'savings', 'money_market',
  'brokerage', 'mutual_fund', 'non-registered', 'ugma', 'utma',
]);

const TYPE_LABEL: Record<string, string> = {""",
"LIQUID_SUBTYPES"),
(
"""  const debts = accounts.filter((a) => a.classification === 'liability')
    .reduce((s, a) => s + a.balance_cents, 0);""",
"""  const debts = accounts.filter((a) => a.classification === 'liability')
    .reduce((s, a) => s + a.balance_cents, 0);
  const liquid = accounts
    .filter((a) => a.classification === 'asset' && LIQUID_SUBTYPES.has(a.subtype ?? ''))
    .reduce((s, a) => s + a.balance_cents, 0);""",
"liquid sum"),
(
"""    net: money(assets - debts),""",
"""    net: money(assets - debts),
    liquid: money(liquid),""",
"liquid in payload"),
(
"""      + 'Spending leaves out transfers between your own accounts, so a card payment is not counted twice, '
      + 'and leaves out trades inside your investment accounts, which are not money you can spend.',""",
"""      + 'Spending leaves out transfers between your own accounts, so a card payment is not counted twice, '
      + 'and leaves out trades inside your investment accounts, which are not money you can spend. '
      + 'Liquid is cash plus taxable investments — retirement accounts and the house are not in it.',""",
"note"),
])

edit("/opt/casa/web/assets/money-view.js", [
(
"""  return `<div class="hero">
      <em>Net worth</em>
      <b>${esc(d.net)}</b>
    </div>""",
"""  return `<div class="hero">
      <span class="main"><em>Net worth</em><b>${esc(d.net)}</b></span>
      ${d.liquid ? `<span class="aside"><em>Liquid</em><b>${esc(d.liquid)}</b></span>` : ''}
    </div>""",
"hero"),
])

edit("/opt/casa/web/assets/styles.css", [
(
""".hero{margin:4px 2px 14px}
.hero em{display:block;font-style:normal;font-size:11px;font-weight:700;letter-spacing:.09em;
  text-transform:uppercase;color:var(--mute)}
.hero b{display:block;margin-top:4px;font-size:40px;font-weight:700;letter-spacing:-.035em;
  line-height:1;color:var(--ink)}""",
""".hero{display:flex;align-items:baseline;justify-content:space-between;gap:12px;margin:4px 2px 14px}
.hero em{display:block;font-style:normal;font-size:11px;font-weight:700;letter-spacing:.09em;
  text-transform:uppercase;color:var(--mute)}
.hero b{display:block;margin-top:4px;font-size:40px;font-weight:700;letter-spacing:-.035em;
  line-height:1;color:var(--ink)}
.hero .main{min-width:0}
/* The second figure sits beside net worth rather than under it, and is plainly
   secondary: same type, two thirds the size, muted. At 320px the two numbers
   stop competing for one line and it drops below. */
.hero .aside{flex:none;text-align:right}
.hero .aside b{font-size:25px;color:var(--ink-2)}
@media (max-width:359px){
  .hero{flex-direction:column;align-items:flex-start;gap:10px}
  .hero .aside{text-align:left}
}""",
"hero css"),
])
