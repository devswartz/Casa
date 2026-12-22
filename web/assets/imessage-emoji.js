/*
 * Emoji for Messages (docs/imessage.md): the searchable set, skin tones, the
 * "recently used" row, ":shortcode" autocomplete, grapheme-safe cutting and
 * the "1-3 emoji only" rule. Pure functions (no DOM) so test/imessage.test.mjs
 * can run them; the picker itself is in imessage-view.js. The data is built in
 * (imessage-emoji-data.js): no network, no CDN.
 */
import { EMOJI_CATS, EMOJI_DATA } from './imessage-emoji-data.js?v=125';

export { EMOJI_CATS };
export const RECENT_KEY = 'casa.imessage.emoji.recent';
export const TONE_KEY = 'casa.imessage.emoji.tone';
export const RECENT_MAX = 24;
export const TONES = ['', '\u{1F3FB}', '\u{1F3FC}', '\u{1F3FD}', '\u{1F3FE}', '\u{1F3FF}'];

let ALL = null;
/** Every emoji: { e, name, cat, tone (takes a skin tone), code ("grinning_face") }. */
export function allEmoji() {
  if (ALL) return ALL;
  ALL = [];
  for (const { id } of EMOJI_CATS) {
    for (const line of EMOJI_DATA[id].split('\n')) {
      const tone = line[0] === '*';
      const l = tone ? line.slice(1) : line;
      const i = l.indexOf(' ');
      const [base, extra = ''] = l.slice(i + 1).split('|');
      const alias = extra.split(' ').filter(Boolean);
      const name = `${base} ${extra}`.trim();
      ALL.push({ e: l.slice(0, i), name, hay: name.split(' '), cat: id, tone, alias, code: base.split(' ').join('_').replace(/[^a-z0-9_+-]/g, '') });
    }
  }
  return ALL;
}
export const byCategory = (id) => allEmoji().filter((x) => x.cat === id);

/** Apply a skin tone (0 = none, 1-5) to an emoji that takes one; others come back unchanged. */
export function withTone(item, tone) {
  const e = typeof item === 'string' ? item : item.e;
  const takes = typeof item === 'string' ? allEmoji().some((x) => x.e === item && x.tone) : item.tone;
  if (!takes || !TONES[tone]) return e;
  const cp = [...e.replace(/️/g, '')];
  cp.splice(1, 0, TONES[tone]);
  return cp.join('');
}

/** Search by name or keyword: every word of the query must start a word (best) or sit inside one. */
export function searchEmoji(q, limit = 120) {
  const words = String(q ?? '').toLowerCase().split(/[\s_]+/).filter(Boolean);
  if (!words.length) return [];
  const scored = [];
  for (const it of allEmoji()) {
    const hay = it.hay;
    let score = 0;
    for (const w of words) {
      let s = -1;
      if (hay[0] === w) s = 0; else if (hay.includes(w)) s = 1; else if (hay.some((h) => h.startsWith(w))) s = 2; else if (it.name.includes(w)) s = 4;
      if (s < 0) { score = -1; break; }
      score += s;
    }
    if (score >= 0) scored.push([score, it]);
  }
  return scored.sort((a, b) => a[0] - b[0]).slice(0, limit).map((x) => x[1]);
}

/* ---- recently used (localStorage; a broken store just means no recents) */
export function loadRecents(store) {
  try {
    const v = JSON.parse(store?.getItem(RECENT_KEY) || '[]');
    return Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x).slice(0, RECENT_MAX) : [];
  } catch { return []; }
}
export function pushRecent(store, e) {
  const list = [e, ...loadRecents(store).filter((x) => x !== e)].slice(0, RECENT_MAX);
  try { store?.setItem(RECENT_KEY, JSON.stringify(list)); } catch { /* private mode: no recents, nothing else lost */ }
  return list;
}

