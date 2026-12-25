// Receipts intake, phase 1 (docs/receipts.md "Imports"): one spelling per chain,
// the chain's own receipt number, the Amazon order export and Costco receipts.
// Numbers in the test names are the acceptance tests of the build spec.
// Email is in receipts-email.test.mjs. Everything here is synthetic.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import sharp from 'sharp';
import { canonChain } from '../dist/receipts.js';
import { parseCostco, looksCostco } from '../dist/receipts-extract.js';
import { parseCsv } from '../dist/receipts-amazon.js';
import { CANARIES, add, count, draft, everything, fixture, makePdf, world } from './receipts-intake-helpers.mjs';

const F1 = fixture('amazon.csv');
const swap = (s, pairs) => pairs.reduce((t, [a, b]) => { assert.ok(t.includes(a), a); return t.replace(a, b); }, s);
const F2 = swap(F1, [[',Quantity,', ',Original Quantity,'], ['Payment Instrument Type', 'Payment Method Type'], ['Total Owed', 'Total Amount'], ['Gift Recipient Contact Details', 'Gift Recipient Contact']]);
const F3 = swap(F1, [[',ASIN,', ',Thing,']]);
const F4 = swap(F1, [['14.43', '14.99']]);
const F5 = fixture('costco.txt');
const F6 = fixture('costco-return.txt');
const rows = (s) => s.trim().split('\n');
const csv = (w, body, o = {}) => w.call('POST', `/import/amazon${o.dry ? '?dry_run=1' : ''}`, body, { type: 'text/csv', ...o });
const pdf = (w, lines, o) => w.call('POST', '', makePdf(lines), { type: 'application/pdf', ...o });

/* ------------------------------------------------- chains and own numbers */

test('canonChain: one spelling for the four chains, anything else as it was', () => {
  for (const [from, to] of [["Pick 'n Save", 'Kroger'], ['Pick n Save', 'Kroger'], ['PICK ’N SAVE #12', 'Kroger'], ['Metro Market', 'Kroger'], ['kroger', 'Kroger'], ['Costco Wholesale', 'Costco'],
    ['WALMART SUPERCENTER', 'Walmart'], ['Wal-Mart', 'Walmart'], ['Amazon.com', 'Amazon'], ['Aldi', 'Aldi'], [' Aldi ', 'Aldi'], ['', null], [null, null]]) assert.equal(canonChain(from), to, String(from));
});

test('1. a draft from "Pick n Save" is stored as Kroger; the store name stays', async () => {
  const w = await world();
  const id = add(w.receipts, draft({ chain: 'Pick n Save', merchant: 'Pick n Save' }));
  assert.deepEqual([w.receipts.get(id).chain, w.receipts.get(id).merchant], ['Kroger', 'Pick n Save']);
});

test('2. different outside numbers are not duplicates of each other; one without a number is of both', async () => {
  const { receipts: r } = await world();
  const own = (n) => add(r, draft({ chain: 'Amazon' }), { chain: 'Amazon', external_id: n });
  const a = own('1'), b = own('2');
  assert.deepEqual([a, b].map((id) => r.get(id).duplicate_of), [[], []]);
  const c = add(r, draft({ chain: 'Amazon' }));
  assert.deepEqual(r.get(a).duplicate_of.map((d) => d.id), [c]);
  assert.deepEqual(r.get(c).duplicate_of.map((d) => d.id), [a, b]);
  assert.equal(r.list({ finance: true }).length, 3);
});

test('3 and 4. the same outside number is one row under any spelling, and an edit cannot collide', async () => {
  const w = await world();
  const r = w.receipts;
  const a = add(r, draft({ chain: 'Kroger' }), { chain: "Pick 'n Save", external_id: 'K1' });
  assert.equal(r.get(a).chain, 'Kroger');
  assert.equal(r.byExternal('Metro Market', 'K1').id, a);
  assert.throws(() => r.create({ source: 'email', extractor: 'x', file: null, file_type: null, file_sha256: null, visibility: 'household', uploaded_by: 'devon', chain: 'Kroger', external_id: 'K1' }), (e) => e.status === 409);
  const b = add(r, draft({ chain: 'Walmart' }), { chain: 'Walmart', external_id: 'K1' });
  assert.equal((await w.call('PUT', `/${b}`, { chain: 'Kroger' })).status, 409);
  assert.equal(r.get(b).chain, 'Walmart');
  assert.equal((await w.call('PUT', `/${a}`, { chain: "Pick 'n Save", merchant: 'x' })).status, 200, 'another spelling of the same chain is no change');
});

