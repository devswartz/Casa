/*
 * MAP ICONS, the browser half: each member's chosen emoji and ring colour on
 * their marker and their row, the chooser sheet, and the fan-out that keeps
 * two people at the same spot from hiding each other.
 *
 * The catalog is the server's (src/person-icons.ts), fetched once when the
 * chooser first opens; a /api/v1/people row already carries its own resolved
 * `icon` ({ id, emoji, label }) and `ring` ({ key, hue }), so drawing the map
 * needs nothing from here but the markup.
 *
 * Pure functions only — createMapTab in map-view.js owns the state.
 */
import { esc } from './parts.js?v=32';

/** The member's ring hue if they chose one, else the positional `fallback`. */
export const ringHue = (p, fallback) => (p && p.ring && typeof p.ring.hue === 'string' ? p.ring.hue : fallback);

/** The emoji on a row, or null. */
export const emojiOf = (p) => (p && p.icon && typeof p.icon.emoji === 'string' && p.icon.emoji ? p.icon.emoji : null);

/**
 * What goes inside a marker or an avatar disc: the chosen emoji, or the
 * initials exactly as before. The `emo` class sizes an emoji up; initials
 * keep their own typography.
 */
export function glyphHtml(p, initials) {
  const e = emojiOf(p);
  return e ? `<b class="emo" aria-hidden="true">${esc(e)}</b>` : `<b>${esc(initials)}</b>`;
}

/**
 * Which catalog icons match a search and a category. Search is over the label
 * and tags, any word prefix, case-folded; '' matches everything. Returns ids.
 */
export function filterIcons(icons, q, cat) {
  const words = String(q || '').toLowerCase().split(/\s+/).filter(Boolean);
  return (icons || []).filter((i) => {
    if (cat && cat !== 'all' && i.cat !== cat) return false;
    if (!words.length) return true;
    const hay = `${i.label} ${i.tags || ''} ${i.cat}`.toLowerCase().split(/[\s-]+/);
    return words.every((w) => hay.some((h) => h.startsWith(w)));
  }).map((i) => i.id);
}

/**
 * OVERLAP. People within `radius` pixels of each other on screen are fanned
 * out side by side, centred on the group, so a household at Home shows every
 * face instead of one pin on top of the rest. Greedy and order-stable (the
 * order is the list's), so the same people at the same spot always land in
 * the same slots. Returns key → { dx: horizontal pixel offset, n: how many
 * share the spot } — `n === 1` is a loner, drawn exactly where it is.
 */
export function fanOffsets(points, radius = 34, spacing = 36) {
  const out = new Map();
  const groups = [];
  for (const pt of points || []) {
    const g = groups.find((gr) => Math.hypot(gr.x - pt.x, gr.y - pt.y) <= radius);
    if (g) g.keys.push(pt.key); else groups.push({ x: pt.x, y: pt.y, keys: [pt.key] });
  }
  for (const g of groups) {
    const n = g.keys.length;
    g.keys.forEach((k, i) => out.set(k, { dx: n > 1 ? Math.round((i - (n - 1) / 2) * spacing) : 0, n }));
  }
  return out;
}

/**
 * The age, short enough for a fanned-out pin: "4 min ago" → "4m", "5h ago" →
 * "5h", "Yesterday" → "1d", "3 days ago" → "3d". "now" stays "now".
 */
export function shortAgo(s) {
  const t = String(s || '');
  if (t === 'Yesterday') return '1d';
  const m = /^(\d+)\s*(min|h|days?)\b/.exec(t);
  if (!m) return t;
  return `${m[1]}${m[2] === 'min' ? 'm' : m[2] === 'h' ? 'h' : 'd'}`;
}

/**
 * THE CHOOSER. Rendered once when it opens; the choice, the filter and the
 * preview are updated in place afterwards so a half-typed search survives.
 *
 * `d`: { person, self, catalog: { cats, icons, rings }, draft: { icon, ring },
 *        preview: html, q, cat }
 */
export function iconSheetHtml(d) {
  const { person, catalog, draft } = d;
  const cat = d.cat || 'all';
  const shown = new Set(filterIcons(catalog.icons, d.q || '', cat));
  const first = String(person.name || person.key || '').split(/\s+/)[0];
  const title = d.self ? 'Your map icon' : `${esc(first)}’s map icon`;
  const chips = [{ key: 'all', word: 'All' }, ...(catalog.cats || [])].map((c) =>
    `<button class="mi-chip${c.key === cat ? ' on' : ''}" data-mi-cat="${esc(c.key)}" type="button">${esc(c.word)}</button>`).join('');
  const grid = (catalog.icons || []).map((i) =>
    `<button class="mi-ic${draft.icon === i.id ? ' on' : ''}" data-mi-icon="${esc(i.id)}" type="button"
      title="${esc(i.label)}" aria-label="${esc(i.label)}"${shown.has(i.id) ? '' : ' hidden'}>${esc(i.emoji)}</button>`).join('');
  const rings = [{ key: '', word: 'Auto', hue: null }, ...(catalog.rings || [])].map((r) =>
    `<button class="mi-ring${(draft.ring || '') === r.key ? ' on' : ''}" data-mi-ring="${esc(r.key)}" type="button"
      aria-label="${esc(r.word)}" title="${esc(r.word)}"${r.hue ? ` style="--h:${esc(r.hue)}"` : ''}>${r.hue ? '' : 'A'}</button>`).join('');
  return `<div class="people-card-sheet mi-sheet">
    <h3>${title}</h3>
    <div class="mi-preview" id="mi-preview">${d.preview || ''}</div>
    <input class="mi-q" id="mi-q" type="search" value="${esc(d.q || '')}" placeholder="Search: dog, rocket, pizza…"
      autocomplete="off" enterkeyhint="search" aria-label="Search icons">
    <div class="mi-chips">${chips}</div>
    <div class="mi-grid" id="mi-grid">${grid}</div>
    <p class="mi-none" id="mi-none"${shown.size ? ' hidden' : ''}>Nothing matches that.</p>
    <em class="mi-label">Ring colour</em>
    <div class="mi-rings">${rings}</div>
    <p class="people-err" id="mi-err" hidden></p>
    <div class="acts">
      <button class="no" data-map-cancel="1" type="button">Cancel</button>
      <button class="yes" data-mi-save="1" type="button">Save</button>
    </div>
    ${draft.icon || draft.ring ? '<button class="mi-reset" data-mi-reset="1" type="button">Back to initials</button>' : ''}
  </div>`;
}

/** The preview: the marker as the map will draw it, and the row's avatar. */
export function previewHtml(pin, avatar, name) {
  return `<div class="mi-stage"><div class="mi-pin">${pin}</div></div>
    <div class="mi-side">${avatar}<b>${esc(name)}</b><s>On the map and in alerts</s></div>`;
}
