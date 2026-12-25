/*
 * Receipts (docs/receipts.md), shown in two places:
 *
 *   #kitchen/receipts        the list, plus "Add a receipt" (photos / PDFs, saved emails, the Amazon
 *                            export, pasted text, typed in) and the imports with their problems
 *   #kitchen/receipts/<id>   one receipt: review and correct the draft, confirm,
 *                            reopen, delete; Money fields when the person has Money
 *   Money tab                a Receipts block for the month (moneyReceiptsHtml)
 *
 * The draft is never saved as a purchase until someone confirms it, and casa
 * refuses to confirm a receipt that does not add up. The check is shown
 * live as lines are edited (liveCheck, the same sums as src/receipts.ts
 * checkReceipt) so the person sees exactly which way it is off.
 *
 * FAILS VISIBLY: a receipt that could not be read stays in the list as
 * "Could not read" with casa's reason and a Retry; nothing turns into an
 * empty receipt quietly.
 */
import { esc } from './parts.js?v=134';
import { svg } from './icons.js?v=134';

/* ------------------------------------------------------------ pure helpers */

/** 1299 → "12.99", -300 → "-3.00", null → "". */
export const toDollars = (c) => (c == null || !Number.isFinite(c) ? '' : `${c < 0 ? '-' : ''}${(Math.abs(c) / 100).toFixed(2)}`);
/** 1299 → "$12.99". */
export const money = (c) => (c == null ? '—' : `${c < 0 ? '−' : ''}$${(Math.abs(c) / 100).toFixed(2)}`);

/** "12.99", "$1,234.5", "3.00-", "(3.00)" → cents; "" → null; anything else → NaN (not an amount). */
export function parseDollars(v) {
  let s = String(v ?? '').trim().replace(/[$,\s]/g, '');
  if (!s) return null;
  let neg = false;
  if (s.endsWith('-')) { neg = true; s = s.slice(0, -1); }
  if (s.startsWith('-')) { neg = !neg; s = s.slice(1); }
  if (s.startsWith('(') && s.endsWith(')')) { neg = true; s = s.slice(1, -1); }
  const m = /^(\d+)(?:\.(\d{1,2}))?$/.exec(s) || /^()\.(\d{1,2})$/.exec(s);
  if (!m) return NaN;
  const c = Number(m[1] || 0) * 100 + Number((m[2] ?? '0').padEnd(2, '0'));
  return neg ? -c : c;
}

/**
 * The self-check on what is on screen: items and fees add, discounts and refunds
 * subtract (whatever sign was typed), plus tax must equal the total; a printed
 * subtotal must equal the lines. Same rule as the server, which re-checks.
 */
const givesBack = (kind) => kind === 'discount' || kind === 'refund';
export function liveCheck(e) {
  const notes = [];
  let sum = 0;
  let bad = 0;
  for (const l of e.lines) {
    const c = parseDollars(l.amount);
    if (c == null || Number.isNaN(c)) { bad++; continue; }
    sum += givesBack(l.kind) ? -Math.abs(c) : c;
  }
  if (bad) notes.push(`${bad} line${bad === 1 ? ' has' : 's have'} no amount.`);
  if (!e.lines.length) notes.push('There are no lines.');
  const sub = parseDollars(e.subtotal);
  const tax = parseDollars(e.tax);
  const total = parseDollars(e.total);
  if (Number.isNaN(sub) || Number.isNaN(tax) || Number.isNaN(total)) notes.push('A subtotal, tax or total is not an amount.');
  if (sub != null && !Number.isNaN(sub) && sub !== sum) notes.push(`The lines add up to ${money(sum)} but the subtotal says ${money(sub)} (off by ${money(sum - sub)}).`);
  if (total == null || Number.isNaN(total)) {
    if (total == null) notes.push('There is no total to check against.');
    return { sum, delta: null, ok: false, notes };
  }
  const delta = sum + (Number.isNaN(tax) ? 0 : tax ?? 0) - total;
  if (delta !== 0) notes.push(`Lines ${money(sum)} + tax ${money(tax ?? 0)} = ${money(sum + (tax ?? 0))}, but the total is ${money(total)} (off by ${money(delta)}).`);
  if (!e.date) notes.push('There is no purchase date.');
  return { sum, delta, ok: !notes.length, notes };
}

/** A stored receipt → the editable form state (amounts as dollar strings). */
export function editOf(r) {
  const [date, time] = String(r.purchased_at || '').split('T');
  return {
    merchant: r.merchant || '', chain: r.chain || '', store_number: r.store_number || '', location: r.location || '',
    date: date || '', time: time || '',
    subtotal: toDollars(r.subtotal_cents), tax: toDollars(r.tax_cents), total: toDollars(r.total_cents),
    items_sold: r.items_sold == null ? '' : String(r.items_sold),
    payment_last4: r.payment_last4 || '', payment_method: r.payment_method || '', visibility: r.visibility || 'household',
    lines: (r.lines || []).map((l) => ({
      id: l.id ?? null, raw: l.raw || '', kind: l.kind || 'item', item_code: l.item_code || '', description: l.description || l.raw || '',
      qty: l.qty == null ? '' : String(l.qty), qty_unit: l.qty_unit || '',
      amount: toDollars(givesBack(l.kind) ? Math.abs(l.line_cents) : l.line_cents),
      unit_price: toDollars(l.unit_price_cents),
      applies_to: l.applies_to == null ? '' : String(l.applies_to),
      budget_category: l.budget_category || '', item_id: l.item_id ?? null, product_id: l.product_id ?? null,
      match_how: l.match_how ?? null, match_confidence: l.match_confidence ?? null,
    })),
  };
}

