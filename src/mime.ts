/**
 * Reading a saved email (.eml) or a mailbox file (.mbox) with nothing but
 * Node: headers, the text and HTML parts, and the attachments' bytes. A
 * message that cannot be taken apart is a MimeError with the reason, never a
 * half-read message.
 */
export class MimeError extends Error {}

export interface Header { name: string; /** Unfolded and trimmed, not decoded. */ value: string }
export interface MailPart { type: string; name: string | null; data: Buffer }
export interface MailBody { text: string | null; html: string | null; attachments: MailPart[] }

const MAX_DEPTH = 8, MAX_PARTS = 200;

/** Where the header block ends and the body begins (either kind of line end). */
export function splitHead(raw: Buffer): { head: string; body: Buffer } {
  if (raw[0] === 0x0a || (raw[0] === 0x0d && raw[1] === 0x0a)) return { head: '', body: raw.subarray(raw[0] === 0x0a ? 1 : 2) };
  const a = raw.indexOf('\r\n\r\n'), b = raw.indexOf('\n\n');
  const crlf = a >= 0 && (b < 0 || a < b);
  const at = crlf ? a : b;
  if (at < 0) return { head: raw.toString('latin1'), body: Buffer.alloc(0) };
  return { head: raw.subarray(0, at).toString('latin1'), body: raw.subarray(at + (crlf ? 4 : 2)) };
}

export function parseHeaders(head: string): Header[] {
  const out: Header[] = [];
  for (const row of head.split(/\r?\n/)) {
    if (/^[ \t]/.test(row) && out.length) { out[out.length - 1]!.value += ` ${row.trim()}`; continue; }
    const m = /^([!-9;-~]+)[ \t]*:(.*)$/.exec(row);
    if (m) out.push({ name: m[1]!.toLowerCase(), value: m[2]!.trim() });
  }
  return out;
}

export const headerOf = (h: Header[], name: string): string | null => h.find((x) => x.name === name)?.value ?? null;

const decode = (b: Buffer, charset: string | null): string => {
  try { return new TextDecoder(charset || 'utf-8').decode(b); } catch { return b.toString('latin1'); }
};
const unQp = (s: string): Buffer => Buffer.from(s.replace(/[ \t]+(?=\r?\n|$)/g, '').replace(/=\r?\n/g, '').replace(/=([0-9a-f]{2})/gi, (_m, h: string) => String.fromCharCode(parseInt(h, 16))), 'latin1');

/** "=?utf-8?Q?Caf=C3=A9?=" → "Café". */
export function decodeWords(v: string): string {
  return v.replace(/(\?=)\s+(?==\?)/g, '$1').replace(/=\?([^?\s]+)\?([bq])\?([^?]*)\?=/gi, (_m, cs: string, enc: string, s: string) =>
    decode(enc.toLowerCase() === 'b' ? Buffer.from(s, 'base64') : unQp(s.replace(/_/g, ' ')), cs.split('*')[0]!));
}

/** A header like `text/html; charset="utf-8"` → its value and one parameter. */
const param = (v: string | null, name: string): string | null => {
  const m = new RegExp(`;\\s*${name}\\s*=\\s*(?:"([^"]*)"|([^;\\s]+))`, 'i').exec(v ?? '');
  return m ? m[1] ?? m[2] ?? null : null;
};

/** The one address in From, in lower case; null when there is none, or more than one. */
export function senderOf(headers: Header[]): string | null {
  const from = headers.filter((h) => h.name === 'from');
  if (from.length !== 1) return null;
  // A display name may itself look like an address ("a@amazon.com" <x@evil.example>): quoted text is never the sender.
  const v = from[0]!.value.replace(/"(?:[^"\\]|\\.)*"/g, '').replace(/\([^()]*\)/g, '');
  const angle = [...v.matchAll(/<([^<>]*)>/g)].map((m) => m[1]!.trim());
  const found = angle.length ? angle : v.split(',').map((s) => s.trim()).filter(Boolean);
  return found.length === 1 && /^[^\s@<>,;:]+@[a-z0-9.-]+$/i.test(found[0]!) ? found[0]!.toLowerCase() : null;
}

