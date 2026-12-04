/*
 * The level slider (light brightness on the Home tiles), in two halves.
 *
 *  1. `createLevelControl` — NO DOM. Everything that decides what is sent and
 *     what is shown: throttled sends, "latest value wins", one request in
 *     flight, the final value always sent on release, holding
 *     the shown value against a state echo while a drag is on or just finished (`active`), and snapping back on failure. It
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

/**
 * @param {object} o
 * @param {(v:number)=>Promise<boolean>} o.send   resolves true on success; false or a throw is a failure
 * @param {()=>number} o.now
 * @param {(fn:()=>void, ms:number)=>any} o.setTimer
 * @param {(h:any)=>void} o.clearTimer
 * @param {number} [o.interval]  minimum ms between two sends while dragging
 * @param {number} [o.settle]    ms after the last send settles during which a state echo is ignored
 * @param {(v:number)=>void} [o.onValue]   the value to SHOW changed (optimistic, or a snap-back)
 * @param {(v:number)=>void} [o.onFail]    a send failed; v is what to show again
 */
export function createLevelControl({ send, now, setTimer, clearTimer, interval = 120, settle = 1500, onValue = () => {}, onFail = () => {} }) {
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
  let echoUntil = 0;
  let waiters = [];

  const show = (v) => { shown = v; onValue(v); };
  const finished = () => !dragging && !inflight && !timer && (failed || latest === sent);
  const wake = () => { if (!finished()) return; const w = waiters; waiters = []; for (const r of w) r({ ok: !failed, value: shown }); };

  const fail = () => {
    failed = true;
    clearTimer(timer); timer = null;
    const back = lastOk ?? start;
    latest = sent = back;
    echoUntil = 0;
    if (back != null) show(back);
    onFail(back);
  };

  const fire = () => {
    timer = null;
    if (failed || latest === sent || inflight) return wake();
    inflight = true;
    sent = latest;
    lastAt = now();
    const v = sent;
    let p; try { p = Promise.resolve(send(v)); } catch { p = Promise.resolve(false); }   // dispatched now, not a tick later
    p.then((ok) => ok === true, () => false).then((ok) => {
      inflight = false;
      if (failed) return wake();
      if (!ok) { fail(); return wake(); }
      lastOk = v;
      echoUntil = now() + settle;
      if (latest !== sent) schedule(); else wake();
    });
  };

  const schedule = () => {
    if (failed || inflight || timer || latest === sent) return wake();
    const wait = dragging ? Math.max(0, lastAt + interval - now()) : 0;
    if (wait === 0) fire(); else timer = setTimer(fire, wait);
  };

  return {
    /** Finger down (or the first key). `value` is what the server last said. */
    begin(value) {
      dragging = true; failed = false;
      start = lastOk = latest = sent = shown = value;
      echoUntil = Infinity;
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
      echoUntil = now() + settle;
      clearTimer(timer); timer = null;
      schedule();
      return new Promise((r) => { waiters.push(r); wake(); });
    },
    /** A scroll took the touch: forget the drag, send nothing more, show the old value. */
    cancel() {
      dragging = false; failed = true;
      clearTimer(timer); timer = null;
      echoUntil = 0;
      if (lastOk != null) show(lastOk);
      wake();
    },
    /** True while the control, not the server's state, owns what the tile shows:
        dragging, a send pending or in flight, or inside the settle window after one. */
    get active() { return dragging || inflight || Boolean(timer) || now() < echoUntil; },
    get dragging() { return dragging; },
    get shown() { return shown; },
  };
}
