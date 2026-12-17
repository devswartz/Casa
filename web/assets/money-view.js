/*
 * Money. The whole page is one question — "where does the household stand" —
 * so net worth is the only big number, and everything else is a supporting
 * row. Shaped by src/money.ts; nothing here knows what a cent is.
 *
 * This surface costs a passkey to open. The grant lasts fifteen minutes, so
 * the page is allowed to assume it will be read, not glanced at.
 */
import { detailHead, esc, rowsHtml, statsHtml } from './parts.js?v=101';
import { svg } from './icons.js?v=101';

export function moneyHtml(d, m = d.month) {
  return `<div class="hero">
      <span class="main"${d.breakdowns?.['net-worth'] ? ' data-go="money/net-worth"' : ''}>
        <em>Net worth${d.breakdowns?.['net-worth'] ? svg('chevron_right') : ''}</em>
        <b>${esc(d.net)}</b></span>
      ${d.liquid ? `<span class="aside"${d.breakdowns?.liquid ? ' data-go="money/liquid"' : ''}>
        <em>Liquid${d.breakdowns?.liquid ? svg('chevron_right') : ''}</em>
        <b>${esc(d.liquid)}</b></span>` : ''}
    </div>
    ${statsHtml(d.stats)}
    ${m ? monthHtml(m) : ''}
    <section class="block">
      <h3>Accounts</h3>
      ${rowsHtml(d.accounts)}
    </section>
    ${d.note ? `<p class="note">${esc(d.note)}</p>` : ''}`;
}

/** "2026-11" → "November 2026", for a month the page has not heard back on. */
export const monthName = (key) => {
  const [y, mo] = String(key).split('-').map(Number);
  return new Date(Date.UTC(y, mo - 1, 15))
    .toLocaleString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });
};

/** The month `n` away from `key`. */
export const shiftMonth = (key, n) => {
  const [y, mo] = String(key).split('-').map(Number);
  const d = new Date(Date.UTC(y, mo - 1 + n, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
};

/**
 * What the month part of the page shows while a month is on its way: its
 * name and its arrows, so a quick run of taps back never waits on the
 * network to know where it is. `now` is this month's key.
 */
export const monthStub = (key, now) => ({
  key, label: monthName(key), current: key === now, loading: true,
  prev: shiftMonth(key, -1), next: key >= now ? null : shiftMonth(key, 1),
});

/**
 * ‹ November 2026 › — the arrows are real buttons with the month they go to,
 * so nothing on the client counts months. An arrow with nowhere to go (no
 * month later than this one, nothing in Sure before the first) is shown
 * disabled rather than removed, so the label does not jump sideways.
 */
export function monthBarHtml(m) {
  const arrow = (to, icon, words) => `<button type="button" class="mb-go"${to ? ` data-month="${esc(to)}"` : ' disabled'}
      aria-label="${esc(to ? `${words}: ${monthName(to)}` : `No ${words.toLowerCase()} month`)}">${svg(icon)}</button>`;
  return `<nav class="monthbar" aria-label="Month">
    ${arrow(m.prev, 'chevron_left', 'Earlier')}
    <span class="mb-label"><b>${esc(m.label)}</b>${m.current ? '<s>this month</s>'
      : '<s data-month="" role="button" tabindex="0">back to this month</s>'}</span>
    ${arrow(m.next, 'chevron_right', 'Later')}
  </nav>`;
}

/**
 * One month: in and out, where it went, and every transaction. An error says
 * why in place of the figures — a month Sure would not give back is never
 * drawn as a month with nothing in it.
 */
export function monthHtml(m) {
  const bar = monthBarHtml(m);
  if (m.error) return `${bar}<p class="mb-err" role="alert">${esc(m.error)}</p>`;
  if (m.loading) return `${bar}<p class="empty">loading ${esc(m.label)}…</p>`;
  const none = !m.list?.rows?.length;
  return `${bar}
    ${m.warning ? `<p class="mb-err" role="alert">${esc(m.warning)}</p>` : ''}
    ${statsHtml(m.stats)}
    ${m.spend ? `<section class="block">
      <h3>Spending<span>${esc(m.spend.label)} · ${esc(m.spend.total)}</span></h3>
      ${rowsHtml(m.spend.rows, 'cat')}
    </section>` : ''}
    ${none ? `<p class="empty">Sure has no transactions dated in ${esc(m.label)}.</p>`
      : `<section class="block">
      <h3>${esc(m.list.title)}<span>${esc(m.list.caption)}</span></h3>
      ${rowsHtml(m.list.rows)}
    </section>`}`;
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
