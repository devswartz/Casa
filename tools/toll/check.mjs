/*
 * Last step of the toll-route build: do the toll points on the roads and the price list belong together?
 *   node tools/toll/check.mjs <data dir>
 * A toll point without a price, or a price without a toll point, is listed: read the list before the files
 * go to the casa box. A bridge that leads out of the area is no road to drive, so its toll point is gone too.
 * Then the trips of known.json, whose price the operator itself prints, are driven: each must come out to the cent.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Roads } from '../../dist/toll/graph.js';
import { answer } from '../../dist/toll/engine.js';
import { pointCents } from '../../dist/toll/price.js';

const dir = process.argv[2]; if (!dir) { console.error('usage: check.mjs <data dir>'); process.exit(2); }
const roads = Roads.open(join(dir, 'graph.bin'), join(dir, 'geo.bin')), rates = JSON.parse(readFileSync(join(dir, 'rates.json'), 'utf8'));
const g = roads.load(() => 'all'), events = g.events.filter(Boolean), flat = new Set(events.filter((e) => e.mode === 'flat').map((e) => e.key)), gates = new Set(events.filter((e) => e.mode === 'in' || e.mode === 'out').map((e) => e.key));
const list = (what, l) => { if (l.length) console.log(`${what} (${l.length}): ${l.sort().join(', ')}`); };
const days = [rates.read, `${Number(rates.read.slice(0, 4)) + 1}-02-01`];
for (const day of days) {
  list(`no price on ${day}`, [...flat].filter((k) => pointCents(rates, k, day, 'tag') < 0 || pointCents(rates, k, day, 'cash') < 0));
  const table = (road) => rates.ticket[road]?.tables.find((t) => t.from <= day && day <= t.to);
  list(`no table on ${day}`, [...new Set([...gates].map((k) => k.split(':')[0]))].filter((r) => !table(r)));
  list(`not in the table of ${day}`, [...gates].filter((k) => { const [road, id] = k.split(':'), t = table(road); return t && !Object.keys(t.tag).some((p) => p.split('-').includes(id)); }));
}
list('a price but no toll point', Object.keys(rates.point).filter((k) => !flat.has(k)));
const road = (k) => k.split(':')[0], here = new Set([...flat, ...gates].map(road));
const lost = [...new Set([...Object.keys(rates.point), ...Object.keys(rates.ticket)].map(road))].filter((r) => !here.has(r));
list('no toll point at all on (right only when the road leaves the area there)', lost.map((r) => rates.roads[r] ?? r));
console.log(`${flat.size} flat tolls and ${gates.size} interchanges on the roads; ${roads.meta.area}`);
let bad = 0; const known = JSON.parse(readFileSync(new URL('./known.json', import.meta.url), 'utf8')).filter((k) => !k.states || k.states.every((x) => roads.meta.states.includes(x)));
for (const k of known) for (const pay of ['tag', 'cash']) {
  const { routes } = answer(roads, rates, { from: k.from, to: k.to, day: k.day, prefs: { hourValue: 200, maxToll: null, maxMinutes: null, pay, mpg: 25, gas: 3 } });
  if (!routes.some((r) => r.cents === k[pay] && !r.unknown.length)) { bad++; console.error(`WRONG ${k.trip}, ${pay}: ${k[pay]} expected, found ${routes.map((r) => `${r.cents}${r.unknown.length ? ' + unknown' : ''} (${r.tolls.map((t) => `${t.name} ${t.cents}`).join(', ')})`).join(' | ')}`); }
}
console.log(`${known.length} known trips, both ways of paying: ${bad ? `${bad} wrong` : 'all right'}`); if (bad) process.exit(1);
