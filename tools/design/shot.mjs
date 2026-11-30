/**
 * Renders any casa page to a standalone HTML file, using the *real* view
 * modules and the *real* stylesheet. Nothing here duplicates the app, so what
 * the screenshot shows is what the phone shows.
 *
 *   node tools/design/shot.mjs capture.json [more.json ...]
 *
 * Each argument is a captured API response, and the shape picks the renderer:
 *
 *   { panels: [...] }           → the Lab overview
 *   { stats, charts, rows }     → a Lab detail page
 *   { net, accounts }           → Money
 *   { net, __cat: "<slug>" }    → one category, or one top-of-page figure
 *   { cameras, clips }          → Cameras (compose the two responses yourself)
 *   { apps: [...] }             → the Apps overview
 *
 * Writes /tmp/shot_<name>.html per input. Pass --base=http://host:port to turn
 * the signed asset paths into absolute URLs, which makes camera frames and
 * posters load in the screenshot — the signature is the capability, so they
 * need no session.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import { labDetailHtml, labOverviewHtml } from '../../web/assets/lab-view.js';
import { cameraDetailHtml, camerasHtml, liveHtml, olderHtml } from '../../web/assets/cameras-view.js';
import { moneyCategoryHtml, moneyHtml } from '../../web/assets/money-view.js';
import { appDetailHtml, appsHtml } from '../../web/assets/apps-view.js';
import { climateDetailHtml, vacuumDetailHtml } from '../../web/assets/thing-view.js';
import {
  dayHtml, dockListHtml, editorSheetHtml, mapHandleHtml, mapShellHtml,
  peopleToday, personActsHtml, placesSheetHtml, tripRows, peopleSplitTail,
} from '../../web/assets/map-view.js';
import { svg } from '../../web/assets/icons.js';

const css = readFileSync(new URL('../../web/assets/styles.css', import.meta.url), 'utf8');

const TABS = [['home', 'Home', 'home'], ['map', 'Map', 'place'],
              ['cameras', 'Cameras', 'videocam'], ['lab', 'Lab', 'monitoring'],
              ['money', 'Money', 'account_balance_wallet'], ['apps', 'Apps', 'grid_view']];

/** The tab bar, from the app's own icons, so a renamed tab cannot go stale. */
const nav = (view) => `<nav class="tabs glass">${TABS.map(([k, label, icon]) =>
  `<button class="${k === view ? 'sel' : ''}" type="button">${svg(icon)}<span>${label}</span></button>`
).join('')}</nav>`;

/** The shell index.html provides: the view wrapper, the tab bar, the ground. */
const page = (title, view, body, attrs = '') => `<!doctype html><html lang="en" data-theme="dark"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title><style>${
  // Home keeps the photograph, so the backdrop has to resolve next to the
  // file rather than at the app's own /assets path.
  view === 'home' ? css.replace('/assets/backdrop.jpg', 'backdrop.jpg') : css
}</style></head>
<body data-view="${view}">
${view === 'live' ? body
  // The Map tab is NOT a .panelui — it is the one view where the map is the
  // page — and its root carries the dock's position and the measured --peek
  // that the floating control and the attribution ride on. In the app that
  // number comes from a ResizeObserver; in a still it is handed over.
  : view === 'map' ? `<section id="view-map" class="view mapui on" ${attrs}>${body}</section>${nav(view)}`
    : `<section id="view-${view}" class="view${view === 'home' ? '' : ' panelui'} on">${body}</section>${nav(view)}`}
</body></html>`;

