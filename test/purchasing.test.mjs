// The purchasing foundation (docs/receipts.md, docs/kitchen.md): the old
// database starts and is migrated, refunds, probable duplicates, orders and
// documents, which prices may be compared, and the spending cap on reading.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import Fastify from 'fastify';
import { tmpDir } from './tmp.mjs';
import { Kitchen } from '../dist/kitchen.js';
import { KitchenCatalog } from '../dist/kitchen-catalog.js';
import { Receipts, allocateTax, checkReceipt, dedupeKey, householdView } from '../dist/receipts.js';
import { draftFromModel } from '../dist/receipts-extract.js';
import { registerReceiptRoutes } from '../dist/receipts-routes.js';

const OLD_SCHEMA = readFileSync(new URL('./fixtures/purchasing/old-schema.sql', import.meta.url), 'utf8');

/** A database as it was before this work, with a few made-up rows. */
function oldDb({ sharedTxn = false } = {}) {
  const dir = tmpDir('casa-purchasing-');
  const db = new Database(join(dir, 'casa.db'));
  db.exec(OLD_SCHEMA);
  db.exec(`
    INSERT INTO kitchen_items (id, name, name_key, created_by, created_at) VALUES (1, 'milk', 'milk', 'test', '2026-12-01');
    INSERT INTO kitchen_stores (id, chain, name, created_by, created_at) VALUES (1, 'Costco', 'Costco', 'test', '2026-12-01');
    INSERT INTO kitchen_products (id, item_id, chain, label, size_qty, size_unit, pack_count, source, created_by, created_at) VALUES (1, 1, 'Costco', 'Milk 2 pk', 128, 'fl oz', 2, 'manual', 'test', '2026-12-01');
    INSERT INTO kitchen_price_obs (id, product_id, item_id, store_id, price_cents, kind, source, observed_at) VALUES
      (1, 1, 1, 1, 599, 'paid', 'receipt', '2026-12-01'), (2, 1, 1, 1, 610, 'paid', 'checkoff', '2026-12-02'),
      (3, NULL, 1, 1, 620, 'shelf', 'manual', '2026-12-03'), (4, 1, 1, 1, 100, 'online', 'adapter:mystery', '2026-12-04');
    INSERT INTO receipts (id, chain, purchased_at, total_cents, source, extractor, status, uploaded_by, uploaded_at, sure_txn_id, visibility) VALUES
      (1, 'Costco', '2026-12-01T10:00', 599, 'text', 'costco', 'confirmed', 'devon', '2026-12-01', 'tx-1', 'household'),
      (2, NULL, NULL, NULL, 'photo', 'failed', 'failed', 'devon', '2026-12-02', ${sharedTxn ? "'tx-1'" : 'NULL'}, 'household');
    INSERT INTO receipt_lines (id, receipt_id, line_no, raw, line_cents, kind) VALUES (7, 1, 1, 'MILK 5.99', 599, 'item');
  `);
  db.close();
  return dir;
}

/** Start both owners of casa.db in the server's order. */
function start(dir) {
  const kitchen = new Kitchen({ dataDir: dir });
  const cat = new KitchenCatalog(kitchen.db);
  const receipts = new Receipts({ dataDir: dir });
  return { kitchen, cat, receipts, db: kitchen.db, stop: () => { receipts.close(); kitchen.db.close(); } };
}
const cols = (db, t) => db.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name);
const hasIndex = (db, n) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?").get(n);
const quiet = (fn) => { const was = console.error; const said = []; console.error = (...a) => said.push(a.join(' ')); try { return { v: fn(), said }; } finally { console.error = was; } };

const line = (over = {}) => ({ raw: 'X', kind: 'item', item_code: null, code_kind: null, description: 'x', qty: null, qty_unit: null, unit_price_cents: null, line_cents: 100, applies_to: null, taxable: null, ...over });
const draft = (over = {}) => ({
  chain: 'Aldi', merchant: 'Aldi', store_number: null, location: null, purchased_at: '2026-12-10', subtotal_cents: null, tax_cents: 0, total_cents: 100,
  currency: 'USD', payment_last4: null, payment_method: null, items_sold: null, lines: [line()], warnings: [], ...over,
});
const fresh = () => new Receipts({ dataDir: tmpDir('casa-purchasing-') });
const add = (r, d, over = {}) => { const id = r.create({ source: 'text', extractor: 'x', file: null, file_type: null, file_sha256: null, visibility: 'household', uploaded_by: 'devon', ...over }); r.saveDraft(id, d); return id; };

