// Kitchen → Add recipe (docs/kitchen.md "Adding a recipe", "Sharing to casa"):
// the link fallback chain (page → real browser; caption → yt-dlp) with fakes,
// pasted text, duplicate handling, fill-only-missing, the share redirect and
// the web helpers. No live Claude, web, browser or yt-dlp anywhere.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Fastify from 'fastify';
import { tmpDir } from './tmp.mjs';
import { Kitchen } from '../dist/kitchen.js';
import { registerKitchenRoutes, registerKitchenShare } from '../dist/kitchen-routes.js';
import {
  socialKind, metaTag, instagramCaption, youtubeDescription, metaSocialReader, vttToText, captionUrl, ytDlpReader,
  isBotCheck, browserFetcher, browserMayHelp, importLink, importFromText, findDuplicates, suggestTitle, duplicateReason,
  shareRedirect, formFields, ImportFailed,
} from '../dist/kitchen-add.js';
import { sharedInput, isLink, splitRoute } from '../web/assets/kitchen-view.js';

const page = (html, { status = 200, type = 'text/html; charset=utf-8' } = {}) =>
  async () => new Response(html, { status, headers: { 'content-type': type } });
const model = { is_recipe: true, reason: '', title: 'Stew', description: null, servings: 4, yield_text: null, prep_min: 15, cook_min: 120, total_min: null, tags: [], ingredients: [{ text: '2 lb beef', group: null }, { text: '3 carrots', group: null }], steps: [{ text: 'Brown the beef.', group: null }], notes: null };
const longText = `<html><head><title>Stew</title></head><body><article>${'A long story about stew. '.repeat(30)}</article></body></html>`;
const ld = (o) => `<html><head><script type="application/ld+json">${JSON.stringify(o)}</script></head><body>x</body></html>`;
const fail = (p) => p.then(() => { throw new Error('expected a failure'); }, (e) => e);
const U = (s) => new URL(s);

/* ------------------------------------------------------------ helpers */

test('socialKind, metaTag, captions', () => {
  assert.equal(socialKind(U('https://www.instagram.com/reel/abc/')), 'instagram');
  assert.equal(socialKind(U('https://vm.tiktok.com/xyz')), 'tiktok');
  assert.equal(socialKind(U('https://youtu.be/abc')), 'youtube');
  assert.equal(socialKind(U('https://m.youtube.com/shorts/abc')), 'youtube');
  assert.equal(socialKind(U('https://www.threads.net/@x/post/1')), 'threads');
  assert.equal(socialKind(U('https://www.modernhoney.com/chili')), null);
  const html = '<meta content="A &amp; B" property="og:title"><meta name="description" content="desc">';
  assert.equal(metaTag(html, 'og:title'), 'A & B');
  assert.equal(metaTag(html, 'description'), 'desc');
  assert.equal(metaTag(html, 'og:image'), null);
  assert.equal(instagramCaption('1,234 likes, 56 comments - cookwithme on March 3, 2026: "2 cups rice, 1 onion. Fry it."'), '2 cups rice, 1 onion. Fry it.');
  assert.equal(instagramCaption('Just a caption'), 'Just a caption');
  assert.equal(youtubeDescription('x"shortDescription":"Ingredients:\\n2 eggs\\u0026 salt"y'), 'Ingredients:\n2 eggs& salt');
  assert.equal(youtubeDescription('nothing'), null);
});

test('vttToText and captionUrl: English first, vtt only, duplicates folded', () => {
  const vtt = 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nadd <c>two</c> cups\n\n00:00:02.000 --> 00:00:03.000\nadd two cups\n\n2\n00:00:03.000 --> 00:00:04.000\nof flour\n';
  assert.equal(vttToText(vtt).replace(/\s+/g, ' '), 'add two cups of flour');
  assert.equal(captionUrl({ subtitles: { de: [{ ext: 'vtt', url: 'de' }] }, automatic_captions: { en: [{ ext: 'json3', url: 'j' }, { ext: 'vtt', url: 'en-auto' }] } }), 'en-auto');
  assert.equal(captionUrl({ subtitles: { 'en-US': [{ ext: 'vtt', url: 'en' }] } }), 'en');
  assert.equal(captionUrl({}), null);
});

