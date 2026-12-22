/*
 * Toll route (src/toll/, web/assets/toll-view.js, docs/toll-route.md) on small made-up maps:
 * every sensible trade of time against tolls is found, an unknown price is never free, tolls depend on
 * direction and date, budgets hold, route points reproduce a route or say they cannot; the API keeps
 * people apart and sends nothing out unless asked.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { serialize } from 'node:v8';
import { execFileSync } from 'node:child_process';
import Fastify from 'fastify';
import { tmpDir } from './tmp.mjs';
import { encodeGraph, decodeGraph, Roads } from '../dist/toll/graph.js';
import { tariff, pointCents, pointName } from '../dist/toll/price.js';
import { pareto, follow } from '../dist/toll/search.js';
import { rank, shortlist } from '../dist/toll/rank.js';
import { answer, roadsFor } from '../dist/toll/engine.js';
import { appleLink, googleLink } from '../dist/toll/links.js';
import { TollService } from '../dist/toll/service.js';
import { PlaceIndex, censusAddress } from '../dist/toll/places.js';
import { TollStore } from '../dist/toll/store.js';
import { registerTollRoutes } from '../dist/toll/routes.js';
import { addAreas } from '../tools/toll/rates.mjs';
import { placer } from '../tools/toll/place.mjs';
import * as UI from '../web/assets/toll-view.js';

const price = (cents, from = '2026-01-01', to = '2026-12-31') => ({ from, to, tag: cents, cash: cents * 2, src: 's' });
const RATES = {
  version: 2, read: '2026-12-22', roads: { il: 'Illinois Tollway', oh: 'Ohio Turnpike', pa: 'Pennsylvania Turnpike' }, sources: { s: { name: 'Official table', url: 'https://example.org/t' } },
  point: { 'il:1': { name: 'One', prices: [price(10000)] }, 'il:2': { name: 'Two', prices: [price(6000), price(7000, '2027-01-01', '2027-12-31')] }, 'il:3': { name: 'Three', prices: [price(300)] } },
  ticket: { oh: { name: 'Ohio Turnpike', tables: [{ from: '2026-01-01', to: '2026-12-31', tag: { '10-20': 500, '10-30': null }, cash: { '10-20': 900 }, src: 's' }] } },
};
const DAY = '2026-12-22', PREFS = { hourValue: 20, maxToll: null, maxMinutes: null, pay: 'tag', mpg: 25, gas: 3 };
/** A map from roads between named places; each road is cut into pieces of at most half an hour. */
function world(at, roads) {
  const names = Object.keys(at), nodes = names.map((k) => at[k]), edges = [];
  for (const r of roads) {
    const [a, b] = r.way.split('>'), n = Math.max(r.cut ?? 1, Math.ceil(r.min / 30)); const A = at[a], B = at[b], bend = r.bend ?? 0; const ids = [names.indexOf(a)];
    for (let i = 1; i < n; i++) { const f = i / n; nodes.push([A[0] + (B[0] - A[0]) * f + bend * Math.sin(Math.PI * f), A[1] + (B[1] - A[1]) * f]); ids.push(nodes.length - 1); } ids.push(names.indexOf(b));
    for (let i = 0; i < n; i++) {
      const e = { from: ids[i], to: ids[i + 1], ds: (r.min * 600) / n, m: ((r.km ?? r.min) * 1000) / n, cls: r.cls ?? 3, name: r.name ?? r.way, ...(r.shape ? { geo: [[(nodes[ids[i]][0] + nodes[ids[i + 1]][0]) / 2, (nodes[ids[i]][1] + nodes[ids[i + 1]][1]) / 2]] } : {}) };
      const f = edges.push({ ...e, ...(i === 0 ? { ev: r.ev, unknown: r.unknown } : i === n - 1 && r.out ? { ev: r.out } : {}) }) - 1;
      if (!r.oneway) { edges.push({ ...e, from: e.to, to: e.from, twin: f }); edges[f].twin = f + 1; }
    }
  }
  const { graph, geo } = encodeGraph({ nodes, edges, meta: { area: 'Testland', date: '2026-12-21' } }); return { g: decodeGraph(graph, geo), roads: Roads.of(graph, geo), graph, geo };
}
const flat = (key) => ({ key, mode: 'flat' }), 
  /** The junction at a place: the file sorts them, so it is looked up. */
  ends = (g, p) => ({ at: [[g.lat.findIndex((la, i) => la === Math.round(p[0] * 1e6) && g.lon[i] === Math.round(p[1] * 1e6)), 0]] });
