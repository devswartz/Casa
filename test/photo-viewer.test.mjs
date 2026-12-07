/*
 * The full-screen photo viewer (web/assets/photo-viewer.js). Its decisions are
 * pure and tested here: when a landscape photo rotates on an upright phone and
 * when it must not, how swipes map to next/prev/close, that zoom and pan stay
 * in bounds, and which URL is the full-resolution one. The pieces that open it
 * (Audiobook and movie art, Library photos) are checked as source, and the
 * DOM half is exercised in a real browser by tools/photo-viewer/shot.mjs.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { canRotate, clampPan, clampZoom, fullUrl, shouldRotate, stepIndex, swipeAction, toFrame } from '../web/assets/photo-viewer.js';
import { artHtml } from '../web/assets/media-view.js';
import { pic } from '../web/assets/movies-view.js';

const src = (f) => readFileSync(new URL(`../web/assets/${f}`, import.meta.url), 'utf8');

test('a landscape photo rotates on an upright phone, and only then', () => {
  const phone = { vw: 390, vh: 844 };
  assert.equal(shouldRotate({ iw: 4000, ih: 3000, ...phone }), true);
  assert.equal(shouldRotate({ iw: 3000, ih: 4000, ...phone }), false, 'a portrait photo stays upright');
  assert.equal(shouldRotate({ iw: 3000, ih: 3000, ...phone }), false, 'a square one too');
  assert.equal(shouldRotate({ iw: 4000, ih: 3000, vw: 844, vh: 390 }), false, 'a phone really in landscape shows it normally');
  assert.equal(shouldRotate({ iw: 4000, ih: 3000, ...phone, enabled: false }), false, 'the toggle turns it off');
  assert.equal(shouldRotate({ iw: 0, ih: 0, ...phone }), false, 'size not known yet: no rotation');
});

test('the rotate toggle only means something for a landscape photo on an upright device', () => {
  assert.equal(canRotate({ iw: 400, ih: 300, vw: 390, vh: 844 }), true);
  assert.equal(canRotate({ iw: 400, ih: 300, vw: 844, vh: 390 }), false);
  assert.equal(canRotate({ iw: 300, ih: 400, vw: 390, vh: 844 }), false);
});

test('swipes: left is next, right is previous, down closes, small moves do nothing', () => {
  assert.equal(swipeAction(-120, 10), 'next');
  assert.equal(swipeAction(120, -10), 'prev');
  assert.equal(swipeAction(5, 140), 'close');
  assert.equal(swipeAction(0, -140), null, 'swipe up does nothing');
  assert.equal(swipeAction(20, 20), null);
});

test('stepping stops at either end of the set', () => {
  assert.equal(stepIndex(0, 3, -1), 0);
  assert.equal(stepIndex(2, 3, 1), 2);
  assert.equal(stepIndex(1, 3, 1), 2);
  assert.equal(stepIndex(1, 3, -1), 0);
});

test('zoom and pan stay in bounds', () => {
  assert.equal(clampZoom(0.4), 1);
  assert.equal(clampZoom(99), 6);
  assert.equal(clampZoom(NaN), 1);
  assert.deepEqual(clampPan(500, 500, 1, 390, 844), [0, 0], 'nothing to pan at 1x');
  assert.deepEqual(clampPan(500, -500, 2, 400, 300), [200, -150]);
  assert.deepEqual(toFrame(10, 20, false), [10, 20]);
  assert.deepEqual(toFrame(10, 20, true), [20, -10], 'dragging right on a rotated photo moves it along the frame');
});

test('movie art opens at the biggest width; everything else as it is', () => {
  assert.equal(fullUrl('/api/v1/s/movies/img/a/Primary/t?exp=1&sig=2&w=480'), '/api/v1/s/movies/img/a/Primary/t?exp=1&sig=2&w=1920');
  assert.equal(fullUrl('/api/v1/s/movies/img/a/Primary/t?exp=1&sig=2'), '/api/v1/s/movies/img/a/Primary/t?exp=1&sig=2&w=1920');
  assert.equal(fullUrl('/api/v1/s/books/img/x/800?exp=1&sig=2'), '/api/v1/s/books/img/x/800?exp=1&sig=2');
  assert.equal(fullUrl('https://image.tmdb.org/t/p/w500/a.jpg'), 'https://image.tmdb.org/t/p/w500/a.jpg');
  assert.equal(fullUrl(''), '');
});

test('only the pictures that should open full screen are marked', () => {
  assert.match(artHtml('/x.jpg', { photo: true }), /data-photo="1"/);
  assert.doesNotMatch(artHtml('/x.jpg'), /data-photo/, 'list covers are links: tapping them still opens the book');
  assert.match(pic('/x.jpg', 't', { photo: true }), /data-photo="1"/);
  assert.doesNotMatch(pic('/x.jpg', 't'), /data-photo/);
  assert.match(src('books-view.js'), /cover\(d, 480, \{ cls: 'big', eager: true, photo: true \}\)/, 'book page cover');
  assert.match(src('books-view.js'), /cover\(b, 600, \{ cls: 'big', eager: true, photo: true \}\)/, 'player cover');
  assert.match(src('movies-view.js'), /pic\(poster, title, \{ eager: true, photo: true \}\)/, 'poster on a title page');
  assert.match(src('library-viewer.js'), /class="libimg"[^>]*data-photo/, 'Library photo');
});

test('every screen that shows a marked picture wires the viewer', () => {
  for (const f of ['books-tab.js', 'movies-tab.js', 'books-player.js', 'library-viewer.js']) assert.match(src(f), /wirePhotos\(/, f);
});

test('the viewer fails visibly, blocks the page behind, closes three ways, and fills a phone', () => {
  const s = src('photo-viewer.js');
  assert.match(s, /Couldn't load this photo/);
  assert.match(s, /body\.style\.position = 'fixed'/, 'background cannot scroll');
  assert.match(s, /100dvh/);
  assert.match(s, /env\(safe-area-inset-top/);
  assert.match(s, /visualViewport/);
  assert.match(s, /Escape/);
  assert.match(s, /ArrowLeft/);
  assert.match(s, /rotate\(90deg\)/);
});