test('isBotCheck and browserMayHelp', () => {
  assert.ok(isBotCheck('<html><head><title>Just a moment...</title>'));
  assert.ok(isBotCheck('<div id="cf-challenge-running">'));
  assert.ok(!isBotCheck(longText));
});

/* ------------------------------------------------------- the link chain */

test('chain: a page that answers is read as before, no attempts', async () => {
  const r = await importLink('https://x.example/toast', { llm: null, fetch: page(ld({ '@type': 'Recipe', name: 'Toast', recipeIngredient: ['1 slice bread'], recipeInstructions: 'Toast it.' })) });
  assert.equal(r.via, 'json-ld'); assert.deepEqual(r.attempts, []);
});

test('chain: 403 and no browser set up → every reason, plain words', async () => {
  const e = await fail(importLink('https://www.modernhoney.com/chili', { llm: async () => model, fetch: page('no', { status: 403 }) }));
  assert.ok(e instanceof ImportFailed);
  assert.equal(e.status, 502);
  assert.match(e.message, /403.*blocks automated readers/);
  assert.deepEqual(e.attempts.map((a) => a.step), ['page', 'browser']);
  assert.match(e.attempts[1].error, /Not set up on this server \(CASA_KITCHEN_BROWSER\)/);
  assert.ok(browserMayHelp(new (Object.getPrototypeOf(ImportFailed))(502, 'Could not fetch the page: the site answered 429.')));
});

test('chain: 403 then the real browser reads it (JSON-LD, then Claude)', async () => {
  let opened = null;
  const browser = async (u) => { opened = u.toString(); return { html: ld({ '@type': 'Recipe', name: 'Chili', recipeIngredient: ['1 lb beef'], recipeInstructions: 'Cook.' }), finalUrl: u.toString() }; };
  const r = await importLink('https://www.culinaryhill.com/chili', { llm: null, fetch: page('no', { status: 403 }), browser });
  assert.equal(opened, 'https://www.culinaryhill.com/chili');
  assert.equal(r.via, 'json-ld'); assert.equal(r.draft.title, 'Chili');
  assert.match(r.warnings[0], /real browser/);
  assert.deepEqual(r.attempts.map((a) => a.step), ['page']);
  const r2 = await importLink('https://x.example/stew', { llm: async () => model, fetch: page('<p>js</p>'), browser: async (u) => ({ html: longText, finalUrl: u.toString() }) });
  assert.equal(r2.via, 'claude-browser', 'a JavaScript-only page is worth the browser too');
});

test('chain: a bot check in the browser is reported, never solved; a 404 skips the browser', async () => {
  const e = await fail(importLink('https://x.example/', { llm: null, fetch: page('no', { status: 403 }), browser: async () => ({ html: '<title>Just a moment...</title>', finalUrl: 'x' }) }));
  assert.match(e.attempts[1].error, /bot check; casa does not get past those/);
  let tried = 0;
  const e2 = await fail(importLink('https://x.example/', { llm: null, fetch: async () => { throw Object.assign(new Error('x'), { cause: { code: 'ENOTFOUND' } }); }, browser: async () => { tried++; return { html: '', finalUrl: '' }; } }));
  assert.equal(tried, 0, 'a missing site is not retried in a browser');
  assert.equal(e2.attempts.length, 1);
  const e3 = await fail(importLink('ftp://x', { llm: null }));
  assert.equal(e3.status, 400); assert.ok(!(e3 instanceof ImportFailed));
});

test('browserFetcher: a render service or a command; nothing when unset', async () => {
  assert.equal(browserFetcher(''), null);
  let sent = null;
  const svc = browserFetcher('http://render.lan:3000/render', { fetch: async (u, init) => { sent = [u, JSON.parse(init.body)]; return new Response(JSON.stringify({ html: '<p>ok</p>', url: 'https://x.example/final' }), { headers: { 'content-type': 'application/json' } }); } });
  assert.deepEqual(await svc(U('https://x.example/a')), { html: '<p>ok</p>', finalUrl: 'https://x.example/final' });
  assert.deepEqual(sent, ['http://render.lan:3000/render', { url: 'https://x.example/a' }]);
  const refused = browserFetcher('http://render.lan/r', { fetch: async () => new Response(JSON.stringify({ html: '', status: 403 }), { headers: { 'content-type': 'application/json' } }) });
  assert.match((await fail(refused(U('https://x.example/')))).message, /site answered 403 \(it blocks automated readers, browsers too\)/);
  let ran = null;
  const cmd = browserFetcher('chromium --headless=new --dump-dom', { run: async (bin, args) => { ran = [bin, args]; return '<html>dom</html>'; } });
  assert.equal((await cmd(U('https://x.example/b'))).html, '<html>dom</html>');
  assert.deepEqual(ran, ['chromium', ['--headless=new', '--dump-dom', 'https://x.example/b']]);
  const gone = browserFetcher('chromium', { run: async () => { throw new Error('chromium is not installed'); } });
  assert.match((await fail(gone(U('https://x.example/')))).message, /real browser could not open the page: chromium is not installed/);
});