const solve = (g, day = DAY, pay = 'tag', a = S, b = E) => { const t = tariff(g, RATES, day, pay); return { t, routes: pareto(g, t, ends(g, a), ends(g, b)).routes.sort((x, y) => x.ds - y.ds) }; };
const S = [41, -88], E = [41, -87];
const options = [[780, 10000], [840, 6000], [900, 0]].map(([minutes, cents]) => ({ minutes, cents, unknown: [], fuelCents: 0 }));

test('the middle route no blend of time and money ever picks is found, and a $60 budget picks it', () => {
  const { g } = world({ s: S, e: E }, [{ way: 's>e', min: 780, ev: flat('il:1'), name: 'A' }, { way: 's>e', min: 840, ev: flat('il:2'), name: 'B' }, { way: 's>e', min: 900, name: 'C' }, { way: 's>e', min: 850, ev: flat('il:2'), name: 'worse' }]);
  assert.deepEqual(solve(g).routes.map((r) => [Math.round(r.ds / 600), r.cents]), [[780, 10000], [840, 6000], [900, 0]]);
  for (let v = 0; v <= 200; v++) assert.notEqual(rank(options, { ...PREFS, hourValue: v }).pick, 1);
  const r = rank(options, { ...PREFS, hourValue: 100, maxToll: 6000 });
  assert.equal(r.pick, 1); assert.deepEqual(r.fits, ['over-budget', 'ok', 'ok']); assert.ok(shortlist(options, r).includes(1));
});
test('the time limit holds, alone and with the budget; nothing that fits means no pick', () => {
  assert.equal(rank(options, { ...PREFS, maxMinutes: 850 }).pick, 1);
  assert.equal(rank(options, { ...PREFS, maxMinutes: 800 }).pick, 0);
  assert.equal(rank(options, { ...PREFS, maxMinutes: 800, maxToll: 6000 }).pick, null);
});
test('an unknown price is never free: named, outside every budget, never picked, never the cheapest', () => {
  const { g } = world({ s: S, e: E }, [{ way: 's>e', min: 60, unknown: 'Indiana Toll Road' }, { way: 's>e', min: 90, ev: flat('il:3') }, { way: 's>e', min: 70, ev: flat('il:99') }]);
  const { t, routes } = solve(g); const blind = routes.filter((r) => r.unknown);
  assert.ok(routes.some((r) => r.cents === 300 && !r.unknown), 'the known route survives beside faster unknown ones');
  assert.equal(blind.length, 1, 'of two roads without a price only the quicker one is worth showing'); for (const r of blind) assert.ok(follow(g, t, r.edges).unknown);
  const list = routes.map((r) => ({ minutes: r.ds / 600, cents: r.cents, unknown: r.unknown ? ['x'] : [], fuelCents: 0 })), k = rank(list, { ...PREFS, maxToll: 100_000 });
  for (const i of [k.pick, k.fastest, k.cheapest]) assert.equal(list[i].unknown.length, 0);
  assert.ok(k.fits.filter((f) => f === 'unknown').length === 1);
  const only = world({ s: S, e: E }, [{ way: 's>e', min: 60, unknown: 'Indiana Toll Road' }]).roads; const a = answer(only, RATES, { from: S, to: E, day: DAY, prefs: PREFS });
  assert.equal(a.routes[0].fit, 'unknown'); assert.match(a.notes.join(), /none can be recommended/); assert.equal(a.routes.some((r) => r.tags.length), false);
});
test('prices follow the date and the way of paying; a day without a price is unknown', () => {
  assert.equal(pointCents(RATES, 'il:2', '2026-12-31', 'tag'), 6000); assert.equal(pointCents(RATES, 'il:2', '2027-01-01', 'tag'), 7000);
  assert.equal(pointCents(RATES, 'il:2', '2026-12-31', 'cash'), 12000); assert.equal(pointCents(RATES, 'il:2', '2028-01-01', 'tag'), -1); assert.equal(pointCents(RATES, 'il:1', '2027-01-01', 'tag'), -1);
});
test('a toll charged in one direction only', () => {
  const { g } = world({ s: S, e: E }, [{ way: 's>e', min: 30, oneway: true, ev: flat('il:3') }, { way: 'e>s', min: 30, oneway: true }]);
  assert.equal(solve(g).routes[0].cents, 300); assert.equal(solve(g, DAY, 'tag', E, S).routes[0].cents, 0);
});
test('a ticket road is priced by where you got on and off; a pair without a price is unknown', () => {
  const inn = { key: 'oh:10', mode: 'in' };
  const go = (exit, pay) => { const { g } = world({ s: S, e: E }, [{ way: 's>e', min: 60, ev: inn, out: { key: exit, mode: 'out' }, oneway: true }]); return solve(g, DAY, pay).routes[0]; };
  assert.deepEqual([go('oh:20', 'tag').cents, go('oh:20', 'cash').cents], [500, 900]); assert.equal(go('oh:20', 'tag').unknown, 0); assert.ok(go('oh:30', 'tag').unknown);
});
test('route points: none for the way a map app takes anyway, a few for another, and an honest no', () => {
  const at = { s: S, e: E };
  const { roads: map } = world(at, [{ way: 's>e', min: 60, km: 85, cut: 12, ev: flat('il:3'), name: 'I 1', cls: 6 }, { way: 's>e', min: 85, km: 90, cut: 12, bend: 0.2, name: 'US 2' }]);
  const { routes } = answer(map, RATES, { from: S, to: E, day: DAY, prefs: PREFS }); const fast = routes.find((r) => r.cents), slow = routes.find((r) => !r.cents);
  assert.deepEqual([fast.follows, fast.points.length], ['likely', 0]); assert.equal(slow.follows, 'likely'); assert.equal(slow.points.length, 1); assert.equal(slow.points[0].road, 'US 2');
  assert.match(slow.apple, /&waypoint=/); assert.doesNotMatch(fast.apple, /waypoint/);
  // Six bits of toll road to dodge one after the other: more than a few points can hold.
  const hop = {}, roads = []; for (let i = 0; i <= 8; i++) hop[i === 0 ? 's' : i === 8 ? 'e' : `n${i}`] = [41, -88 + i / 8]; const k = Object.keys(hop);
  for (let i = 0; i < 8; i++) roads.push({ way: `${k[i]}>${k[i + 1]}`, min: 10, km: 12, cut: 3, cls: 6, ev: flat('il:3'), name: 'I 1' }, { way: `${k[i]}>${k[i + 1]}`, min: 20, km: 14, cut: 4, bend: 0.03, name: `US ${i}` });
  const hard = answer(world(hop, roads).roads, RATES, { from: S, to: E, day: DAY, prefs: PREFS }).routes.find((r) => !r.cents);
  assert.equal(hard.follows, 'no'); assert.equal(hard.points.length, 0);
});
test('the links are in the formats that were tried on a phone', () => {
  const via = [[41.5, -87.5], [41.6, -87.4]];
  assert.equal(appleLink(S, E, via), 'https://maps.apple.com/directions?source=41.00000,-88.00000&destination=41.00000,-87.00000&waypoint=41.50000,-87.50000&waypoint=41.60000,-87.40000&mode=driving');
  assert.equal(googleLink(S, E, via), 'https://www.google.com/maps/dir/?api=1&origin=41.00000,-88.00000&destination=41.00000,-87.00000&waypoints=41.50000,-87.50000%7C41.60000,-87.40000&travelmode=driving');
});
test('outside the area is refused, not routed from its edge', () => {
  const { roads } = world({ s: S, e: E }, [{ way: 's>e', min: 60 }]);
  assert.throws(() => answer(roads, RATES, { from: [39, -80], to: E, day: DAY, prefs: PREFS }), (e) => e.status === 422 && /outside the area/.test(e.message));
});

