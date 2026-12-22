/** Finding a place by name, in our own file: what is typed stays in the house. */
import Database from 'better-sqlite3';
import { statSync } from 'node:fs';
import { join } from 'node:path';

export interface Hit { name: string; detail: string; lat: number; lon: number; kind: string; /** The street, not the house: the number was not looked up. */ streetOnly?: boolean }
const SHORT: Record<string, string> = { st: 'street', ave: 'avenue', av: 'avenue', rd: 'road', dr: 'drive', blvd: 'boulevard', ln: 'lane', ct: 'court', pl: 'place', pkwy: 'parkway', hwy: 'highway', ter: 'terrace', cir: 'circle', trl: 'trail', n: 'north', s: 'south', e: 'east', w: 'west', ft: 'fort', mt: 'mount', apt: '', unit: '' };

const STATES: Record<string, string> = { alabama: 'al', arkansas: 'ar', connecticut: 'ct', delaware: 'de', 'district of columbia': 'dc', florida: 'fl', georgia: 'ga', illinois: 'il', indiana: 'in', iowa: 'ia', kansas: 'ks', kentucky: 'ky', louisiana: 'la', maine: 'me', maryland: 'md', massachusetts: 'ma', michigan: 'mi', minnesota: 'mn', mississippi: 'ms', missouri: 'mo', nebraska: 'ne', 'new hampshire': 'nh', 'new jersey': 'nj', 'new york': 'ny', 'north carolina': 'nc', ohio: 'oh', oklahoma: 'ok', pennsylvania: 'pa', 'rhode island': 'ri', 'south carolina': 'sc', tennessee: 'tn', texas: 'tx', vermont: 'vt', 'west virginia': 'wv', virginia: 'va', wisconsin: 'wi' };
/** "Hershey Pennsylvania" is written "Hershey, PA" in our file; null when no state is named at the end. */
const shortState = (words: string[]): string[] | null => { for (const k of [3, 2, 1]) { const s = STATES[words.slice(-k).join(' ')]; if (s && words.length > k) return [...words.slice(0, -k), s]; } return null; };

export class PlaceIndex {
  private db: Database.Database | null = null; private stamp = 0;
  constructor(private readonly dir: string) {}
  private open(): Database.Database { const f = join(this.dir, 'places.db'), m = statSync(f).mtimeMs; if (!this.db || m !== this.stamp) { this.db?.close(); this.db = new Database(f, { readonly: true, fileMustExist: true }); this.stamp = m; } return this.db; }
  close(): void { this.db?.close(); this.db = null; }

  search(text: string, near?: readonly [number, number], most = 8): Hit[] {
    const words = text.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f'’]/g, '').split(/[^a-z0-9]+/).filter(Boolean).slice(0, 10); if (!words.length || words.join('').length < 2) return [];
    // A zip code says nothing here; the rest of the address does.
    const zipless = words.length > 1 && /^\d{5}$/.test(words.at(-1)!) ? words.slice(0, -1) : words;
    const short = shortState(zipless), look = (w: (x: string[]) => string[], streets = false): Hit[] => { const a = short ? this.find(w(short), near, most, streets) : []; return a.length ? a : this.find(w(zipless), near, most, streets); };
    const full = look((w) => w); if (full.length || !/^\d+[a-z]?$/.test(zipless[0]!) || zipless.length < 2) return full;
    return look((w) => w.slice(1), true).map((h) => ({ ...h, streetOnly: true }));
  }
  private find(words: string[], near: readonly [number, number] | undefined, most: number, streets = false): Hit[] {
    const match = words.map((w, i) => { const long = SHORT[w]; if (long === '') return ''; const own = i === words.length - 1 || w.length > 3 ? `"${w}"*` : `"${w}"`; return long ? `(${own} OR "${long}")` : own; }).filter(Boolean).join(' AND '); if (!match) return [];
    const rows = this.open().prepare('SELECT p.name, p.kind, p.area, p.lat, p.lon, p.rank FROM (SELECT rowid FROM find WHERE find MATCH ? LIMIT 20000) f JOIN place p ON p.id = f.rowid' + (streets ? " WHERE p.kind = 'street'" : '')).all(match) as { name: string; kind: string; area: string; lat: number; lon: number; rank: number }[];
    const plain = (s: string): string => s.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f'’]/g, '').split(/[^a-z0-9]+/).filter(Boolean).map((w) => SHORT[w] || w).join(' '); const typed = plain(words.join(' '));
    const score = (r: (typeof rows)[number]): number => { const n = plain(r.name); const whole = `${n} ${plain(r.area)}`; const same = n === typed || whole.startsWith(typed) && typed.startsWith(n) ? 0 : n.startsWith(typed) ? 4 : typed.startsWith(n) ? 5 : 9; const d = near ? Math.hypot(r.lat / 1e6 - near[0], (r.lon / 1e6 - near[1]) * 0.75) : 0; return same + r.rank * 1.5 + Math.min(4, d); };
    const seen = new Set<string>();
    return rows.map((r) => ({ r, s: score(r) })).sort((a, b) => a.s - b.s).filter(({ r }) => { const k = `${r.name}|${r.area}`; return !seen.has(k) && !!seen.add(k); }).slice(0, most).map(({ r }) => ({ name: r.name, detail: r.kind === 'street' || /^(city|town|village|hamlet)$/.test(r.kind) ? r.area : `${r.kind}, ${r.area}`, lat: r.lat / 1e6, lon: r.lon / 1e6, kind: r.kind }));
  }
}

/** One exact street address, looked up at the US Census Bureau. Only when somebody asks for it: only the typed address goes out. */
export async function censusAddress(address: string, get: typeof fetch = fetch): Promise<Hit[]> {
  const u = `https://geocoding.geo.census.gov/geocoder/locations/onelineaddress?benchmark=Public_AR_Current&format=json&address=${encodeURIComponent(address)}`;
  const r = await get(u, { signal: AbortSignal.timeout(12_000) }); if (!r.ok) throw new Error(`it answered ${r.status}`);
  const j = (await r.json()) as { result?: { addressMatches?: { matchedAddress?: string; coordinates?: { x?: number; y?: number } }[] } }; if (!Array.isArray(j?.result?.addressMatches)) throw new Error('its answer could not be read');
  return j.result.addressMatches.flatMap((m) => { const lat = m.coordinates?.y, lon = m.coordinates?.x; return typeof lat === 'number' && typeof lon === 'number' && Number.isFinite(lat) && Number.isFinite(lon) ? [{ name: String(m.matchedAddress ?? address), detail: 'exact address', lat, lon, kind: 'address' }] : []; }).slice(0, 5);
}
