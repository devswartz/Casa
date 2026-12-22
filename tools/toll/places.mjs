/*
 * Step 3 of the toll-route build: names to search for -> one small SQLite file, so that
 * typing an address or a place never sends anything out of the house.
 *   node --max-old-space-size=6000 tools/toll/places.mjs <out dir> <IL:a.v8> <IN:b.v8> ...
 * One row per town, named place and street-in-a-town.
 */
import { readFileSync, rmSync } from 'node:fs';
import { deserialize } from 'node:v8';
import { join } from 'node:path';
import Database from 'better-sqlite3';

const [, , out, ...files] = process.argv; if (!files.length) { console.error('usage: places.mjs <out dir> <IL:state.v8> ...'); process.exit(2); }
const SKIP = new Set(['artwork', 'information', 'bicycle_rental', 'memorial', 'camp_pitch', 'slipway', 'pitch', 'playground', 'garden', 'vending_machine', 'bench', 'atm', 'parking', 'telephone', 'post_box', 'grave_yard']);
const BIG = new Set(['aerodrome', 'university', 'hospital', 'station', 'train_station', 'stadium', 'museum', 'zoo', 'theme_park', 'mall', 'college', 'attraction', 'park', 'nature_reserve', 'department_store']);
const TOWN = { city: 1, town: 2, village: 3, suburb: 4, hamlet: 5, neighbourhood: 6, locality: 7 };
const nice = (k) => k.replace(/_/g, ' ');
const file = join(out, 'places.db'); rmSync(file, { force: true });
const db = new Database(file); db.pragma('journal_mode = OFF'); db.pragma('synchronous = OFF');
db.exec('CREATE TABLE place(id INTEGER PRIMARY KEY, name TEXT, kind TEXT, area TEXT, lat INTEGER, lon INTEGER, rank INTEGER, alias TEXT); CREATE VIRTUAL TABLE find USING fts5(name, area, alias, content=place, content_rowid=id, tokenize="unicode61 remove_diacritics 2", prefix="2 3")');
// alias: "OHare" for "O'Hare", which people type both ways.
const ins = db.prepare('INSERT INTO place(name, kind, area, lat, lon, rank, alias) VALUES(?,?,?,?,?,?,?)');
db.exec('BEGIN'); let rows = 0;
for (const f of files) {
  const [st, path] = f.split(':'); const d = deserialize(readFileSync(path)); const at = new Map(); d.ids.forEach((id, i) => at.set(id, i));
  const pos = (id) => { const i = at.get(id); return i === undefined || d.lat6[i] === 0x7fffffff ? null : [d.lat6[i] / 1e6, d.lon6[i] / 1e6]; };
  const grid = new Map(); const cell = (a, b) => `${Math.floor(a / 0.1)},${Math.floor(b / 0.1)}`;
  for (const p of d.places) if (/^(city|town|village|hamlet)$/.test(p.k)) { const k = cell(p.lat, p.lon); const l = grid.get(k); if (l) l.push(p); else grid.set(k, [p]); }
  // Nearest town centre, a big town reaching further than a small one.
  const reach = { city: 3, town: 2, village: 1.3, hamlet: 0.6 };
  const near = (la, lo, not = '') => { let best = '', bd = Infinity; const r = Math.floor(la / 0.1), c = Math.floor(lo / 0.1); for (let i = -2; i <= 2; i++) for (let j = -2; j <= 2; j++) for (const p of grid.get(`${r + i},${c + j}`) ?? []) { if (p.name === not) continue; const x = Math.hypot(p.lat - la, (p.lon - lo) * 0.75) / reach[p.k]; if (x < bd) { bd = x; best = p.name; } } return best; };
  const add = (name, kind, area, la, lo, rank) => { ins.run(name, kind, area ? `${area}, ${st}` : st, Math.round(la * 1e6), Math.round(lo * 1e6), rank, /['’]/.test(name) ? name.split(/\s+/).filter((w) => /['’]/.test(w)).join(' ').replace(/['’]/g, '') : null); rows++; };
  for (const p of d.places) add(p.name, p.k, /^(suburb|neighbourhood|hamlet|locality)$/.test(p.k) ? near(p.lat, p.lon, p.name) : '', p.lat, p.lon, TOWN[p.k] ?? 7);
  const seen = new Set();
  const spot = (p, la, lo) => { if (SKIP.has(p.k)) return; const k = `${p.name}|${la.toFixed(2)}|${lo.toFixed(2)}`; if (seen.has(k)) return; seen.add(k); const town = p.city || near(la, lo); add(p.name, nice(p.k), p.street ? `${p.no ? `${p.no} ` : ''}${p.street}, ${town}` : town, la, lo, p.k === 'aerodrome' && /international/i.test(p.name) ? 2 : BIG.has(p.k) ? 5 : 8); };
  for (const p of d.pois) spot(p, p.lat, p.lon);
  for (const p of d.areas) { const c = p.ns.map(pos).filter(Boolean); if (c.length) spot(p, c.reduce((s, x) => s + x[0], 0) / c.length, c.reduce((s, x) => s + x[1], 0) / c.length); }
  const streets = new Map();
  for (const s of d.streets) { const c = pos(s.n); if (!c) continue; const town = near(c[0], c[1]), k = `${s.name}|${town}`; const o = streets.get(k); if (!o || o.len < s.len) streets.set(k, { name: s.name, town, c, len: s.len }); }
  for (const s of streets.values()) add(s.name, 'street', s.town, s.c[0], s.c[1], 9);
  console.log(st, 'rows so far', rows);
}
db.exec("COMMIT; INSERT INTO find(find) VALUES('rebuild'); INSERT INTO find(find) VALUES('optimize'); VACUUM"); db.close();
