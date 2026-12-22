/* What a drivable way of the map means to us: direction, class, speed, name. Shared by the steps of the toll-route build. */
import { CLASSES } from '../../dist/toll/graph.js';

const SPEED = { motorway: 65, trunk: 55, primary: 42, secondary: 38, tertiary: 33, unclassified: 28, motorway_link: 42, trunk_link: 32, primary_link: 25, secondary_link: 25, tertiary_link: 22 };
/** `n` are the points of the way as the caller numbers them. */
export function road(w, n) {
  const h = w.t.highway; if (n.length < 2 || /reversible|alternating/.test(w.t.oneway ?? '')) return null;
  if (w.t.hov === 'designated' && w.t.toll !== 'yes') return null; // for cars with passengers only
  const link = h.endsWith('_link'), motor = h === 'motorway';
  const one = w.t.oneway === '-1' ? -1 : w.t.oneway === 'yes' || ((motor || /roundabout|circular/.test(w.t.junction ?? '')) && w.t.oneway !== 'no') ? 1 : 0;
  const limit = parseInt(w.t.maxspeed, 10); const known = limit > 0 ? (/mph/.test(w.t.maxspeed) ? limit : limit / 1.609) : 0;
  // People drive about the limit on a motorway and a good deal below it elsewhere; ramps are slowed by their curves.
  const mph = link ? Math.min(SPEED[h], known || 99) : known ? known * (motor ? 1 : h === 'trunk' ? 0.94 : 0.85) : SPEED[h] * (motor ? 1 : 0.92);
  return { id: w.id, n: one < 0 ? n.reverse() : n, one: one !== 0, cls: motor ? 6 : link ? 5 : CLASSES.indexOf(h), motorLink: h === 'motorway_link', mps: mph * 0.44704, t: w.t, toll: w.t.toll === 'yes',
    name: (/^(motorway|trunk|primary)$/.test(h) && w.t.ref ? w.t.ref.split(';').filter((x) => x !== 'PATP').slice(0, 2).join('/') : w.t.name || w.t.ref || '') };
}
export const timer = () => { const t0 = Date.now(); return (s) => console.log(`${((Date.now() - t0) / 1000).toFixed(1).padStart(6)} s  ${s}`); };
