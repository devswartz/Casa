/*
 * Audiobooks: the pure half. Server shapes (docs/books-api.md) in, HTML or
 * numbers out; no fetch, no DOM, so test/books-view.test.mjs runs it in Node.
 * The controller is books-tab.js and the audio engine books-player.js.
 *
 * The rules Movies & TV follows hold here too: a failure is drawn with its
 * reason by errorHtml and never as an empty shelf, and `emptyHtml` is only
 * ever given a SUCCESSFUL empty response.
 *
 * norm*() are the one place that knows the wire format. Everything else reads
 * the normalised shapes below, so a field renamed on the server is a change
 * here and nowhere else:
 *   Book    { id, title, subtitle, author, narrator, series, duration_sec, cover,
 *             added_at (ms), progress: { current_sec, pct (0-100), finished } }
 *   Edition { id, label, narrator, duration_sec, last_played, progress }  (one per narrated version
 *             of the book; a book with a single version has one entry; label is the narrator, NEVER
 *             part of the title)
 *   Detail  Book + { description, year, publisher, genres, chapters: Chapter[] }
 *   Chapter { title, start_sec, end_sec }
 *   Session { session_id, current_sec, duration_sec, tracks: Track[], chapters }
 *   Track   { index, offset_sec, duration_sec, url, mime }
 */
import { esc } from './parts.js?v=130';
import { svg } from './icons.js?v=130';
import { artEnd, artHtml, sampleNoteHtml } from './media-view.js?v=130';
import { clock, emptyHtml, errorHtml } from './movies-view.js?v=130';

export { clock, emptyHtml, errorHtml };

/* ------------------------------------------------------------- numbers -- */

const num = (...v) => { for (const x of v) { const n = Number(x); if (x != null && x !== '' && Number.isFinite(n)) return n; } return null; };
const str = (...v) => { for (const x of v) if (x != null && String(x).trim() !== '') return String(x); return ''; };

/** 18720 -> "5h 12m", 1500 -> "25m", 40 -> "<1m". */
export function hm(sec) {
  if (!(sec > 0)) return '';
  const m = Math.round(sec / 60);
  if (m < 1) return '<1m';
  return m >= 60 ? `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m` : `${m}m`;
}

/**
 * The cover URL. The server signs the width into the path (rows 320, detail
 * 800; docs/books-api.md) and says never to edit it, so this only guards null.
 */
export const coverUrl = (url) => url || '';

/* ----------------------------------------------------------- the wire -- */

export function normProgress(p, duration) {
  if (!p) return { current_sec: 0, pct: 0, finished: false };
  const cur = num(p.position_sec, p.current_sec, p.current_time_sec) ?? 0;
  let pct = num(p.pct, p.percent, p.progress_pct);
  if (pct == null && num(p.fraction) != null) pct = num(p.fraction) * 100;
  if (pct == null) { const f = num(p.progress); if (f != null) pct = f <= 1 ? f * 100 : f; }
  if (pct == null && duration) pct = (cur / duration) * 100;
  const finished = Boolean(p.finished ?? p.is_finished ?? p.isFinished);
  return { current_sec: cur, pct: finished ? 100 : Math.max(0, Math.min(100, pct || 0)), finished };
}

export function normBook(b) {
  if (!b) return null;
  const duration = num(b.duration_sec, b.duration) ?? 0;
  const series = b.series && typeof b.series === 'object' ? str(b.series.name) + (b.series.sequence ? ` #${b.series.sequence}` : '') : str(b.series, b.series_name);
  return {
    id: String(b.id),
    title: str(b.title, b.name) || 'Untitled',
    subtitle: str(b.subtitle),
    author: Array.isArray(b.authors) ? b.authors.map((a) => a.name ?? a).join(', ') : str(b.author, b.author_name),
    narrator: Array.isArray(b.narrators) ? b.narrators.join(', ') : str(b.narrator, b.narrator_name),
    series,
    duration_sec: duration,
    cover: str(b.cover, b.cover_url, b.images?.cover) || null,
    added_at: num(b.added_at) ?? null,
    progress: normProgress(b.progress, duration),
    editions: (Array.isArray(b.editions) ? b.editions : []).map(normEdition),
  };
}

