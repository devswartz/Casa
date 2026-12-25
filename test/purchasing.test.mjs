// The purchasing foundation (docs/receipts.md, docs/kitchen.md): the old
// database starts and is migrated, refunds, probable duplicates, orders and
// documents, which prices may be compared, and the spending cap on reading.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import Fastify from 'fastify';
import sharp from 'sharp';
import { tmpDir } from './tmp.mjs';
import { Kitchen } from '../dist/kitchen.js';
import { KitchenCatalog } from '../dist/kitchen-catalog.js';
import { Receipts, allocateTax, checkReceipt, dedupeKey, householdView } from '../dist/receipts.js';
import { claudeReceiptLlm, draftFromModel, extractReceipt } from '../dist/receipts-extract.js';
import { LimitReached, PRICE_VERSION, costOf } from '../dist/llm-spend.js';
import { normalizePending } from '../dist/kitchen-normalize.js';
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

/* ------------------------------------------- the chain's own receipt number */

const OLD_EXTERNAL = 'DROP INDEX receipts_external; CREATE UNIQUE INDEX receipts_external ON receipts(chain, external_id) WHERE external_id IS NOT NULL';
const externalSql = (db) => db.prepare("SELECT sql FROM sqlite_master WHERE name = 'receipts_external'").get().sql;
const imported = { source: 'csv', extractor: 'x', file: null, file_type: null, file_sha256: null, visibility: 'household', uploaded_by: 'devon' };

test('an outside receipt number is unique also without a chain; the older index is replaced once', () => {
  const dir = oldDb();
  let s = start(dir);
  s.db.exec(OLD_EXTERNAL);
  s.stop();
  for (let i = 0; i < 2; i++) { s = start(dir); assert.match(externalSql(s.db), /COALESCE/i); s.stop(); }
  s = start(dir);
  const put = s.db.prepare("INSERT INTO receipts (chain, external_id, source, extractor, uploaded_by, uploaded_at) VALUES (?, ?, 'csv', 'x', 'devon', '2026-12-20')");
  put.run(null, 'A1');
  assert.throws(() => put.run(null, 'A1'), /UNIQUE/);
  assert.throws(() => put.run('', 'A1'), /UNIQUE/);
  put.run('Aldi', 'A1');
  put.run(null, null); put.run(null, null);
  assert.equal(s.db.pragma('integrity_check')[0].integrity_check, 'ok');
  s.stop();
});

test('receipts already sharing an outside number: casa starts, says so, changes nothing, and tightens the index once sorted out', () => {
  const dir = oldDb();
  let s = start(dir);
  s.db.exec(OLD_EXTERNAL);
  s.db.exec("UPDATE receipts SET chain = NULL, external_id = 'A1'");
  s.stop();
  const { v, said } = quiet(() => start(dir));
  assert.match(said.join('\n'), /same outside number.*receipts 1 and 2/);
  assert.doesNotMatch(externalSql(v.db), /COALESCE/i, 'the older index stays');
  assert.deepEqual([1, 2].map((id) => v.receipts.get(id).external_id), ['A1', 'A1']);
  v.db.exec('UPDATE receipts SET external_id = NULL WHERE id = 2');
  v.stop();
  s = start(dir);
  assert.match(externalSql(s.db), /COALESCE/i);
  s.stop();
});

