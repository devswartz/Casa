/*
 * Lab → Maintenance (docs/maintenance-layer.md §11), Phase 0/1: READ-ONLY.
 * Cases, the event log, routines and sources. Quiet on purpose: no badge, no
 * tile, no tab — reached from a text link under Lab and from escalation pushes
 * (casa://lab/maintenance/case/<id>). Pure functions from the overview to HTML.
 */
import { detailHead, esc } from './parts.js?v=114';

const when = (ms, now = Date.now()) => {
  if (!ms) return '—';
  const d = new Date(ms);
  const t = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return now - ms < 20 * 3_600_000 ? t : `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })} ${t}`;
};
const ago = (ms, now = Date.now()) => {
  if (!ms) return 'never';
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 90) return `${s}s ago`;
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  if (s < 129600) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
};
const STATE = { open: 'Open', settling: 'Settling', routine: 'Routine', agent: 'Agent', waiting_devon: 'Needs you', resolved: 'Resolved', muted: 'Muted' };
const SEV = { debug: 'ok', info: 'ok', warn: 'warn', error: 'bad', critical: 'bad' };

export function maintHealthHtml(h, now = Date.now()) {
  if (!h) return '';
  const bits = [];
  bits.push(`mode <b>${esc(h.mode)}</b>`);
  bits.push(`agent <b>${esc(h.agent || 'off')}</b>`);
  bits.push(h.tick_age_s == null ? 'tick <b class="bad">not run yet</b>' : `tick <b class="${h.tick_age_s > 60 ? 'bad' : ''}">${h.tick_age_s}s ago</b>`);
  bits.push(`${h.events_24h} event${h.events_24h === 1 ? '' : 's'} / 24 h`);
  if (h.deliveries_failed_24h) bits.push(`<b class="bad">${h.deliveries_failed_24h} failed deliver${h.deliveries_failed_24h === 1 ? 'y' : 'ies'}</b>`);
  if (h.mqtt_rejected_24h) bits.push(`<b class="bad">${h.mqtt_rejected_24h} MQTT message${h.mqtt_rejected_24h === 1 ? '' : 's'} rejected</b>${h.last_mqtt_reject ? ` (${esc(h.last_mqtt_reject.reason)})` : ''}`);
  if (h.tick_error) bits.push(`<b class="bad">tick error: ${esc(h.tick_error)}</b>`);
  if (!h.db_ok) bits.push('<b class="bad">maint.db unreadable</b>');
  return `<p class="mnt-h">${bits.join(' · ')}</p>`;
}

export function maintCaseHtml(c, now = Date.now(), open = false) {
  const chips = [
    `<span class="mnt-chip ${c.state === 'resolved' ? 'ok' : SEV[c.severity] || ''}">${esc(STATE[c.state] || c.state)}</span>`,
    c.event_count > 1 ? `<span class="mnt-n">×${c.event_count}</span>` : '',
    c.fire_count > 1 ? `<span class="mnt-n">${c.fire_count} fires${c.flapping ? ' · flapping' : ''}</span>` : '',
    c.parent_case_id ? `<span class="mnt-n">collateral of #${c.parent_case_id}</span>` : '',
  ].join('');
  const facts = [
    ['Kind', esc(c.kind) + (c.dedupe_key ? ` · ${esc(c.dedupe_key)}` : '')],
    ['Opened', esc(when(c.opened_at, now))],
    ['Last event', esc(ago(c.last_event_at, now))],
    c.deadline_at ? ['Lock deadline', c.deadline_fired_at ? `<b class="bad">escalated ${esc(when(c.deadline_fired_at, now))}</b>` : esc(when(c.deadline_at, now))] : null,
    c.resolved_at ? ['Resolved', `${esc(when(c.resolved_at, now))}${c.resolution ? ` · ${esc(c.resolution.replace('_', ' '))}` : ''}`] : null,
    c.root_cause ? ['Root cause', esc(c.root_cause)] : null,
  ].filter(Boolean);
  return `<details class="mnt-case" data-mcase="${c.id}"${open ? ' open' : ''}>
    <summary><span class="mnt-t">#${c.id} ${esc(c.title)}</span>${chips}</summary>
    <dl>${facts.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('')}</dl>
    <div class="mnt-detail" data-mdetail="${c.id}"></div>
  </details>`;
}

