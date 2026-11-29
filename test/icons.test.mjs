/*
 * Icons, and the two vocabularies that share one inlined SVG set.
 *
 * Nothing about an icon fails loudly. `svg()` answers an unknown name with
 * the `bolt` glyph and `hueOf()` answers an unknown name with the amber meant
 * for lamps, so a renamed glyph, a dropped map entry or a server that names a
 * glyph the browser does not have all look exactly like "someone chose a
 * socket symbol for the Christmas tree". The point of this file is that they
 * fail the BUILD instead.
 *
 * Everything below asserts the property, not one entity:
 *
 *   · every glyph the resolver can produce is really inlined, and really has
 *     a hue — the two tables are welded to the resolver, not merely adjacent
 *   · the resolution chain's ORDER (mdi > device_class > name > domain)
 *   · the mdi normalising rule, which is what stops MDI_ICON going back to
 *     being a closed list that has to be edited for every new icon
 *   · place kinds and device glyphs stay two vocabularies, with one explicit
 *     bridge between them and no inference either way
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEVICE_CLASS_ICON, DEVICE_GLYPHS, DOMAIN_ICON, FALLBACK_ICON, MDI_ICON, NAME_ICON,
  iconFor, mdiGlyph, reachableGlyphs,
} from '../dist/icons.js';
import { ICONS, ICON_HUE, hueOf, svg } from '../web/assets/icons.js';
import { PLACE_KINDS, placeGlyph } from '../web/assets/places.js';

const glyphNames = Object.keys(ICONS);
const hueNames = Object.keys(ICON_HUE);
const reachable = reachableGlyphs();

console.log(`      ${glyphNames.length} inlined glyphs · ${hueNames.length} device glyphs`
  + ` · ${reachable.length} reachable · ${PLACE_KINDS.length} place kinds`);

/* ------------------------------------------------- the tables are real --- */

test('the glyph table, the hue table and the resolver all actually loaded', () => {
  // Without this every loop below would pass having iterated over nothing —
  // the failure mode this project keeps hitting: absence read as a pass.
  assert.ok(glyphNames.length >= 60, `only ${glyphNames.length} glyphs`);
  assert.ok(hueNames.length >= 25, `only ${hueNames.length} device glyphs`);
  assert.ok(reachable.length >= 25, `only ${reachable.length} reachable glyphs`);
  assert.ok(NAME_ICON.length >= 15, `only ${NAME_ICON.length} name rules`);
  assert.ok(Object.keys(MDI_ICON).length >= 20, 'MDI_ICON looks emptied');
});

test('the device vocabulary is one set, held in two files', () => {
  // src/icons.ts names the glyphs a device may resolve to; icons.js gives
  // each one its tint. Neither file can be edited alone.
  assert.deepEqual([...DEVICE_GLYPHS].sort(), hueNames.sort(),
    'DEVICE_GLYPHS (src/icons.ts) and ICON_HUE (web/assets/icons.js) have drifted');
});

test('every glyph the resolver can produce is inlined and has a hue', () => {
  for (const g of reachable) {
    assert.ok(ICONS[g], `${g} is reachable from the icon chain but not inlined in icons.js`);
    assert.ok(ICON_HUE[g], `${g} is reachable from the icon chain but has no hue`);
  }
});

test('svg() returns each reachable glyph itself, never the bolt fallback', () => {
  // The fallback is the whole hazard: rename a glyph and every tile quietly
  // paints a lightning bolt while the tests go on passing.
  for (const g of reachable) {
    const out = svg(g);
    assert.ok(out.includes(ICONS[g].d[0]), `svg(${g}) did not draw ${g}`);
    if (g !== FALLBACK_ICON) {
      assert.ok(!out.includes(ICONS[FALLBACK_ICON].d[0]), `svg(${g}) fell back to bolt`);
    }
  }
});

test('hueOf never has to guess for a glyph the resolver produced', () => {
  for (const g of reachable) {
    const [hue, darkInk] = hueOf({ icon: g });
    assert.match(hue, /^\d{1,3} \d{1,3}%$/, `${g} has a malformed hue`);
    assert.equal(typeof darkInk, 'boolean', `${g} has no ink decision`);
    assert.deepEqual([hue, darkInk], ICON_HUE[g], `${g} did not come from the table`);
  }
});

test('every glyph is authored to survive the global svg{width:1em} rule', () => {
  // The rule in styles.css that collapsed Leaflet's overlay svg (fb6e71d).
  // A glyph with its own width/height, a literal fill, or a viewBox other
  // than the Material Symbols one renders clipped, off-centre or untintable.
  for (const [name, g] of Object.entries(ICONS)) {
    assert.equal(g.v, '0 -960 960 960', `${name} has an unexpected viewBox`);
    assert.ok(Array.isArray(g.d) && g.d.length >= 1, `${name} has no path data`);
    for (const d of g.d) {
      assert.equal(typeof d, 'string');
      assert.ok(d.length > 10, `${name} has a suspiciously short path`);
    }
  }
  const out = svg('park', 'cls');
  assert.ok(out.includes('fill="currentColor"'), 'svg() must paint with currentColor');
  assert.ok(!/\s(width|height)=/.test(out), 'svg() must not emit intrinsic dimensions');
});