function normEdition(e) {
  const duration = num(e.duration_sec, e.duration) ?? 0;
  return { id: String(e.id), label: str(e.label, e.narrator, e.library) || 'Edition', narrator: str(e.narrator),
    duration_sec: duration, last_played: num(e.last_played) ?? 0, progress: normProgress(e.progress, duration) };
}

/** The book as the player needs it when switching to another of its editions: same title and cover,
 *  that edition's id, narrator, length and progress. Chapters come from the new play session. */
export function editionBook(book, ed) {
  return { ...book, id: ed.id, narrator: ed.narrator, duration_sec: ed.duration_sec, progress: ed.progress, chapters: [] };
}

/** The editions list with one edition's progress moved to `sec` (just saved, or just opened), so the
 *  switcher's chips show what Audiobookshelf now holds without a refetch. ABS marks a book finished
 *  with under 10 s left; the same rule here. */
export function editionsWith(editions, id, sec) {
  return (editions || []).map((e) => {
    if (e.id !== id || !Number.isFinite(sec)) return e;
    const finished = e.duration_sec > 0 && e.duration_sec - sec < 10;
    const pct = finished ? 100 : e.duration_sec > 0 ? Math.max(0, Math.min(100, (sec / e.duration_sec) * 100)) : 0;
    return { ...e, progress: { current_sec: sec, pct, finished } };
  });
}

/** The edition switcher: chips labelled by narrator, the current one marked. Nothing for a single edition. */
export function editionsHtml(book, cls = '') {
  const eds = book.editions || [];
  if (eds.length < 2) return '';
  return `<div class="bk-eds ${cls}" role="group" aria-label="Edition">${eds.map((e) => {
    const on = e.id === book.id;
    const pct = !e.progress.finished && e.progress.current_sec > 5 ? `<small>${Math.round(e.progress.pct)}%</small>` : e.progress.finished ? `<small>${svg('check')}</small>` : '';
    return `<button type="button" data-edition="${esc(e.id)}" class="bk-ed${on ? ' on' : ''}"${on ? ' aria-pressed="true"' : ' aria-pressed="false"'}><span>${esc(e.label)}</span>${pct}</button>`;
  }).join('')}</div>`;
}

export function normChapters(list) {
  return (list || []).map((c, i) => ({
    title: str(c.title) || `Chapter ${i + 1}`,
    start_sec: num(c.start_sec, c.start) ?? 0,
    end_sec: num(c.end_sec, c.end) ?? 0,
  })).sort((a, b) => a.start_sec - b.start_sec);
}

export function normDetail(d) {
  const b = normBook(d);
  return { ...b, description: str(d.description), year: str(d.year, d.published_year), publisher: str(d.publisher),
    genres: d.genres || [], chapters: normChapters(d.chapters), tracks: (d.tracks || []).length };
}

/** A play session. Tracks are laid end to end: offset_sec is where each starts in the book. */
export function normSession(s) {
  let at = 0;
  const tracks = (s.tracks || s.audio_tracks || []).map((t, i) => {
    const dur = num(t.duration_sec, t.duration) ?? 0;
    const offset = num(t.start_sec, t.offset_sec) ?? at;
    at = offset + dur;
    return { index: num(t.index) ?? i, offset_sec: offset, duration_sec: dur, url: str(t.url), mime: str(t.mime) };
  }).sort((a, b) => a.offset_sec - b.offset_sec);
  const duration = num(s.duration_sec, s.duration) ?? at;
  return { session_id: str(s.session_id, s.id), current_sec: num(s.position_sec, s.current_sec) ?? 0,
    duration_sec: duration, tracks, chapters: normChapters(s.chapters) };
}

/* ----------------------------------------------------- timeline maths -- */

/** The track a book-global time falls in. Past the end: the last one. */
export function trackAt(tracks, t) {
  if (!tracks.length) return -1;
  for (let i = tracks.length - 1; i >= 0; i--) if (t >= tracks[i].offset_sec - 0.001) return i;
  return 0;
}

/** The chapter a time falls in, or -1 when the book has none. */
export function chapterAt(chapters, t) {
  if (!chapters?.length) return -1;
  for (let i = chapters.length - 1; i >= 0; i--) if (t >= chapters[i].start_sec - 0.001) return i;
  return 0;
}

