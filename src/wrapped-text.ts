/**
 * THE WORDS OF CASA WRAPPED — the year-in-review's fun facts. EDIT HERE.
 *
 * Same tone and rules as src/fun-text.ts: family-friendly and kind, nothing
 * ranks anybody last, nothing says "only", "again" or "still", and a missing
 * stat is simply not mentioned (never "0 nights away"). No street and no
 * coordinate ever appears: places are saved-place names or "somewhere".
 *
 * Pure: numbers in, sentences out. The server derives the numbers
 * (src/wrapped.ts); the page just shows the sentences.
 */

const EARTH_MI = 24_901;

/** "41 h", "3 h 20 min", "40 min", and "143 h (about 6 days)" for the long ones. */
export function hoursWord(ms: number): string {
  const min = Math.round(ms / 60_000);
  if (min < 60) return `${min} min`;
  const h = ms / 3_600_000;
  if (h < 10) { const hh = Math.floor(min / 60); const mm = min % 60; return mm ? `${hh} h ${mm} min` : `${hh} h`; }
  const r = Math.round(h);
  return r >= 100 ? `${r.toLocaleString('en-US')} h (about ${Math.round(r / 24)} days)` : `${r} h`;
}

/** 1234.5 → "1,235", 12.34 → "12.3", 0.4 → "0.4". */
export function milesWord(mi: number): string {
  if (mi >= 100) return Math.round(mi).toLocaleString('en-US');
  return mi.toFixed(1).replace(/\.0$/, '');
}

const plural = (n: number, one: string, many = `${one}s`): string => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

export interface SoloFacts {
  /** "You", the second person of the page, always. */
  miles: number; trips: number; walk_miles: number;
  home_ms: number;
  nights_away: number; longest_away_nights: number;
  new_places: Array<{ name: string }>;
  top_place: { name: string; visits: number } | null;
  busiest: { label: string; miles: number; trips: number } | null;
  longest_drive: { miles: number; from: string; to: string; label: string } | null;
  walks_with_dog: { count: number; miles: number } | null;
  dog: string | null;
}

export function soloFacts(s: SoloFacts): string[] {
  const out: string[] = [];
  if (s.miles >= 1) {
    out.push(s.miles >= 500
      ? `You drove ${milesWord(s.miles)} miles. That is ${Math.round((s.miles / EARTH_MI) * 100)}% of the way around the Earth 🌍`
      : `You drove ${milesWord(s.miles)} miles across ${plural(s.trips, 'trip')} 🚗`);
  }
  if (s.longest_drive) out.push(`Your longest drive was ${milesWord(s.longest_drive.miles)} miles, ${s.longest_drive.from} to ${s.longest_drive.to}, on ${s.longest_drive.label} 🧭`);
  if (s.busiest) out.push(`Your busiest day was ${s.busiest.label}: ${milesWord(s.busiest.miles)} miles over ${plural(s.busiest.trips, 'trip')} 🏁`);
  if (s.home_ms >= 3_600_000) out.push(`You spent ${hoursWord(s.home_ms)} at home 🏠`);
  if (s.nights_away > 0) {
    out.push(`You spent ${plural(s.nights_away, 'night')} away from home 🧳${s.longest_away_nights > 1 ? ` The longest stretch was ${s.longest_away_nights} nights in a row.` : ''}`);
  }
  if (s.new_places.length) {
    out.push(s.new_places.length === 1
      ? `You found a brand new place: ${s.new_places[0]!.name} ✨`
      : `You found ${s.new_places.length} brand new places, starting with ${s.new_places[0]!.name} ✨`);
  }
  if (s.top_place) out.push(`Your favourite spot after home was ${s.top_place.name}: ${plural(s.top_place.visits, 'visit')} 📍`);
  if (s.walks_with_dog && s.walks_with_dog.count > 0 && s.dog) {
    out.push(`You and ${s.dog} went on ${plural(s.walks_with_dog.count, 'walk')}, ${milesWord(s.walks_with_dog.miles)} miles of tail wags 🐕`);
  } else if (s.walk_miles >= 1) out.push(`You walked ${milesWord(s.walk_miles)} miles 🚶`);
  return out;
}

export interface TogetherFacts {
  together_ms: number; together_home_ms: number;
  joint_miles: number; joint_drives: number;
  household_miles: number;
  nights_away_together: number;
  top_place: { name: string; ms: number } | null;
  most_together_day: { label: string; ms: number } | null;
  new_places: Array<{ name: string }>;
  walks_together: { count: number; miles: number } | null;
  dog: string | null;
}

export function togetherFacts(t: TogetherFacts): string[] {
  const out: string[] = [];
  if (t.together_home_ms >= 3_600_000) out.push(`You two spent ${hoursWord(t.together_home_ms)} together at home 🏡`);
  if (t.together_ms - t.together_home_ms >= 3_600_000) out.push(`${hoursWord(t.together_ms - t.together_home_ms)} together out and about 🥂`);
  if (t.joint_miles >= 1) out.push(`You rode ${milesWord(t.joint_miles)} miles side by side across ${plural(t.joint_drives, 'drive')} 🚙`);
  if (t.household_miles >= 500) out.push(`Between you, the household drove ${milesWord(t.household_miles)} miles. That is ${Math.round((t.household_miles / EARTH_MI) * 100)}% of the way around the Earth 🌍`);
  if (t.nights_away_together > 0) out.push(`${plural(t.nights_away_together, 'night')} away together 🧳`);
  if (t.top_place) out.push(`Your favourite place to be together after home was ${t.top_place.name}: ${hoursWord(t.top_place.ms)} 📍`);
  if (t.most_together_day) out.push(`Your most together day was ${t.most_together_day.label}: ${hoursWord(t.most_together_day.ms)} side by side 💞`);
  if (t.new_places.length) out.push(t.new_places.length === 1 ? `A new place for you both: ${t.new_places[0]!.name} ✨` : `${t.new_places.length} new places for you both, starting with ${t.new_places[0]!.name} ✨`);
  if (t.walks_together && t.walks_together.count > 0 && t.dog) out.push(`You walked ${t.dog} together ${plural(t.walks_together.count, 'time')}, ${milesWord(t.walks_together.miles)} miles 🐾`);
  return out;
}

/** The thin-data message, shown instead of a half-empty story. */
export const thinReason = (days: number): string => `Not enough history yet: ${plural(days, 'day')}`;