test('chain: a social post is read from its caption, then the video (yt-dlp)', async () => {
  const caption = { text: 'Garlic noodles! 8 oz noodles, 4 cloves garlic, 2 tbsp butter. Boil, toss, eat.', title: null, image_url: 'https://cdn.example/t.jpg' };
  let input = null;
  const r = await importLink('https://www.instagram.com/reel/abc/', { llm: async (i) => { input = i; return model; }, post: async () => caption });
  assert.equal(r.via, 'claude-post'); assert.match(input.text, /Instagram post caption:\n\nGarlic noodles/);
  assert.equal(r.draft.source_url, 'https://www.instagram.com/reel/abc/'); assert.equal(r.draft.image_url, 'https://cdn.example/t.jpg');

  const wall = async () => { throw Object.assign(new Error('Instagram asked for a login instead of showing the post, so its caption cannot be read.'), { status: 422 }); };
  const e = await fail(importLink('https://www.instagram.com/reel/abc/', { llm: async () => model, post: wall }));
  assert.deepEqual(e.attempts.map((a) => a.step), ['post', 'video']);
  assert.match(e.attempts[1].error, /yt-dlp, CASA_KITCHEN_YTDLP/);

  const video = async () => ({ text: 'Description:\nnoodles\n\nSpoken in the video (automatic captions):\nfirst boil the noodles', title: 'Noodles', image_url: null });
  const r2 = await importLink('https://www.instagram.com/reel/abc/', { llm: async (i) => { input = i; return model; }, post: wall, video });
  assert.equal(r2.via, 'claude-video'); assert.match(input.text, /video description and captions/);
  assert.equal(r2.attempts.length, 1);

  const e2 = await fail(importLink('https://www.tiktok.com/@a/video/1', { llm: null }));
  assert.equal(e2.status, 503); assert.match(e2.message, /TikTok post needs the Claude key/);
});

test('metaSocialReader: TikTok oEmbed, YouTube description, Instagram login wall', async () => {
  let asked = null;
  const tt = metaSocialReader(async (u) => { asked = String(u); return new Response(JSON.stringify({ title: 'Easy pasta: 200 g pasta, 1 jar sauce, cheese. Boil and mix.', thumbnail_url: 'https://t/x.jpg' }), { headers: { 'content-type': 'application/json' } }); });
  const t = await tt(U('https://www.tiktok.com/@a/video/1'));
  assert.match(asked, /^https:\/\/www\.tiktok\.com\/oembed\?url=https%3A%2F%2Fwww\.tiktok\.com/);
  assert.match(t.text, /200 g pasta/); assert.equal(t.image_url, 'https://t/x.jpg');
  const yt = metaSocialReader(page('<meta property="og:title" content="Best Chili"><script>{"shortDescription":"Ingredients\\n1 lb beef\\n1 can beans\\nCook it all for an hour."}</script>'));
  assert.match((await yt(U('https://www.youtube.com/watch?v=1'))).text, /^Best Chili\n\nIngredients\n1 lb beef/);
  const ig = metaSocialReader(page('<html><head><title>Login • Instagram</title></head></html>'));
  const e = await fail(ig(U('https://www.instagram.com/reel/abc/')));
  assert.equal(e.status, 422); assert.match(e.message, /asked for a login/);
});

