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
 *  - Names only: `{who}` the person, `{place}` a SAVED place's name, `{min}`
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

export type SmartKind = 'eta' | 'not_left' | 'new_place' | 'quiet' | 'back' | 'late';

type Pool = { others: string[]; self: string[] };

export const SMART_TEMPLATES: Record<SmartKind | 'new_place_near', Pool> = {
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
};

/** Body lines (the small print under the title). Calm and short. */
export const SMART_BODIES: Record<SmartKind, string> = {
  eta: 'Arriving soon · estimate from recent speed',
  not_left: 'Hasn\'t left',
  new_place: 'A place not visited recently',
  quiet: 'Last update {time} · often just a flat battery or no signal',
  back: 'Location updates have resumed',
  late: 'Not home yet',
};

export interface SmartWords {
  kind: SmartKind;
  who: string;
  place?: string | null;
  min?: number | null;
  time?: string | null;
  /** The person's chosen map emoji, or '' for none. */
  emoji?: string;
}

/** The pool key and list for a message, for "never the same line twice running". */
export function smartPool(w: Pick<SmartWords, 'kind' | 'place'>): { key: SmartKind | 'new_place_near'; list: string[] } {
  const key = w.kind === 'new_place' && w.place ? 'new_place_near' : w.kind;
  return { key, list: SMART_TEMPLATES[key].others };
}

const fill = (t: string, w: SmartWords) => t
  .replaceAll('{who}', w.who)
  .replaceAll('{place}', w.place ?? '')
  .replaceAll('{min}', String(w.min ?? ''))
  .replaceAll('{time}', w.time ?? '');

/** Title and body for one viewer. `index` is chosen once per event. */
export function smartText(w: SmartWords, index: number, self: boolean): { title: string; body: string } {
  const { key } = smartPool(w);
  const pool = self ? SMART_TEMPLATES[key].self : SMART_TEMPLATES[key].others;
  const t = fill(pool[index % pool.length] ?? pool[0]!, w);
  return { title: w.emoji ? `${w.emoji} ${t}` : t, body: fill(SMART_BODIES[w.kind], w) };
}