/**
 * Where "previous chapter" goes: the start of this chapter, unless we are
 * within `grace` seconds of it already, in which case the one before (what
 * every player does with a track-back button).
 */
export function prevChapterTarget(chapters, t, grace = 3) {
  const i = chapterAt(chapters, t);
  if (i < 0) return 0;
  if (t - chapters[i].start_sec > grace || i === 0) return chapters[i].start_sec;
  return chapters[i - 1].start_sec;
}
/** Start of the next chapter, or null at the last one. */
export function nextChapterTarget(chapters, t) {
  const i = chapterAt(chapters, t);
  return i >= 0 && i + 1 < chapters.length ? chapters[i + 1].start_sec : null;
}

/** Playback speeds offered; the remembered one is clamped to this range. */
export const SPEEDS = [0.75, 0.9, 1, 1.1, 1.2, 1.3, 1.5, 1.75, 2];
export function clampSpeed(v) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0.75 && n <= 2 ? n : 1;
}
export const speedLabel = (s) => `${Number(s).toFixed(2).replace(/0$/, '').replace(/\.0$/, '')}×`;

/** Sleep-timer choices: minutes, or 'chapter' for the end of this one. */
export const SLEEP = [['off', 'Off'], [15, '15 minutes'], [30, '30 minutes'], [45, '45 minutes'], [60, '1 hour'], ['chapter', 'End of chapter']];

/* --------------------------------------------------------------- cards -- */

const bar = (pct) => (pct > 0 ? `<i class="bk-prog" style="--p:${Math.min(100, Math.max(0, pct)).toFixed(1)}%"></i>` : '');
const leftOf = (b) => (b.duration_sec ? hm(Math.max(0, b.duration_sec - b.progress.current_sec)) : '');
export const cover = (b, w, o = {}) => artHtml(coverUrl(b.cover, w), { shape: 'square', glyph: 'headphones', label: b.title, ...o });

/** The big Continue Listening card: cover, title, author, bar, time left, a play button. */
export function resumeCard(b) {
  const left = leftOf(b);
  return `<div class="bk-resume">
    <a class="bk-rlink" href="#books/item/${esc(b.id)}">${cover(b, 200)}${artEnd}
      <span class="bk-rtxt"><b>${esc(b.title)}</b><small>${esc(b.author)}</small>
        <span class="bk-rbar">${bar(b.progress.pct) || '<i class="bk-prog" style="--p:0%"></i>'}</span>
        <small class="bk-left">${Math.round(b.progress.pct)}%${left ? ` · ${left} left` : ''}</small></span></a>
    <button type="button" class="bk-rplay" data-playbook="${esc(b.id)}" aria-label="Resume ${esc(b.title)}">${svg('play_arrow')}</button>
  </div>`;
}

/** A square cover tile for grids and rails. */
export function bookCard(b) {
  return `<a class="bk-card" href="#books/item/${esc(b.id)}">${cover(b, 240)}
    ${b.progress.finished ? `<s class="bk-done">${svg('check')}</s>` : bar(b.progress.pct)}${artEnd}
    <b>${esc(b.title)}</b><small>${esc(b.author || hm(b.duration_sec))}</small></a>`;
}

/* ------------------------------------------------------------- screens -- */

export const loadingHtml = (msg = 'Loading…') => `<p class="mv-empty mv-loading">${esc(msg)}</p>`;
export const backBar = (label = 'Back') => `<header class="bk-top"><button type="button" class="mv-back" data-back="1">${svg('chevron_left')}<span>${esc(label)}</span></button></header>`;

/** Home: Continue Listening, Recently added, and the way into the whole library. */
/** A series tile: its first book's cover, its name, how many books. */
export function seriesCard(sr) {
  return `<a class="bk-card" href="#books/series/${encodeURIComponent(sr.name)}">${artHtml(coverUrl(sr.cover_url), { shape: 'square', glyph: 'auto_stories', label: sr.name })}${artEnd}
    <b>${esc(sr.name)}</b><small>${sr.books.length} book${sr.books.length === 1 ? '' : 's'}</small></a>`;
}