/* ------------------------------------------------- the maps are honest --- */

test('every map in the chain names a glyph the device vocabulary allows', () => {
  const check = (where, g) => assert.ok(DEVICE_GLYPHS.has(g),
    `${where} points at '${g}', which is not a device glyph`);
  for (const [k, g] of Object.entries(MDI_ICON)) check(`MDI_ICON['${k}']`, g);
  for (const [k, g] of Object.entries(DEVICE_CLASS_ICON)) check(`DEVICE_CLASS_ICON['${k}']`, g);
  for (const [re, g] of NAME_ICON) check(`NAME_ICON ${re}`, g);
  for (const [k, g] of Object.entries(DOMAIN_ICON)) check(`DOMAIN_ICON['${k}']`, g);
  check('FALLBACK_ICON', FALLBACK_ICON);
});

test('MDI_ICON holds only genuine exceptions, never what the rule already does', () => {
  // The old map was a closed list of 12 identities. If an entry is something
  // the normalising rule would reach on its own, the map is growing back.
  const MODIFIER = /-(outline|variant|multiple|box|rounded|sharp)$/;
  for (const [key, glyph] of Object.entries(MDI_ICON)) {
    assert.ok(key.startsWith('mdi:'), `${key} is not an mdi name`);
    let base = key.slice(4);
    for (;;) {
      assert.notEqual(base.replace(/-/g, '_'), glyph,
        `MDI_ICON['${key}'] is redundant — the normalising rule already gives '${glyph}'`);
      const shorter = base.replace(MODIFIER, '');
      if (shorter === base) break;
      base = shorter;
    }
  }
});

test("device_class 'switch' is deliberately not honoured", () => {
  // It says only what the domain already said, and the three wall-switch
  // channels in this house that carry it are lights.
  assert.equal(DEVICE_CLASS_ICON.switch, undefined);
  assert.equal(
    iconFor('switch.back_door_switch_switch_1',
      { friendly_name: 'Channel 1 Dining Room Light', device_class: 'switch' }),
    'lightbulb');
});

/* --------------------------------------------- the chain, in its order --- */

test('mdi beats device_class beats name beats domain', () => {
  const attrs = {
    icon: 'mdi:fireplace', device_class: 'speaker', friendly_name: 'Reading Light',
  };
  assert.equal(iconFor('switch.x', attrs), 'local_fire_department', 'mdi should win');
  const { icon, ...noMdi } = attrs;
  assert.equal(iconFor('switch.x', noMdi), 'speaker', 'device_class should beat the name');
  const { device_class, ...noDc } = noMdi;
  assert.equal(iconFor('switch.x', noDc), 'lightbulb', 'the name should beat the domain');
  assert.equal(iconFor('switch.x', {}), DOMAIN_ICON.switch, 'the domain is the last resort');
  assert.equal(iconFor('nosuchdomain.x', {}), FALLBACK_ICON);
  assert.equal(iconFor('switch.x', undefined), DOMAIN_ICON.switch);
});

test('an mdi name reaches its glyph without being listed, including modifiers', () => {
  // The structural fix: adding a glyph to the device vocabulary makes every
  // mdi name that spells the same thing work, with no edit to MDI_ICON.
  for (const g of DEVICE_GLYPHS) {
    const mdi = `mdi:${g.replace(/_/g, '-')}`;
    if (MDI_ICON[mdi]) continue;
    assert.equal(mdiGlyph(mdi), g, `${mdi} should normalise to ${g}`);
    assert.equal(mdiGlyph(`${mdi}-outline`), g, `${mdi}-outline should normalise to ${g}`);
  }
  assert.equal(mdiGlyph('mdi:lightbulb-outline'), 'lightbulb');
  assert.equal(mdiGlyph('mdi:ceiling-light-outline'), 'lightbulb', 'strip, then the exception');
  assert.equal(mdiGlyph('mdi:something-nobody-has'), null);
  assert.equal(mdiGlyph('hass:lightbulb'), null, 'only mdi names are normalised');
  assert.equal(mdiGlyph(''), null);
});

