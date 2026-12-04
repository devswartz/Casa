/*
 * MAP ICONS, the browser half: each member's chosen emoji on their marker and
 * their row, the chooser, and the fan-out that keeps two people at the same
 * spot from hiding each other.
 *
 * THE MARKER IS THE GLYPH. No disc, no ring, no pin body: a large emoji (or
 * the initials, when nobody chose one) floating on the map with a drop shadow
 * that keeps it legible on street and satellite tiles alike. State is carried
 * by the glyph itself — faded and grey when old, lifted with a soft glow when
 * selected, greyed with a pause badge when paused, a paw badge on a pet — and
 * a small name/age label sits under it. The accent colour (stored as `ring`,
 * its name from when it was a ring) is the dot on that label and the glow.
 *
 * The catalog is the server's (src/person-icons.ts), fetched once when the
 * chooser first opens; a /api/v1/people row already carries its own resolved
 * `icon` ({ id, emoji, label }) and `ring` ({ key, hue }), so drawing the map
 * needs nothing from here but the markup.
 *
 * Pure functions only — createMapTab in map-view.js owns the state.
 */
import { esc } from './parts.js?v=42';

/** The member's accent hue if they chose one, else the positional `fallback`. */
export const ringHue = (p, fallback) => (p && p.ring && typeof p.ring.hue === 'string' ? p.ring.hue : fallback);

/** The emoji on a row, or null. */
export const emojiOf = (p) => (p && p.icon && typeof p.icon.emoji === 'string' && p.icon.emoji ? p.icon.emoji : null);

/*
 * PHOTOS (src/avatars.ts). A row carries `photo` ({ v, on, map, full }) when
 * one is stored; the map draws it only when `on`. A photo that fails to load
 * is remembered here for the life of the page, and every later render falls
 * back to the emoji or initials — a pin is never a broken-image box.
 */
const FAILED = new Set();

/** The photo URL to draw for `p` at `size`, or null (none, not chosen, or failed). */
export function photoOf(p, size = 'map') {
  const ph = p && p.photo;
  const u = ph && ph.on && typeof ph[size] === 'string' ? ph[size] : null;
  return u && !FAILED.has(u) ? u : null;
}

/** An <img> of ours failed: never draw that URL again this page. True if it was new. */
export function photoFailed(url) {
  if (!url || FAILED.has(url)) return false;
  FAILED.add(url);
  return true;
}

/** Which of the three a marker or avatar draws: 'pho', 'emo' or 'ini'. */
export const glyphKind = (p) => (photoOf(p) ? 'pho' : emojiOf(p) ? 'emo' : 'ini');

/**
 * What a marker or an avatar shows: the photo when chosen, else the chosen
 * emoji, else the initials. The `emo` class sizes an emoji up; initials keep
 * their own typography; `pho` is a circle in the accent ring (styles.css).
 */
export function glyphHtml(p, initials) {
  const u = photoOf(p);
  if (u) return `<b class="pho"><img src="${esc(u)}" alt="" decoding="async" draggable="false" data-pho="1"></b>`;
  const e = emojiOf(p);
  return e ? `<b class="emo" aria-hidden="true">${esc(e)}</b>` : `<b class="ini">${esc(initials)}</b>`;
}

/** The tabs that are not catalog categories. */
export const SUGGESTED = 'suggested';
export const RECENT = 'recent';

/**
 * The "Suggested" ids for this person: the server's lists, pets first to the
 * animals (dogs leading), people a mix. An older server without `suggest`
 * still gets something sensible — animals first for a pet, faces for a person.
 */
export function suggestedIds(catalog, pet) {
  const icons = (catalog && catalog.icons) || [];
  const have = new Set(icons.map((i) => i.id));
  const list = catalog && catalog.suggest && catalog.suggest[pet ? 'pet' : 'person'];
  if (Array.isArray(list) && list.length) return list.filter((id) => have.has(id));
  const first = pet ? 'animals' : 'faces';
  return [...icons.filter((i) => i.cat === first), ...icons.filter((i) => i.cat !== first)].slice(0, 24).map((i) => i.id);
}

/**
 * Which catalog icons to show for a search and a tab, in display order. Search
 * is over the label, tags and category, any word prefix, case-folded, and it
 * always searches EVERYTHING — typing "rocket" on the Suggested tab still
 * finds the rocket. '' matches everything in the tab. Returns ids.
 *
 * `lists`: { suggested: ids, recent: ids } for the two non-category tabs.
 */
