/*
 * MAP LOOK, the browser half: a person's marker and row glyph (their photo,
 * or a clean initials disc in their accent colour when there is none), the
 * "Look" chooser (photo row + accent colour), and the fan-out that keeps two
 * people at the same spot from hiding each other.
 *
 * THE MARKER IS THE GLYPH. No pin body: the photo as supplied, or a round
 * initials disc in the accent, floating on the map with a drop shadow that
 * keeps it legible on street and satellite tiles alike. State is carried by
 * the glyph itself — faded and grey when old, lifted with a soft glow when
 * selected, greyed with a pause badge when paused, a paw badge on a pet — and
 * a small name/age label sits under it. The accent colour (stored as `ring`,
 * its name from when it was a ring) is the disc, the dot on that label and
 * the glow.
 *
 * A /api/v1/people row already carries its own `photo` ({ v, map, full }) and
 * resolved `ring` ({ key, hue }), so drawing the map needs nothing from here
 * but the markup. The accent list is the server's (src/person-accent.ts),
 * fetched once when the chooser first opens.
 *
 * Pure functions only — createMapTab in map-view.js owns the state.
 */
import { esc } from './parts.js?v=103';

/** The member's accent hue if they chose one, else the positional `fallback`. */
export const ringHue = (p, fallback) => (p && p.ring && typeof p.ring.hue === 'string' ? p.ring.hue : fallback);

/*
 * PHOTOS (src/avatars.ts). A row carries `photo` ({ v, map, full }) when one
 * is stored. A photo that fails to load is remembered here for the life of
 * the page, and every later render falls back to the initials — a pin is
 * never a broken-image box.
 */
const FAILED = new Set();

/** The photo URL to draw for `p` at `size`, or null (none, or it failed to load). */
export function photoOf(p, size = 'map') {
  const ph = p && p.photo;
  const u = ph && typeof ph[size] === 'string' ? ph[size] : null;
  return u && !FAILED.has(u) ? u : null;
}

/** An <img> of ours failed: never draw that URL again this page. True if it was new. */
export function photoFailed(url) {
  if (!url || FAILED.has(url)) return false;
  FAILED.add(url);
  return true;
}

/** Which of the two a marker or avatar draws: 'pho' or 'ini'. */
export const glyphKind = (p) => (photoOf(p) ? 'pho' : 'ini');

/**
 * What a marker or an avatar shows: the photo, else the initials. `pho` is
 * the artwork as supplied; `ini` is a disc in the accent (styles.css).
 */
export function glyphHtml(p, initials) {
  const u = photoOf(p);
  return u
    ? `<b class="pho"><img src="${esc(u)}" alt="" decoding="async" draggable="false" data-pho="1"></b>`
    : `<b class="ini">${esc(initials)}</b>`;
}

/* ------------------------------------------------------------ overlap -- */

/**
 * OVERLAP. People within `radius` pixels of each other on screen are fanned
 * out side by side, centred on the group, so a household at Home shows every
 * face instead of one marker on top of the rest. Greedy and order-stable (the
 * order is the list's), so the same people at the same spot always land in
 * the same slots. Returns key → { dx: horizontal pixel offset, n: how many
 * share the spot } — `n === 1` is a loner, drawn exactly where it is.
 *
 * 50 px apart: each marker's 44 px tap target stays its own, and the labels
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

const firstWord = (s) => String(s || '').split(/\s+/)[0];

/**
 * THE CHOOSER. A bottom sheet on a phone, a centred panel on a desktop:
 *
 *   header (does not scroll) — the person switcher when you may edit more
 *     than one person, "Look for <Name>" beside a live preview of the marker
 *     on a light and a dark map tile;
 *   body (scrolls) — the photo row, then the accent row;
 *   footer (does not scroll) — Cancel and Save, so Save is always on screen.
 *
 * Rendered whole when it opens or the person changes; afterwards the choice
 * and the preview are updated in place.
 *
 * `d`: { person, people: [{ key, name, glyph, pet, hue }], rings: [{ key, word, hue }],
 *        draft: { ring }, preview, glyph, hue, uploading }
 */
export function lookSheetHtml(d) {
  const { person, draft } = d;
  const name = firstWord(person.name || person.key);
  const who = (d.people || []).length > 1
    ? `<div class="mi-who" role="tablist" aria-label="Whose look">${d.people.map((x) =>
      `<button class="mi-whob${x.key === person.key ? ' on' : ''}" data-mi-person="${esc(x.key)}" type="button" role="tab"
        aria-selected="${x.key === person.key ? 'true' : 'false'}"><span class="mi-whog${x.pet ? ' pet' : ''}" aria-hidden="true"${x.hue ? ` style="--h:${esc(x.hue)}"` : ''}>${x.glyph}</span>
        <s>${esc(firstWord(x.name))}</s></button>`).join('')}</div>`
    : '';
  const accents = [{ key: '', word: 'Automatic', hue: null }, ...(d.rings || [])].map((r) =>
    `<button class="mi-ring${(draft.ring || '') === r.key ? ' on' : ''}" data-mi-ring="${esc(r.key)}" type="button"
      aria-pressed="${(draft.ring || '') === r.key ? 'true' : 'false'}" aria-label="${esc(r.word)}" title="${esc(r.word)}"${r.hue ? ` style="--h:${esc(r.hue)}"` : ''}><i></i></button>`).join('');
  return `<div class="mi-sheet" role="dialog" aria-modal="true" aria-labelledby="mi-title" tabindex="-1">
    <div class="mi-head">
      ${who}
      <div class="mi-top">
        <div class="mi-titles">
          <h3 id="mi-title">Look for ${esc(name)}</h3>
          <s>${person.kind === 'tracker' ? 'A photo and a colour for the map' : 'On the map and in the list'}</s>
        </div>
        <div class="mi-preview" id="mi-preview" aria-label="Preview">${d.preview || ''}</div>
      </div>
    </div>
    <div class="mi-body" id="mi-body">
      ${photoRowHtml(person, d.glyph, d.hue, d.uploading)}
      <div class="mi-accent">
        <em>Accent</em>
        <div class="mi-rings" role="group" aria-label="Accent colour">${accents}</div>
      </div>
    </div>
    <div class="mi-foot">
      <p class="people-err" id="mi-err" hidden></p>
      <div class="mi-acts">
        <span class="mi-sp"></span>
        <button class="mi-cancel" data-map-cancel="1" type="button">Cancel</button>
        <button class="mi-save" data-mi-save="1" type="button">Save</button>
      </div>
    </div>
  </div>`;
}

/**
 * THE PHOTO ROW, first in the chooser's body: the person as the map draws
 * them now (`glyph`: their photo, or their initials until they have one),
 * Replace/Add photo, and Remove when one is stored. The file input sits inside
 * its label, so a tap opens the camera roll with no script in between. A
 * photo is saved the moment it is uploaded or removed — only the accent waits
 * for Save.
 */
export function photoRowHtml(person, glyph, hue, uploading = false) {
  const ph = person && person.photo;
  const words = uploading ? 'Uploading…' : ph ? 'On the map' : 'No photo yet';
  return `<div class="mi-photo${uploading ? ' busy' : ''}" id="mi-photo">
    <span class="mi-phtile" aria-hidden="true" style="--h:${esc(hue)}">${glyph}</span>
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
