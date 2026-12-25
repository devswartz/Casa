// Receipts intake, phase 1: emails (docs/receipts.md "Imports"). Numbers in the
// test names are the acceptance tests of the build spec. Everything is synthetic.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { claudeReceiptLlm } from '../dist/receipts-extract.js';
import { orderNumber } from '../dist/receipts-intake.js';
import { redact } from '../dist/receipts-redact.js';
import { CANARIES, FINAL_ITEMS, ORDER, count, eml, everything, fakeClient, ld, mails, mbox, world } from './receipts-intake-helpers.mjs';

const send = (w, buf, o = {}) => w.call('POST', `/email${o.from ? `?from=${o.from}` : ''}`, buf, { type: 'message/rfc822', ...o });
const one = async (w, buf, o) => { const r = await send(w, buf, o); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.messages.length, 1); return r.body.messages[0]; };
const order = (w) => w.db.prepare('SELECT * FROM purchase_orders').get();
const doc = (w, id) => w.db.prepare('SELECT * FROM source_documents WHERE id = ?').get(id);
const events = (w) => w.db.prepare('SELECT kind, amount_cents FROM order_events ORDER BY occurred_at, id').all();
const mailFiles = (w) => { const d = join(w.receipts.filesDir, 'mail'); return existsSync(d) ? readdirSync(d) : []; };
const never = async () => { throw new Error('must not be asked'); };
/** A world where Claude is a fake client behind the real caller and the real spending ledger. */
const claude = async (answer, o = {}) => { const client = fakeClient(answer); return Object.assign(await world({ makeLlm: (spend) => claudeReceiptLlm({ apiKey: '', model: 'claude-haiku-5-5', client, spend }), ...o }), { client }); };
const said = (over = {}) => ({ is_receipt: true, event_kind: 'receipt', store_name: 'Walmart', chain: 'Walmart', purchased_at: null, total: '5.36', tax: null, subtotal: null,
  lines: [{ raw: 'Test milk, 1 gal $3.48', kind: 'item', description: 'Test milk', amount: '3.48' }, { raw: 'Test bananas $0.88', kind: 'item', description: 'Test bananas', amount: '0.88' }, { raw: 'Bag fee $1.00', kind: 'fee', description: 'Bag fee', amount: '1.00' }], ...over });

test('orderNumber: only when there is exactly one', () => {
  assert.equal(orderNumber('Walmart', 'Order 2000000-00000001', 'also 2000000-00000002'), '2000000-00000001', 'the subject first');
  assert.equal(orderNumber('Walmart', '', '2000000-00000001 and 2000000-00000002'), null);
  assert.equal(orderNumber('Amazon', '', 'Order # 111-0000001-0000001'), '111-0000001-0000001');
  assert.equal(orderNumber('Costco', 'Order Number: 1234567890', ''), '1234567890');
  assert.equal(orderNumber('Costco', 'Your order is on its way', 'in order to help'), null);
});

test('redact: an address goes whole however it is spaced, and nothing that is bought goes with it', () => {
  const items = 'Test milk\nWhole, 1 gal\n$3.48\nTOTAL $3.48';
  for (const gap of ['\n', '\n\n']) assert.equal(redact(`Ship to:${gap}Jo Doe${gap}1 Test St${gap}Apt 2${gap}Testville, WI 53000${gap}${items}`), `[person or address]${gap}${items}`);
  assert.equal(redact(`Gift message:\n\nHappy birthday Jo\n\n${items}`), `[person or address]\n\n${items}`);
  assert.equal(redact(`Ship to: Jo Doe\n\n${items}`), `[person or address]\n\n${items}`);
  assert.equal(redact('Meet me at 12 Main Street, please'), 'Meet me at [address], please');
  for (const kept of ['A refund of $1.00 is on its way', '2 x Pampers Size 4 $24.99']) assert.equal(redact(kept), kept);
});

test('15. a confirmation is an estimate on the order, never a receipt', async () => {
  const w = await world({ llm: never });
  const m = await one(w, mails.confirmation());
  assert.deepEqual([m.outcome, m.event, m.receipt_id], ['imported', 'placed', null]);
  assert.equal(count(w, 'receipts'), 0);
  assert.deepEqual([order(w).chain, order(w).order_no, order(w).state, order(w).estimate_cents, order(w).charged_cents, order(w).visibility], ['Walmart', ORDER, 'ordered', 520, null, 'household']);
  assert.deepEqual(events(w), [{ kind: 'placed', amount_cents: 520 }]);
  const d = doc(w, m.document_id);
  assert.deepEqual([d.kind, d.status, d.dkim, d.sender_domain, d.parser], ['email', 'parsed', 'pass', 'walmart.com', 'email:walmart-jsonld@1']);
  assert.equal(statSync(join(w.receipts.filesDir, 'mail', d.file)).mode & 0o777, 0o600);
});

