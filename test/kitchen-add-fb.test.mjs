// Kitchen → Add recipe, two field bugs (2026-12-18):
//  1. A Facebook reel share link (/share/v/…) failed: Facebook answers 400 without
//     the browser's Sec-Fetch headers, then a JavaScript "Redirecting..." page; the
//     reel itself shows only a title. Fixtures are trimmed copies of what Facebook
//     really served (test/fixtures/kitchen/fb-*.html). No network here.
//  2. Pasted recipe text sat on "Reading the text…" for minutes although the server
//     answered in 6 s: a second `function editHtml` (the shopping item editor) hoisted
//     over the recipe editor, so drawing the draft threw and the spinner stayed. The
//     page is driven below through a small fake DOM, plus deadlines; the submit button is the retry.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import {
  socialKind, metaSocialReader, importLink, importFromText, ImportFailed, withDeadline,
  facebookRedirectTarget, facebookTitle, facebookJsonCaption, canonicalFacebookUrl, facebookVideoId, fetchFacebookPage,
} from '../dist/kitchen-add.js';
import { createKitchen, ADD_DEADLINE_S } from '../web/assets/kitchen-view.js';

const fx = (n) => readFileSync(new URL(`./fixtures/kitchen/${n}`, import.meta.url), 'utf8');
const U = (s) => new URL(s);
const fail = (p) => p.then(() => { throw new Error('expected a failure'); }, (e) => e);
const SHARE = 'https://www.facebook.com/share/v/1AafnNYiwi/?mibextid=wwXIfr';
const html = (body, status = 200) => new Response(body, { status, headers: { 'content-type': 'text/html; charset=utf-8' } });

/** Facebook as this box saw it: 400 without Sec-Fetch-Site, a redirect page for the share link, then the reel. */
function fakeFacebook(reel) {
  const seen = [];
  const f = async (url, init = {}) => {
    const h = new Headers(init.headers);
    seen.push({ url: String(url), site: h.get('sec-fetch-site'), mode: h.get('sec-fetch-mode') });
    if (h.get('sec-fetch-site') !== 'none') return html(fx('fb-share-redirect.html').replace(/<body>.*/, '<body>Sorry, something went wrong.</body></html>'), 400);
    if (String(url).includes('/share/v/')) return html(fx('fb-share-redirect.html'));
    if (String(url).includes('/reel/1043821601377341/')) return html(fx(reel));
    return html('not found', 404);
  };
  return { f, seen };
}

const cheesecakeModel = {
  is_recipe: true, reason: '', title: 'Cheesecake', description: null, servings: null, yield_text: null, prep_min: null, cook_min: null, total_min: null, tags: ['dessert', 'cheesecake'],
  ingredients: ['8 eggs', '1 yolk', '1 TBS vanilla paste', '2 pounds cream cheese', '8 ounces mascarpone', '1 1/2 cups sugar', '2 tsp sea salt', '2 cups heavy cream', '3 TBS corn starch'].map((text) => ({ text, group: null })),
  steps: ['Whip cheeses.', 'Add sugar 1/4 at a time, whip until creamy.', 'Add salt.', 'Add eggs one at a time.', 'Scrape down.', 'Add vanilla, cream and corn starch.',
    'Line a springform pan with parchment, sides higher than the pan.', 'Strain through a fine mesh into the pan, tap out the bubbles.',
    'Bake at 450F for 12 min, rotate 180 degrees, 12 min more.', 'Reduce to 325F for 25 min. The top should look burned.', 'Refrigerate overnight.'].map((text) => ({ text, group: null })),
  notes: null,
};

/* ------------------------------------------------------------ Facebook */

