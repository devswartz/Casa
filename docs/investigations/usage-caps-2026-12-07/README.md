# Scripts behind usage-caps-2026-12-07.md

These are read-only analysis scripts. They expect a **copy** of casa.db at `/tmp/usagecaps/casa.db`, made with
`sqlite3 -readonly "file:/opt/casa/data/casa.db?mode=ro" ".backup /tmp/x.db"` on CT117 and then copied to CT105.
They open it with `mode=ro`. Never point them at the live DB. They need Python 3 and numpy (CT105 has both).

| script | what it prints |
|---|---|
| `w5.py [casa]` | per 5-hour window: last utilisation, wu used, wu per 1% |
| `main.py <stored\|casa\|ct105-personal>` | 5h cap fits (single, with intercept, peak vs off-peak), by day and by 3h slot |
| `seg.py` | segment regressions: by model family and by token type, plus the peak split |
| `w7.py` | 7-day windows: cumulative wu against weekly %, and the cap |
| `w7peak.py` | the decisive test: peak cost on the 5h meter against the 7d meter, over the same segments |
| `hours.py` | wu per 1% of the 5h meter by Chicago hour, weekday vs weekend |
| `translate.py` | wu converted to replies and tokens |
