/**
 * Desktop notifications for new iMessages (docs/imessage.md "Desktop notifications").
 *
 * Devon's rule (2026-12-10): NO push to the phone (the iPhone already notifies
 * him); notifications arrive on the Windows desktop browser/PWA at work. So this
 * runs ONLY at desktop width (the same gate as the sidebar badge, app.js
 * imDesktop) and never on a phone / iPad / iOS shell: app.js starts it with the
 * badge and stops it below 1024 px.
 *
 * It rides the badge's socket (/api/v1/imessage/stream), so it works while the
 * tab is open, in a background tab too. With the tab closed nothing arrives:
 * that needs Web Push (service worker + VAPID), which casa does not have for
 * the web (see docs/imessage.md, follow-up).
 *
 * Settings are per browser (localStorage): enabled, hide text, sound. Turning
 * "enabled" on is the explicit button that calls Notification.requestPermission().
 *
 *   shouldNotify(frame, ctx)  pure rule -> { show, why }
 *   notificationFor(frame, { hideText }) -> { title, body, tag }
 *   createNotifier({...})     -> { onFrame(f), settings(), set(k,v), enable(), permission(), supported() }
 */
export const KEY = 'casa.imessage.desktop';
/** A message older than this (caught up after a reconnect) is not announced. */
export const MAX_AGE_MS = 5 * 60_000;

export const DEFAULTS = { enabled: false, hideText: false, sound: false };

/** Pure: should this socket frame raise a notification? `ctx`: { enabled, permission, viewing, seen:Set, now } */
export function shouldNotify(f, ctx) {
  if (!f || f.type !== 'message' || !f.message) return { show: false, why: 'not a new message' };
  const m = f.message;
  if (!ctx.enabled) return { show: false, why: 'off' };
  if (ctx.permission !== 'granted') return { show: false, why: 'no permission' };
  if (m.from_me) return { show: false, why: 'sent by me' };
  if (m.kind === 'event') return { show: false, why: 'group event' };
  if (m.kind === 'reaction') return { show: false, why: 'tapback' };
  if (f.chat?.muted || ctx.muted) return { show: false, why: 'chat muted' };
  if (ctx.viewing) return { show: false, why: 'Messages open and focused' };
  if (ctx.now - (m.at || 0) > MAX_AGE_MS) return { show: false, why: 'too old' };
  if (ctx.seen?.has(m.guid)) return { show: false, why: 'already shown' };
  return { show: true, why: '' };
}

export function notificationFor(f, { hideText }) {
  const m = f.message, c = f.chat || {};
  const guid = m.chat || c.guid || '';
  const who = m.sender?.name || m.sender?.address || c.name || 'New message';
  const title = c.is_group && c.name && c.name !== who ? `${who} · ${c.name}` : (c.name || who);
  let body = 'New message';
  if (!hideText) body = String(m.text || '').trim() || (m.attachments?.length ? 'Attachment' : 'New message');
  return { title, body: body.length > 180 ? `${body.slice(0, 179)}…` : body, tag: `imessage-${guid}`, guid };
}

export function createNotifier({ storage = globalThis.localStorage, N = globalThis.Notification, doc = globalThis.document, win = globalThis, go, now = () => Date.now(), audio } = {}) {
  const seen = new Set();
  const load = () => { try { return { ...DEFAULTS, ...JSON.parse(storage.getItem(KEY) || '{}') }; } catch { return { ...DEFAULTS }; } };
  const supported = () => typeof N === 'function';
  const permission = () => (supported() ? N.permission : 'unsupported');
  const viewing = () => /^#?imessage(\/|$)/i.test(win.location?.hash || '') && doc?.visibilityState === 'visible' && (doc.hasFocus ? doc.hasFocus() : true);
  function ding() {
    try { (audio ? audio() : new win.Audio('data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQAAAAA=')).play?.(); } catch { /* sound is best effort */ }
  }
  return {
    supported, permission, settings: load,
    set(k, v) { const s = { ...load(), [k]: v }; try { storage.setItem(KEY, JSON.stringify(s)); } catch { /* private mode */ } return s; },
    /** The explicit button. Resolves to the permission ('granted' | 'denied' | 'default' | 'unsupported'); enabled only when granted. */
    async enable() {
      if (!supported()) return 'unsupported';
      let p = N.permission;
      if (p === 'default') { try { p = await N.requestPermission(); } catch { p = N.permission; } }
      this.set('enabled', p === 'granted');
      return p;
    },
    onFrame(f) {
      const s = load();
      const d = shouldNotify(f, { enabled: s.enabled, permission: permission(), viewing: viewing(), seen, now: now() });
      if (!d.show) return d;
      seen.add(f.message.guid);
      if (seen.size > 200) seen.delete(seen.values().next().value);
      const n = notificationFor(f, s);
      let note;
      try { note = new N(n.title, { body: n.body, tag: n.tag, renotify: true, silent: !s.sound }); } catch { return { show: false, why: 'the browser refused' }; }
      note.onclick = () => { try { win.focus?.(); } catch { /* */ } go?.(`imessage/${encodeURIComponent(n.guid)}`); try { note.close?.(); } catch { /* */ } };
      if (s.sound) ding();
      return { show: true, why: '' };
    },
  };
}