test('an outside number needs a chain, and the chain then stays whatever is read or typed later', async () => {
  const { receipts: r, call } = await api();
  for (const chain of [undefined, null, ' ']) assert.throws(() => r.create({ ...imported, external_id: 'A1', chain }), (e) => e.status === 400 && /chain/.test(e.message));
  const id = r.create({ ...imported, chain: 'Costco', external_id: 'A1' });
  for (const chain of [null, 'Aldi']) {
    r.saveDraft(id, draft({ chain }));
    assert.equal(r.get(id).chain, 'Costco');
    assert.equal(r.db.prepare('SELECT dedupe_key FROM receipts WHERE id = ?').get(id).dedupe_key, 'Costco|2026-12-10|100', 'the duplicate check uses the kept chain');
  }
  assert.throws(() => r.create({ ...imported, chain: 'Costco', external_id: 'A1' }), (e) => e.status === 409 && /already on receipt/.test(e.message));
  const no = await call('PUT', `/${id}`, { chain: 'Aldi' });
  assert.equal(no.status, 409);
  assert.match(no.body.error, /chain cannot be changed/);
  assert.equal((await call('PUT', `/${id}`, { chain: 'Costco', merchant: 'Costco Madison' })).body.receipt.merchant, 'Costco Madison');
  const own = add(r, draft());
  assert.equal((await call('PUT', `/${own}`, { chain: 'Lidl' })).body.receipt.chain, 'Lidl', 'without an outside number it is free to change');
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
  assert.throws(() => { r.create({ source: 'csv', extractor: 'x', file: null, file_type: null, file_sha256: null, visibility: 'household', uploaded_by: 'devon', chain: 'Amazon', external_id: '1' }); r.create({ source: 'csv', extractor: 'x', file: null, file_type: null, file_sha256: null, visibility: 'household', uploaded_by: 'devon', chain: 'Amazon', external_id: '1' }); }, (e) => e.status === 409);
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
  const call = async (method, url, body, who = 'devon', headers = {}) => { const r = await f.inject({ method, url: `/api/v1/receipts${url}`, payload: body, headers: { 'x-who': who, ...headers } }); return { status: r.statusCode, body: /json/.test(r.headers['content-type']) ? r.json() : r.body }; };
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

/* ------------------------------------------------- what Claude may cost */

const DAY = Date.parse('2026-12-20T12:00:00Z');
const TEXT = 'Corner shop\nBread 3.00\nTotal 3.00';
const ANSWER = { is_receipt: true, store_name: 'Corner shop', purchased_at: '2026-12-20', total: '3.00', lines: [{ raw: 'Bread 3.00', kind: 'item', description: 'Bread', amount: '3.00' }] };
/** A pretend Anthropic client: counts calls and answers with this usage. */
const fakeClient = (usage, over = {}) => { const c = { calls: 0, messages: { create: async () => { c.calls++; if (over.throws) throw over.throws; return { stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(ANSWER) }], usage, ...over }; } } }; return c; };
const ledger = (db) => db.prepare('SELECT area, task, model, input_tokens, output_tokens, cost_microusd, ref_kind, ref_id, user, outcome FROM llm_spend ORDER BY id').all().map((r) => ({ ...r }));

/** Receipts read by a pretend Claude, with the real spending limits. */
async function paid({ usage = { input_tokens: 1000, output_tokens: 2000 }, over, model = 'claude-haiku-5-5' } = {}) {
  const dir = tmpDir('casa-purchasing-');
  const clock = { at: DAY };
  const kitchen = new Kitchen({ dataDir: dir });
  const cat = new KitchenCatalog(kitchen.db, () => clock.at, model);
  const receipts = new Receipts({ dataDir: dir });
  const client = fakeClient(usage, over);
  const llm = claudeReceiptLlm({ apiKey: '', model, client, spend: cat.spend });
  const a = await api({ receipts, llm: () => llm, model, spend: cat.spend, budgetAdmin: (p) => p.role === 'admin' });
  return { ...a, cat, client, clock, db: kitchen.db, spend: cat.spend };
}

test('prices: per model, the long-prompt rate, rounded up; an unknown model is charged as the dearest, never free', () => {
  assert.deepEqual(costOf('claude-haiku-5-5', { input_tokens: 1000, output_tokens: 2000 }), { micro: 1100, version: PRICE_VERSION });
  assert.equal(costOf('claude-haiku-5-5', { input_tokens: 100_001, output_tokens: 1000 }).micro, 52_501);
  assert.equal(costOf('claude-opus-5-6', { input_tokens: 10, output_tokens: 10, cache_read_input_tokens: 10, cache_creation_input_tokens: 10 }).micro, 40 + 200 + 2 + 80);
  assert.equal(costOf('claude-haiku-5-5', { input_tokens: 1 }).micro, 1);
  const odd = costOf('something-new', { input_tokens: 100, output_tokens: 100 });
  assert.equal(odd.micro, 6000);
  assert.match(odd.version, /unknown-model/);
});