export function maintCaseDetailHtml(d, now = Date.now()) {
  if (!d) return '';
  const ev = (d.events || []).map((e) => `<li><s>${esc(when(e.received_at, now))}</s> ${esc(e.source)} <b>${esc(e.state)}</b> ${esc(e.title)}${e.body ? ` — ${esc(e.body)}` : ''}</li>`).join('');
  const es = (d.escalations || []).map((e) => `<li><s>${esc(when(e.ts, now))}</s> ${esc(e.level)} push <b class="${e.outcome === 'failed' ? 'bad' : ''}">${esc(e.outcome)}</b> · ${esc(e.title)}${e.push_detail ? ` (${esc(e.push_detail)})` : ''}</li>`).join('');
  const ch = (d.children || []).map((c) => `<li>#${c.id} ${esc(c.title)} · ${esc(c.state)}${c.resolution ? ` (${esc(c.resolution)})` : ''}</li>`).join('');
  return `${es ? `<h4>Pushes</h4><ul>${es}</ul>` : ''}${ch ? `<h4>Collateral</h4><ul>${ch}</ul>` : ''}<h4>Timeline</h4><ul>${ev || '<li>none</li>'}</ul>`;
}

export function maintEventsHtml(events, now = Date.now()) {
  if (!events?.length) return '<p class="empty">No events yet.</p>';
  return `<ul class="mnt-log">${events.map((e) => `<li class="${e.outcome === 'push_failed' ? 'bad' : ''}">
    <s>${esc(when(e.received_at, now))}</s><span class="mnt-lane ${esc(e.lane)}">${esc(e.lane)}</span>
    <b>${esc(e.title)}</b> <i>${esc(e.kind)} · ${esc(e.source)}/${esc(e.via)} · ${esc(e.outcome)}${e.case_id ? ` · #${e.case_id}` : ''}${e.clock_suspect ? ' · clock suspect' : ''}</i></li>`).join('')}</ul>`;
}

export function maintSourcesHtml(sources, now = Date.now()) {
  if (!sources?.length) return '<p class="empty">No sources have checked in.</p>';
  return `<ul class="mnt-log">${sources.map((s) => `<li class="${s.late ? 'bad' : ''}"><b>${esc(s.source)}</b>
    <i>last seen ${esc(ago(s.last_seen, now))}${s.expect_every_s ? ` · expected every ${Math.round(s.expect_every_s / 60)} min` : ''}${s.late ? ' · LATE' : ''}${!s.last_seen ? ' · not watched until it checks in once' : ''}</i></li>`).join('')}</ul>`;
}

export function maintRoutinesHtml(rs) {
  if (!rs?.length) return '<p class="empty">No routines yet (they arrive in Phase 3).</p>';
  return `<ul class="mnt-log">${rs.map((r) => `<li><b>${esc(r.name)}</b> <i>${esc(r.status)} · ${r.runs_ok}/${r.runs_total} ok</i></li>`).join('')}</ul>`;
}

export function maintHtml(d, now = Date.now(), focus = null) {
  if (!d) return '<p class="empty">loading…</p>';
  const live = (d.cases || []).filter((c) => c.state !== 'resolved');
  const done = (d.cases || []).filter((c) => c.state === 'resolved');
  return `<div class="mnt">
    ${detailHead('Maintenance', 'Read-only: cases, events and sources', 'Lab')}
    ${maintHealthHtml(d.health, now)}
    <h3>Open cases</h3>
    ${live.length ? live.map((c) => maintCaseHtml(c, now, c.id === focus)).join('') : '<p class="empty">Nothing open.</p>'}
    ${done.length ? `<h3>Resolved (7 days)</h3>${done.map((c) => maintCaseHtml(c, now, c.id === focus)).join('')}` : ''}
    <h3>Log</h3>${maintEventsHtml(d.events, now)}
    <h3>Routines</h3>${maintRoutinesHtml(d.routines)}
    <h3>Sources</h3>${maintSourcesHtml(d.health?.sources, now)}
  </div>`;
}