test('ytDlpReader: description plus English captions; never a shell', async () => {
  let ran = null;
  const run = async (bin, args) => { ran = [bin, args]; return JSON.stringify({ title: 'Noodles', description: 'Ingredients: noodles, garlic, butter', thumbnail: 'https://t/n.jpg', automatic_captions: { en: [{ ext: 'vtt', url: 'https://cap/en.vtt' }] } }); };
  const read = ytDlpReader({ bin: '/usr/bin/yt-dlp', run, fetch: page('WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nboil the noodles') });
  const r = await read(U('https://www.instagram.com/reel/abc/'));
  assert.equal(ran[0], '/usr/bin/yt-dlp'); assert.ok(ran[1].includes('--skip-download')); assert.equal(ran[1].at(-1), 'https://www.instagram.com/reel/abc/'); assert.equal(ran[1].at(-2), '--');
  assert.match(r.text, /Description:\nIngredients: noodles/); assert.match(r.text, /automatic captions\):\nboil the noodles/);
  const none = ytDlpReader({ bin: 'yt-dlp', run: async () => '{"title":"x"}', fetch: page('') });
  assert.equal((await fail(none(U('https://youtu.be/a')))).status, 422);
  const broken = ytDlpReader({ bin: 'yt-dlp', run: async () => { throw new Error('ERROR: login required'); } });
  assert.match((await fail(broken(U('https://youtu.be/a')))).message, /^yt-dlp could not read the video: /);
});

/* -------------------------------------------------------- pasted text */

test('importFromText: page source with recipe data is free; text goes to Claude; too little is refused', async () => {
  const free = await importFromText(ld({ '@type': 'Recipe', name: 'Toast', recipeIngredient: ['1 slice bread'], recipeInstructions: 'Toast it.' }), { llm: null, url: 'https://x.example/toast' });
  assert.equal(free.via, 'json-ld'); assert.equal(free.draft.source_url, 'https://x.example/toast');
  let input = null;
  const r = await importFromText('Stew\n2 lb beef\n3 carrots\nBrown the beef, add carrots, simmer two hours.', { llm: async (i) => { input = i; return model; } });
  assert.equal(r.via, 'claude-text'); assert.equal(r.draft.source_type, 'manual'); assert.equal(r.draft.source_url, null);
  assert.equal(input.kind, 'text'); assert.match(input.text, /2 lb beef/);
  const kept = await importFromText('Stew\n2 lb beef\n3 carrots\nBrown the beef, add carrots, simmer two hours.', { llm: async () => model, url: 'https://www.damndelicious.net/stew' });
  assert.equal(kept.draft.source_url, 'https://www.damndelicious.net/stew'); assert.equal(kept.draft.source_type, 'url');
  assert.equal((await fail(importFromText('2 eggs', { llm: async () => model }))).status, 422);
  assert.equal((await fail(importFromText('', { llm: null }))).status, 400);
  assert.match((await fail(importFromText('x'.repeat(80), { llm: null }))).message, /ANTHROPIC_API_KEY/);
  const notRecipe = await fail(importFromText('x '.repeat(60), { llm: async () => ({ ...model, is_recipe: false, reason: 'It is a poem.' }) }));
  assert.match(notRecipe.message, /in that text: It is a poem/);
});

/* --------------------------------------------------------- duplicates */

test('findDuplicates / suggestTitle: same source, same link, same name', () => {
  const rows = [
    { id: 1, title: 'Pancakes', source_url: null, n_ing: 0, n_steps: 0 },
    { id: 2, title: 'Chili', source_url: 'https://www.modernhoney.com/chili/', n_ing: 5, n_steps: 3 },
    { id: 3, title: 'Pancakes (2)', source_url: null, n_ing: 2, n_steps: 1 },
  ];
  const same = findDuplicates(rows, ' pancakes ', null);
  assert.deepEqual(same.map((d) => [d.id, d.kind, d.missing]), [[1, 'same', ['ingredients', 'steps']]], 'the no-link pair that used to collapse');
  assert.deepEqual(findDuplicates(rows, 'Pancakes', 'https://x.example/p').map((d) => [d.id, d.kind]), [[1, 'title']]);
  assert.deepEqual(findDuplicates(rows, 'Texas Chili', 'https://modernhoney.com/chili').map((d) => [d.id, d.kind]), [[2, 'link']]);
  assert.deepEqual(findDuplicates(rows, 'Chili', 'https://www.modernhoney.com/chili').map((d) => [d.id, d.kind]), [[2, 'same']]);
  assert.deepEqual(findDuplicates(rows, 'Chili', 'https://www.modernhoney.com/chili', 2), []);
  assert.equal(suggestTitle('Pancakes', rows.map((r) => r.title)), 'Pancakes (3)');
  assert.equal(suggestTitle('Chili', rows.map((r) => r.title)), 'Chili (2)');
  assert.match(duplicateReason(same[0]), /"Pancakes" from this source is already in Kitchen/);
});

