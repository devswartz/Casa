# Home design directions

Each direction renders the **same** data (`scope.py` reads the live
`/api/v1/rooms` payload), so they differ only in how they look.

| File | Direction | Verdict |
|---|---|---|
| `dir_a.py` / `.css` | "Paper" — warm, light, grid of tiles, brightness as a rule along the foot | rejected 2026-11-26: too muted |
| `dir_b.py` / `.css` | "Lumen" — a list where each row fills to its own level | rejected 2026-11-26: too dark/utilitarian |
| `dir_c.py` / `.css` | **Bright glass** — a photograph with frosted glass on top | current |

Render any of them:

```bash
python3 tools/design/dir_c.py        # writes /tmp/c_day.html and /tmp/c_eve.html
```

Then screenshot with the headless Chromium on CT117 (`/opt/shots`), which is
the only way anyone in this loop actually sees the result:

```bash
docker run --rm -v /opt/shots:/work -w /work zenika/alpine-chrome:latest \
  --no-sandbox --headless --disable-gpu --screenshot=/work/out.png \
  --window-size=390,1400 --hide-scrollbars --virtual-time-budget=4000 \
  file:///work/c_day.html
```

## Backdrop

`web/assets/backdrop.jpg` — *Driftwood on the beach north of Kaikoura,
Canterbury, New Zealand 02* by **Michal Klajban**, **CC BY-SA 4.0**, via
Wikimedia Commons. Attribution is required and is printed in the app footer.
Chosen because it is soft and low-detail: a busy photograph fights glass and
eats text.

## Lab

The Lab tab has no prototype generator: `tools/design/lab_shot.mjs` imports the
app's own view module (`web/assets/lab-view.js`) and stylesheet and renders a
captured API response, so there is nothing to keep in sync. See `docs/lab.md`.

```bash
node tools/design/lab_shot.mjs cap_overview.json cap_host.json   # → /tmp/lab_*.html
```
