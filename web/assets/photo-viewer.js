/*
 * Full-screen photo viewer (Media: book covers, movie/TV posters; Library photos).
 *
 * Tap a picture marked data-photo and it opens edge to edge on black. Close
 * with the X, a tap on the background, a swipe down, or Esc. Swipe left/right
 * (or the arrow keys) step through the photos in the same set. Pinch or
 * double-tap zooms. The thumbnail shows at once while the full-resolution
 * picture loads; a picture that will not load says so, never a blank screen.
 *
 * Landscape photo on a phone held upright: shown rotated 90 degrees so it
 * fills the screen as if the phone were turned. A small toggle turns that off
 * and on for this view; a device that really is in landscape never rotates.
 * (The CasaHub app is portrait-only on iPhone, so the CSS rotation is the
 * only way a wide photo can fill that screen.)
 *
 * The decisions are pure and exported so test/photo-viewer.test.mjs runs them
 * in Node; openPhotos() / wirePhotos() are the DOM half.
 */

/** Movie/TV art takes a width; ask for the biggest. Anything else opens as is. */
export function fullUrl(src) {
  const s = String(src || '');
  if (!s.startsWith('/api/v1/s/movies/img/')) return s;
  return /([?&])w=\d+/.test(s) ? s.replace(/([?&])w=\d+/, '$1w=1920') : `${s}${s.includes('?') ? '&' : '?'}w=1920`;
}

/** Rotate only when the photo is wider than tall AND the device is taller than wide AND the person has not turned it off. */
export function shouldRotate({ iw, ih, vw, vh, enabled = true }) {
  return !!enabled && iw > 0 && ih > 0 && iw > ih && vh > vw;
}

/** Can a rotation toggle mean anything right now? (landscape photo on an upright device) */
export const canRotate = (o) => shouldRotate({ ...o, enabled: true });

/** Next index in a set, or the same one at either end (no wrap). */
export function stepIndex(i, n, dir) {
  const j = i + dir;
  return j < 0 || j >= n ? i : j;
}

/**
 * What a finished one-finger drag means, in SCREEN axes (dx, dy px), when not zoomed in:
 * 'next' (swipe left), 'prev' (swipe right), 'close' (swipe down), or null (a wobble).
 */
export function swipeAction(dx, dy, { min = 60 } = {}) {
  const ax = Math.abs(dx), ay = Math.abs(dy);
  if (Math.max(ax, ay) < min) return null;
  if (ay > ax) return dy > 0 ? 'close' : null;
  return dx < 0 ? 'next' : 'prev';
}

/** Clamp a zoom factor. */
export const clampZoom = (z, max = 6) => Math.min(max, Math.max(1, Number.isFinite(z) ? z : 1));

/** Keep the pan so the picture cannot be dragged off the screen. w/h = fitted size at zoom 1. */
export function clampPan(x, y, z, w, h) {
  const mx = Math.max(0, (w * z - w) / 2), my = Math.max(0, (h * z - h) / 2);
  return [Math.min(mx, Math.max(-mx, x)), Math.min(my, Math.max(-my, y))];
}

/** Screen drag (dx, dy) into the rotated frame's own axes (frame turned 90deg clockwise: x = screen y, y = -screen x). */
export function toFrame(dx, dy, rotated) { return rotated ? [dy, -dx] : [dx, dy]; }

const CSS_ID = 'pv-css';
const CSS = `
.pv{position:fixed;left:0;top:0;width:100vw;height:100vh;height:100dvh;z-index:10000;background:#000;color:#fff;overflow:hidden;
  touch-action:none;overscroll-behavior:none;user-select:none;-webkit-user-select:none;-webkit-touch-callout:none}
.pv-frame{position:absolute;left:50%;top:50%;width:100vw;height:100vh;height:100dvh;transform:translate(-50%,-50%)}
.pv.rot .pv-frame{width:100vh;width:100dvh;height:100vw;transform:translate(-50%,-50%) rotate(90deg)}
.pv-pan{position:absolute;inset:0;transform-origin:50% 50%;will-change:transform}
.pv-pan img{position:absolute;inset:0;width:100%;height:100%;object-fit:contain;-webkit-user-drag:none;pointer-events:none}
.pv-pan img.full{opacity:0;transition:opacity .2s}.pv-pan img.full.in{opacity:1}
.pv-msg{position:absolute;left:0;right:0;top:50%;transform:translateY(-50%);text-align:center;padding:0 24px;font:500 16px/1.4 system-ui,sans-serif;color:#fff}
.pv-b{position:absolute;z-index:2;width:44px;height:44px;border-radius:22px;border:0;background:#ffffff26;color:#fff;font:600 22px/44px system-ui;text-align:center;padding:0;
  -webkit-backdrop-filter:blur(12px);backdrop-filter:blur(12px)}
.pv-b[hidden]{display:none}
.pv-x{top:calc(env(safe-area-inset-top,0px) + 12px);right:calc(env(safe-area-inset-right,0px) + 12px)}
.pv-r{top:calc(env(safe-area-inset-top,0px) + 12px);left:calc(env(safe-area-inset-left,0px) + 12px)}
.pv-r svg{width:22px;height:22px;vertical-align:middle;stroke:#fff;fill:none;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}
.pv-r.off{opacity:.55}
.pv-n{position:absolute;z-index:2;left:0;right:0;bottom:calc(env(safe-area-inset-bottom,0px) + 14px);text-align:center;font:500 13px system-ui;color:#ffffffcc}
@media (hover:hover){.pv-b:hover{background:#ffffff40}}
`;

