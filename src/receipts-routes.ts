import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Principal } from './auth.js';
import type { Audit } from './audit.js';
import {
  ReceiptError, Receipts, canonChain, headerFor, householdView, last4, scrubRaw, sha256, sureDuplicateNote, toCents,
  type LineIn, type LineKind, type Receipt, type ReceiptDraft, type ReceiptSource,
} from './receipts.js';
import { LimitReached, type LlmSpend } from './llm-spend.js';
import { extractReceipt, normDate, type ReceiptLlm } from './receipts-extract.js';
import type { Doc, Intake, MailResult } from './receipts-intake.js';

const UPLOAD_MAX = 20 * 1024 * 1024;
const FILE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif', 'image/gif', 'application/pdf', 'application/octet-stream'];

/** A bank transaction as Money knows it (Sure). */
export interface SureTxn {
  id: string; date: string; amount_cents: number; signed_amount_cents: number;
  name: string; classification: string; merchant?: { name?: string } | null;
  account?: { name?: string } | null;
}

/** A file's kind from its first bytes (the Content-Type of a phone upload is often octet-stream). */
export function sniff(buf: Buffer): { kind: 'pdf' | 'image'; ext: string } | null {
  if (buf.subarray(0, 5).toString('latin1') === '%PDF-') return { kind: 'pdf', ext: 'pdf' };
  if (buf[0] === 0xff && buf[1] === 0xd8) return { kind: 'image', ext: 'jpg' };
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { kind: 'image', ext: 'png' };
  if (buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') return { kind: 'image', ext: 'webp' };
  if (buf.subarray(0, 3).toString('latin1') === 'GIF') return { kind: 'image', ext: 'gif' };
  if (buf.subarray(4, 8).toString('latin1') === 'ftyp' && /^(heic|heix|hevc|heim|heis|mif1|msf1)$/.test(buf.subarray(8, 12).toString('latin1'))) return { kind: 'image', ext: 'heic' };
  return null;
}

const MIME: Record<string, string> = { pdf: 'application/pdf', jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', heic: 'image/heic' };
const TEXT_MIME = 'text/plain; charset=utf-8';

/**
 * The Receipts API (docs/receipts.md). Everyone the Kitchen surface lets in
 * can add, review and confirm receipts (Devon and Vida both). The Money side
 * (budget categories, the card's last four, linking to a bank transaction,
 * receipts marked "finance only", the month summary) needs the finance
 * surface, checked exactly as the Money tab checks it.
 */
export function registerReceiptRoutes(app: FastifyInstance, deps: {
  receipts: Receipts;
  /** Saved emails and the Amazon export; without it those routes do not exist. */
  intake?: Intake;
  audit: Audit;
  /** The Kitchen surface (404 when closed). */
  surfaceAllowed: (role: string) => boolean;
  /** Whether this person may see the Money side at all (no step-up prompt; just a yes/no for redaction). */
  financeView: (p: Principal) => boolean;
  /** The Money gate for finance-only routes: the principal, or null after it has replied (404 / step_up_required). */
  financeGate: (req: FastifyRequest, reply: FastifyReply) => Principal | null;
  llm: () => ReceiptLlm | null;
  model: string;
  /** What Claude costs and its limits; who may see and change them. */
  spend?: LlmSpend;
  budgetAdmin?: (p: Principal) => boolean;
  /** Sure's transactions in a date range (both ends inclusive), or null when Money is not configured. */
  sureTxns: ((range: { start: string; end: string }) => Promise<SureTxn[]>) | null;
  /** Sure's category names for the budget picker, or null when Money is not configured. */
  sureCategories?: (() => Promise<string[]>) | null;
}): void {
  const { receipts, audit } = deps;
  const who = (req: FastifyRequest) => (req as any).principal as Principal;
  const notFound = (reply: FastifyReply) => reply.code(404).send({ error: 'not_found' });
  const log = (p: Principal, method: string, target: string, params?: Record<string, unknown>) => audit.log({
    user: p.user, role: p.role, device: p.device, source: 'ui', method, target, params, decision: 'allow', reason: 'receipts',
  });
  const idOf = (v: unknown) => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : null; };

  type Req = FastifyRequest & { body: any; params: any; query: any };
  const guard = <T>(fn: (req: Req, reply: FastifyReply, p: Principal, finance: boolean) => Promise<T>) =>
    async (req: FastifyRequest, reply: FastifyReply) => {
      const p = who(req);
      if (!p || !deps.surfaceAllowed(p.role)) return notFound(reply);
      try {
        return await fn(req as Req, reply, p, deps.financeView(p));
      } catch (e) {
        if (e instanceof ReceiptError) return reply.code(e.status).send({ error: e.message, ...e.extra });
        throw e;
      }
    };
  /** Finance-only: the Kitchen gate, then the Money gate (which replies itself on refusal). */
  const fguard = <T>(fn: (req: Req, reply: FastifyReply, p: Principal) => Promise<T>) =>
    guard(async (req, reply) => {
      const p = deps.financeGate(req, reply);
      if (!p) return reply;
      return fn(req, reply, p);
    });

  /** The receipt as this person may see it; null when it is hidden from them. */
  const view = (r: Receipt | null, finance: boolean): Receipt | null => {
    if (!r) return null;
    if (finance) return headerFor(r, true);
    return r.visibility === 'finance' ? null : householdView(r);
  };
  const load = (id: number | null, finance: boolean) => (id ? view(receipts.get(id), finance) : null);
  const out = (r: Receipt, finance: boolean, extra: Record<string, unknown> = {}) => ({ receipt: view(r, finance), finance, ...extra });

  /** Faults to show above the receipts; what is about bank links only to people with Money access. */
  const notices = (finance: boolean): string[] => {
    const shared = finance ? receipts.sureDuplicates() : [];
    const docs = deps.intake?.counts(finance);
    const limit = deps.spend?.notice('receipts') ?? (docs?.put_off ? deps.spend?.notice('email') ?? deps.spend?.notice('backfill') : null);
    return [
      limit, shared.length ? sureDuplicateNote(shared) : null,
      docs?.attention ? `${docs.attention} imported ${docs.attention === 1 ? 'document needs' : 'documents need'} attention (Kitchen, Receipts, Imports).` : null,
    ].filter((n): n is string => !!n);
  };

  /** The Claude limits and what is spent, for admins only. */
  const budget = (p: Principal) => (deps.spend && deps.budgetAdmin?.(p) ? { budget: deps.spend.caps() } : {});

  /* ------------------------------------------------------------- reading */

  /** Run an extractor over a stored receipt row; a failure is kept on the row, visibly. */
  const readInto = async (id: number, input: Parameters<typeof extractReceipt>[0], p: Principal, finance: boolean) => {
    try {
      const llm = deps.llm();
      const ex = await extractReceipt(input, llm && ((i) => llm(i, { receipt_id: id, user: p.user })), deps.model);
      // The chain's own number says it is a receipt casa has, though the file is another one.
      const twin = ex.external_id ? receipts.byExternal(ex.draft.chain, ex.external_id) : null;
      if (twin && twin.id !== id) {
        const reason = 'This receipt was already added: its own number is on another receipt.';
        receipts.fail(id, ex.extractor, reason);
        return { ok: false as const, status: 409, reason, finance, twin: twin.id };
      }
      const check = receipts.saveDraft(id, ex.draft, { extractor: ex.extractor, by: p.user, external_id: ex.external_id });
      return { ok: true as const, extractor: ex.extractor, check };
    } catch (e) {
      if (e instanceof LimitReached) {
        const reason = `Not read yet. ${e.message}`;
        receipts.putOff(id, reason);
        return { ok: false as const, status: 429, reason, finance };
      }
      const reason = e instanceof ReceiptError ? e.message : `Reading failed: ${String((e as Error)?.message ?? e).slice(0, 200)}`;
      receipts.fail(id, 'failed', reason);
      return { ok: false as const, status: e instanceof ReceiptError ? e.status : 500, reason, finance };
    }
  };

  /**
   * Keep the original (photo, PDF or pasted text) before anything is read, so
   * a refused or failed reading can be tried again. The same content again is
   * the same receipt: `added` when it was already read, otherwise its row is reused.
   */
  const keep = async (buf: Buffer, o: { source: ReceiptSource; ext: string; mime: string | null }, from: unknown, p: Principal, finance: boolean): Promise<{ id: number; added: boolean }> => {
    const sha = sha256(buf);
    const before = receipts.bySha(sha);
    if (before && !before.unread) return { id: before.id, added: true };
    const file = `${sha}.${o.ext}`;
    await writeFile(join(receipts.filesDir, file), buf, { mode: 0o600 });
    // Looked up again: the same content may have been added while the file was written.
    const dup = receipts.bySha(sha);
    if (dup) return { id: dup.id, added: !dup.unread };
    return {
      added: false,
      id: receipts.create({ source: o.source, extractor: 'pending', file, file_type: o.mime, file_sha256: sha, visibility: visibilityFor(from, finance), uploaded_by: p.user }),
    };
  };
  const alreadyAdded = (reply: FastifyReply, id: number, finance: boolean) => {
    const seen = load(id, finance);
    return reply.code(409).send({ error: seen ? `This receipt was already added (receipt ${id}).` : 'This receipt was already added.', receipt_id: seen ? id : null });
  };

  /** An upload that was not read: its row stays to be tried again, unless it turned out to be a receipt casa already has. */
  const unread = async (reply: FastifyReply, id: number, r: { status: number; reason: string; twin?: number }, finance: boolean) => {
    if (r.twin == null) return reply.code(r.status).send({ error: r.reason, receipt_id: id });
    const gone = receipts.delete(id);
    if (gone?.file) await unlink(join(receipts.filesDir, gone.file)).catch(() => {});
    return alreadyAdded(reply, r.twin, finance);
  };

  const visibilityFor = (from: unknown, finance: boolean): 'household' | 'finance' =>
    from === 'money' && finance ? 'finance' : 'household';

  app.register(async (sub) => {
    sub.addContentTypeParser(FILE_TYPES, { parseAs: 'buffer', bodyLimit: UPLOAD_MAX }, (_req, body, done) => done(null, body));

    sub.post('/api/v1/receipts', { bodyLimit: UPLOAD_MAX }, guard(async (req, reply, p, finance) => {
      const buf = req.body;
      if (!Buffer.isBuffer(buf) || !buf.length) return reply.code(400).send({ error: 'Send the receipt photo or PDF as the request body.' });
      const kind = sniff(buf);
      if (!kind) return reply.code(415).send({ error: 'That file is not a photo or a PDF casa can read (JPEG, PNG, WebP, HEIC or PDF).' });
      const { id, added } = await keep(buf, { source: kind.kind === 'pdf' ? 'pdf' : 'photo', ext: kind.ext, mime: MIME[kind.ext] ?? null }, req.query?.from, p, finance);
      if (added) return alreadyAdded(reply, id, finance);
      const r = await readInto(id, { kind: kind.kind, buf }, p, finance);
      log(p, 'POST /api/v1/receipts', String(id), { bytes: buf.length, kind: kind.kind, from: req.query?.from ?? null, ok: r.ok, extractor: r.ok ? r.extractor : null });
      if (!r.ok) return unread(reply, id, r, finance);
      return reply.code(201).send(out(receipts.get(id)!, finance, { check: r.check }));
    }));
  });

  app.post('/api/v1/receipts/text', guard(async (req, reply, p, finance) => {
    const pasted = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
    if (!pasted) return reply.code(400).send({ error: 'Paste the receipt text.' });
    if (pasted.length > 60_000) return reply.code(413).send({ error: 'That is too much text for one receipt.' });
    // Masked row by row: over the whole text a row of stars would swallow the item number on the next one.
    const text = pasted.split(/\r?\n/).map(scrubRaw).join('\n');
    const { id, added } = await keep(Buffer.from(text), { source: 'text', ext: 'txt', mime: TEXT_MIME }, req.body?.from, p, finance);
    if (added) return alreadyAdded(reply, id, finance);
    const r = await readInto(id, { kind: 'text', text }, p, finance);
    log(p, 'POST /api/v1/receipts/text', String(id), { chars: text.length, ok: r.ok });
    if (!r.ok) return unread(reply, id, r, finance);
    return reply.code(201).send(out(receipts.get(id)!, finance, { check: r.check }));
  }));

  /** A receipt typed in by hand: an empty draft to fill in. */
  app.post('/api/v1/receipts/manual', guard(async (req, reply, p, finance) => {
    const id = receipts.create({
      source: 'manual', extractor: 'manual', file: null, file_type: null, file_sha256: null,
      visibility: visibilityFor(req.body?.from, finance), uploaded_by: p.user,
    });
    log(p, 'POST /api/v1/receipts/manual', String(id));
    return reply.code(201).send(out(receipts.get(id)!, finance));
  }));

  app.post('/api/v1/receipts/:id/retry', guard(async (req, reply, p, finance) => {
    const id = idOf(req.params.id);
    const r = load(id, finance);
    if (!r) return notFound(reply);
    if (r.status === 'confirmed') return reply.code(409).send({ error: 'This receipt is confirmed. Reopen it first.' });
    if (!r.file) return reply.code(409).send({ error: 'There is no stored file to read again.' });
    let buf: Buffer;
    try { buf = await readFile(join(receipts.filesDir, r.file)); } catch { return reply.code(410).send({ error: 'The original file is missing from the server.' }); }
    const kind = r.file_type === TEXT_MIME ? 'text' : sniff(buf)?.kind;
    if (!kind) return reply.code(415).send({ error: 'The stored file is not a photo or a PDF.' });
    const res = await readInto(r.id, kind === 'text' ? { kind, text: buf.toString('utf8') } : { kind, buf }, p, finance);
    log(p, 'POST /api/v1/receipts/:id/retry', String(r.id), { ok: res.ok });
    if (!res.ok) return reply.code(res.status).send({ error: res.reason, receipt_id: r.id });
    return out(receipts.get(r.id)!, finance, { check: res.check });
  }));

  /* ------------------------------------------------------------- imports */

  if (deps.intake) {
    const intake = deps.intake;
    /** One audit row per email: where it came from and what became of it, never its subject or text. */
    const logMail = (p: Principal, method: string, m: MailResult) => audit.log({
      user: p.user, role: p.role, device: p.device, source: 'ui', method, target: m.document_id == null ? null : String(m.document_id),
      params: { domain: m.domain, bytes: m.bytes, dkim: m.dkim, outcome: m.outcome, event: m.event, receipt_id: m.receipt_id },
      decision: m.outcome === 'ignored' || m.dkim === 'fail' ? 'deny' : 'allow', reason: m.reason ?? 'receipts',
    });
    const mailView = ({ domain: _d, dkim: _k, bytes: _b, visibility, ...m }: MailResult, finance: boolean) =>
      (visibility === 'finance' && !finance ? { ...m, document_id: null, receipt_id: null, event: null, reason: 'It is about an order kept under Money.' } : m);
    const docView = (d: Doc) => ({
      id: d.id, kind: d.kind, chain: d.chain, received_at: d.received_at, status: d.status, reason: d.error, visibility: d.visibility,
      kept: !!d.file, can_retry: d.kind === 'email' && !!d.file && (d.status === 'needs_review' || d.status === 'error'),
    });
    /** The document as this person may see it, like the list. */
    const loadDoc = (v: unknown, finance: boolean): Doc | null => {
      const id = idOf(v);
      const d = id ? intake.doc(id) : null;
      return d && (finance || (d.visibility === 'household' && d.status !== 'quarantined')) ? d : null;
    };

    app.register(async (sub) => {
      sub.addContentTypeParser(['message/rfc822', 'application/mbox', 'application/octet-stream'], { parseAs: 'buffer', bodyLimit: UPLOAD_MAX }, (_req, body, done) => done(null, body));
      sub.post('/api/v1/receipts/email', { bodyLimit: UPLOAD_MAX }, guard(async (req, reply, p, finance) => {
        const buf = req.body;
        if (!Buffer.isBuffer(buf) || !buf.length) return reply.code(400).send({ error: 'Send the saved email (.eml or .mbox) as the request body.' });
        const all = await intake.email(buf, { user: p.user, visibility: visibilityFor(req.query?.from, finance) });
        for (const m of all) logMail(p, 'POST /api/v1/receipts/email', m);
        const n = (o: MailResult['outcome']) => all.filter((m) => m.outcome === o).length;
        return { counts: { total: all.length, imported: n('imported'), present: n('present'), ignored: n('ignored'), failed: n('failed') }, messages: all.map((m) => mailView(m, finance)) };
      }));
    });

    app.register(async (sub) => {
      sub.addContentTypeParser(['text/csv', 'application/octet-stream'], { parseAs: 'buffer', bodyLimit: UPLOAD_MAX }, (_req, body, done) => done(null, body));
      sub.post('/api/v1/receipts/import/amazon', { bodyLimit: UPLOAD_MAX }, fguard(async (req, reply, p) => {
        const buf = req.body;
        if (!Buffer.isBuffer(buf) || !buf.length) return reply.code(400).send({ error: 'Send the Amazon order history file (CSV) as the request body.' });
        const dry = req.query?.dry_run === '1' || req.query?.dry_run === 'true';
        const r = intake.csv(buf, { user: p.user, dry });
        log(p, 'POST /api/v1/receipts/import/amazon', 'Amazon', { bytes: buf.length, dry_run: dry, rows: r.rows, receipts: r.receipts });
        return r;
      }));
    });

    app.get('/api/v1/receipts/documents', guard(async (_req, _reply, _p, finance) => ({ documents: intake.documents(finance).map(docView), total: intake.counts(finance).total })));

    app.post('/api/v1/receipts/documents/:id/retry', guard(async (req, reply, p, finance) => {
      const d = loadDoc(req.params.id, finance);
      if (!d) return notFound(reply);
      const m = await intake.retry(d.id, p.user);
      logMail(p, 'POST /api/v1/receipts/documents/:id/retry', m);
      return { message: mailView(m, finance), document: docView(intake.doc(d.id)!) };
    }));

    app.delete('/api/v1/receipts/documents/:id', guard(async (req, reply, p, finance) => {
      const d = loadDoc(req.params.id, finance);
      if (!d || !(await intake.delete(d.id))) return notFound(reply);
      log(p, 'DELETE /api/v1/receipts/documents/:id', String(d.id), { kind: d.kind, chain: d.chain });
      return { ok: true };
    }));
  }

  /* ------------------------------------------------------------- viewing */

  app.get('/api/v1/receipts', guard(async (req, _reply, p, finance) => {
    const month = typeof req.query?.m === 'string' && /^\d{4}-\d{2}$/.test(req.query.m) ? req.query.m : null;
    const list = receipts.list({ finance, month, limit: Number(req.query?.limit) || 100 })
      .map((r) => headerFor(r, finance));
    return { receipts: list, finance, reader: deps.llm() ? 'claude' : 'parser-only', notices: notices(finance), ...budget(p) };
  }));

  /** An admin changes a spending limit: {scope, period, cap: "0.50"} in dollars. */
  app.put('/api/v1/receipts/budget', guard(async (req, reply, p, finance) => {
    if (!deps.spend || !deps.budgetAdmin?.(p)) return notFound(reply);
    const { scope, period, cap } = req.body ?? {};
    const m = /^\s*\$?\s*(\d{1,4}(?:\.\d{1,2})?)\s*$/.exec(String(cap ?? ''));
    if (!m) return reply.code(400).send({ error: 'Give the limit in dollars, like 0.50.' });
    try { deps.spend.setCap(String(scope), String(period), Math.round(Number(m[1]) * 100) * 10_000, p.user); } catch (e) {
      if (e instanceof RangeError) return reply.code(400).send({ error: e.message });
      throw e;
    }
    log(p, 'PUT /api/v1/receipts/budget', `${scope}/${period}`, { cap: m[1] });
    return { notices: notices(finance), ...budget(p) };
  }));

  app.get('/api/v1/receipts/prices', guard(async (req, _reply, _p, finance) => {
    const q = req.query ?? {};
    return {
      prices: receipts.paidPrices({
        code: typeof q.code === 'string' ? q.code.slice(0, 40) : null,
        text: typeof q.q === 'string' && q.q.trim() ? q.q.trim().slice(0, 80) : null,
        item_id: idOf(q.item_id), product_id: idOf(q.product_id), finance,
        limit: Number(q.limit) || 100,
      }),
    };
  }));

  app.get('/api/v1/receipts/:id', guard(async (req, reply, _p, finance) => {
    const r = load(idOf(req.params.id), finance);
    return r ? out(r, finance) : notFound(reply);
  }));

  app.get('/api/v1/receipts/:id/file', guard(async (req, reply, _p, finance) => {
    const r = load(idOf(req.params.id), finance);
    if (!r || !r.file) return notFound(reply);
    let buf: Buffer;
    try { buf = await readFile(join(receipts.filesDir, r.file)); } catch { return reply.code(410).send({ error: 'The original file is missing from the server.' }); }
    return reply.header('Content-Type', r.file_type ?? 'application/octet-stream')
      .header('Cache-Control', 'private, max-age=86400')
      .header('X-Content-Type-Options', 'nosniff')
      .header('Content-Disposition', `inline; filename="receipt-${r.id}.${r.file.split('.').pop()}"`)
      .send(buf);
  }));

  /* ------------------------------------------------------------- editing */

  app.put('/api/v1/receipts/:id', guard(async (req, reply, p, finance) => {
    const id = idOf(req.params.id);
    const cur = id ? receipts.get(id) : null;
    if (!cur || !view(cur, finance)) return notFound(reply);
    if (cur.status === 'confirmed') return reply.code(409).send({ error: 'This receipt is confirmed. Reopen it to edit.' });
    const draft = draftFromBody(req.body ?? {}, cur, finance);
    if (cur.external_id != null && canonChain(draft.chain) !== cur.chain) return reply.code(409).send({ error: `The chain cannot be changed on this receipt: it was imported with ${cur.chain ?? 'the store'}'s own receipt number. Change the store name instead.` });
    const check = receipts.saveDraft(cur.id, draft, { by: p.user, keepFinanceFrom: finance ? null : cur });
    if (finance && (req.body?.visibility === 'finance' || req.body?.visibility === 'household')) receipts.setVisibility(cur.id, req.body.visibility);
    log(p, 'PUT /api/v1/receipts/:id', String(cur.id), { lines: draft.lines.length, ok: check.ok });
    return out(receipts.get(cur.id)!, finance, { check });
  }));

  app.patch('/api/v1/receipts/:id/lines/:n', guard(async (req, reply, p, finance) => {
    const r = load(idOf(req.params.id), finance);
    const n = idOf(req.params.n);
    if (!r || !n) return notFound(reply);
    const b = req.body ?? {};
    const patch: { item_id?: number | null; product_id?: number | null; budget_category?: string | null } = {};
    if ('item_id' in b) patch.item_id = b.item_id == null ? null : idOf(b.item_id);
    if ('product_id' in b) patch.product_id = b.product_id == null ? null : idOf(b.product_id);
    if ('budget_category' in b) {
      if (!finance) return reply.code(403).send({ error: 'Budget categories are part of Money.' });
      patch.budget_category = typeof b.budget_category === 'string' && b.budget_category.trim() ? b.budget_category.trim().slice(0, 80) : null;
    }
    const line = receipts.setLine(r.id, n, patch, p.user);
    if (!line) return notFound(reply);
    log(p, 'PATCH /api/v1/receipts/:id/lines/:n', `${r.id}/${n}`, patch);
    return out(receipts.get(r.id)!, finance);
  }));

  app.post('/api/v1/receipts/:id/confirm', guard(async (req, reply, p, finance) => {
    const r = load(idOf(req.params.id), finance);
    if (!r) return notFound(reply);
    const done = receipts.confirm(r.id, p.user);
    log(p, 'POST /api/v1/receipts/:id/confirm', String(r.id), { total_cents: done.receipt.total_cents, prices: done.prices.written });
    return out(done.receipt, finance, { prices: done.prices });
  }));

  app.post('/api/v1/receipts/:id/reopen', guard(async (req, reply, p, finance) => {
    const r = load(idOf(req.params.id), finance);
    if (!r) return notFound(reply);
    const again = receipts.reopen(r.id);
    log(p, 'POST /api/v1/receipts/:id/reopen', String(r.id));
    return out(again, finance);
  }));

  app.delete('/api/v1/receipts/:id', guard(async (req, reply, p, finance) => {
    const r = load(idOf(req.params.id), finance);
    if (!r) return notFound(reply);
    if (r.sure_txn_id && !finance) return reply.code(403).send({ error: 'This receipt is linked to a bank transaction in Money; only someone with Money access can delete it.' });
    receipts.delete(r.id);
    log(p, 'DELETE /api/v1/receipts/:id', String(r.id), { merchant: r.merchant, total_cents: r.total_cents });
    return { ok: true };
  }));

  /* --------------------------------------------------------------- Money */

  app.get('/api/v1/receipts/money/summary', fguard(async (req, reply) => {
    const m = typeof req.query?.m === 'string' && /^\d{4}-\d{2}$/.test(req.query.m) ? req.query.m : new Date().toISOString().slice(0, 7);
    return { summary: receipts.monthSummary(m), receipts: receipts.list({ finance: true, month: m, limit: 200 }).map((r) => headerFor(r, true)), notices: notices(true) };
  }));

  app.get('/api/v1/receipts/money/categories', fguard(async (_req, reply) => {
    if (!deps.sureCategories) return { categories: [], error: 'Money (Sure) is not configured on this server.' };
    try { return { categories: await deps.sureCategories() }; } catch (e) {
      return reply.code(502).send({ error: `Could not load Money's categories: ${String((e as Error)?.message ?? e).slice(0, 200)}` });
    }
  }));

  /**
   * Bank transactions this receipt could be: money out of exactly the
   * receipt's total (money in, when the receipt gives money back), from the day before to four days after the purchase
   * (cards post late). Best first: closest date, then a merchant name match.
   */
  const candidates = async (r: Receipt): Promise<(SureTxn & { days: number; linked_to: number | null })[]> => {
    if (!deps.sureTxns) throw new ReceiptError(503, 'Money (Sure) is not configured on this server.');
    if (r.total_cents == null || !r.purchased_at) throw new ReceiptError(409, 'The receipt needs a date and a total before it can be matched to a bank transaction.');
    const day = r.purchased_at.slice(0, 10);
    const shift = (d: string, n: number) => { const t = new Date(`${d}T12:00:00Z`); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };
    let txns: SureTxn[];
    try { txns = await deps.sureTxns({ start: shift(day, -1), end: shift(day, 4) }); } catch (e) {
      throw new ReceiptError(502, `Could not load bank transactions from Money: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
    }
    const linked = receipts.linkedTxnIds();
    const words = (r.chain ?? r.merchant ?? '').toLowerCase().split(/\W+/).filter((w) => w.length > 2);
    return txns
      .filter((t) => (t.classification === 'income') === (r.total_cents! < 0) && Math.abs(t.signed_amount_cents ?? t.amount_cents) === Math.abs(r.total_cents!))
      .map((t) => ({ ...t, days: Math.round((Date.parse(`${t.date}T12:00:00Z`) - Date.parse(`${day}T12:00:00Z`)) / 86_400_000), linked_to: linked.get(t.id) ?? null }))
      .filter((t) => t.linked_to == null || t.linked_to === r.id)
      .sort((a, b) => {
        const ma = words.some((w) => `${a.name} ${a.merchant?.name ?? ''}`.toLowerCase().includes(w)) ? 0 : 1;
        const mb = words.some((w) => `${b.name} ${b.merchant?.name ?? ''}`.toLowerCase().includes(w)) ? 0 : 1;
        return Math.abs(a.days) - Math.abs(b.days) || ma - mb;
      });
  };

  app.get('/api/v1/receipts/:id/sure-candidates', fguard(async (req, reply) => {
    const r = load(idOf(req.params.id), true);
    if (!r) return notFound(reply);
    const c = await candidates(r);
    return { candidates: c.map((t) => ({ id: t.id, date: t.date, amount_cents: Math.abs(t.signed_amount_cents ?? t.amount_cents), name: t.merchant?.name || t.name, account: t.account?.name ?? null, days: t.days })) };
  }));

  app.post('/api/v1/receipts/:id/link-sure', fguard(async (req, reply, p) => {
    const r = load(idOf(req.params.id), true);
    if (!r) return notFound(reply);
    const txnId = req.body?.txn_id;
    if (txnId == null) {
      const done = receipts.linkSure(r.id, null, p.user);
      log(p, 'POST /api/v1/receipts/:id/link-sure', String(r.id), { txn: null });
      return out(done, true);
    }
    if (typeof txnId !== 'string' || !txnId) return reply.code(400).send({ error: 'txn_id must be a transaction id or null.' });
    // Only a transaction that really matches (amount and dates, checked now against Sure) can be linked.
    const t = (await candidates(r)).find((c) => c.id === txnId);
    if (!t) return reply.code(409).send({ error: 'That bank transaction does not match this receipt (amount or date), or is linked to another receipt.' });
    const done = receipts.linkSure(r.id, { id: t.id, date: t.date, amount_cents: Math.abs(t.signed_amount_cents ?? t.amount_cents), name: t.merchant?.name || t.name }, p.user);
    log(p, 'POST /api/v1/receipts/:id/link-sure', String(r.id), { txn: t.id });
    return out(done, true);
  }));
}

/**
 * A person's edit → a draft. Amounts come in as cents (integers) or as
 * printed strings ("12.99"); anything unreadable is a 400 naming the line,
 * never a silent zero.
 */
export function draftFromBody(b: Record<string, any>, cur: Receipt, finance: boolean): ReceiptDraft {
  const cents = (v: unknown, what: string, required = false): number | null => {
    if (v === null || v === undefined || v === '') {
      if (required) throw new ReceiptError(400, `${what} needs an amount.`);
      return null;
    }
    const c = typeof v === 'number' && Number.isInteger(v) ? v : toCents(String(v));
    if (c == null) throw new ReceiptError(400, `${what}: "${String(v).slice(0, 20)}" is not an amount.`);
    return c;
  };
  const text = (v: unknown, max: number) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
  const has = (k: string) => Object.prototype.hasOwnProperty.call(b, k);
  const pick = <T>(k: string, f: (v: unknown) => T, keep: T): T => (has(k) ? f(b[k]) : keep);
  const rawLines: Record<string, any>[] = Array.isArray(b.lines) ? b.lines.slice(0, 400) : cur.lines;
  const lines: LineIn[] = rawLines.map((l, i) => {
    const kind: LineKind = l.kind === 'discount' || l.kind === 'fee' || l.kind === 'refund' ? l.kind : 'item';
    const label = `Line ${i + 1}`;
    const qty = l.qty === null || l.qty === undefined || l.qty === '' ? null : Number(l.qty);
    if (qty !== null && (!Number.isFinite(qty) || qty <= 0)) throw new ReceiptError(400, `${label}: the quantity must be a positive number.`);
    const description = text(l.description, 200);
    return {
      id: Number.isInteger(l.id) ? l.id : null, // only honoured when it is a line of this receipt
      raw: text(l.raw, 500) ?? description ?? '',
      kind,
      item_code: text(l.item_code, 40), code_kind: text(l.code_kind, 20) ?? (text(l.item_code, 40) ? (/costco/i.test(cur.chain ?? b.chain ?? '') ? 'costco_item' : 'store_sku') : null),
      description,
      qty, qty_unit: text(l.qty_unit, 10),
      unit_price_cents: cents(l.unit_price_cents ?? l.unit_price, `${label} unit price`),
      line_cents: cents(l.line_cents ?? l.amount, label, true)!,
      applies_to: l.applies_to == null || l.applies_to === '' ? null : Number(l.applies_to),
      taxable: typeof l.taxable === 'boolean' ? l.taxable : null,
      budget_category: finance ? text(l.budget_category, 80) : null,
      item_id: l.item_id == null ? null : Number(l.item_id) || null,
      product_id: l.product_id == null ? null : Number(l.product_id) || null,
      match_how: text(l.match_how, 20), match_confidence: typeof l.match_confidence === 'number' ? l.match_confidence : null,
    };
  });
  const date = pick('purchased_at', (v) => {
    if (v == null || v === '') return null;
    const s = String(v);
    const d = normDate(s);
    if (!d) throw new ReceiptError(400, `"${s.slice(0, 20)}" is not a date (YYYY-MM-DD).`);
    const t = /T(\d{2}:\d{2})/.exec(s);
    return t ? `${d}T${t[1]}` : d;
  }, cur.purchased_at);
  return {
    chain: pick('chain', (v) => text(v, 80), cur.chain),
    merchant: pick('merchant', (v) => text(v, 120), cur.merchant),
    store_number: pick('store_number', (v) => text(v, 20), cur.store_number),
    location: pick('location', (v) => text(v, 200), cur.location),
    purchased_at: date,
    subtotal_cents: pick('subtotal_cents', (v) => cents(v, 'Subtotal'), cur.subtotal_cents),
    tax_cents: pick('tax_cents', (v) => cents(v, 'Tax'), cur.tax_cents),
    total_cents: pick('total_cents', (v) => cents(v, 'Total'), cur.total_cents),
    currency: cur.currency,
    // A person without Money access never sees these, so their edit keeps what is stored.
    payment_last4: finance && has('payment_last4') ? last4(b.payment_last4) : cur.payment_last4,
    payment_method: finance && has('payment_method') ? text(b.payment_method, 40) : cur.payment_method,
    items_sold: pick('items_sold', (v) => (v == null || v === '' ? null : Number.isInteger(Number(v)) ? Number(v) : null), cur.items_sold),
    lines,
    warnings: cur.warnings,
  };
}
