/*
 * Share on a recipe (docs/kitchen.md "Sharing a recipe"): casa makes the PDF
 * (GET …/recipes/:id/pdf) and the phone's share sheet gets the file itself.
 *
 * The share sheet only opens shortly after a tap, so where files can be shared
 * the PDF is fetched as soon as the recipe is on screen. If it still comes too
 * late, or something had to be left out, the button becomes "PDF ready, tap to
 * share". Where files cannot be shared (most desktops) it is downloaded.
 */
import { esc } from './parts.js?v=148';
import { svg } from './icons.js?v=148';
import { inCasaHub } from './library-viewer.js?v=148';

const TYPE = 'application/pdf';
const LEFT = { photo: 'The photo could not be read, so it is not in the PDF.', characters: 'Some characters could not be printed, so they are not in the PDF.' };

/** What is being shared: another recipe, servings, edit or photo needs another PDF. */
const keyOf = (r, want) => JSON.stringify([r.id, want ?? null, r.updated_at ?? null, r.photo ?? null]);
const canShareFiles = () => {
  try { return !!navigator.canShare?.({ files: [new File(['%PDF-'], 'recipe.pdf', { type: TYPE })] }); } catch { return false; }
};

export function createShare({ host, api, prepareMs = 600, timeoutMs = 30_000 }) {
  let key = null, url = null, timer = null;
  let job = null;   // the PDF being fetched or fetched: { key, promise, got }
  let state = {};   // { busy, ready, text, bad } for the recipe on screen
  let openedAt = 0;

  const inner = () => `<button type="button" class="kbtn pri" data-share aria-busy="${!!state.busy}">${svg('ios_share')}<span>${state.busy ? 'Making the PDF…' : state.ready ? 'PDF ready, tap to share' : 'Share'}</span></button>
    ${state.text ? `<p class="knote${state.bad ? ' bad' : ''}" role="${state.bad ? 'alert' : 'status'}">${esc(state.text)}</p>` : ''}`;
  /** Only this box is redrawn, so a date being picked further down stays. */
  function set(next) {
    state = next;
    const box = host()?.querySelector('[data-share-box]');
    if (!box) return;
    const focused = box.contains(document.activeElement);
    box.innerHTML = inner();
    if (focused) box.querySelector('[data-share]').focus({ preventScroll: true });
  }

  async function load() {
    const stop = new AbortController();
    const t = setTimeout(() => stop.abort(), timeoutMs);
    try {
      const r = await api(url, { signal: stop.signal });
      if (!r.ok) {
        const d = await r.json().catch(() => null);
        throw new Error(d?.error && d.error !== 'not_found' ? d.error : r.status === 404 ? 'the recipe was not found (it may have been deleted).' : `casa answered HTTP ${r.status}.`);
      }
      const blob = await r.blob();
      if (await blob.slice(0, 5).text() !== '%PDF-') throw new Error('casa did not answer with a PDF.');
      const name = /filename\*=UTF-8''([^;]+)/.exec(r.headers.get('Content-Disposition') || '')?.[1];
      return { file: new File([blob], name ? decodeURIComponent(name) : 'Recipe.pdf', { type: TYPE }),
        left: (r.headers.get('X-Casa-Left-Out') || '').split(',').map((x) => LEFT[x]).filter(Boolean).join(' ') };
    } catch (e) {
      if (stop.signal.aborted) throw new Error('casa took too long. Try again.');
      throw e instanceof TypeError ? new Error("casa can't be reached.") : e;
    } finally { clearTimeout(t); }
  }
  /** One fetch per PDF; a failed one is forgotten, so the next tap tries again. */
  function prepare() {
    if (job?.key === key) return job;
    const j = { key, got: null };
    j.promise = load().then((got) => (j.got = got), (e) => { if (job === j) job = null; throw e; });
    j.promise.catch(() => {}); // told when it is tapped
    return (job = j);
  }

  function download(file) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(file); a.download = file.name;
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
  }

  function open({ file, left }) {
    const mine = key;
    openedAt = Date.now();
    set({ text: left });
    // Not awaited by the button: some iPhones never settle this promise.
    navigator.share({ files: [file] }).catch((e) => {
      if (key !== mine || e?.name === 'AbortError') return; // closed without sending
      if (e?.name === 'NotAllowedError') return set({ ready: true, text: left });
      if (e?.name === 'InvalidStateError') return set({ bad: true, text: 'The phone says a share sheet is still open. Close it, or close casa and open it again.' });
      set({ bad: true, text: `The PDF could not be shared: ${e?.message || e}` });
    });
  }

  async function tap() {
    if (state.busy || Date.now() - openedAt < 700) return; // a double tap
    const files = canShareFiles();
    if (!files && inCasaHub()) return set({ bad: true, text: 'This version of the Casa app cannot send files. Open casa in Safari to share the recipe.' });
    const mine = key, told = state.ready;
    clearTimeout(timer);
    const j = prepare();
    if (files && j.got && (told || !j.got.left)) return open(j.got);
    set({ busy: true });
    let got;
    try { got = await j.promise; } catch (e) { if (key === mine) set({ bad: true, text: `The PDF could not be made: ${e?.message || e}` }); return; }
    if (key !== mine) return; // another recipe or other servings by now
    if (!files) { download(got.file); return set({ text: `Downloaded “${got.file.name}”. ${got.left}`.trim() }); }
    if (got.left) return set({ ready: true, text: got.left });
    open(got);
  }

  return {
    /** The button for the recipe on screen; fetches its PDF once the servings have settled. */
    html(r, want) {
      const k = keyOf(r, want);
      if (k !== key) {
        key = k; state = {};
        url = `/api/v1/kitchen/recipes/${r.id}/pdf${want ? `?servings=${want}` : ''}`;
        clearTimeout(timer);
        if (canShareFiles()) timer = setTimeout(prepare, prepareMs);
      }
      return `<div class="kshare" data-share-box>${inner()}</div>`;
    },
    tap,
    /** Left the recipe: nothing late may open a sheet over another page. */
    stop() { clearTimeout(timer); key = null; job = null; state = {}; },
  };
}