test('two ticket roads after each other are each priced by their own entrance and exit', () => {
  const rates = { ...RATES, ticket: { ...RATES.ticket, pa: { name: 'Pennsylvania Turnpike', tables: [{ from: '2026-01-01', to: '2026-12-31', tag: { '1-2': 70 }, cash: { '1-2': 140 }, src: 's' }] } } };
  const { roads } = world({ s: S, m: [41, -87.5], e: E }, [{ way: 's>m', min: 60, ev: { key: 'oh:10', mode: 'in' }, out: { key: 'oh:20', mode: 'out' }, oneway: true }, { way: 'm>e', min: 60, ev: { key: 'pa:1', mode: 'in' }, out: { key: 'pa:2', mode: 'out' }, oneway: true }]);
  const [r] = answer(roads, rates, { from: S, to: E, day: DAY, prefs: PREFS }).routes; assert.equal(r.cents, 570); assert.deepEqual(r.tolls.map((t) => t.cents), [500, 70]);
});
test('a long trip loads small roads only near its ends, and finds the way across the tiles', () => {
  const at = {}, list = []; for (let i = 0; i <= 12; i++) at[`n${i}`] = [41, -90 + i]; at.side = [41.02, -84]; const a = at.n0, b = at.n12;
  for (let i = 0; i < 12; i++) list.push({ way: `n${i}>n${i + 1}`, min: 50, km: 84, cls: i % 11 ? 6 : 3, name: 'I 1' });
  list.push({ way: 'n6>side', min: 3, km: 2, cls: 0, name: 'Farm Lane' });
  const { roads, g } = world(at, list), part = roadsFor(roads, a, b), r = answer(roads, RATES, { from: a, to: b, day: DAY, prefs: PREFS });
  assert.equal(Math.round(r.routes[0].minutes), 600); assert.ok(part.e < g.e); assert.ok(!Array.from({ length: part.e }, (_, e) => part.nameOf(e)).includes('Farm Lane'));
  assert.ok(Array.from({ length: g.e }, (_, e) => g.nameOf(e)).includes('Farm Lane'));
});
test('toll points of an area file land on the right side of the road; one that finds no road is an error', () => {
  // Two one-way carriageways along 41 N with exit 5 half way, an entrance and an exit ramp there.
  const spot = { 1: [41, -88], 2: [41, -87.95], 3: [41, -87.9], 4: [41.0004, -87.9], 5: [41.0004, -87.95], 6: [41.0004, -88], 7: [40.995, -87.945], 8: [40.995, -87.955] };
  const road = (id, n, cls, ref) => ({ id, n, cls, one: true, toll: true, t: { ref } }), R = [road(10, [1, 2, 3], 6, 'I 9'), road(11, [4, 5, 6], 6, 'I 9'), road(12, [7, 3], 5), road(13, [2, 8], 5)];
  const hits = [], place = placer({ R, P: (i) => spot[i], osm: (id) => id, exits: new Map([[2, { id: 2, ref: '5' }], [5, { id: 5, ref: '5' }]]), points: new Map(), put: (a, b, key) => hits.push(`${key} ${a}-${b}`) });
  const on = (w) => { hits.length = 0; place('k', w); return [...new Set(hits)].sort(); };
  assert.deepEqual(on({ before: '5', road: 'I 9', go: 'E' }), ['k 1-2']); assert.deepEqual(on({ before: '5', road: 'I 9', go: 'W' }), ['k 4-5']);
  assert.deepEqual(on({ at: [41, -87.92], go: 'E' }), ['k 2-3']); assert.deepEqual(on({ at: [41, -87.92] }), ['k 2-3', 'k 4-5']);
  assert.deepEqual(on({ ramps: [41, -87.95], off: 'E' }), ['k 2-8']); assert.deepEqual(on({ way: [10] }), ['k 1-2']);
  assert.throws(() => place('k', { before: '6', road: 'I 9', go: 'E' }), /no exit 6/); assert.throws(() => place('k', { at: [42, -87] }), /no road/);
});

