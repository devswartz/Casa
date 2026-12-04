// Load perf budget. Runs perf.mjs (phone, emulated LTE, HTTP/1.1 mock) for the
// Map route and the home route, and fails if a number is over budget. Cold
// numbers depend on the internet (OSM / Esri) so only the warm passes are
// gated; cold is printed for the record.
//   npm run build && node tools/map-engine/budget.mjs
//
// Module waterfall (docs/map-engine.md, Stage 0): with the server's
// modulepreload hints every app module is requested as soon as the HTML is
// parsed, so `moduleWaves` (fetch depth as the network saw it) is 1. It was
// 3-5 before. A value above 2 means the hints stopped covering the import
// graph (a URL that does not match the import, a new import the server's
// parser missed, or CASA_MODULE_PRELOAD=off).
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const MODULES = { moduleWaves: 2, moduleDone: 1100 };
const BUDGET = {
  map: {
    // server tile cache warm, browser cache empty (a new phone)
    'warm-server': { ...MODULES, partnerPin: 1800, settled: 2600, jsTransfer: 500_000, tileRequests: 12 + 40, mapNodes: 200 },
    // everything warm (re-opening the app)
    warm: { partnerPin: 1000, settled: 1300, tileTransfer: 0, mapNodes: 200 },
  },
  home: {
    'warm-server': { ...MODULES, appReady: 1400, jsTransfer: 450_000 },
    warm: { appReady: 800 },
  },
};
let fails = 0;
for (const route of Object.keys(BUDGET)) {
  const out = join(tmpdir(), `casa-map-perf-${process.pid}-${route}.json`);
  execFileSync(process.execPath, [new URL('./perf.mjs', import.meta.url).pathname, '--net', '4g', '--route', route, '--json', out], { stdio: 'inherit' });
  const { results } = JSON.parse(readFileSync(out, 'utf8'));
  for (const r of results) {
    if (r.errors?.length) { fails++; console.log(`FAIL  ${route} ${r.label}: page errors ${r.errors.join('; ')}`); }
    const b = BUDGET[route][r.label];
    if (!b) continue;
    for (const [k, max] of Object.entries(b)) {
      const v = r[k];
      const ok = v != null && v <= max;
      if (!ok) fails++;
      console.log(`${ok ? 'PASS' : 'FAIL'}  ${route} ${r.label}.${k} = ${v ?? 'missing'} (budget ${max})`);
    }
  }
}
process.exit(fails ? 1 : 0);