/* -------------------------------------------------------------- routes */

async function app({ llm = null, fetch: fetchImpl, add } = {}) {
  const kitchen = new Kitchen({ dataDir: tmpDir('casa-kitchen-add-') });
  const f = Fastify();
  f.addHook('preHandler', async (req) => { req.principal = { user: 'devon', role: 'admin', device: 'test' }; });
  registerKitchenShare(f);
  registerKitchenRoutes(f, { kitchen, audit: { log: () => {} }, surfaceAllowed: () => true, llm: () => llm, fetch: fetchImpl, add });
  await f.ready();
  const call = async (method, url, body) => {
    const r = await f.inject({ method, url, payload: body });
    return { status: r.statusCode, body: r.headers['content-type']?.includes('json') ? r.json() : r.payload, headers: r.headers };
  };
  return { f, kitchen, call };
}
const K = '/api/v1/kitchen';

test('routes: a refused link says every reason and offers the manual ways in', async () => {
  const { call } = await app({ llm: async () => model, fetch: page('no', { status: 403 }) });
  const r = await call('POST', `${K}/import/url`, { url: 'https://www.tastesbetterfromscratch.com/lasagna/' });
  assert.equal(r.status, 502);
  assert.match(r.body.error, /403/);
  assert.deepEqual(r.body.attempts.map((a) => a.step), ['page', 'browser']);
  assert.deepEqual(r.body.manual, ['text', 'photo']);
  const ok = await (await app({ llm: async () => model, fetch: page('no', { status: 403 }), add: { browser: async (u) => ({ html: longText, finalUrl: u.toString() }) } })).call('POST', `${K}/import/url`, { url: 'https://www.tastesbetterfromscratch.com/lasagna/' });
  assert.equal(ok.status, 200); assert.equal(ok.body.via, 'claude-browser'); assert.deepEqual(ok.body.duplicates, []);
});

test('routes: pasted text, photo with its link, duplicates reported with the draft', async () => {
  const { call, f } = await app({ llm: async () => model });
  await call('POST', `${K}/recipes`, { title: 'Stew', ingredients: ['1 lb beef'] });
  const t = await call('POST', `${K}/import/text`, { text: 'Stew. 2 lb beef, 3 carrots. Brown the beef and simmer it.', url: 'https://www.modernhoney.com/stew' });
  assert.equal(t.status, 200); assert.equal(t.body.via, 'claude-text');
  assert.equal(t.body.draft.source_url, 'https://www.modernhoney.com/stew');
  assert.deepEqual(t.body.duplicates.map((d) => [d.kind, d.missing]), [['title', ['steps']]]);
  assert.equal(t.body.suggested_title, 'Stew (2)');
  const sharp = (await import('sharp')).default;
  const jpg = await sharp({ create: { width: 20, height: 20, channels: 3, background: '#a33' } }).jpeg().toBuffer();
  const ph = await f.inject({ method: 'POST', url: `${K}/import/photo?url=${encodeURIComponent('https://www.modernhoney.com/stew')}`, payload: jpg, headers: { 'content-type': 'image/jpeg' } });
  assert.equal(ph.statusCode, 200);
  assert.equal(ph.json().draft.source_url, 'https://www.modernhoney.com/stew'); assert.equal(ph.json().draft.source_type, 'url');
  const bad = await f.inject({ method: 'POST', url: `${K}/import/photo?url=javascript:alert(1)`, payload: jpg, headers: { 'content-type': 'image/jpeg' } });
  assert.equal(bad.json().draft.source_url, null, 'only a web address is kept');
});