/** The price lists in the repository, together as the build joins them. */
const areas = readdirSync(new URL('../tools/toll/areas/', import.meta.url)).filter((f) => f.endsWith('.json')).map((f) => ({ file: f, ...JSON.parse(readFileSync(new URL(`../tools/toll/areas/${f}`, import.meta.url), 'utf8')) }));
const LIST = { version: 2, read: DAY, roads: {}, sources: {}, point: {}, ticket: {} }; addAreas(LIST, areas);
const sum = (keys, day, pay) => keys.reduce((n, k) => { const c = pointCents(LIST, k, day, pay); assert.ok(c >= 0, `${k} has no price on ${day}`); return n + c; }, 0);
test('Pennsylvania Turnpike: the toll points add up to the operator\'s own through price', () => {
  const main = ['T32', 'T47', 'T54', 'T64', 'T75', 'T79', 'T100', 'T145', 'T156', 'T168', 'T185', 'T195', 'T218', 'T233', 'T241', 'T244', 'T250', 'T276', 'T291'].map((k) => `pa:${k}`);
  assert.deepEqual([sum(main, DAY, 'tag'), sum(main, DAY, 'cash')], [4124, 8248]);
});
test('West Virginia Turnpike, RiverLink, Mackinac and the Michigan bridges: the published car prices', () => {
  assert.deepEqual([sum(['wv:A', 'wv:B', 'wv:C'], DAY, 'cash'), sum(['wv:48'], DAY, 'cash')], [1350, 89]); assert.deepEqual(['riv:lincoln', 'riv:kennedy', 'riv:lewis'].map((k) => [sum([k], DAY, 'tag'), sum([k], DAY, 'cash')]), [[279, 557], [279, 557], [279, 557]]);
  assert.equal(sum(['mackinac'], DAY, 'cash'), 400); assert.equal(pointCents(LIST, 'riv:lewis', '2027-07-01', 'tag'), -1, 'the next RiverLink price is not published');
});
test('leaving a ticket road where no gate is known: its price is unknown, and the ticket is not kept for later', () => {
  const at = { s: S, m: [41, -87.5], e: E }, inn = { key: 'oh:10', mode: 'in' };
  const { g } = world(at, [{ way: 's>m', min: 60, ev: inn, out: { key: 'oh:?', mode: 'end' }, oneway: true }, { way: 'm>e', min: 60, oneway: true, out: { key: 'oh:20', mode: 'out' } }]);
  const { t, routes: [r] } = solve(g); assert.ok(r.unknown); assert.equal(follow(g, t, r.edges).cents, 0);
  const free = world(at, [{ way: 's>m', min: 60, out: { key: 'oh:?', mode: 'end' }, oneway: true }, { way: 'm>e', min: 60, oneway: true }]).g; assert.deepEqual(solve(free).routes.map((x) => [x.cents, x.unknown]), [[0, 0]], 'without a ticket it means nothing');
});
test('a slower route has to save $5 an hour to be listed; the cheapest is listed anyway', () => {
  const RT = structuredClone(RATES); for (const [k, c] of [['a', 1000], ['b', 990], ['c', 400]]) RT.point[`il:${k}`] = { name: k, prices: [price(c)] };
  const { g } = world({ s: S, e: E }, [{ way: 's>e', min: 60, ev: flat('il:a') }, { way: 's>e', min: 90, ev: flat('il:b') }, { way: 's>e', min: 100, ev: flat('il:c') }, { way: 's>e', min: 400 }]);
  assert.deepEqual(pareto(g, tariff(g, RT, DAY, 'tag'), ends(g, S), ends(g, E)).routes.map((r) => [Math.round(r.ds / 600), r.cents]), [[60, 1000], [100, 400], [400, 0]]);
});
test('a toll point is named once: its own name, or its road and its own', () => {
  const r = { roads: { gsp: 'Garden State Parkway', va: 'Richmond toll road', 'va:cbbt': 'Chesapeake Bay Bridge-Tunnel' }, point: { 'gsp:x': { name: 'Garden State Parkway, Toms River' }, 'va:cbbt': { name: 'Chesapeake Bay Bridge-Tunnel' }, 'va:p': { name: 'Powhite' } } };
  assert.deepEqual(['gsp:x', 'va:cbbt', 'va:p'].map((k) => pointName(r, k)), ['Garden State Parkway, Toms River', 'Chesapeake Bay Bridge-Tunnel', 'Richmond toll road: Powhite']);
});
test('New York, New Jersey, Maryland, Delaware and Virginia: the published car prices', () => {
  const both = (k) => ['tag', 'cash'].map((p) => pointCents(LIST, k, DAY, p));
  assert.deepEqual(Object.fromEntries(['va:cbbt', 'va:powhite', 'dtr:main', 'gw:airport', 'de:newark', 'de:dover', 'drba:memorial', 'md:jfk', 'md:bay', 'gsp:toms-river', 'ny:cuomo', 'panynj:holland', 'nycz'].map((k) => [k, both(k)])), {
    'va:cbbt': [2100, 2100], 'va:powhite': [100, 200], 'dtr:main': [400, 560], 'gw:airport': [580, 580], 'de:newark': [500, 500], 'de:dover': [600, 600], 'drba:memorial': [500, 600], 'md:jfk': [800, 1200], 'md:bay': [400, 600], 'gsp:toms-river': [113, 120], 'ny:cuomo': [1269, 1269], 'panynj:holland': [2330, 2330], nycz: [900, 1350] });
  assert.equal(pointCents(LIST, 'gsp:toms-river', '2027-01-01', 'tag'), -1, 'the next Parkway price is not published');
});
test('Florida and South Carolina: the published car prices; an exit whose direction is not known has none', () => {
  const both = (k) => ['tag', 'cash'].map((p) => pointCents(LIST, k, DAY, p)), sum = (...ks) => ks.map(both).reduce((a, b) => [a[0] + b[0], a[1] + b[1]]);
  assert.deepEqual(sum('polk:8', 'polk:13', 'polk:16', 'polk:19'), [348, 462], 'Polk Parkway from end to end');
  assert.deepEqual(sum('sun:21', 'sun:32', 'sun:49', 'sun:57', 'sun:65'), [550, 696], 'Suncoast Parkway from end to end');
  assert.deepEqual(Object.fromEntries(['flt:236', 'aa:east', 'sky:n', 'mb:bridge', 'soconn:west', 'soconn:sc20', 'hef:37'].map((k) => [k, both(k)])), {
    'flt:236': [413, 518], 'aa:east': [318, 351], 'sky:n': [116, 162], 'mb:bridge': [300, 400], 'soconn:west': [225, 225], 'soconn:sc20': [150, 150], 'hef:37': [-1, -1] });
});
test('price lists: a second price for a day, an unknown source and a bare $0 stop the build', () => {
  const area = (p) => [{ file: 'x.json', roads: [{ id: 'x', title: 'X' }], sources: { s: { name: 'S', url: 'https://example.org' } }, points: [{ key: 'x:1', name: '1', place: {}, prices: p }] }], into = () => ({ roads: {}, sources: {}, point: {}, ticket: {} });
  addAreas(into(), area([price(100)])); for (const bad of [[price(100), price(200)], [{ ...price(100), src: 'nobody' }], [price(0)], [price(1.5)]]) assert.throws(() => addAreas(into(), area(bad)));
});

