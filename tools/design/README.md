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

## Every tab but Home

Home is the only tab with a prototype generator. The rest are rendered by
`tools/design/shot.mjs`, which imports the app's own view modules
(`web/assets/*-view.js`) and stylesheet and feeds them a captured API response
— so there is nothing to keep in sync, and a screenshot is the page rather
than a copy of it. The payload's shape picks the renderer; see the file's
header. `--base=` turns the signed asset paths absolute so camera frames and
posters load.

```bash
node tools/design/shot.mjs --base=http://192.168.12.151:3200 cap_*.json
```

Home still has `dir_c.py`, because its markup lives in app.js rather than in a
view module. Moving it would be the tidier end state.

## Glyphs

`tools/design/glyphs.mjs` renders every glyph in the contexts it is actually
drawn in — a real Home tile (lit and unlit, in its own hue), the place
picker, a place's map pin and its 12px map label, and a size ladder. It
imports `tile()` from app.js, `svg`/`ICON_HUE` from icons.js and
`PLACE_KINDS` from places.js, so it is the app's own markup rather than a
copy. app.js needs a DOM, so this one serves the page instead of writing a
file:

```bash
node tools/design/glyphs.mjs          # prints a URL
```

Look at it before adding a glyph, not after. styles.css sizes every svg with
a global `svg{width:1em;height:1em}`, so a glyph is judged at 12-21px; two
that read fine at 46px can be the same smudge in the picker. `fitness_center`
and `storefront` were both dropped on exactly that, after looking.
