/*
 * The Claude composer's two pieces of state that must outlive a repaint: the
 * <textarea> itself, and the draft in it.
 *
 * WHY. Live updates (an overview frame per heartbeat, the usage meter, a
 * status change) used to repaint the composer with innerHTML. The textarea
 * under Devon's thumb was thrown away and a copy focused in its place, and on
 * an iPhone that is three bugs at once: iOS's keyboard session (autocorrect,
 * dictation, marked text) stays on the dead node, so key presses do nothing
 * and half-typed words vanish; only the caret's start was carried over, so the
 * cursor jumped; and the Send button was replaced between touch and click, so
 * the tap went nowhere. The draft was also per page, not per session: leaving
 * a chat, or the foreground reload after a deploy, emptied it.
 *
 * NOW the composer is built once and PATCHED: everything above the input row
 * is redrawn freely, and the row's own nodes (textarea, attach, stop, send)
 * keep their identity and only have their attributes brought up to date. The
 * textarea's value is never written by a repaint. Drafts are kept per session
 * (`draftKey`), the text in localStorage, attachments in memory.
 *
 * Pure apart from `patchComposer`; the store takes its storage as a parameter
 * so test/composer.test.mjs runs it with a plain object.
 */

/** Which draft a Claude route types into: a session id, `ext:<runner>:<id>` or `new`. */
export function draftKey(route, ext = null) {
  if (ext) return `ext:${ext.runner}:${ext.id}`;
  const [, sub] = String(route || '').split('/');
  return sub || null;
}

const STORE_KEY = 'casa.drafts.v1';
const MAX_AGE = 30 * 24 * 3600e3;
const MAX_KEYS = 60;

/** Per-session drafts. Text is persisted; images and files live only in memory (they are megabytes). */
export class DraftStore {
  /** @param {{getItem(k:string):string|null, setItem(k:string,v:string):void}|null} storage */
  constructor(storage, now = () => Date.now()) {
    this.storage = storage;
    this.now = now;
    this.mem = new Map();
    this.saved = this.read();
  }

  read() {
    try {
      const raw = JSON.parse(this.storage?.getItem(STORE_KEY) || '{}');
      return raw && typeof raw === 'object' ? raw : {};
    } catch { return {}; }
  }

  /** The live draft object for a key; the same object every time, so a send in flight can still reach it. */
  get(key) {
    if (!key) return { text: '', images: [], files: [] };
    let d = this.mem.get(key);
    if (!d) {
      const s = this.saved[key];
      d = { text: typeof s?.text === 'string' ? s.text : '', images: [], files: [] };
      this.mem.set(key, d);
    }
    return d;
  }

  /** Persist the text of one draft (empty text removes it). */
  save(key) {
    if (!key) return;
    const d = this.mem.get(key);
    const text = d?.text || '';
    if (text.trim()) this.saved[key] = { text, at: this.now() };
    else delete this.saved[key];
    const cut = this.now() - MAX_AGE;
    const keep = Object.entries(this.saved).filter(([, v]) => v && v.at > cut).sort((a, b) => b[1].at - a[1].at).slice(0, MAX_KEYS);
    this.saved = Object.fromEntries(keep);
    try { this.storage?.setItem(STORE_KEY, JSON.stringify(this.saved)); } catch { /* private mode or full: memory still holds it */ }
  }

  /** True when any draft holds something a reload would lose (attachments are memory-only). */
  unsavedAttachments() {
    for (const d of this.mem.values()) if (d.images.length || d.files.length || d.busy) return true;
    return false;
  }
}

/**
 * What survives a failed send: the text that was sent, and whatever was typed
 * after it was cleared. Neither is ever dropped.
 */
export function restoreText(sent, typedSince) {
  if (!typedSince || !typedSince.trim()) return sent;
  if (!sent || !sent.trim()) return typedSince;
  return `${sent}\n${typedSince}`;
}

function syncAttrs(cur, next) {
  for (const a of [...cur.attributes]) if (!next.hasAttribute(a.name) && a.name !== 'style') cur.removeAttribute(a.name);
  for (const a of [...next.attributes]) if (cur.getAttribute(a.name) !== a.value) cur.setAttribute(a.name, a.value);
  // `disabled` is a property too; the attribute alone does not always move it back.
  if ('disabled' in cur) cur.disabled = next.hasAttribute('disabled');
}

/**
 * Bring container `c` to `html` (one `.ccomp` root) without replacing the
 * input row's nodes. Returns the textarea and whether it was created now (the
 * caller then fills it from the draft; a patch never touches its value).
 */
