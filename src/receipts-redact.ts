/**
 * What is taken out of an email or a PDF's text before Claude reads it
 * (docs/receipts.md "What Claude is sent"). Product names and amounts stay:
 * a line with an amount on it is never dropped whole. Raise REDACTION when
 * the rules change; it is written on every call in llm_spend.
 */
import { scrubRaw } from './receipts.js';

export const REDACTION = 'v1';

const AMOUNT = /[-(]?\$?\s?\d{1,5}\.\d{2}\b-?\)?/;
/** A label whose value, on its line or the lines below it, is a person or a place. */
const PERSON = /^\W*(?:(?:ship(?:ping|ped)?|deliver(?:y|ed|ing)?|bill(?:ing|ed)?|sold|send|sent|pick[- ]?up|mail(?:ing)?|home)\s*(?:to|address|person|location|for)\b|address\b|recipient\b|customer(?: name)?\b(?! service)|(?:first |last |full |your )?name\b|(?:your )?(?:shopper|driver|associate|cashier)\b(?= *:| is\b)|ordered by\b|picked up by\b|received by\b|signed (?:for )?by\b|contact(?: details)?\b(?= *:|$)|gift (?:message|note|from|to|recipient|sender)\b)/i;
const STREET = /(?<![\w.,$])\d{1,6}\s+(?:[A-Z0-9][\w.'’-]*\s+){1,5}(?:st|street|ave|avenue|rd|road|dr|drive|ln|lane|ct|court|blvd|boulevard|way|pl|place|cir|circle|ter|terrace|pkwy|parkway|hwy|highway|trl|trail)\b\.?(?=\s*(?:,|$|#|apt\b|unit\b|suite\b|ste\b))(?:,?\s*(?:#|apt|unit|suite|ste)\.?\s*[\w-]+)?/gim;
const CITY = /(?:[A-Z][\w.'’-]*[ ,]+){1,4}[A-Z]{2}[ ,]+\d{5}(?:-\d{4})?\b/g;

/** The row an address ends on: "WI 53000", or a ZIP code alone. */
const ZIP = /\b[A-Z]{2}[ ,]+\d{5}(?:-\d{4})?\b|^\d{5}(?:-\d{4})?$/;

/**
 * The last row that belongs to the label on row `at`. Down to the ZIP code when one follows (an email's
 * address often has empty rows in between); otherwise what stands directly below, up to an empty row.
 */
function endOfBlock(rows: string[], at: number): number {
  for (let i = at + 1, seen = 0; i < rows.length && seen < 6; i++) {
    if (!rows[i]) continue;
    if (AMOUNT.test(rows[i]!)) break;
    if (ZIP.test(rows[i]!)) return i;
    seen++;
  }
  let i = at;
  if (/:$/.test(rows[at]!)) while (i + 1 < rows.length && !rows[i + 1]) i++; // its value is further down
  for (let n = 0; n < 5 && rows[i + 1] && !AMOUNT.test(rows[i + 1]!); n++) i++;
  return i;
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * @param o.orderNo the order number read beforehand, replaced wherever it stands
 * @param o.names   names known from the mail's own headers
 */
export function redact(text: string, o: { orderNo?: string | null; names?: string[] } = {}): string {
  const names = (o.names ?? []).map((n) => n.trim()).filter((n) => n.length > 1).sort((a, b) => b.length - a.length);
  const whole = names.length ? new RegExp(`(?<![\\w])(?:${names.map(esc).join('|')})(?![\\w])`, 'gi') : null;
  // A single word of a name could also be a product ("Rice"), so it goes only where nothing is priced.
  const words = [...new Set(names.flatMap((n) => n.split(/[\s,.]+/)).filter((w) => w.length > 2))];
  const word = words.length ? new RegExp(`(?<![\\w])(?:${words.map(esc).join('|')})(?![\\w])`, 'gi') : null;
  const orderNo = o.orderNo ? new RegExp(esc(o.orderNo).replace(/-/g, '[-\\s]?'), 'g') : null;

  const out: string[] = [];
  const rows = text.split(/\r?\n/).map((r) => r.trim());
  for (let at = 0; at < rows.length; at++) {
    let r = rows[at]!;
    const priced = AMOUNT.test(r);
    if (PERSON.test(r)) {
      if (!priced) { out.push('[person or address]'); at = endOfBlock(rows, at); continue; }
      r = `[person or address] ${r.slice(r.search(AMOUNT)).trim()}`;
    }
    r = r.replace(/\b(?:https?:\/\/|www\.)\S+/gi, '[link]')
      .replace(/[\w.+%-]+@[\w-]+(?:\.[\w-]+)+/g, '[email]');
    if (orderNo) r = r.replace(orderNo, '[order number]');
    r = r.replace(/\b(?:\d{3}|D\d{2})-\d{7}-\d{7}\b|\b\d{7}-\d{8}\b/g, '[order number]')
      .replace(/\b(order|invoice|confirmation|transaction)(\s*(?:number|no\.?|id|#)\s*[:#]?\s*|\s*[:#]\s*)(?=[\w-]*\d)[\w-]{5,}/gi, '$1$2[order number]')
      .replace(/\b(tracking|serial|shipment)(\s*(?:number|no\.?|id|#)?\s*[:#]?\s*)(?=[\w-]*\d)[\w-]{6,}/gi, '$1$2[number]')
      .replace(/\b1Z[0-9A-Z]{16}\b/g, '[number]')
      .replace(/\b(member(?:ship)?|mbr|loyalty|rewards?|account|card(?:holder)?|plus card|TC)(\s*(?:number|no\.?|id|#)?\s*[:#]?\s*)\d[\d -]{5,}\d/gi, '$1$2[number]')
      .replace(/\b((?:e-?)?(?:gift|promo(?:tion(?:al)?)?|coupon|claim|discount|voucher|redemption|access|pick-?up)\s*(?:card\s*)?(?:code|number|no\.?|pin|#)\s*(?:is)?\s*[:#]?\s*)[A-Z0-9][\w-]{2,}/gi, '$1[code]')
      .replace(/\b(\d{4}[ -]){3}(\d{4})\b/g, '****$2');
    r = scrubRaw(r)
      .replace(/(?<![\w.$-])(?:\+?1[\s.-]?)?(?:\(\d{3}\)\s?|\d{3}[\s.-])\d{3}[\s.-]\d{4}(?![\w-])/g, '[phone]')
      .replace(/(?<![\w.])\d{11,}(?![\w.])/g, '[number]')
      .replace(STREET, '[address]')
      .replace(CITY, '[address]');
    // The greeting: "Hi Jo," and "Thanks for your order, Jo!"
    r = r.replace(/^(hi|hello|hey|dear|good (?:morning|afternoon|evening)|welcome(?: back)?)\b[ ,]+[^,!:.]{1,60}(?=[,!:.]|$)/i, '$1 [name]')
      .replace(/^((?:thanks|thank you)\b[^,!.\d$]{0,60}), *[^,!.\d$]{1,40}(?=[,!.]|$)/i, '$1, [name]')
      .replace(/^([^,!.\d$]{1,40}),(?= *(?:thanks|thank you|your|we)\b)/i, '[name],');
    if (whole) r = r.replace(whole, '[name]');
    if (word && !priced) r = r.replace(word, '[name]');
    out.push(r);
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}
