/*
 * The words of a drive-summary push. Edit freely: this is the one place they
 * live. Kept tasteful and family friendly, in the same voice as the place
 * alerts ("Vida just rolled into Home 🏠") — light, never a lecture about
 * speed, and NEVER a coordinate: a push names a person, a place and numbers.
 *
 * The variant is picked from the drive's own start time, so the same drive
 * always reads the same way (a retry cannot change its wording, and tests
 * are deterministic).
 */
import type { MoveSeg } from './trips.js';
import { fmtSpeed } from './units.js';

const M_PER_MI = 1609.344;

/** 12.4 mi under 100, whole miles above. */
export function miles(m: number): string {
  const mi = Math.round((m / M_PER_MI) * 10) / 10;
  return mi >= 100 ? `${Math.round(mi)} mi` : `${mi.toFixed(1)} mi`;
}

/** 21 min, 1 h 5 min. */
export function minutes(ms: number): string {
  const m = Math.max(1, Math.round(ms / 60_000));
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60); const r = m % 60;
  return r ? `${h} h ${r} min` : `${h} h`;
}

export const mph = (mps: number): string => fmtSpeed(mps);

/* {who} is "Vida" or "You"; {whose} is "Vida's" or "Your"; {to} a saved place. */
const TITLES_TO_PLACE = [
  '{who} made it to {to} 🚗',
  '{who} rolled into {to} 🚗',
  '{whose} drive to {to} 🚗',
];
/* {to} an unsaved spot's area, already a phrase: "Oshkosh" or "the Oshkosh area". */
const TITLES_TO_AREA = [
  '{who} drove to {to} 🚗',
  '{whose} drive to {to} 🚗',
];
const TITLES_NOWHERE = [
  '{whose} drive 🚗',
  '{who} parked 🅿️',
];

const pick = <T>(xs: readonly T[], seed: number): T => xs[Math.abs(Math.floor(seed / 1000)) % xs.length]!;

export interface DriveWords { title: string; body: string }

/**
 * 'Vida's drive 🚗' / '12.4 mi in 21 min, top speed 61 mph'.
 * The top speed is left out when the data could not support one.
 */
export function driveText(d: Pick<MoveSeg, 'start_ms' | 'distance_m' | 'duration_ms' | 'top_mps' | 'to'>, personName: string, self: boolean): DriveWords {
  const first = String(personName || '').split(/\s+/)[0] || 'Someone';
  const who = self ? 'You' : first;
  const whose = self ? 'Your' : `${first}'s`;
  const named = d.to.place_id !== null;
  const area = named ? null : d.to.area?.to ?? null;
  const tpl = pick(named ? TITLES_TO_PLACE : area ? TITLES_TO_AREA : TITLES_NOWHERE, d.start_ms);
  const title = tpl.replace('{who}', who).replace('{whose}', whose).replace('{to}', named ? d.to.place_name : area ?? '');
  const bits = [`${miles(d.distance_m)} in ${minutes(d.duration_ms)}`];
  if (d.top_mps !== null && Number.isFinite(d.top_mps)) bits.push(`top speed ${mph(d.top_mps)}`);
  return { title, body: bits.join(', ') };
}