/* ------------------------------------------------------ Amazon order export */

test('parseCsv: quotes, commas, line breaks inside a field, CRLF and a byte-order mark', () => {
  assert.deepEqual(parseCsv('\ufeffa,"b ""q"", c"\r\n"x\ny",\r\n\n'), [['a', 'b "q", c'], ['x\ny', '']]);
  assert.throws(() => parseCsv('a,"b'), /quote/);
});

test('5 and 10. the export: one draft per order and ship date, the counts add up, nothing personal is kept, prices only on confirm', async () => {
  const w = await world({ kitchen: true });
  const { status, body } = await csv(w, F1);
  assert.equal(status, 200, JSON.stringify(body));
  assert.deepEqual(body.rows, { total: 5, imported: 3, present: 0, cancelled: 1, pending: 1, failed: 0 });
  assert.deepEqual(body.receipts, { new: 2, present: 0, needs_review: 0 });
  assert.match(body.notes.join(' '), /returns file/i);
  const by = (x) => w.receipts.get(w.receipts.byExternal('Amazon', x).id);
  const a = by('111-0000001-0000001:2026-11-02'), b = by('111-0000001-0000001:2026-11-05');
  for (const r of [a, b]) assert.deepEqual([r.status, r.visibility, r.chain, r.source, r.extractor, r.file, r.file_sha256, r.check_delta_cents, r.subtotal_cents, r.items_sold], ['draft', 'finance', 'Amazon', 'csv', 'import:amazon', null, null, 0, null, null]);
  assert.deepEqual(a.lines.map((l) => [l.kind, l.line_cents, l.qty, l.applies_to, l.line_key, l.code_kind]), [['item', 1000, 2, null, 'B000TEST01:1', 'asin'], ['item', 1200, 1, null, 'B000TEST02:1', 'asin'], ['discount', -200, null, 2, null, null]]);
  assert.deepEqual([a.tax_cents, a.total_cents, a.purchased_at], [122, 2122, '2026-11-02']);
  assert.deepEqual([a.lines[0].description, a.lines[1].description], ['Test coffee, ground', 'Test "large" filters']);
  assert.deepEqual(b.lines.map((l) => [l.kind, l.description, l.line_cents]), [['item', 'Test mug', 800], ['fee', 'Shipping', 599]]);
  assert.deepEqual([b.tax_cents, b.total_cents, b.purchased_at], [44, 1443, '2026-11-05'], 'the ship date is the day in Chicago');
  const orders = w.db.prepare('SELECT * FROM purchase_orders').all();
  assert.deepEqual(orders.map((o) => [o.chain, o.order_no, o.visibility]), [['Amazon', '111-0000001-0000001', 'finance']]);
  assert.deepEqual([a.order_id, b.order_id], [orders[0].id, orders[0].id]);
  const doc = w.db.prepare('SELECT * FROM source_documents').get();
  assert.deepEqual([doc.kind, doc.intake, doc.file, doc.visibility, a.document_id], ['csv', 'csv_import', null, 'finance', doc.id]);
  for (const c of [...CANARIES, 'CANARY']) assert.ok(!everything(w, body).includes(c), c);

  // 10. The price appears only on confirm, once, for the matched item.
  w.db.prepare("INSERT INTO kitchen_items (id, name, name_key, created_by, created_at) VALUES (900, 'test coffee', 'test coffee', 'test', '2026-11-01')").run();
  assert.equal(count(w, 'kitchen_price_obs'), 0);
  assert.equal(w.receipts.monthSummary('2026-11').total_cents, 0);
  assert.equal((await w.call('PATCH', `/${a.id}/lines/1`, { item_id: 900 })).status, 200);
  assert.equal((await w.call('POST', `/${a.id}/confirm`)).status, 200);
  assert.deepEqual(w.db.prepare('SELECT kind, price_cents, qty, data_use FROM kitchen_price_obs').all(), [{ kind: 'paid', price_cents: 500, qty: 2, data_use: 'compare' }]);
  assert.deepEqual((await w.call('GET', '', undefined, { who: 'vida' })).body.receipts, []);
  assert.equal((await w.call('GET', `/${a.id}`, undefined, { who: 'vida' })).status, 404);
  assert.equal((await csv(w, F1, { who: 'vida' })).status, 404, 'the export is behind the Money gate');
});