/* ------------------------------------------------------- the old database */

test('an old database starts, twice, with the new receipt columns and indexes and its rows intact', () => {
  const dir = oldDb();
  for (let i = 0; i < 2; i++) {
    const s = start(dir);
    for (const c of ['external_id', 'dedupe_key', 'document_id', 'order_id']) assert.ok(cols(s.db, 'receipts').includes(c), c);
    for (const c of ['line_key', 'order_line_id', 'refund_of_line_id', 'substitute_for_line_id']) assert.ok(cols(s.db, 'receipt_lines').includes(c), c);
    for (const n of ['receipts_external', 'receipts_dedupe', 'receipt_lines_key', 'receipts_sure_txn']) assert.ok(hasIndex(s.db, n), n);
    assert.equal(s.receipts.get(1).lines[0].id, 7);
    assert.equal(s.db.prepare('SELECT dedupe_key FROM receipts WHERE id = 1').get().dedupe_key, 'Costco|2026-12-01|599', 'old receipts can be recognised too');
    assert.equal(s.db.prepare('SELECT dedupe_key FROM receipts WHERE id = 2').get().dedupe_key, null);
    assert.equal(s.db.pragma('integrity_check')[0].integrity_check, 'ok');
    s.stop();
  }
});

test('a bank transaction on two receipts: casa still starts, says so, changes nothing, and adds the index once it is sorted out', () => {
  const dir = oldDb({ sharedTxn: true });
  const { v: s, said } = quiet(() => start(dir));
  assert.match(said.join('\n'), /linked to more than one receipt: receipts 1 and 2/);
  assert.equal(hasIndex(s.db, 'receipts_sure_txn'), false);
  assert.deepEqual(s.receipts.sureDuplicates(), [{ txn: 'tx-1', receipts: [1, 2] }]);
  assert.deepEqual([1, 2].map((id) => s.receipts.get(id).sure_txn_id), ['tx-1', 'tx-1'], 'never unlinked by casa');
  s.receipts.linkSure(2, null, 'devon');
  assert.deepEqual(s.receipts.sureDuplicates(), []);
  assert.ok(hasIndex(s.db, 'receipts_sure_txn'));
  assert.throws(() => s.db.prepare("UPDATE receipts SET sure_txn_id = 'tx-1' WHERE id = 2").run(), /UNIQUE/);
  s.stop();
});

/* ---------------------------------------------------------------- refunds */

test('refunds: always money back, in the check, the tax, the prices and the Money totals', () => {
  const lines = [line({ raw: 'A', line_cents: 1000, budget_category: 'Food' }), line({ raw: 'B back', kind: 'refund', line_cents: 400, budget_category: 'Home' })];
  assert.equal(checkReceipt({ lines, subtotal_cents: null, tax_cents: 0, total_cents: 1400, items_sold: null }).ok, false, 'a refund that adds money never passes');
  const seen = [];
  const r = new Receipts({ dataDir: tmpDir('casa-purchasing-'), sink: { record: (_id, o) => { seen.push(...o); return { written: o.length, skipped: null }; }, forget() {} } });
  const id = add(r, draft({ lines, tax_cents: 60, total_cents: 660, subtotal_cents: 600, items_sold: 1 }));
  assert.equal(r.get(id).lines[1].line_cents, -400, 'stored negative whatever sign was typed');
  assert.deepEqual(r.get(id).check_notes, []);
  const { receipt } = r.confirm(id, 'devon');
  assert.deepEqual(receipt.lines.map((l) => l.tax_alloc_cents), [60, 0], 'tax paid belongs to what was bought');
  assert.deepEqual(seen.map((o) => o.price_cents), [1000], 'the refund is not a price');
  // A pure return: negative total, negative tax.
  const back = add(r, draft({ purchased_at: '2026-12-11', lines: [line({ raw: 'C', kind: 'refund', line_cents: -500, budget_category: 'Home' }), line({ raw: 'D', kind: 'refund', line_cents: -250, budget_category: 'Food' })], tax_cents: -41, total_cents: -791 }));
  const done = r.confirm(back, 'devon').receipt;
  assert.deepEqual(done.lines.map((l) => l.tax_alloc_cents), [-27, -14]);
  assert.equal(seen.length, 1);
  assert.equal(r.paidPrices({ finance: true }).length, 1);
  const m = r.monthSummary('2026-12');
  assert.equal(m.total_cents, 660 - 791);
  assert.equal(m.refunds_cents, -400 - 791);
  assert.equal(m.categories.reduce((s, c) => s + c.cents, 0), m.total_cents, 'the categories add up to the total');
  assert.equal(m.categories.find((c) => c.category === 'Food').cents, 1060 - 264);
  r.close();
});