test('routes: saving asks before repeating a recipe; "allow" saves as before', async () => {
  const { call } = await app();
  assert.equal((await call('POST', `${K}/recipes`, { title: 'Pancakes', ingredients: ['2 eggs'], on_duplicate: 'ask' })).status, 201);
  const again = await call('POST', `${K}/recipes`, { title: 'pancakes', ingredients: ['2 eggs'], on_duplicate: 'ask' });
  assert.equal(again.status, 409);
  assert.match(again.body.error, /already in Kitchen/);
  assert.equal(again.body.suggested_title, 'pancakes (2)', 'the title as typed, numbered');
  assert.deepEqual(again.body.duplicates.map((d) => [d.kind, d.missing]), [['same', ['steps']]]);
  const suffixed = await call('POST', `${K}/recipes`, { title: again.body.suggested_title, ingredients: ['2 eggs'], on_duplicate: 'ask' });
  assert.equal(suffixed.status, 201);
  assert.equal((await call('POST', `${K}/recipes`, { title: 'Pancakes', ingredients: ['2 eggs'], on_duplicate: 'allow' })).status, 201);
  assert.equal((await call('POST', `${K}/recipes`, { title: 'Pancakes', ingredients: ['2 eggs'] })).status, 201, 'no flag: unchanged behaviour');
  assert.equal((await call('GET', `${K}/recipes`)).body.recipes.length, 4);
});

test('routes: fill only what an existing recipe is missing; a "needs recipe" one is unflagged', async () => {
  const { call } = await app();
  const r = (await call('POST', `${K}/recipes`, { title: 'Grandma stew', tags: ['needs recipe'], notes: 'Needs a recipe: ask Grandma\n\nkeep warm', ingredients: [] })).body.recipe;
  const draft = { title: 'Stew', servings: 6, ingredients: [{ raw: '2 lb beef' }], steps: ['Brown it.'], source_url: 'https://x.example/stew', description: 'Hearty.' };
  const f1 = await call('POST', `${K}/recipes/${r.id}/fill`, { draft });
  assert.equal(f1.status, 200);
  assert.deepEqual(f1.body.filled.sort(), ['ingredients', 'steps']);
  const got = f1.body.recipe;
  assert.equal(got.title, 'Grandma stew', 'its own title stays');
  assert.equal(got.servings, 6); assert.equal(got.description, 'Hearty.'); assert.equal(got.source_url, 'https://x.example/stew');
  assert.deepEqual(got.ingredients.map((i) => i.name), ['beef']);
  assert.ok(!got.tags.includes('needs recipe'));
  assert.equal(got.notes, 'keep warm');
  const f2 = await call('POST', `${K}/recipes/${r.id}/fill`, { draft: { ...draft, ingredients: [{ raw: '9 lb pork' }], steps: ['Other.'], description: 'Other.' } });
  assert.equal(f2.status, 409, 'nothing it already has is replaced');
  assert.equal((await call('GET', `${K}/recipes/${r.id}`)).body.recipe.ingredients[0].name, 'beef');
  assert.equal((await call('POST', `${K}/recipes/999/fill`, { draft })).status, 404);
  assert.equal((await call('POST', `${K}/recipes/${r.id}/fill`, {})).status, 400);
});

