import io
p = "/opt/casa/tools/design/shot.mjs"
s = io.open(p, encoding="utf-8").read()
old = "  if (d.net && d.__cat) return ['money', moneyCategoryHtml(d.categories[d.__cat])];"
new = ("  if (d.net && d.__cat) return ['money', moneyCategoryHtml(\n"
       "    d.categories[d.__cat] ?? d.breakdowns?.[d.__cat])];")
assert s.count(old) == 1
s = s.replace(old, new)
old2 = """ *   { net, __cat: "<slug>" }    → one spending category's transactions"""
new2 = """ *   { net, __cat: "<slug>" }    → one category, or one top-of-page figure"""
assert s.count(old2) == 1
s = s.replace(old2, new2)
io.open(p, "w", encoding="utf-8").write(s)
print("shot.mjs patched")