test('facebook helpers: share/fb.watch hosts, redirect target, title, JSON caption, canonical reel', () => {
  assert.equal(socialKind(U(SHARE)), 'facebook');
  assert.equal(socialKind(U('https://fb.watch/abc123/')), 'facebook');
  assert.equal(socialKind(U('https://m.facebook.com/reel/1/')), 'facebook');
  const target = facebookRedirectTarget(fx('fb-share-redirect.html'), SHARE);
  assert.match(target, /^https:\/\/www\.facebook\.com\/reel\/1043821601377341\/\?fs=e&s=TIeQ9V/);
  assert.equal(facebookRedirectTarget('<meta http-equiv="refresh" content="0;url=https://evil.example/x">', SHARE), null, 'only Facebook hosts are followed');
  assert.equal(facebookRedirectTarget(fx('fb-reel-title-only.html'), SHARE), null, 'a real page is not a redirect');
  assert.equal(canonicalFacebookUrl(U(target)), 'https://www.facebook.com/reel/1043821601377341/');
  assert.equal(facebookVideoId(U('https://www.facebook.com/thejoshuaweissman/videos/making-the-creamiest-cheesecake-ever-/1043821601377341/')), '1043821601377341');
  assert.equal(facebookVideoId(U('https://www.facebook.com/watch/?v=1043821601377341')), '1043821601377341');
  assert.equal(canonicalFacebookUrl(U(SHARE)), SHARE, 'no id in a share link: kept as is');
  assert.equal(facebookTitle('11M views · 227K reactions | Making The Creamiest Cheesecake Ever 🤤 | Joshua Weissman'), 'Making The Creamiest Cheesecake Ever 🤤');
  assert.equal(facebookTitle('Just a title'), 'Just a title');
  assert.match(facebookJsonCaption(fx('fb-reel-caption.html'), 'Weeknight garlic noodles'), /^Weeknight garlic noodles 🍜\n\n8 oz noodles\n4 cloves garlic/);
  assert.equal(facebookJsonCaption(fx('fb-reel-title-only.html'), 'Making The Creamiest Cheesecake Ever 🤤'), null, 'a recommended reel\'s caption is never taken for this one');
  assert.match(facebookJsonCaption(fx('fb-reel-title-only.html'), 'The Crunchiest Air Fryer French Fries Ever! 🔥'), /2 potatoes/);
  assert.equal(facebookJsonCaption(fx('fb-reel-caption.html'), null), null, 'no anchor: nothing is taken');
});

