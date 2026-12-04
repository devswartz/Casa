// Renders the Docs reader against the REAL store (dist/docs.js) behind a mocked casa:
// list, a long doc with the outline open, a wide table on a 390px phone, find, dark.
//   npm run build && node tools/docs-render/shots.mjs [outdir]     needs `playwright` resolvable.
import { chromium } from 'playwright';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startMock } from '../movies-render/mock.mjs';
import { Docs } from '../../dist/docs.js';

const here = dirname(fileURLToPath(import.meta.url));
const out = process.argv[2] || '/home/agent/shots-docs';
mkdirSync(out, { recursive: true });
const data = mkdtempSync(join(tmpdir(), 'docs-shots-'));
const docs = new Docs({ repoDir: join(here, '../../docs'), dataDir: data });
const png = (c) => `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="220"><rect width="640" height="220" fill="${c}"/><text x="320" y="118" fill="#fff" font-size="30" text-anchor="middle" font-family="sans-serif">architecture.svg</text></svg>`;
mkdirSync(join(data, 'docs/img'), { recursive: true });
writeFileSync(join(data, 'docs/img/arch.svg'), png('#2b6cb0'));
await docs.publish({ name: 'handoff-demo', title: 'Handoff: Docs reader', source: 'manager 3e1704af', text: `# Handoff: Docs reader

Status of the **Docs reader**. See the [map review](../map-review.md) and [the outline](#wide-table).

- [x] server routes
- [x] renderer
- [ ] Devon reads it on his phone

## Wide table

| Surface | Route | Auth | Notes that are long enough to need wrapping on a phone screen |  Owner | Since | Status | Extra column |
|---|---|:-:|---|---|---|---|---|
| Docs list | GET /api/v1/docs | admin | Lists every readable document in every configured root, newest first | manager | 2026-12-04 | live | one |
| Doc file | GET /api/v1/docs/file | admin | Returns the text and title | manager | 2026-12-04 | live | two |

## Code

\`\`\`bash
scripts/casa-doc docs/map-review.md "Map review" --name map-review
# prints the casa link
\`\`\`

<details><summary>Raw HTML works</summary>

Inside <b>details</b>. <script>alert(1)</script>

</details>
` });
const doc = await docs.read('published/handoff-demo.md');
const NOW = Date.now();
const extra = async ({ req, res, u, p, json }) => {
  if (p === '/api/v1/lab') { json(res, 200, { panels: [], actions: [], links: [{ key: 'maintenance', label: 'Maintenance' }, { key: 'docs', label: 'Docs' }], generated: NOW }); return true; }
  if (p === '/api/v1/docs') { json(res, 200, await docs.list()); return true; }
  if (p === '/api/v1/docs/file') { try { json(res, 200, await docs.read(u.searchParams.get('id'))); } catch (e) { json(res, e.status || 500, { error: e.code }); } return true; }
  if (p === '/api/v1/docs/raw') { try { const i = await docs.readImage(u.searchParams.get('id')); res.writeHead(200, { 'content-type': i.type }); res.end(i.data); } catch { res.writeHead(404); res.end(); } return true; }
  return false;
};
const T = await startMock('web', { surfaces: ['metrics', 'apps', 'media'], extra });
const browser = await chromium.launch();
const shot = async (page, name, o = {}) => { await page.waitForTimeout(500); await page.screenshot({ path: `${out}/${name}.png`, ...o }); };
const phone = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true };
{
  const page = await (await browser.newContext(phone)).newPage();
  page.on('pageerror', (e) => console.log('PAGEERROR', e.message));
  await page.goto(T.url + '/#lab'); await page.waitForSelector('.plinks a');
  await shot(page, '0-lab-link');
  await page.click('.plinks a[href="#docs"]'); await page.waitForSelector('.drow');
  await shot(page, '1-list');
  await page.goto(T.url + '/#docs/repo/map-review.md'); await page.reload(); await page.waitForSelector('.dmd');
  await shot(page, '2-long-doc');
  await page.click('[data-toc]'); await shot(page, '3-outline');
  await page.click('[data-toc]');
  await page.fill('[data-find]', '').catch(() => {});
  await page.click('[data-find]'); await page.fill('[data-fq]', 'Life360'); await shot(page, '4-find');
  await page.goto(T.url + '/#docs/published/handoff-demo.md'); await page.waitForSelector('.dmd .dtbl');
  await page.evaluate(() => document.querySelector('.dtbl').scrollIntoView());
  await shot(page, '5-wide-table-phone');
  const wide = await page.evaluate(() => { const t = document.querySelector('.dtbl'); return { scroll: t.scrollWidth, client: t.clientWidth, page: document.documentElement.scrollWidth, view: innerWidth }; });
  console.log('table', wide);
  await page.goto(T.url + '/#docs'); await page.waitForSelector('.drow'); await shot(page, '6-list-recent');
  await page.close();
}
{
  const page = await (await browser.newContext({ viewport: { width: 1100, height: 900 }, colorScheme: 'dark' })).newPage();
  await page.goto(T.url + '/#docs/published/handoff-demo.md'); await page.waitForSelector('.dmd');
  await shot(page, '7-desktop-dark');
}
await browser.close(); T.close?.();
console.log('done', out);