/** The form state → the PUT body (src/receipts-routes.ts draftFromBody). */
export function bodyOf(e, finance) {
  const b = {
    merchant: e.merchant, chain: e.chain, store_number: e.store_number, location: e.location,
    purchased_at: e.date ? `${e.date}${e.time ? `T${e.time.slice(0, 5)}` : ''}` : null,
    subtotal_cents: e.subtotal, tax_cents: e.tax, total_cents: e.total, items_sold: e.items_sold,
    lines: e.lines.map((l) => ({
      id: l.id ?? null, raw: l.raw || l.description, kind: l.kind, item_code: l.item_code, description: l.description,
      qty: l.qty, qty_unit: l.qty_unit, unit_price: l.unit_price, amount: l.amount,
      applies_to: l.kind === 'discount' ? l.applies_to : null,
      ...(finance ? { budget_category: l.budget_category } : {}),
      item_id: l.item_id, product_id: l.product_id, match_how: l.match_how, match_confidence: l.match_confidence,
    })),
  };
  if (finance) Object.assign(b, { payment_last4: e.payment_last4, payment_method: e.payment_method, visibility: e.visibility });
  return b;
}

/** Remove line `i` (0-based); discounts that pointed at later lines follow them. */
export function dropLine(e, i) {
  const no = i + 1;
  e.lines.splice(i, 1);
  for (const l of e.lines) {
    const a = Number(l.applies_to);
    if (!l.applies_to) continue;
    if (a === no) l.applies_to = '';
    else if (a > no) l.applies_to = String(a - 1);
  }
  return e;
}

const STATUS = {
  draft: ['Ready to confirm', 'ok'], needs_review: ['Check needed', 'warn'],
  confirmed: ['Confirmed', 'done'], failed: ['Could not read', 'bad'],
};
export const statusLabel = (s) => (STATUS[s] || [s, ''])[0];
const chip = (s) => `<span class="rstat ${(STATUS[s] || ['', ''])[1]}">${esc(statusLabel(s))}</span>`;
const storeOf = (r) => r.merchant || r.chain || (unread(r) ? 'Unread receipt' : 'Receipt');
const dayOf = (iso) => {
  if (!iso) return 'no date';
  const d = new Date(`${String(iso).slice(0, 10)}T12:00:00`);
  return Number.isNaN(+d) ? String(iso) : d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
};

/** Faults a person has to know about, above the list (Kitchen and Money both show them). */
export const noticesHtml = (list) => (list || []).map((n) => `<p class="kerr" role="alert">${esc(n)}</p>`).join('');

/** Nothing was read off it: the reading failed, or was put off at a spending limit. */
export const unread = (r) => r.status === 'failed' || (r.status !== 'confirmed' && !!r.error && !r.lines?.length);

/** The Claude limits, for an admin: what is spent and a box to change each. */
export function budgetHtml(caps) {
  if (!caps?.length) return '';
  const name = (c) => `${c.period === 'day' ? 'Today' : c.period === 'month' ? 'This month' : 'Old receipts, one time'}${c.scope === 'all' ? '' : ` (${c.scope})`}`;
  const usd = (n) => (n / 1e6).toFixed(2);
  return `<details class="kcard"${caps.some((c) => c.reached) ? ' open' : ''}><summary><b>Claude budget</b></summary>
    <p class="rsmall">What reading receipts and matching list items may cost. At a limit casa stops asking Claude and says so.</p>
    ${caps.map((c) => `<form class="krow" data-budget="${esc(c.scope)}|${esc(c.period)}"><label class="kfield grow"><span>${esc(name(c))}: $${usd(c.spent_microusd)} spent${c.reached ? ', limit reached' : ''}${c.proposed ? ' (suggested limit)' : ''}</span><input name="cap" inputmode="decimal" value="${usd(c.cap_microusd)}" required></label><button type="submit" class="kbtn">Save</button></form>`).join('')}
  </details>`;
}

/** "Looks like receipt #12": the same store, day and total. A person decides; nothing is merged. */
export function duplicateHtml(r) {
  if (r.status !== 'needs_review' || !r.duplicate_of?.length) return '';
  const open = r.duplicate_of.map((d) => `<button type="button" class="kbtn ghost" data-go="kitchen/receipts/${d.id}">Open receipt #${d.id}</button>`).join('');
  return `<div class="kcard kwarn"><p><b>Looks like receipt ${r.duplicate_of.map((d) => `#${d.id}`).join(' and ')}</b>: same store, day and total. If it is the same one, delete this one. If you really bought twice, confirm it.</p><div class="krow">${open}</div></div>`;
}

/** What a chosen file is, by its name: a receipt, a saved email (or a mailbox of them), or the Amazon order export. */
export const uploadKind = (file) => (/\.(eml|mbox)$/i.test(file.name || '') || file.type === 'message/rfc822' ? 'email' : /\.csv$/i.test(file.name || '') ? 'amazon' : 'receipt');

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const OUTCOMES = [['added', 'added'], ['check', 'to check'], ['noted', 'noted on an order'], ['present', 'already there'], ['ignored', 'left out'], ['failed', 'not read']];