test('allocateTax sums exactly whichever way the money goes', () => {
  const l = (line_no, kind, line_cents, taxable = null) => ({ line_no, kind, line_cents, taxable });
  const sum = (m) => [...m.values()].reduce((a, b) => a + b, 0);
  for (const [lines, tax] of [
    [[l(1, 'item', 333), l(2, 'item', 333), l(3, 'fee', 334), l(4, 'refund', -900)], 77],
    [[l(1, 'item', 100), l(2, 'refund', -333), l(3, 'refund', -667)], -50],
    [[l(1, 'item', 333), l(2, 'item', 667)], -7],
    [[l(1, 'item', 333, false), l(2, 'item', 667, true), l(3, 'refund', -50, true)], 13],
  ]) assert.equal(sum(allocateTax(lines, tax, new Map())), tax);
});

test('the reader can say refund; a coupon on something that is not an item comes off the whole receipt', () => {
  const d = draftFromModel({ is_receipt: true, chain: 'Aldi', total: '-3.00', tax: '0.00', lines: [{ raw: 'RETURN MILK', kind: 'refund', amount: '3.00' }] });
  assert.deepEqual([d.lines[0].kind, d.lines[0].line_cents], ['refund', -300]);
  const r = fresh();
  const id = add(r, draft({ total_cents: 350, lines: [line({ line_cents: 300 }), line({ kind: 'fee', line_cents: 100 }), line({ kind: 'discount', line_cents: 50, applies_to: 2 })] }));
  r.confirm(id, 'devon');
  const m = r.monthSummary('2026-12');
  assert.equal(m.categories.reduce((s, c) => s + c.cents, 0), 350);
  r.close();
});

/* ------------------------------------------------- keys and duplicates */

test('an edited line keeps its id and links; a line id from another receipt is not taken over', () => {
  const r = fresh();
  const a = add(r, draft({ lines: [line({ raw: 'A', line_key: 'k1', order_line_id: 5 }), line({ raw: 'B', line_key: 'k2' })], total_cents: 200 }));
  const [l1, l2] = r.get(a).lines;
  r.saveDraft(a, draft({ total_cents: 350, lines: [line({ id: l2.id, raw: 'B', line_cents: 250 }), line({ id: l1.id, raw: 'A' })] }));
  assert.deepEqual(r.get(a).lines.map((l) => [l.id, l.line_key, l.order_line_id]), [[l2.id, 'k2', null], [l1.id, 'k1', 5]]);
  const b = add(r, draft({ purchased_at: '2026-12-12', lines: [line({ id: l1.id })] }));
  assert.notEqual(r.get(b).lines[0].id, l1.id);
  assert.equal(r.get(b).lines[0].line_key, null);
  assert.equal(r.get(a).lines.length, 2);
  assert.throws(() => { r.create({ source: 'csv', extractor: 'x', file: null, file_type: null, file_sha256: null, visibility: 'household', uploaded_by: 'devon', chain: 'Amazon', external_id: '1' }); r.create({ source: 'csv', extractor: 'x', file: null, file_type: null, file_sha256: null, visibility: 'household', uploaded_by: 'devon', chain: 'Amazon', external_id: '1' }); }, /UNIQUE/);
  r.close();
});