test('6 and 7. a dry run counts the same and writes nothing; the same file twice adds nothing', async () => {
  const w = await world();
  const dry = (await csv(w, F1, { dry: true })).body;
  for (const t of ['receipts', 'receipt_lines', 'source_documents', 'purchase_orders']) assert.equal(count(w, t), 0, t);
  const real = (await csv(w, F1)).body;
  assert.equal(dry.dry_run, true);
  assert.deepEqual([dry.rows, dry.receipts], [real.rows, real.receipts]);
  const again = (await csv(w, F1)).body;
  assert.deepEqual([again.receipts, again.rows.present, again.rows.imported], [{ new: 0, present: 2, needs_review: 0 }, 3, 0]);
  assert.deepEqual([count(w, 'receipts'), count(w, 'source_documents')], [2, 1]);
  w.receipts.delete(w.receipts.byExternal('Amazon', '111-0000001-0000001:2026-11-05').id);
  assert.deepEqual((await csv(w, F1)).body.receipts, { new: 1, present: 1, needs_review: 0 }, 'a deleted receipt can be imported again');
});

test('8. renamed headers read the same; a missing column is a 422 naming it and nothing is written', async () => {
  const w = await world();
  // Two unnamed columns in front, on every record (a record may span lines).
  const shifted = F2.replace(/^(?=Website,|Amazon\.com,)/gm, ',7,').replace(/^,7,(?=Website)/, ',,');
  assert.deepEqual((await csv(w, shifted)).body.rows, { total: 5, imported: 3, present: 0, cancelled: 1, pending: 1, failed: 0 });
  assert.deepEqual(w.receipts.list({ finance: true }).map((r) => r.total_cents).sort(), [1443, 2122]);
  const e = await world();
  const no = await csv(e, F3);
  assert.equal(no.status, 422);
  assert.match(no.body.error, /ASIN/);
  assert.ok(!/Quantity/.test(no.body.error));
  assert.deepEqual([count(e, 'receipts'), count(e, 'source_documents'), count(e, 'purchase_orders')], [0, 0, 0]);
});

test('9. a group that does not add up needs review; a changed file never overwrites', async () => {
  const w = await world();
  assert.equal((await csv(w, F4)).body.receipts.needs_review, 1);
  const bad = w.receipts.get(w.receipts.byExternal('Amazon', '111-0000001-0000001:2026-11-05').id);
  assert.deepEqual([bad.status, bad.check_delta_cents], ['needs_review', -56]);
  assert.equal((await w.call('POST', `/${bad.id}/confirm`)).status, 409);
  const v = await world();
  await csv(v, F1);
  const id = v.receipts.byExternal('Amazon', '111-0000001-0000001:2026-11-05').id;
  const before = v.receipts.get(id);
  const res = (await csv(v, F4)).body;
  assert.match(res.present.find((p) => p.receipt_id === id).note, new RegExp(`differs from receipt #${id}`));
  assert.deepEqual(v.receipts.get(id), before);
});

test('rows casa cannot read fail as a group, by row number, and the rest still imports', async () => {
  const w = await world();
  const foreign = F1.replace('USD,12.00', 'CAD,12.00');
  let b = (await csv(w, foreign)).body;
  assert.deepEqual(b.rows, { total: 5, imported: 1, present: 0, cancelled: 1, pending: 1, failed: 2 });
  assert.deepEqual(b.failed_rows.map((f) => f.row), [1, 2]);
  assert.match(b.failed_rows[1].reason, /CAD/);
  assert.equal(b.failed_rows[0].order_id, '111-0000001-0000001');
  const v = await world();
  b = (await csv(v, F1.replace('USD,8.00,0.44', 'USD,8.00,Not Available'))).body;
  assert.deepEqual(b.failed_rows.map((f) => [f.row, /Unit Price Tax/.test(f.reason)]), [[3, true]]);
  assert.equal(b.rows.imported, 2);
  // A ship date casa cannot read could belong to any group, so the whole order waits.
  const u = await world();
  b = (await csv(u, F1.replace('2026-11-02T21:05:00Z', 'someday'))).body;
  assert.deepEqual([b.rows.failed, b.rows.imported, count(u, 'receipts')], [3, 0, 0]);
  assert.equal((await csv(u, '')).status, 400);
});

