// Screenshots of /map-next in WebKit, iPhone 14: light and dark, several zooms, satellite.
//   node tools/map-next/shot.mjs [outdir]   (serve.mjs running on :8790)
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join } from 'node:path';
const require = createRequire(join(homedir(), '.npm/_npx/e41f203b7505f1fb/node_modules/'));
const { webkit, devices } = require('playwright');
const out = process.argv[2] || join(homedir(), 'scratch/map-next/shots');
const base = process.env.MN_URL || 'http://127.0.0.1:8790';
const browser = await webkit.launch();
const views = [
  ['light', 'z6', { zoom: 6, lat: 44.5, lon: -89.5 }], ['light', 'z10', { zoom: 10 }], ['light', 'z13', { zoom: 13 }], ['light', 'z3', { zoom: 3, lat: 40, lon: -95 }],
  ['light', 'z16', { zoom: 16 }], ['light', 'z18', { zoom: 18 }], ['dark', 'z13', { zoom: 13 }], ['dark', 'z16', { zoom: 16 }],
  ['light', 'sat-z12', { zoom: 12, sat: 1 }], ['light', 'sat-z17', { zoom: 17, sat: 1 }], ['light', 'chicago-z12', { zoom: 12, lat: 41.88, lon: -87.63 }],
];
for (const [scheme, name, v] of views) {
  const ctx = await browser.newContext({ ...devices['iPhone 14'], colorScheme: scheme });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => console.log('pageerror', e.message));
  page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') console.log(name, m.type(), m.text().slice(0, 200)); });
  await page.addInitScript((c) => localStorage.setItem('casa.mapnext.camera', JSON.stringify(c)), { lat: v.lat ?? 43.0389, lon: v.lon ?? -87.9065, zoom: v.zoom });
  await page.goto(`${base}/map-next?demo=1${v.sat ? '&sat=1' : ''}`);
  await page.waitForFunction(() => globalThis.__mapnext && globalThis.__mapnext.loaded() && globalThis.__mapnext.areTilesLoaded(), null, { timeout: 30000 }).catch((e) => console.log(name, 'not settled', e.message.slice(0, 80)));
  await page.waitForTimeout(500);
  await page.screenshot({ path: join(out, `${scheme}-${name}.png`) });
  console.log('shot', scheme, name);
  await ctx.close();
}
await browser.close();
