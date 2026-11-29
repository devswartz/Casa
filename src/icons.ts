/**
 * What a thing IS, not what domain it lives in.
 *
 * Several lights in this house are wired as `switch` entities, so keying the
 * icon off the domain put a power symbol on half the lamps. Home Assistant
 * gives three usable signals and this resolves them in descending order of
 * how much each one actually knows about the thing:
 *
 *   1. the entity's own `mdi:` icon   — set per entity, so the most specific
 *   2. its `device_class`             — set by the integration
 *   3. its name                       — what a person called it
 *   4. its domain                     — the last resort, and often wrong:
 *                                       every `switch` is a power symbol
 *
 * (The code used to try the name BEFORE the device_class while its own
 * comment claimed otherwise. The comment was right; the order now matches it.
 * See DEVICE_CLASS_ICON for the one device_class deliberately left out.)
 *
 * THE OUTPUT IS A GLYPH NAME, and the set of names this may ever produce is
 * exactly the keys of ICON_HUE in web/assets/icons.js — a glyph is offered to
 * devices if and only if it has a hue there, because a tile paints itself
 * from that hue and a glyph without one inherits the amber meant for lamps.
 * DEVICE_GLYPHS below mirrors that key set; test/icons.test.mjs fails the
 * build if the two drift, if a map names a glyph that does not exist, or if
 * any reachable glyph has no hue.
 *
 * Places are a SEPARATE vocabulary with its own table — see
 * web/assets/places.js. A place stores a kind key, not a glyph name.
 */

/**
 * Every glyph a device may resolve to. Mirrors the keys of ICON_HUE in
 * web/assets/icons.js, which is where each one's tint lives; the server has
 * no business knowing colours, so it carries only the names.
 *
 * To offer a new glyph to devices: inline it in icons.js, give it a hue
 * there, and add its name here. The test will tell you if you did one and
 * not the others.
 */
export const DEVICE_GLYPHS: ReadonlySet<string> = new Set([
  'lightbulb', 'floor_lamp',
  'local_fire_department', 'mode_heat', 'thermostat',
  'mode_fan',
  'weekend',
  'cleaning_services',
  'tv', 'speaker', 'movie',
  'outlet', 'power_settings_new', 'local_laundry_service', 'timer', 'update',
  'router', 'dns', 'speed', 'garage',
  'videocam', 'sensors', 'visibility', 'photo_library',
  'notifications', 'campaign', 'do_not_disturb_on', 'forum',
  'park',
  'lock',
  'bolt',
]);

/** Where everything lands when nothing else knows better. */
export const FALLBACK_ICON = 'bolt';

/**
 * mdi names that are NOT simply the Material Symbols name with dashes.
 *
 * This used to be the whole mechanism: a closed 12-entry map, so an mdi icon
 * set in Home Assistant reached the right glyph only if someone had already
 * written that exact string down here. It is now the EXCEPTIONS table, and
 * `mdiGlyph` below carries the general case — `mdi:park` finds `park` on its
 * own, and adding a glyph to DEVICE_GLYPHS makes every mdi name that spells
 * the same thing work with no edit here at all.
 *
 * Keep this list for genuine mismatches between the two icon sets only. If
 * you find yourself adding `'mdi:x': 'x'`, the normalising rule already did
 * it.
 */
export const MDI_ICON: Record<string, string> = {
  // Lamps Material Symbols has no separate glyph for.
  'mdi:ceiling-light': 'lightbulb', 'mdi:coach-lamp': 'lightbulb',
  'mdi:candle': 'lightbulb', 'mdi:lamp': 'lightbulb', 'mdi:wall-sconce': 'lightbulb',
  'mdi:led-strip': 'lightbulb', 'mdi:string-lights': 'lightbulb',
  // Different words for the same object.
  'mdi:fireplace': 'local_fire_department', 'mdi:fire': 'local_fire_department',
  'mdi:radiator': 'mode_heat', 'mdi:fan': 'mode_fan', 'mdi:sofa': 'weekend',
  'mdi:television': 'tv', 'mdi:power-plug': 'outlet', 'mdi:power-socket': 'outlet',
  'mdi:speedometer': 'speed', 'mdi:speedometer-slow': 'speed',
  'mdi:motion-sensor': 'sensors', 'mdi:motion-sensor-off': 'sensors',
  'mdi:bell-alert': 'notifications', 'mdi:bell': 'notifications',
  'mdi:eye-check': 'visibility', 'mdi:eye': 'visibility',
  'mdi:image-multiple': 'photo_library', 'mdi:image': 'photo_library',
  'mdi:filmstrip-box-multiple': 'movie', 'mdi:filmstrip': 'movie',
  'mdi:washing-machine': 'local_laundry_service',
  'mdi:tumble-dryer': 'local_laundry_service',
  'mdi:robot-vacuum': 'cleaning_services', 'mdi:broom': 'cleaning_services',
  'mdi:cctv': 'videocam', 'mdi:cctv-off': 'videocam', 'mdi:video': 'videocam',
  'mdi:bullhorn': 'campaign', 'mdi:phone': 'forum', 'mdi:server': 'dns', 'mdi:server-network': 'dns',
  'mdi:wifi': 'router', 'mdi:pine-tree': 'park', 'mdi:tree': 'park',
  'mdi:flash': 'bolt', 'mdi:lightning-bolt': 'bolt',
};

/**
 * mdi suffixes that only say how the SAME object is drawn, so dropping one
 * cannot change what the icon means. `mdi:lightbulb-outline` is a light bulb.
 *
 * Deliberately short, and deliberately not `-alert`/`-off`-style state words
 * on anything but the few above: `mdi:bell-alert` means something `mdi:bell`
 * does not, and guessing at that is how a map starts lying.
 */
