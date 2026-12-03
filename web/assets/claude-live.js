/**
 * The Claude page's socket (/api/v1/claude/stream), and knowing when it is dead.
 *
 * WHY. A browser cannot see the protocol pings casa sends (src/heartbeat.ts):
 * it answers them by itself and tells the page nothing. When the phone sleeps,
 * WKWebView suspends the page, or the network changes under it (Wi-Fi to
 * cellular), the TCP link can die without a FIN reaching the phone. The
 * socket then sits in OPEN, delivering nothing, for as long as the OS keeps
 * the dead connection (minutes), while the chat shows whatever it had. casa
 * itself terminates its end after two missed pongs, but that close never
 * reaches a phone whose link is already gone.
 *
 * So the page asks: a `{type:'ping'}` every PING_MS while it is visible, and
 * at once whenever it comes back (visibilitychange, pageshow, focus, online:
 * app.js calls probe()). Any frame within PONG_WAIT_MS proves the link; none
 * means it is dead: drop it, reconnect, and the page's onOpen resyncs the
 * transcript from its last seq. A connect that hangs is dropped the same way.
 *
 * Pure of the DOM: the WebSocket class, the clock and the timers come in, so
 * test/claude-live.test.mjs drives it with fakes.
 */
export const PING_MS = 20_000;
export const PONG_WAIT_MS = 6_000;
export const CONNECT_MS = 10_000;
export const RETRY_MS = 2_000;

/**
 * @param {object} o
 * @param {() => string} o.url
 * @param {(frame: object) => void} o.onFrame   every frame but `pong`
 * @param {() => void} [o.onOpen]               (re)connected: resync here
 * @param {(state: string) => void} [o.onState] 'connecting' | 'open' | 'down'
 * @param {() => boolean} [o.want]              keep a socket (and retry) at all
 * @param {() => boolean} [o.visible]           probe on the timer only while true
 */
export function liveSocket({ url, onFrame, onOpen, onState, want = () => true, visible = () => true, WS = globalThis.WebSocket, now = Date.now, timers = globalThis }) {
  let ws = null;
  let state = 'idle';
  let heard = 0;
  let retry = 0;
  let wait = 0;  // the pending stall check: a probe's answer, or a connect's open
  let n = 0;
  const set = (s) => { if (s !== state) { state = s; onState?.(s); } };
  const clearWait = () => { if (wait) { timers.clearTimeout(wait); wait = 0; } };

  function open() {
    if (ws && ws.readyState <= 1) return;
    timers.clearTimeout(retry); retry = 0;
    let w;
    try { w = new WS(url()); } catch { down(); return; }
    ws = w;
    set('connecting');
    clearWait();
    wait = timers.setTimeout(() => { wait = 0; if (ws === w && w.readyState !== 1) down(); }, CONNECT_MS);
    w.onopen = () => { if (ws !== w) return; clearWait(); heard = now(); set('open'); onOpen?.(); };
    w.onmessage = (m) => {
      if (ws !== w) return;
      heard = now();
      clearWait();
      let f;
      try { f = JSON.parse(m.data); } catch { return; }
      if (f?.type === 'pong') return;
      onFrame(f);
    };
    w.onclose = () => { if (ws === w) down(); };
    w.onerror = () => {}; // a close follows
  }

  /** Forget the socket (detached, so a late event from it is ignored) and retry while wanted. */
  function down() {
    const w = ws;
    ws = null;
    clearWait();
    if (w) {
      w.onopen = w.onmessage = w.onclose = w.onerror = null;
      try { w.close(); } catch { /* already gone */ }
    }
    set('down');
    timers.clearTimeout(retry); retry = 0;
    if (want()) retry = timers.setTimeout(open, RETRY_MS);
  }

  /** Is the link alive? Ask, and drop it when nothing answers. Opens one when there is none. */
  function probe() {
    if (!want()) return;
    if (!ws || ws.readyState > 1) { open(); return; }
    if (ws.readyState === 0 || wait) return; // connecting, or already asking
    const w = ws;
    try { w.send(JSON.stringify({ type: 'ping', id: ++n })); } catch { down(); return; }
    wait = timers.setTimeout(() => { wait = 0; if (ws === w) down(); }, PONG_WAIT_MS);
  }

  function send(obj) {
    if (ws?.readyState !== 1) return false;
    try { ws.send(JSON.stringify(obj)); return true; } catch { return false; }
  }

  const tick = timers.setInterval(() => { if (want() && visible() && ws?.readyState === 1) probe(); }, PING_MS);

  return {
    open, probe, send,
    /** Close for good (tests; the page keeps its socket for the tab badge). */
    stop() { timers.clearInterval(tick); timers.clearTimeout(retry); want = () => false; down(); },
    get state() { return state; },
    /** When a frame last arrived (or the link opened); 0 = never. */
    get heard() { return heard; },
    get connected() { return ws?.readyState === 1; },
  };
}

/**
 * The line under a chat's head while its link is not live, or '' when it is.
 * Fail visibly: a chat that may be stale says so, and since when.
 */
export function connLine(state, heard, now = Date.now()) {
  if (state === 'open' || state === 'idle') return '';
  const ago = heard ? agoText(now - heard) : '';
  return `Reconnecting…${ago ? ` updated ${ago}` : ''}`;
}

function agoText(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 5) return 'just now';
  if (s < 60) return `${s} s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  return `${Math.round(m / 60)} h ago`;
}
