/*
 * The level slider (light brightness on the Home tiles), in two halves.
 *
 *  1. `createLevelControl` — NO DOM. Everything that decides what is sent and
 *     what is shown: throttled sends, "latest value wins", one request in
 *     flight, the final value always sent on release, holding the shown value
 *     against state echoes until the server reports what was sent (`active`,
 *     `echo`), and snapping back only on a real failure. It
 *     takes its clock and its send function as arguments, so test/slider.test.mjs
 *     drives it with a fake clock and never sleeps.
 *  2. Pure geometry (`levelFromX`, `thumbX`) that maps a finger to a level and a
 *     level back to a thumb, using the SAME inset, so the thumb sits under the
 *     finger. (The old code mapped x/width but drew the thumb inset by 9px, so
 *     it was off the finger by up to 9 levels on a 100px track.)
 *
 * app.js owns the pointer events and the markup; styles.css owns the look.
 *
 * Why it exists (found 2026-12-03): the old slider (a) sent nothing until the
 * finger lifted, (b) was re-rendered from under the finger by every state push
 * anywhere in the house (renderHome rebuilds Home's innerHTML 120 ms after any
 * push), losing pointer capture and snapping the thumb back, (c) was 22px tall,
 * (d) sent whatever value a pointercancel (a scroll starting) left behind, and
 * (e) failed silently: the thumb stayed where the finger left it.
 */

export const THUMB = 22;              // px, visual thumb diameter; the hit area is the 44px-tall track

/** Level (1..100) for a finger at `clientX` over a track `rect`, thumb inset on both ends. */
export function levelFromX(clientX, rect, { min = 1, max = 100, grab = 0 } = {}) {
  const span = Math.max(1, rect.width - THUMB);
  const f = (clientX - grab - rect.left - THUMB / 2) / span;
  return Math.max(min, Math.min(max, Math.round(min + f * (max - min))));
}

/** Where the thumb's centre sits (px from the track's left) for a level. */
export function thumbX(level, width, { min = 1, max = 100 } = {}) {
  return THUMB / 2 + (width - THUMB) * ((level - min) / (max - min));
}

export const clampLevel = (v, min = 1, max = 100) => Math.max(min, Math.min(max, Math.round(v)));

/** Is this pointer movement (from where the touch landed) a slide, a scroll, or not yet either?
    A slide must be mostly sideways: going live on 4px of x alone (the first version) let a
    diagonal start send a value, after which the browser took the touch for a vertical
    scroll (pointercancel) and the thumb jumped back — Devon's "the first try glitches". */
export function intent(dx, dy, slop = 4) {
  const ax = Math.abs(dx), ay = Math.abs(dy);
  if (ax >= slop && ax > ay) return 'slide';
  if (ay >= slop && ay >= ax) return 'scroll';
  return null;
}

/** Level (1..100) a Home Assistant light state stands for, or null (off, unavailable, no brightness). */
export function levelOfState(s) {
  const b = s?.attributes?.brightness;
  return s?.state === 'on' && typeof b === 'number' ? Math.max(1, Math.round((b / 255) * 100)) : null;
}

/**
 * @param {object} o
 * @param {(v:number)=>Promise<boolean>} o.send   resolves true on success; false or a throw is a failure
 * @param {()=>number} o.now
 * @param {(fn:()=>void, ms:number)=>any} o.setTimer
 * @param {(h:any)=>void} o.clearTimer
 * @param {number} [o.interval]  minimum ms between two sends while dragging
 * @param {number} [o.settle]    after the last send is accepted, the longest the shown value is held
 *                               while waiting for the server to report it (`echo`)
 * @param {(v:number)=>void} [o.onValue]   the value to SHOW changed (optimistic, or a snap-back)
 * @param {(v:number)=>void} [o.onFail]    a send failed; v is what to show again
 */
