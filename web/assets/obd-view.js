/*
 * Lab -> OBD (docs/obd-bridge.md): the OBD bridge, READ-ONLY here.
 *
 * Shows whether the phone, the adapter and the CT105 shim are connected, the
 * write-mode state (a red banner while the phone has it on), and the last
 * lines of traffic from the server's in-memory buffer (never from files).
 * Write mode is switched ONLY on the phone; this page has no control for it,
 * on purpose. Pure functions from GET /api/v1/obd/status to HTML; styles are
 * inline so this lazily loaded view needs no stylesheet change.
 */
import { detailHead, esc } from './parts.js?v=56';

const STYLE = `<style>
.obd .obd-banner{margin:0 2px 12px;padding:10px 12px;border-radius:12px;background:hsl(4 75% 48%);color:#fff;font-weight:600}
.obd .obd-banner s{display:block;text-decoration:none;font-weight:400;font-size:12.5px;opacity:.9}
.obd .obd-row{margin:0 2px 6px;font-size:13.5px;color:var(--mute)}
.obd .obd-row b{color:var(--ink-2);font-weight:600}
.obd .obd-row b.bad{color:hsl(4 70% 52%)}
.obd .obd-row b.ok{color:hsl(140 45% 42%)}
.obd .obd-log{margin:6px 2px;font:12px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;white-space:pre-wrap;word-break:break-all}
.obd .obd-log i{font-style:normal;color:var(--mute)}
.obd .obd-log .deny,.obd .obd-log .err{color:hsl(4 70% 52%)}
.obd .obd-log .tx{color:var(--ink-2)}
.obd .obd-open{display:inline-block;margin:4px 2px 10px}
</style>`;

const ago = (ms, now) => {
  if (!ms) return 'never';
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 90) return `${s}s ago`;
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  return `${Math.round(s / 3600)} h ago`;
};
const clock = (ms) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const mmss = (s) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
const MARK = { tx: '→', rx: '←', deny: '✕', err: '!', info: '·' };

/** The red banner, or nothing. Exported for the test. */
export function obdBannerHtml(s, now = Date.now()) {
  if (!s?.write?.active) return '';
  const left = s.write.untilMs ? Math.max(0, Math.ceil((s.write.untilMs - now) / 1000)) : s.write.remainingS;
  return `<div class="obd-banner" role="alert">WRITE MODE ON<s>Enabled on the phone; ends in ${esc(mmss(left))} or when the app leaves the foreground. Turn it off on the phone.</s></div>`;
}

export function obdHtml(s, now = Date.now(), { inApp = false } = {}) {
  if (!s) return '<p class="empty">loading…</p>';
  const p = s.phone || {};
  const a = p.adapter || {};
  const yes = (ok, t, f) => `<b class="${ok ? 'ok' : 'bad'}">${esc(ok ? t : f)}</b>`;
  const rows = [
    `Phone ${yes(p.connected, `connected (${p.user || '?'})`, 'not connected')}${p.connected ? ` · since ${esc(ago(p.since, now))}` : ''}`,
    `Adapter ${yes(p.connected && a.connected, a.name || 'connected', 'not connected')}${a.firmware ? ` · ${esc(a.firmware)}` : ''}`,
    `CT105 shim ${yes(s.shim?.connected, 'connected', 'not connected')}`,
    `Write mode ${s.write?.active ? '<b class="bad">ON</b>' : '<b>off (read-only)</b>'}`,
    `Last activity <b>${esc(ago(s.lastActivity, now))}</b> · ${s.counts?.allowed ?? 0} relayed · ${s.counts?.denied ?? 0} refused · ${s.counts?.errors ?? 0} errors`,
  ];
  if (s.inflight) rows.push(`Running <b>${esc(s.inflight.line)}</b>${s.inflight.monitor ? ' (monitor)' : ''} since ${esc(ago(s.inflight.since, now))}`);
  const recent = (s.recent || []).slice(-60).reverse();
  return `${STYLE}<div class="obd">
    ${detailHead('OBD', 'Bridge to the OBDLink via the phone · read-only here', 'Lab')}
    ${obdBannerHtml(s, now)}
    ${rows.map((r) => `<p class="obd-row">${r}</p>`).join('')}
    ${inApp ? '<a class="obd-open" href="casa://obd">Open the OBD screen</a>' : ''}
    <h3>Recent traffic</h3>
    ${recent.length
      ? `<div class="obd-log">${recent.map((r) => `<div class="${esc(r.dir)}"><i>${esc(clock(r.at))} ${MARK[r.dir] || '·'}</i> ${esc(r.text)}</div>`).join('')}</div>`
      : '<p class="empty">Nothing yet.</p>'}
  </div>`;
}