function render(d) {
  /* The full-screen live view. The moving picture cannot be photographed by
     the real browser — captureScreenshot never returns while an endless MJPEG
     response is streaming into the page — so a still frame from the same
     camera stands in for it, and the stream itself is proved by curl in
     scripts/verify_full.sh. Everything else here is the app's own markup. */
  if (d.live) return ['live', `<div class="player live">${
    liveHtml(d.live.camera, d.live.cameras, d.live.quality || 'high')}</div>`];
  if (d.older) return ['cameras', olderHtml(d.older)];
  // A thing's own page — `__sel` is the rooms a person has picked, which only
  // ever exists in the browser; the capture carries it so the picked state
  // can be reviewed too.
  if (d.kind === 'vacuum') return ['home', vacuumDetailHtml(d, d.__sel || [])];
  if (d.kind === 'climate') return ['home', climateDetailHtml(d)];
  /*
   * The Map tab.
   *
   * The map itself cannot appear in a static file: Leaflet needs a live DOM
   * and the tiles come from an authenticated proxy, so the stage renders as
   * its own empty ground. This shot is for the dock — the member rows, a
   * person's day as stays and journeys, the places sheet, the icon picker and
   * the fault bar. The tiles, the pins and the routes have to be judged on a
   * live page.
   *
   *   { people: [...], places: [...] }      → the dock's list
   *   { key, day, tl: { visits, track } }   → one person's day
   *
   * Anything in `__state` is the browser state a still cannot reach on its
   * own: `detent` ('rest' | 'tuck'), `peek`, `trip`, `sheet` ('places' |
   * 'new'), `offline`, `asking`, `failed`. The shapes come from the view
   * module's own functions, so there is nothing here to keep in sync.
   */
  if (d.people || d.tl) {
    const extra = d.__state || {};
    const st = {
      key: d.key || null,
      day: d.day || peopleToday(),
      people: d.people || (d.person ? [d.person] : []),
      places: d.places || [],
      canEdit: d.canEdit !== false,
      meHasFix: d.meHasFix !== false,
      asof: d.asof_ms || Date.now(),
      now: d.now || Date.now(),
      staleSec: d.stale_sec || 0,
      tl: d.tl || null,
      trip: null, offline: false, asking: null, failed: null,
      ...extra,
    };
    const sel = st.people.find((p) => p.key === st.key) || null;
    let scroll;
    if (sel) {
      const rows = st.tl
        ? tripRows(peopleSplitTail(st.tl.visits || [], sel, st.day, st.now),
          (st.tl.track || []).filter((t) => t.lat != null), st.now)
        : [];
      const last = rows[rows.length - 1];
      const moving = !!last && last.kind === 'journey' && last.v.left_ms == null;
      scroll = personActsHtml(sel, st, moving) + dayHtml(st);
    } else {
      scroll = dockListHtml(st);
    }
    const sheet = extra.sheet === 'places' ? placesSheetHtml(st)
      : extra.sheet === 'new' ? editorSheetHtml({ icon: null })
        : extra.sheet === 'edit' ? editorSheetHtml({ id: 'gym', name: 'Gym', icon: 'gym' })
          : '';
    const detent = extra.detent || 'rest';
    const peek = extra.peek || 300;
    return ['map', mapShellHtml()
      .replace('id="map-handle" class="map-handle"></div>',
        `id="map-handle" class="map-handle">${mapHandleHtml(st)}</div>`)
      .replace('id="map-scroll" class="map-scroll"></div>',
        `id="map-scroll" class="map-scroll">${scroll}</div>`)
      .replace('id="map-sheet" class="people-sheet" hidden>',
        `id="map-sheet" class="people-sheet"${sheet ? '' : ' hidden'}>${sheet}`),
    `data-detent="${detent}" data-tall="${peek > 420 ? '1' : ''}" style="--peek:${peek}px"`];
  }
  // `actions` too, or the row of verbs above the cards is invisible to the
  // design loop — which is how a new button gets shipped unlooked-at.
  if (d.panels) return ['lab', labOverviewHtml(d.panels, d.generated, d.actions)];
  // One spending category, as opened from the Money list. The capture is the
  // whole Money payload plus `__cat`, the slug its row links to.
  if (d.net && d.__cat) return ['money', moneyCategoryHtml(
    d.categories[d.__cat] ?? d.breakdowns?.[d.__cat])];
  if (d.net) return ['money', moneyHtml(d)];
  if (d.cameras) {
    const args = { cameras: d.cameras, clips: d.clips || [], filter: d.filter || 'all' };
    return ['cameras', d.camera ? cameraDetailHtml({ ...args, camera: d.camera }) : camerasHtml(args)];
  }
  if (d.apps) return ['apps', appsHtml(d.apps, d.generated)];
  if (d.key === 'notivelo') return ['apps', appDetailHtml(d)];
  return ['lab', labDetailHtml(d)];
}

const args = process.argv.slice(2);
const base = (args.find((a) => a.startsWith('--base=')) || '').slice(7);

for (const file of args.filter((a) => !a.startsWith('--'))) {
  const d = JSON.parse(readFileSync(file, 'utf8'));
  const name = basename(file).replace(/\.json$/, '');
  const [view, html, attrs = ''] = render(d);
  const body = base ? html.replace(/(src=")(\/api\/v1\/)/g, `$1${base}$2`) : html;
  const out = `/tmp/shot_${name}.html`;
  writeFileSync(out, page(`casa — ${name}`, view, body, attrs));
  console.log(out);
}
