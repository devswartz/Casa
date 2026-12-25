/**
 * DKIM (RFC 6376, 8463): was this email really sent by the shop it names?
 * Only a signature by the From domain itself (or its parent) counts. The keys
 * come from DNS, so an old email whose key is gone cannot be checked any more;
 * that is said, not guessed. Nothing but Node.
 */
import { createHash, createPublicKey, verify, type KeyObject } from 'node:crypto';
import { resolveTxt } from 'node:dns/promises';
import { splitHead } from './mime.js';

/** none: not signed by the shop; gone: the shop's key is no longer in DNS; dns_error: could not ask, try again. */
export interface DkimResult { result: 'pass' | 'fail' | 'none' | 'gone' | 'dns_error'; reason?: string }
export type DkimVerifier = (raw: Buffer, fromDomain: string) => Promise<DkimResult>;

type Txt = (name: string) => Promise<string[][]>;

const tags = (s: string): Map<string, string> => new Map(s.split(';').map((t) => t.split(/=([\s\S]*)/)).filter((p) => p.length > 1).map((p) => [p[0]!.trim(), p[1]!.trim()]));
const bare = (s: string | undefined) => (s ?? '').replace(/\s+/g, '');

const relaxHeader = (h: string) => { const i = h.indexOf(':'); return `${h.slice(0, i).trim().toLowerCase()}:${h.slice(i + 1).replace(/\r\n/g, '').replace(/[ \t]+/g, ' ').trim()}`; };

function canonBody(body: string, relaxed: boolean): string {
  let b = body;
  if (relaxed) b = b.split('\r\n').map((l) => l.replace(/[ \t]+/g, ' ').replace(/ $/, '')).join('\r\n');
  let end = b.length;
  while (b.startsWith('\r\n', end - 2) && end >= 2) end -= 2;
  b = b.slice(0, end);
  return b || !relaxed ? `${b}\r\n` : '';
}

function publicKey(p: string, type: string): KeyObject {
  const der = Buffer.from(p, 'base64');
  if (type === 'ed25519') return createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: der.toString('base64url') }, format: 'jwk' });
  try { return createPublicKey({ key: der, format: 'der', type: 'spki' }); } catch { return createPublicKey({ key: der, format: 'der', type: 'pkcs1' }); }
}

export function dkimVerifier(txt: Txt = resolveTxt): DkimVerifier {
  return async (raw, fromDomain) => {
    // A saved email often has bare line feeds; what was signed had CRLF.
    const { head, body } = splitHead(raw);
    const text = body.toString('latin1').replace(/\r?\n/g, '\r\n');
    const headers = head.replace(/\r?\n/g, '\r\n').split(/\r\n(?![ \t])/).filter((h) => h.includes(':'));
    const nameOf = (h: string) => h.slice(0, h.indexOf(':')).trim().toLowerCase();
    const found: DkimResult[] = [];
    for (const sig of headers.filter((h) => nameOf(h) === 'dkim-signature')) {
      const t = tags(sig.slice(sig.indexOf(':') + 1).replace(/\r\n/g, ''));
      const d = bare(t.get('d')).toLowerCase();
      if (!d.includes('.') || (fromDomain !== d && !fromDomain.endsWith(`.${d}`))) continue;
      const algo = bare(t.get('a')).toLowerCase();
      if (algo !== 'rsa-sha256' && algo !== 'ed25519-sha256') continue; // too old or unknown to prove anything
      const one = async (): Promise<DkimResult> => {
        const fail = (reason: string): DkimResult => ({ result: 'fail', reason });
        const [hc, bc = 'simple'] = (bare(t.get('c')) || 'simple/simple').toLowerCase().split('/');
        const signed = bare(t.get('h')).toLowerCase().split(':');
        if (!signed.includes('from')) return fail('the signature does not cover the sender');
        const canon = canonBody(text, bc === 'relaxed');
        if (t.has('l') && Number(bare(t.get('l'))) !== canon.length) return fail('something was added after the signed text');
        if (createHash('sha256').update(canon, 'latin1').digest('base64') !== bare(t.get('bh'))) return fail('the text is not what was signed');
        let record: Map<string, string>;
        try {
          const rows = (await txt(`${bare(t.get('s'))}._domainkey.${d}`)).map((r) => tags(r.join('')));
          const row = rows.find((r) => r.has('p'));
          if (!row || !bare(row.get('p'))) return { result: 'gone' };
          record = row;
        } catch (e) {
          const code = String((e as { code?: string }).code ?? '');
          return code === 'ENOTFOUND' || code === 'ENODATA' ? { result: 'gone' } : { result: 'dns_error', reason: code || 'DNS error' };
        }
        // Each name in h= takes the next header of that name, from the bottom up.
        const left = headers.slice();
        const lines: string[] = [];
        for (const n of signed) {
          const i = left.findLastIndex((h) => nameOf(h) === n);
          if (i >= 0) lines.push(left.splice(i, 1)[0]!);
        }
        const own = sig.replace(/([;:]\s*b\s*=)[^;]*/, '$1');
        const data = Buffer.from([...lines, own].map((h) => (hc === 'relaxed' ? relaxHeader(h) : h)).join('\r\n'), 'latin1');
        const ed = algo.startsWith('ed25519');
        try {
          const key = publicKey(bare(record.get('p')), ed ? 'ed25519' : 'rsa');
          const b = Buffer.from(bare(t.get('b')), 'base64');
          const ok = ed ? verify(null, createHash('sha256').update(data).digest(), key, b) : verify('sha256', data, key, b);
          return ok ? { result: 'pass' } : fail('the signature is wrong');
        } catch { return fail('the signature or its key cannot be read'); }
      };
      found.push(await one());
    }
    for (const r of ['pass', 'dns_error', 'fail', 'gone'] as const) { const x = found.find((f) => f.result === r); if (x) return x; }
    return { result: 'none' };
  };
}
