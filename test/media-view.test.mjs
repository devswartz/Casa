/*
 * The Media tab and Audiobooks, the pure halves (web/assets/media-view.js,
 * web/assets/books-view.js). What is worth a test: Audiobooks is the default
 * section; every thumbnail has a fixed-shape box with a placeholder under a
 * lazy picture; the wire format from docs/books-api.md normalises the way the
 * screens expect; book time maps to the right file and chapter; an error is
 * drawn with its reason and never as an empty shelf.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { artHtml, pickSection, sectionOf, switcherHtml } from '../web/assets/media-view.js';
import {
  chapterAt, chapterMarks, clampSpeed, detailHtml, editionBook, editionsHtml, errorHtml, filterSort, gridHtml, hm, homeHtml, miniHtml,
  nextChapterTarget, normBook, normDetail, normSession, playerHtml, prevChapterTarget, resumeCard, serverSort,
  sleepText, speedLabel, trackAt,
} from '../web/assets/books-view.js';
import { posterCard, requestsHtml } from '../web/assets/movies-view.js';

const wire = (o = {}) => ({ id: 'li_1', title: 'Golden Son', subtitle: null, author: 'Pierce Brown', narrator: 'Tim Gerard Reynolds',
  series: { name: 'Red Rising Saga', sequence: '2' }, duration_sec: 66000, cover_url: '/api/v1/s/books/img/li_1/320?exp=1&sig=2',
  added_at: 1764000000000, progress: { position_sec: 33000, finished: false, fraction: 0.5 }, ...o });

test('Audiobooks is the default section; only a known remembered value changes it', () => {
  assert.equal(pickSection(null), 'books');
  assert.equal(pickSection(''), 'books');
  assert.equal(pickSection('nonsense'), 'books');
  assert.equal(pickSection('movies'), 'movies');
  assert.equal(pickSection('books'), 'books');
  assert.equal(sectionOf('movies/item/x'), 'movies');
  assert.equal(sectionOf('books'), 'books');
  assert.equal(sectionOf('home'), null);
  const sw = switcherHtml('books');
  assert.match(sw, /href="#books"[^>]*class="on"/);
  assert.match(sw, /Movies &amp; TV|Movies & TV/);
});

test('a thumbnail is a fixed box: placeholder under a lazy picture, placeholder alone without a URL', () => {
  const a = artHtml('/x.jpg', { shape: 'square', glyph: 'headphones', label: 'A <b>' });
  assert.match(a, /class="md-art square/);
  assert.match(a, /class="md-ph"/);
  assert.match(a, /loading="lazy"/);
  assert.match(a, /data-art="1"/);
  assert.match(a, /A &lt;b&gt;/);
  assert.doesNotMatch(artHtml('', { label: 'x' }), /<img/);
  // Movies cards carry the same placeholder + failure hook.
  const card = posterCard({ id: '1', type: 'Movie', name: 'Heat', images: { poster: '/api/v1/s/movies/img/1/Primary/t?exp=1&sig=2' } });
  assert.match(card, /md-ph/); assert.match(card, /data-art="1"/); assert.match(card, /loading="lazy"/);
  assert.doesNotMatch(posterCard({ id: '1', type: 'Movie', name: 'Heat', images: {} }), /<img/);
  assert.match(requestsHtml([{ id: 1, type: 'movie', tmdb_id: '5', title: 'T', poster: 'https://image.tmdb.org/t/p/w185/a.jpg', status: { state: 'requested', label: 'Requested' } }]), /rthumb[\s\S]*w185\/a\.jpg/);
});

test('normBook reads docs/books-api.md: fraction to percent, series with its number, cover URL untouched', () => {
  const b = normBook(wire());
  assert.equal(b.progress.pct, 50);
  assert.equal(b.progress.current_sec, 33000);
  assert.equal(b.series, 'Red Rising Saga #2');
  assert.equal(b.cover, '/api/v1/s/books/img/li_1/320?exp=1&sig=2');   // signed: never edited
  const blank = normBook(wire({ author: null, narrator: null, series: null, cover_url: null, progress: { position_sec: 0, finished: false, fraction: 0 } }));
  assert.equal(blank.author, ''); assert.equal(blank.cover, null); assert.equal(blank.progress.pct, 0);
  assert.equal(normBook(wire({ progress: { position_sec: 0, finished: true, fraction: 1 } })).progress.finished, true);
});

test('a session lays files end to end, and book time maps to the right file and chapter', () => {
  const s = normSession({ session_id: 's1', position_sec: 25, duration_sec: 60,
    tracks: [0, 1, 2].map((n) => ({ index: n + 1, title: `t${n}`, start_sec: n * 20, duration_sec: 20, url: `/a/t${n}.mp3`, mime: 'audio/mpeg' })),
    chapters: [{ index: 0, title: 'One', start_sec: 0, end_sec: 20 }, { index: 1, title: 'Two', start_sec: 20, end_sec: 40 }, { index: 2, title: 'Three', start_sec: 40, end_sec: 60 }] });
  assert.equal(s.session_id, 's1'); assert.equal(s.current_sec, 25);
  assert.deepEqual(s.tracks.map((t) => t.offset_sec), [0, 20, 40]);
  assert.equal(trackAt(s.tracks, 0), 0); assert.equal(trackAt(s.tracks, 25), 1); assert.equal(trackAt(s.tracks, 59.9), 2); assert.equal(trackAt(s.tracks, 999), 2);
  assert.equal(chapterAt(s.chapters, 39), 1); assert.equal(chapterAt([], 5), -1);
  // previous: this chapter's start, or the one before when already at the start
  assert.equal(prevChapterTarget(s.chapters, 30), 20);
  assert.equal(prevChapterTarget(s.chapters, 21), 0);
  assert.equal(prevChapterTarget(s.chapters, 1), 0);
  assert.equal(nextChapterTarget(s.chapters, 25), 40);
  assert.equal(nextChapterTarget(s.chapters, 45), null);
  assert.deepEqual(chapterMarks(s.chapters, 60).map((p) => Math.round(p)), [33, 67]);
});

test('speed is clamped to 0.75–2x, and a stored nonsense value means 1x', () => {
  assert.equal(clampSpeed('1.5'), 1.5); assert.equal(clampSpeed('3'), 1); assert.equal(clampSpeed(null), 1); assert.equal(clampSpeed('0.75'), 0.75);
  assert.equal(speedLabel(1), '1×'); assert.equal(speedLabel(1.25), '1.25×'); assert.equal(speedLabel(1.5), '1.5×');
  assert.equal(sleepText({ mode: 'min', until: 1000 + 125000 }, 1000), '2:05');
  assert.equal(sleepText({ mode: 'chapter' }), 'End of chapter');
  assert.equal(hm(18720), '5h 12m'); assert.equal(hm(40), '1m'); assert.equal(hm(0), '');
});

test('search and sort on the client; the server orders recent', () => {
  const books = [wire({ id: 'a', title: 'B', author: 'Zed' }), wire({ id: 'b', title: 'A', author: 'Yan', narrator: 'Jim Dale', duration_sec: 9 })].map(normBook);
  assert.deepEqual(filterSort(books, 'jim dale').map((b) => b.id), ['b']);
  assert.deepEqual(filterSort(books, 'red rising').length, 2);   // series is searched
  assert.deepEqual(filterSort(books, '', 'title').map((b) => b.id), ['b', 'a']);
  assert.deepEqual(filterSort(books, '', 'recent').map((b) => b.id), ['a', 'b']);   // untouched
  assert.equal(serverSort('duration'), 'title'); assert.equal(serverSort('recent'), 'recent');
  assert.match(gridHtml([], 'xyz'), /No audiobook matches “xyz”/);
});

test('home: big resume cards with a bar and a play button; series; an empty library says so', () => {
  const b = normBook(wire());
  const h = homeHtml({ continuing: [b], recent: [b], series: [{ name: 'Red Rising Saga', books: [b, b], cover_url: null }] });
  assert.match(h, /Continue listening/); assert.match(h, /Recently added/); assert.match(h, /Series/);
  assert.match(resumeCard(b), /data-playbook="li_1"/);
  assert.match(resumeCard(b), /--p:50\.0%/);
  assert.match(h, /#books\/series\/Red%20Rising%20Saga/);
  assert.match(homeHtml({ continuing: [], recent: [], series: [] }), /no audiobooks for you yet/);
});

test('detail: resume from the server position, narrator, chapter list with the current one marked', () => {
  const d = normDetail({ ...wire(), cover_url: '/api/v1/s/books/img/li_1/800?exp=1&sig=2', description: 'Long <i>text</i>',
    chapters: [{ index: 0, title: 'One', start_sec: 0, end_sec: 30000 }, { index: 1, title: 'Two', start_sec: 30000, end_sec: 66000 }], tracks: [] });
  const h = detailHtml(d);
  assert.match(h, /Resume 9:10:00/); assert.match(h, /Narrated by Tim Gerard Reynolds/);
  assert.match(h, /Long &lt;i&gt;text&lt;\/i&gt;/);
  assert.match(h, /data-chapter="1" class="on"/);
  assert.match(detailHtml(d, { id: 'li_1', sec: 10 }), /Now playing/);
  assert.match(detailHtml(d, { id: 'li_1', sec: 10 }), /data-chapter="0" class="on"/);
});

test('the player has every control Devon asked for, and the mini bar opens it', () => {
  const b = normBook(wire());
  const p = playerHtml(b, [{ title: 'One', start_sec: 0, end_sec: 10 }, { title: 'Two', start_sec: 10, end_sec: 20 }], 20);
  for (const k of ['toggle', 'back', 'fwd', 'prevch', 'nextch', 'speed', 'sleep', 'chapters', 'collapse']) assert.match(p, new RegExp(`data-p="${k}"`), k);
  assert.match(p, /type="range"/); assert.match(p, /bkp-marks"><i style="left:50\.000%"/);
  assert.match(miniHtml(b), /data-m="open"/); assert.match(miniHtml(b), /data-m="toggle"/);
});

test('errors name Audiobookshelf and carry the reason; never an empty shelf', () => {
  const h = errorHtml({ error: 'not_configured', service: 'audiobookshelf', reason: 'no Audiobookshelf key for vida' });
  assert.match(h, /Audiobookshelf problem/); assert.match(h, /no Audiobookshelf key for vida/); assert.match(h, /role="alert"/);
  assert.doesNotMatch(h, /mv-empty/);
});

test('wiring: Media is a tab, #media opens the remembered section, the build stamps the new files', () => {
  const app = readFileSync(new URL('../web/assets/app.js', import.meta.url), 'utf8');
  assert.match(app, /if \(String\(route\)\.split\('\/'\)\[0\] === 'media'\) \{ route = mediaSection\(\)/);
  assert.match(app, /BOOKS\.show\(route\)/);
  assert.doesNotMatch(app, /\['movies', 'Movies & TV', 'movie', 'media', 'Library/, 'the More card is gone');
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  assert.match(html, /id="view-books"/); assert.match(html, /media\.css\?v=/);
  for (const f of ['books-tab.js', 'books-view.js', 'books-player.js', 'media-view.js']) {
    const src = readFileSync(new URL(`../web/assets/${f}`, import.meta.url), 'utf8');
    for (const m of src.matchAll(/from '(\.\/[^']+)'/g)) assert.match(m[1], /\?v=\d+$/, `${f} imports ${m[1]} without ?v=`);
  }
});

// ---------------------------------------------------------------- editions ---

const eds = [
  { id: 'a', label: 'Jim Dale', narrator: 'Jim Dale', library: 'Audiobooks', duration_sec: 1000, last_played: 0, progress: { position_sec: 0, finished: false, fraction: 0 } },
  { id: 'b', label: 'Stephen Fry', narrator: 'Stephen Fry', library: 'HP (Fry)', duration_sec: 2000, last_played: 5, progress: { position_sec: 500, finished: false, fraction: 0.25 } },
  { id: 'c', label: 'Full Cast', narrator: 'Hugh Laurie, Full Cast', library: 'HP (Cast)', duration_sec: 3000, last_played: 0, progress: { position_sec: 0, finished: true, fraction: 1 } },
];

test('editions: chips are labelled by narrator, mark the current one, and never touch the title', () => {
  const b = normBook(wire({ id: 'b', title: "Harry Potter and the Sorcerer's Stone", editions: eds }));
  const chips = editionsHtml(b);
  assert.match(chips, /Jim Dale/); assert.match(chips, /Stephen Fry/); assert.match(chips, /Full Cast/);
  assert.match(chips, /data-edition="b" class="bk-ed on" aria-pressed="true"/);
  assert.match(chips, /25%/);
  const page = detailHtml({ ...normDetail(wire({ id: 'b', editions: eds })), }, null);
  assert.match(page, /<h2>Golden Son<\/h2>/);          // title carries no narrator
  assert.match(page, /bk-eds/);
  assert.match(playerHtml(b, [], 100), /data-edition="a"/);
});

test('editions: one edition draws no switcher; a book without the field still normalises', () => {
  assert.equal(editionsHtml(normBook(wire({ editions: [eds[0]] }))), '');
  assert.deepEqual(normBook(wire()).editions, []);
  assert.equal(editionsHtml(normBook(wire())), '');
});

test('editions: switching keeps the title and cover, takes the edition\'s id, length and own progress', () => {
  const b = normBook(wire({ id: 'a', title: 'Same Title', editions: eds }));
  const e = normBook(wire({ editions: eds })).editions[1];
  const sw = editionBook(b, e);
  assert.equal(sw.id, 'b'); assert.equal(sw.title, 'Same Title'); assert.equal(sw.cover, b.cover);
  assert.equal(sw.duration_sec, 2000); assert.equal(sw.progress.current_sec, 500);
  assert.deepEqual(sw.chapters, []);
});

test('the book page and player offer Mark finished; undo, busy and failure are drawn', () => {
  const d = normDetail({ ...wire(), chapters: [], tracks: [] });
  assert.match(detailHtml(d), /data-finished="1"[^>]*>.*Mark finished/);
  const done = normDetail({ ...wire({ progress: { position_sec: 1, finished: true, fraction: 1 } }), chapters: [], tracks: [] });
  assert.match(detailHtml(done), /data-finished="0"[^>]*>.*Mark unfinished/);
  const busy = detailHtml(d, null, { id: d.id, busy: true });
  assert.match(busy, /data-finished="1" disabled/); assert.match(busy, /data-playbook="li_1" disabled/);
  const failed = detailHtml(d, null, { id: d.id, error: { service: 'audiobookshelf', reason: 'Audiobookshelf is unreachable (x)' } });
  assert.match(failed, /role="alert"/); assert.match(failed, /unreachable/);
  assert.doesNotMatch(detailHtml(d, null, { id: 'other', error: { reason: 'nope' } }), /role="alert"/);
  assert.match(playerHtml(normBook(wire()), [], 10), /data-p="finish"/);
});
