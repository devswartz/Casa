import test from 'node:test';
import assert from 'node:assert/strict';
import * as W from '../web/assets/units.js';
import * as S from '../dist/units.js';
import { homeDriftReason } from '../dist/people.js';

for (const [name, U] of [['web', W], ['server', S]]) {
  test(`${name}: fmtDistance`, () => {
    assert.equal(U.fmtDistance(100), '328 ft');
    assert.equal(U.fmtDistance(16), '52 ft');
    assert.equal(U.fmtDistance(0), '0 ft');
    assert.equal(U.fmtDistance(304), '997 ft');       // just under the switch
    assert.equal(U.fmtDistance(305), '0.2 mi');       // 1001 ft: miles
    assert.equal(U.fmtDistance(1609.344), '1.0 mi');
    assert.equal(U.fmtDistance(20_000), '12.4 mi');
    assert.equal(U.fmtDistance(1e9), '621,371 mi');
    assert.equal(U.fmtDistance(null), '');
    assert.equal(U.fmtDistance(undefined), '');
    assert.equal(U.fmtDistance(NaN), '');
    assert.equal(U.fmtDistance(-5), '');
  });
  test(`${name}: fmtShortDistance`, () => {
    assert.equal(U.fmtShortDistance(1), '10 ft');
    assert.equal(U.fmtShortDistance(100), '330 ft');
    assert.equal(U.fmtShortDistance(4200), '2.6 mi');
    assert.equal(U.fmtShortDistance(16_093.44), '10 mi');
    assert.equal(U.fmtShortDistance(null), '');
    assert.equal(U.fmtShortDistance(-1), '');
  });
  test(`${name}: fmtSpeed / fmtAccuracy / fmtArea`, () => {
    assert.equal(U.fmtSpeed(0), '0 mph');
    assert.equal(U.fmtSpeed(24.6), '55 mph');
    assert.equal(U.fmtSpeed(null), '');
    assert.equal(U.fmtSpeed(-1), '');
    assert.equal(U.fmtAccuracy(3.66), '± 12 ft');
    assert.equal(U.fmtAccuracy(0.1), '± 1 ft');
    assert.equal(U.fmtAccuracy(0), '');
    assert.equal(U.fmtAccuracy(null), '');
    assert.equal(U.fmtArea(100), '1,076 ft²');
    assert.equal(U.fmtArea(null), '');
    assert.equal(U.fmtArea(-3), '');
  });
}

test('web and server agree on a spread of values', () => {
  for (const v of [0, 1, 7.5, 99, 304.8, 305, 800, 1609, 5000, 16_093, 160_934, 5e6, null, -2, NaN]) {
    for (const f of ['fmtDistance', 'fmtShortDistance', 'fmtSpeed', 'fmtAccuracy', 'fmtArea']) {
      assert.equal(W[f](v), S[f](v), `${f}(${v})`);
    }
  }
});

test('a 100 m radius shows 328 ft and the stored metres are never rewritten by display', () => {
  const stored = 100;
  assert.equal(W.fmtDistance(stored), '328 ft');
  assert.equal(stored, 100);
});

test('home drift lists only the fields that differ, in feet', () => {
  assert.equal(homeDriftReason(100, 100, 16), 'Home differs from zone.home: centres 52 ft apart');
  assert.equal(homeDriftReason(150, 100, 3), 'Home differs from zone.home: radius 492 ft vs 328 ft');
  assert.equal(homeDriftReason(150, 100, 16), 'Home differs from zone.home: radius 492 ft vs 328 ft, centres 52 ft apart');
});