const ROT_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 4v7h-7"/></svg>';

/**
 * Open the viewer. photos: [{src, thumb?}] (src = full-resolution URL), index: where to start.
 * Returns { close() }. Only one viewer at a time.
 */
export function openPhotos(photos, index = 0, { doc = document, win = window } = {}) {
  const list = (photos || []).filter((p) => p && p.src);
  if (!list.length || doc.querySelector('.pv')) return { close() {} };
  if (!doc.getElementById(CSS_ID)) { const st = doc.createElement('style'); st.id = CSS_ID; st.textContent = CSS; doc.head.appendChild(st); }

  const root = doc.createElement('div');
  root.className = 'pv'; root.setAttribute('role', 'dialog'); root.setAttribute('aria-modal', 'true'); root.setAttribute('aria-label', 'Photo');
  root.innerHTML = `<div class="pv-frame"><div class="pv-pan"></div></div>
    <button class="pv-b pv-x" type="button" aria-label="Close">✕</button>
    <button class="pv-b pv-r" type="button" aria-label="Rotate photo" hidden>${ROT_ICON}</button>
    <div class="pv-n"></div>`;
  doc.body.appendChild(root);
  const pan = root.querySelector('.pv-pan'), rotBtn = root.querySelector('.pv-r'), count = root.querySelector('.pv-n');

  // The page behind must not scroll (iOS: a fixed body keeps it where it was).
  const body = doc.body, prev = { ov: body.style.overflow, pos: body.style.position, top: body.style.top, w: body.style.width };
  const scrollY = win.scrollY || 0;
  body.style.overflow = 'hidden'; body.style.position = 'fixed'; body.style.top = `-${scrollY}px`; body.style.width = '100%';

  let i = Math.min(Math.max(0, index | 0), list.length - 1);
  let rotEnabled = true, z = 1, px = 0, py = 0, nat = null, gone = false;

  const vp = () => { const v = win.visualViewport; return { vw: Math.round(v?.width || win.innerWidth), vh: Math.round(v?.height || win.innerHeight) }; };
  const rotated = () => !!nat && shouldRotate({ iw: nat.w, ih: nat.h, ...vp(), enabled: rotEnabled });
  const apply = () => {
    const { vw, vh } = vp();
    const [w, h] = rotated() ? [vh, vw] : [vw, vh];
    let fw = w, fh = h;
    if (nat) { const s = Math.min(w / nat.w, h / nat.h); fw = nat.w * s; fh = nat.h * s; }
    [px, py] = clampPan(px, py, z, fw, fh);
    pan.style.transform = `translate(${px}px,${py}px) scale(${z})`;
  };
  const layout = () => {
    root.classList.toggle('rot', rotated());
    rotBtn.hidden = !(nat && canRotate({ iw: nat.w, ih: nat.h, ...vp() }));
    rotBtn.classList.toggle('off', !rotEnabled);
    rotBtn.setAttribute('aria-pressed', String(rotEnabled));
    apply();
  };

  function show() {
    const p = list[i], mine = i;
    z = 1; px = 0; py = 0; nat = null;
    count.textContent = list.length > 1 ? `${i + 1} / ${list.length}` : '';
    pan.innerHTML = '';
    root.querySelector('.pv-msg')?.remove(); delete root.dataset.error;
    const thumb = doc.createElement('img'); thumb.alt = ''; thumb.draggable = false; thumb.src = p.thumb || p.src;
    pan.appendChild(thumb);
    const learn = () => { if (!nat && mine === i && thumb.naturalWidth) { nat = { w: thumb.naturalWidth, h: thumb.naturalHeight }; layout(); } };
    thumb.addEventListener('load', learn);
    if (thumb.complete) learn();
    const full = doc.createElement('img'); full.alt = ''; full.draggable = false; full.className = 'full';
    full.addEventListener('load', () => {
      if (mine !== i) return;
      nat = { w: full.naturalWidth, h: full.naturalHeight }; full.classList.add('in'); layout();
    });
    full.addEventListener('error', () => {
      if (mine !== i) return;
      pan.innerHTML = '';
      const m = doc.createElement('div'); m.className = 'pv-msg'; m.setAttribute('role', 'alert'); m.textContent = "Couldn't load this photo";
      root.appendChild(m); root.dataset.error = '1'; layout();
    });
    full.src = p.src;
    pan.appendChild(full);
    layout();
  }

  function close() {
    if (gone) return; gone = true;
    root.remove();
    body.style.overflow = prev.ov; body.style.position = prev.pos; body.style.top = prev.top; body.style.width = prev.w;
    win.scrollTo?.(0, scrollY);
    win.removeEventListener('keydown', onKey, true);
    win.removeEventListener('resize', layout);
    win.removeEventListener('orientationchange', layout);
    win.visualViewport?.removeEventListener('resize', layout);
  }
  const go = (dir) => { const j = stepIndex(i, list.length, dir); if (j !== i) { i = j; show(); } };

  function onKey(ev) {
    if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); close(); }
    else if (ev.key === 'ArrowLeft') { ev.preventDefault(); go(-1); }
    else if (ev.key === 'ArrowRight') { ev.preventDefault(); go(1); }
  }
  win.addEventListener('keydown', onKey, true);
  win.addEventListener('resize', layout);
  win.addEventListener('orientationchange', layout);
  win.visualViewport?.addEventListener('resize', layout);

  root.querySelector('.pv-x').addEventListener('click', (e) => { e.stopPropagation(); close(); });
  rotBtn.addEventListener('click', (e) => { e.stopPropagation(); rotEnabled = !rotEnabled; px = py = 0; layout(); });

  // Gestures: one finger = swipe (or pan when zoomed), two = pinch, a quick second tap = zoom, a lone tap on the black = close.
  const ptrs = new Map(); let start = null, pinch0 = null, lastTap = 0, moved = false;
  const dist = () => { const [a, b] = [...ptrs.values()]; return Math.hypot(a.x - b.x, a.y - b.y); };
  root.addEventListener('pointerdown', (e) => {
    if (e.target.closest('.pv-b')) return;
    root.setPointerCapture?.(e.pointerId);
    ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (ptrs.size === 1) { start = { x: e.clientX, y: e.clientY, px, py }; moved = false; }
    if (ptrs.size === 2) { pinch0 = { d: dist(), z }; start = null; moved = true; }
  });
  root.addEventListener('pointermove', (e) => {
    const p = ptrs.get(e.pointerId); if (!p) return;
    p.x = e.clientX; p.y = e.clientY;
    if (ptrs.size === 2 && pinch0) { z = clampZoom(pinch0.z * dist() / pinch0.d); apply(); return; }
    if (!start) return;
    const dx = e.clientX - start.x, dy = e.clientY - start.y;
    if (Math.hypot(dx, dy) > 8) moved = true;
    if (z > 1) { const [fx, fy] = toFrame(dx, dy, rotated()); px = start.px + fx; py = start.py + fy; apply(); }
  });
  root.addEventListener('pointerup', (e) => {
    if (!ptrs.has(e.pointerId)) return;
    const was = ptrs.size; ptrs.delete(e.pointerId);
    if (was === 2) { pinch0 = null; if (z < 1.05) { z = 1; px = py = 0; apply(); } return; }
    if (!start) return;
    const dx = e.clientX - start.x, dy = e.clientY - start.y; start = null;
    if (moved) {
      if (z === 1) { const a = swipeAction(dx, dy); if (a === 'close') close(); else if (a === 'next') go(1); else if (a === 'prev') go(-1); }
      return;
    }
    const t = Date.now();
    if (t - lastTap < 300) { lastTap = 0; z = z > 1 ? 1 : 2.5; px = py = 0; apply(); return; }
    lastTap = t;
    const onPic = !!e.target.closest?.('.pv-pan');
    if (!onPic) setTimeout(() => { if (!gone && lastTap === t) close(); }, 310);
  });
  root.addEventListener('pointercancel', (e) => { ptrs.delete(e.pointerId); start = null; pinch0 = null; });
  root.addEventListener('wheel', (e) => { e.preventDefault(); z = clampZoom(z * (e.deltaY < 0 ? 1.15 : 1 / 1.15)); if (z === 1) px = py = 0; apply(); }, { passive: false });

  show();
  return { close };
}

/**
 * One delegated listener per root: a click on an <img data-photo> opens the
 * viewer on every data-photo image in the same [data-photoset] container (or
 * just that image). data-full overrides the full-resolution URL.
 */
export function wirePhotos(root) {
  if (!root || root.dataset.photoWired) return;
  root.dataset.photoWired = '1';
  root.addEventListener('click', (ev) => {
    const im = ev.target?.closest?.('img[data-photo]');
    if (!im) return;
    ev.preventDefault(); ev.stopPropagation();
    const set = im.closest('[data-photoset]') || im.parentNode;
    const imgs = [...set.querySelectorAll('img[data-photo]')];
    const photos = imgs.map((x) => ({ src: x.dataset.full || fullUrl(x.getAttribute('src')), thumb: x.currentSrc || x.getAttribute('src') }));
    openPhotos(photos, Math.max(0, imgs.indexOf(im)));
  }, true);
}
