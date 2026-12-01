/*
 * Getting into and out of a Claude session.
 *
 * WHY. The session's back button used to SET the hash to `#claude`, which
 * pushes a new history entry: the phone's back gesture (and the iOS shell's
 * swipe, which is WKWebView history) then walked straight back INTO the
 * session. Every other casa detail page uses history.back().
 *
 * NOW entering a session from the list pushes an entry marked
 * `{ clFrom: 'list' }`, and the back control goes back through history when
 * that mark is there, so the back control, the browser's back and the swipe
 * are the same step. A session reached any other way — a reload keeps the
 * mark, but a push notification or a pasted link has none — has no list
 * behind it, so back REPLACES the entry with the list rather than leaving casa.
 */
export const LIST = 'claude';

/** @param {{ history: History, show: (route: string) => void }} d */
export function goTo(route, d) {
  d.history.pushState({ clFrom: 'list' }, '', `#${route}`);
  d.show(route);
}

/** A step that is not "deeper" (new session → that session): keep the list behind it. */
export function replaceWith(route, d) {
  d.history.replaceState({ clFrom: 'list' }, '', `#${route}`);
  d.show(route);
}

/** @returns {'back'|'replace'} what the back control did */
export function goBack(d) {
  if (d.history.state?.clFrom === 'list') { d.history.back(); return 'back'; }
  d.history.replaceState({}, '', `#${LIST}`);
  d.show(LIST);
  return 'replace';
}
