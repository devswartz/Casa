/*
 * Add recipe from one file (docs/kitchen.md "Adding a recipe"): a photo, a PDF
 * (its text, or pictures of its pages when it is a scan) or plain text, with
 * whatever the person also typed. What the file is comes from its bytes, never
 * its name. Same reader, deadline and limits as the other ways in; a file that
 * cannot be read says why.
 */
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import sharp from 'sharp';
import { KitchenError, htmlToText } from './kitchen.js';
import { draftFromModel, visionJpeg, type RecipeLlm } from './kitchen-import.js';
import { importFromText, looksHtml, sourceLink, withDeadline, type LinkResult } from './kitchen-add.js';

export const FILE_MAX = 20 * 1024 * 1024;
/** Pages of text read, and pages read as pictures (each one costs a picture). */
const TEXT_PAGES = 20;
const SCAN_PAGES = 8;
/** Less text than this in the whole PDF: it is a scan. */
const SCAN_TEXT = 200;
const TEXT_CAP = 40_000;
const PAGE_PX = 1568;

export type FileKind = 'image' | 'pdf' | 'text';
const USE = 'Use a photo, a PDF or a text file.';

/** What the bytes are, or a plain reason casa cannot read them. */
export function fileKind(buf: Buffer): FileKind {
  if (!buf.length) throw new KitchenError(400, 'That file is empty.');
  const head = buf.subarray(0, 1024).toString('latin1');
  if (head.includes('%PDF-')) return 'pdf';
  if (head.startsWith('PK\x03\x04')) throw new KitchenError(415, 'casa cannot read a Word, Pages or zip file as a recipe. Save it as a PDF and add that, or paste its text. (A Crouton export must be named .zip or .crumb.)');
  if (head.startsWith('\xd0\xcf\x11\xe0') || head.startsWith('{\\rtf')) throw new KitchenError(415, 'casa cannot read a Word or rich text file. Save it as a PDF and add that, or paste its text.');
  if (/^(\xff\xd8\xff|\x89PNG|GIF8|RIFF[\s\S]{4}WEBP|II\*\0|MM\0\*|[\s\S]{4}ftyp(heic|heix|hevc|mif1|msf1|avif))/.test(head)) return 'image';
  if (decodeText(buf) !== null) return 'text';
  throw new KitchenError(415, `casa cannot read that kind of file. ${USE}`);
}

/** The text of a text file (UTF-8, UTF-16 with its mark, else Windows Latin), or null when it is not text. */
function decodeText(buf: Buffer): string | null {
  const utf16 = buf[0] === 0xff && buf[1] === 0xfe ? 'utf-16le' : buf[0] === 0xfe && buf[1] === 0xff ? 'utf-16be' : null;
  if (!utf16 && buf.includes(0)) return null;
  let s: string;
  try { s = new TextDecoder(utf16 ?? 'utf-8', { fatal: true }).decode(buf); } catch { s = new TextDecoder('windows-1252').decode(buf); }
  const odd = s.match(/[\x00-\x08\x0e-\x1f\x7f]/g)?.length ?? 0;
  return odd > s.length / 100 ? null : s;
}

async function openPdf(buf: Buffer): Promise<any> {
  const root = dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json'));
  const dir = (n: string) => (existsSync(join(root, n)) ? `${join(root, n)}/` : undefined);
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  try {
    return await pdfjs.getDocument({
      data: new Uint8Array(buf), isEvalSupported: false, verbosity: 0,
      standardFontDataUrl: dir('standard_fonts'), cMapUrl: dir('cmaps'), cMapPacked: true, wasmUrl: dir('wasm'),
    } as any).promise;
  } catch (e) {
    if ((e as Error)?.name === 'PasswordException') throw new KitchenError(422, 'That PDF is locked with a password. Save a copy without one, or add a screenshot of the recipe.');
    throw new KitchenError(422, 'That PDF could not be opened: it seems to be damaged. Try saving it again, or add a screenshot of the recipe.');
  }
}

/** The PDF's text in the order it was written (so columns stay apart), one line per line. */
async function pdfText(doc: any): Promise<string> {
  const pages: string[] = [];
  for (let p = 1; p <= Math.min(doc.numPages, TEXT_PAGES); p++) {
    const { items } = await (await doc.getPage(p)).getTextContent();
    pages.push((items as { str?: string; hasEOL?: boolean }[]).map((i) => (i.str ?? '') + (i.hasEOL ? '\n' : '')).join(''));
  }
  return pages.join('\n').trim();
}

/** The PDF's pages as JPEGs for the vision reader; blank pages are left out. */
async function pdfPages(doc: any): Promise<string[]> {
  if (doc.numPages > SCAN_PAGES) throw new KitchenError(422, `That PDF is ${doc.numPages} scanned pages; casa reads up to ${SCAN_PAGES}. Save just the recipe's pages, or add a screenshot of it.`);
  const out: string[] = [];
  try {
    for (let p = 1; p <= doc.numPages; p++) {
      const page = await doc.getPage(p);
      const v = page.getViewport({ scale: 1 });
      const viewport = page.getViewport({ scale: PAGE_PX / Math.max(v.width, v.height) });
      const { canvas, context } = doc.canvasFactory.create(Math.max(1, Math.floor(viewport.width)), Math.max(1, Math.floor(viewport.height)));
      context.fillStyle = '#fff'; context.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvasContext: context, viewport, canvas }).promise;
      const png = canvas.toBuffer('image/png') as Buffer;
      const { channels } = await sharp(png).removeAlpha().stats();
      if (channels.every((c) => c.stdev < 0.5)) continue;
      out.push((await sharp(png).jpeg({ quality: 82 }).toBuffer()).toString('base64'));
    }
  } catch {
    throw new KitchenError(422, "That PDF's pages could not be drawn. Add a screenshot of the recipe instead.");
  }
  if (!out.length) throw new KitchenError(422, 'That PDF looks blank: no text and no picture could be read from it.');
  return out;
}

