// The page's half of downloads to the phone: sizes, choices, the sheet and what is handed to the app.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  createDownloads, dlButton, nextEpisodes, optionFor, qualities, record, sheetHtml, size, stateText, subtitleChoices, subtitleIndex, totals,
} from '../web/assets/movies-downloads.js';

const opt = (quality, gb, copy = false, height = 1080) => ({ quality, copy, height, video_bitrate: 4.85e6, estimated_bytes: gb * 1e9 });
const sub = (index, language, forced = false) => ({ index, language, title: `${language} ${index}`, codec: 'subrip', forced });
const ep = (n, options, subtitles = []) => ({ item: { id: `e${n}`, type: 'Episode', name: `Ep ${n}`, episode: n },
  choice: { options, audio: [], subtitles, image_subtitles: 0 } });
const D = (list, more = {}) => ({ title: 'T', list, quality: 'standard', audio: '', subtitle: '', ...more });

test('sizes and button words are plain', () => {
  assert.equal(size(5.21e9), '5.2 GB'); assert.equal(size(420e6), '420 MB'); assert.equal(size(0), '');
  assert.equal(stateText(null), 'Download');
  assert.equal(stateText({ state: 'downloading', progress: 0.349 }), 'Downloading 34%');
  assert.equal(stateText({ state: 'removed' }), 'Removed by iOS');
  assert.match(dlButton('"x', { state: 'ready' }), /data-dl="&quot;x"[\s\S]*On this phone/);
});

test('a season totals each quality; a title without one falls back to Standard, and refusals keep their reasons', () => {
  const list = [ep(1, [opt('standard', 1), opt('small', 0.5)]), ep(2, [opt('standard', 1.2, true)]),
    ep(3, [{ quality: 'standard', unavailable: 'no size' }]), { item: { name: 'Ep 4' }, error: { reason: 'Jellyfin is down' } }];
  assert.equal(optionFor(list[1].choice, 'small').quality, 'standard');
  const t = totals(list, 'small');
  assert.equal(t.count, 2); assert.equal(t.bytes, 1.7e9);
  assert.deepEqual(t.refused.map((r) => r.reason), ['no size', 'Jellyfin is down']);
  assert.deepEqual(qualities(list), ['standard', 'small']);
  const html = sheetHtml(D(list));
  assert.match(html, /Download 2 · about 2\.2 GB/);
  assert.match(html, /Ep 4: Jellyfin is down\./);
});

test('subtitles: a film picks a track, a season picks a language and prefers the full track over the forced one', () => {
  const film = [ep(1, [opt('standard', 1)], [sub(3, 'eng'), sub(4, 'eng', true)])];
  assert.deepEqual(subtitleChoices(film).map((s) => s.value), ['3', '4']);
  assert.equal(subtitleIndex(film, film[0].choice, '4'), 4);
  const season = [ep(1, [], [sub(2, 'eng', true), sub(5, 'eng')]), ep(2, [], [sub(7, 'spa')])];
  assert.deepEqual(subtitleChoices(season), [{ value: 'eng', label: 'English' }, { value: 'spa', label: 'Spanish' }]);
  assert.equal(subtitleIndex(season, season[0].choice, 'eng'), 5);
  assert.equal(subtitleIndex(season, season[1].choice, 'eng'), null);
  assert.equal(subtitleIndex(season, season[0].choice, ''), null);
});

test('next 3 starts at the next episode and skips watched ones and ones on the phone', () => {
  const eps = [1, 2, 3, 4, 5, 6].map((n) => ({ id: `e${n}`, played: n === 4 }));
  assert.deepEqual(nextEpisodes(eps, 'e2', 3, (id) => id === 'e3').map((e) => e.id), ['e2', 'e5', 'e6']);
  assert.deepEqual(nextEpisodes(eps, undefined, 1).map((e) => e.id), ['e1']);
});

test('the sheet says what it costs: free space, cellular, and an error is an error', () => {
  const list = [ep(1, [opt('standard', 5.2)])];
  const native = (o) => ({ free_bytes: 50e9, network: 'wifi', settings: { cellular: true }, ...o });
  assert.match(sheetHtml(D(list, { native: native() })), /50\.0 GB free[\s\S]*Carries on over cellular/);
  assert.match(sheetHtml(D(list, { native: native({ network: 'cellular' }) })), /uses your mobile data/);
  assert.match(sheetHtml(D(list, { native: native({ settings: { cellular: false } }) })), /Waits for Wi-Fi/);
  assert.match(sheetHtml(D(list, { native: native({ free_bytes: 6e9 }) })), /2 GB has to stay free[\s\S]*data-dlgo="1" disabled/);
  assert.match(sheetHtml(D(null, { error: { service: 'jellyfin', error: 'x', reason: 'Jellyfin <down>' } })), /Jellyfin &lt;down&gt;/);
  assert.doesNotMatch(sheetHtml(D(null, { error: { service: 'jellyfin', error: 'x', reason: 'r' } })), /Nothing to download/);
  assert.match(sheetHtml(D([ep(1, [{ quality: 'standard', unavailable: 'no <size>' }])])), /no &lt;size&gt;[\s\S]*Cannot be downloaded/);
});

test('the record handed to the app carries the ticket, the server’s person and an absolute poster', () => {
  const item = { id: 'a', type: 'Movie', name: 'Film', year: 2010, runtime_sec: 7200, position_sec: 60, played: false,
    images: { poster: '/api/v1/s/movies/img/a?sig=1' } };
  const r = record(item, { ticket: 'tk', person: 'vida', quality: 'standard', copy: false, height: 1080, estimated_bytes: 5e9,
    subtitle: { title: 'English - SRT', language: 'eng', index: 3 } }, 'https://home.example');
  assert.equal(r.poster, 'https://home.example/api/v1/s/movies/img/a?sig=1&w=320');
  assert.deepEqual([r.person, r.ticket, r.item, r.position_sec], ['vida', 'tk', 'a', 60]);
  assert.deepEqual(r.subtitle, { title: 'English - SRT', language: 'eng' });
});

test('offered only with the app’s bridge and a server that can; a failed question is asked again', async () => {
  let asked = 0;
  assert.equal(await createDownloads({ call: async () => { asked++; }, base: '/m', bridge: null }).on(), false);
  assert.equal(asked, 0);
  globalThis.window = {};
  try {
    const answers = [() => { throw { reason: 'down' }; }, () => ({ offline: true })];
    const dl = createDownloads({ call: async () => answers[asked++](), base: '/m', bridge: { postMessage() {} } });
    assert.equal(await dl.on(), false);
    assert.equal(await dl.on(), true);
    const demo = createDownloads({ call: async () => ({ offline: false }), base: '/m', bridge: { postMessage() {} } });
    assert.equal(await demo.on(), false);
  } finally { delete globalThis.window; }
});

test('app.js tells the phone who is signed in, and says so at sign-out', () => {
  const app = readFileSync(new URL('../web/assets/app.js', import.meta.url), 'utf8');
  assert.match(app, /S\.me = await apiJson\('\/api\/v1\/me'\);\s+MOVIES\.signedIn\(S\.me\)/);
  assert.match(app, /async function logout\(\) \{\s+MOVIES\.signedOut\(\)/);
});
