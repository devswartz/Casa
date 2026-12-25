/*
 * The one place the browser tests find playwright and Chromium.
 *
 * Without them a browser test FAILS, saying what to install: a skip reads as a
 * pass, and CT105 ran that way with the wrong Chromium build installed. It is
 * skipped only with CASA_BROWSER_TESTS=skip, or outside a git checkout (the
 * image build in the Dockerfile, which has no browser).
 *
 * playwright is taken from PLAYWRIGHT_FROM (a folder with
 * node_modules/playwright), this repo, or /home/agent/x32-simulator, preferring
 * a copy whose Chromium is installed.
 */
import { test } from 'node:test';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = fileURLToPath(new URL('..', import.meta.url));

let found = null;
let installed = false;
for (const from of [process.env.PLAYWRIGHT_FROM, REPO, '/home/agent/x32-simulator'].filter(Boolean)) {
  try {
    const require = createRequire(join(from, 'package.json'));
    const p = require('playwright');
    const cli = join(require.resolve('playwright/package.json'), '..', 'cli.js');
    installed = existsSync(p.chromium.executablePath());
    if (installed || !found) found = { p, cli };
    if (installed) break;
  } catch { /* not in this folder */ }
}

export const pw = found?.p ?? null;

const missing = installed ? null : found
  ? `Chromium is not installed for playwright (expected ${found.p.chromium.executablePath()}). Run: node ${found.cli} install chromium`
  : 'playwright was not found. Point PLAYWRIGHT_FROM at a folder with node_modules/playwright.';

const optOut = process.env.CASA_BROWSER_TESTS === 'skip' ? 'CASA_BROWSER_TESTS=skip'
  : !existsSync(join(REPO, '.git')) ? 'not a git checkout (image build)' : null;

/** `test()` for a test that needs the browser. */
export function browserTest(name, opts, fn) {
  if (typeof opts === 'function') [opts, fn] = [{}, opts];
  if (!missing) return test(name, opts, fn);
  if (optOut) return test(name, { ...opts, skip: `${optOut}; ${missing}` }, fn);
  return test(name, opts, () => { throw new Error(`${missing} (or set CASA_BROWSER_TESTS=skip to skip on purpose)`); });
}