const inFile = (e: unknown, where: string) => (e instanceof KitchenError ? new KitchenError(e.status, e.message.replace(/ (on that page|in that photo|in that text)/, ` ${where}`)) : e);

/** One file, plus the typed text and/or link that came with it, → draft. */
export async function importFromFile(buf: Buffer, deps: { llm: RecipeLlm | null; text?: string; url?: string; llmTimeoutMs?: number }): Promise<LinkResult & { kind: FileKind }> {
  if (buf.length > FILE_MAX) throw new KitchenError(413, `That file is too large (over ${FILE_MAX / 1048576} MB).`);
  const kind = fileKind(buf);
  const typed = deps.text?.trim() ?? '';
  const url = deps.url?.trim() ? sourceLink(deps.url) : null;
  if (!deps.llm && kind !== 'text') throw new KitchenError(503, 'Reading a photo or PDF needs the Claude key (ANTHROPIC_API_KEY), which is not set.');
  const llm = deps.llm && withDeadline(deps.llm, deps.llmTimeoutMs);

  const look = async (images: string[], what: 'photo' | 'PDF'): Promise<LinkResult & { kind: FileKind }> => {
    const [data, ...more] = images;
    const obj = await llm!({ kind: 'image', data: data!, media_type: 'image/jpeg', ...(more.length ? { more } : {}), ...(typed ? { note: typed.slice(0, TEXT_CAP) } : {}) });
    try {
      const draft = draftFromModel(obj, { source_url: url, source_type: url ? 'url' : 'photo' });
      const warnings = [`Read by Claude from the ${what}${typed ? ' and your text' : ''}: check the quantities before saving.`];
      if (!draft.steps.length) warnings.push('No steps were found; add them before saving.');
      return { draft, via: 'claude-vision', warnings, attempts: [], kind };
    } catch (e) { throw inFile(e, what === 'photo' ? 'in that photo' : 'in that PDF'); }
  };
  const read = async (body: string, what: 'PDF' | 'text file'): Promise<LinkResult & { kind: FileKind }> => {
    // The typed text goes first, so a long file can never push it past the cap.
    const all = typed ? `${typed}\n\n${looksHtml(body) ? htmlToText(body) : body}` : body;
    try {
      const r = await importFromText(all, { llm: deps.llm, url: url ?? undefined, llmTimeoutMs: deps.llmTimeoutMs });
      const warnings = r.warnings.map((w) => w.replace('the pasted text', `the ${what}${typed ? ' and your text' : ''}`));
      if (r.via !== 'json-ld') {
        if (!r.draft.steps.length) warnings.push('No steps were found; add them before saving.');
        if (all.length > TEXT_CAP && !looksHtml(all)) warnings.push('The file is long, so only its first part was read.');
      }
      return { ...r, warnings, kind };
    } catch (e) { throw inFile(e, `in that ${what}`); }
  };

  if (kind === 'image') {
    let jpeg: string;
    try { jpeg = await visionJpeg(buf); } catch { throw new KitchenError(422, 'That picture could not be opened: it is damaged or in a format casa cannot read. Use JPEG, PNG or WebP, or add a screenshot of it.'); }
    return look([jpeg], 'photo');
  }
  if (kind === 'text') {
    const body = decodeText(buf)!.trim();
    if (!body) throw new KitchenError(422, 'That text file is empty.');
    return read(body, 'text file');
  }
  const doc = await openPdf(buf);
  try {
    const text = await pdfText(doc).catch(() => '');
    if (text.replace(/\s+/g, ' ').length >= SCAN_TEXT) {
      try {
        const r = await read(text, 'PDF');
        if (doc.numPages > TEXT_PAGES) r.warnings.push(`The PDF has ${doc.numPages} pages; only the first ${TEXT_PAGES} were read.`);
        return r;
      } catch (e) {
        // Text but no recipe in it (a header over a scanned card): look at the pages, if there are few enough.
        if (!(e instanceof KitchenError) || e.status !== 422 || doc.numPages > SCAN_PAGES) throw e;
      }
    }
    return await look(await pdfPages(doc), 'PDF');
  } finally { await doc.destroy().catch(() => {}); }
}

/** The fields of the add form (multipart/form-data: file, text, url). */
export async function fileForm(body: unknown, contentType: string): Promise<{ file: Buffer; name: string; text: string; url: string }> {
  let form: FormData;
  try { form = await new Response(body as Buffer<ArrayBuffer>, { headers: { 'content-type': contentType } }).formData(); } catch { throw new KitchenError(400, 'The upload did not arrive whole. Try again.'); }
  const f = form.get('file');
  if (!f || typeof f === 'string') throw new KitchenError(400, 'Choose a photo or file first.');
  const str = (k: string) => { const v = form.get(k); return typeof v === 'string' ? v : ''; };
  return { file: Buffer.from(await f.arrayBuffer()), name: f.name, text: str('text'), url: str('url') };
}