function install(dir) {
  mkdirSync(dir, { recursive: true }); const { graph, geo } = world({ s: S, e: E }, [{ way: 's>e', min: 60, ev: flat('il:3'), cls: 3 }, { way: 's>e', min: 90, bend: 0.2, shape: true }]);
  writeFileSync(join(dir, 'graph.bin'), graph); writeFileSync(join(dir, 'geo.bin'), geo); writeFileSync(join(dir, 'rates.json'), JSON.stringify(RATES));
  const v8 = join(tmpDir('toll-x-'), 'il.v8');
  writeFileSync(v8, serialize({ ids: Float64Array.of(1, 2), lat6: Int32Array.of(41e6, 41.01e6), lon6: Int32Array.of(-88e6, -88.01e6), places: [{ name: 'Alton', k: 'town', lat: 41, lon: -88 }, { name: "O'Fallon", k: 'town', lat: 41, lon: -87 }], pois: [], areas: [{ name: "O'Neil Airport", k: 'aerodrome', ns: [1, 2] }], streets: [{ name: 'North Main Street', n: 1, len: 5 }] }));
  execFileSync(process.execPath, [new URL('../tools/toll/places.mjs', import.meta.url).pathname, dir, `IL:${v8}`, `WV:${v8}`]);
}
async function serve({ data = true } = {}) {
  const root = tmpDir('toll-'), dir = join(root, 'tolls'); if (data) install(dir);
  const who = { user: 'devon', role: 'admin', device: 't' }, sent = [], logged = [];
  const service = new TollService(dir), index = new PlaceIndex(dir), app = Fastify();
  app.addHook('onRequest', async (q) => { q.principal = { ...who }; });
  registerTollRoutes(app, { service, store: new TollStore(root), index, audit: { log: (e) => logged.push(e) }, surfaceAllowed: (r) => r !== 'guest', places: () => [{ name: 'Alton cabin', lat: 41, lon: -88 }],
    fetch: async (u) => { sent.push(String(u)); return Response.json({ result: { addressMatches: [{ matchedAddress: '1 MAIN ST, ALTON, IL', coordinates: { x: -88, y: 41 } }] } }); } });
  const call = async (method, url, payload) => { const r = await app.inject({ method, url: `/api/v1/tolls${url}`, payload }); return { code: r.statusCode, body: r.json() }; };
  return { call, who, sent, logged, end: async () => { service.stop(); index.close(); await app.close(); } };
}
const trip = { from: { name: 'S', lat: S[0], lon: S[1] }, to: { name: 'E', lat: E[0], lon: E[1] }, day: DAY };