export function homeHtml({ continuing, recent, series = [], sample = false }) {
  const cont = continuing.length
    ? `<section class="mv-sec"><h3>Continue listening</h3><div class="bk-resumes">${continuing.map(resumeCard).join('')}</div></section>` : '';
  const rec = recent.length
    ? `<section class="mv-sec"><h3>Recently added</h3><div class="mv-rail bk-rail">${recent.map(bookCard).join('')}</div></section>` : '';
  const ser = series.length
    ? `<section class="mv-sec"><h3>Series</h3><div class="mv-rail bk-rail">${series.map(seriesCard).join('')}</div></section>` : '';
  const all = `<a class="bk-all" href="#books/lib">${svg('auto_stories')}<span>All audiobooks</span>${svg('chevron_right')}</a>`;
  if (!continuing.length && !recent.length) return all + emptyHtml('Audiobookshelf has no audiobooks for you yet.');
  return (sample ? sampleNoteHtml('audiobooks') : '') + cont + all + rec + ser;
}

export const SORTS = [['recent', 'Recently listened'], ['added', 'Recently added'], ['title', 'Title'], ['author', 'Author'], ['duration', 'Longest']];
/** The server's sort for a UI sort (it has no `duration`; that one is done here). */
export const serverSort = (s) => (['recent', 'added', 'title', 'author'].includes(s) ? s : 'title');

/** Sort and filter on the client: the library is a few dozen books, so this is instant. */
export function filterSort(books, q = '', sort = 'recent') {
  const words = String(q).toLowerCase().split(/\s+/).filter(Boolean);
  const hay = (b) => `${b.title} ${b.subtitle} ${b.author} ${b.narrator} ${b.series}`.toLowerCase();
  const list = books.filter((b) => words.every((w) => hay(b).includes(w)));
  const by = {
    title: (a, b) => a.title.localeCompare(b.title, undefined, { numeric: true }),
    author: (a, b) => a.author.localeCompare(b.author) || a.series.localeCompare(b.series, undefined, { numeric: true }) || a.title.localeCompare(b.title),
    added: (a, b) => (b.added_at || 0) - (a.added_at || 0),
    duration: (a, b) => b.duration_sec - a.duration_sec,
  }[sort];
  // `recent` needs the listen time, which only the server has: keep its order.
  return by ? list.sort(by) : list;
}

export function libraryHeadHtml(q, sort, shown, total) {
  return `<header class="bk-top bk-lhead">
    <div class="bk-lrow"><button type="button" class="mv-back" data-back="1" aria-label="Back">${svg('chevron_left')}</button><h2>Audiobooks</h2>
      <label class="mv-sort"><select data-booksort="1" aria-label="Sort">${SORTS.map(([k, l]) => `<option value="${k}"${k === sort ? ' selected' : ''}>${l}</option>`).join('')}</select></label></div>
    <form class="mv-search" data-booksearch="1" role="search"><span>${svg('search')}</span>
      <input type="search" name="q" value="${esc(q)}" enterkeyhint="search" autocomplete="off" autocapitalize="off" placeholder="Title, author, narrator, series"></form>
    <small class="bk-count" data-count="1">${countText(shown, total, q)}</small>
  </header>`;
}
export const countText = (shown, total, q) => (q ? `${shown} of ${total} books` : `${total} book${total === 1 ? '' : 's'}`);

export function gridHtml(books, q = '') {
  return books.length ? `<div class="bk-grid">${books.map(bookCard).join('')}</div>`
    : emptyHtml(q ? `No audiobook matches “${q}”.` : 'No audiobooks yet.');
}

/** Book page. `now` = { id, sec } of what is loaded in the player, to mark its chapter.
 *  `mark` = { id, busy, error } while (or after failing to) mark it finished or not. */
