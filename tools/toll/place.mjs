/*
 * Puts the toll points of the area files (tools/toll/areas/*.json) on the roads of the map.
 * `place` of a point, one or a list:
 *   {"before":"39","road":"I 76","go":"E"}     the main road just before exit 39, driving east
 *   {"at":[lat,lon],"go":"E"}                  the main road at that spot; without `go` both ways
 *                                              (with `"link":true` the one ramp at that spot, only its own way)
 *   {"ramps":[lat,lon],"on":"S","off":"N"}     the entrances towards the south and the exits for cars coming
 *                                              north at the interchange there ("NS" for both)
 *   {"into":[[lat,lon],...],"not":"FDR"}       every road into the zone with this outline, but not the roads named
 *   {"osm":[ids]} {"way":[ids]}                gantries, or whole roads, of the map by number
 * `road` (a pattern for the map's road number or name) and `reach` (metres) narrow a place down.
 * A place that is not found is an error: a toll that silently goes missing would be a wrong price.
 */
import { metres } from '../../dist/toll/graph.js';

const GO = { N: [0, 1], S: [0, -1], E: [1, 0], W: [-1, 0] };
const DEG = Math.PI / 180;

export function placer({ R, P, osm, exits, points, put }) {
  const heading = (a, b) => { const A = P(a), B = P(b), x = (B[1] - A[1]) * Math.cos(A[0] * DEG), y = B[0] - A[0], l = Math.hypot(x, y) || 1; return [x / l, y / l]; };
  const cos = (u, v) => u[0] * v[0] + u[1] * v[1];
  const pieces = (r) => { const out = []; for (let i = 0; i + 1 < r.n.length; i++) { out.push([r.n[i], r.n[i + 1]]); if (!r.one) out.push([r.n[i + 1], r.n[i]]); } return out; };
  // Pieces of road by square of 0.01 degree, to look around a spot.
  const grid = new Map(), cell = (la, lo) => Math.floor(la * 100) * 100000 + Math.floor((lo + 180) * 100), byNode = new Map();
  for (const r of R) for (const [a, b] of pieces(r)) {
    const it = { r, a, b }, A = P(a), B = P(b), seen = new Set(), steps = 1 + Math.floor(metres(A, B) / 500); for (let i = 0; i <= steps; i++) seen.add(cell(A[0] + ((B[0] - A[0]) * i) / steps, A[1] + ((B[1] - A[1]) * i) / steps));
    for (const c of seen) { const l = grid.get(c); if (l) l.push(it); else grid.set(c, [it]); }
    for (const n of [a, b]) { const l = byNode.get(n); if (l) l.push(it); else byNode.set(n, [it]); }
  }
  const around = (p, m) => { const out = new Set(), k = 1 + Math.floor(m / 800); for (let i = -k; i <= k; i++) for (let j = -k; j <= k; j++) for (const it of grid.get(cell(p[0] + i / 100, p[1] + j / 100)) ?? []) out.add(it); return out; };
  /** Distance of a spot from a piece, and the nearest point on it. */
  const foot = (p, { a, b }) => { const A = P(a), B = P(b), k = Math.cos(p[0] * DEG), dx = (B[1] - A[1]) * k, dy = B[0] - A[0], t = Math.max(0, Math.min(1, ((p[1] - A[1]) * k * dx + (p[0] - A[0]) * dy) / (dx * dx + dy * dy || 1))); const q = [A[0] + t * (B[0] - A[0]), A[1] + t * (B[1] - A[1])]; return { d: metres(p, q), q }; };
  const like = (road) => { if (!road) return () => true; const x = new RegExp(road); return (r) => x.test(r.t.ref ?? '') || x.test(r.t.name ?? '') || x.test(r.t['bridge:name'] ?? ''); };
  const main = (r) => r.cls !== 5;
  /** Every lane that crosses a line across the road there, going the same way: cash lanes, upper and lower decks. */
  const across = (key, mode, q, u, wide, road, it0) => {
    let n = 0; const side = (x) => (P(x)[1] - q[1]) * Math.cos(q[0] * DEG) * u[0] + (P(x)[0] - q[0]) * u[1], toll = it0.r.toll, ok = like(road);
    for (const it of around(q, wide)) {
      if (cos(heading(it.a, it.b), u) < 0.5 || (toll ? !it.r.toll : it.r.toll || it.r.cls !== it0.r.cls || !ok(it.r))) continue;
      const s = side(it.a), e = side(it.b); if (!(s < 0 && e >= 0)) continue; const A = P(it.a), B = P(it.b), t = s / (s - e); if (metres(q, [A[0] + t * (B[0] - A[0]), A[1] + t * (B[1] - A[1])]) > wide) continue;
      put(it.a, it.b, key, mode, 'across'); n++;
    }
    if (!n) { put(it0.a, it0.b, key, mode, 'across'); n = 1; } return n;
  };
  const nearest = (p, reach, ok) => { let best = null, bd = reach; for (const tolled of [true, false]) { for (const it of around(p, reach)) if (it.r.toll === tolled && ok(it)) { const f = foot(p, it); if (f.d < bd) { bd = f.d; best = { it, q: f.q }; } } if (best) return best; } return best; };

  return function place(key, w, mode = 'flat', back = mode) {
    const ok = like(w.road);
    if (w.osm) { let n = 0; for (const id of w.osm) { const i = osm(id); const on = (byNode.get(i) ?? []).filter((x) => x.b === i && ok(x.r)); const use = on.some((x) => x.r.toll) ? on.filter((x) => x.r.toll) : on; if (!use.length) { const p = points.get(id), s = p && nearest([p.lat, p.lon], 40, (x) => ok(x.r)); if (!s) throw new Error(`no road at gantry ${id}`); put(s.it.a, s.it.b, key, mode, 'beside'); n++; } for (const x of use) { put(x.a, x.b, key, mode, 'gantry'); n++; } } return n; }
    if (w.way) { let n = 0; for (const id of w.way) { const r = R.find((x) => x.id === id); if (!r) throw new Error(`the map has no road ${id}`); const i = Math.max(0, r.n.length >> 1) - 1 < 0 ? 0 : (r.n.length >> 1) - 1; put(r.n[i], r.n[i + 1], key, mode, 'by hand'); if (!r.one) put(r.n[i + 1], r.n[i], key, back, 'by hand'); n++; } return n; }
    if (w.before) {
      const go = GO[w.go], bare = (s) => String(s ?? '').toUpperCase().split(/[;,]/).map((x) => x.trim()), want = String(w.before).toUpperCase(); let hits = [];
      for (const same of [(x) => x === want, (x) => x.replace(/[A-Z](-[A-Z])?$/, '') === want]) { for (const e of exits.values()) { if (!bare(e.ref).some(same)) continue; const i = osm(e.id); for (const it of byNode.get(i) ?? []) if (it.b === i && main(it.r) && ok(it.r) && cos(heading(it.a, it.b), go) > 0.2) hits.push(it); } if (hits.length) break; }
      if (w.near) hits = hits.filter((it) => metres(P(it.b), w.near) < (w.reach ?? 5000));
      if (!hits.length) throw new Error(`no exit ${w.before} on ${w.road} going ${w.go}`);
      // Exit 31A and 31B: the first one on the way.
      const far = (it) => P(it.b)[1] * Math.cos(P(it.b)[0] * DEG) * go[0] + P(it.b)[0] * go[1]; hits.sort((x, y) => far(x) - far(y));
      if (metres(P(hits[0].b), P(hits.at(-1).b)) > 6000) throw new Error(`exit ${w.before} on ${w.road} going ${w.go} is in two places: ${hits.map((it) => P(it.b).map((x) => x.toFixed(3)).join()).join(' ')}`);
      const it = hits[0], len = metres(P(it.a), P(it.b)), t = Math.min(0.5, 30 / len), A = P(it.a), B = P(it.b); return across(key, mode, [B[0] + t * (A[0] - B[0]), B[1] + t * (A[1] - B[1])], heading(it.a, it.b), w.wide ?? 60, w.road, it);
    }
    if (w.at) {
      const reach = w.reach ?? 250, first = nearest(w.at, reach, (it) => (w.link ? it.r.cls === 5 : main(it.r)) && ok(it.r) && (!w.go || cos(heading(it.a, it.b), GO[w.go]) > 0.2)); if (!first) throw new Error(`no road within ${reach} m of ${w.at.join()}${w.go ? ` going ${w.go}` : ''}`);
      const u = heading(first.it.a, first.it.b); let n = across(key, mode, first.q, u, w.wide ?? 100, w.road, first.it);
      if ((!w.go && !w.link) || back !== mode) { const other = nearest(first.q, reach + 200, (it) => main(it.r) && ok(it.r) && it.r.toll === first.it.r.toll && cos(heading(it.a, it.b), u) < -0.7); if (other) n += across(key, back, other.q, heading(other.it.a, other.it.b), w.wide ?? 100, w.road, other.it); else if (!w.oneway) throw new Error(`only one direction found at ${w.at.join()}`); }
      return n;
    }
    if (w.into) {
      const ring = w.into, inside = (n) => { const [y, x] = P(n); let c = false; for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) if ((ring[i][0] > y) !== (ring[j][0] > y) && x < ((ring[j][1] - ring[i][1]) * (y - ring[i][0])) / (ring[j][0] - ring[i][0]) + ring[i][1]) c = !c; return c; };
      const not = w.not && like(w.not), seen = new Set(); let n = 0;
      for (const [i, p] of ring.entries()) for (const q of [p, [(p[0] + ring[(i + 1) % ring.length][0]) / 2, (p[1] + ring[(i + 1) % ring.length][1]) / 2]]) for (const it of around(q, 800)) { if (seen.has(it)) continue; seen.add(it); if (!not?.(it.r) && inside(it.b) && !inside(it.a)) { put(it.a, it.b, key, mode, 'into the zone'); n++; } }
      if (!n) throw new Error('no road leads into the zone'); return n;
    }
    if (w.ramps) {
      const reach = w.reach ?? 900, near = [...around(w.ramps, reach)].filter((it) => (w.link || main(it.r)) && ok(it.r)), not = new Set(w.not ?? []); let n = 0;
      const dir = (s, u) => [...s].some((c) => cos(u, GO[c]) > 0.35);
      for (const what of ['off', 'on']) {
        if (!w[what]) continue; let k = 0;
        for (const it of near) { const at = what === 'off' ? it.b : it.a; if (metres(P(at), w.ramps) > reach || !dir(w[what], heading(it.a, it.b))) continue; for (const x of byNode.get(at) ?? []) if (x.r.cls === 5 && !not.has(x.r.id) && (what === 'off' ? x.a : x.b) === at) { put(x.a, x.b, key, mode, 'ramp'); k++; } }
        if (!k) throw new Error(`no ${what} ramp ${w[what]} within ${reach} m of ${w.ramps.join()}`); n += k;
      }
      return n;
    }
    throw new Error(`place not understood: ${JSON.stringify(w)}`);
  };
}