test('a thing named for what it is does not come out a bare socket', () => {
  // The property Devon asked about, over the shapes this house actually has.
  // Every one of these is a `switch` entity, so every one of them used to be
  // a power symbol; the chain is supposed to know better from the name alone,
  // with no icon set in Home Assistant.
  const expected = [
    ['Christmas Tree', 'park'],
    ['Reading Light', 'lightbulb'],
    ['Laundry Room Light', 'lightbulb'],
    ["Vida's Fan", 'mode_fan'],
    ['Washer', 'local_laundry_service'],
    ['Modem', 'router'],
    ['Front Door Camera', 'videocam'],
    ['Back Door Motion', 'sensors'],
    ['Front Door Snapshots', 'photo_library'],
    ['Back Door Recordings', 'movie'],
    ['Kitchen Alexa Announcements', 'campaign'],
    ['Office Echo Dot Do not disturb', 'do_not_disturb_on'],
    ['Bedroom Dot Communications', 'forum'],
    ['Washer Auto-update enabled', 'update'],
    ['Homelab Auto-off enabled', 'timer'],
    ['Homelab', 'dns'],
    ['Fireplace', 'local_fire_department'],
  ];
  for (const [name, want] of expected) {
    const got = iconFor('switch.whatever', { friendly_name: name });
    assert.equal(got, want, `"${name}" resolved to ${got}`);
    assert.notEqual(got, DOMAIN_ICON.switch, `"${name}" fell back to the socket`);
  }
});

test('what a control DOES outranks the device it hangs off', () => {
  // Otherwise every setting toggle inherits its parent's icon and a list of
  // them says nothing. These are all real entities in this house.
  assert.equal(iconFor('switch.a', { friendly_name: 'Christmas Tree Auto-off enabled' }), 'timer');
  assert.equal(iconFor('switch.b', { friendly_name: 'Christmas Tree LED' }), 'lightbulb');
  assert.equal(iconFor('switch.c', { friendly_name: 'Back Door Camera Motion detection' }), 'sensors');
  assert.equal(iconFor('switch.d', { friendly_name: 'Front Door Camera' }), 'videocam');
  assert.equal(iconFor('switch.e', { friendly_name: 'Fireplace LED' }), 'lightbulb');
});

test('a speaker is not a television', () => {
  // Eleven Echos carried the TV glyph because `media_player` falls back to it.
  assert.equal(iconFor('media_player.kitchen_alexa',
    { friendly_name: 'Kitchen Alexa', device_class: 'speaker' }), 'speaker');
  assert.equal(iconFor('media_player.living_room_tv',
    { friendly_name: 'Living Room TV' }), 'tv');
});

/* ------------------------------------------------ places are their own --- */

test('the place vocabulary is complete, explicit and drawable', () => {
  assert.ok(PLACE_KINDS.length >= 4 && PLACE_KINDS.length <= 12,
    `${PLACE_KINDS.length} place kinds — the picker is a grid on a phone`);
  const keys = new Set();
  for (const k of PLACE_KINDS) {
    assert.match(k.key, /^[a-z0-9_-]{1,32}$/, `${k.key} would not survive the API's sanitiser`);
    assert.ok(!keys.has(k.key), `duplicate place kind ${k.key}`);
    keys.add(k.key);
    assert.ok(k.word && k.word.length <= 10, `${k.key} needs a short label for the grid`);
    // Declared, never inferred from the key — see the next test for why.
    assert.ok(k.glyph, `${k.key} does not declare a glyph`);
    assert.ok(ICONS[k.glyph], `place kind ${k.key} draws '${k.glyph}', which is not inlined`);
  }
  assert.ok(keys.has('other'), 'the picker needs a generic kind or it is a dead end');
});

test('a place kind is never taken for a glyph name, in either direction', () => {
  // The two vocabularies overlap by accident ('home' is both) and must stay
  // independent. `placeGlyph` is the ONLY bridge, and it is driven by
  // PLACE_KINDS alone: a glyph name that is not a declared kind must not
  // resolve to itself just because a glyph of that name happens to exist.
  const kinds = new Set(PLACE_KINDS.map((k) => k.key));
  for (const g of glyphNames) {
    if (kinds.has(g)) continue;
    assert.equal(placeGlyph(g), 'place',
      `placeGlyph('${g}') leaked a glyph name into the place vocabulary`);
  }
  // And the mirror: a glyph that exists only for the picker must not be
  // something a device can resolve to.
  const placeOnly = PLACE_KINDS.map((k) => k.glyph).filter((g) => !DEVICE_GLYPHS.has(g));
  assert.ok(placeOnly.length > 0, 'the two vocabularies have collapsed into one');
  for (const g of placeOnly) assert.ok(!reachable.includes(g), `${g} is reachable from a device`);
});

test('placeGlyph is total — an unknown or retired kind still draws something', () => {
  // `park` was offered as a place kind and retired; a row saved then must not
  // render as an empty pin today.
  for (const bad of ['park', '', null, undefined, 'nonsense', 0]) {
    const g = placeGlyph(bad);
    assert.ok(ICONS[g], `placeGlyph(${JSON.stringify(bad)}) gave an undrawable '${g}'`);
  }
  assert.equal(placeGlyph('home'), 'home');
  assert.equal(placeGlyph('gym'), 'exercise', 'a kind and its glyph are allowed to differ');
});