test('API: a trip answered by the search thread; bad questions are refused with the reason', async () => {
  const s = await serve();
  try {
    assert.equal((await s.call('GET', '')).body.ready, true); assert.equal((await s.call('GET', '')).body.area, 'Testland');
    const r = await s.call('POST', '/routes', { ...trip, prefs: { maxToll: 0 } }); assert.equal(r.code, 200); const pick = r.body.routes.find((x) => x.tags.includes('pick')); assert.equal(pick.cents, 0); assert.equal(r.body.day, DAY);
    assert.equal((await s.call('POST', '/routes', { ...trip, day: 'soon' })).code, 400); assert.equal((await s.call('POST', '/routes', { ...trip, to: null })).code, 400);
    assert.equal((await s.call('POST', '/routes', { ...trip, prefs: { mpg: 0 } })).code, 400); assert.equal((await s.call('POST', '/routes', { ...trip, to: { name: 'far', lat: 30, lon: -80 } })).code, 422);
  } finally { await s.end(); }
});
test('API: search stays in the house; only the explicit address lookup goes out, with the typed text alone', async () => {
  const s = await serve();
  try {
    const find = async (q) => (await s.call('POST', '/search', { q, near: S })).body.hits;
    assert.deepEqual((await find('alton')).slice(0, 2).map((h) => h.name), ['Alton cabin', 'Alton']);
    for (const q of ['alton west virginia', 'Alton, WV']) { const h = await find(q); assert.equal(h[0].name, 'Alton'); assert.ok(h.every((x) => /WV$/.test(x.detail)), q); };
    assert.equal((await find('ofallon'))[0].name, "O'Fallon"); assert.equal((await find("o'fallon"))[0].name, "O'Fallon"); assert.equal((await find('oneil airport'))[0].lat, 41.005);
    const st = (await find('12 N Main St Alton IL'))[0]; assert.equal(st.name, 'North Main Street'); assert.equal(st.streetOnly, true);
    assert.deepEqual(await find('" OR *'), []); assert.equal(s.sent.length, 0);
    assert.equal((await s.call('POST', '/address', { q: '1 Main St, Alton' })).body.hits[0].kind, 'address');
    assert.equal(s.sent.length, 1); assert.deepEqual([...new URL(s.sent[0]).searchParams.keys()].sort(), ['address', 'benchmark', 'format']);
    await assert.rejects(censusAddress('x', async () => new Response('', { status: 500 })), /500/);
  } finally { await s.end(); }
});
test('API: preferences and saved trips are per person; a closed surface is a 404', async () => {
  const s = await serve();
  try {
    await s.call('PUT', '/prefs', { hourValue: 35 }); const { body } = await s.call('POST', '/saved', { name: 'Trip', from: null, to: trip.to });
    assert.equal(body.saved.prefs.hourValue, 35); assert.ok(!JSON.stringify(s.logged).includes('Trip'), 'the log does not say where');
    s.who.user = 'vida'; const v = (await s.call('GET', '')).body; assert.deepEqual([v.saved.length, v.prefs.hourValue], [0, 20]); assert.equal((await s.call('DELETE', `/saved/${body.saved.id}`)).code, 404);
    s.who.user = 'devon'; assert.equal((await s.call('GET', '')).body.saved.length, 1); assert.equal((await s.call('DELETE', `/saved/${body.saved.id}`)).code, 200);
    s.who.role = 'guest'; assert.equal((await s.call('GET', '')).code, 404); assert.equal((await s.call('POST', '/routes', trip)).code, 404);
  } finally { await s.end(); }
});
test('API: without the data files the page is told what is missing', async () => {
  const s = await serve({ data: false });
  try { const { body } = await s.call('GET', ''); assert.equal(body.ready, false); assert.match(body.reason, /graph\.bin/); assert.equal((await s.call('POST', '/routes', trip)).code, 503); assert.equal((await s.call('POST', '/search', { q: 'alton' })).code, 503); } finally { await s.end(); }
});

