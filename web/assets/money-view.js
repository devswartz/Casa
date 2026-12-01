/*
 * Money. The whole page is one question — "where does the household stand" —
 * so net worth is the only big number, and everything else is a supporting
 * row. Shaped by src/money.ts; nothing here knows what a cent is.
 *
 * This surface costs a passkey to open. The grant lasts fifteen minutes, so
 * the page is allowed to assume it will be read, not glanced at.
 */
import { detailHead, esc, rowsHtml, statsHtml } from './parts.js?v=25';
import { svg } from './icons.js?v=25';

export function moneyHtml(d) {
  return `<div class="hero">
      <span class="main"${d.breakdowns?.['net-worth'] ? ' data-go="money/net-worth"' : ''}>
        <em>Net worth${d.breakdowns?.['net-worth'] ? svg('chevron_right') : ''}</em>
        <b>${esc(d.net)}</b></span>
      ${d.liquid ? `<span class="aside"${d.breakdowns?.liquid ? ' data-go="money/liquid"' : ''}>
        <em>Liquid${d.breakdowns?.liquid ? svg('chevron_right') : ''}</em>
        <b>${esc(d.liquid)}</b></span>` : ''}
    </div>
    ${statsHtml(d.stats)}
    ${d.spend ? `<section class="block">
      <h3>Spending<span>${esc(d.spend.label)} · ${esc(d.spend.total)}</span></h3>
      ${rowsHtml(d.spend.rows, 'cat')}
    </section>` : ''}
    <section class="block">
      <h3>Accounts</h3>
      ${rowsHtml(d.accounts)}
    </section>
    ${d.recent.length ? `<section class="block">
      <h3>Recent<span>this month</span></h3>
      ${rowsHtml(d.recent)}
    </section>` : ''}
    ${d.note ? `<p class="note">${esc(d.note)}</p>` : ''}`;
}

/**
 * One category, opened from the Spending list. Every transaction behind the
 * number, newest first — the whole point of tapping the row is to find the
 * charge you did not recognise, so nothing is summarised or truncated here.
 */
export function moneyCategoryHtml(c) {
  const caption = c.caption
    ?? `${c.label} · ${c.total} · ${c.count} transaction${c.count === 1 ? '' : 's'}`;
  return `${detailHead(c.name, caption, 'Money')}
    <section class="block">
      ${rowsHtml(c.rows)}
    </section>`;
}

/** What the tab shows before the passkey, and after a refusal. */
export function moneyLockedHtml(msg) {
  return `<div class="locked">
    <b>Money is locked</b>
    <p>${esc(msg || 'This tab asks for your passkey every fifteen minutes.')}</p>
    <button data-unlock="1" type="button">Unlock with a passkey</button>
  </div>`;
}