/** The receipts API: devon has Money, vida does not. */
async function api({ receipts = fresh(), ...deps } = {}) {
  const f = Fastify();
  const audit = [];
  f.addHook('preHandler', async (req) => { const u = req.headers['x-who'] ?? 'devon'; req.principal = { user: u, sub: u, role: u === 'devon' ? 'admin' : 'member', device: 'test' }; });
  registerReceiptRoutes(f, {
    receipts, audit: { log: (e) => audit.push(e) }, surfaceAllowed: () => true, financeView: (p) => p.role === 'admin',
    financeGate: (req, reply) => (req.principal.role === 'admin' ? req.principal : (reply.code(404).send({ error: 'not_found' }), null)),
    llm: () => null, model: 'claude-haiku-5-5', sureTxns: null, ...deps,
  });
  await f.ready();
  const call = async (method, url, body, who = 'devon', headers = {}) => { const r = await f.inject({ method, url: `/api/v1/receipts${url}`, payload: body, headers: { 'x-who': who, ...headers } }); return { status: r.statusCode, body: r.json() }; };
  return { receipts, audit, call };
}

test('a probable duplicate asks for a look, is never merged, can be confirmed, and clears when the other goes', async () => {
  assert.equal(dedupeKey({ chain: 'Aldi', purchased_at: '2026-12-10T09:00', total_cents: 100 }), 'Aldi|2026-12-10|100');
  assert.equal(dedupeKey({ chain: null, purchased_at: '2026-12-10', total_cents: 100 }), null);
  const { receipts: r, call } = await api();
  const a = add(r, draft()); r.confirm(a, 'devon');
  const b = add(r, draft({ purchased_at: '2026-12-10T18:00' }));
  let got = (await call('GET', `/${b}`)).body.receipt;
  assert.equal(got.status, 'needs_review');
  assert.deepEqual(got.duplicate_of.map((d) => d.id), [a]);
  assert.equal((await call('GET', '')).body.receipts.find((x) => x.id === b).status, 'needs_review');
  assert.equal((await call('GET', `/${a}`)).body.receipt.status, 'confirmed', 'the first one is left alone');
  const web = await import('../web/assets/receipts-view.js');
  assert.match(web.duplicateHtml(got), new RegExp(`Looks like receipt #${a}`));
  r.delete(a);
  got = (await call('GET', `/${b}`)).body.receipt;
  assert.equal(got.status, 'draft');
  const c = add(r, draft());
  assert.equal((await call('POST', `/${c}/confirm`)).status, 200, 'bought twice is allowed');
});

test('a Money-only receipt is not hinted at to someone without Money', async () => {
  const { receipts: r, call } = await api();
  const secret = add(r, draft(), { visibility: 'finance' });
  const b = add(r, draft());
  const vida = (await call('GET', `/${b}`, undefined, 'vida')).body.receipt;
  assert.deepEqual([vida.status, vida.duplicate_of], ['draft', []]);
  assert.deepEqual((await call('GET', '', undefined, 'vida')).body.receipts.map((x) => [x.id, x.status, x.duplicate_of]), [[b, 'draft', []]]);
  assert.deepEqual((await call('GET', `/${b}`)).body.receipt.duplicate_of.map((d) => d.id), [secret]);
  assert.deepEqual(householdView(r.get(b)).duplicate_of, []);
});

test('two receipts on one bank transaction are shown to Money people only', async () => {
  const { v: receipts } = quiet(() => new Receipts({ dataDir: oldDb({ sharedTxn: true }) }));
  const { call } = await api({ receipts });
  assert.match((await call('GET', '')).body.notices[0], /receipts 1 and 2/);
  assert.match((await call('GET', '/money/summary?m=2026-12')).body.notices[0], /receipts 1 and 2/);
  assert.deepEqual((await call('GET', '', undefined, 'vida')).body.notices, []);
});

