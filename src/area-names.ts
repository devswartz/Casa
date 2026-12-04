/*
 * AREA NAMES — what to call a position that is not a saved place.
 *
 * "Near Oshkosh, WI" instead of "Somewhere". Worked out HERE, on the
 * household's own server, from a built-in list of towns
 * (src/geo/gazetteer.tsv.gz, made by tools/gazetteer/build.mjs from public
 * domain sources: US Census Gazetteer places and Natural Earth populated
 * places). No coordinate is ever sent to a lookup service: there is no
 * network call anywhere in this file. See docs/area-names.md.
 *
 * SAVED PLACES ALWAYS WIN. Callers ask for an area only when a position
 * resolved to no saved place; nothing here knows about saved places.
 *
 * THE WORDING, by distance from the chosen town's centre (`reach` is the
 * town's size as a radius, from its land area or population):
 *
 *   in    within max(1.25 x reach, 2 km)      "Oshkosh, WI"
 *   near  up to 8 km beyond that              "Near Oshkosh, WI"
 *   far   up to 80 km (150 km abroad)          "6 mi NW of Oshkosh, WI"
 *   none  nothing within reach (sea, ice)     "Unknown area"
 *
 * Outside the US a town is named with its country ("Near Paris, France") and
 * the far band also says "Near": the foreign list holds cities only, so a
 * distance from one would read as more precise than it is.
 *
 * Which town: inside a town wins over near one, near over far. Inside two
 * towns' circles, the lowest distance / sqrt(circle) wins: a city's circle
 * spills over its suburbs, so plain "fraction of the radius" would name the
 * city from the middle of Santa Monica or Evanston. Near or far, the
 * smallest distance relative to the town's size wins, so 12 km from the
 * middle of Chicago is "Chicago, IL" and not the closest village's centre.
 *
 * MEMOISED per ~100 m cell (0.001 degree of latitude and longitude), and
 * looked up at the cell's centre, so the same spot always gets the same name.
 */
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';

export interface AreaName {
  /** For a label or a list: "Oshkosh, WI", "Near Oshkosh, WI", "6 mi NW of Oshkosh, WI", "Unknown area". */
  label: string;
  /** The town with its state or country, whatever the band: "Oshkosh, WI". Null when none. Wrapped groups by this. */
  place: string | null;
  /** The town alone: "Oshkosh". Null when none. */
  town: string | null;
  /** For a sentence after "to": "Oshkosh" (in) or "the Oshkosh area" (near, far). Null when none. */
  to: string | null;
  /** For a sentence after "is": "in Oshkosh, WI" (in) or "near Oshkosh, WI" (near, far). Null when none. */
  at: string | null;
  band: 'in' | 'near' | 'far' | 'none';
}

export const UNKNOWN_AREA = 'Unknown area';

interface Town { name: string; lat: number; lon: number; region: string; reach: number; us: boolean }

const IN_MIN_M = 2000;
const IN_FACTOR = 1.25;
const NEAR_EXTRA_M = 8000;
const FAR_US_M = 80_000;
const FAR_WORLD_M = 150_000;
const CELL_DEG = 0.5;
const CACHE_MAX = 20_000;
const M_PER_MI = 1609.344;

