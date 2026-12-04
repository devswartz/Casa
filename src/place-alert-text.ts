/**
 * THE WORDS ON THE LOCK SCREEN for place alerts — playful, Life360-style.
 *
 * EDIT HERE. Every template lives in TEMPLATES below; nothing else in casa
 * has to change to add, remove or reword one. Rules every template keeps:
 *
 *  - Short (a lock-screen title, ≤ ~45 characters with a typical name).
 *  - Family-friendly, never sarcastic about where somebody is.
 *  - The person and the PLACE NAME only: no street, no distance, no speed,
 *    no coordinate — the same promise as the plain text it replaced.
 *  - `{who}` is the person's name, `{place}` the place's name. Someone told
 *    about themselves gets the `self` pool, which is written in the second
 *    person ("You made it to Work") so no verb has to be conjugated.
 *
 * WHICH POOL. The place's own icon kind (the one picked in the place editor —
 * Home, Work, Church, Gym, School, Someone, Store) decides first; failing
 * that, the name is guessed at (`placeType`); failing that, the default pool.
 * A pet (a tracker with no `person` entity) gets its own pool.
 *
 * WHICH TEMPLATE. `pick(n)` returns an integer in [0, n). It is Math.random in
 * production and a seeded generator in tests (`seededPicker`), and the caller
 * passes the last index used for the same pool so the same line never comes
 * up twice in a row.
 */

export type AlertKind = 'arrive' | 'leave';
export type PlaceType = 'home' | 'work' | 'school' | 'gym' | 'church' | 'family' | 'store' | 'food' | 'town' | 'default';

type Pool = { arrive: string[]; leave: string[] };

export const TEMPLATES: Record<PlaceType | 'pet', Pool> & { self: Pool } = {
  default: {
    arrive: [
      '{who} just rolled into {place} 📍',
      '{who} has landed at {place} ✈️',
      '{who} made it to {place} 🎉',
      '{who} pulled up at {place} 🚗',
      '{who} checked in at {place} ✅',
    ],
    leave: [
      '{who} left {place} — safe travels 🚗',
      '{who} is on the move from {place} 🛣️',
      '{who} headed out of {place} 👋',
      '{who} said bye to {place} ✌️',
    ],
  },
  home: {
    arrive: [
      'Home sweet home! {who} is at {place} 🏠',
      '{who} just rolled into {place} 🏠',
      '{who} made it back to {place} 🛋️',
      'Knock knock — {who} is at {place} 🚪',
    ],
    leave: [
      '{who} left {place} — safe travels 🚗',
      '{who} is out and about from {place} 👋',
      '{who} headed out of {place} 🗺️',
    ],
  },
  work: {
    arrive: [
      '{who} clocked in at {place} 💼',
      '{who} has landed at {place} ☕',
      '{who} made it to {place} 💼',
    ],
    leave: [
      '{who} wrapped up at {place} 🎉',
      '{who} is off from {place} — heading out 🚗',
      'Quitting time! {who} left {place} 🙌',
    ],
  },
  school: {
    arrive: [
      '{who} made it to {place} 🎒',
      '{who} is at {place} — learning time 📚',
      'The bell rang: {who} is at {place} 🔔',
    ],
    leave: [
      '{who} is out of {place} 🎒',
      'School’s out! {who} left {place} 🎉',
    ],
  },
  gym: {
    arrive: [
      '{who} is at {place} — time to sweat 💪',
      '{who} just hit {place} 🏋️',
      '{who} rolled into {place} 🏃',
    ],
    leave: [
      '{who} crushed it at {place} 💪',
      '{who} left {place} — workout done ✅',
    ],
  },
  church: {
    arrive: [
      '{who} arrived at {place} ⛪',
      '{who} made it to {place} 🙏',
    ],
    leave: [
      '{who} left {place} 👋',
      '{who} is heading out from {place} 🚗',
    ],
  },
  family: {
    arrive: [
      '{who} is visiting {place} 🤗',
      '{who} arrived at {place} 👋',
      '{who} made it to {place} 💛',
    ],
    leave: [
      '{who} said goodbye at {place} 👋',
      '{who} left {place} — safe travels 🚗',
    ],
  },
  store: {
    arrive: [
      '{who} is shopping at {place} 🛒',
      '{who} just pulled into {place} 🛍️',
    ],
    leave: [
      '{who} checked out of {place} 🛒',
      '{who} left {place} — haul secured 🛍️',
    ],
  },
  food: {
    arrive: [
      '{who} is grabbing a bite at {place} 🍴',
      '{who} just landed at {place} 😋',
    ],
    leave: [
      '{who} left {place} — yum 😋',
      '{who} headed out of {place} 👋',
    ],
  },
  town: {
    arrive: [
      '{who} rolled into {place} 🏙️',
      'Welcome to {place}, {who} 👋',
      '{who} has arrived in {place} 📍',
    ],
    leave: [
      '{who} left {place} — safe travels 🚗',
      '{who} is heading out of {place} 🛣️',
    ],
  },
  pet: {
    arrive: [
      '{who} trotted into {place} 🐾',
      '{who} is at {place} — tail wags 🐕',
      '{who} sniffed out {place} 🐾',
    ],
    leave: [
      '{who} is on a walkabout from {place} 🐾',
      '{who} left {place} — adventure time 🐕',
    ],
  },
  self: {
    arrive: [
      'You made it to {place} 🎉',
      'Welcome to {place} 👋',
      'You just rolled into {place} 📍',
    ],
    leave: [
      'You left {place} — safe travels 🚗',
      'Off you go from {place} 👋',
    ],
  },
};

