/*
 * How the Lab page looks. Kept apart from app.js on purpose:
 * tools/design/lab_shot.mjs imports this exact module to render the page to a
 * file, so the design loop looks at the real markup instead of a copy of it
 * that drifts.
 */
import { svg } from './icons.js?v=21';
import { barsHtml, chartBox, detailHead, dotsHtml, esc, rowsHtml, sparkline, statsHtml } from './parts.js?v=21';

export function labCard(p) {
  const spark = sparkline(p.spark, p.state);
  const bars = barsHtml(p.bars);
  const dots = dotsHtml(p.dots);
  return `<button class="pcard ${p.state || 'ok'}${p.wide ? ' wide' : ''}" data-panel="${esc(p.key)}" type="button">
    <span class="phd">${svg(p.icon)}<em>${esc(p.title)}</em><i class="pdot"></i></span>
    <span class="pval">${esc(p.value)}${p.unit ? `<u>${esc(p.unit)}</u>` : ''}</span>
    ${p.sub ? `<span class="psub">${esc(p.sub)}</span>` : ''}
    ${spark ? `<span class="pspark">${spark}</span>` : ''}
    ${bars ? `<span class="pbars">${bars}</span>` : ''}
    ${dots ? `<span class="pdots">${dots}</span>` : ''}
  </button>`;
}

/**
 * The things Lab can do, not show. Server-supplied: this file never names an
 * entity. One row, above the cards, because it is a verb among nouns.
 */
export function labActionsHtml(actions) {
  if (!actions || !actions.length) return '';
  return `<div class="pacts">${actions.map((a) => `
    <button class="pact" data-labact="${esc(a.entity_id)}" data-service="${esc(a.service)}" type="button">
      ${svg(a.icon || 'bolt')}<span><b>${esc(a.label)}</b>${a.sub ? `<s>${esc(a.sub)}</s>` : ''}</span>
    </button>`).join('')}</div>`;
}

export function labOverviewHtml(panels, at, actions) {
  const ps = panels || [];
  const bad = ps.filter((p) => p.state === 'bad');
  const warn = ps.filter((p) => p.state === 'warn');
  const head = bad.length ? ['bad', `${bad.map((p) => p.title).join(', ')} need${bad.length === 1 ? 's' : ''} a look`]
    : warn.length ? ['warn', `${warn.map((p) => p.title).join(', ')} running warm`]
    : ['ok', 'Everything is behaving'];
  const when = at ? new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
  return `<div class="labhd ${head[0]}"><i></i><b>${esc(head[1])}</b><s>${esc(when)}</s></div>
    ${labActionsHtml(actions)}
    <div class="pgrid">${ps.map(labCard).join('')}</div>`;
}

/*
 * Renewing the agent's login, in three steps on one page.
 *
 * Drawn here rather than shaped by the server because it is a conversation
 * with a browser, not a number: tap to start, open the URL that comes back,
 * paste the code Claude hands you. The steps stay visible the whole way so it
 * is obvious which one you are on — this gets used rarely, under mild time
 * pressure, probably one-handed.
 */
export function agentFlowHtml(d) {
  const live = d.flowState;
  return `<div class="aflow" data-aflow>
    <ol class="asteps">
      <li class="astep" data-step="1">
        <b>1 · Start</b>
        <s>Asks claude-agent to begin a sign-in and hand back a link.</s>
        <button class="abtn" data-astart type="button">Start sign-in</button>
      </li>
      <li class="astep${live ? '' : ' off'}" data-step="2">
        <b>2 · Approve in a browser</b>
        <s>Open this, approve, and Claude gives you a code.</s>
        <div class="aurl" data-aurl>${live?.url ? `
          <a href="${esc(live.url)}" target="_blank" rel="noreferrer">Open the sign-in page</a>
          <button class="abtn ghost" data-acopy type="button">Copy link</button>` : ''}</div>
      </li>
      <li class="astep${live ? '' : ' off'}" data-step="3">
        <b>3 · Paste the code</b>
        <s>It looks like <code>a1b2c3#state</code> — paste all of it.</s>
        <div class="arow">
          <input class="ainput" data-acode type="text" inputmode="text"
                 autocapitalize="off" autocorrect="off" spellcheck="false"
                 placeholder="code#state" aria-label="Authorization code">
          <button class="abtn" data-asubmit type="button">Submit</button>
        </div>
      </li>
    </ol>
    <p class="amsg" data-amsg aria-live="polite"></p>
    <div class="afoot">
      <button class="abtn ghost" data-acancel type="button">Cancel the flow</button>
      <button class="abtn warn" data-arestart type="button">Restart the agent</button>
    </div>
    <p class="note">Restarting ends whatever session is running on claude-agent.
      That is fine once the login had already lapsed — Remote Control was down
      anyway — but it is not something to tap idly.</p>
  </div>`;
}

export function labDetailHtml(d) {
  return detailHead(d.title, d.subtitle, 'Lab')
    + statsHtml(d.stats)
    + d.charts.map(chartBox).join('')
    + rowsHtml(d.rows)
    + (d.flow === 'agent-login' ? agentFlowHtml(d) : '')
    + (d.note ? `<p class="note">${esc(d.note)}</p>` : '');
}