/** What became of every file (and every email in a mailbox), by name, with the reason. */
export function resultsHtml(list) {
  if (!list?.length) return '';
  const sum = OUTCOMES.map(([k, label]) => [list.filter((r) => r.outcome === k).length, label]).filter(([n]) => n).map(([n, label]) => `${n} ${label}`).join(', ');
  const label = Object.fromEntries(OUTCOMES);
  const rows = list.map((r) => {
    const inner = `<span class="rrow-t"><b>${esc(r.name)}</b><small>${esc(r.text || '')}</small></span><span class="rrow-r"><span class="rstat ${{ added: 'ok', failed: 'bad', check: 'warn' }[r.outcome] || ''}">${esc(label[r.outcome] || r.outcome)}</span></span>`;
    return r.receipt_id ? `<li><button type="button" class="rrow" data-go="kitchen/receipts/${Number(r.receipt_id)}">${inner}</button></li>` : `<li><div class="rrow">${inner}</div></li>`;
  }).join('');
  return `<div class="kcard" role="status"><h4>${esc(sum)}</h4><ul class="rlist">${rows}</ul><div class="krow end"><button type="button" class="kbtn ghost" data-receipt-results-close>Close</button></div></div>`;
}

const DOC = { stored: ['Not read yet', 'warn'], parsed: ['Read', 'done'], needs_review: ['Needs attention', 'warn'], quarantined: ['Kept aside', 'bad'], error: ['Could not read', 'bad'] };
/** Emails and order files that came in: the ones with a problem first, each with its reason. */
export function documentsHtml(d, busy = false) {
  if (!d) return '';
  if (d.error) return `<p class="kerr" role="alert">${esc(d.error)}</p>`;
  if (!d.documents?.length) return '';
  const wrong = (x) => (x.status === 'parsed' ? 1 : 0);
  const row = (x) => `<li><div class="rrow"><span class="rrow-t"><b>${esc(x.chain || '')} ${x.kind === 'csv' ? 'order file' : 'email'}</b><small>added ${esc(dayOf(x.received_at))}${x.reason ? ` · ${esc(x.reason)}` : ''}</small></span>
    <span class="rrow-r"><span class="rstat ${(DOC[x.status] || ['', ''])[1]}">${esc((DOC[x.status] || [x.status])[0])}</span>
      <span class="krow">${x.can_retry ? `<button type="button" class="kbtn" data-doc-retry="${Number(x.id)}"${busy ? ' disabled' : ''}>Try again</button>` : ''}<button type="button" class="kbtn ghost" data-doc-del="${Number(x.id)}"${busy ? ' disabled' : ''}>Delete</button></span></span></div></li>`;
  const list = [...d.documents].sort((a, b) => wrong(a) - wrong(b));
  return `<details class="kcard"${list.some((x) => !wrong(x)) ? ' open' : ''}><summary><b>Imports</b></summary>
    <p class="rsmall">Emails and order files casa read. An email itself is removed after 30 days; deleting it here keeps its receipts.${d.total > list.length ? ` The newest ${list.length} of ${d.total} are shown.` : ''}</p>
    <ul class="rlist">${list.map(row).join('')}</ul></details>`;
}

/** One row of a receipts list (Kitchen and Money both use it). */
export function receiptRowHtml(r) {
  return `<li><button type="button" class="rrow" data-go="kitchen/receipts/${r.id}">
    <span class="rrow-t"><b>${esc(storeOf(r))}</b><small>${esc(dayOf(r.purchased_at))}${r.line_count != null ? ` · ${r.line_count} line${r.line_count === 1 ? '' : 's'}` : ''}</small></span>
    <span class="rrow-r"><b>${money(r.total_cents)}</b>${chip(r.status)}</span></button></li>`;
}

/**
 * The Money tab's Receipts block for one month: confirmed spending by budget
 * category (from receipt lines, tax shared out), and every receipt of the
 * month. `err` is shown in the block, never instead of the rest of Money.
 */
export function moneyReceiptsHtml(d, err, busy = false) {
  const add = `<label class="rx-add">${svg('add')}<span>${busy ? 'Reading…' : 'Add receipt'}</span>
    <input type="file" accept="image/*,application/pdf" data-money-receipt hidden${busy ? ' disabled' : ''}></label>`;
  if (err) return `<h3>Receipts ${add}</h3><p class="note bad" role="alert">${esc(err)}</p>`;
  if (!d) return `<h3>Receipts ${add}</h3><p class="note">loading…</p>`;
  const s = d.summary;
  const cats = (s.categories || []).map((c) => `<li class="rx-cat"><span>${esc(c.category || 'No category yet')}</span><b>${money(c.cents)}</b></li>`).join('');
  const open = (d.receipts || []).filter((r) => r.status !== 'confirmed').length;
  return `<h3>Receipts ${add}</h3>
    ${noticesHtml(d.notices)}
    ${s.receipts ? `<p class="note">${s.receipts} confirmed receipt${s.receipts === 1 ? '' : 's'}: ${money(s.total_cents)} including ${money(s.tax_cents)} tax${s.refunds_cents ? `, after ${money(-s.refunds_cents)} in refunds` : ''}.</p>
      <ul class="rx-cats">${cats}</ul>` : '<p class="note">No confirmed receipts this month.</p>'}
    ${open ? `<p class="note warn">${open} receipt${open === 1 ? ' is' : 's are'} not confirmed yet.</p>` : ''}
    ${d.receipts?.length ? `<ul class="rlist">${d.receipts.map(receiptRowHtml).join('')}</ul>` : ''}`;
}

/* ------------------------------------------------------------- the screen */

/**
 * The receipts part of Kitchen. kitchen-view.js owns the page (header, tabs,
 * the note line) and hands the body and its events to this.
 */
