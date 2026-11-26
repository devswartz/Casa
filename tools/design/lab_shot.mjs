/**
 * Renders the Lab page to a standalone HTML file, using the *real* view module
 * (web/assets/lab-view.js) and the *real* stylesheet. Nothing here duplicates
 * the app, so what the screenshot shows is what the phone shows.
 *
 *   node tools/design/lab_shot.mjs overview.json [detail.json ...]
 *
 * Each argument is a captured API response: /api/v1/lab for the overview,
 * /api/v1/lab/:panel for a detail page. Writes /tmp/lab_<name>.html per input.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import { labDetailHtml, labOverviewHtml } from '../../web/assets/lab-view.js';

const css = readFileSync(new URL('../../web/assets/styles.css', import.meta.url), 'utf8');

/** The shell index.html provides: the view wrapper, the tab bar, the ground. */
const page = (title, body) => `<!doctype html><html lang="en" data-theme="dark"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title><style>${css}</style></head>
<body data-view="lab">
<section id="view-lab" class="view on">${body}</section>
<nav class="tabs glass">
  <button type="button"><svg viewBox="0 -960 960 960" fill="currentColor"><path d="M160-200v-360q0-19 8.5-36t23.5-28l240-180q21-16 48-16t48 16l240 180q15 11 23.5 28t8.5 36v360q0 33-23.5 56.5T720-120H600q-17 0-28.5-11.5T560-160v-200q0-17-11.5-28.5T520-400h-80q-17 0-28.5 11.5T400-360v200q0 17-11.5 28.5T360-120H240q-33 0-56.5-23.5T160-200Z"/></svg><span>Home</span></button>
  <button type="button"><svg viewBox="0 -960 960 960" fill="currentColor"><path d="M160-160q-33 0-56.5-23.5T80-240v-480q0-33 23.5-56.5T160-800h480q33 0 56.5 23.5T720-720v180l126-126q10-10 22-5t12 19v344q0 14-12 19t-22-5L720-420v180q0 33-23.5 56.5T640-160H160Z"/></svg><span>Cameras</span></button>
  <button class="sel" type="button"><svg viewBox="0 -960 960 960" fill="currentColor"><path d="M160-120q-17 0-28.5-11.5T120-160v-40q0-17 11.5-28.5T160-240q17 0 28.5 11.5T200-200v40q0 17-11.5 28.5T160-120Zm160 0q-17 0-28.5-11.5T280-160v-220q0-17 11.5-28.5T320-420q17 0 28.5 11.5T360-380v220q0 17-11.5 28.5T320-120Zm160 0q-17 0-28.5-11.5T440-160v-140q0-17 11.5-28.5T480-340q17 0 28.5 11.5T520-300v140q0 17-11.5 28.5T480-120Zm160 0q-17 0-28.5-11.5T600-160v-200q0-17 11.5-28.5T640-400q17 0 28.5 11.5T680-360v200q0 17-11.5 28.5T640-120Zm160 0q-17 0-28.5-11.5T760-160v-360q0-17 11.5-28.5T800-560q17 0 28.5 11.5T840-520v360q0 17-11.5 28.5T800-120ZM560-481q-16 0-30.5-6T503-504L400-607 188-395q-12 12-28.5 11.5T131-396q-11-12-10.5-28.5T132-452l211-211q12-12 26.5-17.5T400-686q16 0 31 5.5t26 17.5l103 103 212-212q12-12 28.5-11.5T829-771q11 12 10.5 28.5T828-715L617-504q-11 11-26 17t-31 6Z"/></svg><span>Lab</span></button>
  <button type="button"><svg viewBox="0 -960 960 960" fill="currentColor"><path d="M200-120q-33 0-56.5-23.5T120-200v-560q0-33 23.5-56.5T200-840h560q33 0 56.5 23.5T840-760H520q-71 0-115.5 44.5T360-600v240q0 71 44.5 115.5T520-200h320q0 33-23.5 56.5T760-120H200Zm320-160q-33 0-56.5-23.5T440-360v-240q0-33 23.5-56.5T520-680h280q33 0 56.5 23.5T880-600v240q0 33-23.5 56.5T800-280H520Zm120-140q26 0 43-17t17-43q0-26-17-43t-43-17q-26 0-43 17t-17 43q0 26 17 43t43 17Z"/></svg><span>Money</span></button>
  <button type="button"><svg viewBox="0 -960 960 960" fill="currentColor"><path d="m240-240-92 92q-19 19-43.5 8.5T80-177v-623q0-33 23.5-56.5T160-880h640q33 0 56.5 23.5T880-800v480q0 33-23.5 56.5T800-240H240Z"/></svg><span>Ask</span></button>
</nav>
</body></html>`;

for (const file of process.argv.slice(2)) {
  const d = JSON.parse(readFileSync(file, 'utf8'));
  const name = basename(file).replace(/\.json$/, '');
  const body = d.panels
    ? labOverviewHtml(d.panels, d.generated)
    : labDetailHtml(d);
  const out = `/tmp/lab_${name}.html`;
  writeFileSync(out, page(`Lab — ${name}`, body));
  console.log(out);
}
