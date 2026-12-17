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

/**
 * The app STARTED on a Claude page below the list (a push, a casa:// link or a
 * pasted URL): the iOS shell loads that as a new document whose history entry
 * sits straight on top of wherever Devon was (often #apps, the More tab), so
 * the edge swipe — WKWebView history, which never sees the back control —
 * went there instead of the list. Put the list underneath first: the entry
 * becomes #claude and the page is pushed on top of it, marked like a page
 * entered from the list. A reload keeps the mark, so it is done once.
 * Called before the page is shown; it does not show anything itself.
 * @returns {boolean} whether the list was inserted
 */
export function landOn(route, d) {
  if (!String(route).startsWith(`${LIST}/`) || d.history.state?.clFrom === 'list') return false;
  d.history.replaceState({}, '', `#${LIST}`);
  d.history.pushState({ clFrom: 'list' }, '', `#${route}`);
  return true;
}