export function filterIcons(icons, q, cat, lists = {}) {
  const all = icons || [];
  const words = String(q || '').toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length) {
    return all.filter((i) => {
      const hay = `${i.label} ${i.tags || ''} ${i.cat}`.toLowerCase().split(/[\s-]+/);
      return words.every((w) => hay.some((h) => h.startsWith(w)));
    }).map((i) => i.id);
  }
  if (cat === SUGGESTED || cat === RECENT) {
    const have = new Set(all.map((i) => i.id));
    return (lists[cat] || []).filter((id) => have.has(id));
  }
  return all.filter((i) => !cat || cat === 'all' || i.cat === cat).map((i) => i.id);
}

/* ------------------------------------------------------------ recents -- */

const RECENT_KEY = 'casa.mapIcons.recent';
const RECENT_MAX = 16;

/** Icons this device picked lately, newest first. Never throws. */
export function loadRecent(store = globalThis.localStorage) {
  try {
    const v = JSON.parse(store?.getItem(RECENT_KEY) || '[]');
    return Array.isArray(v) ? v.filter((x) => typeof x === 'string').slice(0, RECENT_MAX) : [];
  } catch { return []; }
}

/** `id` to the front of the recents. Returns the new list. Never throws. */
export function pushRecent(id, store = globalThis.localStorage) {
  const next = [id, ...loadRecent(store).filter((x) => x !== id)].slice(0, RECENT_MAX);
  try { store?.setItem(RECENT_KEY, JSON.stringify(next)); } catch { /* private mode: fine */ }
  return next;
}

/* ------------------------------------------------------------ overlap -- */

/**
 * OVERLAP. People within `radius` pixels of each other on screen are fanned
 * out side by side, centred on the group, so a household at Home shows every
 * face instead of one icon on top of the rest. Greedy and order-stable (the
 * order is the list's), so the same people at the same spot always land in
 * the same slots. Returns key → { dx: horizontal pixel offset, n: how many
 * share the spot } — `n === 1` is a loner, drawn exactly where it is.
 *
 * 50 px apart: each icon's 44 px tap target stays its own, and the labels
 * under them ("Vida 4m") have room.
 */
export function fanOffsets(points, radius = 40, gap = 16) {
  const out = new Map();
  const groups = [];
  for (const pt of points || []) {
    const g = groups.find((gr) => Math.hypot(gr.x - pt.x, gr.y - pt.y) <= radius);
    if (g) g.pts.push(pt); else groups.push({ x: pt.x, y: pt.y, pts: [pt] });
  }
  for (const g of groups) {
    const n = g.pts.length;
    if (n < 2) { out.set(g.pts[0].key, { dx: 0, n: 1, rank: 0 }); continue; }
    /* Avatar-group stack: drawn positions are the REAL screen positions, pushed
       apart only as far as needed to keep `gap` px between neighbours. So
       people at one spot stay a tight, constant stack at every zoom, and
       people who are genuinely apart on screen are not moved at all. */
    const sorted = [...g.pts].sort((a, b) => a.x - b.x || (a.key < b.key ? -1 : 1));
    const drawn = [];
    sorted.forEach((p, i) => drawn.push(i ? Math.max(p.x, drawn[i - 1] + gap) : p.x));
    // Re-centre the stack on where the group really is.
    const shift = sorted.reduce((t, p, i) => t + (drawn[i] - p.x), 0) / n;
    sorted.forEach((p, i) => out.set(p.key, { dx: Math.round(drawn[i] - p.x - shift), n, rank: i }));
  }
  return out;
}

/**
 * The age, short enough for a fanned-out label: "4 min ago" → "4m", "5h ago" →
 * "5h", "Yesterday" → "1d", "3 days ago" → "3d". "now" stays "now".
 */
export function shortAgo(s) {
  const t = String(s || '');
  if (t === 'Yesterday') return '1d';
  const m = /^(\d+)\s*(min|h|days?)\b/.exec(t);
  if (!m) return t;
  return `${m[1]}${m[2] === 'min' ? 'm' : m[2] === 'h' ? 'h' : 'd'}`;
}

/* ------------------------------------------------------------ chooser -- */

