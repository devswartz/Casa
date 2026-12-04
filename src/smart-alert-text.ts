/**
 * THE WORDS FOR SMART ALERTS: "arriving soon", "hasn't left", "somewhere
 * new", "phone gone quiet" / "back online", and "late".
 *
 * EDIT HERE. Every template lives in SMART_TEMPLATES below; the engine
 * (src/smart-alerts.ts) never builds a sentence itself. Rules every template
 * keeps, the same promises as src/place-alert-text.ts:
 *
 *  - Short: a lock-screen title, ≤ ~45 characters with a typical name.
 *  - Family-friendly and CALM. These are nudges, not alarms: nothing says
 *    "missing", "danger", "worried" or "emergency". A quiet phone is usually
 *    a flat battery or a dead zone, and the words say so.
 *  - Names only: `{who}` the person, `{place}` a SAVED place's name, `{area}`
 *    an unsaved spot's area as a phrase ("in Oshkosh, WI", "near Oshkosh,
 *    WI": named on the server from its built-in town list), `{min}`
 *    a whole number of minutes, `{time}` a clock time ("10 PM"). Never a
 *    street, a coordinate, a speed or a distance.
 *  - `self` pools are second person ("You're about 5 min from Home") and are
 *    used when the viewer is the person.
 *
 * WHICH TEMPLATE. `pickIndex()` from place-alert-text with a picker the
 * engine is handed: Math.random in production, `seededPicker(seed)` in tests,
 * so a test can pin the exact line. The same index is used for everybody told
 * about one event, so a household sees one message, not three.
 */

export type SmartKind = 'eta' | 'not_left' | 'new_place' | 'quiet' | 'back' | 'late'
  | 'low_batt' | 'pet_left' | 'pet_alone_out' | 'pet_unsure';

/** Pool keys: a kind, or a wording variant of one. */
export type PoolKey = SmartKind | 'new_place_near' | 'new_place_area' | 'low_batt_collar' | 'low_batt_unsure';

type Pool = { others: string[]; self: string[] };

export const SMART_TEMPLATES: Record<PoolKey, Pool> = {
  eta: {
    others: [
      '{who} is about {min} min from {place} 🚗',
      '{who} is almost at {place} — about {min} min 🛣️',
      'Heads up: {who} is ~{min} min from {place} 🏁',
      '{who} is on the way to {place}, about {min} min 🚙',
    ],
    self: [
      'You\'re about {min} min from {place} 🚗',
      'Almost at {place} — about {min} min to go 🛣️',
    ],
  },
  not_left: {
    others: [
      '{who} is still at {place} 🕰️',
      '{who} hasn\'t left {place} yet ⏳',
      'Still going: {who} is at {place} 💼',
    ],
    self: [
      'You\'re still at {place} 🕰️',
      'Still at {place} — long day? ⏳',
    ],
  },
  new_place: {
    others: [
      '{who} stopped somewhere new 🧭',
      '{who} is exploring somewhere new 🗺️',
      'New spot! {who} stopped somewhere new 📍',
    ],
    self: [
      'You stopped somewhere new 🧭',
    ],
  },
  /** When the stop has an area from the built-in town list: "in Oshkosh, WI" / "near Oshkosh, WI". */
  new_place_area: {
    others: [
      '{who} stopped somewhere new {area} 🧭',
      '{who} is exploring a new spot {area} 🗺️',
      'New spot! {who} stopped {area} 📍',
    ],
    self: [
      'You stopped somewhere new {area} 🧭',
    ],
  },
  /** When a saved place is near enough to give a rough idea of the area. */
  new_place_near: {
    others: [
      '{who} stopped somewhere new near {place} 🧭',
      '{who} is exploring a new spot near {place} 🗺️',
      'New spot! {who} stopped near {place} 📍',
    ],
    self: [
      'You stopped somewhere new near {place} 🧭',
    ],
  },
  quiet: {
    others: [
      '{who}\'s phone has gone quiet for a bit 🔕',
      'No updates from {who}\'s phone lately 📵',
      '{who}\'s phone is taking a nap 😴',
    ],
    self: [
      'Your phone hasn\'t shared a location in a while 🔕',
    ],
  },
  back: {
    others: [
      '{who}\'s phone is back online 📶',
      'And we\'re back! {who}\'s phone checked in 👋',
      '{who} is back on the map 📍',
    ],
    self: [
      'Your phone is back online 📶',
    ],
  },
  late: {
    others: [
      '{who} isn\'t home yet — it\'s past {time} 🌙',
      'It\'s after {time} and {who} is still out 🌙',
      '{who} is still out and about after {time} 🦉',
    ],
    self: [
      'It\'s past {time} and you\'re not home yet 🌙',
    ],
  },
  /** A phone at or under the viewer's threshold, known not to be charging. */
  low_batt: {
    others: [
      '{who}\'s phone is at {pct}%, not charging 🪫',
      '{who}\'s phone: {pct}% and not charging 🪫',
    ],
    self: [
      'Your phone is at {pct}%, not charging 🪫',
    ],
  },
  /** Charging state unknown (a phone that does not report it): never claims "not charging". */
  low_batt_unsure: {
    others: [
      '{who}\'s phone is at {pct}% 🪫',
      '{who}\'s phone battery is down to {pct}% 🪫',
    ],
    self: [
      'Your phone is at {pct}% 🪫',
    ],
  },
  low_batt_collar: {
    others: [
      '{who}\'s collar is at {pct}% 🪫',
      '{who}\'s collar battery is down to {pct}% 🪫',
    ],
    self: [
      '{who}\'s collar is at {pct}% 🪫',
    ],
  },
  pet_left: {
    others: [
      '{who} left {place} 🐾',
      '{who} is out of {place} 🐕',
    ],
    self: [
      '{who} left {place} 🐾',
    ],
  },
  /** `{with}` is "Devon or Vida": the people whose phones were not near her. */
  pet_alone_out: {
    others: [
      '{who} left {place} without {with} 🐕',
      '{who} is out of {place}, and not with {with} 🐾',
    ],
    self: [
      '{who} left {place} without {with} 🐕',
    ],
  },
  /** Fail-closed words: `{why}` is "collar last seen 22 min ago". Never claims she is safe or lost. */
  pet_unsure: {
    others: [
      'Can\'t tell where {who} is: {why} 📡',
    ],
    self: [
      'Can\'t tell where {who} is: {why} 📡',
    ],
  },
};