/* ------------------------------------------------------------------ Costco */

const TC = '21900100200300421102';

test('11. a Costco receipt keeps its own number, from text and from PDF; no Claude, no member number', async () => {
  for (const how of ['text', 'pdf']) {
    const w = await world({ llm: async () => { throw new Error('must not be asked'); } });
    const { status, body } = how === 'text' ? await w.call('POST', '/text', { text: F5 }) : await pdf(w, rows(F5));
    assert.equal(status, 201, JSON.stringify(body));
    const r = w.receipts.get(body.receipt.id);
    assert.deepEqual([r.status, r.extractor, r.chain, r.total_cents, r.external_id], ['draft', 'parser:costco', 'Costco', 2486, TC], how);
    assert.ok(!JSON.stringify([w.db.prepare('SELECT * FROM receipts').all(), w.db.prepare('SELECT * FROM receipt_lines').all()]).includes('111222333444'));
    if (how === 'text') assert.ok(!everything(w).includes('111222333444'));
  }
  assert.equal(parseCostco(F5.replace(/TC#.*/, '')).external_id, null, 'never made up');
  assert.ok(looksCostco(F5));
});

test('12. the same receipt as another PDF is refused by its number, leaving one row and one file', async () => {
  const w = await world();
  const first = (await pdf(w, rows(F5))).body.receipt.id;
  assert.equal((await pdf(w, rows(F5))).status, 409);
  const other = await pdf(w, [...rows(F5), 'Thank you']);
  assert.deepEqual([other.status, other.body.receipt_id], [409, first]);
  assert.deepEqual([count(w, 'receipts'), readdirSync(w.receipts.filesDir).length], [1, 1]);
  // Someone who may not see the first one is not told its number.
  w.receipts.setVisibility(first, 'finance');
  const vida = await pdf(w, [...rows(F5), 'Thanks'], { who: 'vida' });
  assert.deepEqual([vida.status, vida.body.receipt_id, /receipt \d/.test(vida.body.error)], [409, null, false]);
  assert.equal(count(w, 'receipts'), 1);
});

test('13. a photo of the same receipt without the number is kept and both are flagged', async () => {
  const llm = async () => ({ is_receipt: true, store_name: 'Costco Wholesale', chain: 'Costco Wholesale', purchased_at: '11/02/2026', total: '24.86', tax: '0.88',
    lines: [{ raw: 'EGGS', kind: 'item', description: 'EGGS', amount: '7.99' }, { raw: 'TOWELS', kind: 'item', description: 'TOWELS', amount: '15.99' }] });
  const w = await world({ llm });
  const a = (await pdf(w, rows(F5))).body.receipt.id;
  const photo = await sharp({ create: { width: 40, height: 60, channels: 3, background: '#fff' } }).png().toBuffer();
  const b = (await w.call('POST', '', photo, { type: 'image/png' })).body.receipt.id;
  assert.deepEqual([w.receipts.get(a).duplicate_of[0]?.id, w.receipts.get(b).duplicate_of[0]?.id], [b, a]);
});

test('14. a warehouse return is a refund: money back, never a price', async () => {
  const w = await world({ kitchen: true });
  const { body } = await w.call('POST', '/text', { text: F6 });
  const r = body.receipt;
  assert.deepEqual([r.status, r.total_cents, r.lines.map((l) => [l.kind, l.line_cents])], ['draft', -799, [['refund', -799]]]);
  assert.deepEqual(r.warnings, []);
  assert.equal((await w.call('POST', `/${r.id}/confirm`)).status, 200);
  assert.equal(count(w, 'kitchen_price_obs'), 0);
  assert.equal(w.receipts.monthSummary('2026-11').refunds_cents, -799);
  // On a receipt that is not a return, a negative line is still only a question.
  assert.equal(parseCostco(F5.replace('/ 2222222 4.00-', '3333333 TEST COUPON 4.00-')).lines[2].kind, 'discount');
});

test('23 (PDF). a PDF with text goes to Claude as redacted text, a scan as the file', async () => {
  const seen = [];
  const llm = async (input, about) => { seen.push({ input, about }); return { is_receipt: true, store_name: 'Test Shop', chain: null, purchased_at: '11/02/2026', total: '3.48', tax: '0.00', lines: [{ raw: 'Test milk 3.48', kind: 'item', description: 'Test milk', amount: '3.48' }] }; };
  const w = await world({ llm });
  const lines = ['TEST SHOP', 'Order number: 2000000-00000001', 'Ship to:', 'CANARY_NAME', '1 CANARY_STREET', 'Testville, WI 53000', 'canary@example.test 414-555-0100',
    'https://canary.example/x', 'Gift code: CANARY-GIFT', 'Member 111222333444', 'Test milk 3.48', 'TOTAL 3.48'];
  assert.equal((await pdf(w, lines)).status, 201);
  assert.equal(seen[0].input.kind, 'text');
  assert.equal(seen[0].input.redaction, 'v1');
  for (const c of [...CANARIES, '2000000-00000001', '111222333444', 'Testville']) assert.ok(!seen[0].input.text.includes(c), c);
  for (const c of ['TEST SHOP', 'Test milk 3.48', 'TOTAL 3.48']) assert.ok(seen[0].input.text.includes(c), c);
  assert.equal((await pdf(w, [' '])).status, 201);
  assert.equal(seen[1].input.kind, 'pdf', 'no text layer: as before');
});

/* ------------------------------------------------------------------ web */

/** The receipts screen over a fake `call`, with a file input like the browser's. */
async function screen(call, { ask = async () => true } = {}) {
  const W = await import('../web/assets/receipts-view.js');
  const s = { out: '', went: [], said: [], asked: [] };
  const ctl = W.createReceipts({
    call, json: (method, body) => ({ method, body }), say: (t, bad) => s.said.push([t, !!bad]), go: (r) => s.went.push(r),
    ask: (m) => { s.asked.push(m); return ask(m); }, paint: () => { s.out = ctl.html(['kitchen', 'receipts']); },
  });
  s.pick = (...files) => ctl.onChange({ target: { matches: (q) => q === '[data-receipt-file]', closest: () => null, files } });
  s.click = (key, value) => ctl.onClick({ target: { closest: (q) => (q === `[data-${key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}]` ? { dataset: { [key]: value } } : null) } });
  ctl.route(['kitchen', 'receipts']);
  await new Promise((r) => setTimeout(r, 5));
  return s;
}
const LISTED = { '/api/v1/receipts': { receipts: [], finance: true, notices: [], reader: 'claude' }, '/api/v1/receipts/documents': { documents: [], total: 0 } };
const refuse = (status, message, data) => { throw Object.assign(new Error(message), { status, data }); };

test('web: several files are added one after the other, and each says what became of it', async () => {
  const sent = [];
  const s = await screen(async (path, opts) => {
    if (LISTED[path]) return LISTED[path];
    sent.push([path, opts.headers['Content-Type'], opts.body.name]);
    if (path === '/api/v1/receipts/email') {
      return { counts: {}, messages: [
        { n: 1, outcome: 'imported', reason: null, receipt_id: 5 }, { n: 2, outcome: 'imported', reason: 'Shipped.', receipt_id: null },
        { n: 3, outcome: 'present', reason: 'Already there.', receipt_id: 4 }, { n: 4, outcome: 'ignored', reason: 'Not about an order.', receipt_id: null },
      ] };
    }
    if (opts.body.name === 'twice.pdf') refuse(409, 'Already added as receipt #2.', { receipt_id: 2 });
    if (opts.body.name === 'bad.jpg') refuse(422, 'This is not a receipt.', { receipt_id: 9 });
    return { receipt: { id: 1, merchant: '<i>Costco</i>', total_cents: 1050 }, check: { ok: true } };
  });
  assert.match(s.out, /type="file" multiple/);
  await s.pick({ name: 'a.jpg', type: 'image/jpeg' }, { name: 'twice.pdf', type: 'application/pdf' }, { name: 'bad.jpg', type: 'image/jpeg' }, { name: 'orders.mbox', type: '' });
  assert.deepEqual(sent.map((x) => x[2]), ['a.jpg', 'twice.pdf', 'bad.jpg', 'orders.mbox']);
  assert.deepEqual(sent[3].slice(0, 2), ['/api/v1/receipts/email', 'application/mbox']);
  assert.match(s.out, /<h4>2 added, 1 noted on an order, 2 already there, 1 left out, 1 not read<\/h4>/);
  for (const want of [/twice\.pdf<\/b><small>Already added as receipt #2\./, /bad\.jpg<\/b><small>This is not a receipt\./, /orders\.mbox, email 4<\/b><small>Not about an order\./, /data-go="kitchen\/receipts\/5"/]) assert.match(s.out, want);
  assert.doesNotMatch(s.out, /<i>Costco/);
  assert.deepEqual(s.went, [], 'the list stays open');
  await s.click('receiptResultsClose');
  assert.doesNotMatch(s.out, /twice\.pdf/);
});

test('web: one photo still opens its receipt', async () => {
  const s = await screen(async (path) => LISTED[path] || { receipt: { id: 8 }, check: { ok: true } });
  await s.pick({ name: 'a.jpg', type: 'image/jpeg' });
  assert.deepEqual(s.went, ['kitchen/receipts/8']);
});

test('web: the Amazon file is counted first and nothing is added when the person says no', async () => {
  const sent = [];
  const reply = { rows: { total: 9, imported: 5, present: 0, cancelled: 1, pending: 0, failed: 1 }, receipts: { new: 3, present: 0, needs_review: 1 }, present: [{ receipt_id: 6, note: 'was typed in differently' }], failed_rows: [{ row: 7, order_id: null, reason: 'No date.' }], notes: [] };
  let yes = false;
  const s = await screen(async (path) => { if (LISTED[path]) return LISTED[path]; sent.push(path); return reply; }, { ask: async () => yes });
  await s.pick({ name: 'orders.csv', type: 'text/csv' });
  assert.deepEqual(sent, ['/api/v1/receipts/import/amazon?dry_run=1']);
  assert.match(s.asked[0], /Add 3 receipts from this Amazon file.*1 row cancelled, 1 row casa cannot read/);
  assert.match(s.out, /You chose not to add it/);
  yes = true;
  await s.pick({ name: 'orders.csv', type: 'text/csv' });
  assert.equal(sent.at(-1), '/api/v1/receipts/import/amazon');
  assert.match(s.out, /3 new receipts, 1 not adding up/);
  assert.match(s.out, /orders\.csv, row 7<\/b><small>No date\./);
  assert.match(s.out, /data-go="kitchen\/receipts\/6"/);
});

test('web: imports show their reason, can be tried again or deleted, and a failure to load is an error', async () => {
  const W = await import('../web/assets/receipts-view.js');
  assert.match(W.documentsHtml({ error: 'Imports could not be loaded: boom' }), /role="alert">Imports could not be loaded: boom/);
  const calls = [];
  const docs = { documents: [
    { id: 1, kind: 'csv', chain: 'Amazon', received_at: '2026-12-24T10:00:00Z', status: 'parsed', reason: null, can_retry: false },
    { id: 2, kind: 'email', chain: '<b>x</b>', received_at: '2026-12-24T10:00:00Z', status: 'needs_review', reason: 'Not read yet: limit.', can_retry: true },
  ], total: 2 };
  const s = await screen(async (path, opts) => {
    if (path.endsWith('/documents')) return docs;
    if (LISTED[path]) return LISTED[path];
    calls.push([opts.method, path]);
    return { ok: true, message: { outcome: 'failed', reason: 'Still at the limit.' } };
  });
  assert.ok(s.out.indexOf('Not read yet: limit.') < s.out.indexOf('order file</b>'), 'problems first');
  assert.doesNotMatch(s.out, /<b>x<\/b>/);
  assert.equal((s.out.match(/data-doc-retry/g) || []).length, 1);
  await s.click('docRetry', '2');
  await s.click('docDel', '2');
  assert.deepEqual(calls, [['POST', '/api/v1/receipts/documents/2/retry'], ['DELETE', '/api/v1/receipts/documents/2']]);
  assert.deepEqual(s.said[0], ['Still at the limit.', true]);
});
