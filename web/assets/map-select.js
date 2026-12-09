/*
 * WHO IS OPEN ON THE MAP, AND WHERE THE MAP WAS BEFORE.
 *
 * Tapping a person opens their card (the bottom sheet). Closing it puts the
 * map back the way it was, unless the reader moved the map in the meantime.
 * No "Following" bar, no little ×: following is quiet and stops by itself.
 *
 * This file holds only the rules, with no map and no page in it, so they can
 * be tested one at a time (test/map-select.test.mjs). map-view.js owns the
 * camera and calls in here at the moments below.
 *
 *   open(key, camera)   a person was tapped while nobody was open
 *   switchTo(key)       another person was tapped while one was open: the
 *                       sheet stays, and the way back stays the ORIGINAL map
 *   userMoved()         a finger panned or pinched the map
 *   close()             the sheet went away; returns the camera to fly back
 *                       to, or null when the reader moved the map and should
 *                       be left where they put it
 */

/** Distance (px) or speed (px/ms) of a downward swipe that closes the sheet. */
export const DISMISS_PX = 96;
export const DISMISS_VELOCITY = 0.55;
/** A drag shorter than this is a tap on the grabber, not a drag. */
export const TAP_PX = 6;

export function createSelection() {
  let key = null;
  let saved = null;
  let moved = false;
  return {
    get key() { return key; },
    get saved() { return saved; },
    get moved() { return moved; },
    /** Returns what happened: 'open', 'switch' or 'close' (tap on the same person). */
    tap(k, camera) {
      if (key === k) return 'close';
      if (key == null) return this.open(k, camera) || 'open';
      return this.switchTo(k) || 'switch';
    },
    open(k, camera) {
      key = k; saved = camera ? { ...camera } : null; moved = false;
      return 'open';
    },
    switchTo(k) {
      key = k; moved = false;
      return 'switch';
    },
    userMoved() { if (key != null) moved = true; },
    close() {
      const back = key != null && !moved && saved ? saved : null;
      key = null; saved = null; moved = false;
      return back;
    },
  };
}

/** Everyone with a position stays on the map; the open person is only marked. */
export function mapPeople(people, hasFix) {
  return (people || []).filter(hasFix);
}

/**
 * What a downward/upward swipe of the sheet means.
 * `dy` px moved (down positive), `ms` how long it took, `from` the detent it
 * started in: 'peek' (name line only) or 'full'.
 */
export function swipeOutcome(dy, ms, from) {
  if (Math.abs(dy) < TAP_PX) return 'tap';
  const v = ms > 0 ? dy / ms : 0;
  if (dy > 0) {
    if (from === 'full' && dy < DISMISS_PX * 2 && v < DISMISS_VELOCITY * 1.6) return 'peek';
    return dy >= DISMISS_PX || v >= DISMISS_VELOCITY ? 'dismiss' : from;
  }
  return 'full';
}

/**
 * Should the camera nudge to keep a moving person in view? Only when their pin
 * has left the part of the map that can be seen (`box` = left, top, right,
 * bottom in px, already clear of the sheet and the buttons).
 */
export function needsNudge(pt, box) {
  if (!pt || !box) return false;
  return pt.x < box.left || pt.x > box.right || pt.y < box.top || pt.y > box.bottom;
}
