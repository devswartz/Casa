import io
p = "/opt/casa/web/assets/styles.css"
s = io.open(p, encoding="utf-8").read()
anchor = ".rows li:has(.poster){grid-template-columns:34px 1fr auto}\n"
add = """.rows li:has(.poster){grid-template-columns:34px 1fr auto}
/* A row that opens something. The chevron is drawn by parts.js and only ever
   appears on a row carrying a destination, so this rule and that one cannot
   disagree about which rows are pressable. */
.rows li[data-go]{cursor:pointer}
.rows li[data-go]:active{transform:scale(.995);background:rgba(255,255,255,.045)}
.rows li[data-go] .rv{display:inline-flex;align-items:center;gap:2px}
.rows li[data-go] .rv svg{width:17px;height:17px;margin-right:-4px;color:var(--mute);opacity:.9}
"""
assert s.count(anchor) == 1
s = s.replace(anchor, add)
io.open(p, "w", encoding="utf-8").write(s)
print("styles.css patched")
