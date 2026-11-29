import io
p = "/opt/casa/web/assets/styles.css"
s = io.open(p, encoding="utf-8").read()
old = """.hero em svg{width:13px;height:13px;vertical-align:-1px;margin-left:3px;opacity:.7}"""
new = """/* svg is display:block globally (line 49), so the chevron would drop to its
   own line under the label without this. */
.hero em svg{display:inline-block;width:13px;height:13px;vertical-align:-1px;
  margin-left:3px;opacity:.7}"""
assert s.count(old) == 1
s = s.replace(old, new)
io.open(p, "w", encoding="utf-8").write(s)
print("hero chevron fixed")
