// A fake Audiobookshelf-through-casa (docs/books-api.md) for rendering the Media
// tab. Plugs into tools/movies-render/mock.mjs as its `extra` handler. Covers
// are generated SVGs; one book has no cover and one has a cover that 404s, so
// the placeholder can be judged. Audio is /tmp/bk-media (t0..t2.mp3, 20 s each,
// and whole.mp3, 60 s) from ffmpeg.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const sig = '?exp=9999999999&sig=x';
const BOOKS = [
  ['Harry Potter and the Chamber of Secrets', 'J.K. Rowling', 'Jim Dale', ['Harry Potter', '2']],
  ['Red Rising', 'Pierce Brown', 'Tim Gerard Reynolds', ['Red Rising Saga', '1']],
  ['Golden Son', 'Pierce Brown', 'Tim Gerard Reynolds', ['Red Rising Saga', '2']],
  ['Fourth Wing', 'Rebecca Yarros', 'Rebecca Soler', ['The Empyrean', '1']],
  ['Animal Farm', 'George Orwell', 'Ralph Cosham', null],
  ['The Lightning Thief', 'Rick Riordan', 'Jesse Bernstein', ['Percy Jackson and the Olympians', '1']],
  ['The Mark of Athena', 'Rick Riordan', 'Joshua Swanson', ['The Heroes of Olympus', '3']],
  ['Red Queen', 'Victoria Aveyard', 'Amanda Dolan', ['Red Queen', '1']],
  ['We Are All Guilty Here', 'Karin Slaughter', 'Kathleen Early', null],
  ['Harry Potter and the Prisoner of Azkaban', 'J.K. Rowling', 'Jim Dale', ['Harry Potter', '3']],
  ['Iron Flame', 'Rebecca Yarros', 'Rebecca Soler', ['The Empyrean', '2']],
  ['The Sea of Monsters', 'Rick Riordan', 'Jesse Bernstein', ['Percy Jackson and the Olympians', '2']],
];
const id = (i) => `li_${String(i).padStart(4, '0')}`;
const NO_COVER = 4, BROKEN_COVER = 8;
const cover = (i, w = 320) => (i === NO_COVER ? null : `/api/v1/s/books/img/${id(i)}/${w}${sig}`);
// Book 0 is mp3-per-chapter: three 20 s files. Book 1 is one 60 s file with four chapters. The rest pretend to be long.
const duration = (i) => (i <= 1 ? 60 : 30000 + i * 1371);
const chaptersOf = (i) => (i === 0 ? ['Chapter 1 - The Worst Birthday', 'Chapter 2 - Dobby’s Warning', 'Chapter 3 - The Burrow'].map((t, n) => ({ index: n, title: t, start_sec: n * 20, end_sec: n * 20 + 20 }))
  : i === 1 ? ['Part One: Slave', 'Gamma', 'The Carving', 'Part Two: Reborn'].map((t, n) => ({ index: n, title: t, start_sec: n * 15, end_sec: n * 15 + 15 }))
    : Array.from({ length: 24 }, (_, n) => ({ index: n, title: `Chapter ${n + 1}`, start_sec: (duration(i) / 24) * n, end_sec: (duration(i) / 24) * (n + 1) })));
const tracksOf = (i, person = 'devon') => (i === 0 ? [0, 1, 2].map((n) => ({ index: n + 1, title: `Chapter 0${n + 1}.mp3`, start_sec: n * 20, duration_sec: 20, url: `/api/v1/s/books/audio/${person}/${id(i)}/t${n}.mp3${sig}`, mime: 'audio/mpeg' }))
  : [{ index: 1, title: 'book.mp3', start_sec: 0, duration_sec: duration(i) <= 60 ? 60 : duration(i), url: `/api/v1/s/books/audio/${person}/${id(i)}/whole.mp3${sig}`, mime: 'audio/mpeg' }]);
