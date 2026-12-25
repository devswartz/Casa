/**
 * Bringing in what the shops already sent (docs/receipts.md "Imports"): saved
 * emails (.eml, .mbox) and the Amazon order export. Everything becomes a DRAFT
 * receipt through Receipts.create() and saveDraft(); no number is adjusted and
 * nothing counts until a person confirms it.
 *
 * - Every row or message ends as imported, already present, ignored or failed,
 *   with the reason, and the counts add up.
 * - An order confirmation is an estimate: an event on the order, never a receipt.
 * - The same thing twice, in any order, leaves the same rows (order_events.idem_key,
 *   receipts.external_id).
 */
import { existsSync, mkdirSync } from 'node:fs';
import { readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { LimitReached } from './llm-spend.js';
import type { DkimVerifier } from './dkim.js';
import { MimeError, decodeWords, headerOf, htmlToText, looksMbox, parseBody, parseHeaders, senderOf, splitHead, splitMbox, type Header, type MailBody } from './mime.js';
import { ReceiptError, checkReceipt, sha256, toCents, type LineIn, type Receipt, type ReceiptDraft, type Receipts } from './receipts.js';
import { chicagoDay, readAmazon } from './receipts-amazon.js';
import { EVENT_KINDS, draftFromModel, type EventKind, type ReceiptLlm } from './receipts-extract.js';
import { REDACTION, redact } from './receipts-redact.js';

/** Whose email casa reads: these domains and what is under them. Anything else is not stored at all. */
const SENDERS: Record<string, string> = { 'amazon.com': 'Amazon', 'walmart.com': 'Walmart', 'costco.com': 'Costco', 'kroger.com': 'Kroger', 'picknsave.com': 'Kroger' };
/** How long an email itself is kept, in days (its hash and what was read from it stay). */
const KEEP_DAYS = 30, KEEP_QUARANTINE_DAYS = 14;
/** One upload reads emails for this long; sending the same file again goes on where it stopped. */
const UPLOAD_MS = 75_000;

const FINAL = new Set<EventKind>(['receipt', 'delivered', 'picked_up', 'charged']);
/** Which evidence wins on the same event: 2 a receipt, 3 an email about money, 4 the rest. */
const precedenceOf = (k: EventKind) => (k === 'receipt' ? 2 : FINAL.has(k) || k === 'refunded' ? 3 : 4);

type Visibility = 'household' | 'finance';
export type Outcome = 'imported' | 'present' | 'ignored' | 'failed';

export interface MailResult {
  n: number;
  outcome: Outcome;
  reason: string | null;
  document_id: number | null;
  receipt_id: number | null;
  event: EventKind | null;
  /** Who may see the details. */
  visibility: Visibility;
  /** For the audit log. */
  domain: string | null; dkim: string | null; bytes: number;
}

export interface Doc {
  id: number; kind: string; sha256: string; message_id: string | null; chain: string | null; sender_domain: string | null; dkim: string | null;
  received_at: string; file: string | null; purge_after: string | null; status: string; parser: string | null; error: string | null;
  visibility: Visibility; uploaded_by: string | null;
}

/** What one email says, however it was read. `ref`: the shop's own id of the shipment, charge or refund. */
export interface MailReading { kind: EventKind | null; draft: ReceiptDraft; ref?: string | null }
export interface Mail { subject: string; text: string; html: string | null; /** Day in Chicago. */ day: string }
/** A parser for one kind of email of one chain, written from real samples. null: not mine. */
export interface MailTemplate { id: string; chain: string; read: (mail: Mail) => MailReading | null }

export interface CsvResult {
  dry_run: boolean;
  rows: { total: number; imported: number; present: number; cancelled: number; pending: number; failed: number };
  receipts: { new: number; present: number; needs_review: number };
  present: { receipt_id: number; note: string }[];
  failed_rows: { row: number; order_id: string | null; reason: string }[];
  notes: string[];
}

const usd = (c: number) => `$${(c / 100).toFixed(2)}`;
const blank = { item_code: null, code_kind: null, qty: null, qty_unit: null, unit_price_cents: null, applies_to: null, taxable: null } as const;

export class Intake {
  private readonly dir: string;
  private readonly busy = new Set<number>();
  private readonly clock: () => number;

  constructor(private o: {
    receipts: Receipts; llm: () => ReceiptLlm | null; /** Only labels the extractor. */ model: string;
    dkim: DkimVerifier; templates?: MailTemplate[]; clock?: () => number;
  }) {
    this.dir = join(o.receipts.filesDir, 'mail');
    this.clock = o.clock ?? Date.now;
  }

  private get db() { return this.o.receipts.db; }
  private now() { return new Date(this.clock()).toISOString(); }
  private later(days: number) { return new Date(this.clock() + days * 86_400_000).toISOString(); }

  /* ------------------------------------------------- Amazon order export */

  /** Always all or nothing; a dry run is the same work, taken back at the end. The file itself is not kept. */
  csv(buf: Buffer, by: { user: string; dry?: boolean }): CsvResult {
    const file = readAmazon(buf.toString('utf8'));
    const { receipts } = this.o;
    const res: CsvResult = {
      dry_run: !!by.dry,
      rows: { total: file.total, imported: 0, present: 0, cancelled: file.cancelled, pending: file.pending, failed: file.failed.length },
      receipts: { new: 0, present: 0, needs_review: 0 }, present: [], failed_rows: file.failed,
      notes: ['Refunds and returns are in a separate returns file, which casa does not import.'],
    };
    const undo = new Error('dry run');
    try {
      this.db.transaction(() => {
        const sha = sha256(buf);
        const status = file.failed.length ? 'needs_review' : 'parsed';
        const error = file.failed.length ? `${file.failed.length} row(s) could not be read.` : null;
        const doc = (this.db.prepare(`INSERT INTO source_documents (kind, intake, sha256, chain, received_at, status, parser, error, visibility, uploaded_by)
          VALUES ('csv', 'csv_import', ?, 'Amazon', ?, ?, 'import:amazon', ?, 'finance', ?)
          ON CONFLICT(sha256) DO UPDATE SET status = excluded.status, error = excluded.error RETURNING id`).get(sha, this.now(), status, error, by.user) as { id: number }).id;
        for (const g of file.groups) {
          const have = receipts.byExternal('Amazon', g.external_id);
          if (have) {
            res.receipts.present++;
            res.rows.present += g.rows.length;
            res.present.push({ receipt_id: have.id, note: have.total_cents === g.draft.total_cents ? 'already present' : this.differs(have, g.draft.total_cents) });
            continue;
          }
          const order = this.order('Amazon', g.order_id, 'finance');
          if (g.placed_at) this.db.prepare('UPDATE purchase_orders SET placed_at = COALESCE(placed_at, ?) WHERE id = ?').run(g.placed_at, order);
          const other = this.otherIntake(order, 'csv');
          if (other) g.draft.warnings.push(other);
          const id = receipts.create({ source: 'csv', extractor: 'import:amazon', file: null, file_type: null, file_sha256: null, visibility: 'finance', uploaded_by: by.user, chain: 'Amazon', external_id: g.external_id, document_id: doc, order_id: order });
          if (!receipts.saveDraft(id, g.draft, { by: by.user }).ok) res.receipts.needs_review++;
          res.receipts.new++;
          res.rows.imported += g.rows.length;
          this.fold(order);
        }
        if (by.dry) throw undo;
      }).immediate();
    } catch (e) { if (e !== undo) throw e; }
    return res;
  }

  private differs(have: Receipt, total: number | null): string {
    return `differs from receipt #${have.id}: ${total == null ? 'no total' : usd(total)} here, ${have.total_cents == null ? 'no total' : usd(have.total_cents)} there. Nothing was changed.`;
  }

  /** The export and the emails number a shipment differently, so the same purchase could come in by both. */
  private otherIntake(order: number, source: 'csv' | 'email'): string | null {
    const r = this.db.prepare("SELECT id FROM receipts WHERE order_id = ? AND source != ? AND COALESCE(total_cents, 0) >= 0 ORDER BY id LIMIT 1").get(order, source) as { id: number } | undefined;
    return r ? `Receipt #${r.id} is of the same order and came in another way: check that this is not the same purchase.` : null;
  }

  /* --------------------------------------------------------------- orders */

  private order(chain: string, orderNo: string, visibility: Visibility): number {
    this.db.prepare('INSERT INTO purchase_orders (chain, order_no, visibility) VALUES (?, ?, ?) ON CONFLICT(chain, order_no) DO NOTHING').run(chain, orderNo, visibility);
    return (this.db.prepare('SELECT id FROM purchase_orders WHERE chain = ? AND order_no = ?').get(chain, orderNo) as { id: number }).id;
  }

  /** The order's sums and state, from all its events every time, so it does not matter in which order they came in. */
  private fold(order: number): void {
    const events = this.db.prepare('SELECT kind, occurred_at, amount_cents FROM order_events WHERE order_id = ? ORDER BY occurred_at, precedence, id').all(order) as { kind: EventKind; occurred_at: string; amount_cents: number | null }[];
    const sum = (...kinds: EventKind[]) => { const a = events.filter((e) => kinds.includes(e.kind) && e.amount_cents != null); return a.length ? a.reduce((s, e) => s + e.amount_cents!, 0) : null; };
    // The same money can be told more than once (charged, then delivered): one kind of message is counted.
    const charged = sum('charged') ?? sum('receipt') ?? sum('delivered', 'picked_up');
    const refunded = sum('refunded');
    const estimate = events.filter((e) => (e.kind === 'placed' || e.kind === 'changed') && e.amount_cents != null).at(-1)?.amount_cents ?? null;
    const placed = events.find((e) => e.kind === 'placed')?.occurred_at ?? null;
    // What the export lists has shipped.
    let state = this.db.prepare("SELECT 1 FROM receipts WHERE order_id = ? AND source = 'csv'").get(order) ? 'fulfilled' : 'ordered';
    for (const e of events) { if (FINAL.has(e.kind)) state = 'fulfilled'; else if (e.kind === 'cancelled') state = 'cancelled'; }
    if (events.some((e) => e.kind === 'refunded')) state = refunded != null && charged != null && refunded >= charged ? 'refunded' : 'partially_refunded';
    this.db.prepare(`UPDATE purchase_orders SET estimate_cents = ?, charged_cents = ?, refunded_cents = ?, state = ?, placed_at = COALESCE(?, placed_at), folded_at = ? WHERE id = ?`)
      .run(estimate, charged, refunded, state, placed, this.now(), order);
  }

  /* --------------------------------------------------------------- emails */

  /** One saved email, or a mailbox file of them. */
  async email(buf: Buffer, by: { user: string; visibility: Visibility }): Promise<MailResult[]> {
    const many = looksMbox(buf);
    const until = Date.now() + UPLOAD_MS;
    const out: MailResult[] = [];
    for (const [i, raw] of (many ? splitMbox(buf) : [buf]).entries()) {
      out.push({ n: i + 1, ...(await this.message(raw, { ...by, area: many ? 'backfill' : 'email', late: Date.now() > until })) });
    }
    return out;
  }

  private async message(raw: Buffer, by: { user: string; visibility: Visibility; area: 'email' | 'backfill'; late: boolean }): Promise<Omit<MailResult, 'n'>> {
    const headers = parseHeaders(splitHead(raw).head);
    const domain = senderOf(headers)?.split('@')[1] ?? null;
    const chain = domain ? Object.entries(SENDERS).find(([d]) => domain === d || domain.endsWith(`.${d}`))?.[1] : undefined;
    const base = { document_id: null, receipt_id: null, event: null, visibility: by.visibility, domain, dkim: null, bytes: raw.length };
    if (!domain || !chain) return { ...base, outcome: 'ignored', reason: domain ? `${domain} is not a shop casa reads email from.` : 'It has no sender casa can read.' };
    const visibility: Visibility = chain === 'Amazon' ? 'finance' : by.visibility;

    const sha = sha256(raw);
    const messageId = headerOf(headers, 'message-id')?.slice(0, 500) || null;
    const same = () => this.db.prepare("SELECT * FROM source_documents WHERE sha256 = ? OR (message_id = ? AND kind = 'email') ORDER BY sha256 = ? DESC LIMIT 1").get(sha, messageId, sha) as Doc | undefined;
    const known = (d: Doc): Omit<MailResult, 'n'> | null => {
      if (d.status === 'needs_review' || d.status === 'error') return null; // tried again
      const at = { ...base, visibility: d.visibility, document_id: d.id, dkim: d.dkim };
      return d.status === 'quarantined' ? { ...at, outcome: 'failed', reason: d.error } : { ...at, outcome: 'present', reason: 'This email was already imported.', receipt_id: this.receiptOf(d.id) };
    };
    const before = same();
    const done = before && known(before);
    if (done) return done;
    if (by.late) return { ...base, visibility, outcome: 'failed', reason: 'Not read yet: there were too many emails for one go. Send the same file again to go on.' };

    const check = await this.o.dkim(raw, domain);
    const quarantined = check.result === 'fail';
    const file = `${sha}.eml`;
    if (!existsSync(this.dir)) mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    await writeFile(join(this.dir, file), raw, { mode: 0o600 });

    // Looked up again: the same email may have come in meanwhile. A forged copy never takes the place of the real one.
    let doc = same();
    if (doc && quarantined && doc.sha256 !== sha) doc = undefined;
    const again = doc && known(doc);
    if (again) { if (doc!.file !== file) await unlink(join(this.dir, file)).catch(() => {}); return again; }
    const dkim = { pass: 'pass', fail: 'fail', none: 'user_forwarded', gone: 'historic', dns_error: null }[check.result];
    const purge = this.later(quarantined ? KEEP_QUARANTINE_DAYS : KEEP_DAYS);
    let id: number;
    if (doc) {
      id = doc.id;
      this.db.prepare('UPDATE source_documents SET sha256 = ?, dkim = ?, file = ?, purge_after = ? WHERE id = ?').run(sha, dkim, file, purge, id);
      if (doc.file && doc.file !== file) await unlink(join(this.dir, doc.file)).catch(() => {});
    } else {
      id = Number(this.db.prepare(`INSERT INTO source_documents (kind, intake, sha256, message_id, chain, sender_domain, dkim, received_at, file, purge_after, status, visibility, uploaded_by)
        VALUES ('email', 'upload', ?, ?, ?, ?, ?, ?, ?, ?, 'stored', ?, ?)`).run(sha, quarantined ? null : messageId, chain, domain, dkim, this.now(), file, purge, visibility, by.user).lastInsertRowid);
    }
    const r = await this.read(id, raw, check, by);
    return { ...base, visibility: doc?.visibility ?? visibility, document_id: id, dkim: dkim ?? check.result, ...r };
  }

  /** Try a stored email again. A person asked for this one, so it counts as `email`, never as `backfill`. */
  async retry(id: number, user: string): Promise<MailResult> {
    const doc = this.doc(id);
    if (!doc) throw new ReceiptError(404, 'No such document.');
    if (doc.kind !== 'email') throw new ReceiptError(409, 'The file itself is not kept. Send it again; what was already imported stays as it is.');
    if (doc.status !== 'needs_review' && doc.status !== 'error') throw new ReceiptError(409, 'There is nothing to try again on this email.');
    const raw = doc.file ? await readFile(join(this.dir, doc.file)).catch(() => null) : null;
    if (!raw) throw new ReceiptError(410, 'The email itself is no longer kept. Send it again.');
    const check = await this.o.dkim(raw, doc.sender_domain ?? '');
    const dkim = { pass: 'pass', fail: 'fail', none: 'user_forwarded', gone: 'historic', dns_error: null }[check.result];
    this.db.prepare('UPDATE source_documents SET dkim = ? WHERE id = ?').run(dkim, id);
    const r = await this.read(id, raw, check, { user, area: 'email' });
    return { n: 1, visibility: doc.visibility, document_id: id, domain: doc.sender_domain, dkim: dkim ?? check.result, bytes: raw.length, ...r };
  }

  private finish(id: number, status: string, error: string | null, parser: string | null = null): void {
    this.db.prepare('UPDATE source_documents SET status = ?, error = ?, parser = COALESCE(?, parser) WHERE id = ?').run(status, error, parser, id);
  }

  private receiptOf(doc: number): number | null {
    return (this.db.prepare('SELECT id FROM receipts WHERE document_id = ? ORDER BY id LIMIT 1').get(doc) as { id: number } | undefined)?.id ?? null;
  }

  /** Read a stored email and write down what it says. Whatever goes wrong is kept on the document. */
  private async read(id: number, raw: Buffer, check: Awaited<ReturnType<DkimVerifier>>, by: { user: string; area: 'email' | 'backfill' }): Promise<Pick<MailResult, 'outcome' | 'reason' | 'receipt_id' | 'event'>> {
    const failed = (status: string, reason: string) => { this.finish(id, status, reason); return { outcome: 'failed' as const, reason, receipt_id: null, event: null }; };
    if (check.result === 'fail') return failed('quarantined', `The shop's signature on this email does not hold (${check.reason ?? 'wrong signature'}), so casa did not read it.`);
    if (check.result === 'dns_error') return failed('needs_review', `Not read yet: casa could not look up the shop's signature key (${check.reason ?? 'DNS error'}). Try again later.`);
    if (this.busy.has(id)) return { outcome: 'failed', reason: 'casa is reading this email already.', receipt_id: null, event: null };
    this.busy.add(id);
    try {
      const doc = this.doc(id)!;
      const { head, body } = splitHead(raw);
      const headers = parseHeaders(head);
      const m = this.mail(headers, parseBody(headers, body), doc.received_at);
      const orderNo = orderNumber(doc.chain!, m.subject, m.text);
      const { reading, parser, judged } = await this.understand(doc, m, orderNo, headers, by);
      if (doc.dkim === 'user_forwarded') reading.draft.warnings.push('This email carries no signature of the shop, so casa cannot tell whether it is really from them.');
      if (doc.dkim === 'historic') reading.draft.warnings.push("The shop's key for this old email is gone, so its signature could not be checked.");
      return this.db.transaction(() => this.record(doc, m, orderNo, reading, parser, judged, by.user)).immediate();
    } catch (e) {
      if (e instanceof LimitReached) return failed('needs_review', `Not read yet. ${e.message}`);
      if (e instanceof ReceiptError || e instanceof MimeError) return failed('error', e.message);
      return failed('error', `Reading failed: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
    } finally { this.busy.delete(id); }
  }

  private mail(headers: Header[], body: MailBody, received: string): Mail & { at: string; pdf: boolean } {
    const html = body.html ? htmlToText(body.html) : '';
    const amounts = (s: string) => s.match(/\d\.\d{2}\b/g)?.length ?? 0;
    // Many shops put only "open this in a browser" in the plain part.
    const text = body.text && amounts(body.text) >= amounts(html) ? body.text : html || body.text || '';
    const date = new Date(headerOf(headers, 'date') ?? '');
    const at = Number.isNaN(date.getTime()) ? new Date(received) : date;
    return {
      subject: decodeWords(headerOf(headers, 'subject') ?? ''), text, html: body.html, day: chicagoDay(at), at: at.toISOString(),
      pdf: body.attachments.some((a) => a.type === 'application/pdf' || /\.pdf$/i.test(a.name ?? '')),
    };
  }

  /** A template, else the order data the shop put in the email, else Claude on the redacted text. */
  private async understand(doc: Doc, m: Mail, orderNo: string | null, headers: Header[], by: { user: string; area: 'email' | 'backfill' }): Promise<{ reading: MailReading; parser: string; judged: boolean }> {
    for (const t of this.o.templates ?? []) {
      const r = t.chain === doc.chain ? t.read(m) : null;
      if (r) return { reading: r, parser: `email:${t.id}`, judged: false };
    }
    const own = m.html ? jsonLdOrder(m.html, m.text, orderNo) : null;
    const mine = own && { reading: own, parser: `email:${doc.chain!.toLowerCase()}-jsonld@1`, judged: false };
    if (mine && adds(mine.reading)) return mine;
    const llm = this.o.llm();
    try {
      if (!llm) throw new ReceiptError(503, 'Reading this email needs Claude, and no Anthropic key (ANTHROPIC_API_KEY) is set on the server.');
      const names = headers.filter((h) => h.name === 'to' || h.name === 'cc').flatMap((h) => [...decodeWords(h.value).matchAll(/(?:^|,)\s*"?([^"<>@,]+?)"?\s*</g)].map((x) => x[1]!));
      const text = redact(`Subject: ${m.subject}\nDate: ${m.day}\n\n${m.text}`.slice(0, 60_000), { orderNo, names });
      const answer = await llm({ kind: 'mail', text, redaction: REDACTION }, { document_id: doc.id, user: by.user, area: by.area }) as Record<string, unknown>;
      const said = answer?.is_receipt === false ? 'unknown' : answer?.event_kind;
      const draft = draftFromModel({ ...answer, is_receipt: true });
      return { reading: { kind: EVENT_KINDS.find((k) => k === said) ?? null, draft }, parser: `claude-email:${this.o.model}`, judged: true };
    } catch (e) {
      // The shop's own data that does not add up is still better than nothing, when Claude could not be asked.
      if (!mine || !(e instanceof LimitReached || (e instanceof ReceiptError && e.status === 503))) throw e;
      mine.reading.draft.warnings.push(`Read from the order data in the email only, and it does not add up, so check the lines. ${e.message}`);
      return mine;
    }
  }

  /** The event, the order and, when this email is the final word on the money, the draft receipt. */
  private record(doc: Doc, m: Mail & { at: string; pdf: boolean }, orderNo: string | null, reading: MailReading, parser: string, judged: boolean, user: string): Pick<MailResult, 'outcome' | 'reason' | 'receipt_id' | 'event'> {
    const chain = doc.chain!;
    const { kind } = reading;
    const draft: ReceiptDraft = { ...reading.draft, chain, merchant: reading.draft.merchant ?? chain, location: null, purchased_at: reading.draft.purchased_at ?? m.day, warnings: [...reading.draft.warnings] };
    const end = (outcome: Outcome, status: string, reason: string | null, receipt_id: number | null = null) => { this.finish(doc.id, status, reason, parser); return { outcome, reason, receipt_id, event: kind }; };
    const readPdf = 'This email has a PDF with it, which casa does not read from emails. Save the PDF and add it under Receipts.';
    if (!kind) return m.pdf ? end('failed', 'quarantined', readPdf) : end('failed', 'needs_review', 'casa could not tell what this email says about an order.');

    const total = draft.total_cents == null ? null : Math.abs(draft.total_cents);
    const ref = reading.ref ?? `${total ?? 'none'}-${draft.purchased_at!.slice(0, 10)}`;
    let order: number | null = null;
    if (orderNo) {
      order = this.order(chain, orderNo, doc.visibility);
      this.db.prepare(`INSERT INTO order_events (order_id, document_id, idem_key, kind, occurred_at, amount_cents, precedence, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(idem_key) DO UPDATE SET document_id = excluded.document_id, occurred_at = excluded.occurred_at, amount_cents = excluded.amount_cents, precedence = excluded.precedence, recorded_at = excluded.recorded_at
          WHERE excluded.precedence < order_events.precedence`)
        .run(order, doc.id, `${kind}:${chain}:${orderNo}:${ref}`, kind, m.at, total, precedenceOf(kind), this.now());
      this.fold(order);
    }

    const refund = kind === 'refunded';
    if (refund && total == null) return end('failed', 'needs_review', 'The email says money was given back but not how much.');
    const items = draft.lines.some((l) => l.kind === 'item' || (refund && l.kind === 'refund'));
    if (!refund && !(FINAL.has(kind) && items && total != null)) {
      if (m.pdf && FINAL.has(kind)) return end('failed', 'quarantined', readPdf);
      if (!order) return end('failed', 'needs_review', 'casa found no single order number in this email, so there is nothing to note it on.');
      return end('imported', 'parsed', FINAL.has(kind) ? 'Noted on the order. The email does not list items with a total, so no receipt was made.' : 'Noted on the order.');
    }
    if (refund) asRefund(draft, total!, m.text, order == null ? [] : this.boughtOn(order));
    if (judged && !refund) draft.warnings.push('Claude judged this a final receipt; check it is not only a confirmation.');
    if (!orderNo) draft.warnings.push('No single order number was found in the email, so casa cannot tell whether this purchase came in before.');
    const external = !orderNo ? null : refund ? `${orderNo}:refund:${ref}` : reading.ref ? `${orderNo}:${reading.ref}` : orderNo;
    const have = external ? this.o.receipts.byExternal(chain, external) : null;
    const mine = have?.id ?? this.receiptOf(doc.id);
    if (mine != null) {
      const differs = have && have.total_cents !== draft.total_cents ? this.differs(have, draft.total_cents) : null;
      return end('present', differs ? 'needs_review' : 'parsed', differs ?? 'This purchase is already on a receipt.', mine);
    }
    const other = order != null && !refund ? this.otherIntake(order, 'email') : null;
    if (other) draft.warnings.push(other);
    const id = this.o.receipts.create({ source: 'email', extractor: parser, file: null, file_type: null, file_sha256: null, visibility: doc.visibility, uploaded_by: user, chain, external_id: external, document_id: doc.id, order_id: order });
    const check = this.o.receipts.saveDraft(id, draft, { by: user });
    return end('imported', 'parsed', check.ok ? null : 'The receipt does not add up; it needs review.', id);
  }

  private boughtOn(order: number): { id: number; item_code: string | null; description: string | null }[] {
    return this.db.prepare(`SELECT l.id, l.item_code, l.description FROM receipt_lines l JOIN receipts r ON r.id = l.receipt_id WHERE r.order_id = ? AND l.kind = 'item'`).all(order) as any[];
  }

  /* ------------------------------------------------------------ documents */

  doc(id: number): Doc | null { return (this.db.prepare('SELECT * FROM source_documents WHERE id = ?').get(id) as Doc | undefined) ?? null; }

  /** Newest first. Without Money: the household's own, and nothing held back. */
  documents(finance: boolean, limit = 200): Doc[] {
    return this.db.prepare(`SELECT * FROM source_documents ${finance ? '' : "WHERE visibility = 'household' AND status != 'quarantined'"} ORDER BY id DESC LIMIT ?`).all(limit) as Doc[];
  }

  counts(finance: boolean): { total: number; attention: number; put_off: number } {
    return this.db.prepare(`SELECT count(*) AS total, count(*) FILTER (WHERE status IN ('needs_review', 'quarantined', 'error')) AS attention,
        count(*) FILTER (WHERE status = 'needs_review' AND error LIKE 'Not read yet. %') AS put_off
      FROM source_documents ${finance ? '' : "WHERE visibility = 'household' AND status != 'quarantined'"}`).get() as any;
  }

  /** Forget a document. The receipts and events that came from it stay. */
  async delete(id: number): Promise<boolean> {
    const doc = this.doc(id);
    if (!doc) return false;
    if (this.busy.has(id)) throw new ReceiptError(409, 'casa is reading this email. Try again in a moment.');
    this.db.transaction(() => {
      this.db.prepare('UPDATE order_events SET document_id = NULL WHERE document_id = ?').run(id);
      this.db.prepare('UPDATE receipts SET document_id = NULL WHERE document_id = ?').run(id);
      this.db.prepare('DELETE FROM source_documents WHERE id = ?').run(id);
    })();
    if (doc.file) await unlink(join(this.dir, doc.file)).catch(() => {});
    return true;
  }

  /** Remove emails past their date; the hash stays, so the same one again is still "already imported". */
  async purge(): Promise<number> {
    const due = this.db.prepare('SELECT id, file FROM source_documents WHERE file IS NOT NULL AND purge_after < ?').all(this.now()) as { id: number; file: string }[];
    let n = 0;
    for (const d of due) {
      try { await unlink(join(this.dir, d.file)); } catch (e) {
        // Still there: keep pointing at it, say so, and try again tomorrow.
        if ((e as { code?: string }).code !== 'ENOENT') { console.error(`[receipts] could not remove the email of document ${d.id}: ${(e as Error).message}`); continue; }
      }
      this.db.prepare('UPDATE source_documents SET file = NULL WHERE id = ?').run(d.id);
      n++;
    }
    return n;
  }
}

/* ------------------------------------------------------- reading an email */

const ORDER_NO: Record<string, RegExp> = {
  Amazon: /(?<![\w-])(?:\d{3}|D\d{2})-\d{7}-\d{7}(?![\w-])/g,
  Walmart: /(?<![\w-])\d{7}-\d{8}(?![\w-])/g,
};
const ANY_ORDER_NO = /\border\s*(?:number|no\.?|id|#)?\s*[:#]?\s*#?\s*((?=[\w-]*\d{5})[A-Z0-9][\w-]{6,29})(?![\w-])/gi;

/** The one order this email is about, from its own words; null when there is none or more than one. */
export function orderNumber(chain: string, subject: string, text: string): string | null {
  const re = ORDER_NO[chain];
  for (const s of [subject, text]) {
    const found = new Set([...s.matchAll(re ?? ANY_ORDER_NO)].map((m) => m[1] ?? m[0]));
    if (found.size) return found.size === 1 ? [...found][0]! : null;
  }
  return null;
}

/** Whether a reading can be used as it is: only one that would become a receipt has to add up. */
const adds = (r: MailReading) => !(r.kind && (FINAL.has(r.kind) || r.kind === 'refunded') && r.draft.lines.length) || checkReceipt(r.draft).ok;

const LD_KIND: Record<string, EventKind> = {
  OrderProcessing: 'placed', OrderPaymentDue: 'placed', OrderInTransit: 'shipped', OrderPickupAvailable: 'ready',
  OrderDelivered: 'delivered', OrderCancelled: 'cancelled', OrderReturned: 'refunded',
};
const LD_UNIT: Record<string, string> = { LBR: 'lb', KGM: 'kg', ONZ: 'oz', GRM: 'g' };

/** The schema.org Order a shop puts in its email for mail apps; null when there is not exactly one casa understands, or it is about another order. */
export function jsonLdOrder(html: string, text: string, orderNo: string | null): MailReading | null {
  const orders: any[] = [];
  for (const [, body] of html.matchAll(/<script\b[^>]*type\s*=\s*["']?application\/ld\+json["']?[^>]*>([\s\S]*?)<\/script\s*>/gi)) {
    let v: any;
    try { v = JSON.parse(body!); } catch { return null; }
    orders.push(...[v].flat().flatMap((x) => (Array.isArray(x?.['@graph']) ? x['@graph'] : [x])).filter((x) => x?.['@type'] === 'Order'));
  }
  const o = orders[0];
  const kind = LD_KIND[String(o?.orderStatus ?? '').split('/').pop()!];
  if (orders.length !== 1 || !kind || (orderNo && o.orderNumber != null && String(o.orderNumber) !== orderNo)) return null;
  const spec = (x: any, k: string) => x?.[k] ?? x?.priceSpecification?.[k];
  if ((spec(o, 'priceCurrency') ?? 'USD') !== 'USD') return null;
  const lines: LineIn[] = [];
  for (const offer of [o.acceptedOffer ?? []].flat()) {
    const thing = offer?.itemOffered ?? {};
    const unit = toCents(spec(offer, 'price'));
    const q = Number(offer?.eligibleQuantity?.value ?? 1);
    if (unit == null || !(q > 0)) return null;
    const name = String(thing.name ?? '').trim().slice(0, 200);
    const service = thing['@type'] === 'Service';
    lines.push({ ...blank, raw: name, kind: service ? 'fee' : 'item', description: name || null, item_code: thing.sku ? String(thing.sku).slice(0, 40) : null, code_kind: thing.sku ? 'store_sku' : null,
      qty: service ? null : q, qty_unit: LD_UNIT[offer?.eligibleQuantity?.unitCode] ?? null, unit_price_cents: service ? null : unit, line_cents: Math.round(unit * q) });
  }
  const off = toCents(o.discount);
  if (off) lines.push({ ...blank, raw: 'Discount', kind: 'discount', description: 'Discount', line_cents: -Math.abs(off) });
  return {
    kind,
    draft: { chain: null, merchant: null, store_number: null, location: null, purchased_at: null, subtotal_cents: null, tax_cents: null, total_cents: toCents(spec(o, 'price')),
      currency: 'USD', payment_last4: null, payment_method: null, items_sold: null, lines, warnings: [] },
  };
}

/** Turn what a refund email lists into money given back. A line is tied to the bought one only when exactly one fits. */
function asRefund(d: ReceiptDraft, total: number, text: string, bought: { id: number; item_code: string | null; description: string | null }[]): void {
  const neg = (c: number | null) => (c == null ? null : -Math.abs(c));
  if (d.lines.length) {
    // What took money off the purchase takes it off the refund: a line that adds.
    d.lines = d.lines.map((l) => (l.kind === 'discount' ? { ...l, kind: 'fee' as const, applies_to: null, line_cents: Math.abs(l.line_cents) } : { ...l, kind: 'refund' as const, line_cents: -Math.abs(l.line_cents) }));
    const word = (s: string | null) => (s ?? '').toLowerCase().replace(/\W+/g, ' ').trim();
    for (const l of d.lines) {
      if (l.kind !== 'refund') continue;
      const code = l.item_code ? bought.filter((b) => b.item_code === l.item_code) : [];
      const fits = code.length || !word(l.description) ? code : bought.filter((b) => word(b.description) === word(l.description));
      l.refund_of_line_id = fits.length === 1 ? fits[0]!.id : null;
    }
  } else {
    const rows = text.split('\n').map((r) => r.trim()).filter((r) => /refund/i.test(r));
    const amount = (total / 100).toFixed(2);
    const said = rows.find((r) => r.replace(/,/g, '').includes(amount)) ?? 'Refund';
    d.lines = [{ ...blank, raw: redact(said).slice(0, 500), kind: 'refund', description: 'Refund', line_cents: -total }];
    d.warnings.push('Items not listed: the email gives only the amount.');
  }
  Object.assign(d, { total_cents: -total, tax_cents: neg(d.tax_cents), subtotal_cents: neg(d.subtotal_cents), items_sold: null });
}