test('a refund receipt matches money coming in, not going out', async () => {
  const txns = [{ id: 'in', date: '2026-12-10', amount_cents: 300, signed_amount_cents: 300, name: 'Aldi', classification: 'income' }, { id: 'out', date: '2026-12-10', amount_cents: 300, signed_amount_cents: -300, name: 'Aldi', classification: 'expense' }];
  const { receipts: r, call } = await api({ sureTxns: async () => txns });
  const id = add(r, draft({ total_cents: -300, lines: [line({ kind: 'refund', line_cents: 300 })] }));
  assert.deepEqual((await call('GET', `/${id}/sure-candidates`)).body.candidates.map((c) => c.id), ['in']);
});

test('web: a refund is typed as a plain amount and counts as money back', async () => {
  const web = await import('../web/assets/receipts-view.js');
  const r = fresh();
  const id = add(r, draft({ total_cents: 600, lines: [line({ line_cents: 1000 }), line({ kind: 'refund', line_cents: 400 })] }));
  const e = web.editOf(r.get(id));
  assert.equal(e.lines[1].amount, '4.00');
  assert.equal(web.liveCheck(e).ok, true);
  assert.equal(web.bodyOf(e, true).lines[1].id, r.get(id).lines[1].id);
  assert.match(web.moneyReceiptsHtml({ summary: { receipts: 1, total_cents: 600, tax_cents: 0, refunds_cents: -400, categories: [] }, receipts: [] }), /after \$4\.00 in refunds/);
  r.close();
});

/* --------------------------------------------------- orders and documents */

test('orders and documents: made on an old database, each thing recorded once', () => {
  const s = start(oldDb());
  const { db } = s;
  const doc = db.prepare("INSERT INTO source_documents (kind, intake, sha256, message_id, received_at, status) VALUES ('email', 'mail_in', ?, ?, '2026-12-01', 'stored')");
  doc.run('a', 'm1'); doc.run('b', null); doc.run('c', null);
  assert.throws(() => doc.run('a', null), /UNIQUE/, 'the same file');
  assert.throws(() => doc.run('d', 'm1'), /UNIQUE/, 'the same mail');
  const order = db.prepare("INSERT INTO purchase_orders (chain, order_no) VALUES ('Walmart', '1')");
  order.run();
  assert.throws(() => order.run(), /UNIQUE/);
  assert.deepEqual({ ...db.prepare('SELECT state, visibility FROM purchase_orders').get() }, { state: 'ordered', visibility: 'household' });
  db.prepare("INSERT INTO purchase_order_lines (order_id, line_key) VALUES (1, 'l1')").run();
  assert.throws(() => db.prepare("INSERT INTO purchase_order_lines (order_id, line_key) VALUES (1, 'l1')").run(), /UNIQUE/);
  const ev = db.prepare("INSERT INTO order_events (order_id, document_id, idem_key, kind, occurred_at, precedence, recorded_at) VALUES (1, 1, 'placed:walmart:1:', 'placed', '2026-12-01', 4, '2026-12-01')");
  ev.run();
  assert.throws(() => ev.run(), /UNIQUE/);
  db.pragma('foreign_keys = ON');
  assert.throws(() => db.prepare('DELETE FROM source_documents WHERE id = 1').run(), /FOREIGN KEY/);
  db.prepare('DELETE FROM purchase_orders').run();
  assert.equal(db.prepare('SELECT (SELECT count(*) FROM purchase_order_lines) + (SELECT count(*) FROM order_events) AS n').get().n, 0);
  s.stop();
});

/* ------------------------------------------------ which prices are compared */

