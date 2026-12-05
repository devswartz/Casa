/*
 * How the Lab page looks. Kept apart from app.js on purpose:
 * tools/design/lab_shot.mjs imports this exact module to render the page to a
 * file, so the design loop looks at the real markup instead of a copy of it
 * that drifts.
 */
import { svg } from './icons.js?v=59';
import { barsHtml, chartBox, detailHead, dotsHtml, esc, rowsHtml, sparkline, statsHtml } from './parts.js?v=59';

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
  // Two kinds: one fires an HA service, one opens a Lab panel. They look the
  // same on purpose — from the outside both are "a thing Lab can do" — but a
  // `goto` carries no entity id, so it must not render one.
  return `<div class="pacts">${actions.map((a) => `
    <button class="pact" type="button" ${a.goto
      ? `data-labgoto="${esc(a.goto)}"`
      : `data-labact="${esc(a.entity_id)}" data-service="${esc(a.service)}"`}>
      <span class="phead">${svg(a.icon || 'bolt')}${a.goto ? svg('chevron_right', 'pgo') : ''}</span>
      <span><b>${esc(a.label)}</b>${a.sub ? `<s>${esc(a.sub)}</s>` : ''}</span>
    </button>`).join('')}</div>`;
}

/**
 * Lab → Library as a card: how much is saved, and a strip of the newest
 * pictures. `lib` is GET /api/v1/library (undefined while loading, {err} when
 * it failed: said on the card, never an empty strip).
 */
export function labLibraryCardHtml(lib, now = Date.now()) {
  const items = lib?.items || [];
  const projects = new Set(items.map((it) => it.project)).size;
  const n = items.length;
  const when = (ms) => { const d = Math.floor((now - ms) / 86_400_000); return d <= 0 ? 'today' : d === 1 ? 'yesterday' : d < 30 ? `${d} days ago` : new Date(ms).toLocaleDateString([], { day: 'numeric', month: 'short' }); };
  const sub = lib?.err ? `Could not load: ${lib.err}` : !lib ? 'Loading…'
    : n ? `${projects} ${projects === 1 ? 'project' : 'projects'} · updated ${when(items[0].updated_at)}` : 'Nothing saved yet';
  const shown = [...items].sort((a, b) => b.updated_at - a.updated_at).slice(0, 5);
  const tile = (it) => {
    const h = it.head || {};
    const src = h.thumb === 'ok' || h.thumb === 'pending' ? `/api/v1/library/${esc(it.id)}/thumb?rev=${esc(h.id)}` : '';
    return `<i class="lcth v-${esc(h.view || 'none')}"><em>${esc(String(h.ext || '').replace(/^\./, '').toUpperCase().slice(0, 4))}</em>${src ? `<img class="libtimg" src="${src}" alt="" loading="lazy" decoding="async">` : ''}</i>`;
  };
  return `<a class="pcard wide labcard-lib${lib?.err ? ' bad' : ''}" href="#library">
    <span class="phd"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3.5" y="4.5" width="17" height="15" rx="2.5"/><circle cx="9" cy="10" r="1.8"/><path d="m4 17 5-4.5 4 3.5 3-2.5 4 3.5"/></svg><em>Library</em><i class="pgo">›</i></span>
    <span class="lcrow"><span class="lcnum"><span class="pval">${lib && !lib.err ? n : '–'}<u>${n === 1 ? 'item' : 'items'}</u></span><span class="psub">${esc(sub)}</span></span>
      <span class="lcstrip">${lib && !lib.err ? shown.map(tile).join('') : !lib ? '<i class="lcth sk"></i><i class="lcth sk"></i><i class="lcth sk"></i>' : ''}</span></span>
  </a>`;
}

/** Quiet text links under the cards (Maintenance): no badge, no tile (§11). Library is a card instead (above). */
export function labLinksHtml(links) {
  links = (links || []).filter((l) => l.key !== 'library');
  if (!links.length) return '';
  return `<p class="plinks">${links.map((l) => (l.key === 'docs'
    // Docs is a view of its own (#docs), not a Lab panel: a plain link.
    ? `<a href="#${l.key}">${esc(l.label)}</a>`
    : `<a href="#lab/${esc(l.key)}" data-labgoto="${esc(l.key)}">${esc(l.label)}</a>`)).join(' · ')}</p>`;
}

export function labOverviewHtml(panels, at, actions, links, lib) {
  const ps = panels || [];
  const bad = ps.filter((p) => p.state === 'bad');
  const warn = ps.filter((p) => p.state === 'warn');
  const head = bad.length ? ['bad', `${bad.map((p) => p.title).join(', ')} need${bad.length === 1 ? 's' : ''} a look`]
    : warn.length ? ['warn', `${warn.map((p) => p.title).join(', ')} running warm`]
    : ['ok', 'Everything is behaving'];
  const when = at ? new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
  return `<div class="labhd ${head[0]}"><i></i><b>${esc(head[1])}</b><s>${esc(when)}</s></div>
    ${labActionsHtml(actions)}
    <div class="pgrid">${ps.map(labCard).join('')}${(links || []).some((l) => l.key === 'library') ? labLibraryCardHtml(lib) : ''}</div>
    ${labLinksHtml(links)}`;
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
    </div>
    <p class="note">Nothing needs restarting afterwards: the agent picks the new
      login up from the credential file on its own. Restarting the service is
      the one thing to avoid — it hands <code>main</code> a brand-new Remote
      Control link, which is exactly the connection you are trying to get back.</p>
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

