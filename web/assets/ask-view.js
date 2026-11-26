/*
 * Ask. A conversation with the house.
 *
 * The one rule that shapes this page: the assistant cannot operate a lock, a
 * garage door or the alarm. When it decides one of those is what you want, it
 * returns a confirmation *card* instead of acting, and you tap it — which runs
 * the ordinary action path, step-up and all. So a card here is not a progress
 * message; it is the only door, and it has to look like a control.
 */
import { svg } from './icons.js?v=17';
import { esc } from './parts.js?v=17';

const SUGGESTIONS = [
  'What is on in the house?',
  'Is everything locked up?',
  'Anything at the front door today?',
  'How warm is it?',
];

function bubble(m) {
  if (m.role === 'user') return `<li class="me"><p>${esc(m.text)}</p></li>`;
  if (m.pending) {
    return `<li class="bot pending"><p><i></i><i></i><i></i></p></li>`;
  }
  return `<li class="bot"><p>${esc(m.text)}</p>
    ${(m.cards || []).map(card).join('')}</li>`;
}

/**
 * A confirmation card. `data-confirm` carries what to run; app.js hands it to
 * the same act() the Home tiles use, so the passkey prompt and the audit entry
 * are identical whether the request came from a tap or from a sentence.
 */
function card(c) {
  const verb = /unlock|open/.test(c.service) ? 'warn' : '';
  return `<button class="confirm ${verb}" type="button"
      data-confirm="${esc(c.entity_id)}" data-service="${esc(c.service)}">
    ${svg('lock')}
    <span><b>${esc(c.service.replace(/_/g, ' '))}</b>
      <s>${esc(c.reason || c.entity_id)}</s></span>
    <em>Confirm</em>
  </button>`;
}

export function askHtml({ messages, usage, error }) {
  const empty = messages.length === 0;
  return `<div class="askwrap">
    ${empty ? `<div class="askintro">
        <b>Ask the house</b>
        <p>It can read anything you can see and operate anything you can operate —
           except the locks, the garage and the alarm, which it can only offer you
           a button for.</p>
        <div class="pills">${SUGGESTIONS.map((s) =>
          `<button class="pill" data-say="${esc(s)}" type="button">${esc(s)}</button>`).join('')}</div>
      </div>` : `<ul class="thread">${messages.map(bubble).join('')}</ul>`}
    ${error ? `<p class="askerr">${esc(error)}</p>` : ''}
  </div>
  <form class="askbar" autocomplete="off">
    <input id="ask-input" type="text" placeholder="Ask about the house…"
      enterkeyhint="send" autocapitalize="sentences">
    <button type="submit" aria-label="Send">${svg('chevron_right')}</button>
  </form>
  ${usage ? `<p class="askusage">${esc(usage)}</p>` : ''}`;
}