test('16. the final email becomes a draft that counts once, when confirmed', async () => {
  const w = await world({ llm: never });
  await send(w, mails.confirmation());
  const m = await one(w, mails.final());
  const r = w.receipts.get(m.receipt_id);
  assert.deepEqual(r.lines.map((l) => [l.kind, l.line_cents, l.qty, l.qty_unit, l.unit_price_cents]), [['item', 348, 1, null, 348], ['item', 88, 1.52, 'lb', 58], ['fee', 100, null, null, null]]);
  assert.deepEqual([r.status, r.source, r.total_cents, r.external_id, r.chain, r.purchased_at, r.document_id, r.order_id, r.file, r.visibility], ['draft', 'email', 536, ORDER, 'Walmart', '2026-12-05', m.document_id, order(w).id, null, 'household']);
  assert.deepEqual([order(w).charged_cents, order(w).estimate_cents, order(w).state], [536, 520, 'fulfilled']);
  assert.equal(w.receipts.monthSummary('2026-12').total_cents, 0);
  assert.equal((await w.call('POST', `/${r.id}/confirm`)).status, 200);
  assert.equal(w.receipts.monthSummary('2026-12').total_cents, 536);
});

test('17. any order and twice: the same rows and the same state', async () => {
  const all = [mails.confirmation(), mails.final(), mails.refund()];
  const states = [];
  for (const seq of [[0, 1, 2], [2, 1, 0], [1, 0, 2, 0, 1, 2]]) {
    const w = await world({ llm: never });
    for (const i of seq) await one(w, all[i]);
    const { id: _i, folded_at: _f, ...o } = order(w);
    states.push({ o, events: events(w), receipts: w.receipts.list({ finance: true }).map((r) => [r.external_id, r.total_cents]).sort(), docs: count(w, 'source_documents'), orders: count(w, 'purchase_orders') });
  }
  assert.deepEqual(states[1], states[0]);
  assert.deepEqual(states[2], states[0]);
  assert.deepEqual([states[0].receipts.length, states[0].events.length, states[0].docs], [2, 3, 3]);
  // The same message as another copy (a mail program changed a header) is still the same message.
  const w = await world({ llm: never });
  const raw = mails.final({ id: '<same@walmart.com>' });
  await one(w, raw);
  assert.equal((await one(w, Buffer.concat([Buffer.from('X-Copy: 1\r\n'), raw]))).outcome, 'present');
  assert.equal((await one(w, mails.final())).outcome, 'present', 'sent twice by the shop');
  assert.equal(count(w, 'receipts'), 1);
  // A second final email with another total never overwrites.
  const other = await one(w, mails.final({ json: ld('OrderDelivered', { items: FINAL_ITEMS.slice(0, 2), total: '4.36' }) }));
  assert.match(other.reason, /differs from receipt #1/);
  assert.equal(w.receipts.get(1).total_cents, 536);
  assert.equal(doc(w, other.document_id).status, 'needs_review');
});

test('18 to 20. refunds are their own receipts, tied to the bought line only when it is certain', async () => {
  const w = await world({ llm: never });
  const bought = w.receipts.get((await one(w, mails.final())).receipt_id);
  const back = w.receipts.get((await one(w, mails.refund())).receipt_id);
  assert.deepEqual([back.total_cents, back.lines.map((l) => [l.kind, l.line_cents, l.refund_of_line_id]), back.status], [-348, [['refund', -348, bought.lines[0].id]], 'draft']);
  assert.deepEqual([order(w).refunded_cents, order(w).charged_cents, order(w).state], [348, 536, 'partially_refunded']);
  assert.deepEqual(w.receipts.get(bought.id), bought);
  // 20. Only an amount.
  const amount = w.receipts.get((await one(w, mails.amountOnly())).receipt_id);
  assert.deepEqual([amount.total_cents, amount.lines.map((l) => [l.kind, l.line_cents, l.raw])], [-100, [['refund', -100, 'A refund of $1.00 is on its way']]]);
  assert.match(amount.warnings.join(' '), /Items not listed/);
  assert.equal(order(w).refunded_cents, 448);
  // 19. Before the final email.
  const v = await world({ llm: never });
  assert.equal(v.receipts.get((await one(v, mails.refund())).receipt_id).lines[0].refund_of_line_id, null);
  // More than one line fits: not guessed.
  const u = await world({ llm: never });
  await one(u, mails.final({ json: ld('OrderDelivered', { items: [FINAL_ITEMS[0], FINAL_ITEMS[0]], total: '6.96' }) }));
  assert.equal(u.receipts.get((await one(u, mails.refund())).receipt_id).lines[0].refund_of_line_id, null);
});

test('21. another sender is not stored at all; an Amazon email without items is only an event, and Money\'s', async () => {
  const w = await world({ llm: null });
  for (const from of ['x@news.example', 'x@notwalmart.com', '"help@walmart.com" <x@evil.example>', 'a@walmart.com, b@walmart.com']) {
    const m = await one(w, mails.final({ from }));
    assert.deepEqual([m.outcome, m.document_id], ['ignored', null], from);
  }
  assert.deepEqual([count(w, 'source_documents'), mailFiles(w).length, w.audit.length], [0, 0, 4]);
  assert.deepEqual([w.audit[0].decision, w.audit[0].params.domain, w.audit[0].params.bytes > 0], ['deny', 'news.example', true]);
  const raw = eml({ from: 'Amazon.com <auto-confirm@amazon.com>', subject: 'Your order', rows: ['Order # 111-0000001-0000009', 'Total $9.99'], json: ld('OrderInTransit', { total: '9.99', order: '111-0000001-0000009' }) });
  const m = await one(w, raw, { who: 'vida' });
  assert.deepEqual([m.outcome, m.document_id, m.event, /Money/.test(m.reason)], ['imported', null, null, true]);
  assert.deepEqual([count(w, 'receipts'), order(w).visibility, events(w)], [0, 'finance', [{ kind: 'shipped', amount_cents: 999 }]]);
  assert.deepEqual((await w.call('GET', '/documents', undefined, { who: 'vida' })).body, { documents: [], total: 0 });
  assert.equal((await w.call('GET', '/documents')).body.total, 1);
  assert.equal((await w.call('DELETE', '/documents/1', undefined, { who: 'vida' })).status, 404);
});

test('22. a broken signature: kept aside, not read, not sent to Claude; the real one still comes in', async () => {
  let result = { result: 'fail', reason: 'the text is not what was signed' };
  const w = await claude(said(), { dkim: async () => result });
  const forged = mails.final({ id: '<f@walmart.com>', json: '' });
  const m = await one(w, forged);
  assert.deepEqual([m.outcome, doc(w, m.document_id).status, w.client.requests.length], ['failed', 'quarantined', 0]);
  for (const t of ['purchase_orders', 'order_events', 'receipts', 'llm_spend']) assert.equal(count(w, t), 0, t);
  assert.equal((await w.call('POST', `/documents/${m.document_id}/retry`)).status, 409);
  assert.equal((await one(w, forged)).outcome, 'failed');
  assert.deepEqual((await w.call('GET', '/documents', undefined, { who: 'vida' })).body.documents, []);
  result = { result: 'pass' };
  assert.equal((await one(w, mails.final({ id: '<f@walmart.com>' }))).outcome, 'imported');
  // Not signed, the key gone, DNS down.
  for (const [r, dkim, status, warn] of [['none', 'user_forwarded', 'parsed', /no signature/], ['gone', 'historic', 'parsed', /key for this old email is gone/], ['dns_error', null, 'needs_review', null]]) {
    const v = await world({ llm: never, dkim: async () => ({ result: r }) });
    const x = await one(v, mails.final());
    assert.deepEqual([doc(v, x.document_id).dkim, doc(v, x.document_id).status], [dkim, status], r);
    if (warn) assert.match(v.receipts.get(x.receipt_id).warnings.join(' '), warn); else assert.equal(count(v, 'receipts'), 0);
  }
});

test('23. an email casa has no reader for goes to Claude without anything personal', async () => {
  const w = await claude(said());
  const m = await one(w, mails.final({ json: '' }));
  const r = w.receipts.get(m.receipt_id);
  assert.deepEqual([r.status, r.total_cents, r.external_id, r.extractor, r.purchased_at], ['draft', 536, ORDER, 'claude-email:claude-haiku-5-5', '2026-12-05']);
  assert.match(r.warnings.join(' '), /only a confirmation/);
  const sent = JSON.stringify(w.client.requests);
  assert.equal(w.client.requests.length, 1);
  for (const c of [...CANARIES, ORDER, 'Testville']) assert.ok(!sent.includes(c), c);
  for (const c of ['Test milk, 1 gal $3.48', 'Test bananas 1.52 lb $0.88', 'Total $5.36', 'Your order was delivered']) assert.ok(sent.includes(c), c);
  assert.deepEqual(w.db.prepare('SELECT area, task, ref_kind, ref_id, redaction_version, outcome FROM llm_spend').all(), [{ area: 'email', task: 'read-mail', ref_kind: 'document', ref_id: m.document_id, redaction_version: 'v1', outcome: 'ok' }]);
  // Only the stored email itself still has them: not the database, the audit log or the answer.
  await w.call('DELETE', `/documents/${m.document_id}`);
  assert.deepEqual([mailFiles(w), w.receipts.get(r.id).document_id, count(w, 'order_events')], [[], null, 1]);
  const kept = everything(w, m);
  for (const c of CANARIES) assert.ok(!kept.includes(c), c);
  // Not about an order, or Claude is not sure what it is: said, and nothing recorded.
  for (const over of [{ is_receipt: false }, { event_kind: 'unknown' }]) {
    const v = await claude(said(over));
    const x = await one(v, mails.final({ json: '' }));
    assert.deepEqual([x.outcome, doc(v, x.document_id).status, count(v, 'receipts'), count(v, 'order_events')], ['failed', 'needs_review', 0, 0]);
  }
});

test('24. what does not add up is kept as it is for review; an answer that is not JSON is an error', async () => {
  const w = await claude(said({ total: '6.00' }));
  const r = w.receipts.get((await one(w, mails.final({ json: '' }))).receipt_id);
  assert.deepEqual([r.status, r.total_cents, r.lines.map((l) => l.line_cents)], ['needs_review', 600, [348, 88, 100]]);
  const v = await claude('not json');
  const m = await one(v, mails.final({ json: '' }));
  assert.equal(m.outcome, 'failed');
  assert.deepEqual([doc(v, m.document_id).status, doc(v, m.document_id).error === m.reason, v.db.prepare('SELECT outcome FROM llm_spend').all()], ['error', true, [{ outcome: 'error' }]]);
  assert.ok(m.reason);
});

test('25. at the limit nothing is sent, the email waits with a banner, and a retry imports it once', async () => {
  const w = await claude(said());
  w.spend.setCap('all', 'day', 0, 'devon');
  const m = await one(w, mails.final({ json: '' }));
  assert.equal(w.client.requests.length, 0);
  assert.deepEqual(w.db.prepare('SELECT area, outcome FROM llm_spend').all(), [{ area: 'email', outcome: 'refused_cap' }]);
  assert.deepEqual([m.outcome, doc(w, m.document_id).status, /^Not read yet\. /.test(m.reason)], ['failed', 'needs_review', true]);
  for (const who of ['devon', 'vida']) {
    const { notices } = (await w.call('GET', '', undefined, { who })).body;
    assert.match(notices[0], /Claude limit.*Receipts and emails/);
    assert.ok(!notices.join().includes('list items'));
    assert.match(notices.at(-1), /^1 imported document needs attention/);
  }
  // What needs no Claude still comes in.
  assert.equal((await one(w, mails.refund())).outcome, 'imported');
  const list = (await w.call('GET', '/documents')).body.documents;
  assert.deepEqual(list.map((d) => [d.status, d.can_retry]), [['parsed', false], ['needs_review', true]]);
  w.spend.setCap('all', 'day', 1_000_000, 'devon');
  for (const want of [200, 409]) assert.equal((await w.call('POST', `/documents/${m.document_id}/retry`)).status, want);
  assert.equal(w.receipts.list({ finance: true }).filter((r) => r.external_id === ORDER).length, 1);
  assert.deepEqual((await w.call('GET', '')).body.notices, []);
  // A template, too, needs no Claude.
  const t = await claude(said(), { templates: [{ id: 'test@1', chain: 'Walmart', read: (mail) => (/Total/.test(mail.text) ? { kind: 'charged', ref: 'S1', draft: { chain: null, merchant: null, store_number: null, location: null, purchased_at: null, subtotal_cents: null, tax_cents: null, total_cents: 100, currency: 'USD', payment_last4: null, payment_method: null, items_sold: null, warnings: [], lines: [{ raw: 'x', kind: 'item', item_code: null, code_kind: null, description: 'x', qty: null, qty_unit: null, unit_price_cents: null, line_cents: 100, applies_to: null, taxable: null }] } } : null) }] });
  t.spend.setCap('all', 'day', 0, 'devon');
  const r = t.receipts.get((await one(t, mails.final({ json: '' }))).receipt_id);
  assert.deepEqual([r.extractor, r.external_id, r.warnings], ['email:test@1', `${ORDER}:S1`, []]);
});

test('26. a mailbox file: every message is listed with what became of it', async () => {
  const w = await claude(said());
  const broken = eml({ subject: 'x', type: 'multipart/mixed' });
  const { body } = await send(w, mbox(mails.final({ json: '' }), mails.final({ from: 'x@news.example' }), broken), { type: 'application/mbox' });
  assert.deepEqual(body.counts, { total: 3, imported: 1, present: 0, ignored: 1, failed: 1 });
  assert.deepEqual(body.messages.map((m) => [m.n, m.outcome]), [[1, 'imported'], [2, 'ignored'], [3, 'failed']]);
  assert.match(body.messages[2].reason, /damaged/);
  assert.equal(w.db.prepare('SELECT area FROM llm_spend').get().area, 'backfill');
  assert.equal(w.audit.length, 3);
  const again = (await send(w, mbox(mails.final({ json: '', id: '<z@walmart.com>' })))).body;
  assert.equal(again.counts.present, 1);
  assert.equal(count(w, 'receipts'), 1);
  assert.equal((await send(w, Buffer.alloc(0))).status, 400);
});

test('27. emails go after 30 days (14 when kept aside); the same one is still known', async () => {
  let now = Date.parse('2026-12-06T00:00:00Z'), dkim = 'pass';
  const w = await world({ llm: never, clock: () => now, dkim: async () => ({ result: dkim }) });
  const raw = mails.final();
  const id = (await one(w, raw)).document_id;
  dkim = 'fail';
  const bad = (await one(w, mails.refund())).document_id;
  now += 15 * 86_400_000;
  assert.equal(await w.intake.purge(), 1);
  assert.deepEqual([doc(w, bad).file, !!doc(w, id).file, mailFiles(w).length], [null, true, 1]);
  now += 16 * 86_400_000;
  assert.equal(await w.intake.purge(), 1);
  assert.deepEqual([doc(w, id).file, doc(w, id).sha256.length, mailFiles(w).length], [null, 64, 0]);
  const again = await one(w, raw);
  assert.deepEqual([again.outcome, /already imported/.test(again.reason)], ['present', true]);
  assert.equal(mailFiles(w).length, 0);
});

test('a PDF in an email is not read from it: the person is told to add the PDF', async () => {
  const w = await claude(said({ event_kind: 'unknown' }));
  const body = ['--b', 'Content-Type: text/plain', '', 'Your receipt is attached.', '--b', 'Content-Type: application/pdf; name="r.pdf"', 'Content-Transfer-Encoding: base64', '', 'JVBERi0=', '--b--'].join('\r\n');
  const m = await one(w, eml({ from: 'Costco <x@costco.com>', subject: 'Your receipt', type: 'multipart/mixed; boundary=b', body }));
  assert.deepEqual([m.outcome, /Save the PDF/.test(m.reason), count(w, 'receipts')], ['failed', true, 0]);
});

test('a final email of an order the Amazon export already brought in says so', async () => {
  const w = await world({ llm: never });
  const no = '111-0000001-0000001';
  const { fixture } = await import('./receipts-intake-helpers.mjs');
  await w.call('POST', '/import/amazon', fixture('amazon.csv'), { type: 'text/csv' });
  const m = await one(w, eml({ from: 'x@amazon.com', subject: 'Delivered', rows: [`Order # ${no}`], json: ld('OrderDelivered', { items: FINAL_ITEMS, total: '5.36', order: no }) }));
  assert.match(w.receipts.get(m.receipt_id).warnings.join(' '), /same order and came in another way/);
});