export function createLevelControl({ send, now, setTimer, clearTimer, interval = 120, settle = 5000, onValue = () => {}, onFail = () => {} }) {
  let shown = null;          // what the thumb shows
  let start = null;          // the server's value when the drag began
  let lastOk = null;         // the last value the server accepted
  let latest = null;         // newest value asked for
  let sent = null;           // newest value dispatched
  let inflight = false;
  let timer = null;
  let lastAt = -Infinity;
  let dragging = false;
  let failed = false;
  let sentAny = false;       // this gesture changed the light (or asked to)
  // After release the control keeps owning the tile until the server REPORTS the value it
  // was sent (`echo`), or `settle` ms pass. Not a fixed window: Home Assistant echoes the
  // old brightness, intermediate ones, or the new one late, depending on the light, and a
  // fixed window let a late stale echo move the thumb back.
  let holdUntil = 0;
  let waiters = [];

  const show = (v) => { shown = v; onValue(v); };
  const finished = () => !dragging && !inflight && !timer && (failed || latest === sent);
  const wake = () => { if (!finished()) return; const w = waiters; waiters = []; for (const r of w) r({ ok: !failed, value: shown }); };
  const settled = () => { if (finished() && !failed && sentAny) holdUntil = now() + settle; };

  const fail = () => {
    failed = true;
    clearTimer(timer); timer = null;
    const back = lastOk ?? start;
    latest = sent = back;
    holdUntil = 0;
    if (back != null) show(back);
    onFail(back);
  };

  const fire = () => {
    timer = null;
    if (failed || latest === sent || inflight) return wake();
    inflight = true;
    sent = latest;
    sentAny = true;
    lastAt = now();
    const v = sent;
    let p; try { p = Promise.resolve(send(v)); } catch { p = Promise.resolve(false); }   // dispatched now, not a tick later
    p.then((ok) => ok === true, () => false).then((ok) => {
      inflight = false;
      if (failed) return wake();
      if (!ok) { fail(); return wake(); }
      lastOk = v;
      if (latest !== sent) schedule(); else { settled(); wake(); }
    });
  };

  const schedule = () => {
    if (failed || inflight || timer || latest === sent) return wake();
    const wait = dragging ? Math.max(0, lastAt + interval - now()) : 0;
    if (wait === 0) fire(); else timer = setTimer(fire, wait);
  };

  const ctl = {
    /** Finger down (or the first key). `value` is what the server last said. */
    begin(value) {
      dragging = true; failed = false; sentAny = false; holdUntil = 0;
      start = lastOk = latest = sent = shown = value;
    },
    /** The value under the finger. Shown now; sent on the throttle. */
    move(v) {
      if (!dragging || failed) return;
      latest = v;
      show(v);
      schedule();
    },
    /** Finger up. Resolves {ok, value} once the final value has been answered. */
    end() {
      dragging = false;
      clearTimer(timer); timer = null;
      schedule();
      settled();
      return new Promise((r) => { waiters.push(r); wake(); });
    },
    /** The browser took the touch (pointercancel). Send nothing more, but do not pretend:
        a value already on its way is where the light is going, so that is what is shown
        (and held, like a release) — snapping to the drag's start while the light moved
        anyway is the glitch this replaced. */
    cancel() {
      if (!dragging) return Promise.resolve({ ok: !failed, value: shown });
      clearTimer(timer); timer = null;
      latest = sent;
      if (!failed && sent != null && shown !== sent) show(sent);
      return ctl.end();
    },
    /** The server reported level `v` (null: off/unknown). Ends the hold once it is what was sent. */
    echo(v) {
      if (dragging || inflight || timer || !holdUntil) return;
      if (v != null && Math.abs(v - sent) <= 1) holdUntil = 0;
    },
    /** True while the control, not the server's state, owns what the tile shows: dragging,
        a send pending or in flight, or after one until the server confirms it (bounded). */
    get active() { return dragging || inflight || Boolean(timer) || now() < holdUntil; },
    get dragging() { return dragging; },
    get shown() { return shown; },
  };
  return ctl;
}
