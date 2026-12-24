/* The desktop shell: the parts of casa that only exist because it can also
 * run in a browser window or as an installed app on a computer.
 *
 *   - the service worker (web/sw.js), registered everywhere EXCEPT inside the
 *     CasaHub iOS shell;
 *   - the install button, when the browser offers to install the app;
 *   - the keyboard: Esc closes whatever is on top, 1–9 switch tabs, the arrow
 *     keys step trips on the Map and cameras in the live view;
 *   - focus moving into a sheet when it opens and back out when it closes.
 *
 * THE NAV IS NOT BUILT HERE. The desktop sidebar is the very same `#tabs`
 * element the phone's bottom bar is, rendered by app.js from its one TABS
 * list and moved to the left by desktop.css. Anything this file needs to
 * know about tabs it reads back off that element's `[data-view]` buttons, so
 * a page added to TABS appears in the sidebar and gets a number key without
 * an edit here.
 *
 * Imported once, for its side effects, from the top of app.js. It imports
 * nothing from app.js and app.js calls nothing in it: the two meet only in
 * the DOM. Everything pure is exported so test/pwa.test.mjs can reach it in
 * Node, where there is no window and none of the wiring below runs.
 */

/** The one breakpoint. desktop.css's <link media> in index.html must match. */
export const DESKTOP = '(min-width: 1024px)';

/** The worker's URL. `?v=` is stamped with the asset hash by the image build. */
export const SW_URL = '/sw.js?v=130';

/**
 * Are we inside CasaHub, the native iOS shell?
 *
 * The shell registers a WKScriptMessageHandler named `casa`
 * (ios/Casa/WebShellView.swift) before the first page loads, which is what
 * puts `window.webkit.messageHandlers.casa` there; no browser has it. It is
 * the same marker registerDevice() in app.js already keys off. The shell sets
 * no custom user agent, so there is nothing better to look at.
 */
export function isNativeShell(win) {
  return Boolean(win?.webkit?.messageHandlers?.casa);
}

/**
 * Whether to register the service worker at all. Never in the native shell:
 * it has its own life cycle and the app must behave there exactly as it did.
 * (WKWebView without App-Bound Domains has no `navigator.serviceWorker`
 * anyway; the explicit check is so that stays true if that ever changes.)
 */
export function shouldRegisterSW(win) {
  if (!win || isNativeShell(win)) return false;
  if (!win.isSecureContext) return false;
  return Boolean(win.navigator && 'serviceWorker' in win.navigator);
}

/** `1`→first tab … `9`→ninth, read from whatever tabs are rendered. */
export function tabForKey(key, views) {
  if (!/^[1-9]$/.test(String(key))) return null;
  return views[Number(key) - 1] ?? null;
}

/** The tab list, as rendered — the only source this file has for it. */
export function renderedViews(doc) {
  return [...doc.querySelectorAll('#tabs [data-view]')].map((b) => b.dataset.view);
}

/** The next/previous index in a ring of `n`. */
export function stepIndex(at, by, n) {
  if (!n) return -1;
  return ((at + by) % n + n) % n;
}

/* ------------------------------------------------------------- wiring -- */

/* Rendered at all. Not offsetParent: that is null for anything position:fixed,
   which every overlay here is. */
const shown = (el) => Boolean(el && !el.hidden && el.getClientRects().length > 0);

function typing(t) {
  return Boolean(t?.closest?.('input, textarea, select, [contenteditable=""], [contenteditable="true"], .lvl, [role="slider"]'));
}

function activeView(doc) {
  return doc.querySelector('.view.on');
}

/** Esc: close the top-most thing, one layer per press. */
function escape(doc) {
  const $ = (id) => doc.getElementById(id);
  if (shown($('pick'))) return $('pick-no')?.click(), true;
  if (shown($('sheet'))) return $('sheet-no')?.click(), true;
  const player = $('player');
  if (player && !player.hidden) {
    const close = player.querySelector('[data-closelive]');
    if (close) close.click();
    else player.click();                     // the clip player closes on a click outside the video
    return true;
  }
  const view = activeView(doc);
  if (!view) return false;
  const cancel = view.querySelector('#map-sheet:not([hidden]) [data-map-cancel]');
  if (cancel) return cancel.click(), true;
  const allTrips = view.querySelector('.map-alltrips');
  if (allTrips && shown(allTrips)) return allTrips.click(), true;
  // A view's own layer (the New project folder picker) names its Esc button.
  const own = [...view.querySelectorAll('[data-esc]')].find(shown);
  if (own) return own.click(), true;
  const back = [...view.querySelectorAll('[data-back]')].find(shown);
  if (back) return back.click(), true;
  // A route with a detail and no back button (a person on the Map): its root.
  const route = (location.hash || '').slice(1);
  if (route.includes('/')) { location.hash = route.split('/')[0]; return true; }
  return false;
}

/** Left/right: the next camera in the live view, the next trip on the Map,
    the next tile in the camera grid. */