/** Body lines (the small print under the title). Calm and short. */
export const SMART_BODIES: Record<SmartKind, string> = {
  eta: 'Arriving soon · estimate from recent speed',
  not_left: 'Hasn\'t left',
  new_place: 'A place not visited recently',
  quiet: 'Last update {time} · often just a flat battery or no signal',
  back: 'Location updates have resumed',
  late: 'Not home yet',
  low_batt: 'Low battery · last update {time}',
  pet_left: 'Collar outside {place}',
  pet_alone_out: 'No phone within about 75 m of the collar',
  pet_unsure: 'Last reading is too old to say. Open the map to check.',
};

export interface SmartWords {
  kind: SmartKind;
  who: string;
  place?: string | null;
  /** new_place: the stop's area as a phrase ("near Oshkosh, WI"); wins over `place`. */
  area?: string | null;
  min?: number | null;
  time?: string | null;
  pct?: number | null;
  /** The phone's charging state is known and it is not charging (else the "unsure" wording). */
  notCharging?: boolean;
  /** The battery belongs to a tracker (the dog's collar), not a phone. */
  tracker?: boolean;
  /** "Devon or Vida". */
  with?: string | null;
  /** "collar last seen 22 min ago". */
  why?: string | null;
}

/** The pool key and list for a message, for "never the same line twice running". */
export function smartPool(w: Pick<SmartWords, 'kind' | 'place' | 'area' | 'tracker' | 'notCharging'>): { key: PoolKey; list: string[] } {
  const key: PoolKey = w.kind === 'new_place' && w.area ? 'new_place_area'
    : w.kind === 'new_place' && w.place ? 'new_place_near'
    : w.kind === 'low_batt' ? (w.tracker ? 'low_batt_collar' : w.notCharging ? 'low_batt' : 'low_batt_unsure')
      : w.kind;
  return { key, list: SMART_TEMPLATES[key].others };
}

const fill = (t: string, w: SmartWords) => t
  .replaceAll('{who}', w.who)
  .replaceAll('{place}', w.place ?? '')
  .replaceAll('{area}', w.area ?? '')
  .replaceAll('{min}', String(w.min ?? ''))
  .replaceAll('{time}', w.time ?? '')
  .replaceAll('{pct}', String(w.pct ?? ''))
  .replaceAll('{with}', w.with ?? '')
  .replaceAll('{why}', w.why ?? '');

/** Title and body for one viewer. `index` is chosen once per event. */
export function smartText(w: SmartWords, index: number, self: boolean): { title: string; body: string } {
  const { key } = smartPool(w);
  const pool = self ? SMART_TEMPLATES[key].self : SMART_TEMPLATES[key].others;
  const t = fill(pool[index % pool.length] ?? pool[0]!, w);
  return { title: t, body: fill(SMART_BODIES[w.kind], w) };
}