/* ---- ":smi" shortcodes */
const CODE_RE = /(?:^|[\s(])(:[a-z0-9_+-]{2,})$/i;
/** The ":query" being typed right before the caret, or null. A colon after a letter ("12:30", "http:") never counts. */
export function shortcodeAt(value, caret) {
  const m = CODE_RE.exec(String(value ?? '').slice(0, caret));
  if (!m) return null;
  return { start: caret - m[1].length, end: caret, query: m[1].slice(1).toLowerCase() };
}
/** Shortcode suggestions: names starting with the query first, then a word starting with it, then anywhere. */
export function shortcodeMatches(query, limit = 8) {
  const q = String(query ?? '').toLowerCase().replace(/^:/, '');
  if (q.length < 2) return [];
  const out = [];
  for (const it of allEmoji()) {
    const words = it.hay;
    let s = -1;
    if (it.alias.includes(q) || it.code.startsWith(q)) s = 0; else if (it.alias.some((a) => a.startsWith(q)) || words.some((w) => w.startsWith(q))) s = 1; else if (it.code.includes(q)) s = 2;
    if (s >= 0) out.push([s, it.code.length, it]);
  }
  return out.sort((a, b) => a[0] - b[0] || a[1] - b[1]).slice(0, limit).map((x) => x[2]);
}

/* ---- "/smi": keyboard-only insert at the caret */
const SLASH_RE = /(?:^|\s)\/([^\s/][^/\n]{0,29})?$/;
/** The "/query" being typed right before the caret, or null. Only a "/" at the start of the text or after whitespace counts (a link, a fraction or "and/or" never do). */
export function slashAt(value, caret) {
  const before = String(value ?? '').slice(0, caret);
  const m = SLASH_RE.exec(before);
  if (!m) return null;
  const query = (m[1] ?? '').replace(/\s+$/, '').toLowerCase();
  const start = before.length - 1 - (m[1] ?? '').length;
  return { start, end: caret, query };
}
/** Results for "/query": the search; an empty query lists recents, else the first smileys. */
export function slashMatches(query, recents = [], limit = 40) {
  if (String(query ?? '').trim()) return searchEmoji(query, limit);
  const all = allEmoji();
  const rec = recents.map((e) => all.find((x) => x.e === e) || { e, name: 'recently used', hay: ['recently', 'used'], alias: [], code: '', tone: false, cat: 'recent' });
  return (rec.length ? rec : all.filter((x) => x.cat === 'smileys')).slice(0, limit);
}
/**
 * One key press for an open suggestion list of `n` rows with row `sel` highlighted.
 * kind 'slash': Tab / Shift+Tab / arrows cycle, Enter inserts, Esc closes.
 * kind 'colon': Tab and Enter insert, arrows cycle, Esc closes.
 * Returns { act: 'accept'|'move'|'close'|null, sel } (act null: leave the key alone, e.g. Enter sends).
 */
export function popupKey(kind, sel, n, key, shift = false) {
  if (!n) return { act: null, sel };
  const step = (d) => ({ act: 'move', sel: (sel + d + n) % n });
  if (key === 'Escape') return { act: 'close', sel };
  if (key === 'Enter') return { act: 'accept', sel };
  if (key === 'ArrowDown') return step(1);
  if (key === 'ArrowUp') return step(-1);
  if (key === 'Tab') return kind === 'colon' ? { act: 'accept', sel } : step(shift ? -1 : 1);
  return { act: null, sel };
}

/** Put `str` where the selection is. Returns the new value and caret (after the inserted text). */
export function insertAt(value, start, end, str) {
  const v = String(value ?? '');
  const a = Math.max(0, Math.min(start ?? v.length, v.length)), b = Math.max(a, Math.min(end ?? a, v.length));
  return { value: v.slice(0, a) + str + v.slice(b), caret: a + str.length };
}

/* ---- text safety */
const SEG = typeof Intl !== 'undefined' && Intl.Segmenter ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null;
/** Visible characters: a surrogate pair, a ZWJ family, a flag, a variation-selector emoji or a skin-toned one is ONE. */
export const graphemes = (s) => SEG ? [...SEG.segment(String(s ?? ''))].map((x) => x.segment) : [...String(s ?? '')];
/** At most `max` visible characters, ending in "…" when cut; never splits an emoji. */
export function clip(s, max, ell = '…') {
  const str = String(s ?? '');
  if (str.length <= max) return str;           // UTF-16 length bounds the grapheme count
  const g = graphemes(str);
  return g.length <= max ? str : g.slice(0, Math.max(0, ell ? max - 1 : max)).join('') + ell;
}
const EMOJI_G = /^(?:\p{Regional_Indicator}{2}|[0-9#*]️?⃣|\p{Extended_Pictographic}[\p{Extended_Pictographic}\p{Emoji_Modifier}️‍\u{E0020}-\u{E007F}]*)$/u;
const isEmojiG = (g) => EMOJI_G.test(g) && (/[\p{Emoji_Presentation}️⃣‍]|\p{Regional_Indicator}/u.test(g));
/** 1-3 for a message that is only 1-3 emoji (spaces allowed), else 0: those are drawn large, like iMessage. */
export function emojiOnlyCount(text) {
  const t = String(text ?? '').trim();
  if (!t || t.length > 60) return 0;
  const g = graphemes(t).filter((x) => !/^\s+$/.test(x));
  return g.length >= 1 && g.length <= 3 && g.every(isEmojiG) ? g.length : 0;
}
