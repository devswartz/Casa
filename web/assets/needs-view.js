/*
 * "Needs you" on the Claude page (redesign chunk 3, Devon 2026-12-01).
 * One card per thing waiting on Devon, with the REAL text and, for a question,
 * plan or approval, the answer inline: no need to open the project first.
 * Rendering is pure (data in, HTML out) so the live page, the self-tests and
 * the design renders draw the same thing; wireNeeds adds the clicks.
 *
 * Data: overview.needs[] (src/claude-needs.ts). Answers go to the existing
 * POST /api/v1/claude/sessions/:id/answer, the same body the chat card posts.
 *
 * Colours: amber = waiting on Devon (question, plan, approval, a manager's
 * notify_devon), red = a fault or an urgent notify_devon,
 * green = a team finished. The terracotta button is Claude's own action
 * (Answer / Approve), as everywhere on the page.
 *
 * For the list assembly:
 *   needsHtml(needs, now)          the whole section ('' when nothing needs him)
 *   wireNeeds(root, io)            once, on the element the section lives in
 *   needsCount(overview)           the number
 *   tabBadgeHtml(n)                the Claude tab's badge markup ('' for 0)
 */
import { esc } from './parts.js?v=131';

const KIND = {
  question: ['Question', 'wait'], plan: ['Plan to approve', 'wait'], approval: ['Approval', 'wait'],
  fault: ['Fault', 'bad'], team: ['Done', 'done'], notify: ['Needs you', 'wait'],
};

/**
 * The list as the page shows it. A project folded under a lead (the server sets
 * need.lead / lead_sid, same rule as foldLeads) does not stand alone:
 *   - its finished-team card merges into the lead's team card (counts add up,
 *     `subs` lists the parts so each can be opened); no lead card yet = one is
 *     made on the lead's session;
 *   - anything else (question, approval, fault, notify) stays, labelled
 *     "Lead › Project".
 * prefs.flat ("Show every project as its own card") returns the list as is.
 */
export function foldNeeds(needs, prefs) {
  const list = Array.isArray(needs) ? needs : [];
  if (prefs?.flat || !list.some((n) => n.lead && n.lead_sid)) return list;
  const out = [];
  const leadCards = new Map();   // lead_sid -> merged card
  const subTeams = [];
  for (const n of list) {
    if (!n.lead || !n.lead_sid) { out.push(n); continue; }
    if (n.kind === 'team') { subTeams.push(n); continue; }
    out.push({ ...n, title: `${n.lead} › ${n.project}` });
  }
  for (const n of out) if (n.kind === 'team' && !n.lead) leadCards.set(n.sid, n);
  const sum = (a, b) => ({ total: a.total + b.total, done: a.done + b.done, lost: a.lost + b.lost, failed: a.failed + b.failed, stopped: a.stopped + b.stopped });
  const groups = new Map();
  for (const t of subTeams) { const g = groups.get(t.lead_sid) || []; g.push(t); groups.set(t.lead_sid, g); }
  for (const [sid, g] of groups) {
    const total = g.reduce((a, t) => sum(a, t.crew || { total: 0, done: 0, lost: 0, failed: 0, stopped: 0 }), { total: 0, done: 0, lost: 0, failed: 0, stopped: 0 });
    const subs = g.map((t) => ({ sid: t.sid, project: t.project, crew: t.crew || null, at: t.at }));
    const at = Math.max(...g.map((t) => t.at));
    const own = leadCards.get(sid);
    if (own) { const i = out.indexOf(own); out[i] = { ...own, subs, subCrew: total, at: Math.max(own.at, at) }; }
    else out.push({ id: `team:${sid}`, kind: 'team', sid, runner: g[0].runner, machine: g[0].machine, project: g[0].lead, title: g[0].lead, at, headline: 'Team finished', body: '', subs, subCrew: total });
  }
  const order = { question: 0, plan: 0, approval: 0, notify: 0, fault: 1, team: 2 };
  return out.sort((a, b) => (order[a.kind] ?? 3) - (order[b.kind] ?? 3) || b.at - a.at);
}

/** "180 workers: 178 done · 2 stopped" from a crew. */
function crewText(c) {
  const bits = [c.done ? `${c.done} done` : '', c.lost ? `${c.lost} lost` : '', c.failed ? `${c.failed} failed` : '', c.stopped ? `${c.stopped} stopped` : ''].filter(Boolean);
  return `${c.total} ${c.total === 1 ? 'worker' : 'workers'}: ${bits.join(' · ') || 'all finished'}`;
}

export const needsCount = (ov, prefs) => foldNeeds(ov?.needs, prefs).length;

