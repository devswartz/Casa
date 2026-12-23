/*
 * Media: the parts Audiobooks and Movies & TV share. Pure (no DOM, no fetch)
 * except wireArt(), so test/media-view.test.mjs can run the rest in Node.
 *
 *   - The Media tab is three sections, Audiobooks (#books…), Movies & TV
 *     (#movies…) and Music (#music, Spotify on the Echo Dots: music-view.js). Which one the tab opens is remembered per device; a person
 *     who has never chosen gets Audiobooks (Devon, 2026-12-03: he listens far
 *     more than he watches).
 *   - Every list, grid and card draws its picture through artHtml(): a box of
 *     fixed aspect ratio (so nothing moves when the image arrives), a tidy
 *     placeholder glyph underneath, and a lazy <img> on top that removes
 *     itself if it fails to load, uncovering the placeholder.
 */
import { esc } from './parts.js?v=129';
import { svg } from './icons.js?v=129';

/** localStorage key for the section the Media tab opens on. */
export const SECTION_KEY = 'casa.media.section';
export const SECTIONS = [['books', 'Audiobooks', 'headphones'], ['movies', 'Movies & TV', 'movie'], ['music', 'Music', 'music_note']];

/** The remembered section, or Audiobooks. Anything unexpected is Audiobooks. */
export function pickSection(stored) {
  return SECTIONS.some(([k]) => k === stored) ? stored : 'books';
}

/** Which Media section a route belongs to, or null if it is not a Media route. */
export function sectionOf(route) {
  const v = String(route || '').split('/')[0];
  return v === 'books' || v === 'movies' || v === 'music' ? v : null;
}

/**
 * Shown above a home screen the server marks `sample: true`: the reviewer
 * demo's built-in library (src/media-demo.ts), never a real one. Says plainly
 * that the titles are invented, so nobody mistakes them for a household's.
 */
export function sampleNoteHtml(what, works = 'Playback and progress work') {
  return `<p class="md-sample"><span><b>Sample library.</b> This demo has no media server, so these ${esc(what)} are invented examples. ${esc(works)}; nothing is kept when the demo restarts.</span></p>`;
}

/** The always-visible Audiobooks | Movies & TV switch. */
export function switcherHtml(cur) {
  return `<nav class="md-switch" aria-label="Media">${SECTIONS.map(([k, label, ic]) =>
    `<a href="#${k}" data-section="${k}" class="${k === cur ? 'on' : ''}"${k === cur ? ' aria-current="page"' : ''}>${svg(ic)}<span>${label}</span></a>`).join('')}</nav>`;
}

/**
 * A thumbnail. `url` may be empty (placeholder only). `shape` is 'square'
 * (book covers), 'poster' (2:3), or 'wide' (16:9). `glyph` is the placeholder's
 * icon; `label` is printed small under it so a coverless title is still told
 * apart from its neighbours. `photo` marks the picture as openable full screen
 * (web/assets/photo-viewer.js). The <img> is lazy and decodes off the main thread.
 */
export function artHtml(url, { shape = 'poster', glyph = 'movie', label = '', cls = '', eager = false, photo = false } = {}) {
  return `<span class="md-art ${shape} ${cls}"><span class="md-ph" aria-hidden="true">${svg(glyph)}${label ? `<em>${esc(label)}</em>` : ''}</span>${url
    ? `<img ${eager ? '' : 'loading="lazy" '}decoding="async" alt="" src="${esc(url)}" data-art="1"${photo ? ' data-photo="1"' : ''}>` : ''}`;
}
/** artHtml leaves the box open so a caller can add overlays (badges, progress); close it with this. */
export const artEnd = '</span>';

/**
 * One listener per root, in the capture phase (an <img> error does not bubble):
 * a picture that fails is removed, uncovering the placeholder beneath it. The
 * box keeps its size, so nothing jumps.
 */
export function wireArt(root) {
  if (!root || root.dataset.artWired) return;
  root.dataset.artWired = '1';
  root.addEventListener('error', (ev) => {
    const t = ev.target;
    if (t && t.tagName === 'IMG' && t.dataset.art) t.remove();
  }, true);
}