/**
 * Keyboard movement in the icon grid: the index to move to from `i` for an
 * arrow key, given `cols` columns and `n` visible cells. Clamped, never wraps
 * off either end. Null for a key that is not a movement.
 */
export function gridMove(i, key, cols, n) {
  if (n <= 0) return null;
  const c = Math.max(1, cols | 0);
  const at = i < 0 ? 0 : i;
  const to = key === 'ArrowRight' ? at + 1 : key === 'ArrowLeft' ? at - 1
    : key === 'ArrowDown' ? at + c : key === 'ArrowUp' ? at - c
      : key === 'Home' ? 0 : key === 'End' ? n - 1 : null;
  if (to == null) return null;
  if (i < 0) return 0;
  return Math.min(n - 1, Math.max(0, to));
}

const firstWord = (s) => String(s || '').split(/\s+/)[0];

/** The grid's cells, in the order given. One listbox, roving tabindex. */
export function gridHtml(icons, ids, picked) {
  const by = new Map((icons || []).map((i) => [i.id, i]));
  const list = ids.map((id) => by.get(id)).filter(Boolean);
  const focusAt = Math.max(0, list.findIndex((i) => i.id === picked));
  return list.map((i, k) =>
    `<button class="mi-ic${picked === i.id ? ' on' : ''}" data-mi-icon="${esc(i.id)}" type="button" role="option"
      aria-selected="${picked === i.id ? 'true' : 'false'}" tabindex="${k === focusAt ? '0' : '-1'}"
      title="${esc(i.label)}" aria-label="${esc(i.label)}">${esc(i.emoji)}</button>`).join('');
}

/** The tab row: Suggested, Recent (when there are any), All, then categories. */
export function tabsHtml(catalog, cat, hasRecent) {
  const tabs = [{ key: SUGGESTED, word: 'Suggested' }, ...(hasRecent ? [{ key: RECENT, word: 'Recent' }] : []),
    { key: 'all', word: 'All' }, ...((catalog && catalog.cats) || [])];
  return tabs.map((c) =>
    `<button class="mi-chip${c.key === cat ? ' on' : ''}" data-mi-cat="${esc(c.key)}" type="button" role="tab"
      aria-selected="${c.key === cat ? 'true' : 'false'}">${esc(c.word)}</button>`).join('');
}

/**
 * THE CHOOSER. A bottom sheet on a phone, a centred panel on a desktop:
 *
 *   header (does not scroll) — the person switcher when you may edit more
 *     than one person, "Icon for <Name>" beside a live preview of the marker
 *     on a light and a dark map tile, the search box and the tab row;
 *   body (scrolls) — the grid, then the one optional accent row;
 *   footer (does not scroll) — Remove icon as a quiet text button, then
 *     Cancel and Save, so Save is always on screen.
 *
 * Rendered whole when it opens or the person changes; afterwards the grid,
 * the choice and the preview are updated in place so a half-typed search
 * survives.
 *
 * `d`: { person, people: [{ key, name, glyph, pet }], catalog, draft: { icon, ring },
 *        preview, q, cat, recent: ids, stored: bool }
 */