/** The Claude tab's badge: the count, capped, or nothing. */
export const tabBadgeHtml = (n) => (n > 0 ? `<i class="tabbadge" aria-label="${n} waiting for you">${n > 9 ? '9+' : n}</i>` : '');

export function agoShort(ts, now = Date.now()) {
  const m = Math.max(0, Math.round((now - ts) / 60_000));
  if (m < 1) return 'now';
  if (m < 60) return `${m}m`;
  const h = Math.round(m / 60);
  return h < 24 ? `${h}h` : `${Math.round(h / 24)}d`;
}

/** Cards the reader has opened, and what they have typed in them, kept across repaints. */
const OPEN = new Set();
const DRAFT = new Map(); // need id -> { [field name]: value | checked }
export const needsReset = () => { OPEN.clear(); DRAFT.clear(); };

const draft = (id, name) => DRAFT.get(id)?.[name];

function formHtml(n) {
  const id = n.id;
  const val = (name) => esc(draft(id, name) ?? '');
  if (n.kind === 'question') {
    const qs = n.ask?.input?.questions || [];
    return `<form class="cn-form" data-kind="question" ${OPEN.has(id) ? '' : 'hidden'}>
      ${qs.map((q, i) => `<fieldset data-q="${i}"><legend>${q.header ? `<em>${esc(q.header)}</em>` : ''}${esc(q.question)}</legend>
        ${(q.options || []).map((o, j) => `<label class="cn-opt"><input type="${q.multiSelect ? 'checkbox' : 'radio'}" name="q${i}" value="${esc(o.label)}" ${draft(id, `q${i}:${j}`) ? 'checked' : ''} data-d="q${i}:${j}"><span><b>${esc(o.label)}</b>${o.description ? `<s>${esc(o.description)}</s>` : ''}</span></label>`).join('')}
        <input class="cn-other" name="o${i}" data-d="o${i}" value="${val(`o${i}`)}" placeholder="Something else…" autocomplete="off"></fieldset>`).join('')}
      <div class="cn-acts"><button type="button" class="cn-b" data-act="deny">Skip</button><button type="submit" class="cn-b p" data-act="answer">Send answer</button></div>
    </form>`;
  }
  if (n.kind === 'plan') {
    return `<form class="cn-form" data-kind="plan" ${OPEN.has(id) ? '' : 'hidden'}>
      <div class="cn-plan">${esc(n.ask?.input?.plan || '')}</div>
      <input class="cn-other" name="msg" data-d="msg" value="${val('msg')}" placeholder="Or tell Claude what to change…" autocomplete="off">
      <div class="cn-acts"><button type="button" class="cn-b" data-act="deny">Keep planning</button><button type="button" class="cn-b p" data-act="allow">Approve</button></div>
      <button type="button" class="cn-b wide" data-act="allow-edits">Approve, auto-accept edits</button>
    </form>`;
  }
  return '';
}

/** One card. Approvals have no hidden form: Allow and Deny are right on it. */
export function needHtml(n, now = Date.now()) {
  const [label, tone] = n.kind === 'notify' && n.urgent ? ['Urgent', 'bad'] : KIND[n.kind] || [n.kind, 'wait'];
  const open = OPEN.has(n.id);
  const answerable = n.kind === 'question' || n.kind === 'plan';
  let acts;
  if (answerable) acts = `<button type="button" class="cn-b p" data-act="toggle" aria-expanded="${open}">${open ? 'Close' : n.kind === 'plan' ? 'Review plan' : 'Answer'}</button><button type="button" class="cn-b" data-act="open">Open chat</button>`;
  else if (n.kind === 'approval') acts = `<button type="button" class="cn-b" data-act="deny">Deny</button><button type="button" class="cn-b p" data-act="allow">Allow</button>`;
  else acts = `<button type="button" class="cn-b" data-act="open">Open chat</button>`;
  return `<article class="cn ${tone}" data-id="${esc(n.id)}" data-sid="${esc(n.sid)}" ${n.rid ? `data-rid="${esc(n.rid)}"` : ''} data-kind="${esc(n.kind)}">
    <div class="cn-k"><i class="cn-dot"></i><span>${esc(label)} · ${esc(n.title || n.project)}</span><s>${esc(agoShort(n.at, now))}</s></div>
    <h3>${esc(n.headline)}</h3>
    ${n.body ? `<p>${esc(n.body)}</p>` : ''}
    ${n.subs?.length ? `<p class="cn-subs">+ ${n.subs.length} sub-manager${n.subs.length === 1 ? '' : 's'}: ${esc(crewText(n.subCrew))}</p><div class="cn-acts cn-sublist">${n.subs.map((x) => `<button type="button" class="cn-b" data-act="open" data-sid="${esc(x.sid)}">${esc(x.project)}</button>`).join('')}</div>` : ''}
    ${formHtml(n)}
    <div class="cn-acts" ${answerable && open ? 'hidden' : ''}>${acts}</div>
  </article>`;
}

