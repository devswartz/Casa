// Map perf budget. Runs perf.mjs (phone, emulated LTE) and fails if a number
// is over budget. Cold numbers depend on the internet (OSM / Esri) so only the
// warm passes are gated; cold is printed for the record.
//   npm run build && node tools/map-engine/budget.mjs
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const BUDGET = {
  // server tile cache warm, browser cache empty (a new phone)
  'warm-server': { partnerPin: 2300, settled: 3000, jsTransfer: 950_000, tileRequests: 12 + 40, mapNodes: 200 },
  // everything warm (re-opening the app)
  warm: { partnerPin: 1000, settled: 1300, tileTransfer: 0, mapNodes: 200 },
};
const out = join(tmpdir(), `casa-map-perf-${process.pid}.json`);
execFileSync(process.execPath, [new URL('./perf.mjs', import.meta.url).pathname, '--net', '4g', '--json', out], { stdio: 'inherit' });
const { results } = JSON.parse(readFileSync(out, 'utf8'));
let fails = 0;
for (const r of results) {
  if (r.errors?.length) { fails++; console.log(`FAIL  ${r.label}: page errors ${r.errors.join('; ')}`); }
  const b = BUDGET[r.label];
  if (!b) continue;
  for (const [k, max] of Object.entries(b)) {
    const v = r[k];
    const ok = v != null && v <= max;
    if (!ok) fails++;
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${r.label}.${k} = ${v ?? 'missing'} (budget ${max})`);
  }
}
process.exit(fails ? 1 : 0);
