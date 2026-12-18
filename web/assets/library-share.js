/*
 * The page behind an open Library link (/s/<token>, src/library-routes.ts).
 * Standalone: no Casa shell, no session, no other item reachable. It reads its
 * one revision's details from the page itself and shows the same viewer the
 * app does, plus Download (already in the HTML) and a Share button.
 */
import { mountViewer, wireThumbs } from './library-viewer.js?v=111';

const main = document.getElementById('libshare');
let cfg = null;
try { cfg = JSON.parse(main?.dataset.share || 'null'); } catch { /* shown below */ }
const host = main?.querySelector('[data-viewer]');
if (main?.dataset.bundle) {
  // A bundle page is plain HTML (the file list and Download all work without script); this only adds the share sheet.
  wireThumbs(main);
  if (navigator.share) {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'libbtn'; b.textContent = 'Share…';
    b.addEventListener('click', () => navigator.share({ url: location.href, title: document.title }).catch(() => {}));
    main.querySelector('header')?.append(b);
  }
} else if (!cfg || !host) {
  if (host) host.innerHTML = '<p class="liberr">This page is damaged; Download still works.</p>';
} else {
  wireThumbs(main);
  // The poster (the thumbnail, in the page's HTML) stays until the viewer replaces it.
  mountViewer(host, cfg);
  if (navigator.share) {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'libbtn'; b.textContent = 'Share…';
    b.addEventListener('click', () => navigator.share({ url: location.href, title: cfg.title }).catch(() => {}));
    main.querySelector('header')?.append(b);
  }
}
