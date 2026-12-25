// What the receipts intake tests share: fixtures, a tiny PDF, and an app on an empty database.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import Fastify from 'fastify';
import { tmpDir } from './tmp.mjs';
import { Kitchen } from '../dist/kitchen.js';
import { KitchenCatalog } from '../dist/kitchen-catalog.js';
import { Receipts } from '../dist/receipts.js';
import { Intake } from '../dist/receipts-intake.js';
import { registerReceiptRoutes } from '../dist/receipts-routes.js';

export const fixture = (name) => readFileSync(new URL(`./fixtures/receipts-intake/${name}`, import.meta.url), 'utf8');
/** Stand wherever a real file has personal data; none may be stored, logged, answered or sent. */
export const CANARIES = ['CANARY_NAME', 'CANARY_STREET', 'canary@example.test', '414-555-0100', 'https://canary.example/x', 'CANARY-GIFT'];

export const line = (over = {}) => ({ raw: 'X', kind: 'item', item_code: null, code_kind: null, description: 'x', qty: null, qty_unit: null, unit_price_cents: null, line_cents: 100, applies_to: null, taxable: null, ...over });
export const draft = (over = {}) => ({
  chain: 'Aldi', merchant: 'Aldi', store_number: null, location: null, purchased_at: '2026-12-10', subtotal_cents: null, tax_cents: 0, total_cents: 100,
  currency: 'USD', payment_last4: null, payment_method: null, items_sold: null, lines: [line()], warnings: [], ...over,
});
export const add = (r, d, over = {}) => { const id = r.create({ source: 'text', extractor: 'x', file: null, file_type: null, file_sha256: null, visibility: 'household', uploaded_by: 'devon', ...over }); r.saveDraft(id, d); return id; };
export const count = (w, table) => w.receipts.db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n;

/** A real (tiny) PDF whose text layer is the given lines, one per row. */
export function makePdf(lines) {
  const esc = (s) => s.replace(/[\\()]/g, (c) => `\\${c}`);
  const stream = ['BT', '/F1 9 Tf', '11 TL', '20 780 Td', ...lines.map((l) => `(${esc(l)}) Tj T*`), 'ET'].join('\n');
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 800] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let out = '%PDF-1.4\n';
  const offs = [];
  objs.forEach((o, i) => { offs.push(Buffer.byteLength(out)); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = Buffer.byteLength(out);
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offs.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  return Buffer.from(`${out}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`, 'latin1');
}

/**
 * The receipts API with the imports, on an empty database: devon has Money, vida does not.
 * `kitchen` adds the Kitchen catalogue (prices, the spending ledger); `llm` may be a
 * function of the spending ledger.
 */
export async function world({ llm = null, makeLlm = null, kitchen = false, dkim = async () => ({ result: 'pass' }), templates = [], clock } = {}) {
  const dataDir = tmpDir('casa-intake-');
  const k = kitchen || makeLlm ? new Kitchen({ dataDir }) : null;
  const cat = k ? new KitchenCatalog(k.db) : null;
  const receipts = new Receipts({ dataDir, ...(cat ? { matcher: cat.receiptMatcher(), sink: cat.receiptPriceSink() } : {}) });
  const reader = makeLlm ? makeLlm(cat.spend) : llm;
  const audit = [];
  const intake = new Intake({ receipts, llm: () => reader, model: 'claude-haiku-5-5', dkim, templates, ...(clock ? { clock } : {}) });
  const f = Fastify();
  f.addHook('preHandler', async (req) => { const u = req.headers['x-who'] ?? 'devon'; req.principal = { user: u, sub: u, role: u === 'devon' ? 'admin' : 'member', device: 'test' }; });
  registerReceiptRoutes(f, {
    receipts, intake, audit: { log: (e) => audit.push(e) }, surfaceAllowed: () => true, financeView: (p) => p.role === 'admin',
    financeGate: (req, reply) => (req.principal.role === 'admin' ? req.principal : (reply.code(404).send({ error: 'not_found' }), null)),
    llm: () => reader, model: 'claude-haiku-5-5', spend: cat?.spend, budgetAdmin: (p) => p.role === 'admin', sureTxns: null,
  });
  await f.ready();
  const call = async (method, url, body, { who = 'devon', type } = {}) => {
    const r = await f.inject({ method, url: `/api/v1/receipts${url}`, payload: body, headers: { 'x-who': who, ...(type ? { 'content-type': type } : {}) } });
    return { status: r.statusCode, body: /json/.test(r.headers['content-type']) ? r.json() : r.body };
  };
  return { dataDir, receipts, intake, audit, call, db: receipts.db, kitchen: k ?? {}, cat, spend: cat?.spend };
}

/** Every byte casa kept or said: the data directory (database and its log included), the audit log, and `more`. */
export function everything(w, more = null) {
  const files = readdirSync(w.dataDir, { recursive: true, withFileTypes: true }).filter((d) => d.isFile()).map((d) => readFileSync(join(d.parentPath, d.name)).toString('latin1'));
  return [...files, JSON.stringify(w.audit), JSON.stringify(more)].join('\n');
}

export const ORDER = '2000000-00000001';
const MILK = { sku: '10000001', name: 'Test milk, 1 gal', qty: 1, price: '3.48' }, BANANAS = { sku: '10000002', name: 'Test bananas', qty: 1.52, unit: 'LBR', price: '0.58' }, FEE = { service: true, name: 'Bag fee', qty: 1, price: '1.00' };
export const FINAL_ITEMS = [MILK, BANANAS, FEE];

/** The schema.org order a shop puts in its emails. */
export const ld = (status, { items = [], total, order = ORDER } = {}) => `<script type="application/ld+json">${JSON.stringify({
  '@context': 'http://schema.org', '@type': 'Order', orderNumber: order, orderStatus: `http://schema.org/${status}`, ...(total ? { price: total, priceCurrency: 'USD' } : {}),
  customer: { '@type': 'Person', name: 'CANARY_NAME' },
  acceptedOffer: items.map((i) => ({ '@type': 'Offer', itemOffered: { '@type': i.service ? 'Service' : 'Product', name: i.name, ...(i.sku ? { sku: i.sku } : {}) }, price: i.price, priceCurrency: 'USD', eligibleQuantity: { value: i.qty, ...(i.unit ? { unitCode: i.unit } : {}) } })),
})}</script>`;

let made = 0;
/** One saved email, with a canary wherever a real one has something personal. */
export function eml({ from = 'Walmart.com <help@walmart.com>', subject, date = 'Sat, 05 Dec 2026 18:00:00 -0600', id = `<m${++made}@walmart.com>`, rows = [], json = '', headers = [], type = 'text/html; charset="utf-8"', body } = {}) {
  const html = `<html><head><title>x</title>${json}</head><body><p>Hi CANARY_NAME,</p>${rows.map((r) => `<p>${r}</p>`).join('')}