const R = 6_371_008.8;
const rad = (d: number) => (d * Math.PI) / 180;
function distM(aLat: number, aLon: number, bLat: number, bLon: number): number {
  const s = Math.sin(rad(bLat - aLat) / 2) ** 2 + Math.cos(rad(aLat)) * Math.cos(rad(bLat)) * Math.sin(rad(bLon - aLon) / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
}
const COMPASS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'] as const;
function compass(fromLat: number, fromLon: number, toLat: number, toLon: number): string {
  const y = Math.sin(rad(toLon - fromLon)) * Math.cos(rad(toLat));
  const x = Math.cos(rad(fromLat)) * Math.sin(rad(toLat)) - Math.sin(rad(fromLat)) * Math.cos(rad(toLat)) * Math.cos(rad(toLon - fromLon));
  const deg = ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
  return COMPASS[Math.round(deg / 45) % 8]!;
}

/** A loaded gazetteer: a grid of towns plus the per-cell memo. */
export class Gazetteer {
  readonly size: number;
  private grid = new Map<string, Town[]>();
  private memo = new Map<string, AreaName>();
  /** Lookups that missed the memo (tests read it). */
  computed = 0;

  constructor(text: string) {
    let n = 0;
    for (const line of text.split('\n')) {
      if (!line || line.startsWith('#')) continue;
      const [name, la, lo, region, reach] = line.split('\t');
      const lat = Number(la); const lon = Number(lo); const r = Number(reach);
      if (!name || !region || !Number.isFinite(lat) || !Number.isFinite(lon) || !Number.isFinite(r)) continue;
      const t: Town = { name, lat, lon, region, reach: r, us: /^[A-Z]{2}$/.test(region) };
      const k = `${Math.floor(lat / CELL_DEG)},${Math.floor(lon / CELL_DEG)}`;
      const cell = this.grid.get(k);
      if (cell) cell.push(t); else this.grid.set(k, [t]);
      n++;
    }
    this.size = n;
  }

  /** The area for a position. Always an answer; band 'none' when nothing is in reach. */
  area(lat: number, lon: number): AreaName {
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return NONE;
    const cy = Math.round(lat * 1000); const cx = Math.round(lon * 1000);
    const key = `${cy},${cx}`;
    const hit = this.memo.get(key);
    if (hit) return hit;
    this.computed++;
    const a = this.compute(cy / 1000, cx / 1000);
    if (this.memo.size >= CACHE_MAX) this.memo.clear();
    this.memo.set(key, a);
    return a;
  }

  private compute(lat: number, lon: number): AreaName {
    const dLat = FAR_WORLD_M / 111_000;
    const cos = Math.max(0.05, Math.cos(rad(lat)));
    const dLon = Math.min(180, dLat / cos);
    let best: { t: Town; d: number; band: 0 | 1 | 2; score: number } | null = null;
    for (let gy = Math.floor((lat - dLat) / CELL_DEG); gy <= Math.floor((lat + dLat) / CELL_DEG); gy++) {
      for (let gx = Math.floor((lon - dLon) / CELL_DEG); gx <= Math.floor((lon + dLon) / CELL_DEG); gx++) {
        // Wrap across the antimeridian.
        const span = 360 / CELL_DEG;
        const wx = ((((gx + span / 2) % span) + span) % span) - span / 2;
        const cell = this.grid.get(`${gy},${wx}`);
        if (!cell) continue;
        for (const t of cell) {
          const d = distM(lat, lon, t.lat, t.lon);
          const inM = Math.max(t.reach * IN_FACTOR, IN_MIN_M);
          const band = d <= inM ? 0 : d <= inM + NEAR_EXTRA_M ? 1 : d <= (t.us ? FAR_US_M : FAR_WORLD_M) ? 2 : -1;
          if (band < 0) continue;
          // Inside two circles: distance over the square root of the circle's
          // size, so a big city's circle does not swallow the suburb whose
          // centre you are standing in (checked on 18 known spots, see the test).
          const score = band === 0 ? d / Math.sqrt(inM) : d / (t.reach + (band === 1 ? 2000 : 5000));
          if (!best || band < best.band || (band === best.band && score < best.score)) best = { t, d, band: band as 0 | 1 | 2, score };
        }
      }
    }
    if (!best) return NONE;
    const { t, d } = best;
    const place = `${t.name}, ${t.region}`;
    if (best.band === 0) return { label: place, place, town: t.name, to: t.name, at: `in ${place}`, band: 'in' };
    const to = `the ${t.name} area`;
    const at = `near ${place}`;
    if (best.band === 1 || !t.us) return { label: `Near ${place}`, place, town: t.name, to, at, band: best.band === 1 ? 'near' : 'far' };
    const mi = Math.max(1, Math.round(d / M_PER_MI));
    return { label: `${mi} mi ${compass(t.lat, t.lon, lat, lon)} of ${place}`, place, town: t.name, to, at, band: 'far' };
  }
}

const NONE: AreaName = Object.freeze({ label: UNKNOWN_AREA, place: null, town: null, to: null, at: null, band: 'none' }) as AreaName;

/** Where the shipped list lives: src/geo/ beside the compiled dist/, or CASA_GAZETTEER. */
export function gazetteerPath(): string {
  return process.env.CASA_GAZETTEER || fileURLToPath(new URL('../src/geo/gazetteer.tsv.gz', import.meta.url));
}

export function loadGazetteer(path = gazetteerPath()): Gazetteer {
  return new Gazetteer(gunzipSync(readFileSync(path)).toString('utf8'));
}

let shared: Gazetteer | null | undefined;

/**
 * The process-wide gazetteer, loaded on first use. A missing or unreadable
 * file is logged once, loudly, and every caller falls back to its old wording
 * ("Somewhere") — a wrong town would be worse than no town.
 */
export function gazetteer(): Gazetteer | null {
  if (shared !== undefined) return shared;
  try {
    shared = loadGazetteer();
  } catch (e) {
    console.error(`[area-names] gazetteer unavailable (${gazetteerPath()}): ${(e as Error).message}; unsaved spots keep their old wording`);
    shared = null;
  }
  return shared;
}

/** The area for a position, or null when the gazetteer could not be loaded. */
export function areaOf(lat: number | null | undefined, lon: number | null | undefined): AreaName | null {
  if (typeof lat !== 'number' || typeof lon !== 'number') return null;
  return gazetteer()?.area(lat, lon) ?? null;
}

/** Just the label, and only when a town is in reach: null for 'Unknown area' or no gazetteer. */
export function namedArea(lat: number | null | undefined, lon: number | null | undefined): string | null {
  const a = areaOf(lat, lon);
  return a && a.band !== 'none' ? a.label : null;
}

/** Tests only: replace (or with no argument, forget) the shared gazetteer. */
export function _setGazetteer(g: Gazetteer | null | undefined): void { shared = g; }
