// The shop's signature on an email (src/dkim.ts): signed here with made-up keys, the DNS answers injected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { dkimVerifier } from '../dist/dkim.js';

const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }), ed = generateKeyPairSync('ed25519');
const RECORDS = {
  's1._domainkey.shop.test': `v=DKIM1; k=rsa; p=${rsa.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')}`,
  's2._domainkey.shop.test': `v=DKIM1; k=ed25519; p=${Buffer.from(ed.publicKey.export({ format: 'jwk' }).x, 'base64url').toString('base64')}`,
  'old._domainkey.shop.test': 'v=DKIM1; p=',
};
const dns = async (name) => { if (name.startsWith('down.')) throw Object.assign(new Error('x'), { code: 'ETIMEOUT' }); const r = RECORDS[name]; if (!r) throw Object.assign(new Error('x'), { code: 'ENOTFOUND' }); return [[r.slice(0, 200), r.slice(200)]]; };
const check = dkimVerifier(dns);
const BODY = 'Total  $5.36 \r\nThanks\r\n\r\n\r\n';

/** Signs the way RFC 6376 writes it, on its own: canonical forms spelled out by hand for this one message. */
function signed({ c = 'relaxed/relaxed', s = 's1', d = 'shop.test', algo = 'rsa-sha256', h = 'from:subject' } = {}) {
  const [hc, bc] = c.split('/');
  const body = bc === 'relaxed' ? 'Total $5.36\r\nThanks\r\n' : 'Total  $5.36 \r\nThanks\r\n';
  const bh = createHash('sha256').update(body).digest('base64');
  const v = `v=1; a=${algo}; c=${c}; d=${d}; s=${s}; h=${h}; bh=${bh}; b=`;
  const data = hc === 'relaxed' ? `from:Shop <a@shop.test>\r\nsubject:Your order\r\ndkim-signature:${v}` : `From: Shop  <a@shop.test>\r\nSubject: Your\r\n order\r\nDKIM-Signature: ${v}`;
  const b = algo.startsWith('rsa') ? sign('sha256', Buffer.from(data), rsa.privateKey) : sign(null, createHash('sha256').update(data).digest(), ed.privateKey);
  return `DKIM-Signature: ${v}${b.toString('base64')}\r\nFrom: Shop  <a@shop.test>\r\nSubject: Your\r\n order\r\nX: y\r\n\r\n${BODY}`;
}
const result = async (raw, from = 'shop.test') => (await check(Buffer.from(raw), from)).result;

test('a good signature passes: both canonical forms, RSA and Ed25519, a parent domain, a copy saved with bare line feeds', async () => {
  for (const c of ['relaxed/relaxed', 'simple/simple', 'relaxed/simple', 'simple/relaxed']) assert.equal(await result(signed({ c })), 'pass', c);
  assert.equal(await result(signed({ algo: 'ed25519-sha256', s: 's2' })), 'pass');
  assert.equal(await result(signed(), 'mail.shop.test'), 'pass');
  assert.equal(await result(signed().replace(/\r\n/g, '\n')), 'pass');
});

test('anything changed fails: the text, a signed header, what was signed', async () => {
  const good = signed();
  assert.equal(await result(good.replace('5.36', '9.36')), 'fail');
  assert.equal(await result(good.replace('Your\r\n order', 'My order')), 'fail');
  assert.equal(await result(good.replace('X: y', 'From: Other <b@shop.test>')), 'fail', 'a second sender below the first');
  assert.equal(await result(good.replace('X: y', 'X: z')), 'pass', 'a header that was not signed');
  assert.equal(await result(signed({ h: 'subject' })), 'fail', 'the sender is not covered');
});

test('what cannot be checked is said, not guessed', async () => {
  assert.equal(await result(signed(), 'other.test'), 'none');
  assert.equal(await result(signed(), 'notshop.test'), 'none');
  assert.equal(await result(`From: a@shop.test\r\n\r\n${BODY}`), 'none');
  assert.equal(await result(signed({ s: 'missing' })), 'gone');
  assert.equal(await result(signed({ s: 'old' })), 'gone');
  assert.deepEqual(await check(Buffer.from(signed({ s: 'down' })), 'shop.test'), { result: 'dns_error', reason: 'ETIMEOUT' });
});
