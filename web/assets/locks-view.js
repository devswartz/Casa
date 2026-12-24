/* Machine locks on the Claude home (src/machine-lock.ts, overview.machine_locks): who has a PC's screen, GPU or all of it, and who waits. */
import { esc } from './parts.js?v=130';

const NAMES = { screen: 'Screen', gpu: 'GPU', quiet: 'Whole PC (quiet)' };
const names = (l) => l.map((x) => NAMES[x] || x).join(' + ');
const who = (e) => `<b>${esc(e.project || 'unknown project')}</b>${e.title && e.title !== e.project ? ` · ${esc(e.title)}` : ''}`;
const clock = (ms) => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

/** Nothing when no lock is held and nobody waits; a fault is always shown. */
export function locksCardHtml(ov, now = Date.now()) {
  const l = ov?.machine_locks;
  if (!l) return '';
  const cards = (l.machines || []).map((m) => {
    const holds = m.holds.filter((h) => h.expires > now);
    if (!holds.length && !m.waiting.length) return '';
    return `<section class="lkcard"><h4>${esc(m.name)} <s>in use</s></h4>
      ${holds.map((h) => `<div class="lkrow"><em>${esc(names(h.locks))}</em><p>${who(h)}<s>${esc(h.reason)} · until ${esc(clock(h.expires))} unless renewed</s>${h.warning ? `<s class="lkwarn">${esc(h.warning)}</s>` : ''}</p><button type="button" class="hact" data-lock-free="${esc(m.machine)}/${esc(h.sid)}" data-lock-what="${esc(`${names(h.locks)} on ${m.name}, held by ${h.project || 'unknown project'}`)}">Free</button></div>`).join('')}
      ${m.waiting.map((w, i) => `<div class="lkrow wait"><em>${i ? 'Then' : 'Next'}</em><p>${who(w)}<s>waits for ${esc(names(w.locks))}: ${esc(w.reason)}</s></p></div>`).join('')}</section>`;
  }).join('');
  return `${l.problem ? `<div class="cwarn">Machine locks: ${esc(l.problem)}</div>` : ''}${cards}`;
}
