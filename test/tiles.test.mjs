/*
 * The tile guard.
 *
 * `parseTile` is the ONLY thing standing between a URL and both a filesystem
 * path and an outbound request, so it is exported as a pure function and
 * tested here without a server, a network or a disk. Everything below is
 * string in, verdict out.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  TILE_MAX_Z, TILE_MIN_Z, parseTile, tilePath, upstreamTileUrl,
} from '../dist/tiles.js';

test('an ordinary tile parses to three integers', () => {
  assert.deepEqual(parseTile('1', '0', '0'), { z: 1, x: 0, y: 0 });
  assert.deepEqual(parseTile('12', '990', '1512'), { z: 12, x: 990, y: 1512 });
  // The corners of the world at the top zoom: 2^19 - 1 = 524287.
  assert.deepEqual(parseTile('19', '524287', '524287'), { z: 19, x: 524287, y: 524287 });
  assert.deepEqual(parseTile(String(TILE_MIN_Z), '0', '1'), { z: TILE_MIN_Z, x: 0, y: 1 });
  assert.deepEqual(parseTile(String(TILE_MAX_Z), '0', '0'), { z: TILE_MAX_Z, x: 0, y: 0 });
});

test('anything that is not a bare decimal integer is refused', () => {
  for (const bad of ['', ' ', '1.0', '1,0', 'abc', 'NaN', 'Infinity', '1 ', ' 1', '١٢']) {
    assert.equal(parseTile('10', '5', bad), null, `y=${JSON.stringify(bad)}`);
    assert.equal(parseTile('10', bad, '5'), null, `x=${JSON.stringify(bad)}`);
    assert.equal(parseTile(bad, '5', '5'), null, `z=${JSON.stringify(bad)}`);
  }
});

test('nothing but a string is accepted at all', () => {
  // A router could hand us an array for a repeated param, and `Number([10])`
  // is 10 — which is how a type confusion turns into a real fetch.
  for (const bad of [10, null, undefined, [10], { z: 10 }, true]) {
    assert.equal(parseTile(bad, '5', '5'), null);
    assert.equal(parseTile('10', bad, '5'), null);
    assert.equal(parseTile('10', '5', bad), null);
  }
});

test('negative coordinates are refused', () => {
  assert.equal(parseTile('-1', '0', '0'), null);
  assert.equal(parseTile('10', '-1', '5'), null);
  assert.equal(parseTile('10', '5', '-1'), null);
  assert.equal(parseTile('10', '-0', '5'), null, '"-0" is not a spelling of 0');
});

test('zoom outside 1..19 is refused, never clamped', () => {
  // Clamping would answer a z=22 request with the z=19 tile at z=22's
  // coordinates: a real image of the wrong place, with no error anywhere.
  assert.equal(parseTile('0', '0', '0'), null);
  assert.equal(parseTile('20', '0', '0'), null);
  assert.equal(parseTile('22', '1000', '1000'), null);
  assert.equal(parseTile('99', '0', '0'), null);
});

test('x or y outside the world at that zoom is refused', () => {
  // At zoom z there are exactly 2^z tiles per axis, numbered 0..2^z-1.
  assert.deepEqual(parseTile('1', '1', '1'), { z: 1, x: 1, y: 1 });
  assert.equal(parseTile('1', '2', '0'), null, 'zoom 1 has only x=0,1');
  assert.equal(parseTile('1', '0', '2'), null, 'zoom 1 has only y=0,1');
  assert.equal(parseTile('10', '1024', '0'), null, '2^10 is one past the end');
  assert.equal(parseTile('10', '0', '1024'), null);
  assert.deepEqual(parseTile('10', '1023', '1023'), { z: 10, x: 1023, y: 1023 });
  assert.equal(parseTile('19', '524288', '0'), null);
});

test('traversal cannot be spelled, in any of its usual disguises', () => {
  const attempts = [
    '..', '../..', '.', '%2e%2e', '%2E%2E%2F', '..%2f..',
    '/etc/passwd', '..\\..', 'a/../../b', './5',
    // Each of these is a number to `Number()` and `Number.isInteger()`, which
    // is why the guard is a string shape test and not a numeric one.
    '1e2', '0x10', '0b11', '0o17', '+1', '5e-1', '1_0',
    // Leading zeros are five spellings of one tile: five cache files and five
    // upstream fetches for one square of the world.
    '01', '007', '0000', '00',
    // Query and fragment smuggling, if a param ever arrives undecoded.
    '5?x=1', '5#a', '5&z=1', '5;1', 'null', 'undefined',
  ];
  for (const bad of attempts) {
    assert.equal(parseTile('10', '5', bad), null, `y=${JSON.stringify(bad)}`);
    assert.equal(parseTile('10', bad, '5'), null, `x=${JSON.stringify(bad)}`);
    assert.equal(parseTile(bad, '5', '5'), null, `z=${JSON.stringify(bad)}`);
  }
});

test('a validated tile can only ever build a path of digits', () => {
  const t = parseTile('12', '990', '1512');
  assert.ok(t);
  assert.equal(tilePath('/data', t), '/data/tiles/12/990/1512.png');
  // Whatever the guard let through, the path has no separators but ours and
  // no characters but digits — there is nothing left to escape.
  const rest = tilePath('/data', t).slice('/data/tiles/'.length);
  assert.match(rest, /^\d+\/\d+\/\d+\.png$/);
});

test('the upstream URL is the operator template with three integers in it', () => {
  const t = parseTile('12', '990', '1512');
  assert.equal(
    upstreamTileUrl('https://tile.openstreetmap.org/{z}/{x}/{y}.png', t),
    'https://tile.openstreetmap.org/12/990/1512.png',
  );
  // No placeholder, no substitution: the template is config, so a missing
  // placeholder is a misconfiguration and not something a caller can cause.
  assert.equal(upstreamTileUrl('https://example.invalid/fixed.png', t),
    'https://example.invalid/fixed.png');
});

test('satellite tiles cache beside the map tiles, as jpg', () => {
  const t = { z: 12, x: 990, y: 1512 };
  assert.equal(tilePath('/d', t), '/d/tiles/12/990/1512.png');
  assert.equal(tilePath('/d', t, 'sat'), '/d/tiles/sat/12/990/1512.jpg');
});

test('the Esri template puts y before x', () => {
  const url = 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}';
  assert.equal(upstreamTileUrl(url, { z: 12, x: 990, y: 1512 }),
    'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/12/1512/990');
});