/** Take the body apart. */
export function parseBody(headers: Header[], body: Buffer): MailBody {
  const out: MailBody = { text: null, html: null, attachments: [] };
  let parts = 0;
  const walk = (h: Header[], b: Buffer, depth: number) => {
    if (depth > MAX_DEPTH || ++parts > MAX_PARTS) throw new MimeError('The message has too many parts inside each other to be read.');
    const ct = headerOf(h, 'content-type');
    const type = (ct ?? 'text/plain').split(';')[0]!.trim().toLowerCase();
    if (type.startsWith('multipart/')) {
      const boundary = param(ct, 'boundary');
      if (!boundary) throw new MimeError('The message is damaged: it says it has several parts but not where they begin.');
      const pieces = splitParts(b, boundary);
      if (!pieces.length) throw new MimeError('The message is damaged: none of its parts could be found.');
      for (const p of pieces) { const s = splitHead(p); walk(parseHeaders(s.head), s.body, depth + 1); }
      return;
    }
    const enc = (headerOf(h, 'content-transfer-encoding') ?? '').trim().toLowerCase();
    const data = enc === 'base64' ? Buffer.from(b.toString('latin1').replace(/[^A-Za-z0-9+/=]/g, ''), 'base64') : enc === 'quoted-printable' ? unQp(b.toString('latin1')) : b;
    const disp = headerOf(h, 'content-disposition');
    const name = param(disp, 'filename') ?? param(ct, 'name');
    const isText = type === 'text/plain' || type === 'text/html';
    if (!isText || /^attachment/i.test(disp ?? '')) { out.attachments.push({ type, name: name && decodeWords(name), data }); return; }
    const s = decode(data, param(ct, 'charset'));
    const k = type === 'text/html' ? 'html' : 'text';
    out[k] = out[k] == null ? s : `${out[k]}\n${s}`;
  };
  walk(headers, body, 0);
  return out;
}

function splitParts(b: Buffer, boundary: string): Buffer[] {
  const s = b.toString('latin1');
  const esc = boundary.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const marks = [...s.matchAll(new RegExp(`(?:^|\\r?\\n)--${esc}(--)?[ \\t]*(?=\\r?\\n|$)`, 'g'))];
  const out: Buffer[] = [];
  for (const [i, m] of marks.entries()) {
    if (m[1]) break;
    const from = m.index + m[0].length;
    const start = from + (s.startsWith('\r\n', from) ? 2 : 1);
    out.push(b.subarray(start, Math.max(start, marks[i + 1]?.index ?? s.length)));
  }
  return out;
}

export const looksMbox = (b: Buffer): boolean => b.subarray(0, 5).toString('latin1') === 'From ';

/** The messages of an .mbox file, their ">From " lines put back as they were sent. */
export function splitMbox(b: Buffer): Buffer[] {
  return b.toString('latin1').split(/(?:^|(?<=\n)\r?\n)From [^\r\n]*\r?\n/).slice(1)
    .map((s) => Buffer.from(s.replace(/^>(>*From )/gm, '$1'), 'latin1'));
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', cent: '¢', ndash: '–', mdash: '—', rsquo: '’', lsquo: '‘', ldquo: '“', rdquo: '”', times: '×', reg: '®', trade: '™', copy: '©', hellip: '…', bull: '•', eacute: 'é', zwnj: '', shy: '' };
export const unescapeHtml = (s: string): string => s.replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z]+));/gi, (m, d: string, x: string, n: string) => {
  if (n) return ENTITIES[n.toLowerCase()] ?? m;
  const c = d ? Number(d) : parseInt(x, 16);
  return c > 0 && c <= 0x10ffff && !(c >= 0xd800 && c <= 0xdfff) ? String.fromCodePoint(c) : '';
});

/** What a person would read: one line per row or paragraph; no links, scripts or styles. */
export function htmlToText(html: string): string {
  return unescapeHtml(html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|head|title)\b[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/\s+/g, ' ')
    .replace(/<(?:br|\/p|\/div|\/tr|\/table|\/h[1-6]|\/li|p|div|tr|table|h[1-6]|li)\b[^>]*>/gi, '\n')
    .replace(/<\/?t[dh]\b[^>]*>/gi, ' ')
    .replace(/<[^>]*>/g, ''))
    .split('\n').map((r) => r.replace(/[\s\u200b\u200c\u00ad]+/g, ' ').trim()).join('\n').replace(/\n{3,}/g, '\n\n').trim();
}
