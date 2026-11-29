/*
 * The glyph contact sheet.
 *
 * styles.css sets `svg{width:1em;height:1em}` globally, which is the rule
 * that collapsed Leaflet's overlay svg into a 12x12 smudge (fb6e71d). A glyph
 * added to icons.js either survives that rule at 14-21px or it does not, and
 * the only way to know is to look at it — so this renders every glyph in the
 * contexts it actually appears in:
 *
 *   · every DEVICE glyph in a real Home tile, off and lit, with its hue
 *   · the PLACE picker, and a place's map pin and map label
 *   · a size ladder, down to the smallest size anything draws a glyph at
 *
 * It imports the app's own modules — `tile()` out of app.js, `svg`/`ICON_HUE`
 * out of icons.js, `PLACE_KINDS` out of places.js — so there is no second
 * copy of the markup to drift. app.js needs a DOM, which is why this serves
 * the page over http and is looked at in a browser rather than built into a
 * file the way shot.mjs does.
 *
 *   node tools/design/glyphs.mjs          # prints a URL; open it
 *   node tools/design/glyphs.mjs --port=8123
 *
 * Then screenshot it with whatever headless Chromium is to hand — the recipe
 * in README.md works, with an http:// url in place of the file:// one.
 */
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../..', import.meta.url));
const port = Number((process.argv.find((a) => a.startsWith('--port=')) || '').slice(7)) || 8321;

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.jpg': 'image/jpeg', '.png': 'image/png',
  '.svg': 'image/svg+xml',
};

const PAGE = `<!doctype html><html lang="en" data-theme="dark"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>casa — glyphs</title>
<link rel="stylesheet" href="/web/assets/styles.css">
<style>
  body{padding:0 16px 40px}
  h3{color:var(--ink-2);font:720 12px/1.4 system-ui;letter-spacing:.09em;
     text-transform:uppercase;margin:26px 0 10px}
  .ladder{display:flex;align-items:center;gap:18px;flex-wrap:wrap;color:var(--ink)}
  .ladder i{display:inline-grid;place-items:center;font-style:normal}
  #boot{display:none}
</style></head>
<body data-view="home">
<div id="boot" hidden></div>
<section id="view-home" class="view on">
  <h3>Device glyphs — off</h3>  <div class="grid" id="dev-off"></div>
  <h3>Device glyphs — lit, each in its own hue</h3> <div class="grid" id="dev-on"></div>
  <h3>Place picker — the eight kinds</h3>
  <!-- Inside #view-people, which is where --lab (the People tab's accent,
       and what paints a place) is actually defined. -->
  <div id="view-people" class="panelui">
    <div class="people-icons" id="pick"></div>
    <div class="people-icons" id="pick-on" style="margin-top:8px"></div>
    <h3>A place on the map — the dropped pin (16px) and the map label (12px,
        the smallest any glyph is drawn anywhere in casa)</h3>
    <div id="pins" style="display:flex;gap:30px;flex-wrap:wrap;padding:14px 0 34px"></div>
  </div>
  <h3>Size ladder — 14 / 18 / 20 / 21 / 46px</h3>
  <div class="ladder" id="ladder"></div>
</section>
<script type="module">
import { tile } from '/web/assets/app.js';
import { ICON_HUE, svg } from '/web/assets/icons.js';
import { PLACE_KINDS, placeGlyph } from '/web/assets/places.js';

const names = Object.keys(ICON_HUE).sort();
const mk = (icon, on) => tile(
  { entity_id: 'switch.demo_' + icon, name: icon.replace(/_/g, ' '), domain: 'switch',
    icon, state: on ? 'on' : 'off', dimmable: false, colour: false, attributes: {} },
  'Demo', false);
document.getElementById('dev-off').innerHTML = names.map((n) => mk(n, false)).join('');
document.getElementById('dev-on').innerHTML = names.map((n) => mk(n, true)).join('');

const cell = (k, on) => '<button class="people-ic' + (on ? ' on' : '') + '" type="button">'
  + svg(placeGlyph(k.key)) + '<s>' + k.word + '</s></button>';
document.getElementById('pick').innerHTML = PLACE_KINDS.map((k) => cell(k, false)).join('');
document.getElementById('pick-on').innerHTML = PLACE_KINDS.map((k) => cell(k, true)).join('');

/* Both are absolutely positioned on the real map, so each gets a box of its
   own here rather than collapsing the row to nothing. */
document.getElementById('pins').innerHTML = PLACE_KINDS.map((k) =>
  '<span style="position:relative;display:inline-block;width:74px;height:86px">'
  + '<i class="people-mk pin"><b>' + svg(placeGlyph(k.key)) + '</b></i>'
  + '<i class="people-pl" style="left:38px;top:66px"><span class="people-plg">'
  + svg(placeGlyph(k.key)) + '</span><b>' + k.word + '</b></i></span>').join('');

document.getElementById('ladder').innerHTML = ['park', 'speaker', 'church', 'exercise',
  'shopping_cart', 'place', 'sensors', 'local_laundry_service', 'photo_library', 'campaign']
  .map((n) => '<span>' + [14, 18, 20, 21, 46].map((px) =>
    '<i style="font-size:' + px + 'px">' + svg(n) + '</i>').join(' ') + '</span>').join('');
</script>
</body></html>`;

createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/' || url.pathname === '/glyphs') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    return res.end(PAGE);
  }
  // Rooted at the repo, and `normalize` before the prefix check so no `..`
  // can climb out of it. This is a local design tool, not a server.
  const file = join(root, normalize(url.pathname).replace(/^(\.\.[/\\])+/, ''));
  if (!file.startsWith(root)) { res.writeHead(403); return res.end(); }
  try {
    const body = await readFile(file);
    res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' });
    res.end(body);
  } catch { res.writeHead(404); res.end('not found'); }
}).listen(port, '127.0.0.1', () => {
  console.log(`http://127.0.0.1:${port}/glyphs`);
});