export function patchComposer(c, html) {
  const tpl = document.createElement('template');
  tpl.innerHTML = html.trim();
  const next = tpl.content.firstElementChild;
  const cur = c.firstElementChild;
  const nextRow = next?.querySelector(':scope > .crowin');
  const row = cur?.classList.contains('ccomp') ? cur.querySelector(':scope > .crowin') : null;
  if (!next || !nextRow || !row || !row.querySelector('textarea[data-input]')) {
    c.replaceChildren(...tpl.content.childNodes);
    return { ta: c.querySelector('textarea[data-input]'), fresh: true };
  }
  syncAttrs(cur, next);
  // Above the row: notes, chips, thumbnails, the slash menu. Nothing in them holds typing.
  for (const ch of [...cur.childNodes]) if (ch !== row) ch.remove();
  for (const ch of [...next.childNodes]) if (ch !== nextRow) cur.insertBefore(ch, row);
  // The row: same nodes, attributes brought up to date. A button appears or goes; none is ever swapped.
  const pick = (root, sel) => root.querySelector(`:scope > ${sel}`);
  for (const sel of ['.cattach', 'textarea[data-input]', '[data-stop]', '[data-send]']) {
    const a = pick(row, sel);
    const b = pick(nextRow, sel);
    if (a && b) {
      if (sel === 'textarea[data-input]') {
        // Never the value: it is Devon's. Placeholder and disabled only.
        for (const k of ['placeholder', 'rows']) if (a.getAttribute(k) !== b.getAttribute(k)) a.setAttribute(k, b.getAttribute(k));
        if (a.disabled !== b.hasAttribute('disabled')) a.disabled = b.hasAttribute('disabled');
      } else {
        syncAttrs(a, b);
        if (sel === '.cattach') syncAttrs(a.querySelector('input'), b.querySelector('input'));
      }
    } else if (a && !b) a.remove();
    else if (!a && b) {
      // Keep the row's order: insert before the first later sibling that exists.
      const order = ['.cattach', 'textarea[data-input]', '[data-stop]', '[data-send]'];
      const after = order.slice(order.indexOf(sel) + 1).map((s) => pick(row, s)).find(Boolean) || null;
      row.insertBefore(b, after);
    }
  }
  return { ta: pick(row, 'textarea[data-input]'), fresh: false };
}

/**
 * Whether a lost focus is the page's doing and should be given back.
 * Devon, 2026-12-02, desktop: the message box "randomly loses focus" while he
 * types. Whatever moves it (a node swapped, the box disabled for a moment by a
 * state flip, a stray repaint), the typist did not ask for it. A loss is the
 * reader's own when focus went somewhere named (`to`), when a pointer or Tab
 * came just before (`sinceUser`), or when the window itself lost focus.
 */
export function shouldRestoreFocus({ to = null, sinceUser = Infinity, windowFocused = true, sinceTyped = Infinity } = {}) {
  if (to) return false;
  if (!windowFocused) return false;
  if (sinceUser < 250) return false;
  return sinceTyped < 15_000;
}

/**
 * Wire the guard once. `find()` returns the live textarea (or null). While the
 * user was typing, a focus lost with nothing named is restored, caret and
 * selection included, as soon as the box can take it (retrying for a few
 * seconds when it is momentarily disabled).
 */
export function guardComposerFocus(doc, win, find, { now = () => Date.now(), retryMs = 100, giveUpMs = 5000 } = {}) {
  let lastUser = -Infinity;
  let typed = -Infinity;
  let sel = null;
  let timer = null;
  const isBox = (t) => t?.matches?.('textarea[data-input]');
  const remember = (t) => { sel = { s: t.selectionStart, e: t.selectionEnd, d: t.selectionDirection || 'none' }; };
  for (const type of ['pointerdown', 'mousedown', 'touchstart']) doc.addEventListener(type, () => { lastUser = now(); }, true);
  doc.addEventListener('keydown', (ev) => { if (ev.key === 'Tab' || ev.key === 'Escape') lastUser = now(); }, true);
  doc.addEventListener('input', (ev) => { if (isBox(ev.target)) { typed = now(); remember(ev.target); } }, true);
  doc.addEventListener('keyup', (ev) => { if (isBox(ev.target)) remember(ev.target); }, true);
  doc.addEventListener('selectionchange', () => { if (isBox(doc.activeElement)) remember(doc.activeElement); });
  const give = (t0) => {
    clearTimeout(timer);
    const ta = find();
    if (doc.activeElement && doc.activeElement !== doc.body && doc.activeElement !== doc.documentElement) return; // something else holds it now: leave it
    if (ta && !ta.disabled && ta.isConnected) {
      ta.focus({ preventScroll: true });
      if (sel) { try { ta.setSelectionRange(Math.min(sel.s, ta.value.length), Math.min(sel.e, ta.value.length), sel.d); } catch { /* not selectable */ } }
      return;
    }
    if (now() - t0 < giveUpMs) timer = setTimeout(() => give(t0), retryMs);
  };
  doc.addEventListener('focusout', (ev) => {
    if (!isBox(ev.target)) return;
    const sinceTyped = now() - typed;
    if (!shouldRestoreFocus({ to: ev.relatedTarget, sinceUser: now() - lastUser, windowFocused: doc.hasFocus(), sinceTyped })) return;
    const t0 = now();
    clearTimeout(timer);
    timer = setTimeout(() => give(t0), 0);
  }, true);
  return () => clearTimeout(timer);
}

/*
 * Does Enter send in a message box? Yes on any desktop (Windows/Mac/Linux, with
 * or without a touchscreen); no on a phone/tablet with no hardware keyboard,
 * where Enter is a newline. "Touch-only" = the primary pointer is coarse AND no
 * fine pointer (mouse/trackpad/pen) exists. `(hover:hover)` was the old test and
 * is false on many Windows touch machines, so Enter stopped sending there.
 */
export function touchOnly(mm = (typeof matchMedia === 'function' ? matchMedia : null), nav = (typeof navigator === 'object' ? navigator : null)) {
  // A Windows/ChromeOS/desktop-Linux browser is never a phone, whatever it claims about its pointer
  // (remote desktop, virtual HID drivers and some webviews all report no hover / coarse).
  if (nav && /Windows NT|CrOS|X11; Linux/.test(nav.userAgent || '') && !/Android/.test(nav.userAgent)) return false;
  if (!mm) return false;
  try { return mm('(pointer:coarse)').matches && !mm('(any-pointer:fine)').matches; } catch { return false; }
}
export function enterSends(ev, mm, nav) {
  return ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing && ev.keyCode !== 229 && !touchOnly(mm, nav);
}
