/*
 * Full-screen photo viewer for Kitchen. openLightbox(src, { onRotate }) shows the
 * picture contained on a dark background. Close: tap the picture (when not zoomed),
 * the X, the dark area, or Escape. Pinch (touch), wheel or double-tap zoom, drag to pan.
 * onRotate(deg) (optional) adds turn buttons for a photo whose pixels are sideways;
 * it should resolve to the new picture URL. The overlay lives on <body>, so it sits
 * above the CasaHub shell chrome.
 */
const MAX = 6;

export function openLightbox(src, { onRotate = null, doc = globalThis.document } = {}) {
  if (!doc || doc.querySelector('.klight')) return null;
  const box = doc.createElement('div');
  box.className = 'klight';
  box.setAttribute('role', 'dialog');
  box.setAttribute('aria-modal', 'true');
  box.setAttribute('aria-label', 'Recipe photo');
  box.innerHTML = `<img class="klight-img" alt="" draggable="false">
    <button type="button" class="klight-x" aria-label="Close">✕</button>
    ${onRotate ? '<div class="klight-bar"><button type="button" data-rot="270" aria-label="Turn left">⟲</button><button type="button" data-rot="90" aria-label="Turn right">⟳</button></div>' : ''}`;
  const img = box.querySelector('img');
  img.src = src;
  let scale = 1, x = 0, y = 0;
  const apply = () => { img.style.transform = `translate(${x}px,${y}px) scale(${scale})`; };
  const reset = () => { scale = 1; x = 0; y = 0; apply(); };
  const clamp = () => {
    const w = (img.clientWidth * scale - box.clientWidth) / 2, h = (img.clientHeight * scale - box.clientHeight) / 2;
    x = Math.max(-Math.max(w, 0), Math.min(Math.max(w, 0), x));
    y = Math.max(-Math.max(h, 0), Math.min(Math.max(h, 0), y));
  };
  const close = () => { doc.removeEventListener('keydown', onKey, true); box.remove(); };
  function onKey(ev) { if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); close(); } }
  doc.addEventListener('keydown', onKey, true);

  // Pointers: one drags (when zoomed), two pinch. A press that barely moves is a tap.
  const pts = new Map();
  let start = null, pinch = null, moved = false, lastTap = 0;
  box.addEventListener('pointerdown', (ev) => {
    if (ev.target.closest('button')) return;
    pts.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
    try { box.setPointerCapture(ev.pointerId); } catch { /* not capturable */ }
    if (pts.size === 1) { moved = false; start = { x: ev.clientX, y: ev.clientY, ox: x, oy: y }; }
    if (pts.size === 2) { const [a, b] = [...pts.values()]; pinch = { d: Math.hypot(a.x - b.x, a.y - b.y) || 1, s: scale }; moved = true; }
  });
  box.addEventListener('pointermove', (ev) => {
    if (!pts.has(ev.pointerId)) return;
    pts.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
    if (pts.size >= 2 && pinch) {
      const [a, b] = [...pts.values()];
      scale = Math.max(1, Math.min(MAX, pinch.s * (Math.hypot(a.x - b.x, a.y - b.y) / pinch.d)));
      clamp(); apply();
    } else if (start) {
      const dx = ev.clientX - start.x, dy = ev.clientY - start.y;
      if (Math.hypot(dx, dy) > 6) moved = true;
      if (scale > 1) { x = start.ox + dx; y = start.oy + dy; clamp(); apply(); }
    }
  });
  const up = (ev) => {
    if (!pts.delete(ev.pointerId)) return;
    if (pts.size === 1) { const p = [...pts.values()][0]; start = { x: p.x, y: p.y, ox: x, oy: y }; pinch = null; return; }
    if (pts.size) return;
    pinch = null;
    if (scale < 1.02) reset();
    if (moved || ev.type === 'pointercancel') return;
    const now = Date.now();
    if (now - lastTap < 300) { lastTap = 0; if (scale > 1) reset(); else { scale = 2.5; clamp(); apply(); } return; }
    lastTap = now;
    // A single tap closes, unless a second one follows (double-tap zoom).
    setTimeout(() => { if (lastTap === now && scale === 1 && box.isConnected) close(); }, 310);
  };
  box.addEventListener('pointerup', up);
  box.addEventListener('pointercancel', up);
  box.addEventListener('wheel', (ev) => {
    ev.preventDefault();
    scale = Math.max(1, Math.min(MAX, scale * (ev.deltaY < 0 ? 1.15 : 1 / 1.15)));
    if (scale === 1) reset(); else { clamp(); apply(); }
  }, { passive: false });
  box.querySelector('.klight-x').addEventListener('click', close);
  box.querySelector('.klight-bar')?.addEventListener('click', async (ev) => {
    const b = ev.target.closest('[data-rot]');
    if (!b || !onRotate) return;
    b.disabled = true;
    try { const next = await onRotate(Number(b.dataset.rot)); if (next) { img.src = next; reset(); } } catch { /* the caller reports it */ }
    b.disabled = false;
  });
  doc.body.appendChild(box);
  box.querySelector('.klight-x').focus({ preventScroll: true });
  return { close };
}