test('page: words and numbers', () => {
  const r = { minutes: 72, miles: 74, cents: 300, fuelCents: 880, unknown: [], fit: 'ok', roads: ['<I 90>'], tolls: [], points: [], follows: 'likely', tags: ['pick'], slower: 0, saves: 0, worthBelow: null, apple: 'https://maps.apple.com/', google: 'javascript:alert(1)' };
  assert.equal(UI.tollText({ ...r, cents: 0, unknown: ['X'] }), 'price unknown'); assert.equal(UI.tollText({ ...r, unknown: ['X'] }), '$3.00 + price unknown'); assert.equal(UI.tollText({ ...r, cents: 0 }), 'No tolls');
  assert.equal(UI.compareText({ ...r, tags: [], slower: 6, saves: -80 }), '6 min longer, costs $0.80 more in tolls and fuel, compared with the fastest.');
  const h = UI.routeHtml(r, 0, [r]); assert.match(h, /&lt;I 90&gt;/); assert.doesNotMatch(h, /javascript:/); assert.match(UI.routeHtml({ ...r, follows: 'no' }, 0, [r]), /cannot be kept on this route/);
  assert.match(UI.resultsHtml({ routes: [r], notes: [], sources: [], day: DAY, mapDate: '' }), /Apple\/Google Maps has the final say on the route/);
  assert.equal(UI.hourOf(0), 5); assert.equal(UI.hourOf(100), 60); assert.equal(UI.hourOf(UI.posOf(20)), 20); assert.equal(UI.span(59.7), '1 h'); assert.equal(UI.coords('41.88, -87.63').lat, 41.88); assert.equal(UI.coords('rockford'), null);
});
