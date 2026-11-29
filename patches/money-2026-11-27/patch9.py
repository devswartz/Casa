import io
p = "/opt/casa/src/money.ts"
s = io.open(p, encoding="utf-8").read()
old = """  depository: 'Cash', investment: 'Investment', credit_card: 'Credit card',
  loan: 'Loan', crypto: 'Crypto', other_asset: 'Asset', other_liability: 'Debt',"""
new = """  depository: 'Cash', investment: 'Investment', credit_card: 'Credit card',
  loan: 'Loan', crypto: 'Crypto', other_asset: 'Asset', other_liability: 'Debt',
  property: 'Property', vehicle: 'Vehicle',"""
assert s.count(old) == 1
s = s.replace(old, new)
io.open(p, "w", encoding="utf-8").write(s)
print("money.ts TYPE_LABEL patched")
