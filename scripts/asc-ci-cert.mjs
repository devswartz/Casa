#!/usr/bin/env node
// asc-ci-cert.mjs: find, record and revoke ONLY the development certificate this CI run created.
//
// Casa shares its Apple developer team with other projects (Notivelo). Every Apple Development
// certificate minted through the App Store Connect API is named "Apple Development: Created via API",
// whoever minted it, so a name never says whose a cert is. On 2026-12-05 a name-based cleanup revoked
// Notivelo's reusable CI cert 2K2B4WXJYJ. The rule here: a cert is Casa's only if
//   (1) its DER bytes are exactly the leaf certificate that signed THIS run's archive, and
//   (2) its id was absent from the list taken just before this run's archive step.
// Anything else is refused, never revoked. See docs/ops/apple-portal-automation.md,
// "Shared team: revoke only what Casa created".
//
//   node asc-ci-cert.mjs snapshot <before.json>
//   node asc-ci-cert.mjs identify <before.json> <path/to/X.xcarchive> <record.json>
//   node asc-ci-cert.mjs revoke-own <record.json>
//   node asc-ci-cert.mjs --self-test
//
// Env: ASC_KEY_PATH (the .p8), ASC_KEY_ID, ASC_ISSUER_ID; GITHUB_RUN_ID / GITHUB_REPOSITORY are
// copied into the record. Prints ids and fingerprints only, never key material or tokens.
// identify and revoke-own never fail the job: a refusal is a ::warning:: and exit 0 (the build is
// fine; the cert just stays for a human to look at).
import { createSign, createPrivateKey, createHash } from 'node:crypto';
import { readFileSync, writeFileSync, mkdtempSync, readdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const DEV_TYPES = ['DEVELOPMENT', 'IOS_DEVELOPMENT'];
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const der = (c) => Buffer.from(c.attributes.certificateContent || '', 'base64');

/** Pure decision: which cert (if any) is provably this run's own. */
export function decide({ beforeIds, after, leafDer }) {
  const leafSha = sha256(leafDer);
  const matches = after.filter((c) => c.attributes.certificateContent && sha256(der(c)) === leafSha);
  const base = { leaf_sha256: leafSha, created_in_run: false, id: null };
  if (matches.length !== 1) return { ...base, reason: `${matches.length} certificates match the archive's signing cert (need exactly 1)` };
  const c = matches[0];
  const info = { id: c.id, sha256: leafSha, serialNumber: c.attributes.serialNumber, certificateType: c.attributes.certificateType, name: c.attributes.name, expirationDate: c.attributes.expirationDate };
  if (!DEV_TYPES.includes(c.attributes.certificateType)) return { ...base, ...info, id: null, reason: `signing cert ${c.id} is ${c.attributes.certificateType}, not a development cert` };
  if (beforeIds.includes(c.id)) return { ...base, ...info, id: null, reason: `signing cert ${c.id} already existed before this run (a stable identity): not this run's to revoke` };
  return { ...base, ...info, created_in_run: true, reason: 'signing cert appeared during this run and signed its archive' };
}

function jwt() {
  const { ASC_KEY_PATH, ASC_KEY_ID, ASC_ISSUER_ID } = process.env;
  if (!ASC_KEY_PATH || !ASC_KEY_ID || !ASC_ISSUER_ID) throw new Error('ASC_KEY_PATH, ASC_KEY_ID and ASC_ISSUER_ID must be set');
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const head = b64({ alg: 'ES256', kid: ASC_KEY_ID, typ: 'JWT' });
  const body = b64({ iss: ASC_ISSUER_ID, iat: now, exp: now + 900, aud: 'appstoreconnect-v1' });
  const sig = createSign('SHA256').update(`${head}.${body}`)
    .sign({ key: createPrivateKey(readFileSync(ASC_KEY_PATH, 'utf8')), dsaEncoding: 'ieee-p1363' }).toString('base64url');
  return `${head}.${body}.${sig}`;
}
async function api(method, path) {
  const r = await fetch(`https://api.appstoreconnect.apple.com${path}`, { method, headers: { Authorization: `Bearer ${jwt()}` } });
  if (method === 'DELETE') return r;
  if (!r.ok) throw new Error(`${method} ${path} -> HTTP ${r.status}: ${(await r.text()).slice(0, 300)}`);
  return r.json();
}
export const listCerts = async () => (await api('GET', '/v1/certificates?limit=200')).data;

/** The leaf certificate that signed the archive's app, as DER bytes (macOS codesign). */
function leafFromArchive(archive) {
  const appsDir = join(archive, 'Products', 'Applications');
  const apps = readdirSync(appsDir).filter((n) => n.endsWith('.app'));
  if (apps.length !== 1) throw new Error(`expected one .app in ${appsDir}, found ${apps.length}`);
  const dir = mkdtempSync(join(tmpdir(), 'cert-'));
  execFileSync('codesign', ['-d', `--extract-certificates=${join(dir, 'c')}`, join(appsDir, apps[0])], { stdio: ['ignore', 'ignore', 'pipe'] });
  return readFileSync(join(dir, 'c0')); // c0 = leaf, c1.. = intermediates/root
}

const warn = (m) => console.log(`::warning::${m}`);

async function main(argv) {
  const [cmd, ...a] = argv;
  if (cmd === '--self-test') return selfTest();
  if (cmd === 'snapshot') {
    const certs = await listCerts();
    writeFileSync(a[0], JSON.stringify({ taken_at: new Date().toISOString(), ids: certs.map((c) => c.id) }, null, 1));
    console.log(`snapshot: ${certs.length} certificates before the archive`);
    return 0;
  }
  if (cmd === 'identify') {
    const [beforePath, archive, out] = a;
    let rec;
    try {
      const beforeIds = JSON.parse(readFileSync(beforePath, 'utf8')).ids;
      if (!Array.isArray(beforeIds)) throw new Error('no before snapshot');
      rec = decide({ beforeIds, after: await listCerts(), leafDer: leafFromArchive(archive) });
    } catch (e) {
      rec = { id: null, created_in_run: false, reason: `could not identify: ${e.message}` };
    }
    rec = { ...rec, run_id: process.env.GITHUB_RUN_ID || null, repository: process.env.GITHUB_REPOSITORY || null, recorded_at: new Date().toISOString() };
    writeFileSync(out, JSON.stringify(rec, null, 1));
    if (rec.created_in_run) console.log(`this run created and signed with ${rec.id} (sha256 ${rec.sha256.slice(0, 16)}…)`);
    else warn(`no cert recorded as this run's own: ${rec.reason}`);
    return 0;
  }
  if (cmd === 'revoke-own') {
    let rec;
    try { rec = JSON.parse(readFileSync(a[0], 'utf8')); } catch (e) { warn(`no record (${e.message}); revoking nothing`); return 0; }
    if (!rec.created_in_run || !rec.id || !rec.sha256) { warn(`record is not a cert this run created (${rec.reason}); revoking nothing`); return 0; }
    // Re-read that one id and re-check the bytes, so a stale or edited record cannot point elsewhere.
    let cur;
    try { cur = (await api('GET', `/v1/certificates/${rec.id}`)).data; } catch (e) { warn(`cannot re-read ${rec.id} (${e.message}); revoking nothing`); return 0; }
    if (sha256(der(cur)) !== rec.sha256 || !DEV_TYPES.includes(cur.attributes.certificateType)) { warn(`${rec.id} no longer matches the recorded cert; revoking nothing`); return 0; }
    const r = await api('DELETE', `/v1/certificates/${rec.id}`);
    if (r.status === 204) console.log(`revoked ${rec.id}, the development cert this run created (its private key dies with this runner)`);
    else warn(`DELETE ${rec.id} -> HTTP ${r.status}; left in place (CT105 cert-cleanup.mjs can retry from the casa-signing-cert artifact)`);
    return 0;
  }
  console.error('usage: asc-ci-cert.mjs snapshot <before.json> | identify <before.json> <archive> <record.json> | revoke-own <record.json> | --self-test');
  return 2;
}

function selfTest() {
  const mk = (id, bytes, type = 'DEVELOPMENT') => ({ id, attributes: { certificateType: type, name: 'Apple Development: Created via API', certificateContent: Buffer.from(bytes).toString('base64'), serialNumber: id + 'SN', expirationDate: '2027-12-05T00:00:00Z' } });
  const ours = mk('OURS', 'leaf-ours'), theirs = mk('THEIRS', 'leaf-notivelo'), dist = mk('DIST', 'leaf-dist', 'DISTRIBUTION');
  const cases = [
    ['ours minted this run', { beforeIds: ['THEIRS', 'DIST'], after: [theirs, dist, ours], leafDer: Buffer.from('leaf-ours') }, 'OURS'],
    ['another project\'s cert, same name, never chosen', { beforeIds: ['DIST'], after: [theirs, dist, ours], leafDer: Buffer.from('leaf-ours') }, 'OURS'],
    ['signing cert existed before the run (stable identity)', { beforeIds: ['OURS'], after: [ours, theirs], leafDer: Buffer.from('leaf-ours') }, null],
    ['signing cert not in the list', { beforeIds: [], after: [theirs], leafDer: Buffer.from('leaf-ours') }, null],
    ['signing cert is a distribution cert', { beforeIds: [], after: [dist], leafDer: Buffer.from('leaf-dist') }, null],
    ['two certs with identical bytes', { beforeIds: [], after: [ours, { ...ours, id: 'DUP' }], leafDer: Buffer.from('leaf-ours') }, null],
    ['cert with no content', { beforeIds: [], after: [{ id: 'X', attributes: { certificateType: 'DEVELOPMENT' } }], leafDer: Buffer.from('') }, null],
  ];
  let bad = 0;
  for (const [name, input, want] of cases) {
    const got = decide(input);
    const ok = got.id === want && got.created_in_run === (want !== null);
    if (!ok) bad++;
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${name} -> ${got.id} (${got.reason})`);
  }
  console.log(bad ? `${bad} of ${cases.length} failed` : `all ${cases.length} passed`);
  return bad ? 1 : 0;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main(process.argv.slice(2)).then((c) => process.exit(c), (e) => { console.error(e.message); process.exit(1); });
}
