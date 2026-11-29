import io
p = "/opt/casa/src/money.ts"
s = io.open(p, encoding="utf-8").read()

old_iface = "  account?: { name?: string };"
new_iface = "  account?: { name?: string; account_type?: string };"
assert s.count(old_iface) == 1
s = s.replace(old_iface, new_iface)

old = """  // This month, so far. A credit-card payment is classified as an expense but
  // carries a `transfer` link to the card it pays off — counting it would bill
  // every swipe twice, once at the till and once at the statement.
  const thisMonth = txns.filter((t) => t.date >= startISO);
  const real = thisMonth.filter((t) => !t.transfer);"""
new = """  // This month, so far. Two things are classified as expenses but are not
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
  const real = thisMonth.filter(household);"""
assert s.count(old) == 1, "spend filter block not found"
s = s.replace(old, new)

old_note = """      + 'Spending leaves out transfers between your own accounts, so a card payment is not counted twice.',"""
new_note = """      + 'Spending leaves out transfers between your own accounts, so a card payment is not counted twice, '
      + 'and leaves out trades inside your investment accounts, which are not money you can spend.',"""
assert s.count(old_note) == 1, "note not found"
s = s.replace(old_note, new_note)

io.open(p, "w", encoding="utf-8").write(s)
print("patched")