test('fetchFacebookPage: browser navigation headers, the JavaScript redirect followed to the reel', async () => {
  const { f, seen } = fakeFacebook('fb-reel-title-only.html');
  const page = await fetchFacebookPage(U(SHARE), f);
  assert.match(page.finalUrl, /\/reel\/1043821601377341\//);
  assert.equal(seen.length, 2);
  assert.ok(seen.every((s) => s.site === 'none' && s.mode === 'navigate'));
  // A redirect loop ends with a reason, not a hang.
  const loop = async () => html(fx('fb-share-redirect.html'));
  assert.match((await fail(fetchFacebookPage(U(SHARE), loop))).message, /kept redirecting/);
});

test('the real reel (title only): a plain-language error that says to paste the caption; never an invented recipe', async () => {
  const { f } = fakeFacebook('fb-reel-title-only.html');
  let asked = 0;
  const e = await fail(importLink(SHARE, { llm: async () => { asked++; return cheesecakeModel; }, fetch: f }));
  assert.ok(e instanceof ImportFailed);
  assert.equal(e.status, 422);
  assert.match(e.message, /only a short caption for this post \("Making The Creamiest Cheesecake Ever 🤤"\), not a recipe/);
  assert.doesNotMatch(e.message, /French Fries/, 'another reel on the page is not this post');
  assert.match(e.message, /copy its caption .* and paste that text here instead/);
  assert.equal(asked, 0, 'Claude is never asked to make a recipe out of a title');
  assert.deepEqual(e.attempts.map((a) => a.step), ['post', 'video']);
  assert.match(e.attempts[1].error, /CASA_KITCHEN_YTDLP/);
});

test('a reel whose caption holds the recipe: read from the embedded JSON, kept under its canonical link', async () => {
  const fb = async (url, init) => (String(url).includes('/reel/') ? html(fx('fb-reel-caption.html')) : fakeFacebook('fb-reel-caption.html').f(url, init));
  let input = null;
  const r = await importLink(SHARE, { llm: async (i) => { input = i; return { ...cheesecakeModel, title: 'Garlic noodles' }; }, fetch: fb });
  assert.equal(r.via, 'claude-post');
  assert.match(input.text, /Facebook post caption:\n\n[\s\S]*8 oz noodles/);
  assert.equal(input.url, 'https://www.facebook.com/reel/1043821601377341/');
  assert.equal(r.draft.source_url, 'https://www.facebook.com/reel/1043821601377341/');
  assert.equal(r.draft.image_url, 'https://scontent.example.fbcdn.net/v/noodles.jpg');
});

test('Facebook login wall and a 400 are reported plainly; yt-dlp is tried when set up', async () => {
  const wall = metaSocialReader(async () => html(fx('fb-login.html')));
  const e = await fail(wall(U('https://www.facebook.com/reel/1/')));
  assert.equal(e.status, 422); assert.match(e.message, /asked for a login.*paste that text here instead/);
  const refused = metaSocialReader(async () => html('x', 400));
  assert.match((await fail(refused(U(SHARE)))).message, /Facebook did not show the post \(it answered 400\)/);
  const { f } = fakeFacebook('fb-reel-title-only.html');
  const video = async () => ({ text: 'Description:\nCheesecake\n\nSpoken in the video (automatic captions):\n2 pounds cream cheese, 8 eggs, bake at 450', title: 'Cheesecake', image_url: null });
  const r = await importLink(SHARE, { llm: async () => cheesecakeModel, fetch: f, video });
  assert.equal(r.via, 'claude-video');
  assert.equal(r.attempts[0].step, 'post');
});

test('paste path: the caption text Devon copies is read (link kept, canonical reel)', async () => {
  let input = null;
  const r = await importFromText(fx('cheesecake.txt'), { llm: async (i) => { input = i; return cheesecakeModel; }, url: 'https://www.facebook.com/reel/1043821601377341/?fs=e&s=TIeQ9V&mibextid=wwXIfr' });
  assert.equal(r.via, 'claude-text');
  assert.match(input.text, /2 pounds cream cheese/); assert.match(input.text, /Refrigerate overnight/);
  assert.equal(r.draft.source_url, 'https://www.facebook.com/reel/1043821601377341/');
  assert.equal(r.draft.ingredients.length, 9); assert.equal(r.draft.steps.length, 11);
  // A caption that is only a title is refused, not turned into a recipe.
  assert.equal((await fail(importFromText('Making The Creamiest Cheesecake Ever 🤤', { llm: async () => cheesecakeModel }))).status, 422);
});

/* ------------------------------------------------------------ deadlines */

test('withDeadline: a Claude read that hangs ends with a 504 in plain words', async () => {
  const hang = () => new Promise(() => {});
  const e = await fail(withDeadline(hang, 30)({ kind: 'text', text: 'x', url: null }));
  assert.equal(e.status, 504); assert.match(e.message, /took longer than 0 seconds.*Try again/);
  const t = await fail(importFromText(fx('cheesecake.txt'), { llm: hang, llmTimeoutMs: 30 }));
  assert.equal(t.status, 504);
  assert.equal(await withDeadline(async () => 'ok', 1000)({}), 'ok');
});

/* ------------------------------------------------------- the page itself */

function fakePage(api) {
  globalThis.document ??= { activeElement: null, hidden: false };
  const on = {};
  const host = { innerHTML: '', querySelector: () => null, addEventListener: (t, f) => { on[t] = f; }, scrollTo() {} };
  let k;
  k = createKitchen({ host: () => host, api, go: (r) => k.show(r) });
  k.show('kitchen/add');
  const submitText = (value) => on.submit({ target: { matches: (s) => s === '[data-add-in]', input: { value } }, preventDefault() {} });
  const click = (sel) => on.click({ target: { closest: (s) => (s === sel ? {} : null) } });
  return { host, submitText, click };
}
const ok = (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

test('page: pasted text that the server reads opens the editor (it used to stay on "Reading the text…")', async () => {
  const draft = (await importFromText(fx('cheesecake.txt'), { llm: async () => cheesecakeModel })).draft;
  const calls = [];
  const p = fakePage(async (path, opts) => { calls.push([path, JSON.parse(opts.body).text.slice(0, 11)]); return ok({ draft, via: 'claude-text', warnings: ['Read by Claude from the pasted text: check the quantities before saving.'], attempts: [], duplicates: [] }); });
  await p.submitText(fx('cheesecake.txt'));
  assert.deepEqual(calls, [['/api/v1/kitchen/import/text', 'Ingredients']]);
  assert.doesNotMatch(p.host.innerHTML, /Reading/);
  assert.match(p.host.innerHTML, /Save recipe/);
  assert.match(p.host.innerHTML, /2 pounds cream cheese/);
  assert.match(p.host.innerHTML, /Refrigerate overnight/);
});

test('page: a request past its deadline stops with the reason, keeps the text, and the same button tries again', async () => {
  const saved = ADD_DEADLINE_S.text;
  ADD_DEADLINE_S.text = 0.05;
  try {
    let n = 0;
    const draft = (await importFromText(fx('cheesecake.txt'), { llm: async () => cheesecakeModel })).draft;
    const p = fakePage((path, opts) => (++n === 1
      ? new Promise((_, rej) => opts.signal.addEventListener('abort', () => rej(new DOMException('aborted', 'AbortError'))))
      : Promise.resolve(ok({ draft, via: 'claude-text', warnings: [], attempts: [], duplicates: [] }))));
    await p.submitText(fx('cheesecake.txt'));
    assert.match(p.host.innerHTML, /took longer than 0.05 seconds, so casa stopped waiting/);
    assert.match(p.host.innerHTML, /<textarea[^>]*>[^<]*2 pounds cream cheese/, 'nothing typed is lost');
    assert.doesNotMatch(p.host.innerHTML, /Reading the text…/);
    await p.submitText(fx('cheesecake.txt'));
    assert.equal(n, 2);
    assert.match(p.host.innerHTML, /Save recipe/);
  } finally { ADD_DEADLINE_S.text = saved; }
});

test('page: a failure shows why, keeps the text and offers to fill it in by hand', async () => {
  const p = fakePage(async () => new Response(JSON.stringify({ error: 'Claude could not read the recipe: the Anthropic API timed out.' }), { status: 502 }));
  await p.submitText(fx('cheesecake.txt'));
  assert.match(p.host.innerHTML, /the Anthropic API timed out/); assert.match(p.host.innerHTML, /data-add-self/); assert.match(p.host.innerHTML, /type="submit" class="kbtn pri">Read recipe/);
  const q = fakePage(async () => new Response(JSON.stringify({ error: 'That is too little text to hold a recipe.' }), { status: 422 }));
  await q.submitText('2 eggs and some words, not enough');
  assert.match(q.host.innerHTML, /too little text/); assert.match(q.host.innerHTML, /2 eggs and some words, not enough<\/textarea>/);
  await q.click('[data-add-self]');
  assert.match(q.host.innerHTML, /Save recipe/); assert.match(q.host.innerHTML, /2 eggs and some words, not enough/, 'the editor starts with what was typed');
  await q.click('[data-cancel]');
  assert.match(q.host.innerHTML, /data-add-in/); assert.match(q.host.innerHTML, /2 eggs and some words, not enough<\/textarea>/, 'Cancel comes back to it');
});

test('web assets: no file declares the same function twice at one level (a later one silently replaces the first)', () => {
  const dir = new URL('../web/assets/', import.meta.url);
  const dupes = [];
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.js'))) {
    const seen = new Set();
    for (const m of readFileSync(new URL(f, dir), 'utf8').matchAll(/^(\s*)(?:async\s+)?function\*?\s*([A-Za-z_$][\w$]*)\s*\(/gm)) {
      const key = `${m[1].length}:${m[2]}`;
      if (seen.has(key)) dupes.push(`${f}: ${m[2]}`); else seen.add(key);
    }
  }
  assert.deepEqual(dupes, []);
});
