/*
 * The Usage page's "Machines" section: what the header's machine popover used
 * to hold, in plain words. One card per machine: is it online, which accounts
 * it runs, where its NEW workers go, its projects, and a fault only when there
 * is one. Pure functions from the overview to HTML.
 */
import { esc } from './parts.js?v=25';
import { accountLabel, ago, lastError, machineName, multiAccount, runnerState, workerAccountHtml } from './claude-view.js?v=25';

const STATE = { on: 'Online', off: 'Offline', bad: 'Needs a look' };
const MAX_PROJECTS = 8;

/** The one-line meaning of a machine's worker routing. */
export function routingWords(r) {
  if (!multiAccount(r)) return '';
  const pin = r.worker_account && r.worker_account !== 'auto' ? r.worker_account : null;
  return pin ? `Every new worker runs on ${accountLabel(pin)}.` : 'Each new worker runs on the account with the most room at its reset.';
}

export function machineCardHtml(r, ov, ext = {}, now = Date.now()) {
  const st = runnerState(r, ov);
  const since = r.online ? '' : r.last_seen ? `last seen ${ago(r.last_seen, now)}` : 'not seen yet';
  const accts = (r.accounts || []).length ? r.accounts : [{ name: r.account, default: true }];
  const err = lastError(r, ov, ext, now);
  const projs = (r.projects || []).map((p) => p.name);
  const shown = projs.slice(0, MAX_PROJECTS);
  return `<section class="mcard ${st}">
    <h4><i></i><b>${esc(machineName(r, ov))}</b><s>${esc(STATE[st])}${since ? ` · ${esc(since)}` : ''}</s></h4>
    <dl>
      <dt>${accts.length > 1 ? 'Accounts' : 'Account'}</dt><dd>${accts.map((a) => `${esc(accountLabel(a.name))}${accts.length > 1 && a.default ? ' <s>manager</s>' : ''}`).join(' · ')}</dd>
      ${multiAccount(r) ? `<dt>New workers</dt><dd>${workerAccountHtml(r)}<p>${esc(routingWords(r))}</p></dd>` : ''}
      ${projs.length ? `<dt>Projects</dt><dd class="mchips">${shown.map((n) => `<span>${esc(n)}</span>`).join('')}${projs.length > shown.length ? `<span class="more">+${projs.length - shown.length}</span>` : ''}</dd>` : ''}
      ${err ? `<dt>Problem</dt><dd class="merr">${esc(err)}</dd>` : ''}
    </dl></section>`;
}

/** The whole section. Empty when no runner is configured. */
export function machinesSectionHtml(ov, ext = {}, now = Date.now()) {
  const rs = ov?.runners || [];
  if (!rs.length) return '';
  return `<h2 class="msec">Machines</h2><div class="mgrid">${rs.map((r) => machineCardHtml(r, ov, ext, now)).join('')}</div>`;
}