test('an old database gets the ledger, the suggested limits and the cost column; an admin limit survives a restart', () => {
  const dir = oldDb();
  let s = start(dir);
  assert.ok(cols(s.db, 'kitchen_api_usage').includes('cost_microusd'));
  assert.deepEqual(s.cat.spend.caps().map((c) => [c.scope, c.period, c.cap_microusd, c.proposed]), [['all', 'day', 500_000, true], ['all', 'month', 5_000_000, true], ['all', 'oneoff:backfill', 3_000_000, true]]);
  s.cat.spend.setCap('all', 'day', 250_000, 'devon');
  s.stop();
  s = start(dir);
  assert.deepEqual([s.cat.spend.caps()[0].cap_microusd, s.cat.spend.caps()[0].proposed], [250_000, false]);
  s.stop();
});

test('reading a receipt is written down in dollars, also when the answer is no use', async () => {
  const p = await paid();
  const r = await p.call('POST', '/text', { text: TEXT });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.deepEqual(ledger(p.db), [{ area: 'receipts', task: 'read-text', model: 'claude-haiku-5-5', input_tokens: 1000, output_tokens: 2000, cost_microusd: 1100, ref_kind: 'receipt', ref_id: r.body.receipt.id, user: 'devon', outcome: 'ok' }]);
  p.cat.meter('anthropic', 'rebuild', { input_tokens: 1000 });
  assert.deepEqual(p.cat.usage().map((u) => [u.endpoint, u.calls, u.errors, u.input_tokens, u.output_tokens, u.cost_microusd]), [['rebuild', 1, 0, 1000, 0, 100], ['receipts', 1, 0, 1000, 2000, 1100]]);
  for (const [over, micro] of [[{ stop_reason: 'refusal' }, 1100], [{ stop_reason: 'max_tokens' }, 1100], [{ content: [] }, 1100], [{ content: [{ type: 'text', text: '{' }] }, 1100], [{ throws: new Error('down') }, 0]]) {
    const q = await paid({ over });
    assert.equal((await q.call('POST', '/text', { text: TEXT })).status, 502);
    assert.deepEqual(ledger(q.db).map((l) => [l.outcome, l.cost_microusd]), [['error', micro]]);
    assert.equal(q.receipts.get(1).status, 'failed');
  }
});

