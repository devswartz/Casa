/*
 * "Add to shopping list" on a recipe: a bottom sheet to tick which ingredients to
 * add. Nothing is ticked at first and nothing is added until "Add selected".
 * openPicker({ rows: [{ index, raw, line, grp }], onAdd(rows), marks }), `line` being lineHtml's:
 * `marks` (a promise of { index: text }) says what is on the list already: shown quietly, never ticked.
 * onAdd resolves → the sheet closes; it rejects → the reason shows in the sheet and
 * the ticks stay. A modal <dialog> on <body>, so a repaint of the page behind it
 * cannot reset it and it sits above the shell. Cancel, Escape or a tap outside closes.
 */
import { esc } from './parts.js?v=149';

/** One recipe line, the item in bold: the amount, the item, its details. No item: the words as written (the server was not sure). */
export function lineHtml(amount, { name, note }) {
  const a = amount ? `<span class="kamt">${esc(amount)}</span> ` : '';
  return name ? `${a}<b>${esc(name)}</b>${note ? `<small>, ${esc(note)}</small>` : ''}` : a + esc(note);
}

export function pickerHtml(rows) {
  let grp = null;
  const list = rows.map((r, n) => {
    const h = (r.grp || null) !== grp ? ((grp = r.grp || null) ? `<li class="kgrp">${esc(grp)}</li>` : '') : '';
    return `${h}<li><label><input type="checkbox" data-pick="${n}"><span>${r.line}<small class="kon" hidden></small></span></label></li>`;
  }).join('');
  return `<header><h3 id="kpick-t">Which do you need?</h3><button type="button" data-pick-all>Select all</button></header>
    <p class="kpick-note" role="status" hidden></p>
    <ul>${list}</ul>
    <p class="kpick-err" role="alert" hidden></p>
    <footer><button type="button" data-pick-cancel>Cancel</button><button type="button" data-pick-add disabled>Add selected (0)</button></footer>`;
}

export function openPicker({ rows, onAdd, marks = null, doc = globalThis.document }) {
  const box = doc.createElement('dialog');
  box.className = 'kpick';
  box.setAttribute('aria-labelledby', 'kpick-t');
  box.innerHTML = pickerHtml(rows);
  const boxes = [...box.querySelectorAll('[data-pick]')];
  const all = box.querySelector('[data-pick-all]'), add = box.querySelector('[data-pick-add]'), err = box.querySelector('.kpick-err');
  let busy = false;
  const close = () => { box.close(); box.remove(); };
  const sync = () => {
    const n = boxes.filter((b) => b.checked).length;
    add.textContent = busy ? 'Adding…' : `Add selected (${n})`;
    add.disabled = busy || !n;
    all.textContent = n === boxes.length ? 'Select none' : 'Select all';
    for (const b of [...boxes, all, box.querySelector('[data-pick-cancel]')]) b.disabled = busy;
  };
  box.addEventListener('change', sync);
  // Escape (shell.js leaves it to an open dialog): not while adding, the answer must be seen.
  box.addEventListener('cancel', (ev) => { ev.preventDefault(); if (!busy) close(); });
  box.addEventListener('click', async (ev) => {
    if (busy) return;
    // The sheet has no padding of its own, so a click on the dialog itself is the backdrop.
    if (ev.target === box || ev.target.closest('[data-pick-cancel]')) { close(); return; }
    if (ev.target.closest('[data-pick-all]')) {
      const on = boxes.some((b) => !b.checked);
      for (const b of boxes) b.checked = on;
      sync(); return;
    }
    if (!ev.target.closest('[data-pick-add]')) return;
    const chosen = rows.filter((_, n) => boxes[n].checked);
    if (!chosen.length) return;
    busy = true; err.hidden = true; sync();
    try { await onAdd(chosen); if (box.isConnected) close(); } catch (e) {
      busy = false; err.textContent = `Could not add them: ${e?.message || e}`; err.hidden = false; sync();
    }
  });
  marks?.then((on) => rows.forEach((r, n) => {
    if (!on[r.index]) return;
    const e = boxes[n].parentElement.querySelector('.kon'); e.textContent = on[r.index]; e.hidden = false;
  })).catch((e) => {
    const p = box.querySelector('.kpick-note');
    p.textContent = `Could not check your shopping list, so nothing is marked as on it: ${e?.message || e}`; p.hidden = false;
  });
  doc.body.appendChild(box);
  box.showModal();
  return { close: () => { if (box.isConnected) close(); } };
}