/** The section: '' when nothing needs Devon (it takes no room at all then). */
export function needsHtml(needs, now = Date.now(), prefs) {
  const list = foldNeeds(needs, prefs);
  if (!list.length) return '';
  return `<section class="cn-sec" id="cl-needs"><div class="cn-h">Needs you <b>${list.length}</b></div>${list.map((n) => needHtml(n, now)).join('')}</section>`;
}

/**
 * The body POSTed to /answer for a card. `picked[i]` is the chosen labels of
 * question i, `other[i]` its typed answer; `msg` the plan message. Mirrors the
 * chat card (app.js claudeAnswer) so the runner sees the same thing.
 */
export function answerBody(n, act, f = {}) {
  const rid = n.rid;
  const msg = (f.msg || '').trim();
  if (act === 'deny') return { rid, behavior: 'deny', message: msg || (n.kind === 'question' ? 'Devon skipped the question.' : undefined) };
  if (n.kind === 'question') {
    const answers = {};
    (n.ask?.input?.questions || []).forEach((q, i) => {
      const picked = [...(f.picked?.[i] || [])];
      const other = (f.other?.[i] || '').trim();
      if (other) picked.push(other);
      answers[q.question] = picked.join(', ') || '[No preference]';
    });
    return { rid, behavior: 'allow', answers };
  }
  return { rid, behavior: 'allow', then_mode: act === 'allow-edits' ? 'acceptEdits' : undefined };
}

/**
 * Clicks, once, on the element the section is painted into (delegated, so
 * repaints need no rewiring). io = {
 *   needs(): the current needs[],
 *   post(sid, body): Promise<{ok, detail?}>  (POST …/sessions/:sid/answer),
 *   open(sid): go to the chat,
 *   repaint(): redraw the section (after a card is opened or closed),
 *   error(text): show a banner }
 */
export function wireNeeds(root, io) {
  const find = (card) => io.needs().find((n) => n.id === card.dataset.id);
  root.addEventListener('input', (ev) => {
    const card = ev.target.closest?.('.cn');
    const key = ev.target.dataset?.d;
    if (!card || !key) return;
    const t = ev.target;
    const d = DRAFT.get(card.dataset.id) || {};
    d[key] = t.type === 'radio' || t.type === 'checkbox' ? t.checked : t.value;
    // Radios in one group: drop the siblings' remembered ticks.
    if (t.type === 'radio') for (const r of card.querySelectorAll(`input[name="${t.name}"]`)) if (r !== t) d[r.dataset.d] = false;
    DRAFT.set(card.dataset.id, d);
  });
  const send = async (card, act) => {
    const n = find(card);
    if (!n) return;
    const form = card.querySelector('form');
    const f = { msg: form?.querySelector('[name="msg"]')?.value, picked: [], other: [] };
    form?.querySelectorAll('fieldset[data-q]').forEach((fs) => {
      const i = Number(fs.dataset.q);
      f.picked[i] = [...fs.querySelectorAll('input:checked')].map((x) => x.value);
      f.other[i] = fs.querySelector('.cn-other')?.value || '';
    });
    const btns = card.querySelectorAll('button');
    btns.forEach((b) => { b.disabled = true; });
    card.classList.add('busy');
    let r;
    try { r = await io.post(n.sid, answerBody(n, act, f)); } catch (err) { r = { ok: false, detail: err?.message || 'network error' }; }
    if (r?.ok) { OPEN.delete(n.id); DRAFT.delete(n.id); return; } // the next overview drops the card
    card.classList.remove('busy');
    btns.forEach((b) => { b.disabled = false; });
    io.error(`Not answered: ${r?.detail || 'try again'}`);
  };
  root.addEventListener('click', (ev) => {
    const b = ev.target.closest?.('button[data-act]');
    const card = b?.closest('.cn');
    if (!b || !card) return;
    const act = b.dataset.act;
    if (act === 'open') io.open(b.dataset.sid || card.dataset.sid);
    else if (act === 'toggle') { const id = card.dataset.id; if (OPEN.has(id)) OPEN.delete(id); else OPEN.add(id); io.repaint(); }
    else send(card, act);
  });
  root.addEventListener('submit', (ev) => {
    const card = ev.target.closest?.('.cn');
    if (!card) return;
    ev.preventDefault();
    send(card, 'answer');
  });
}
