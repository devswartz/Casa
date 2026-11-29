import io
p = "/opt/casa/tools/design/shot.mjs"
s = io.open(p, encoding="utf-8").read()
old = "import { moneyHtml } from '../../web/assets/money-view.js';"
new = "import { moneyCategoryHtml, moneyHtml } from '../../web/assets/money-view.js';"
assert s.count(old) == 1
s = s.replace(old, new)

old2 = "  if (d.net) return ['money', moneyHtml(d)];"
new2 = """  // One spending category, as opened from the Money list. The capture is the
  // whole Money payload plus `__cat`, the slug its row links to.
  if (d.net && d.__cat) return ['money', moneyCategoryHtml(d.categories[d.__cat])];
  if (d.net) return ['money', moneyHtml(d)];"""
assert s.count(old2) == 1
s = s.replace(old2, new2)

old3 = """ *   { net, accounts }           → Money"""
new3 = """ *   { net, accounts }           → Money
 *   { net, __cat: "<slug>" }    → one spending category's transactions"""
assert s.count(old3) == 1
s = s.replace(old3, new3)
io.open(p, "w", encoding="utf-8").write(s)
print("shot.mjs patched")
