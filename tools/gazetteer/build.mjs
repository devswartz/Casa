#!/usr/bin/env node
/*
 * Build src/geo/gazetteer.tsv.gz, the offline place list Casa uses to name an
 * unsaved position ("Near Oshkosh, WI"). See docs/area-names.md.
 *
 * Sources (both public domain; neither asks for attribution):
 *   - US Census Bureau Gazetteer, national places file (incorporated places
 *     and census-designated places, with internal point and land area).
 *     A work of the US Government: public domain (17 U.S.C. 105).
 *     https://www.census.gov/geographies/reference-files/time-series/geo/gazetteer-files.html
 *   - Natural Earth 1:10m populated places ("simple" GeoJSON), for outside the
 *     US. Public domain per https://www.naturalearthdata.com/about/terms-of-use/
 *
 * Download into a scratch directory OUTSIDE the repo, then run from the repo:
 *
 *   mkdir -p /tmp/gaz && cd /tmp/gaz
 *   curl -sSfLO https://www2.census.gov/geo/docs/maps-data/data/gazetteer/2025_Gazetteer/2025_Gaz_place_national.zip
 *   unzip -o 2025_Gaz_place_national.zip
 *   curl -sSfLO https://raw.githubusercontent.com/nvkelso/natural-earth-vector/master/geojson/ne_10m_populated_places_simple.geojson
 *   cd - && node tools/gazetteer/build.mjs /tmp/gaz
 *
 * Output: gzip'd TSV, '#' lines are comments. Each row:
 *   name, lat, lon (5 decimals), region, reach_m
 * region is a US postal code ("WI") or a country name ("France"). reach_m is
 * the place's size as a radius: for a US place the radius of a circle with
 * its land area, for a foreign one an estimate from population (Natural Earth
 * carries no area). src/area-names.ts uses it so that 10 km from the middle
 * of Chicago still reads "Chicago, IL" while 10 km from a village does not.
 * Deterministic for a given input: rows sorted by region, name, lat, lon.
 */
import { readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const src = process.argv[2];
if (!src) { console.error('usage: node tools/gazetteer/build.mjs <download dir> [out.tsv.gz]'); process.exit(2); }
const here = dirname(fileURLToPath(import.meta.url));
const out = resolve(process.argv[3] ?? join(here, '..', '..', 'src', 'geo', 'gazetteer.tsv.gz'));

/** Plain ASCII: accents stripped ("Española" -> "Espanola"), anything else dropped. */
export const asciiOf = (s) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^\x20-\x7e]/g, '').replace(/\s+/g, ' ').trim();

/*
 * A Census NAME is "<name> <legal description>": "Oshkosh city", "Fox
 * Crossing village", "Juneau city and borough". The consolidated governments
 * carry both halves of a merger: "Nashville-Davidson metropolitan government
 * (balance)" is Nashville.
 */
const SUFFIX = / (city and borough|city|town|village|borough|CDP|municipality|comunidad|zona urbana|corporation|urban county|(consolidated|unified|metropolitan|metro) government)$/;
const RENAME = { 'Urban Honolulu': 'Honolulu' };
export function censusName(name, lsad) {
  let n = asciiOf(name).replace(/ \(balance\)$/, '');
  n = n.replace(SUFFIX, '');
  if (['00', 'CG', 'MG', 'UC', 'UG'].includes(lsad)) {
    const first = n.split(/[-/,]/)[0].trim();
    if (first && first !== n) n = first;
  }
  return RENAME[n] ?? n;
}

const rows = [];
let skipped = 0;
const push = (name, lat, lon, region, reach) => {
  if (!name || !region || !Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) { skipped++; return; }
  rows.push([name, lat.toFixed(5), lon.toFixed(5), region, String(Math.max(300, Math.round(reach / 50) * 50))]);
};

/* US: Census places. */
const census = readdirSync(src).find((f) => /_Gaz_place_national\.txt$/.test(f));
if (!census) throw new Error(`no *_Gaz_place_national.txt in ${src}`);
const lines = readFileSync(join(src, census), 'utf8').split(/\r?\n/);
const cols = lines[0].split('|').map((c) => c.trim());
const ix = (c) => { const i = cols.indexOf(c); if (i < 0) throw new Error(`census file has no ${c} column`); return i; };
const [iUsps, iName, iLsad, iLand, iLat, iLon] = ['USPS', 'NAME', 'LSAD', 'ALAND', 'INTPTLAT', 'INTPTLONG'].map(ix);
let nUs = 0;
for (const line of lines.slice(1)) {
  if (!line.trim()) continue;
  const f = line.split('|').map((c) => c.trim());
  const land = Number(f[iLand]) || 0;
  push(censusName(f[iName], f[iLsad]), Number(f[iLat]), Number(f[iLon]), f[iUsps], Math.sqrt(land / Math.PI));
  nUs++;
}

/* Elsewhere: Natural Earth. The US and its territories the Census covers are skipped. */
const SHORT = { 'United Kingdom': 'UK', 'United States of America': 'USA', 'Republic of Korea': 'South Korea', 'Czech Republic': 'Czechia' };
const COVERED = new Set(['US', 'PR']);
const ne = JSON.parse(readFileSync(join(src, 'ne_10m_populated_places_simple.geojson'), 'utf8'));
let nWorld = 0;
for (const { properties: p, geometry: g } of ne.features) {
  if (COVERED.has(p.iso_a2) || p.adm0name === 'United States of America') continue;
  const country = asciiOf(SHORT[p.adm0name] ?? p.adm0name);
  const [lon, lat] = g.coordinates;
  const pop = Math.max(Number(p.pop_max) || 0, 1000);
  push(asciiOf(p.nameascii || p.name), lat, lon, country, 1000 * Math.pow(pop / 10_000, 0.4));
  nWorld++;
}

rows.sort((a, b) => (a[3] < b[3] ? -1 : a[3] > b[3] ? 1 : a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] - b[1] || a[2] - b[2]));
const head = [
  '# Casa gazetteer: places for naming unsaved positions offline (docs/area-names.md, tools/gazetteer/build.mjs).',
  `# Sources: US Census Gazetteer ${census.slice(0, 4)} places (public domain), Natural Earth 10m populated places (public domain).`,
  `# ${rows.length} places. Columns: name, lat, lon, region (US postal code or country), reach_m`,
];
const text = head.join('\n') + '\n' + rows.map((r) => r.join('\t')).join('\n') + '\n';
const gz = gzipSync(Buffer.from(text), { level: 9 });
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, gz);
console.log(`wrote ${out}: ${rows.length} places (${nUs} US, ${nWorld} elsewhere), ${skipped} skipped, ${(gz.length / 1024).toFixed(0)} KB gzipped`);
