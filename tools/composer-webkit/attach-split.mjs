/*
 * Devon, 2026-12-02, desktop, Claude page, wide split layout: "I added a csv
 * attachment, and didn't enter any text. When I pressed send, it flipped the
 * chat to the left side and moved the projects to the right. Clicking send
 * would not send the attachment until I entered some text."
 *
 * Two bugs. casa refused a message with a file and no text (`empty_prompt`
 * ignored files). And the refusal's banner was PREPENDED into
 * #view-claude.split, a two-column grid, so it took the 340px projects cell
 * and pushed the projects into the chat's column and the chat onto a row
 * below: the panes "swapped".
 *
 *   npm run build   # the mock refuses with the server's real rule, dist/claude.js emptyPrompt
 *   npm i --no-save playwright@1.65.2 && npx playwright install chromium   # once
 *   node tools/composer-webkit/attach-split.mjs web
 *
 * Desktop Chromium at 1400×830. Against origin/main at 6b5586f (its web/, and
 * OLD_RULE=1 for its server rule) it scores 9 failures: the file-only send is
 * refused, the panes swap (projects 728px wide at x=636, chat 350px at x=264),
 * and the CSV rides along with the next text message — Devon's screenshot.
 * After the fix, 0. Exit status is the number of failures. Not part of
 * `npm test` (Playwright is not a dependency).
 */
import { chromium } from 'playwright';
import { startMock } from './mock.mjs';
// OLD_RULE=1: origin/main's rule (files ignored), for the before half of the evidence.
const emptyPrompt = process.env.OLD_RULE ? (b) => !String(b.text ?? '').trim() && !(b.images ?? []).length : (await import('../../dist/claude.js')).emptyPrompt;

const webroot = process.argv[2] || 'web';
// The server's refusal, word for word as src/claude-routes.ts sends it (detail added with this fix).
const T = await startMock(webroot, { sendDelay: 50, validate: (b) => (emptyPrompt(b) ? { error: 'empty_prompt', detail: 'type a message or attach an image or file' } : null) });
let fails = 0;
const check = (name, ok, detail = '') => { if (!ok) fails++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`); };

const browser = await chromium.launch();
const page = await (await browser.newContext({ viewport: { width: 1400, height: 830 } })).newPage();
page.on('pageerror', (e) => { fails++; console.log('PAGEERROR', e.message); });
const TA = '#cl-comp textarea[data-input]';
await page.goto(T.url + '/#claude/s1');
await page.waitForSelector(TA);
await page.waitForTimeout(400);

/** Where the two panes are: the projects column must stay left of the chat, side by side. */
const layout = () => page.evaluate(() => {
  const box = (el) => { const r = el?.getBoundingClientRect(); return r ? { l: Math.round(r.left), t: Math.round(r.top + scrollY), w: Math.round(r.width) } : null; };
  return { side: box(document.getElementById('cl-side')), main: box(document.querySelector('#view-claude > .cmain')) };
});
const before = await layout();
check('split layout to start with: projects left, chat right', before.side && before.main && before.side.l < before.main.l && before.side.w < before.main.w, JSON.stringify(before));
const same = (a) => a.side && a.main && a.side.l === before.side.l && a.side.w === before.side.w && a.main.l === before.main.l && a.main.w === before.main.w;

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const attach = (name, mimeType, buffer) => page.setInputFiles('#cl-comp input[data-attach]', { name, mimeType, buffer });
const send = async () => { await page.click('#cl-comp [data-send]'); await page.waitForTimeout(500); };
const val = () => page.inputValue(TA);

for (const [name, prep, want] of [
  ['file only', () => attach('back-pressure.csv', 'text/csv', Buffer.from('a,b\n1,2\n')), (s) => s.files.join() === 'back-pressure.csv' && !s.text],
  ['text only', () => page.fill(TA, 'just words'), (s) => s.text === 'just words' && !s.files.length && !s.images],
  ['image only', () => attach('shot.png', 'image/png', PNG), (s) => s.images === 1 && !s.text],
]) {
  T.sends.length = 0;
  await prep();
  await page.waitForTimeout(300);
  await send();
  const banner = await page.$eval('.banner', (b) => b.textContent).catch(() => '');
  check(`${name}: sent`, T.sends.length === 1 && want(T.sends[0]), JSON.stringify(T.sends) + (banner ? ` banner=${JSON.stringify(banner)}` : ''));
  check(`${name}: composer emptied`, (await val()) === '' && !(await page.$('#cl-comp .chipf, #cl-comp .cthumb')));
  const after = await layout();
  check(`${name}: layout unchanged`, same(after), JSON.stringify(after));
}

// A send casa refuses (the server's answer, whatever it is): the reason is shown, beside Send too, and the panes stay put.
T.sendFail = 1; T.sends.length = 0;
await page.fill(TA, 'refused one');
await send();
const banner = await page.$eval('.banner', (b) => b.textContent).catch(() => '');
const note = await page.$eval('#cl-comp .cnote.warn', (b) => b.textContent).catch(() => '');
check('refused send: banner says why', /Not sent/.test(banner), JSON.stringify(banner));
check('refused send: the reason is beside the composer too', /Not sent/.test(note), JSON.stringify(note));
check('refused send: text kept', (await val()) === 'refused one');
const after = await layout();
check('refused send: layout unchanged with a banner up', same(after), JSON.stringify(after));
const bb = await page.$eval('.banner', (b) => { const r = b.getBoundingClientRect(); return { l: Math.round(r.left), w: Math.round(r.width) }; }).catch(() => null);
check('refused send: the banner spans both columns', bb && bb.l < before.side.l + before.side.w / 2 && bb.l + bb.w > before.main.l + before.main.w / 2, JSON.stringify(bb));

console.log(`\n${fails} failure(s)`);
await browser.close(); T.close();
process.exit(fails);