export function detailHtml(d, now = null, mark = null) {
  const here = now && now.id === d.id;
  const at = here ? now.sec : d.progress.current_sec;
  const started = !d.progress.finished && d.progress.current_sec > 5;
  const cur = here || started ? chapterAt(d.chapters, at) : -1;
  const meta = [d.duration_sec ? hm(d.duration_sec) : '', d.chapters.length ? `${d.chapters.length} chapters` : '', d.year].filter(Boolean).map(esc).join(' · ');
  const prog = d.progress.finished ? '<p class="bk-pline">Finished</p>'
    : started ? `<div class="bk-pline"><span class="bk-rbar">${bar(d.progress.pct)}</span><small>${Math.round(d.progress.pct)}% · ${esc(hm(d.duration_sec - d.progress.current_sec))} left</small></div>` : '';
  const m = mark?.id === d.id ? mark : null;
  const off = m?.busy ? ' disabled' : '';
  const btn = here ? `<button type="button" class="mv-go" data-openplayer="1">${svg('headphones')}Now playing</button>`
    : `<button type="button" class="mv-go" data-playbook="${esc(d.id)}"${off}>${svg('play_arrow')}${started ? `Resume ${clock(d.progress.current_sec)}` : d.progress.finished ? 'Listen again' : 'Play'}</button>`;
  const fin = d.progress.finished;
  const markBtn = `<button type="button" class="mv-alt" data-finished="${fin ? '0' : '1'}"${off}>${svg(fin ? 'replay' : 'check')}${m?.busy ? 'Saving…' : fin ? 'Mark unfinished' : 'Mark finished'}</button>`;
  return `<section class="bk-hero">
      <div class="bk-hbg" style="${d.cover ? `background-image:url('${esc(coverUrl(d.cover, 120))}')` : ''}"></div>
      ${cover(d, 480, { cls: 'big', eager: true, photo: true })}${artEnd}
      <h2>${esc(d.title)}</h2>${d.subtitle ? `<p class="bk-sub">${esc(d.subtitle)}</p>` : ''}
      ${d.author ? `<p class="bk-by">${esc(d.author)}</p>` : ''}
      ${editionsHtml(d)}
      ${d.narrator ? `<p class="bk-meta">Narrated by ${esc(d.narrator)}</p>` : ''}
      ${d.series ? `<p class="bk-meta">${esc(d.series)}</p>` : ''}
      <p class="bk-meta">${meta}</p>
      ${prog}<div class="mv-acts bk-acts">${btn}${markBtn}</div>
      ${m?.error ? errorHtml(m.error, { retry: false }) : ''}
    </section>
    <section class="mv-body">
      ${d.description ? `<details class="bk-desc"><summary><p>${esc(d.description)}</p></summary></details>` : ''}
      ${d.genres.length ? `<p class="mv-genres">${d.genres.map((g) => `<span>${esc(g)}</span>`).join('')}</p>` : ''}
      ${d.chapters.length ? `<section class="mv-sec"><h3>Chapters</h3>${chapterList(d.chapters, cur, 'data-chapter')}</section>` : ''}
    </section>`;
}

/** Chapter rows: number, title, start, length. `cur` is marked; `attr` names the click target. */
export function chapterList(chapters, cur, attr) {
  return `<ol class="bk-chaps">${chapters.map((c, i) => `<li><button type="button" ${attr}="${i}" class="${i === cur ? 'on' : ''}"${i === cur ? ' aria-current="true"' : ''}>
      <i>${i === cur ? svg('headphones') : i + 1}</i><span>${esc(c.title)}</span><small>${clock(c.start_sec)}${c.end_sec > c.start_sec ? ` · ${hm(c.end_sec - c.start_sec)}` : ''}</small></button></li>`).join('')}</ol>`;
}

/* --------------------------------------------------------------- player -- */

/** Chapter marks on the scrubber, as % positions. */
export const chapterMarks = (chapters, dur) => (dur > 0 ? chapters.slice(1).map((c) => (c.start_sec / dur) * 100).filter((p) => p > 0 && p < 100) : []);

export function sleepText(sleep, now = Date.now()) {
  if (!sleep) return '';
  if (sleep.mode === 'chapter') return 'End of chapter';
  return clock(Math.max(0, (sleep.until - now) / 1000));
}