test('old prices: own ones stay compared, an unknown source and a row without data_use never are; done once', () => {
  const dir = oldDb();
  let s = start(dir);
  for (const c of ['size_qty', 'size_unit', 'pack_count', 'qty', 'seller', 'seller_kind', 'channel', 'regular_price_cents', 'promo_terms', 'valid_until', 'data_use', 'policy_ref', 'order_line_id', 'idem_key']) assert.ok(cols(s.db, 'kitchen_price_obs').includes(c), c);
  assert.ok(hasIndex(s.db, 'kitchen_price_obs_idem'));
  const rows = () => s.db.prepare('SELECT id, data_use, policy_ref, size_qty, size_unit, pack_count FROM kitchen_price_obs ORDER BY id').all().map((r) => Object.values(r));
  const want = [
    [1, 'compare', 'own-data', 128, 'fl oz', 2], [2, 'compare', 'own-data', 128, 'fl oz', 2],
    [3, 'compare', 'own-data', null, null, null], [4, null, null, 128, 'fl oz', 2],
  ];
  assert.deepEqual(rows(), want);
  // A later row nobody vouched for, and a later change of the product's size.
  s.db.exec(`INSERT INTO kitchen_price_obs (id, product_id, item_id, store_id, price_cents, kind, source, observed_at) VALUES (9, 1, 1, 1, 1, 'shelf', 'manual', '2026-12-05');
    UPDATE kitchen_products SET size_qty = 64 WHERE id = 1; UPDATE kitchen_price_obs SET unit_price_micro = price_cents, unit_dim = 'volume'`);
  s.stop();
  s = start(dir);
  assert.deepEqual(rows(), [...want, [9, null, null, null, null, null]], 'a second start fills nothing in');
  assert.deepEqual(s.cat.offers(1, true).map((o) => o.price_cents), [620, 610], 'neither the 100 nor the 1 cent row');
  assert.deepEqual(s.cat.prices(1).map((p) => [p.id, p.not_compared]), [[9, 'shown only, not compared'], [4, 'shown only, not compared'], [3, null], [2, null], [1, null]]);
  s.stop();
});

test('a new price: the source decides whether it is compared, the pack stays with it, Kroger is refused', () => {
  const s = start(oldDb());
  const base = { product_id: 1, store_id: 1, price_cents: 50, kind: 'listed', observed_at: '2026-12-20T00:00:00Z' };
  const own = s.cat.addPrice({ ...base, kind: 'shelf', source: 'user_capture', price_cents: 700, qty: 2 }, 'devon');
  assert.deepEqual([own.data_use, own.policy_ref, own.size_qty, own.size_unit, own.pack_count, own.qty], ['compare', 'own-data', 128, 'fl oz', 2, 2]);
  for (const source of ['adapter:somewhere', 'order_email']) {
    const p = s.cat.addPrice({ ...base, source, data_use: 'compare', policy_ref: 'own-data' }, 'devon');
    assert.equal(p.data_use, 'display_only', 'a caller cannot say otherwise');
  }
  const before = s.cat.prices(1).length;
  assert.throws(() => s.cat.addPrice({ ...base, source: 'adapter:kroger_api' }, 'devon'), /may not be kept/);
  assert.equal(s.cat.prices(1).length, before);
  assert.deepEqual(s.cat.offers(1, true).map((o) => o.price_cents), [700]);
  s.db.prepare("UPDATE kitchen_price_obs SET data_use = 'no_store' WHERE id = 1").run();
  assert.match(s.cat.prices(1).find((p) => p.id === 1).not_compared, /may not be kept/);
  s.db.prepare("UPDATE kitchen_price_obs SET idem_key = 'k' WHERE id = 1").run();
  assert.throws(() => s.db.prepare("UPDATE kitchen_price_obs SET idem_key = 'k' WHERE id = 2").run(), /UNIQUE/);
  s.stop();
});

test('a confirmed receipt gives a comparable price with its quantity, and none for its refund', () => {
  const s = start(oldDb());
  for (const [i, sink] of [s.cat.receiptPriceSink(), undefined].entries()) {
    const r = new Receipts({ dataDir: s.receipts.filesDir.replace(/\/[^/]+$/, ''), sink });
    const id = add(r, draft({ chain: 'Costco', total_cents: 700 + i, lines: [
      line({ raw: 'MILK', line_cents: 1300 + i, qty: 2, item_id: 1, product_id: 1 }), line({ raw: 'MILK BACK', kind: 'refund', line_cents: -600, item_id: 1, product_id: 1 })] }));
    r.confirm(id, 'devon');
    const ids = r.get(id).lines.map((l) => l.id);
    const got = s.db.prepare(`SELECT qty, data_use, policy_ref FROM kitchen_price_obs WHERE source = 'receipt' AND receipt_line_id IN (${ids.join(',')})`).all().map((x) => ({ ...x }));
    assert.deepEqual(got, [{ qty: 2, data_use: 'compare', policy_ref: 'own-data' }]);
    r.close();
  }
  s.stop();
});