export function iconSheetHtml(d) {
  const { person, catalog, draft } = d;
  const pet = person.kind === 'tracker';
  const cat = d.cat || SUGGESTED;
  const recent = d.recent || [];
  const ids = filterIcons(catalog.icons, d.q || '', cat, { suggested: suggestedIds(catalog, pet), recent });
  const name = firstWord(person.name || person.key);
  const who = (d.people || []).length > 1
    ? `<div class="mi-who" role="tablist" aria-label="Whose icon">${d.people.map((x) =>
      `<button class="mi-whob${x.key === person.key ? ' on' : ''}" data-mi-person="${esc(x.key)}" type="button" role="tab"
        aria-selected="${x.key === person.key ? 'true' : 'false'}"><span class="mi-whog${x.pet ? ' pet' : ''}" aria-hidden="true"${x.hue ? ` style="--h:${esc(x.hue)}"` : ''}>${x.glyph}</span>
        <s>${esc(firstWord(x.name))}</s></button>`).join('')}</div>`
    : '';
  const accents = [{ key: '', word: 'Automatic', hue: null }, ...(catalog.rings || [])].map((r) =>
    `<button class="mi-ring${(draft.ring || '') === r.key ? ' on' : ''}" data-mi-ring="${esc(r.key)}" type="button"
      aria-pressed="${(draft.ring || '') === r.key ? 'true' : 'false'}" aria-label="${esc(r.word)}" title="${esc(r.word)}"${r.hue ? ` style="--h:${esc(r.hue)}"` : ''}><i></i></button>`).join('');
  return `<div class="mi-sheet" role="dialog" aria-modal="true" aria-labelledby="mi-title" tabindex="-1">
    <div class="mi-head">
      ${who}
      <div class="mi-top">
        <div class="mi-titles">
          <h3 id="mi-title">Icon for ${esc(name)}</h3>
          <s>${pet ? 'Pets get animals first' : 'On the map and in alerts'}</s>
        </div>
        <div class="mi-preview" id="mi-preview" aria-label="Preview">${d.preview || ''}</div>
      </div>
      <input class="mi-q" id="mi-q" type="search" value="${esc(d.q || '')}" placeholder="Search icons — dog, rocket, pizza"
        autocomplete="off" enterkeyhint="search" aria-label="Search icons" aria-controls="mi-grid">
      <div class="mi-chips" role="tablist" aria-label="Categories" id="mi-chips">${tabsHtml(catalog, cat, recent.length > 0)}</div>
    </div>
    <div class="mi-body" id="mi-body">
      ${photoRowHtml(person, draft, d.uploading)}
      <div class="mi-grid" id="mi-grid" role="listbox" aria-label="Icons">${gridHtml(catalog.icons, ids, draft.icon)}</div>
      <p class="mi-none" id="mi-none"${ids.length ? ' hidden' : ''}>Nothing matches that. Try “dog”, “car” or “star”.</p>
      <div class="mi-accent">
        <em>Accent</em>
        <div class="mi-rings" role="group" aria-label="Accent colour">${accents}</div>
      </div>
    </div>
    <div class="mi-foot">
      <p class="people-err" id="mi-err" hidden></p>
      <div class="mi-acts">
        <button class="mi-reset" data-mi-reset="1" type="button"${d.stored ? '' : ' disabled'}>Remove icon (use initials)</button>
        <span class="mi-sp"></span>
        <button class="mi-cancel" data-map-cancel="1" type="button">Cancel</button>
        <button class="mi-save" data-mi-save="1" type="button">Save</button>
      </div>
    </div>
  </div>`;
}

/**
 * THE PHOTO ROW, first in the chooser's body. With a photo stored: the map
 * version as a tile you pick like any icon (it shows "on" while the map uses
 * it), Replace and Remove. Without: Add photo. The file input sits inside its
 * label, so a tap opens the camera roll with no script in between.
 *
 * `draft.photo` is the choice being made; `person.photo` what is stored.
 */
export function photoRowHtml(person, draft, uploading = false) {
  const ph = person && person.photo;
  const on = !!(ph && draft && draft.photo);
  const name = firstWord(person && (person.name || person.key));
  const tile = ph
    ? `<button class="mi-phtile${on ? ' on' : ''}" data-mi-photo="1" type="button" aria-pressed="${on ? 'true' : 'false'}"
        aria-label="Use ${esc(name)}’s photo" title="Photo"><img src="${esc(ph.map)}" alt="" draggable="false" data-pho="1"></button>`
    : '<span class="mi-phtile empty" aria-hidden="true">📷</span>';
  const words = uploading ? 'Uploading…'
    : !ph ? 'Upload one from your camera roll'
      : on ? 'On the map' : 'Tap it to use it on the map';
  return `<div class="mi-photo${uploading ? ' busy' : ''}" id="mi-photo">
    ${tile}
    <span class="mi-phwords"><b>Photo</b><s>${esc(words)}</s></span>
    <label class="mi-phup${uploading ? ' disabled' : ''}">${ph ? 'Replace' : 'Add photo'}<input type="file" accept="image/*" data-mi-upload="1" hidden${uploading ? ' disabled' : ''}></label>
    ${ph ? `<button class="mi-phdel" data-mi-photodel="1" type="button"${uploading ? ' disabled' : ''}>Remove</button>` : ''}
  </div>`;
}

/**
 * The preview: the marker exactly as the map draws it, on a light street-like
 * tile and on a dark satellite-like one.
 */
export function previewHtml(pin) {
  return `<div class="mi-tile light"><div class="mi-pin">${pin}</div></div>`
    + `<div class="mi-tile dark"><div class="mi-pin">${pin}</div></div>`;
}