const MDI_MODIFIER = /-(outline|variant|multiple|box|rounded|sharp)$/;

/**
 * An mdi name to a glyph, or null if neither the exception table nor the
 * normalising rule recognises it.
 *
 * Terminates: every pass either answers or makes the string strictly shorter.
 */
export function mdiGlyph(raw: string): string | null {
  if (!raw.startsWith('mdi:')) return null;
  let base = raw.slice(4).toLowerCase();
  for (;;) {
    const exact = MDI_ICON[`mdi:${base}`];
    if (exact) return exact;
    const glyph = base.replace(/-/g, '_');
    if (DEVICE_GLYPHS.has(glyph)) return glyph;
    const shorter = base.replace(MDI_MODIFIER, '');
    if (shorter === base) return null;
    base = shorter;
  }
}

/**
 * A device_class is set by the integration rather than by a person, so it
 * outranks the name.
 *
 * `switch` is deliberately absent. It is a tautology for the domain — every
 * `switch.*` entity here that carries it is actually a light, and honouring
 * it would put a power symbol back on the three wall-switch channels that
 * the whole icon chain exists to get right.
 */
export const DEVICE_CLASS_ICON: Record<string, string> = {
  outlet: 'outlet',
  speaker: 'speaker',
  tv: 'tv',
  garage: 'garage',
};

/**
 * The name, in two blocks, and the order inside them is the whole design.
 *
 * FIRST, what the control DOES. A qualifier beats the device it hangs off:
 * "Christmas Tree Auto-off enabled" is a timer, not a tree, and "Back Door
 * Camera Motion detection" is a detector, not a camera. Without this block
 * every setting toggle on a device inherits that device's icon and a list of
 * them says nothing.
 *
 * THEN, what the device IS. "Christmas Tree" is a tree; "Front Door Camera"
 * is a camera.
 *
 * Lights stay at the very top of the first block, where they have always
 * been: "Laundry Room Light" is a light, not a washing machine.
 */
export const NAME_ICON: Array<[RegExp, string]> = [
  // ---- what the control does -------------------------------------------
  [/\b(lights?|lamps?|candles?|sconces?|chandeliers?)\b/i, 'lightbulb'],
  // The indicator lamp on a smart plug. It is still a lamp.
  [/\bleds?\b/i, 'lightbulb'],
  [/\bannouncements?\b/i, 'campaign'],
  // Drop-in and calling on an Echo. Without this the six `*_communications`
  // switches split two ways on whether the speaker happens to be called an
  // "Echo" — four reading as speakers, two as bare sockets.
  [/\bcommunications?\b/i, 'forum'],
  [/\bdo not disturb\b/i, 'do_not_disturb_on'],
  [/\bauto[- ]?update\b/i, 'update'],
  [/\bauto[- ]?off\b/i, 'timer'],
  [/\b(motion|detections?|detect|presence)\b/i, 'sensors'],
  [/\brecordings?\b/i, 'movie'],
  [/\bsnapshots?\b/i, 'photo_library'],
  // ---- what the device is ----------------------------------------------
  [/\bfans?\b/i, 'mode_fan'],
  [/\b(tv|television)\b/i, 'tv'],
  [/\b(speakers?|echo|alexa|sonos|homepod)\b/i, 'speaker'],
  // The seasonal plug, and anything green that follows it.
  [/\b(christmas|tree|wreath|garland|plants?)\b/i, 'park'],
  [/\b(fireplace|heat)\b/i, 'local_fire_department'],
  [/\b(washer|washing machine|dryer)\b/i, 'local_laundry_service'],
  [/\b(vacuum|roborock|mop)\b/i, 'cleaning_services'],
  [/\bcameras?\b/i, 'videocam'],
  [/\b(modem|router|wi-?fi)\b/i, 'router'],
  [/\bhomelab\b/i, 'dns'],
  [/\block\b/i, 'lock'],
  [/\b(plugs?|outlets?|sockets?)\b/i, 'outlet'],
];

/** The last resort. Anything not here lands on FALLBACK_ICON. */
export const DOMAIN_ICON: Record<string, string> = {
  light: 'lightbulb', switch: 'power_settings_new', fan: 'mode_fan',
  climate: 'thermostat', lock: 'lock', cover: 'garage', media_player: 'tv',
  vacuum: 'cleaning_services', script: 'bolt', scene: 'bolt',
};

/** The domain part of an entity id, without importing the policy module. */
const domainOf = (entityId: string): string => String(entityId).split('.')[0] ?? '';

export function iconFor(entityId: string, attrs: Record<string, unknown> | undefined): string {
  const mdi = typeof attrs?.icon === 'string' ? attrs.icon : '';
  if (mdi) {
    const g = mdiGlyph(mdi);
    if (g) return g;
  }
  const dc = typeof attrs?.device_class === 'string' ? attrs.device_class : '';
  if (dc && DEVICE_CLASS_ICON[dc]) return DEVICE_CLASS_ICON[dc]!;
  const name = String(attrs?.friendly_name ?? entityId);
  for (const [re, ic] of NAME_ICON) if (re.test(name)) return ic;
  return DOMAIN_ICON[domainOf(entityId)] ?? FALLBACK_ICON;
}

/**
 * Every glyph name any path through `iconFor` can produce, for the test that
 * asserts each one is really inlined and really has a hue. Built from the
 * tables rather than written out, so a new entry cannot be forgotten here.
 */
export function reachableGlyphs(): string[] {
  return [...new Set([
    ...Object.values(MDI_ICON),
    ...Object.values(DEVICE_CLASS_ICON),
    ...NAME_ICON.map(([, g]) => g),
    ...Object.values(DOMAIN_ICON),
    ...DEVICE_GLYPHS,
    FALLBACK_ICON,
  ])].sort();
}
