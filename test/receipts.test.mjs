// Receipts (docs/receipts.md): the arithmetic self-check, the Costco reader on
// sample receipt text, PDF text extraction, the Claude path with a fake model,
// photo tiling, and the routes through Fastify inject (Kitchen side for
// everyone, Money side behind the finance gate).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Database from 'better-sqlite3';
import Fastify from 'fastify';
import sharp from 'sharp';
import { join } from 'node:path';
import { tmpDir } from './tmp.mjs';
import {
  Receipts, ReceiptError, toCents, checkReceipt, allocateTax, discountsByItem, paidUnitCents, last4, scrubRaw, householdView,
} from '../dist/receipts.js';
import {
  parseCostco, looksCostco, draftFromModel, extractReceipt, pdfText, receiptTiles, normDate, RECEIPT_SCHEMA,
} from '../dist/receipts-extract.js';
import { registerReceiptRoutes, sniff, draftFromBody } from '../dist/receipts-routes.js';

const fixture = (name) => readFileSync(new URL(`./fixtures/receipts/${name}`, import.meta.url), 'utf8');
const WAREHOUSE = fixture('costco-warehouse.txt');
const ONLINE = fixture('costco-online-pdf.txt');

/** A real (tiny) PDF whose text layer is the given lines, one per row. */
function makePdf(lines) {
  const esc = (s) => s.replace(/[\\()]/g, (c) => `\\${c}`);
  const stream = ['BT', '/F1 9 Tf', '11 TL', '20 780 Td', ...lines.map((l) => `(${esc(l)}) Tj T*`), 'ET'].join('\n');
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 800] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let out = '%PDF-1.4\n';
  const offs = [];
  objs.forEach((o, i) => { offs.push(Buffer.byteLength(out)); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = Buffer.byteLength(out);
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offs.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

/** What a fake Claude returns for a simple grocery receipt (amounts as printed). */
const modelReceipt = (over = {}) => ({
  is_receipt: true, store_name: 'Pick n Save', chain: "Pick 'n Save", store_number: '6331', address: '123 Main St, Waukesha WI',
  purchased_at: '12/12/2026', purchased_time: '18:05', currency: 'USD',
  subtotal: '10.47', tax: '0.30', total: '10.77', payment_last4: '4111111111111111', payment_method: 'Debit', items_sold: 3,
  lines: [
    { raw: 'MILK 2% GAL 3.49 F', kind: 'item', item_code: '1111', description: 'MILK 2% GAL', qty: null, qty_unit: null, unit_price: null, amount: '3.49', taxable: false, applies_to_code: null },
    { raw: 'SOAP 5.99 T', kind: 'item', item_code: '2222', description: 'SOAP', qty: null, qty_unit: null, unit_price: null, amount: '5.99', taxable: true, applies_to_code: null },
    { raw: 'SC SOAP 1.00-', kind: 'discount', item_code: null, description: 'Store coupon', qty: null, qty_unit: null, unit_price: null, amount: '1.00', taxable: null, applies_to_code: '2222' },
    { raw: 'BAG FEE 0.10', kind: 'fee', item_code: null, description: 'Bag fee', qty: null, qty_unit: null, unit_price: null, amount: '0.10', taxable: null, applies_to_code: null },
    { raw: 'BANANAS 1.89', kind: 'item', item_code: null, description: 'BANANAS', qty: 2.7, qty_unit: 'LB', unit_price: '0.70', amount: '1.89', taxable: false, applies_to_code: null },
  ],
  notes: null,
  ...over,
});

/* ------------------------------------------------------------ arithmetic */

test('toCents: printed amounts to integer cents, no floats', () => {
  assert.equal(toCents('12.99'), 1299);
  assert.equal(toCents('4.00-'), -400);
  assert.equal(toCents('-4.00'), -400);
  assert.equal(toCents('$1,234.5'), 123450);
  assert.equal(toCents('(2.00)'), -200);
  assert.equal(toCents(0.1 + 0.2), 30);
  assert.equal(toCents('abc'), null);
  assert.equal(toCents(''), null);
  assert.equal(toCents(null), null);
});

test('checkReceipt: lines + tax must equal the total exactly; mismatches are explained', () => {
  const item = (c) => ({ kind: 'item', line_cents: c, qty: null, qty_unit: null });
  const ok = checkReceipt({ lines: [item(500), item(300), { kind: 'discount', line_cents: -100 }], subtotal_cents: 700, tax_cents: 35, total_cents: 735, items_sold: 2 });
  assert.deepEqual(ok, { delta_cents: 0, ok: true, notes: [] });
  const off = checkReceipt({ lines: [item(500)], subtotal_cents: null, tax_cents: 35, total_cents: 600, items_sold: null });
  assert.equal(off.ok, false);
  assert.equal(off.delta_cents, -65);
  assert.match(off.notes.join(' '), /off by -\$0\.65/);
  const noTotal = checkReceipt({ lines: [item(500)], subtotal_cents: null, tax_cents: null, total_cents: null, items_sold: null });
  assert.equal(noTotal.ok, false);
  assert.match(noTotal.notes.join(' '), /No total/);
  const sub = checkReceipt({ lines: [item(500)], subtotal_cents: 499, tax_cents: 0, total_cents: 500, items_sold: null });
  assert.equal(sub.ok, false, 'a subtotal that disagrees with the lines fails too');
  const count = checkReceipt({ lines: [item(500)], subtotal_cents: null, tax_cents: 0, total_cents: 500, items_sold: 3 });
  assert.equal(count.ok, true, 'items-sold is a warning, not a failure');
  assert.match(count.notes[0], /3 items sold; 1 were read/);
  assert.equal(checkReceipt({ lines: [], subtotal_cents: null, tax_cents: 0, total_cents: 0, items_sold: null }).ok, false, 'no lines never passes');
});

test('discounts, tax allocation (largest remainder, sums exactly) and paid unit price', () => {
  const lines = [
    { line_no: 1, kind: 'item', taxable: true, line_cents: 1000, applies_to: null },
    { line_no: 2, kind: 'item', taxable: false, line_cents: 500, applies_to: null },
    { line_no: 3, kind: 'item', taxable: true, line_cents: 333, applies_to: null },
    { line_no: 4, kind: 'discount', taxable: null, line_cents: -100, applies_to: 1 },
  ];
  const d = discountsByItem(lines);
  assert.equal(d.get(1), 100);
  const t = allocateTax(lines, 101, d);
  assert.equal(t.get(2), undefined, 'untaxed lines get none when any are marked');
  assert.equal([...t.values()].reduce((a, b) => a + b, 0), 101);
  assert.equal(t.get(1), 74);
  const all = allocateTax(lines.map((l) => ({ ...l, taxable: null })), 7, d);
  assert.equal([...all.values()].reduce((a, b) => a + b, 0), 7, 'unknown taxability spreads over everything');
  assert.equal(paidUnitCents({ line_cents: 798, discount_cents: 0, qty: 2 }), 399);
  assert.equal(paidUnitCents({ line_cents: 2399, discount_cents: 400, qty: null }), 1999);
});

test('card numbers: last four only, scrubbed from raw text', () => {
  assert.equal(last4('4111 1111 1111 1234'), '1234');
  assert.equal(last4('12'), null);
  assert.equal(scrubRaw('XXXXXXXXXXXX9876 CHIP Read'), '****9876 CHIP Read');
  assert.equal(scrubRaw('card 4111111111111234'), 'card ****1234');
  assert.equal(scrubRaw('Member 111222333444'), 'Member ****');
});

/* ------------------------------------------------------ Costco reader */

test('parseCostco: warehouse receipt, qty before and after, weight, discount, tax flags', () => {
  assert.equal(parseCostco('Pick n Save\nMILK 3.49'), null, 'not Costco');
  assert.ok(looksCostco(WAREHOUSE));
  const d = parseCostco(WAREHOUSE);
  assert.equal(d.chain, 'Costco');
  assert.equal(d.store_number, '1234');
  assert.equal(d.location, 'Brookfield');
  assert.equal(d.purchased_at, '2026-12-10T14:32');
  assert.deepEqual([d.subtotal_cents, d.tax_cents, d.total_cents, d.items_sold], [5400, 148, 5548, 7]);
  assert.equal(d.payment_last4, '9876');
  assert.equal(d.payment_method, 'VISA');
  assert.deepEqual(d.warnings, []);
  const by = Object.fromEntries(d.lines.map((l) => [l.description, l]));
  assert.deepEqual([by.BANANAS.qty, by.BANANAS.unit_price_cents, by.BANANAS.line_cents], [2, 399, 798]);
  assert.deepEqual([by['GROUND BEEF'].qty, by['GROUND BEEF'].qty_unit], [1.52, 'lb']);
  assert.equal(by['KS PAPER TOWEL'].taxable, true);
  assert.equal(by['KIRKLAND EGGS 2DZ'].taxable, false);
  const disc = d.lines.find((l) => l.kind === 'discount');
  assert.equal(disc.line_cents, -400);
  assert.equal(d.lines[disc.applies_to - 1].item_code, '1112223');
  assert.ok(d.lines.every((l) => !/111222333444/.test(l.raw)), 'the member number never lands on a line');
  assert.deepEqual(checkReceipt(d), { delta_cents: 0, ok: true, notes: [] });
});

test('parseCostco: the costco.com PDF layout (E-flagged qty row, MasterCard, short year)', () => {
  const d = parseCostco(ONLINE);
  assert.equal(d.purchased_at, '2026-11-28T10:05');
  assert.equal(d.location, 'Pewaukee');
  assert.equal(d.payment_method, 'MASTERCARD');
  assert.equal(d.lines.find((l) => l.description === 'AVOCADOS').qty, 3);
  assert.deepEqual(checkReceipt(d), { delta_cents: 0, ok: true, notes: [] });
});

test('parseCostco: a receipt that does not add up is flagged, with the unknown line named', () => {
  const broken = WAREHOUSE.replace('778899 DISH SOAP 8.49 A', '778899 DISH SOAP 8.49 A\nWEIRD THING 1.00 Z ZZ');
  const d = parseCostco(broken.replace('E 445566 GROUND BEEF 6.06 N\n', ''));
  const c = checkReceipt(d);
  assert.equal(c.ok, false);
  assert.match(c.notes.join(' '), /off by/);
  assert.ok(d.warnings.some((w) => /WEIRD THING/.test(w)));
  assert.ok(d.warnings.some((w) => /1\.52 lb/.test(w)), 'the orphan weight row is reported');
});

/* ------------------------------------------------------------ PDF + model */

test('pdfText + extractReceipt: a Costco PDF is read by the parser, no model needed', async () => {
  const pdf = makePdf(WAREHOUSE.trim().split('\n'));
  const text = await pdfText(pdf);
  assert.match(text, /KS PAPER TOWEL 23\.99 A/);
  let called = 0;
  const ex = await extractReceipt({ kind: 'pdf', buf: pdf }, async () => { called++; return {}; }, 'm');
  assert.equal(ex.extractor, 'parser:costco');
  assert.equal(called, 0);
  assert.equal(ex.draft.total_cents, 5548);
});

test('extractReceipt: a Costco PDF that does not add up goes to Claude (PDF block) when configured', async () => {
  const pdf = makePdf(WAREHOUSE.trim().split('\n').filter((l) => !/GROUND BEEF/.test(l)));
  const seen = [];
  const ex = await extractReceipt({ kind: 'pdf', buf: pdf }, async (input) => { seen.push(input.kind); return modelReceipt(); }, 'claude-haiku-5-5');
  assert.deepEqual(seen, ['pdf']);
  assert.equal(ex.extractor, 'claude-pdf:claude-haiku-5-5');
  assert.match(ex.draft.warnings[0], /Costco reader did not add up/);
  // Without a key the parser's draft is kept, with the reason shown.
  const alone = await extractReceipt({ kind: 'pdf', buf: pdf }, null, 'm');
  assert.equal(alone.extractor, 'parser:costco');
  assert.match(alone.draft.warnings[0], /does not add up yet/);
});

test('extractReceipt: failures are reasons, never empty drafts', async () => {
  await assert.rejects(extractReceipt({ kind: 'image', buf: Buffer.from('x') }, null, 'm'), (e) => e instanceof ReceiptError && e.status === 503 && /ANTHROPIC_API_KEY/.test(e.message));
  await assert.rejects(extractReceipt({ kind: 'text', text: 'hello' }, null, 'm'), (e) => e.status === 503);
  await assert.rejects(extractReceipt({ kind: 'pdf', buf: Buffer.from('%PDF-1.4 junk') }, null, 'm'), (e) => e instanceof ReceiptError && e.status === 400);
  await assert.rejects(extractReceipt({ kind: 'text', text: 'not a receipt' }, async () => ({ ...modelReceipt(), is_receipt: false, notes: 'a cat' }), 'm'),
    (e) => e.status === 422 && /a cat/.test(e.message));
  const llmErr = async () => { throw new ReceiptError(502, 'Claude could not read the receipt: rate limited'); };
  await assert.rejects(extractReceipt({ kind: 'text', text: 'x' }, llmErr, 'm'), /rate limited/);
});

test('draftFromModel: cents from strings, discounts negative and attached, last four only, date normalised', () => {
  const d = draftFromModel(modelReceipt());
  assert.equal(d.purchased_at, '2026-12-12T18:05');
  assert.equal(d.payment_last4, '1111', 'a full card number is cut to its last four');
  assert.deepEqual(d.lines.map((l) => l.line_cents), [349, 599, -100, 10, 189]);
  assert.equal(d.lines[2].applies_to, 2);
  assert.equal(d.lines[4].qty_unit, 'lb');
  assert.equal(d.lines[0].code_kind, 'store_sku');
  assert.deepEqual(checkReceipt(d), { delta_cents: 0, ok: true, notes: [] });
  const bad = draftFromModel(modelReceipt({ lines: [{ ...modelReceipt().lines[0], amount: 'n/a' }] }));
  assert.equal(bad.lines.length, 0);
  assert.match(bad.warnings[0], /Could not read the amount/);
  assert.equal(normDate('2026-02-30x'), '2026-02-30');
  assert.equal(normDate('13/01/2026'), null);
  assert.ok(RECEIPT_SCHEMA.required.includes('lines'));
});

test('receiptTiles: a long till roll is cut into overlapping slices; a normal photo is one', async () => {
  const tall = await sharp({ create: { width: 400, height: 2600, channels: 3, background: '#fff' } }).jpeg().toBuffer();
  const tiles = await receiptTiles(tall);
  assert.ok(tiles.length >= 3 && tiles.length <= 6, `got ${tiles.length}`);
  const square = await sharp({ create: { width: 800, height: 1000, channels: 3, background: '#fff' } }).png().toBuffer();
  assert.equal((await receiptTiles(square)).length, 1);
  await assert.rejects(receiptTiles(Buffer.from('nope')), (e) => e.status === 400);
  let got;
  const ex = await extractReceipt({ kind: 'image', buf: tall }, async (input) => { got = input; return modelReceipt(); }, 'claude-haiku-5-5');
  assert.equal(got.kind, 'images');
  assert.equal(got.images.length, tiles.length);
  assert.equal(ex.extractor, 'claude-vision:claude-haiku-5-5');
  assert.ok(ex.draft.warnings.some((w) => /overlapping slices/.test(w)));
});

test('sniff: file kind from the first bytes', async () => {
  assert.deepEqual(sniff(Buffer.from('%PDF-1.7')), { kind: 'pdf', ext: 'pdf' });
  assert.equal(sniff(await sharp({ create: { width: 2, height: 2, channels: 3, background: '#000' } }).png().toBuffer()).ext, 'png');
  assert.equal(sniff(Buffer.from('hello')), null);
});

/* ------------------------------------------------------------- store */

test('Receipts store: save, check, confirm only when it adds up, reopen, remembered categories', () => {
  const dir = tmpDir('casa-receipts-');
  const r = new Receipts({ dataDir: dir });
  const id = r.create({ source: 'text', extractor: 'x', file: null, file_type: null, file_sha256: null, visibility: 'household', uploaded_by: 'vida' });
  const d = parseCostco(WAREHOUSE);
  d.total_cents += 5;
  const c = r.saveDraft(id, d, { extractor: 'parser:costco' });
  assert.equal(c.ok, false);
  assert.equal(r.get(id).status, 'needs_review');
  assert.throws(() => r.confirm(id, 'vida'), (e) => e.status === 409 && /does not add up/.test(e.message));
  d.total_cents -= 5;
  r.saveDraft(id, d);
  const got = r.get(id);
  assert.equal(got.status, 'draft');
  assert.equal(got.lines.find((l) => l.item_code === '1112223').discount_cents, 400, 'the item carries its discount');
  r.setLine(id, 4, { budget_category: 'Household' }, 'devon');
  const done = r.confirm(id, 'vida');
  assert.equal(done.receipt.status, 'confirmed');
  assert.equal(done.receipt.lines.filter((l) => l.kind !== 'discount').reduce((s, l) => s + l.tax_alloc_cents, 0), 148);
  assert.match(done.prices.skipped, /kitchen_price_obs/, 'no catalogue yet: said, not silent');
  assert.throws(() => r.saveDraft(id, d), /Reopen/);
  assert.equal(r.paidPrices({ code: '1112223', finance: false })[0].paid_unit_cents, 1999);
  // The next receipt with the same item gets the category it was given before.
  const id2 = r.create({ source: 'text', extractor: 'x', file: null, file_type: null, file_sha256: null, visibility: 'household', uploaded_by: 'devon' });
  r.saveDraft(id2, parseCostco(WAREHOUSE));
  assert.equal(r.get(id2).lines.find((l) => l.item_code === '1112223').budget_category, 'Household');
  const sum = r.monthSummary('2026-12');
  assert.equal(sum.receipts, 1);
  assert.equal(sum.categories.reduce((s, x) => s + x.cents, 0), sum.total_cents, 'categories add up to the totals');
  assert.equal(r.reopen(id).status, 'draft');
  r.close();
});

test('household view hides payment, categories and the bank link', () => {
  const base = { payment_last4: '1234', payment_method: 'VISA', sure_txn_id: 't1', sure_txn: { date: 'x' }, lines: [{ budget_category: 'Food' }] };
  const v = householdView(base);
  assert.deepEqual([v.payment_last4, v.payment_method, v.sure_txn_id, v.sure_txn, v.lines[0].budget_category], [null, null, null, null, null]);
});

/* ------------------------------------------------------------- routes */

const SURE = [
  { id: 'tx-early', date: '2026-12-09', amount_cents: 5548, signed_amount_cents: -5548, name: 'Something', classification: 'expense' },
  { id: 'tx-costco', date: '2026-12-11', amount_cents: 5548, signed_amount_cents: -5548, name: 'COSTCO WHSE #1234', classification: 'expense', merchant: { name: 'Costco' } },
  { id: 'tx-wrong', date: '2026-12-10', amount_cents: 5549, signed_amount_cents: -5549, name: 'Costco', classification: 'expense' },
  { id: 'tx-refund', date: '2026-12-10', amount_cents: 5548, signed_amount_cents: 5548, name: 'Costco refund', classification: 'income' },
];

async function app({ llm = null, closed = false, sure = SURE, priceTable = false } = {}) {
  const dir = tmpDir('casa-receipts-');
  if (priceTable) {
    // Stand-in for the Kitchen catalogue's table (owned by another module).
    const db = new Database(join(dir, 'casa.db'));
    db.exec(`CREATE TABLE kitchen_price_obs (id INTEGER PRIMARY KEY, product_id INTEGER, item_id INTEGER, store_id INTEGER, price_cents INTEGER, qty REAL, data_use TEXT, policy_ref TEXT,
      unit_price_micro INTEGER, kind TEXT, source TEXT, receipt_line_id INTEGER, observed_at TEXT, observed_by TEXT)`);
    db.close();
  }
  const receipts = new Receipts({ dataDir: dir });
  const f = Fastify();
  const audit = [];
  f.addHook('preHandler', async (req) => {
    const who = req.headers['x-who'] ?? 'devon';
    req.principal = { user: who, sub: who, role: who === 'devon' ? 'admin' : 'member', device: 'test' };
  });
  const sureCalls = [];
  registerReceiptRoutes(f, {
    receipts, audit: { log: (e) => audit.push(e) },
    surfaceAllowed: () => !closed,
    financeView: (p) => p.role === 'admin',
    financeGate: (req, reply) => {
      if (req.principal.role === 'admin') return req.principal;
      reply.code(404).send({ error: 'not_found' });
      return null;
    },
    llm: () => llm, model: 'claude-haiku-5-5',
    sureTxns: sure ? async (range) => { sureCalls.push(range); return sure; } : null,
    sureCategories: async () => ['Groceries', 'Household'],
  });
  await f.ready();
  const call = async (method, url, body, who, headers = {}) => {
    const r = await f.inject({ method, url, payload: body, headers: { ...(who ? { 'x-who': who } : {}), ...headers } });
    return { status: r.statusCode, body: r.headers['content-type']?.includes('json') ? r.json() : r.rawPayload, headers: r.headers };
  };
  return { f, receipts, audit, call, dir, sureCalls };
}
const R = '/api/v1/receipts';
const pdfHeaders = { 'content-type': 'application/pdf' };

test('routes: Vida uploads a Costco PDF from the Kitchen, reviews and confirms; duplicates are refused', async () => {
  const { call, audit, receipts } = await app();
  const pdf = makePdf(WAREHOUSE.trim().split('\n'));
  const up = await call('POST', `${R}?from=kitchen`, pdf, 'vida', pdfHeaders);
  assert.equal(up.status, 201, JSON.stringify(up.body));
  const rc = up.body.receipt;
  assert.equal(rc.extractor, 'parser:costco');
  assert.equal(rc.status, 'draft');
  assert.equal(up.body.check.ok, true);
  assert.equal(rc.payment_last4, null, 'Vida does not see the card');
  assert.equal(up.body.finance, false);
  assert.equal(receipts.get(rc.id).payment_last4, '9876', 'but it is stored for Money');
  const dup = await call('POST', R, pdf, 'devon', pdfHeaders);
  assert.equal(dup.status, 409);
  assert.equal(dup.body.receipt_id, rc.id);
  const file = await call('GET', `${R}/${rc.id}/file`, undefined, 'vida');
  assert.equal(file.status, 200);
  assert.equal(file.headers['content-type'], 'application/pdf');
  const list = await call('GET', R, undefined, 'vida');
  assert.equal(list.body.receipts.length, 1);
  assert.equal(list.body.reader, 'parser-only');
  const ok = await call('POST', `${R}/${rc.id}/confirm`, {}, 'vida');
  assert.equal(ok.status, 200);
  assert.equal(ok.body.receipt.status, 'confirmed');
  assert.match(ok.body.prices.skipped, /not there yet/);
  const prices = await call('GET', `${R}/prices?q=paper`, undefined, 'vida');
  assert.equal(prices.body.prices[0].paid_unit_cents, 1999);
  assert.ok(audit.some((a) => a.method === 'POST /api/v1/receipts/:id/confirm' && a.user === 'vida'));
  assert.ok(audit.every((a) => !JSON.stringify(a).includes('9876')), 'the card never reaches the audit log');
});

test('routes: an edit that does not add up is flagged and confirm says why; fixing it lets it through', async () => {
  const { call } = await app();
  const t = await call('POST', `${R}/text`, { text: WAREHOUSE, from: 'kitchen' }, 'vida');
  assert.equal(t.status, 201);
  const rc = t.body.receipt;
  const lines = rc.lines.map((l) => ({ ...l }));
  lines[0].line_cents = 599;
  const ed = await call('PUT', `${R}/${rc.id}`, { lines }, 'vida');
  assert.equal(ed.status, 200);
  assert.equal(ed.body.receipt.status, 'needs_review');
  assert.equal(ed.body.check.delta_cents, 100);
  const no = await call('POST', `${R}/${rc.id}/confirm`, {}, 'vida');
  assert.equal(no.status, 409);
  assert.match(no.body.error, /off by \$1\.00/);
  assert.equal(no.body.check.ok, false);
  lines[0].amount = '4.99'; delete lines[0].line_cents;
  const fixed = await call('PUT', `${R}/${rc.id}`, { lines, purchased_at: '2026-12-10' }, 'vida');
  assert.equal(fixed.body.receipt.status, 'draft');
  assert.equal(fixed.body.receipt.purchased_at, '2026-12-10');
  const bad = await call('PUT', `${R}/${rc.id}`, { lines: [{ raw: 'x', amount: 'twelve' }] }, 'vida');
  assert.equal(bad.status, 400);
  assert.match(bad.body.error, /Line 1.*not an amount/);
  assert.equal((await call('POST', `${R}/${rc.id}/confirm`, {}, 'vida')).status, 200);
  assert.equal((await call('PUT', `${R}/${rc.id}`, { lines }, 'vida')).status, 409, 'confirmed receipts are locked');
  assert.equal((await call('POST', `${R}/${rc.id}/reopen`, {}, 'vida')).body.receipt.status, 'draft');
});

test('routes: a photo with no Claude key fails visibly and is kept; retry with Claude reads it', async () => {
  const ctx = await app();
  const jpg = await sharp({ create: { width: 600, height: 900, channels: 3, background: '#fff' } }).jpeg().toBuffer();
  const up = await ctx.call('POST', R, jpg, 'vida', { 'content-type': 'image/jpeg' });
  assert.equal(up.status, 503);
  assert.match(up.body.error, /ANTHROPIC_API_KEY/);
  const kept = await ctx.call('GET', `${R}/${up.body.receipt_id}`, undefined, 'vida');
  assert.equal(kept.body.receipt.status, 'failed');
  assert.match(kept.body.receipt.error, /ANTHROPIC_API_KEY/);
  assert.equal((await ctx.call('POST', `${R}/${up.body.receipt_id}/confirm`, {}, 'vida')).status, 409);
  // Same picture again re-reads the failed row instead of refusing it as a duplicate.
  const again = await ctx.call('POST', R, jpg, 'vida', { 'content-type': 'image/jpeg' });
  assert.equal(again.status, 503);
  assert.equal(again.body.receipt_id, up.body.receipt_id);
  const withLlm = await app({ llm: async () => modelReceipt() });
  const ok = await withLlm.call('POST', R, jpg, 'vida', { 'content-type': 'application/octet-stream' });
  assert.equal(ok.status, 201);
  assert.equal(ok.body.receipt.extractor, 'claude-vision:claude-haiku-5-5');
  assert.equal(ok.body.receipt.chain, "Pick 'n Save");
  const retry = await withLlm.call('POST', `${R}/${ok.body.receipt.id}/retry`, {}, 'vida');
  assert.equal(retry.status, 200);
  assert.equal((await ctx.call('POST', R, Buffer.from('hello'), 'vida', { 'content-type': 'application/octet-stream' })).status, 415);
});

test('routes: Money side is admin-only; finance receipts are hidden from the household', async () => {
  const { call } = await app();
  const up = await call('POST', `${R}/text`, { text: WAREHOUSE, from: 'money' }, 'devon');
  const id = up.body.receipt.id;
  assert.equal(up.body.receipt.visibility, 'finance');
  assert.equal(up.body.receipt.payment_last4, '9876');
  assert.equal((await call('GET', `${R}/${id}`, undefined, 'vida')).status, 404);
  assert.equal((await call('GET', R, undefined, 'vida')).body.receipts.length, 0);
  assert.equal((await call('GET', `${R}/money/summary?m=2026-12`, undefined, 'vida')).status, 404);
  assert.equal((await call('GET', `${R}/${id}/sure-candidates`, undefined, 'vida')).status, 404);
  // Vida's own upload from Money is household (she has no Money side to file it under).
  const v = await call('POST', `${R}/text`, { text: ONLINE, from: 'money' }, 'vida');
  assert.equal(v.body.receipt.visibility, 'household');
  assert.equal((await call('PATCH', `${R}/${v.body.receipt.id}/lines/1`, { budget_category: 'Food' }, 'vida')).status, 403);
  // Devon sets a category; Vida's later edit keeps it although she never saw it.
  assert.equal((await call('PATCH', `${R}/${v.body.receipt.id}/lines/1`, { budget_category: 'Groceries' }, 'devon')).status, 200);
  const vr = (await call('GET', `${R}/${v.body.receipt.id}`, undefined, 'vida')).body.receipt;
  assert.equal(vr.lines[0].budget_category, null);
  await call('PUT', `${R}/${vr.id}`, { lines: vr.lines, location: 'Pewaukee WI' }, 'vida');
  assert.equal((await call('GET', `${R}/${vr.id}`, undefined, 'devon')).body.receipt.lines[0].budget_category, 'Groceries');
  const cats = await call('GET', `${R}/money/categories`, undefined, 'devon');
  assert.deepEqual(cats.body.categories, ['Groceries', 'Household']);
});

test('routes: link to a Sure transaction only when date and amount match', async () => {
  const { call, sureCalls } = await app();
  const id = (await call('POST', `${R}/text`, { text: WAREHOUSE, from: 'money' }, 'devon')).body.receipt.id;
  const c = await call('GET', `${R}/${id}/sure-candidates`, undefined, 'devon');
  assert.equal(c.status, 200);
  assert.deepEqual(c.body.candidates.map((x) => x.id), ['tx-costco', 'tx-early'], 'exact amount, expenses only, nearest date first');
  assert.deepEqual(sureCalls[0], { start: '2026-12-09', end: '2026-12-14' });
  assert.equal((await call('POST', `${R}/${id}/link-sure`, { txn_id: 'tx-wrong' }, 'devon')).status, 409);
  const ok = await call('POST', `${R}/${id}/link-sure`, { txn_id: 'tx-costco' }, 'devon');
  assert.equal(ok.status, 200);
  assert.equal(ok.body.receipt.sure_txn.name, 'Costco');
  // A second receipt cannot take the same transaction.
  const id2 = (await call('POST', `${R}/text`, { text: WAREHOUSE.replace('Trn:345', 'Trn:346'), from: 'money' }, 'devon')).body.receipt.id;
  assert.deepEqual((await call('GET', `${R}/${id2}/sure-candidates`, undefined, 'devon')).body.candidates.map((x) => x.id), ['tx-early']);
  assert.equal((await call('POST', `${R}/${id2}/link-sure`, { txn_id: 'tx-costco' }, 'devon')).status, 409);
  assert.equal((await call('POST', `${R}/${id}/link-sure`, { txn_id: null }, 'devon')).body.receipt.sure_txn_id, null);
  const noSure = await app({ sure: null });
  const nid = (await noSure.call('POST', `${R}/text`, { text: WAREHOUSE, from: 'money' }, 'devon')).body.receipt.id;
  const ns = await noSure.call('GET', `${R}/${nid}/sure-candidates`, undefined, 'devon');
  assert.equal(ns.status, 503);
  assert.match(ns.body.error, /not configured/);
});

test('routes: Sure failing is a visible error, not "no candidates"', async () => {
  const dir = await app();
  const id = (await dir.call('POST', `${R}/text`, { text: WAREHOUSE, from: 'money' }, 'devon')).body.receipt.id;
  // The same receipts behind a Sure that answers 500.
  const f = Fastify();
  f.addHook('preHandler', async (req) => { req.principal = { user: 'devon', sub: 'devon', role: 'admin', device: 't' }; });
  registerReceiptRoutes(f, {
    receipts: dir.receipts, audit: { log() {} }, surfaceAllowed: () => true, financeView: () => true,
    financeGate: (req) => req.principal, llm: () => null, model: 'm',
    sureTxns: async () => { throw new Error('Sure -> 500'); },
  });
  await f.ready();
  const r = await f.inject({ method: 'GET', url: `${R}/${id}/sure-candidates` });
  assert.equal(r.statusCode, 502);
  assert.match(r.json().error, /Sure -> 500/);
});

test('routes: confirmed lines matched to a Kitchen item write paid prices (kind paid, source receipt); reopen withdraws them', async () => {
  const { call, dir } = await app({ priceTable: true });
  const rc = (await call('POST', `${R}/text`, { text: WAREHOUSE }, 'vida')).body.receipt;
  const towel = rc.lines.find((l) => l.item_code === '1112223');
  await call('PATCH', `${R}/${rc.id}/lines/${towel.line_no}`, { item_id: 42 }, 'vida');
  const ok = await call('POST', `${R}/${rc.id}/confirm`, {}, 'vida');
  assert.equal(ok.body.prices.written, 1);
  assert.match(ok.body.prices.skipped, /not matched/);
  const db = new Database(join(dir, 'casa.db'), { readonly: true });
  const rows = () => db.prepare('SELECT item_id, price_cents, kind, source, receipt_line_id, observed_at, observed_by FROM kitchen_price_obs').all();
  assert.deepEqual(rows(), [{ item_id: 42, price_cents: 1999, kind: 'paid', source: 'receipt', receipt_line_id: towel.id, observed_at: '2026-12-10T14:32', observed_by: 'vida' }]);
  // Matching another line on a confirmed receipt records its price too (no duplicates).
  const water = rc.lines.find((l) => l.item_code === '1234567');
  await call('PATCH', `${R}/${rc.id}/lines/${water.line_no}`, { item_id: 7 }, 'vida');
  assert.equal(rows().length, 2);
  await call('POST', `${R}/${rc.id}/reopen`, {}, 'vida');
  assert.equal(rows().length, 0);
  db.close();
});

test('routes: closed Kitchen surface is a 404 everywhere; delete removes the original', async () => {
  const closed = await app({ closed: true });
  assert.equal((await closed.call('GET', R, undefined, 'vida')).status, 404);
  const { call } = await app();
  const pdf = makePdf(ONLINE.trim().split('\n'));
  const up = await call('POST', R, pdf, 'vida', pdfHeaders);
  assert.equal(up.status, 201);
  assert.equal((await call('DELETE', `${R}/${up.body.receipt.id}`, undefined, 'vida')).status, 200);
  assert.equal((await call('GET', `${R}/${up.body.receipt.id}/file`, undefined, 'vida')).status, 404);
  assert.equal((await call('POST', R, pdf, 'vida', pdfHeaders)).status, 201, 'after a delete the same file can come back');
});

test('routes: an original that cannot be deleted is an error, and the receipt stays so it can be tried again', async () => {
  const { call, dir, audit } = await app();
  const up = await call('POST', R, makePdf(ONLINE.trim().split('\n')), 'vida', pdfHeaders);
  const id = up.body.receipt.id;
  const db = new Database(join(dir, 'casa.db'), { readonly: true });
  const { file } = db.prepare('SELECT file FROM receipts WHERE id = ?').get(id);
  db.close();
  const { existsSync, mkdirSync, rmdirSync, unlinkSync } = await import('node:fs');
  const receipts = new Receipts({ dataDir: dir });
  const path = join(receipts.filesDir, file);
  assert.ok(existsSync(path), 'the original is where this test thinks it is');
  // A directory in its place: unlink fails whoever runs the tests.
  unlinkSync(path);
  mkdirSync(path);
  const no = await call('DELETE', `${R}/${id}`, undefined, 'vida');
  assert.equal(no.status, 500);
  assert.match(no.body.error, /original file could not be deleted.*(EISDIR|EPERM)/);
  assert.equal((await call('GET', `${R}/${id}`, undefined, 'vida')).status, 200, 'still there');
  assert.ok(!audit.some((e) => e.method.startsWith('DELETE') && e.decision === 'allow' && !e.reason), 'not logged as deleted');
  // An original that is already gone is no obstacle.
  rmdirSync(path);
  assert.equal((await call('DELETE', `${R}/${id}`, undefined, 'vida')).status, 200);
  assert.equal((await call('GET', `${R}/${id}`, undefined, 'vida')).status, 404);
});

test('draftFromBody: keeps untouched header fields; Vida cannot set the card or categories', () => {
  const cur = { chain: 'Costco', merchant: 'Costco', store_number: '1', location: 'X', purchased_at: '2026-12-01', subtotal_cents: 100, tax_cents: 0, total_cents: 100,
    currency: 'USD', payment_last4: '1234', payment_method: 'VISA', items_sold: 1, warnings: [], lines: [{ raw: 'A 1.00', kind: 'item', line_cents: 100, budget_category: 'Food' }] };
  const d = draftFromBody({ payment_last4: '9999', lines: [{ raw: 'A 1.00', amount: '1.00', budget_category: 'Fun' }] }, cur, false);
  assert.equal(d.payment_last4, '1234');
  assert.equal(d.lines[0].budget_category, null);
  assert.equal(d.chain, 'Costco');
  const f = draftFromBody({ payment_last4: '4111 1111 1111 9999', tax_cents: '0.05' }, cur, true);
  assert.equal(f.payment_last4, '9999');
  assert.equal(f.tax_cents, 5);
  assert.throws(() => draftFromBody({ purchased_at: 'soon' }, cur, true), /not a date/);
});

/* ------------------------------------------------------------------ web */

test('web: amounts, live check and the PUT body agree with the server', async () => {
  const W = await import('../web/assets/receipts-view.js');
  assert.equal(W.parseDollars('12.99'), 1299);
  assert.equal(W.parseDollars('$1,234.5'), 123450);
  assert.equal(W.parseDollars('3.00-'), -300);
  assert.equal(W.parseDollars('.5'), 50);
  assert.equal(W.parseDollars(''), null);
  assert.ok(Number.isNaN(W.parseDollars('abc')));
  assert.equal(W.toDollars(-300), '-3.00');
  assert.equal(W.toDollars(null), '');

  const stored = {
    merchant: 'Costco', chain: 'Costco', purchased_at: '2026-12-10T14:32', subtotal_cents: 1000, tax_cents: 50, total_cents: 1050,
    payment_last4: '9876', visibility: 'household',
    lines: [
      { line_no: 1, raw: '123 MILK 12.00', kind: 'item', item_code: '123', description: 'MILK', qty: null, line_cents: 1200, unit_price_cents: null, applies_to: null },
      { line_no: 2, raw: '/123 2.00-', kind: 'discount', item_code: '123', description: 'Coupon', qty: null, line_cents: -200, unit_price_cents: null, applies_to: 1 },
    ],
  };
  const e = W.editOf(stored);
  assert.equal(e.date, '2026-12-10');
  assert.equal(e.time, '14:32');
  assert.equal(e.lines[1].amount, '2.00', 'a discount is edited as the amount off');
  let c = W.liveCheck(e);
  assert.equal(c.ok, true, c.notes.join(' '));
  e.total = '10.60';
  c = W.liveCheck(e);
  assert.equal(c.ok, false);
  assert.equal(c.delta, -10);
  assert.match(c.notes.join(' '), /off by/);
  e.total = '10.50';

  // The body round-trips through the server's parser to the same cents.
  const { draftFromBody } = await import('../dist/receipts-routes.js');
  const { checkReceipt } = await import('../dist/receipts.js');
  const cur = { ...stored, store_number: null, location: null, currency: 'USD', items_sold: null, payment_method: null, warnings: [] };
  const d = draftFromBody(W.bodyOf(e, false), cur, false);
  assert.equal(d.purchased_at, '2026-12-10T14:32');
  assert.equal(d.total_cents, 1050);
  assert.equal(d.lines[0].line_cents, 1200);
  assert.equal(d.lines[1].applies_to, 1);
  assert.equal(d.payment_last4, '9876', 'a household edit keeps the stored card');
  const lines = d.lines.map((l) => (l.kind === 'discount' ? { ...l, line_cents: -Math.abs(l.line_cents) } : l));
  assert.equal(checkReceipt({ ...d, lines }).ok, true);
  assert.equal('budget_category' in W.bodyOf(e, false).lines[0], false, 'no Money fields from a household edit');

  // Removing a line moves the discounts that pointed past it.
  const e2 = W.editOf({ ...stored, lines: [{ ...stored.lines[0], line_no: 1 }, { ...stored.lines[0], line_no: 2 }, { ...stored.lines[1], applies_to: 2 }] });
  W.dropLine(e2, 0);
  assert.equal(e2.lines[1].applies_to, '1');
  W.dropLine(e2, 0);
  assert.equal(e2.lines[0].applies_to, '');
});

test('web: list rows and the Money block show failures and escape text', async () => {
  const W = await import('../web/assets/receipts-view.js');
  const row = W.receiptRowHtml({ id: 7, merchant: '<b>x</b>', purchased_at: '2026-12-10', total_cents: 1050, status: 'failed', line_count: 0 });
  assert.match(row, /data-go="kitchen\/receipts\/7"/);
  assert.match(row, /Could not read/);
  assert.doesNotMatch(row, /<b>x<\/b>/);
  assert.match(W.moneyReceiptsHtml(null, 'Receipts are unavailable: boom.'), /role="alert"[^>]*>Receipts are unavailable: boom\./);
  const html = W.moneyReceiptsHtml({ summary: { month: '2026-12', receipts: 1, total_cents: 1050, tax_cents: 50, categories: [{ category: null, cents: 1050, lines: 1 }] }, receipts: [{ id: 1, status: 'needs_review', total_cents: 99 }] });
  assert.match(html, /1 confirmed receipt: \$10\.50 including \$0\.50 tax/);
  assert.match(html, /No category yet/);
  assert.match(html, /1 receipt is not confirmed yet/);
  assert.match(html, /data-money-receipt/);
});

test('web: wiring (Kitchen tab, Money block, stylesheet)', () => {
  const kv = readFileSync(new URL('../web/assets/kitchen-view.js', import.meta.url), 'utf8');
  const app = readFileSync(new URL('../web/assets/app.js', import.meta.url), 'utf8');
  const css = readFileSync(new URL('../web/assets/kitchen.css', import.meta.url), 'utf8');
  assert.match(kv, /\['receipts', 'Receipts', 'description'\]/);
  assert.match(kv, /from '\.\/receipts-view\.js\?v=\d+'/);
  assert.match(app, /import \{ moneyReceiptsHtml \} from '\.\/receipts-view\.js\?v=\d+'/);
  assert.match(app, /\/api\/v1\/receipts\/money\/summary/);
  assert.match(css, /#view-kitchen \.rline/);
});

test('web: every receipt state renders (draft, needs review, confirmed with Money, failed)', async () => {
  const W = await import('../web/assets/receipts-view.js');
  const base = {
    id: 3, merchant: 'Costco', chain: 'Costco', purchased_at: '2026-12-10', subtotal_cents: 1000, tax_cents: 50, total_cents: 1050,
    extractor: 'parser:costco', uploaded_by: 'vida', file: '3.pdf', file_type: 'application/pdf', warnings: ['E flag unknown'], visibility: 'household',
    payment_last4: '9876', payment_method: 'Visa', sure_txn_id: null, sure_txn: null,
    lines: [{ line_no: 1, raw: '123 MILK 10.00', kind: 'item', item_code: '123', description: 'MILK', qty: 2, line_cents: 1000, discount_cents: 0, tax_alloc_cents: 50, budget_category: 'Groceries', applies_to: null }],
  };
  for (const [status, finance, want] of [
    ['draft', false, /Adds up/], ['needs_review', true, /Card \(last 4\)/], ['confirmed', true, /Find the bank transaction/],
    ['confirmed', false, /Reopen to edit/], ['failed', false, /could not read this receipt[\s\S]*Read it again/],
  ]) {
    let out = '';
    const ctl = W.createReceipts({
      call: async (p) => (p.endsWith('/categories') ? { categories: ['Groceries'] } : { receipt: { ...base, status, error: status === 'failed' ? 'No key.' : null }, finance }),
      json: () => ({}), say: () => {}, go: () => {}, ask: () => true,
      paint: () => { out = ctl.html(['kitchen', 'receipts', '3']); },
    });
    ctl.route(['kitchen', 'receipts', '3']);
    await new Promise((r) => setTimeout(r, 5));
    assert.match(out, want, `${status} finance=${finance}`);
    assert.match(out, /href="\/api\/v1\/receipts\/3\/file"/);
    assert.match(out, /E flag unknown/);
    if (!finance) assert.doesNotMatch(out, /Budget category|9876/);
  }
});
