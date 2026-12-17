import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const app = readFileSync(new URL('../web/assets/app.js', import.meta.url), 'utf8');
const tvView = readFileSync(new URL('../web/assets/tv-view.js', import.meta.url), 'utf8');

test('TV remote is a Home card gated on the media surface, not a More entry', () => {
  assert.match(app, /const tvCard = \(S\.me\?\.surfaces \|\| \[\]\)\.some\(\(x\) => x\.name === 'media'\)/);
  assert.match(app, /data-go="tv"/);
  const more = app.slice(app.indexOf('const MORE_LINKS'), app.indexOf('function renderTabs'));
  assert.doesNotMatch(more, /\['tv'/);
  assert.doesNotMatch(app, /new Set\(\[[^\]]*'tv'/);
});
test('#tv route still exists and its back goes Home', () => {
  assert.match(app, /view === 'tv'\) TV\.show/);
  assert.match(tvView, /return go\('home'\)/);
});
