/** What each person keeps: their preferences and their saved routes. Nobody sees another person's. */
import Database from 'better-sqlite3';
import { join } from 'node:path';
import { TollError } from './engine.js';
import type { Prefs } from './rank.js';

export interface Spot { name: string; lat: number; lon: number }
export interface Saved { id: number; name: string; /** null = from wherever the phone is then. */ from: Spot | null; to: Spot; prefs: Prefs; created_at: string }
export const DEFAULTS: Prefs = { hourValue: 20, maxToll: null, maxMinutes: null, pay: 'tag', mpg: 27, gas: 3.2 };

const num = (v: unknown, what: string, lo: number, hi: number): number => { if (typeof v !== 'number' || !Number.isFinite(v) || v < lo || v > hi) throw new TollError(400, `${what} must be between ${lo} and ${hi}.`); return v; };
export function cleanPrefs(v: unknown, base: Prefs = DEFAULTS): Prefs {
  if (v !== undefined && (typeof v !== 'object' || v === null || Array.isArray(v))) throw new TollError(400, 'The preferences are not readable.');
  const p = { ...base, ...(v as Partial<Prefs> | undefined) };
  if (p.pay !== 'tag' && p.pay !== 'cash') throw new TollError(400, 'Choose how you pay: tag or no tag.');
  return { hourValue: num(p.hourValue, 'The value of an hour', 0, 1000), maxToll: p.maxToll === null ? null : Math.round(num(p.maxToll, 'The toll budget in cents', 0, 100_000)), maxMinutes: p.maxMinutes === null ? null : num(p.maxMinutes, 'The longest drive in minutes', 1, 6000), pay: p.pay, mpg: num(p.mpg, 'Miles per gallon', 3, 200), gas: num(p.gas, 'The fuel price', 0, 20) };
}
export function cleanSpot(v: unknown, what: string): Spot {
  const s = v as Partial<Spot> | null; if (!s || typeof s !== 'object') throw new TollError(400, `Choose the ${what}.`);
  return { name: String(s.name ?? '').trim().slice(0, 120) || `The ${what}`, lat: num(s.lat, `The latitude of the ${what}`, -90, 90), lon: num(s.lon, `The longitude of the ${what}`, -180, 180) };
}

export class TollStore {
  readonly db: Database.Database;
  constructor(dataDir: string) {
    this.db = new Database(join(dataDir, 'casa.db')); this.db.pragma('journal_mode = WAL');
    this.db.exec(`CREATE TABLE IF NOT EXISTS toll_prefs (user TEXT PRIMARY KEY, prefs TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS toll_routes (id INTEGER PRIMARY KEY AUTOINCREMENT, user TEXT NOT NULL, name TEXT NOT NULL, origin TEXT, dest TEXT NOT NULL, prefs TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS toll_routes_user ON toll_routes(user);`);
  }
  prefs(user: string): Prefs { const r = this.db.prepare('SELECT prefs FROM toll_prefs WHERE user = ?').get(user) as { prefs: string } | undefined; return r ? { ...DEFAULTS, ...(JSON.parse(r.prefs) as Partial<Prefs>) } : { ...DEFAULTS }; }
  setPrefs(user: string, v: unknown): Prefs { const p = cleanPrefs(v, this.prefs(user)); this.db.prepare('INSERT INTO toll_prefs(user, prefs) VALUES(?, ?) ON CONFLICT(user) DO UPDATE SET prefs = excluded.prefs').run(user, JSON.stringify(p)); return p; }
  list(user: string): Saved[] { return (this.db.prepare('SELECT id, name, origin, dest, prefs, created_at FROM toll_routes WHERE user = ? ORDER BY id DESC').all(user) as { id: number; name: string; origin: string | null; dest: string; prefs: string; created_at: string }[]).map((r) => ({ id: r.id, name: r.name, from: r.origin ? JSON.parse(r.origin) as Spot : null, to: JSON.parse(r.dest) as Spot, prefs: { ...DEFAULTS, ...(JSON.parse(r.prefs) as Partial<Prefs>) }, created_at: r.created_at })); }
  add(user: string, v: { name?: unknown; from?: unknown; to?: unknown; prefs?: unknown }): Saved {
    if (this.list(user).length >= 100) throw new TollError(409, 'There are already 100 saved routes. Delete one first.');
    const to = cleanSpot(v.to, 'destination'), from = v.from === null || v.from === undefined ? null : cleanSpot(v.from, 'start'), prefs = cleanPrefs(v.prefs, this.prefs(user)); const name = String(v.name ?? '').trim().slice(0, 80) || `To ${to.name}`;
    const id = Number(this.db.prepare('INSERT INTO toll_routes(user, name, origin, dest, prefs, created_at) VALUES(?,?,?,?,?,?)').run(user, name, from && JSON.stringify(from), JSON.stringify(to), JSON.stringify(prefs), new Date().toISOString()).lastInsertRowid);
    return this.list(user).find((r) => r.id === id)!;
  }
  /** False when it is not this person's: the caller answers "not found", whoever it belongs to. */
  remove(user: string, id: number): boolean { return this.db.prepare('DELETE FROM toll_routes WHERE id = ? AND user = ?').run(id, user).changes > 0; }
}
