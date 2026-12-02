/*
 * Only `.on` decides which tab's view is on screen.
 *
 * Each view's layout rules are id selectors (#view-claude.split{display:grid},
 * #view-home.on:has(> .house){display:grid}), and an id outranks the class rule
 * .view{display:none}. One of them was not gated on .on, so on a computer the
 * Claude page stayed on screen under every other tab (Devon, 2026-12-02: "it
 * inserts the claude elements inside that page"). Nothing errored. The fix is
 * one !important rule in styles.css; this keeps it there, and keeps every
 * view's display rule visible to review. tools/navleak/repro.mjs is the
 * in-browser half (desktop Chromium and iPhone WebKit).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

const dir = new URL('../web/assets/', import.meta.url);
const css = Object.fromEntries(readdirSync(dir).filter((f) => f.endsWith('.css')).map((f) => [f, readFileSync(new URL(f, dir), 'utf8')]));
const flat = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '');

/** Every rule as [selector, body], with @media wrappers flattened away. */
function rules(src) {
  const out = [];
  const re = /([^{}]+)\{([^{}]*)\}/g;
  for (let m; (m = re.exec(flat(src).replace(/@media[^{]*\{/g, '')));) out.push([m[1].trim(), m[2]]);
  return out;
}

test('styles.css hides every view that is not .on, over any id rule', () => {
  const guard = rules(css['styles.css']).find(([sel]) => sel.split(',').map((s) => s.trim()).includes('.view:not(.on)'));
  assert.ok(guard, '.view:not(.on) rule missing from styles.css');
  assert.match(guard[1], /display\s*:\s*none\s*!important/);
});

test('the guard is not undone: nothing else uses !important on a view\'s display', () => {
  for (const [f, src] of Object.entries(css)) {
    for (const [sel, body] of rules(src)) {
      for (const one of sel.split(',')) {
        const subject = one.trim().split(/\s*[\s>+~]\s*/).pop();
        if (!/^(\.view|#view-[\w-]+)/.test(subject) || /:not\(\.on\)/.test(subject)) continue;
        assert.doesNotMatch(body, /display\s*:[^;]*!important/, `${f}: ${one.trim()}`);
      }
    }
  }
});

test('the Claude split layout is still an id rule (what the guard exists for)', () => {
  // If this ever stops matching, the first test still guards; this one only
  // documents the case that broke.
  assert.ok(rules(css['claude.css']).some(([sel, body]) => /#view-claude\.split\b/.test(sel) && /display\s*:\s*grid/.test(body)));
});