test('share: GET and POST /share/kitchen redirect to the Add page; nothing is stored', async () => {
  const { call, f } = await app();
  const g = await call('GET', `/share/kitchen?url=${encodeURIComponent('https://x.example/A?b=1')}&title=Chili`);
  assert.equal(g.status, 303);
  assert.equal(g.headers.location, '/#kitchen/add?url=https%3A%2F%2Fx.example%2FA%3Fb%3D1&title=Chili');
  const form = new URLSearchParams({ text: 'Look at this https://x.example/B', title: '' }).toString();
  const u = await f.inject({ method: 'POST', url: '/share/kitchen', payload: form, headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  assert.equal(u.statusCode, 303); assert.equal(u.headers.location, '/#kitchen/add?text=Look+at+this+https%3A%2F%2Fx.example%2FB');
  const b = 'XyZ';
  const mp = Buffer.from([
    `--${b}`, 'Content-Disposition: form-data; name="url"', '', 'https://x.example/C',
    `--${b}`, 'Content-Disposition: form-data; name="photo"; filename="s.png"', 'Content-Type: image/png', '', '\x89PNG....',
    `--${b}--`, ''].join('\r\n'), 'latin1');
  const m = await f.inject({ method: 'POST', url: '/share/kitchen', payload: mp, headers: { 'content-type': `multipart/form-data; boundary=${b}` } });
  assert.equal(m.statusCode, 303);
  assert.equal(m.headers.location, '/#kitchen/add?url=https%3A%2F%2Fx.example%2FC&photo=lost', 'a picture that reached the server is reported, not dropped silently');
  assert.deepEqual(formFields(mp, `multipart/form-data; boundary=${b}`), { fields: { url: 'https://x.example/C' }, files: 1 });
  assert.equal(shareRedirect({}), '/#kitchen/add');
});

/* ---------------------------------------------------------------- web */

test('web: shared input picks the link wherever the share sheet put it', () => {
  assert.deepEqual(sharedInput({ url: 'https://x.example/a' }), { link: 'https://x.example/a', text: '' });
  assert.deepEqual(sharedInput({ text: 'Check this out! https://www.instagram.com/reel/AbC/?igsh=1).' }), { link: 'https://www.instagram.com/reel/AbC/?igsh=1', text: '' });
  assert.deepEqual(sharedInput({ title: 'https://x.example/t', text: '' }), { link: 'https://x.example/t', text: '' });
  const long = 'Ingredients: 2 cups flour, 1 egg. '.repeat(10);
  assert.deepEqual(sharedInput({ text: long }), { link: null, text: long.trim() });
  assert.equal(isLink(' https://x.example/a '), true); assert.equal(isLink('2 eggs https://x'), false);
  const [p, q] = splitRoute('kitchen/add?url=https%3A%2F%2Fx.example%2FCaseMatters&photo=1');
  assert.equal(p, 'kitchen/add'); assert.equal(q.get('url'), 'https://x.example/CaseMatters'); assert.equal(q.get('photo'), '1');
  assert.equal(splitRoute('kitchen')[0], 'kitchen');
});

test('web: wiring (Add button, route keeps case, manifest share target, sign-in keeps the link)', () => {
  const view = readFileSync(new URL('../web/assets/kitchen-view.js', import.meta.url), 'utf8');
  assert.match(view, /data-go="kitchen\/add"/);
  assert.match(view, /on_duplicate = onDup/);
  assert.match(view, /params\.get\('image'\)/, 'the CasaHub share extension\'s image=<id>');
  assert.match(view, /postMessage\(\{ type: 'sharedImage', id \}\)/);
  assert.match(view, /'casa:sharedimage'/);
  const appJs = readFileSync(new URL('../web/assets/app.js', import.meta.url), 'utf8');
  const routeKey = new Function(`${/const routeKey = [\s\S]*?;\n/.exec(appJs)[0]} return routeKey;`)();
  assert.equal(routeKey('Kitchen/add?url=https%3A%2F%2Fx.example%2FAbC'), 'kitchen/add?url=https%3A%2F%2Fx.example%2FAbC');
  assert.equal(routeKey('Kitchen/Shop'), 'kitchen/shop');
  const mf = JSON.parse(readFileSync(new URL('../web/app.webmanifest', import.meta.url), 'utf8'));
  assert.equal(mf.share_target.action, '/share/kitchen');
  assert.equal(mf.share_target.method, 'POST');
  assert.equal(mf.share_target.enctype, 'multipart/form-data');
  assert.deepEqual(mf.share_target.params.files.map((x) => x.name), ['photo']);
  const server = readFileSync(new URL('../src/server.ts', import.meta.url), 'utf8');
  const safe = new RegExp(/return (\/\^.*?\$\/)\.test\(s\)/.exec(server.slice(server.indexOf('function safeNext')))[1].slice(1, -1));
  assert.ok(safe.test('/#kitchen/add?url=https%3A%2F%2Fx.example%2Fa'));
  assert.ok(safe.test('/#kitchen/add?url=https://x.example/a'));
  assert.ok(!safe.test('//evil.example/'));
  assert.ok(!safe.test('https://evil.example/'));
});

test('share: registers beside an app-wide urlencoded parser (the demo sign-in) without crashing', async () => {
  const f = Fastify();
  f.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_req, body, done) => done(null, body));
  registerKitchenShare(f);
  const r = await f.inject({ method: 'POST', url: '/share/kitchen', payload: 'title=Chili', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  assert.equal(r.statusCode, 303);
  await f.close();
});
