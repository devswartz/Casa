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
import { peopleBodyHtml, peopleShellHtml, peopleToday, peopleTopHtml } from '../../web/assets/people-view.js';
import { svg } from '../../web/assets/icons.js';

const css = readFileSync(new URL('../../web/assets/styles.css', import.meta.url), 'utf8');

const TABS = [['home', 'Home', 'home'], ['people', 'People', 'group'],
              ['cameras', 'Cameras', 'videocam'], ['lab', 'Lab', 'monitoring'],
              ['money', 'Money', 'account_balance_wallet'], ['apps', 'Apps', 'grid_view']];

/** The tab bar, from the app's own icons, so a renamed tab cannot go stale. */
const nav = (view) => `<nav class="tabs glass">${TABS.map(([k, label, icon]) =>
  `<button class="${k === view ? 'sel' : ''}" type="button">${svg(icon)}<span>${label}</span></button>`
).join('')}</nav>`;

/** The shell index.html provides: the view wrapper, the tab bar, the ground. */
const page = (title, view, body) => `<!doctype html><html lang="en" data-theme="dark"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title><style>${
  // Home keeps the photograph, so the backdrop has to resolve next to the
  // file rather than at the app's own /assets path.
  view === 'home' ? css.replace('/assets/backdrop.jpg', 'backdrop.jpg') : css
}</style></head>
<body data-view="${view}">
${view === 'live' ? body : `<section id="view-${view}" class="view${view === 'home' ? '' : ' panelui'} on">${body}</section>${nav(view)}`}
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
   * The People tab.
   *
   * The map itself cannot appear in a static file: Leaflet needs a live DOM
   * and the tiles come from an authenticated proxy, so the map area renders
   * as its own empty box. This shot is for the verdict line, the person
   * cards, the places list and a person's day — the tile filter has to be
   * judged on the real page, signed in.
   *
   *   { people: [...], places: [...] }      → the overview
   *   { key, day, tl: { visits, track } }   → one person's day
   */
  if (d.people || d.tl) {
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
    };
    return ['people', peopleShellHtml()
      .replace('id="people-top" class="people-top"></div>',
        `id="people-top" class="people-top">${peopleTopHtml(st)}</div>`)
      .replace('id="people-body" class="people-body"></div>',
        `id="people-body" class="people-body">${peopleBodyHtml(st)}</div>`)];
  }
  if (d.panels) return ['lab', labOverviewHtml(d.panels, d.generated)];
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
  const [view, html] = render(d);
  const body = base ? html.replace(/(src=")(\/api\/v1\/)/g, `$1${base}$2`) : html;
  const out = `/tmp/shot_${name}.html`;
  writeFileSync(out, page(`casa — ${name}`, view, body));
  console.log(out);
}