/** The full player's static frame; the live parts are filled by books-player.js. */
export function playerHtml(b, chapters, duration) {
  const marks = chapterMarks(chapters, duration).map((p) => `<i style="left:${p.toFixed(3)}%"></i>`).join('');
  return `<div class="bkp-sheet" role="dialog" aria-label="Audiobook player">
    <header class="bkp-top"><button type="button" data-p="collapse" aria-label="Minimise player">${svg('chevron_left')}</button>
      <span>Now playing</span><button type="button" data-p="chapters" aria-label="Chapters"${chapters.length ? '' : ' hidden'}>${svg('format_list_bulleted')}</button></header>
    <div class="bkp-cover">${cover(b, 600, { cls: 'big', eager: true, photo: true })}${artEnd}</div>
    <div class="bkp-titles"><b>${esc(b.title)}</b><small>${esc(b.author)}</small><em data-r="chapter"></em></div>
    ${editionsHtml(b, 'bk-eds-p')}
    <div class="bkp-msg" data-r="msg" hidden></div>
    <div class="bkp-scrub">
      <div class="bkp-track"><div class="bkp-marks">${marks}</div><i class="bkp-fill" data-r="fill"></i>
        <input type="range" min="0" max="${Math.max(1, Math.round(duration))}" step="1" value="0" data-r="seek" aria-label="Position in the book"></div>
      <div class="bkp-times"><small data-r="pos">0:00</small><small data-r="chleft"></small><small data-r="left">-${clock(duration)}</small></div>
    </div>
    <div class="bkp-ctl">
      <button type="button" data-p="prevch" aria-label="Previous chapter">${svg('skip_previous')}</button>
      <button type="button" data-p="back" class="bkp-skip" aria-label="Back 15 seconds">${svg('replay')}<b>15</b></button>
      <button type="button" data-p="toggle" class="bkp-main" aria-label="Play">${svg('play_arrow')}</button>
      <button type="button" data-p="fwd" class="bkp-skip fwd" aria-label="Forward 30 seconds">${svg('replay')}<b>30</b></button>
      <button type="button" data-p="nextch" aria-label="Next chapter">${svg('skip_next')}</button>
    </div>
    <div class="bkp-opts">
      <button type="button" data-p="speed">${svg('speed')}<span data-r="speed">1×</span></button>
      <button type="button" data-p="sleep">${svg('bedtime')}<span data-r="sleep">Sleep</span></button>
      <button type="button" data-p="finish">${svg('check')}<span>Mark finished</span></button>
    </div>
    <div class="bkp-pop" data-r="pop" hidden></div>
  </div>`;
}

export function speedPop(cur) {
  return `<div class="bkp-popcard"><h4>Playback speed</h4><div class="bkp-speeds">${SPEEDS.map((s) =>
    `<button type="button" data-speed="${s}" class="${s === cur ? 'on' : ''}">${speedLabel(s)}</button>`).join('')}</div>
    <button type="button" class="bkp-done" data-p="pop-close">Done</button></div>`;
}
export function sleepPop(sleep) {
  const cur = sleep ? (sleep.mode === 'chapter' ? 'chapter' : sleep.minutes) : 'off';
  return `<div class="bkp-popcard"><h4>Sleep timer${sleep ? ` <small>${esc(sleepText(sleep))}</small>` : ''}</h4><div class="bkp-sleeps">${SLEEP.map(([k, l]) =>
    `<button type="button" data-sleep="${k}" class="${String(k) === String(cur) ? 'on' : ''}">${l}</button>`).join('')}</div>
    <button type="button" class="bkp-done" data-p="pop-close">Done</button></div>`;
}
export function chaptersPop(chapters, cur) {
  return `<div class="bkp-popcard tall"><h4>Chapters</h4>${chapterList(chapters, cur, 'data-jump')}
    <button type="button" class="bkp-done" data-p="pop-close">Done</button></div>`;
}

/** The mini-player bar: cover, title, chapter, play/pause, +30. */
export function miniHtml(b) {
  return `<div class="bkm-in"><button type="button" class="bkm-open" data-m="open" aria-label="Open player">${cover(b, 120)}${artEnd}
      <span class="bkm-t"><b>${esc(b.title)}</b><small data-r="msub">${esc(b.author)}</small></span></button>
    <button type="button" class="bkm-btn" data-m="back" aria-label="Back 15 seconds">${svg('replay')}<b>15</b></button>
    <button type="button" class="bkm-btn main" data-m="toggle" aria-label="Play">${svg('play_arrow')}</button>
    <i class="bkm-prog" data-r="mprog"></i></div>`;
}
