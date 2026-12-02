/*
 * Where an open Claude session sits: at the latest message, like a chat app.
 *
 * WHY. The page used to decide "follow or not" by measuring the distance to
 * the bottom at the moment of each repaint. Anything that grew the page in
 * between — an image arriving after its <img> was painted, a lazy iframe, the
 * repaint itself re-creating every image at zero height — made that
 * measurement say "the reader has scrolled up", so following stopped and the
 * session sat wherever the page happened to be, often near the first message.
 *
 * NOW the reader's position is a STATE (`pinned`), changed only by the reader:
 * a scroll that ends at the bottom pins, a scroll away from it unpins, and a
 * scroll the page caused itself is ignored. While pinned, every size change of
 * the transcript re-pins (images, streamed text, cards). While unpinned nothing
 * moves and a "Latest" pill offers the jump instead.
 *
 * The core below takes its scroller as three functions, so it is tested with
 * plain objects (test/claude-scroll.test.mjs); `followDom` is the browser glue.
 */
export const NEAR_PX = 80;
/** How long after the page scrolls itself a scroll event is still assumed to be ours. */
export const AUTO_MS = 300;

export const atBottom = (m, near = NEAR_PX) => m.height - (m.top + m.client) <= near;

export class Follow {
  /**
   * @param {object} o
   * @param {() => {top:number, height:number, client:number}} o.metrics
   * @param {(y:number) => void} o.scrollTo
   * @param {() => number|null} [o.landing]  where "the latest" is, if not the very bottom (a pending card's top)
   * @param {(show:boolean) => void} [o.pill]
   * @param {() => number} [o.now]
   */
  constructor(o) {
    this.o = o;
    this.pinned = true;
    this.lastAuto = -Infinity;
    this.hold = null; // { y: () => number, at: number } while a card the reader toggled must stay put
  }

  now() { return this.o.now ? this.o.now() : Date.now(); }

  target() {
    const m = this.o.metrics();
    const bottom = Math.max(0, m.height - m.client);
    const land = this.o.landing?.();
    return land == null ? bottom : Math.max(0, Math.min(bottom, land));
  }

  jump() {
    this.lastAuto = this.now();
    this.o.scrollTo(this.target());
    this.o.pill?.(false);
  }

  /** A session was opened (or re-opened): land on the latest, and follow. */
  open() { this.pinned = true; this.hold = null; this.jump(); }

  /** The pill: the reader asked to go down. */
  latest() { this.pinned = true; this.jump(); }

  /** A scroll event. Only the reader's own scrolls change `pinned`. */
  scrolled() {
    const m = this.o.metrics();
    if (atBottom(m)) { this.pinned = true; this.o.pill?.(false); return; }
    if (this.now() - this.lastAuto < AUTO_MS) return;
    this.pinned = false;
  }

  /** The reader is about to expand or collapse something whose top is `y()` (viewport px). */
  holdAt(y) { this.hold = { y, at: y(), t: this.now() }; }

  /** The transcript was repainted or changed size. */
  changed() {
    const h = this.hold;
    this.hold = null;
    const y = h && this.now() - h.t < 1000 ? h.y() : null; // a click that toggled nothing expires
    if (y != null) {
      // Keep the toggled card where it was on screen; that is the whole point of a toggle.
      const d = y - h.at;
      if (d) { this.lastAuto = this.now(); this.o.scrollTo(this.o.metrics().top + d); }
      this.pinned = atBottom(this.o.metrics());
      this.o.pill?.(!this.pinned);
      return;
    }
    if (this.pinned) { this.jump(); return; }
    this.o.pill?.(!atBottom(this.o.metrics()));
  }
}

/**
 * The browser glue. The page itself scrolls (phone and the desktop split view
 * alike: the split view's sidebar is sticky, the transcript is the document).
 * @param {object} el  { watch: Element[], pend: Element|null, pill: Element|null, root: Element }
 */
export function followDom({ watch, pend, pill, root }) {
  const se = document.scrollingElement || document.documentElement;
  const f = new Follow({
    metrics: () => ({ top: se.scrollTop, height: se.scrollHeight, client: innerHeight }),
    scrollTo: (y) => { se.scrollTop = y; },
    landing: () => {
      const card = pend?.querySelector('form[data-rid]');
      return card ? card.getBoundingClientRect().top + se.scrollTop - 12 : null;
    },
    pill: (show) => { if (pill) pill.hidden = !show; },
  });
  const onScroll = () => f.scrolled();
  addEventListener('scroll', onScroll, { passive: true });
  // The window itself changing height (a keyboard, CasaHub's native composer
  // growing a line) is a size change too: a pinned reader stays at the latest.
  const onResize = () => f.changed();
  addEventListener('resize', onResize);
  // Size changes of anything that can grow under the reader: images loading,
  // streamed text, approval cards, a repaint.
  const ro = new ResizeObserver(() => f.changed());
  for (const w of watch) if (w) ro.observe(w);
  // A tool card toggled by the reader stays where it is on screen.
  const onToggleIntent = (ev) => {
    const s = ev.target.closest?.('summary');
    if (!s || !root.contains(s)) return;
    f.holdAt(() => (s.isConnected ? s.getBoundingClientRect().top : null));
  };
  root.addEventListener('click', onToggleIntent, true);
  // An <img> painted before its bytes arrive: its load is a resize, which the
  // observer already sees; listening here too covers a browser that batches it.
  const onLoad = (ev) => { if (ev.target.tagName === 'IMG' || ev.target.tagName === 'IFRAME') f.changed(); };
  root.addEventListener('load', onLoad, true);
  f.stop = () => {
    removeEventListener('scroll', onScroll);
    removeEventListener('resize', onResize);
    ro.disconnect();
    root.removeEventListener('click', onToggleIntent, true);
    root.removeEventListener('load', onLoad, true);
  };
  return f;
}
