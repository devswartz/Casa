/**
 * The iPhone's clock sits over the page (viewport-fit=cover). A tab starts below
 * it, but once the page moves up (a scroll, or iOS lifting it for the keyboard)
 * its heading would run under the clock. This shows a frosted strip there, the
 * height of the status bar (styles.css "#sbar"); with no inset it has no height.
 * For the keyboard iOS moves the visual viewport, not the page, and fixed
 * elements stay behind: `offsetTop` is how far, and the strip follows by it.
 */
export function stripAt(scrollY, offsetTop) {
  const dy = Math.max(0, Math.round(offsetTop || 0));
  return { on: Math.max(0, scrollY || 0) + dy > 4, dy };
}

export function installStatusBar(win = window) {
  const bar = win.document.getElementById('sbar');
  if (!bar) return;
  let queued = false;
  const draw = () => {
    queued = false;
    const { on, dy } = stripAt(win.scrollY, win.visualViewport?.offsetTop);
    bar.classList.toggle('on', on);
    bar.style.transform = dy ? `translateY(${dy}px)` : '';
  };
  const ask = () => { if (!queued) { queued = true; win.requestAnimationFrame(draw); } };
  win.addEventListener('scroll', ask, { passive: true });
  win.visualViewport?.addEventListener('scroll', ask, { passive: true });
  win.visualViewport?.addEventListener('resize', ask, { passive: true });
}