const pal = (i) => (i * 53 + 20) % 360;
const coverSvg = (title, author, hue) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 300"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="hsl(${hue} 50% 40%)"/><stop offset="1" stop-color="hsl(${(hue + 40) % 360} 55% 15%)"/></linearGradient></defs><rect width="300" height="300" fill="url(#g)"/><text x="150" y="140" fill="#fff" font-family="Georgia,serif" font-size="22" font-weight="700" text-anchor="middle">${title.split(' ').slice(0, 3).join(' ').replace(/&/g, '&amp;')}</text><text x="150" y="190" fill="#fffc" font-family="sans-serif" font-size="15" text-anchor="middle">${author}</text></svg>`;

export function booksMock({ media = '/tmp/bk-media' } = {}) {
  const B = { syncs: [], closes: [], plays: [], fail: {}, progress: { [id(0)]: 25, [id(2)]: 12000, [id(5)]: 4000 }, finished: new Set([id(9)]) };
  const prog = (i) => {
    const p = B.progress[id(i)] || 0, fin = B.finished.has(id(i));
    return { position_sec: fin ? 0 : p, finished: fin, fraction: fin ? 1 : p / duration(i) };
  };
  const book = (i) => ({ id: id(i), title: BOOKS[i][0], subtitle: i === 0 ? 'Harry Potter, Book 2' : null, author: BOOKS[i][1], narrator: BOOKS[i][2],
    series: BOOKS[i][3] ? { name: BOOKS[i][3][0], sequence: BOOKS[i][3][1] } : null, duration_sec: duration(i), cover_url: cover(i), added_at: Date.UTC(2026, 10, 30) - i * 86400e3, progress: prog(i) });
  const detail = (i) => ({ ...book(i), cover_url: cover(i, 800),
    description: 'Harry Potter’s summer has included the worst birthday ever, doomy warnings from a house-elf called Dobby, and rescue from the Dursleys by his friend Ron Weasley in a magical flying car! Back at Hogwarts School of Witchcraft and Wizardry for his second year, Harry hears strange whispers echo through empty corridors, and then the attacks start.\n\nStudents are found as though turned to stone… Dobby’s sinister predictions seem to be coming true.',
    chapters: chaptersOf(i), tracks: tracksOf(i).map(({ url, mime, ...t }) => t) });
  const idx = (s) => BOOKS.findIndex((_, i) => id(i) === s);

  return { B, async handle({ req, res, u, p, B: body, json, err }) {
    if (p.startsWith('/api/v1/s/books/img/')) {
      const [, , , , , , bid] = p.split('/'); const i = idx(bid);
      if (i < 0 || i === BROKEN_COVER || B.fail.covers) { res.writeHead(404); res.end(); return true; }
      res.writeHead(200, { 'content-type': 'image/svg+xml' }); res.end(coverSvg(BOOKS[i][0], BOOKS[i][1], pal(i))); return true;
    }
    if (p.startsWith('/api/v1/s/books/audio/')) {
      if (B.fail.audio) { res.writeHead(403); res.end(); return true; }
      const f = p.split('/').at(-1);
      try {
        const d = await readFile(join(media, f));
        const rg = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
        if (rg) { const a = rg[1] ? +rg[1] : 0, b2 = rg[2] ? Math.min(+rg[2], d.length - 1) : d.length - 1;
          res.writeHead(206, { 'content-type': 'audio/mpeg', 'accept-ranges': 'bytes', 'content-range': `bytes ${a}-${b2}/${d.length}`, 'content-length': b2 - a + 1 }); res.end(d.subarray(a, b2 + 1)); return true; }
        res.writeHead(200, { 'content-type': 'audio/mpeg', 'accept-ranges': 'bytes', 'content-length': d.length }); res.end(d);
      } catch { res.writeHead(404); res.end(); }
      return true;
    }
    const m = p.match(/^\/api\/v1\/books\/(.*)$/);
    if (!m) return false;
    const r = m[1];
    if (B.fail.all) { err(res, 502, 'upstream_unreachable', 'audiobookshelf', 'Audiobookshelf at 192.168.12.150:13378 refused the connection (is the container running?).'); return true; }
    if (B.fail.nokey) { err(res, 403, 'not_configured', 'audiobookshelf', 'no Audiobookshelf key for devon'); return true; }
    if (r === 'status') { json(res, 200, { audiobookshelf: true, mapped: true, user: 'devon', library: { id: 'lib1', name: 'Audiobooks' } }); return true; }
    const all = BOOKS.map((_, i) => book(i));
    if (r === 'home') {
      const series = {};
      for (const b of all) if (b.series) (series[b.series.name] ||= []).push(b);
      json(res, 200, {
        continue_listening: all.filter((b) => b.progress.position_sec > 0 && !b.progress.finished),
        recent: all.slice(0, 8),
        series: Object.entries(series).filter(([, l]) => l.length > 1).map(([name, books]) => ({ name, books: books.sort((a, c) => a.series.sequence - c.series.sequence), cover_url: books[0].cover_url })),
      }); return true;
    }
    if (r === 'items') {
      const sort = u.searchParams.get('sort') || 'title';
      let list = [...all];
      if (sort === 'title') list.sort((a, c) => a.title.localeCompare(c.title));
      if (sort === 'author') list.sort((a, c) => a.author.localeCompare(c.author));
      if (sort === 'added') list.sort((a, c) => c.added_at - a.added_at);
      if (sort === 'recent') list.sort((a, c) => (c.progress.position_sec > 0) - (a.progress.position_sec > 0) || a.title.localeCompare(c.title));
      B.lastSort = sort;
      const start = +u.searchParams.get('start') || 0, limit = +u.searchParams.get('limit') || 50;
      json(res, 200, { total: list.length, start, items: list.slice(start, start + limit) }); return true;
    }
    const it = r.match(/^items\/([^/]+)$/);
    if (it) { const i = idx(it[1]); if (i < 0) err(res, 404, 'not_found', 'audiobookshelf', 'Audiobookshelf has no item with that id.'); else json(res, 200, detail(i)); return true; }
    const pl = r.match(/^items\/([^/]+)\/play$/);
    if (pl && req.method === 'POST') {
      const i = idx(pl[1]); B.plays.push({ id: pl[1], body });
      if (B.fail.play) { err(res, 502, 'upstream_error', 'audiobookshelf', 'Audiobookshelf refused casa’s key for devon (HTTP 401).'); return true; }
      const pr = prog(i);
      json(res, 200, { session_id: 'sess-' + B.plays.length, position_sec: pr.position_sec, duration_sec: duration(i) <= 60 ? 60 : duration(i), tracks: tracksOf(i), chapters: chaptersOf(i) }); return true;
    }
    if (r === 'playback/sync' && req.method === 'POST') {
      B.syncs.push(body);
      if (B.fail.sync) { err(res, 502, 'upstream_unreachable', 'audiobookshelf', 'Audiobookshelf timed out after 8 s.'); return true; }
      const i = Number(String(body.session_id).length && B.plays.at(-1) ? idx(B.plays.at(-1).id) : -1);
      if (i >= 0) B.progress[id(i)] = body.position_sec;
      json(res, 200, { ok: true }); return true;
    }
    if (r === 'playback/close' && req.method === 'POST') { B.closes.push(body); json(res, 200, { ok: true }); return true; }
    err(res, 404, 'not_found', 'casa', 'no such books route'); return true;
  } };
}
