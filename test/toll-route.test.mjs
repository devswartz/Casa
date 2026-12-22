/*
 * Toll route (src/toll/, web/assets/toll-view.js, docs/toll-route.md) on small made-up maps:
 * every sensible trade of time against tolls is found, an unknown price is never free, tolls depend on
 * direction and date, budgets hold, route points reproduce a route or say they cannot; the API keeps
 * people apart and sends nothing out unless asked.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { serialize } from 'node:v8';
import { execFileSync } from 'node:child_process';
import Fastify from 'fastify';
import { tmpDir } from './tmp.mjs';
import { encodeGraph, decodeGraph } from '../dist/toll/graph.js';
import { tariff, pointCents } from '../dist/toll/price.js';
import { pareto, follow } from '../dist/toll/search.js';
import { rank, shortlist } from '../dist/toll/rank.js';
import { answer } from '../dist/toll/engine.js';
import { appleLink, googleLink } from '../dist/toll/links.js';
import { TollService } from '../dist/toll/service.js';
import { PlaceIndex, censusAddress } from '../dist/toll/places.js';
import { TollStore } from '../dist/toll/store.js';
import { registerTollRoutes } from '../dist/toll/routes.js';
import * as UI from '../web/assets/toll-view.js';

const price = (cents, from = '2026-01-01', to = '2026-12-31') => ({ from, to, tag: cents, cash: cents * 2, src: 's' });
const RATES = {
  version: 1, read: '2026-12-22', sources: { s: { name: 'Official table', url: 'https://example.org/t' } },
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
  const { graph, geo } = encodeGraph({ nodes, edges, meta: { area: 'Testland', date: '2026-12-21' } }); return { g: decodeGraph(graph, geo), graph, geo };
}
const flat = (key) => ({ key, mode: 'flat' }), ends = (v) => ({ at: [[v, 0]] });
const solve = (g, day = DAY, pay = 'tag', a = 0, b = 1) => { const t = tariff(g, RATES, day, pay); return { t, routes: pareto(g, t, ends(a), ends(b)).routes.sort((x, y) => x.ds - y.ds) }; };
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
  assert.equal(blind.length, 2); for (const r of blind) assert.ok(follow(g, t, r.edges).unknown);
  const list = routes.map((r) => ({ minutes: r.ds / 600, cents: r.cents, unknown: r.unknown ? ['x'] : [], fuelCents: 0 })), k = rank(list, { ...PREFS, maxToll: 100_000 });
  for (const i of [k.pick, k.fastest, k.cheapest]) assert.equal(list[i].unknown.length, 0);
  assert.ok(k.fits.filter((f) => f === 'unknown').length === 2);
  const only = world({ s: S, e: E }, [{ way: 's>e', min: 60, unknown: 'Indiana Toll Road' }]).g; const a = answer(only, RATES, { from: S, to: E, day: DAY, prefs: PREFS });
  assert.equal(a.routes[0].fit, 'unknown'); assert.match(a.notes.join(), /none can be recommended/); assert.equal(a.routes.some((r) => r.tags.length), false);
});
test('prices follow the date and the way of paying; a day without a price is unknown', () => {
  assert.equal(pointCents(RATES, 'il:2', '2026-12-31', 'tag'), 6000); assert.equal(pointCents(RATES, 'il:2', '2027-01-01', 'tag'), 7000);
  assert.equal(pointCents(RATES, 'il:2', '2026-12-31', 'cash'), 12000); assert.equal(pointCents(RATES, 'il:2', '2028-01-01', 'tag'), -1); assert.equal(pointCents(RATES, 'il:1', '2027-01-01', 'tag'), -1);
});
test('a toll charged in one direction only', () => {
  const { g } = world({ s: S, e: E }, [{ way: 's>e', min: 30, oneway: true, ev: flat('il:3') }, { way: 'e>s', min: 30, oneway: true }]);
  assert.equal(solve(g).routes[0].cents, 300); assert.equal(solve(g, DAY, 'tag', 1, 0).routes[0].cents, 0);
});
test('a ticket road is priced by where you got on and off; a pair without a price is unknown', () => {
  const inn = { key: 'oh:10', mode: 'in' };
  const go = (exit, pay) => { const { g } = world({ s: S, e: E }, [{ way: 's>e', min: 60, ev: inn, out: { key: exit, mode: 'out' }, oneway: true }]); return solve(g, DAY, pay).routes[0]; };
  assert.deepEqual([go('oh:20', 'tag').cents, go('oh:20', 'cash').cents], [500, 900]); assert.equal(go('oh:20', 'tag').unknown, 0); assert.ok(go('oh:30', 'tag').unknown);
});
test('route points: none for the way a map app takes anyway, a few for another, and an honest no', () => {
  const at = { s: S, e: E };
  const { g } = world(at, [{ way: 's>e', min: 60, km: 85, cut: 12, ev: flat('il:3'), name: 'I 1', cls: 6 }, { way: 's>e', min: 85, km: 90, cut: 12, bend: 0.2, name: 'US 2' }]);
  const { routes } = answer(g, RATES, { from: S, to: E, day: DAY, prefs: PREFS }); const fast = routes.find((r) => r.cents), slow = routes.find((r) => !r.cents);
  assert.deepEqual([fast.follows, fast.points.length], ['likely', 0]); assert.equal(slow.follows, 'likely'); assert.equal(slow.points.length, 1); assert.equal(slow.points[0].road, 'US 2');
  assert.match(slow.apple, /&waypoint=/); assert.doesNotMatch(fast.apple, /waypoint/);
  // Six bits of toll road to dodge one after the other: more than a few points can hold.
  const hop = {}, roads = []; for (let i = 0; i <= 8; i++) hop[i === 0 ? 's' : i === 8 ? 'e' : `n${i}`] = [41, -88 + i / 8]; const k = Object.keys(hop);
  for (let i = 0; i < 8; i++) roads.push({ way: `${k[i]}>${k[i + 1]}`, min: 10, km: 12, cut: 3, cls: 6, ev: flat('il:3'), name: 'I 1' }, { way: `${k[i]}>${k[i + 1]}`, min: 20, km: 14, cut: 4, bend: 0.03, name: `US ${i}` });
  const hard = answer(world(hop, roads).g, RATES, { from: S, to: E, day: DAY, prefs: PREFS }).routes.find((r) => !r.cents);
  assert.equal(hard.follows, 'no'); assert.equal(hard.points.length, 0);
});
test('the links are in the formats that were tried on a phone', () => {
  const via = [[41.5, -87.5], [41.6, -87.4]];
  assert.equal(appleLink(S, E, via), 'https://maps.apple.com/directions?source=41.00000,-88.00000&destination=41.00000,-87.00000&waypoint=41.50000,-87.50000&waypoint=41.60000,-87.40000&mode=driving');
  assert.equal(googleLink(S, E, via), 'https://www.google.com/maps/dir/?api=1&origin=41.00000,-88.00000&destination=41.00000,-87.00000&waypoints=41.50000,-87.50000%7C41.60000,-87.40000&travelmode=driving');
});
test('outside the area is refused, not routed from its edge', () => {
  const { g } = world({ s: S, e: E }, [{ way: 's>e', min: 60 }]);
  assert.throws(() => answer(g, RATES, { from: [39, -80], to: E, day: DAY, prefs: PREFS }), (e) => e.status === 422 && /outside the area/.test(e.message));
});

function install(dir) {
  mkdirSync(dir, { recursive: true }); const { graph, geo } = world({ s: S, e: E }, [{ way: 's>e', min: 60, ev: flat('il:3'), cls: 3 }, { way: 's>e', min: 90, bend: 0.2, shape: true }]);
  writeFileSync(join(dir, 'graph.bin'), graph); writeFileSync(join(dir, 'geo.bin'), geo); writeFileSync(join(dir, 'rates.json'), JSON.stringify(RATES));
  const v8 = join(tmpDir('toll-x-'), 'il.v8');
  writeFileSync(v8, serialize({ ids: Float64Array.of(1, 2), lat6: Int32Array.of(41e6, 41.01e6), lon6: Int32Array.of(-88e6, -88.01e6), places: [{ name: 'Alton', k: 'town', lat: 41, lon: -88 }, { name: "O'Fallon", k: 'town', lat: 41, lon: -87 }], pois: [], areas: [{ name: "O'Neil Airport", k: 'aerodrome', ns: [1, 2] }], streets: [{ name: 'North Main Street', n: 1, len: 5 }] }));
  execFileSync(process.execPath, [new URL('../tools/toll/places.mjs', import.meta.url).pathname, dir, `IL:${v8}`]);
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
    assert.equal((await s.call('GET', '')).body.ready, true);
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