<p>Delivery address:</p><p>CANARY_NAME</p><p>1 CANARY_STREET</p><p>Testville, WI 53000</p>
<p>Questions? 414-555-0100 or canary@example.test</p><p><a href="https://canary.example/x">https://canary.example/x</a></p><p>Gift code: CANARY-GIFT</p></body></html>`;
  return Buffer.from([`From: ${from}`, 'To: "CANARY_NAME" <canary@example.test>', `Subject: ${subject}`, `Date: ${date}`, ...(id ? [`Message-ID: ${id}`] : []), ...headers, 'MIME-Version: 1.0', `Content-Type: ${type}`, '', body ?? html, ''].join('\r\n'));
}
export const mails = {
  confirmation: (o = {}) => eml({ subject: 'Thanks for your order', date: 'Fri, 04 Dec 2026 09:00:00 -0600', rows: [`Order number: ${ORDER}`, 'Estimated total $5.20'], json: ld('OrderProcessing', { items: [MILK], total: '5.20' }), ...o }),
  final: (o = {}) => eml({ subject: 'Your order was delivered', rows: [`Order number: ${ORDER}`, 'Test milk, 1 gal $3.48', 'Test bananas 1.52 lb $0.88', 'Bag fee $1.00', 'Total $5.36'], json: ld('OrderDelivered', { items: FINAL_ITEMS, total: '5.36' }), ...o }),
  refund: (o = {}) => eml({ subject: 'Your refund', date: 'Mon, 07 Dec 2026 10:00:00 -0600', rows: [`Order number: ${ORDER}`, 'Refund for Test milk, 1 gal $3.48'], json: ld('OrderReturned', { items: [MILK], total: '3.48' }), ...o }),
  amountOnly: (o = {}) => eml({ subject: 'Your refund', date: 'Tue, 08 Dec 2026 10:00:00 -0600', rows: [`Order number: ${ORDER}`, 'A refund of $1.00 is on its way'], json: ld('OrderReturned', { total: '1.00' }), ...o }),
};
export const mbox = (...list) => Buffer.concat(list.flatMap((m) => [Buffer.from('From x@y Sat Dec  5 18:00:00 2026\n'), Buffer.from(m.toString('latin1').replace(/\r\n/g, '\n').replace(/^(>*From )/gm, '>$1'), 'latin1'), Buffer.from('\n')]));
/** Claude, faked at the client: keeps every request. */
export const fakeClient = (answer) => { const c = { requests: [], messages: { create: async (req) => { c.requests.push(req); const text = typeof answer === 'function' ? answer() : answer; return { stop_reason: 'end_turn', content: [{ type: 'text', text: typeof text === 'string' ? text : JSON.stringify(text) }], usage: { input_tokens: 1000, output_tokens: 100 } }; } } }; return c; };