test('at a limit: no call, the refusal recorded, the receipt kept for review, a banner; raised by an admin only, then it reads', async () => {
  const p = await paid();
  assert.deepEqual((await p.call('GET', '')).body.notices, []);
  p.spend.setCap('all', 'day', 1100, 'devon');
  assert.equal((await p.call('POST', '/text', { text: TEXT })).status, 201, 'below the limit');
  const png = await sharp({ create: { width: 40, height: 40, channels: 3, background: '#fff' } }).png().toBuffer();
  const up = (who = 'devon') => p.call('POST', '', png, who, { 'content-type': 'image/png' });
  let r = await up();
  assert.equal(r.status, 429);
  assert.match(r.body.error, /Claude was not asked: today's Claude limit \(\$0\.00\) is used up/);
  assert.equal(p.client.calls, 1);
  assert.deepEqual(ledger(p.db).slice(1).map((l) => [l.outcome, l.cost_microusd, l.ref_id]), [['refused_cap', 0, r.body.receipt_id]]);
  assert.equal(p.cat.usage()[0].calls, 1, 'a refusal is not a call');
  const kept = p.receipts.get(r.body.receipt_id);
  assert.deepEqual([kept.status, kept.lines.length, !!kept.file], ['needs_review', 0, true]);
  assert.match(kept.error, /^Not read yet/);
  assert.throws(() => p.receipts.confirm(kept.id, 'devon'), /does not add up|no date/);
  for (const who of ['devon', 'vida']) assert.match((await p.call('GET', '', undefined, who)).body.notices[0], /Claude limit/);
  assert.match((await p.call('GET', '/money/summary?m=2026-12')).body.notices[0], /Claude limit/);
  assert.match(p.spend.notice('kitchen-normalize'), /stay as typed/);
  // Only an admin sees and changes the limits.
  const vida = await p.call('GET', '', undefined, 'vida');
  assert.equal(vida.body.budget, undefined);
  assert.equal((await p.call('PUT', '/budget', { scope: 'all', period: 'day', cap: '1' }, 'vida')).status, 404);
  for (const bad of [{ scope: 'all', period: 'day', cap: '-1' }, { scope: 'all', period: 'day', cap: 'lots' }, { scope: 'all', period: 'week', cap: '1' }, { scope: 'all', period: 'day', cap: '1001' }]) assert.equal((await p.call('PUT', '/budget', bad)).status, 400);
  const put = await p.call('PUT', '/budget', { scope: 'all', period: 'day', cap: '0.50' });
  assert.deepEqual([put.body.notices, put.body.budget[0].cap_microusd, put.body.budget[0].updated_by], [[], 500_000, 'devon']);
  assert.ok(p.audit.some((e) => e.target === 'all/day' && e.params.cap === '0.50'));
  // The same photo again is read, not refused as already added.
  r = await up();
  assert.deepEqual([r.status, r.body.receipt.id, r.body.receipt.error, r.body.receipt.lines.length], [201, kept.id, null, 1]);
  assert.equal((await up()).status, 409);
});

test('pasted text is kept like a photo: put off at a limit or after a failed call it can be read again', async () => {
  const p = await paid();
  p.spend.setCap('all', 'day', 0, 'devon');
  const paste = (text = TEXT) => p.call('POST', '/text', { text });
  let r = await paste();
  assert.equal(r.status, 429);
  const id = r.body.receipt_id;
  const kept = p.receipts.get(id);
  assert.deepEqual([kept.status, kept.source, kept.file_type], ['needs_review', 'text', 'text/plain; charset=utf-8']);
  const file = await p.call('GET', `/${id}/file`);
  assert.equal(file.status, 200);
  assert.equal(String(file.body), TEXT);
  assert.equal((await p.call('POST', `/${id}/retry`)).status, 429, 'still at the limit, not "no stored file"');
  p.spend.setCap('all', 'day', 500_000, 'devon');
  r = await p.call('POST', `/${id}/retry`);
  assert.deepEqual([r.status, r.body.receipt?.lines.length, r.body.receipt?.error], [200, 1, null]);
  // The same text again is the same receipt, as with a photo.
  r = await paste();
  assert.deepEqual([r.status, r.body.receipt_id], [409, id]);
  assert.equal((await p.call('DELETE', `/${id}`)).status, 200);
  assert.deepEqual(readdirSync(p.receipts.filesDir), []);

  const q = await paid({ over: { throws: new Error('down') } });
  const bad = await q.call('POST', '/text', { text: TEXT });
  assert.equal(bad.status, 502);
  assert.equal(q.receipts.get(bad.body.receipt_id).status, 'failed');
  assert.equal((await q.call('POST', `/${bad.body.receipt_id}/retry`)).status, 502, 'it asks Claude again');
  assert.equal(q.client.calls, 2);
  assert.equal((await q.call('POST', '/text', { text: TEXT })).body.receipt_id, bad.body.receipt_id, 'pasting it again uses the same receipt');
});

test('stored pasted text has card and member numbers masked and every line intact', async () => {
  const p = await paid();
  p.spend.setCap('all', 'day', 0, 'devon');
  const r = await p.call('POST', '/text', { text: 'Shop\nMember 111222333444\n********\n1234 MILK 5.99\nMember\n1234567 BREAD 3.00\nVISA 4111111111111111' });
  const text = String((await p.call('GET', `/${r.body.receipt_id}/file`)).body);
  assert.equal(text, 'Shop\nMember ****\n********\n1234 MILK 5.99\nMember\n1234567 BREAD 3.00\nVISA ****1111');
});

test('a limit message goes when the receipt is confirmed: reopened, the same file is not read over its lines', async () => {
  const p = await paid();
  const png = await sharp({ create: { width: 40, height: 40, channels: 3, background: '#fff' } }).png().toBuffer();
  const up = () => p.call('POST', '', png, 'devon', { 'content-type': 'image/png' });
  const { id } = (await up()).body.receipt;
  p.spend.setCap('all', 'day', 0, 'devon');
  const refuse = async () => { assert.equal((await p.call('POST', `/${id}/retry`)).status, 429); assert.match(p.receipts.get(id).error, /^Not read yet/); };
  await refuse();
  assert.equal((await p.call('POST', `/${id}/confirm`)).status, 200);
  assert.equal(p.receipts.get(id).error, null);
  // One confirmed before this was fixed still carries the message: reopening clears it.
  p.db.prepare("UPDATE receipts SET error = 'Not read yet. x' WHERE id = ?").run(id);
  assert.equal((await p.call('POST', `/${id}/reopen`)).body.receipt.error, null);
  p.spend.setCap('all', 'day', 500_000, 'devon');
  const calls = p.client.calls;
  assert.equal((await up()).status, 409);
  assert.equal(p.client.calls, calls);
  assert.equal(p.receipts.get(id).lines.length, 1);
});

test('limits: a day and a month end by themselves, a one-off holds only its own work, one area can have its own', async () => {
  const p = await paid();
  const call = { area: 'receipts', task: 't', model: 'claude-haiku-5-5' };
  p.spend.setCap('all', 'day', 1000, 'devon');
  p.spend.setCap('all', 'month', 2000, 'devon');
  p.spend.meter({ ...call, usage: { input_tokens: 10_000 } });
  assert.match(p.spend.refuse(call), /today's/);
  p.clock.at += 86_400_000;
  assert.equal(p.spend.refuse(call), null);
  p.spend.meter({ ...call, usage: { input_tokens: 10_000 } });
  p.clock.at += 86_400_000;
  assert.match(p.spend.refuse(call), /this month's/);
  p.clock.at = Date.parse('2027-01-01T00:00:00Z');
  assert.equal(p.spend.refuse(call), null);
  p.spend.setCap('all', 'oneoff:backfill', 0, 'devon');
  assert.equal(p.spend.refuse(call), null);
  assert.match(p.spend.refuse({ ...call, area: 'backfill' }), /one-off/);
  p.db.prepare("INSERT INTO llm_budget VALUES ('email', 'day', 0, 'devon', '')").run();
  assert.equal(p.spend.refuse(call), null);
  assert.match(p.spend.refuse({ ...call, area: 'email' }), /for email/);
});

test('at a limit a Costco text that does not add up keeps the lines the Costco reader found', async () => {
  const text = readFileSync(new URL('./fixtures/receipts/costco-warehouse.txt', import.meta.url), 'utf8');
  const llm = async () => { throw new LimitReached('Claude was not asked: x.'); };
  const broken = text.split('\n').filter((l) => !/GROUND BEEF/.test(l)).join('\n');
  const ex = await extractReceipt({ kind: 'text', text: broken }, llm, 'm');
  assert.equal(ex.extractor, 'parser:costco');
  assert.ok(ex.draft.lines.length);
  assert.match(ex.draft.warnings[0], /does not add up yet.*Claude was not asked/);
  const r = fresh(); const id = add(r, ex.draft);
  assert.equal(r.get(id).status, 'needs_review');
  await assert.rejects(extractReceipt({ kind: 'text', text: TEXT }, llm, 'm'), LimitReached);
});

test('at a limit list items are not matched by Claude and say why', async () => {
  const p = await paid();
  p.spend.setCap('all', 'day', 0, 'devon');
  p.db.prepare("INSERT INTO kitchen_shopping (name, category, added_by, added_at) VALUES ('zzqx', 'Other', 'devon', '2026-12-20')").run();
  p.cat.afterAdd('ui', 'devon');
  let asked = 0;
  const out = await normalizePending(p.cat, async () => { asked++; return { answers: [], usage: {}, model: 'x' }; }, { model: 'claude-haiku-5-5', dailyTokenCap: 1000 });
  assert.equal(asked, 0);
  assert.match(out.error, /Claude was not asked: today's.*stays as typed/);
  assert.deepEqual(ledger(p.db).map((l) => [l.area, l.outcome]), [['kitchen-normalize', 'refused_cap']]);
});

test('web: a receipt put off is unread, and the limits show what is spent', async () => {
  const web = await import('../web/assets/receipts-view.js');
  assert.equal(web.unread({ status: 'needs_review', error: 'x', lines: [] }), true);
  assert.equal(web.unread({ status: 'needs_review', error: null, lines: [] }), false);
  const html = web.budgetHtml([{ scope: 'all', period: 'day', cap_microusd: 500_000, spent_microusd: 500_000, reached: true, proposed: true }]);
  assert.match(html, /Today: \$0\.50 spent, limit reached \(suggested limit\)/);
  assert.equal(web.budgetHtml(null), '');
});
