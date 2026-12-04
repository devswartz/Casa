/**
 * THE WORDS OF THE MAP'S FUN SET — statuses, the weekly recap, streaks and
 * homecoming cheers. EDIT HERE: nothing else in casa has to change to add,
 * remove or reword one.
 *
 * Rules every line keeps:
 *  - Family-friendly and kind. Nothing ranks anybody LAST, nothing says
 *    "only", "again" or "still", and a missing stat is simply not mentioned.
 *  - No street, coordinate or speed in a push. The recap names saved places
 *    only, and the top speed is shown in the app, never pushed.
 *  - Short: a status is ≤ 30 characters, a push title ≤ ~45.
 */

/** Ready-made statuses offered on the Fun screen. The person can type their own. */
export const STATUS_PRESETS: ReadonlyArray<{ emoji: string; text: string }> = [
  { emoji: '🍕', text: 'Pizza night' },
  { emoji: '😴', text: 'Napping' },
  { emoji: '🏃', text: 'Out for a run' },
  { emoji: '📚', text: 'Studying' },
  { emoji: '🎮', text: 'Gaming' },
  { emoji: '🛒', text: 'Shopping' },
  { emoji: '🍽️', text: 'Dinner out' },
  { emoji: '💼', text: 'Busy at work' },
  { emoji: '🎬', text: 'Movie time' },
  { emoji: '🏖️', text: 'Chilling' },
];

/** The automatic status while someone is driving. Derived live, never stored. */
export const AUTO_DRIVING = { emoji: '🚗', text: 'Driving' } as const;

/** Superlatives, in the order they are awarded. `title` is shown on the card. */
export const SUPERLATIVES = {
  road_warrior: { emoji: '🛣️', title: 'Road warrior', why: (v: string) => `most miles · ${v}` },
  long_hauler: { emoji: '🧭', title: 'Long hauler', why: (v: string) => `longest drive · ${v}` },
  homebody: { emoji: '🛋️', title: 'Homebody of the week', why: (v: string) => `most time at home · ${v}` },
  explorer: { emoji: '🗺️', title: 'Explorer', why: (v: string) => `most places visited · ${v}` },
} as const;
export type SuperlativeKey = keyof typeof SUPERLATIVES;

/** Streak words. `n` is always ≥ 2 when shown. */
export const STREAK_WORDS = {
  gym: (n: number, place: string) => ({ emoji: '💪', text: `${n} days in a row at ${place}` }),
  home_by: (n: number, time: string) => ({ emoji: '🏠', text: `Home by ${time} · ${n} days running` }),
} as const;

/**
 * "3 evenings out together, 41 h together at home" (B7), or null when there is
 * nothing to say. Never a ranking: it is the couple's number, not either one's.
 */
export function togetherLine(t: { evenings_out: number; home_h: number; out_h: number }): string | null {
  const bits: string[] = [];
  if (t.evenings_out >= 1) bits.push(`${t.evenings_out} evening${t.evenings_out === 1 ? '' : 's'} out together`);
  if (t.home_h >= 1) bits.push(`${Math.round(t.home_h)} h together at home`);
  else if (t.out_h >= 1 && t.evenings_out === 0) bits.push(`${Math.round(t.out_h)} h out together`);
  return bits.length ? bits.join(', ') : null;
}

/**
 * The weekly recap push, as ONE shared story for the household ("Together this
 * week: 263 miles, 3 evenings out together, favourite spot: Hy-Vee"). No winners and no
 * superlatives: with two people every title is one of them beating the other.
 */
export function recapPush(household: { miles: number; top_place: string | null; together?: string | null }): { title: string; body: string } {
  const title = 'Your week together 🗓️';
  const bits: string[] = [];
  if (household.miles >= 1) bits.push(`${Math.round(household.miles)} miles`);
  if (household.together) bits.push(household.together);
  if (household.top_place) bits.push(`favourite spot: ${household.top_place}`);
  return { title, body: bits.length ? `Together this week: ${bits.join(', ')}` : 'A quiet week. Tap to see it.' };
}

/** The in-app homecoming toast. */
export const CELEBRATE_TOAST = [
  'Welcome home, {who}! 🎉',
  '{who} is back home! 🏠✨',
  'Look who’s home: {who}! 🎊',
] as const;

/** Added to the body of a Home arrival push for a viewer who opted in. */
export function celebratePushLine(awayMs: number, miles: number): string {
  const h = Math.round(awayMs / 3_600_000);
  if (miles >= 50) return `Back from a ${Math.round(miles)}-mile adventure 🎉`;
  return `Back after ${h} hours out 🎉`;
}