export function createReceipts({ call, json, say, paint, go, ask }) {
  const R = {
    list: null, listErr: null, notices: [], budget: null, reader: null, finance: false,
    cur: null, curErr: null, edit: null, check: null, busy: null, adding: null, results: null, docs: null,
    cands: null, candsErr: null, cats: null,
  };
  const setCur = (r, finance) => {
    R.cur = r; R.finance = !!finance; R.curErr = null;
    R.edit = r && r.status !== 'confirmed' && !unread(r) ? editOf(r) : null;
    R.cands = null; R.candsErr = null;
  };

  async function loadList() {
    try { const d = await call('/api/v1/receipts'); R.list = d.receipts; R.reader = d.reader; R.notices = d.notices || []; R.budget = d.budget || null; R.finance = d.finance; R.listErr = null; } catch (e) { R.listErr = e.message; }
    paint();
    try { R.docs = await call('/api/v1/receipts/documents'); } catch (e) { R.docs = { error: `Imports could not be loaded: ${e.message}` }; }
    paint();
  }
  async function loadOne(id) {
    if (R.cur?.id !== Number(id)) { R.cur = null; R.edit = null; }
    R.curErr = null; paint();
    try { const d = await call(`/api/v1/receipts/${id}`); setCur(d.receipt, d.finance); } catch (e) { R.curErr = e.message; }
    paint();
    if (R.finance && !R.cats) {
      call('/api/v1/receipts/money/categories').then((d) => { R.cats = d.categories || []; if (d.error) R.catsErr = d.error; paint(); }, (e) => { R.cats = []; R.catsErr = e.message; paint(); });
    }
  }

  /** After an upload or paste: open what was read, or the failed receipt with its reason. */
  async function added(promise) {
    R.busy = 'add'; paint();
    try {
      const d = await promise;
      R.list = null; R.adding = null;
      say(d.check?.ok === false ? 'Read. It does not add up yet: check the lines marked below.' : 'Read. Check it against the paper, then confirm.', d.check?.ok === false);
      go(`kitchen/receipts/${d.receipt.id}`);
    } catch (e) {
      say(e.message, true);
      // A failed read is kept (with its reason) so it can be retried; a duplicate points at the first one.
      if (e.data?.receipt_id) go(`kitchen/receipts/${e.data.receipt_id}`);
      else loadList();
    }
    R.busy = null; paint();
  }
  const upload = (file, from = 'kitchen') => call(`/api/v1/receipts?from=${from}`, { method: 'POST', headers: { 'Content-Type': file.type || 'application/octet-stream' }, body: file });

  const send = (url, file, type) => call(url, { method: 'POST', headers: { 'Content-Type': type }, body: file });

  /** One file → what became of it: a row, or one per email of a mailbox. */
  async function bringIn(file) {
    const name = file.name || 'Photo';
    const kind = uploadKind(file);
    if (kind === 'email') {
      const mbox = /\.mbox$/i.test(name);
      const { messages } = await send('/api/v1/receipts/email', file, mbox ? 'application/mbox' : 'message/rfc822');
      return messages.map((m) => ({
        name: mbox ? `${name}, email ${m.n}` : name, receipt_id: m.receipt_id, text: m.reason || 'A new receipt to check and confirm.',
        outcome: m.outcome !== 'imported' ? m.outcome : !m.receipt_id ? 'noted' : m.reason ? 'check' : 'added',
      }));
    }
    if (kind === 'amazon') {
      const url = '/api/v1/receipts/import/amazon';
      const dry = await send(`${url}?dry_run=1`, file, 'text/csv');
      const skipped = [dry.receipts.present && `${dry.receipts.present} already there`, dry.rows.cancelled && `${plural(dry.rows.cancelled, 'row')} cancelled`, dry.rows.pending && `${plural(dry.rows.pending, 'row')} not shipped yet`, dry.rows.failed && `${plural(dry.rows.failed, 'row')} casa cannot read`].filter(Boolean).join(', ');
      if (dry.receipts.new && !(await ask(`Add ${plural(dry.receipts.new, 'receipt')} from this Amazon file, to check and confirm?${skipped ? ` Left out: ${skipped}.` : ''}`, 'Add'))) return [{ name, outcome: 'ignored', text: 'You chose not to add it.' }];
      const d = await send(url, file, 'text/csv');
      return [
        { name, outcome: d.receipts.new ? d.receipts.needs_review ? 'check' : 'added' : d.rows.failed ? 'failed' : d.receipts.present ? 'present' : 'ignored',
          text: `${plural(d.receipts.new, 'new receipt')}${d.receipts.needs_review ? `, ${d.receipts.needs_review} not adding up` : ''}${skipped ? `. Left out: ${skipped}` : ''}. ${d.notes.join(' ')}` },
        ...d.present.filter((p) => p.note !== 'already present').map((p) => ({ name, outcome: 'check', receipt_id: p.receipt_id, text: `Already there, but it ${p.note}` })),
        ...d.failed_rows.map((f) => ({ name: `${name}, row ${f.row}`, outcome: 'failed', text: f.reason })),
      ];
    }
    const d = await upload(file);
    return [{ name, receipt_id: d.receipt.id, outcome: d.check?.ok === false ? 'check' : 'added', text: `${storeOf(d.receipt)}, ${money(d.receipt.total_cents)}${d.check?.ok === false ? '. It does not add up yet.' : ''}` }];
  }

  /** Several files, or an import: one after the other, and the list says what became of each. */
  async function addAll(files) {
    R.busy = 'add'; R.results = []; paint();
    for (const file of files) {
      try { R.results.push(...await bringIn(file)); } catch (e) {
        R.results.push({ name: file.name || 'Photo', outcome: e.status === 409 ? 'present' : 'failed', receipt_id: e.data?.receipt_id, text: e.message });
      }
      paint();
    }
    R.busy = null; R.list = null;
    await loadList();
  }

  /* --------------------------------------------------------------- paint */

  function listHtml() {
    const busy = R.busy === 'add';
    const add = `<div class="kcard">
      <h4>Add a receipt</h4>
      <div class="krow small">
        <label class="kbtn pri${busy ? ' dis' : ''}">${svg('photo_library')}<span>${busy ? 'Reading…' : 'Choose files'}</span><input type="file" multiple accept="image/*,application/pdf,message/rfc822,.eml,.mbox${R.finance ? ',text/csv,.csv' : ''}" data-receipt-file hidden${busy ? ' disabled' : ''}></label>
        <button type="button" class="kbtn ghost" data-receipt-adding="text"${busy ? ' disabled' : ''}>${svg('description')}<span>Paste text</span></button>
        <button type="button" class="kbtn ghost" data-receipt-manual${busy ? ' disabled' : ''}>${svg('add')}<span>Type it in</span></button>
      </div>
      <p class="rsmall">Photos, PDFs and saved emails (.eml, .mbox)${R.finance ? ', or the Amazon order history (CSV)' : ''}. You can choose several at once.</p>
      ${R.adding === 'text' ? `<form data-receipt-text class="krow"><label class="kfield grow"><span>Receipt text (an emailed or online receipt)</span><textarea name="text" rows="6" required></textarea></label>
        <div class="krow end"><button type="button" class="kbtn" data-receipt-adding="">Cancel</button><button type="submit" class="kbtn pri"${busy ? ' disabled' : ''}>Read it</button></div></form>` : ''}
      ${R.reader === 'parser-only' ? '<p class="rsmall">Photos and PDFs need the Claude reader, which is not set up on this server (ANTHROPIC_API_KEY). Costco text still reads; anything else can be typed in.</p>' : ''}
    </div>`;
    let body;
    if (R.listErr) body = `<p class="kerr" role="alert">${esc(R.listErr)} <button type="button" class="kbtn" data-reload>Try again</button></p>`;
    else if (!R.list) body = '<p class="empty">Loading…</p>';
    else if (!R.list.length) body = '<p class="empty">No receipts yet. Add a photo of one, or the PDF from an online order.</p>';
    else body = `<ul class="rlist kcard">${R.list.map(receiptRowHtml).join('')}</ul>`;
    return noticesHtml(R.notices) + add + resultsHtml(R.results) + body + documentsHtml(R.docs, !!R.busy) + budgetHtml(R.budget);
  }

  const inp = (f, v, attrs = '') => `<input data-rf="${f}" value="${esc(v)}" ${attrs}>`;
  const field = (label, f, v, attrs = '', cls = '') => `<label class="kfield ${cls}"><span>${label}</span>${inp(f, v, attrs)}</label>`;

  function checkHtml(c) {
    return c.ok
      ? `<p class="knote" role="status">${svg('check')} Adds up: lines ${money(c.sum)} + tax = total.</p>`
      : `<div class="kerr" role="alert"><b>Does not add up yet</b>${c.notes.map((n) => `<p>${esc(n)}</p>`).join('')}</div>`;
  }

  function lineEditHtml(l, i, e) {
    const items = e.lines.map((x, j) => (x.kind === 'item' && j !== i ? `<option value="${j + 1}"${String(j + 1) === l.applies_to ? ' selected' : ''}>#${j + 1} ${esc((x.description || '').slice(0, 24))}</option>` : '')).join('');
    const amt = parseDollars(l.amount);
    return `<li class="rline${amt == null || Number.isNaN(amt) ? ' bad' : ''}${givesBack(l.kind) ? ' disc' : ''}" data-li="${i}">
      <div class="rl-top"><span class="rl-no">#${i + 1}</span>
        <select data-lf="kind" aria-label="Line ${i + 1} kind"><option value="item"${l.kind === 'item' ? ' selected' : ''}>Item</option><option value="discount"${l.kind === 'discount' ? ' selected' : ''}>Discount</option><option value="fee"${l.kind === 'fee' ? ' selected' : ''}>Fee / deposit</option><option value="refund"${l.kind === 'refund' ? ' selected' : ''}>Refund (returned)</option></select>
        <button type="button" class="kx" data-line-del="${i}" aria-label="Remove line ${i + 1}">${svg('close')}</button></div>
      <div class="krow">
        <label class="kfield grow"><span>Description</span><input data-lf="description" value="${esc(l.description)}"></label>
        <label class="kfield"><span>${l.kind === 'discount' ? 'Off' : l.kind === 'refund' ? 'Given back' : 'Amount'}</span><input data-lf="amount" inputmode="decimal" value="${esc(l.amount)}" placeholder="0.00"></label>
      </div>
      <div class="krow">
        <label class="kfield"><span>Code</span><input data-lf="item_code" value="${esc(l.item_code)}"></label>
        ${l.kind === 'discount' ? `<label class="kfield grow"><span>Taken off</span><select data-lf="applies_to"><option value="">The whole receipt</option>${items}</select></label>`
          : `<label class="kfield"><span>Qty</span><input data-lf="qty" inputmode="decimal" value="${esc(l.qty)}"></label>
             <label class="kfield"><span>Each</span><input data-lf="unit_price" inputmode="decimal" value="${esc(l.unit_price)}"></label>`}
        ${R.finance && l.kind !== 'discount' ? `<label class="kfield grow"><span>Budget category</span><input data-lf="budget_category" value="${esc(l.budget_category)}" list="rcats"></label>` : ''}
      </div>
      ${l.raw && l.raw !== l.description ? `<p class="rraw">${esc(l.raw)}</p>` : ''}
    </li>`;
  }

  function editHtml(r, e) {
    const c = liveCheck(e);
    return `<form class="kcard redit" data-receipt-edit>
      <h4>Store and totals</h4>
      <div class="krow">${field('Store', 'merchant', e.merchant, 'autocomplete="off"', 'grow')}${field('Chain', 'chain', e.chain, 'placeholder="Costco, Walmart…"')}</div>
      <div class="krow">${field('Date', 'date', e.date, 'type="date"')}${field('Time', 'time', e.time, 'type="time"')}${field('Store #', 'store_number', e.store_number)}</div>
      <div class="krow">${field('Subtotal', 'subtotal', e.subtotal, 'inputmode="decimal"')}${field('Tax', 'tax', e.tax, 'inputmode="decimal"')}${field('Total', 'total', e.total, 'inputmode="decimal"')}</div>
      ${R.finance ? `<h4>Money</h4><div class="krow">${field('Card (last 4)', 'payment_last4', e.payment_last4, 'inputmode="numeric" maxlength="4"')}${field('Paid with', 'payment_method', e.payment_method, 'placeholder="Visa, cash…"')}
        <label class="kfield"><span>Who sees it</span><select data-rf="visibility"><option value="household"${e.visibility === 'household' ? ' selected' : ''}>Household (Kitchen)</option><option value="finance"${e.visibility === 'finance' ? ' selected' : ''}>Money only</option></select></label></div>` : ''}
      <div data-rcheck>${checkHtml(c)}</div>
      <h4>Lines</h4>
      <ul class="rlines">${e.lines.map((l, i) => lineEditHtml(l, i, e)).join('')}</ul>
      ${R.finance && R.cats?.length ? `<datalist id="rcats">${R.cats.map((x) => `<option value="${esc(x)}">`).join('')}</datalist>` : ''}
      <div class="krow"><button type="button" class="kbtn ghost" data-line-add>${svg('add')}<span>Add a line</span></button></div>
      <div class="krow end">
        <button type="button" class="kbtn bad" data-receipt-del>Delete</button>
        <button type="submit" class="kbtn"${R.busy ? ' disabled' : ''}>Save draft</button>
        <button type="button" class="kbtn pri" data-receipt-confirm${R.busy || !c.ok ? ' disabled' : ''}>${svg('check')}<span>Confirm</span></button>
      </div>
      ${!c.ok ? '<p class="rsmall">Confirm is off until the receipt adds up and has a date: correct a line, or the total.</p>' : ''}
    </form>`;
  }

  function confirmedHtml(r) {
    const rows = r.lines.map((l) => {
      const paid = l.kind === 'item' ? l.line_cents - (l.discount_cents || 0) : l.line_cents;
      return `<li class="rcl${givesBack(l.kind) ? ' disc' : ''}"><span class="rcl-t"><b>${l.kind === 'refund' ? 'Refund: ' : ''}${esc(l.description || l.raw)}</b>
        <small>${l.item_code ? `#${esc(l.item_code)} · ` : ''}${l.qty && l.qty !== 1 ? `${l.qty}${l.qty_unit ? ` ${esc(l.qty_unit)}` : ''} · ` : ''}${l.discount_cents ? `${money(l.line_cents)} less ${money(l.discount_cents)}` : ''}${l.tax_alloc_cents ? ` · tax ${money(l.tax_alloc_cents)}` : ''}</small>
        ${R.finance && l.kind !== 'discount' ? `<input class="rcat" data-line-cat="${l.line_no}" value="${esc(l.budget_category || '')}" placeholder="Budget category" list="rcats" aria-label="Budget category for ${esc(l.description || l.raw)}">` : ''}</span>
        <b class="rcl-a">${l.kind === 'discount' && l.applies_to ? '' : money(paid)}</b></li>`;
    }).join('');
    return `<div class="kcard">
      <div class="rtot"><span>Subtotal</span><b>${money(r.subtotal_cents)}</b><span>Tax</span><b>${money(r.tax_cents)}</b><span>Total</span><b class="big">${money(r.total_cents)}</b></div>
      ${R.finance && (r.payment_last4 || r.payment_method) ? `<p class="rsmall">Paid with ${esc(r.payment_method || 'card')}${r.payment_last4 ? ` ending ${esc(r.payment_last4)}` : ''}.</p>` : ''}
      <ul class="rclines">${rows}</ul>
      ${R.finance && R.cats?.length ? `<datalist id="rcats">${R.cats.map((x) => `<option value="${esc(x)}">`).join('')}</datalist>` : ''}
      ${R.catsErr && R.finance ? `<p class="rsmall bad">${esc(R.catsErr)}</p>` : ''}
      <div class="krow end"><button type="button" class="kbtn bad" data-receipt-del>Delete</button><button type="button" class="kbtn" data-receipt-reopen>Reopen to edit</button></div>
    </div>
    ${R.finance ? sureHtml(r) : ''}`;
  }

  function sureHtml(r) {
    let inner;
    if (r.sure_txn_id) {
      const t = r.sure_txn || {};
      inner = `<p class="knote">Linked to ${esc(t.name || 'a bank transaction')}, ${esc(dayOf(t.date))}, ${money(t.amount_cents)}.</p>
        <div class="krow end"><button type="button" class="kbtn ghost" data-sure-link="">Unlink</button></div>`;
    } else if (R.candsErr) inner = `<p class="kerr" role="alert">${esc(R.candsErr)}</p>`;
    else if (R.cands) {
      inner = R.cands.length
        ? `<ul class="rlist">${R.cands.map((c) => `<li><div class="rrow"><span class="rrow-t"><b>${esc(c.name || 'Transaction')}</b><small>${esc(dayOf(c.date))}${c.account ? ` · ${esc(c.account)}` : ''}${c.days ? ` · ${c.days > 0 ? '+' : ''}${c.days} day${Math.abs(c.days) === 1 ? '' : 's'}` : ''}</small></span>
            <span class="rrow-r"><b>${money(c.amount_cents)}</b><button type="button" class="kbtn pri" data-sure-link="${esc(c.id)}">Link</button></span></div></li>`).join('')}</ul>`
        : `<p class="rsmall">No bank transaction of exactly ${money(r.total_cents)} from the day before to four days after. It may not have posted yet.</p>`;
    } else inner = `<div class="krow"><button type="button" class="kbtn ghost" data-sure-find${R.busy ? ' disabled' : ''}>${svg('account_balance_wallet')}<span>Find the bank transaction</span></button></div>`;
    return `<div class="kcard"><h4>Money</h4>${inner}</div>`;
  }

  function oneHtml() {
    if (R.curErr) return `<p class="kerr" role="alert">${esc(R.curErr)} <button type="button" class="kbtn" data-reload>Try again</button></p>`;
    const r = R.cur;
    if (!r) return '<p class="empty">Loading…</p>';
    const file = r.file ? `<a class="klink" href="/api/v1/receipts/${r.id}/file" target="_blank" rel="noopener">${svg('attach_file')}<span>Original ${r.file_type === 'application/pdf' ? 'PDF' : 'photo'}</span></a>` : '';
    const top = `<div class="kcard rhead"><div><b>${esc(storeOf(r))}</b><small>${esc(dayOf(r.purchased_at))}${r.location ? ` · ${esc(r.location)}` : ''}</small></div>${chip(r.status)}</div>
      <div class="krow rmeta">${file}<span class="rsmall">${unread(r) ? 'Not read' : `Read by ${esc(r.extractor)}`}${r.uploaded_by ? `, added by ${esc(r.uploaded_by)}` : ''}${r.confirmed_by ? `, confirmed by ${esc(r.confirmed_by)}` : ''}.</span></div>
      ${r.warnings?.length ? `<div class="kcard kwarn">${r.warnings.map((w) => `<p>${esc(w)}</p>`).join('')}</div>` : ''}
      ${duplicateHtml(r)}`;
    if (unread(r)) {
      return `${top}<div class="kerr" role="alert"><b>${r.status === 'failed' ? 'casa could not read this receipt.' : 'This receipt is not read yet.'}</b><p>${esc(r.error || 'No reason was recorded.')}</p></div>
        <div class="krow end"><button type="button" class="kbtn bad" data-receipt-del>Delete</button>
          ${r.file ? `<button type="button" class="kbtn"${R.busy ? ' disabled' : ''} data-receipt-retry>${svg('replay')}<span>${R.busy === 'retry' ? 'Reading…' : 'Read it again'}</span></button>` : ''}
          <button type="button" class="kbtn pri" data-receipt-typein>Type it in</button></div>`;
    }
    return top + (r.error && r.status !== 'confirmed' ? noticesHtml([r.error]) : '') + (r.status === 'confirmed' ? confirmedHtml(r) : editHtml(r, R.edit));
  }

  /* -------------------------------------------------------------- events */

  async function save() {
    const d = await call(`/api/v1/receipts/${R.cur.id}`, json('PUT', bodyOf(R.edit, R.finance)));
    setCur(d.receipt, d.finance);
    return d;
  }
  const act = async (name, fn) => {
    R.busy = name; paint();
    try { await fn(); } catch (e) { say(e.message, true); }
    R.busy = null; paint();
  };

  async function onClick(ev) {
    const t = ev.target;
    const r = R.cur;
    const ad = t.closest('[data-receipt-adding]');
    if (ad) { R.adding = ad.dataset.receiptAdding || null; paint(); return true; }
    if (t.closest('[data-receipt-manual]')) {
      R.busy = 'add'; paint();
      try { const d = await call('/api/v1/receipts/manual', json('POST', { from: 'kitchen' })); R.list = null; say('Type in the store, date, lines and totals from the paper.'); go(`kitchen/receipts/${d.receipt.id}`); } catch (e) { say(e.message, true); }
      R.busy = null; paint();
      return true;
    }
    if (t.closest('[data-receipt-results-close]')) { R.results = null; paint(); return true; }
    const again = t.closest('[data-doc-retry]');
    if (again) {
      await act('doc', async () => {
        const { message: m } = await call(`/api/v1/receipts/documents/${again.dataset.docRetry}/retry`, json('POST'));
        say(m.reason || 'Read. There is a new receipt to check and confirm.', m.outcome === 'failed');
        await loadList();
      });
      return true;
    }
    const drop = t.closest('[data-doc-del]');
    if (drop) {
      if (!(await ask('Delete this import? Receipts that came from it stay.', 'Delete'))) return true;
      await act('doc', async () => { await call(`/api/v1/receipts/documents/${drop.dataset.docDel}`, { method: 'DELETE' }); say('Import deleted.'); await loadList(); });
      return true;
    }
    if (!r) return false;
    if (t.closest('[data-line-add]') && R.edit) {
      R.edit.lines.push({ raw: '', kind: 'item', item_code: '', description: '', qty: '', qty_unit: '', amount: '', unit_price: '', applies_to: '', budget_category: '', item_id: null, product_id: null, match_how: null, match_confidence: null });
      paint();
      const ins = document.querySelectorAll('.rline:last-child [data-lf="description"]');
      ins[ins.length - 1]?.focus();
      return true;
    }
    const del = t.closest('[data-line-del]');
    if (del && R.edit) { dropLine(R.edit, Number(del.dataset.lineDel)); paint(); return true; }
    if (t.closest('[data-receipt-confirm]')) {
      await act('confirm', async () => {
        await save();
        const d = await call(`/api/v1/receipts/${r.id}/confirm`, json('POST'));
        setCur(d.receipt, d.finance); R.list = null;
        say(d.prices?.skipped ? `Confirmed. ${d.prices.skipped}` : `Confirmed. ${d.prices?.written || 0} price${d.prices?.written === 1 ? '' : 's'} added to the Kitchen price history.`);
      });
      return true;
    }
    if (t.closest('[data-receipt-reopen]')) {
      await act('reopen', async () => { const d = await call(`/api/v1/receipts/${r.id}/reopen`, json('POST')); setCur(d.receipt, d.finance); R.list = null; say('Reopened. Its prices are out of the history until it is confirmed again.'); });
      return true;
    }
    if (t.closest('[data-receipt-del]')) {
      if (!(await ask(`Delete this receipt (${storeOf(r)}, ${money(r.total_cents)})? The original file goes too.`, 'Delete'))) return true;
      await act('del', async () => { await call(`/api/v1/receipts/${r.id}`, { method: 'DELETE' }); R.cur = null; R.edit = null; R.list = null; say('Receipt deleted.'); go('kitchen/receipts'); });
      return true;
    }
    if (t.closest('[data-receipt-retry]')) {
      await act('retry', async () => {
        try { const d = await call(`/api/v1/receipts/${r.id}/retry`, json('POST')); setCur(d.receipt, d.finance); say('Read again. Check it, then confirm.'); } catch (e) { await loadOne(r.id); throw e; }
      });
      return true;
    }
    if (t.closest('[data-receipt-typein]')) {
      // A failed read becomes an empty draft to type in by hand (the original stays attached).
      await act('typein', async () => { R.edit = editOf({ ...r, lines: [] }); R.cur = { ...r, status: 'needs_review', error: null }; });
      return true;
    }
    if (t.closest('[data-sure-find]')) {
      await act('find', async () => { try { R.cands = (await call(`/api/v1/receipts/${r.id}/sure-candidates`)).candidates; R.candsErr = null; } catch (e) { R.candsErr = e.message; } });
      return true;
    }
    const ln = t.closest('[data-sure-link]');
    if (ln) {
      await act('link', async () => {
        const d = await call(`/api/v1/receipts/${r.id}/link-sure`, json('POST', { txn_id: ln.dataset.sureLink || null }));
        setCur(d.receipt, d.finance);
        say(ln.dataset.sureLink ? 'Linked to the bank transaction.' : 'Unlinked.');
      });
      return true;
    }
    return false;
  }

  async function onSubmit(ev) {
    const f = ev.target;
    if (f.matches('[data-receipt-text]')) {
      ev.preventDefault();
      const text = new FormData(f).get('text');
      await added(call('/api/v1/receipts/text', json('POST', { text, from: 'kitchen' })));
      return true;
    }
    if (f.matches('[data-budget]')) {
      ev.preventDefault();
      const [scope, period] = f.dataset.budget.split('|');
      await act('budget', async () => {
        const d = await call('/api/v1/receipts/budget', json('PUT', { scope, period, cap: new FormData(f).get('cap') }));
        R.budget = d.budget; R.notices = d.notices || []; say('Limit saved.');
      });
      return true;
    }
    if (f.matches('[data-receipt-edit]')) {
      ev.preventDefault();
      await act('save', async () => { const d = await save(); say(d.check?.ok ? 'Saved. It adds up; confirm when ready.' : 'Saved as a draft. It does not add up yet.', !d.check?.ok); });
      return true;
    }
    return false;
  }

  async function onChange(ev) {
    const t = ev.target;
    if (t.matches('[data-receipt-file]') && t.files?.length) {
      const files = [...t.files];
      if (files.length === 1 && uploadKind(files[0]) === 'receipt') await added(upload(files[0])); else await addAll(files);
      return true;
    }
    if (t.matches('[data-lf="kind"],[data-lf="applies_to"],[data-rf="visibility"]')) { onInput(ev); paint(); return true; }
    const cat = t.closest('[data-line-cat]');
    if (cat && R.cur) {
      try {
        const d = await call(`/api/v1/receipts/${R.cur.id}/lines/${cat.dataset.lineCat}`, json('PATCH', { budget_category: t.value.trim() || null }));
        setCur(d.receipt, d.finance); paint();
      } catch (e) { say(e.message, true); }
      return true;
    }
    return false;
  }

  /** Typing updates the form state in place (no repaint, so focus stays), and the check line. */
  function onInput(ev) {
    const t = ev.target;
    const e = R.edit;
    if (!e) return false;
    if (t.dataset.rf) e[t.dataset.rf] = t.value;
    else if (t.dataset.lf) {
      const i = Number(t.closest('[data-li]')?.dataset.li);
      if (!e.lines[i]) return false;
      e.lines[i][t.dataset.lf] = t.value;
      if (t.dataset.lf === 'description' && !e.lines[i].raw) e.lines[i].raw = '';
      if (t.dataset.lf === 'amount') {
        const c = parseDollars(t.value);
        t.closest('.rline')?.classList.toggle('bad', c == null || Number.isNaN(c));
      }
    } else return false;
    const c = liveCheck(e);
    const box = document.querySelector('[data-rcheck]');
    if (box) box.innerHTML = checkHtml(c);
    const ok = document.querySelector('[data-receipt-confirm]');
    if (ok) ok.disabled = !!R.busy || !c.ok;
    return true;
  }

  return {
    /** parts = the route split on '/': ['kitchen', 'receipts', id?]. */
    route(parts) {
      if (parts[2]) loadOne(parts[2]);
      else { paint(); loadList(); }
    },
    html(parts) { return parts[2] ? oneHtml() : listHtml(); },
    back(parts) { return parts[2] ? 'kitchen/receipts' : 'apps'; },
    backLabel(parts) { return parts[2] ? 'Receipts' : 'More'; },
    onClick, onSubmit, onChange, onInput,
    upload,
  };
}