/** Place-editor kinds (web/assets/places.js PLACE_KINDS) → template pool. */
const KIND_TO_TYPE: Record<string, PlaceType> = {
  home: 'home', work: 'work', school: 'school', gym: 'gym', church: 'church', family: 'family', store: 'store',
};

/**
 * Guess a pool from the place's name when it has no useful icon kind. Plain
 * word tests; a miss is the default pool, which reads fine everywhere.
 *  - a possessive or plural surname ("Grandma's", "The Wolffs") → family
 *  - "Bend City", "Springfield, IL", "Des Moines" style names → town
 */
export function placeType(name: string, kind?: string | null): PlaceType {
  const k = kind ? KIND_TO_TYPE[kind] : undefined;
  if (k) return k;
  const n = ` ${String(name || '').toLowerCase()} `;
  if (/\bhome\b|\bhouse\b/.test(n) && !/\bdepot\b/.test(n)) return 'home';
  if (/\bwork\b|\boffice\b|\bjob\b/.test(n)) return 'work';
  if (/\bschool\b|\bacademy\b|\bcollege\b|\buniversity\b|\bdaycare\b|\bpreschool\b|\belementary\b/.test(n)) return 'school';
  if (/\bymca\b|\bgym\b|\bfitness\b|\bcrossfit\b|\bpool\b|\bplanet fitness\b|\brec center\b/.test(n)) return 'gym';
  if (/\bchurch\b|\bchapel\b|\bparish\b|\btemple\b/.test(n)) return 'church';
  if (/\bgrandma|\bgrandpa|\bnana\b|\bpapa\b|\bmom'?s\b|\bdad'?s\b|\baunt|\buncle/.test(n)) return 'family';
  if (/\bstore\b|\bmarket\b|\bmall\b|\btarget\b|\bwalmart\b|\bcostco\b|\bhy-?vee\b|\baldi\b|\bshop\b/.test(n)) return 'store';
  if (/\bcafe\b|\bcoffee\b|\bpizza\b|\bgrill\b|\brestaurant\b|\bdiner\b|\bstarbucks\b|\bmcdonald/.test(n)) return 'food';
  if (/\bcity\b|\btown\b|\bvillage\b|, ?[a-z]{2} $/.test(n)) return 'town';
  // "The Wolffs", "Wolffs", "Smiths'": one capitalised surname in the plural.
  if (/^\s*(the )?[a-z]+s'? $/.test(n) && String(name).trim()[0] === String(name).trim()[0]?.toUpperCase()) return 'family';
  return 'default';
}

/** A small deterministic PRNG (mulberry32) for tests: same seed, same lines. */
export function seededPicker(seed: number): (n: number) => number {
  let a = seed >>> 0;
  return (n: number) => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    const r = ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    return Math.floor(r * n);
  };
}

export const randomPicker = (n: number): number => Math.floor(Math.random() * n);

/**
 * Choose an index into a pool of `n`, never `last` when there is any other.
 * `pick` is asked for an index among the n − 1 others, then shifted past
 * `last`, so the result is uniform over the rest and needs no retry loop.
 */
export function pickIndex(n: number, last: number | undefined, pick: (n: number) => number): number {
  if (n <= 1) return 0;
  const clamp = (i: number) => Math.min(Math.max(0, Math.floor(Number.isFinite(i) ? i : 0)), n - 1);
  if (last === undefined || last < 0 || last >= n) return clamp(pick(n));
  const i = Math.min(Math.max(0, Math.floor(pick(n - 1) || 0)), n - 2);
  return i >= last ? i + 1 : i;
}

export interface FunInput {
  kind: AlertKind;
  who: string;
  place: string;
  /** The place's icon kind from the editor, if any. */
  placeKind?: string | null;
  /** The person's chosen map emoji, or '' for none. */
  emoji?: string;
  pet?: boolean;
}

/** The pool a message is drawn from, and its key for "not the same twice". */
export function poolFor(i: Pick<FunInput, 'kind' | 'place' | 'placeKind' | 'pet'>): { key: string; list: string[] } {
  const type = i.pet ? 'pet' : placeType(i.place, i.placeKind);
  return { key: `${type}|${i.kind}`, list: TEMPLATES[type][i.kind] };
}

const fill = (t: string, who: string, place: string) => t.replaceAll('{who}', who).replaceAll('{place}', place);

/**
 * Render template `index` of the pool for one viewer. The SAME index is used
 * for everybody told about one event (taken modulo the self pool for the
 * person themselves), so a household sees one message, not three.
 */
export function funText(i: FunInput, index: number, self: boolean): string {
  const pool = poolFor(i).list;
  const selfPool = TEMPLATES.self[i.kind];
  /* No place name to fill in: plain "arrived" / "left", never "at  ". */
  const text = !i.place?.trim()
    ? `${self ? 'You' : i.who} ${i.kind === 'arrive' ? 'arrived' : 'left'} ${i.kind === 'arrive' ? '👋' : '🚗'}`
    : self ? fill(selfPool[index % selfPool.length] ?? selfPool[0]!, 'You', i.place) : fill(pool[index % pool.length] ?? pool[0]!, i.who, i.place);
  return i.emoji ? `${i.emoji} ${text}` : text;
}