function arrow(doc, dir, target) {
  const player = doc.getElementById('player');
  if (player && !player.hidden && player.classList.contains('live')) {
    const others = [...player.querySelectorAll('[data-watch]')];
    if (!others.length) return false;
    /* The live view lists the OTHER cameras, in the page's order. With the
       full order from the Cameras tab the step is exact; without it (a
       camera's own page lists one), first/last is the same thing for two. */
    const order = [...doc.querySelectorAll('#view-cameras [data-cam]')].map((b) => b.dataset.cam);
    const current = player.querySelector('.livename')?.textContent?.trim();
    const names = order.length ? order : null;
    let pick = dir > 0 ? others[0] : others[others.length - 1];
    if (names) {
      const pretty = (n) => n.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
      const at = names.findIndex((n) => pretty(n) === current);
      if (at >= 0) {
        const want = names[stepIndex(at, dir, names.length)];
        pick = others.find((b) => b.dataset.watch === want) || pick;
      }
    }
    pick.click();
    return true;
  }
  const view = activeView(doc);
  if (!view) return false;
  if (view.id === 'view-map') {
    const btn = view.querySelector(`.map-tripcard [aria-label="${dir > 0 ? 'Next trip' : 'Previous trip'}"]`);
    if (btn && shown(btn)) { if (!btn.disabled) btn.click(); return true; }
    return false;
  }
  if (view.id === 'view-cameras' && target?.closest?.('.cams [data-cam]')) {
    const cams = [...view.querySelectorAll('.cams [data-cam]')];
    const at = cams.indexOf(target.closest('[data-cam]'));
    cams[stepIndex(at, dir, cams.length)]?.focus();
    return true;
  }
  return false;
}

function wireKeys(win, doc) {
  // Capture phase, so a key this file handles is not ALSO handled by a view's
  // own listener further down (the Map steps trips on its own when focus is
  // inside it — two steps per press otherwise).
  win.addEventListener('keydown', (ev) => {
    if (ev.defaultPrevented || ev.isComposing) return;
    if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
    // An open modal <dialog> (Kitchen's ingredient picker) has the keys: Escape closes it, not the page behind.
    if (doc.querySelector('dialog[open]')) return;
    let done = false;
    if (ev.key === 'Escape') {
      done = escape(doc);
    } else if (typing(ev.target)) {
      return;
    } else if (ev.key === 'ArrowLeft' || ev.key === 'ArrowRight') {
      done = arrow(doc, ev.key === 'ArrowRight' ? 1 : -1, ev.target);
    } else if (!ev.shiftKey) {
      const overlay = ['pick', 'sheet', 'player'].some((id) => { const el = doc.getElementById(id); return el && !el.hidden; });
      const view = overlay ? null : tabForKey(ev.key, renderedViews(doc));
      if (view) {
        doc.querySelector(`#tabs [data-view="${CSS.escape(view)}"]`)?.click();
        done = true;
      }
    }
    if (done) { ev.preventDefault(); ev.stopPropagation(); }
  }, true);
}

/* Focus follows the sheets on a desktop: into the safe button when one opens,
   back where it was when it closes. On a phone nothing moves. */
function wireFocus(win, doc) {
  const wide = win.matchMedia(DESKTOP);
  for (const [id, first] of [['sheet', '#sheet-no'], ['pick', '#pick-no']]) {
    const el = doc.getElementById(id);
    if (!el) continue;
    let back = null;
    new MutationObserver(() => {
      if (!wide.matches) return;
      if (!el.hidden) {
        back = doc.activeElement;
        el.querySelector(first)?.focus();
      } else if (back && doc.contains(back)) {
        back.focus();
        back = null;
      }
    }).observe(el, { attributes: true, attributeFilter: ['hidden'] });
  }
}

/* The sidebar's furniture that is not a tab: the name, and an install button
   that only exists while the browser is offering to install. */
function wireSide(win, doc) {
  const app = doc.getElementById('app');
  if (!app || doc.getElementById('side')) return;
  const side = doc.createElement('div');
  side.id = 'side';
  side.className = 'side';
  side.innerHTML = '<b class="side-name">casa</b>'
    + '<button id="side-install" class="side-install" type="button" hidden>Install app</button>';
  app.prepend(side);

  const btn = side.querySelector('#side-install');
  let offer = null;
  win.addEventListener('beforeinstallprompt', (ev) => {
    ev.preventDefault();                       // our button, not the browser's mini-bar
    offer = ev;
    btn.hidden = false;
  });
  btn.addEventListener('click', async () => {
    if (!offer) return;
    btn.hidden = true;
    offer.prompt();
    try { await offer.userChoice; } catch { /* dismissed */ }
    offer = null;
  });
  win.addEventListener('appinstalled', () => { offer = null; btn.hidden = true; });
}

function registerWorker(win) {
  if (!shouldRegisterSW(win)) return;
  const go = () => win.navigator.serviceWorker.register(SW_URL, { scope: '/' }).catch((err) => {
    // Never fatal: the app works the same without it, it just starts slower.
    console.warn('casa: service worker not registered:', err.message);
  });
  if (win.document.readyState === 'complete') go();
  else win.addEventListener('load', go, { once: true });
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  wireSide(window, document);
  wireKeys(window, document);
  wireFocus(window, document);
  registerWorker(window);
}
