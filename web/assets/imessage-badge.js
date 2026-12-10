/**
 * The desktop sidebar's Messages badge (docs/imessage.md). Desktop only: the
 * caller starts it when the window is >= 1024 px wide and Devon is the admin.
 *
 * It keeps its OWN count, separate from the Messages page, so the badge is
 * right before the page was ever opened: it reads /api/v1/imessage/chats,
 * then follows the page's live socket (`/api/v1/imessage/stream`): any
 * message / read / refresh frame re-reads the list (debounced); a `status`
 * frame updates the fault. A 2-minute poll is the safety net when the socket
 * is down. When the list cannot be read at all that IS a fault (never a
 * silent zero).
 *
 *   unreadCount(chats)   chats the user has not read, muted ones excluded
 *   isFault(status)      the status says the Mac / BlueBubbles is not working
 *   badgeHtml(count, fault)  the sidebar badge ('' for no unread and no fault)
 *   startBadge({ apiJson, onChange, onFrame })  -> { stop(), state() }
 */
export const unreadCount = (chats) => (Array.isArray(chats) ? chats.filter((c) => c.unread && !c.muted).length : 0);

/** The page's red banner states (bannerHtml): the Mac cannot be used at all. Warnings (Private API off, reconnecting) are not a fault here. */
export const isFault = (s) => !!s && ['unreachable', 'auth_failed', 'not_configured'].includes(s.state);

export function badgeHtml(count, fault) {
  if (fault) return '<i class="tabbadge imfault" role="img" aria-label="Messages: the Mac is not reachable"></i>';
  return count > 0 ? `<i class="tabbadge" aria-label="${count} unread">${count > 9 ? '9+' : count}</i>` : '';
}

export function startBadge({ apiJson, onChange, onFrame, WS = globalThis.WebSocket, loc = globalThis.location }) {
  const st = { count: 0, fault: false };
  let ws = null, timer = 0, poll = 0, tries = 0, dead = false, wait = 0;
  const set = (count, fault) => { if (count !== st.count || fault !== st.fault) { st.count = count; st.fault = fault; onChange(st); } };
  async function read() {
    try {
      const d = await apiJson('/api/v1/imessage/chats');
      set(unreadCount(d.chats), isFault(d.status));
    } catch { set(st.count, true); }
  }
  const soon = () => { clearTimeout(wait); wait = setTimeout(read, 400); };
  function connect() {
    if (dead || ws) return;
    try { ws = new WS(`${loc.protocol === 'https:' ? 'wss:' : 'ws:'}//${loc.host}/api/v1/imessage/stream`); } catch { return retry(); }
    const mine = ws;
    mine.onopen = () => { tries = 0; read(); };
    mine.onmessage = (ev) => {
      let f; try { f = JSON.parse(ev.data); } catch { return; }
      try { onFrame?.(f); } catch { /* a notifier fault must not stop the badge */ }
      if (f.type === 'status') set(st.count, isFault(f.status));
      else if (['message', 'read', 'refresh', 'updated'].includes(f.type)) soon();
    };
    mine.onclose = () => { if (ws === mine) ws = null; retry(); };
    mine.onerror = () => { try { mine.close(); } catch { /* */ } };
  }
  function retry() { if (dead) return; clearTimeout(timer); timer = setTimeout(connect, Math.min(30_000, 1000 * 2 ** tries++)); }
  read();
  connect();
  poll = setInterval(read, 120_000);
  return {
    state: () => ({ ...st }),
    refresh: read,
    stop() { dead = true; clearTimeout(timer); clearTimeout(wait); clearInterval(poll); try { ws?.close(); } catch { /* */ } },
  };
}
