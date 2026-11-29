/*
 * THE PLACE VOCABULARY.
 *
 * A place row stores a KIND KEY — 'church', 'work', 'family' — in
 * `places.icon`. It is deliberately not a glyph name: the server sanitises it
 * to [a-z0-9_-] and otherwise treats it as opaque (see `readPlace` in
 * src/routes.ts), and the map below is the ONLY bridge from a kind to
 * something you can draw. Nothing may use a kind key as a glyph name, and
 * nothing may store a glyph name as a kind.
 *
 * That the two sometimes spell the same ('home' is a kind AND a glyph) is
 * why every kind declares its glyph explicitly rather than defaulting to its
 * own key. `gym` draws `exercise`; `store` draws `shopping_cart`. A test
 * asserts the declaration is complete and that each glyph really exists.
 *
 * Devices are a SEPARATE vocabulary — resolved server-side in src/icons.ts,
 * tinted from ICON_HUE in icons.js. A place is painted in the People tab's
 * own accent and never from ICON_HUE, so a device resolving to `home` and a
 * place of kind `home` cannot be confused for one another in code or on
 * screen.
 *
 * WHICH KINDS EXIST is Devon's call, 2026-11-29, and the rule he gave is the
 * reason the list is this short: a kind earns a slot only if this household
 * would name such a spot and see it again and again. Coffee shops, airports,
 * parks and restaurants were proposed and cut on exactly that test — "none of
 * those is something that I'm gonna be at too regularly". `other` is what
 * keeps the short list from being a dead end; add a ninth kind only when a
 * real place wants it.
 */
export const PLACE_KINDS = [
  { key: 'home', word: 'Home', glyph: 'home' },
  { key: 'work', word: 'Work', glyph: 'work' },
  { key: 'church', word: 'Church', glyph: 'church' },
  // `exercise`, not `fitness_center`: the latter's dumbbell is one thin
  // diagonal bar and collapses to a slash at the 18px the picker draws it at.
  { key: 'gym', word: 'Gym', glyph: 'exercise' },
  { key: 'school', word: 'School', glyph: 'school' },
  // Two people, not a second house. Every house glyph in the set (`cottage`,
  // `other_houses`, `holiday_village`) is a filled house at 18px and reads as
  // Home at a glance; a person does not.
  { key: 'family', word: 'Someone', glyph: 'group' },
  // A cart, not `storefront`: the shop's awning and the briefcase of `work`
  // are both small dark rectangles at picker size.
  { key: 'store', word: 'Store', glyph: 'shopping_cart' },
  { key: 'other', word: 'Other', glyph: 'place' },
];

const BY_KIND = new Map(PLACE_KINDS.map((p) => [p.key, p.glyph]));

/**
 * The one bridge, and it is total: a kind this build does not know — an older
 * row, a kind retired since (`park` was), a null — draws the generic pin
 * rather than nothing. A place with no icon is still a place.
 */
export const placeGlyph = (kind) => BY_KIND.get(String(kind || '')) || 'place';
