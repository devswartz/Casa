import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const page = readFileSync(join(here, '..', 'web', 'privacy.html'), 'utf8');
const text = page.replace(/<[^>]+>/g, ' ').replace(/&[a-z]+;/g, ' ').replace(/\s+/g, ' ');

test('privacy page no longer claims the app never reads location', () => {
  assert.doesNotMatch(text, /does not read your location/i);
  assert.doesNotMatch(text, /contains no location code/i);
  assert.doesNotMatch(text, /never ask for the permission/i);
});

test('privacy page describes opt-in, off-by-default live location', () => {
  assert.match(text, /off by default/i);
  assert.match(text, /Turn on live location/);
  assert.match(text, /Always/);
  assert.match(text, /pause/i);
  assert.match(text, /iOS Settings/);
  assert.match(text, /no analytics/i);
  assert.match(text, /5 December 2026/);
  assert.match(page, /support@devswartz\.com/);
});

test('location purpose strings do not claim "nothing leaves"', () => {
  const plist = readFileSync(join(here, '..', 'ios', 'Casa', 'Info.plist'), 'utf8');
  assert.doesNotMatch(plist, /Nothing leaves/i);
  assert.match(plist, /live location/);
});

test('privacy page describes the opt-in Bluetooth OBD bridge accurately', () => {
  assert.match(text, /Bluetooth only for its optional OBD bridge/);
  assert.match(text, /only to the household's own server/);
  assert.match(text, /does not use Bluetooth to work out where you are/);
});
