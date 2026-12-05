/*
 * The Library's viewers and list helpers (docs/library.md), shared by the
 * app page (library-view.js) and the open share page (library-share.js).
 *
 *   model / cad  -> three.js (web/assets/vendor/three-viewer.js, loaded only here)
 *   dxf / svg    -> a pan/zoom drawing (an <img>, so a drawing can never run script)
 *   image, pdf   -> inline;  anything else -> Download
 *
 * FAILS VISIBLY: no WebGL, a failed conversion, a file that will not parse —
 * each shows what went wrong plus Download, never an empty box.
 */
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
export const CATS = [['all', 'All'], ['drawing', 'Drawings'], ['cad', 'CAD'], ['image', 'Images'], ['pdf', 'PDFs'], ['other', 'Other']];
export const EXPIRY = [['', 'Never expires'], ['1', '1 day'], ['7', '7 days'], ['30', '30 days']];
export const fmtSize = (n) => (n >= 1073741824 ? `${(n / 1073741824).toFixed(1)} GB` : n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} B`);
export const fmtDate = (ms) => new Date(ms).toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' });
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
export const TYPE_LABEL = { model: '3D', cad: '3D', dxf: 'Drawing', svg: 'Drawing', image: 'Image', pdf: 'PDF', none: 'File' };

/** Items matching the type chip and the search (title, note, tags, project, file name). */
export function filterItems(items, { q = '', cat = 'all' } = {}) {
  const words = String(q).toLowerCase().split(/\s+/).filter(Boolean);
  return items.filter((it) => {
    if (cat !== 'all' && it.head.category !== cat) return false;
    if (!words.length) return true;
    const hay = `${it.title} ${it.head.note} ${it.head.tags.join(' ')} ${it.head.tags.map((t) => `#${t}`).join(' ')} ${it.project} ${it.head.filename}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}
/** [[project, items]] with projects ordered by their newest item. */
export function groupByProject(items) {
  const m = new Map();
  for (const it of [...items].sort((a, b) => b.updated_at - a.updated_at)) {
    if (!m.has(it.project)) m.set(it.project, []);
    m.get(it.project).push(it);
  }
  return [...m.entries()];
}
export function chipsHtml(items, cat) {
  const n = (c) => (c === 'all' ? items.length : items.filter((it) => it.head.category === c).length);
  return CATS.filter(([c]) => c === 'all' || n(c) > 0 || c === cat)
    .map(([c, label]) => `<button type="button" class="libchip${c === cat ? ' on' : ''}" data-cat="${c}">${esc(label)} <i>${n(c)}</i></button>`).join('');
}
export function libraryListHtml(items, { q = '', cat = 'all' } = {}) {
  const shown = filterItems(items, { q, cat });
  if (!items.length) return '<p class="empty">Nothing saved yet. A manager saves files here with scripts/casa-save.</p>';
  if (!shown.length) return '<p class="empty">Nothing matches.</p>';
  return groupByProject(shown).map(([project, list]) => `<h3>${esc(project)} <i>${list.length}</i></h3><div class="dlist">${list.map((it) => `
    <a class="drow librow" href="#library/${esc(it.id)}"><span class="libtype t-${esc(it.head.category)}">${esc(TYPE_LABEL[it.head.view] || 'File')}</span>
      <b>${esc(it.title)}</b>
      <s>${esc(it.head.filename)} · ${fmtSize(it.head.size)} · ${esc(fmtDate(it.updated_at))}${it.revisions > 1 ? ` · ${plural(it.revisions, 'revision')}` : ''}${it.shared ? ' · shared' : ''}</s>
      ${it.head.tags.length ? `<span class="libtags">${it.head.tags.map((t) => `<em>#${esc(t)}</em>`).join(' ')}</span>` : ''}</a>`).join('')}</div>`).join('');
}
export function shareState(s, now = Date.now()) {
  if (s.revoked_at) return 'revoked';
  if (s.expires_at && s.expires_at <= now) return 'expired';
  return 'live';
}

// ------------------------------------------------------------- viewers ---

/** Render the right viewer for one revision into `host`. Returns { destroy }. */
export function mountViewer(host, o) {
  // o: { view, ext, filename, size, derived, file, viewUrl, download }
  const fail = (msg) => { host.innerHTML = `<p class="liberr">${esc(msg)}</p><p class="libnote"><a class="libbtn" href="${esc(o.download)}" download>Download ${esc(o.filename)}</a></p>`; };
  if ((o.view === 'cad' || o.view === 'dxf') && o.derived?.status !== 'ok') {
    fail(o.derived?.status === 'failed' ? `The preview could not be made: ${o.derived.error || 'conversion failed'}.` : 'The preview is not ready yet.');
    return { destroy() {} };
  }
  if (o.view === 'image') {
    host.innerHTML = `<a href="${esc(o.file)}" target="_blank" rel="noopener"><img class="libimg" src="${esc(o.file)}" alt=""></a>`;
    host.querySelector('img').addEventListener('error', () => fail('This image could not be shown in the browser.'));
    return { destroy() {} };
  }
  if (o.view === 'pdf') {
    host.innerHTML = `<iframe class="libpdf" src="${esc(o.file)}" title="${esc(o.filename)}"></iframe>
      <p class="libnote"><a href="${esc(o.file)}" target="_blank" rel="noopener">Open the PDF full screen</a></p>`;
    return { destroy() {} };
  }
  if (o.view === 'svg' || o.view === 'dxf') return panZoom(host, o.view === 'dxf' ? o.viewUrl : o.file, fail);
  if (o.view === 'model' || o.view === 'cad') return model(host, o, fail);
  host.innerHTML = `<p class="libnote">No preview for ${esc(o.ext || 'this kind of file')} files. Download it to open it in its own app.</p>`;
  return { destroy() {} };
}

/** A drawing you can drag and pinch. One finger pans, two zoom, double tap resets. */
function panZoom(host, src, fail) {
  host.innerHTML = `<div class="libpz"><img src="${esc(src)}" alt="" draggable="false"></div><p class="libnote">Drag to move, pinch or scroll to zoom, double-tap to reset.</p>`;
  const box = host.querySelector('.libpz'); const img = box.querySelector('img');
  img.addEventListener('error', () => fail('The drawing could not be shown.'));
  let s = 1, x = 0, y = 0; const pts = new Map(); let last = null;
  const apply = () => { img.style.transform = `translate(${x}px,${y}px) scale(${s})`; };
  const zoomAt = (cx, cy, k) => { const ns = Math.min(40, Math.max(0.2, s * k)); k = ns / s; x = cx - (cx - x) * k; y = cy - (cy - y) * k; s = ns; apply(); };
  const local = (e) => { const r = box.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
  const state = () => { const p = [...pts.values()]; return p.length >= 2 ? { mid: [(p[0][0] + p[1][0]) / 2, (p[0][1] + p[1][1]) / 2], d: Math.hypot(p[0][0] - p[1][0], p[0][1] - p[1][1]) } : { mid: p[0], d: 0 }; };
  box.addEventListener('pointerdown', (e) => { box.setPointerCapture(e.pointerId); pts.set(e.pointerId, local(e)); last = state(); });
  box.addEventListener('pointermove', (e) => {
    if (!pts.has(e.pointerId)) return;
    pts.set(e.pointerId, local(e)); const now = state();
    if (last && now.mid && last.mid) { x += now.mid[0] - last.mid[0]; y += now.mid[1] - last.mid[1]; apply(); }
    if (last && now.d && last.d) zoomAt(now.mid[0], now.mid[1], now.d / last.d);
    last = now;
  });
  const up = (e) => { pts.delete(e.pointerId); last = pts.size ? state() : null; };
  box.addEventListener('pointerup', up); box.addEventListener('pointercancel', up);
  box.addEventListener('wheel', (e) => { e.preventDefault(); const [cx, cy] = local(e); zoomAt(cx, cy, Math.exp(-e.deltaY / 300)); }, { passive: false });
  box.addEventListener('dblclick', () => { s = 1; x = 0; y = 0; apply(); });
  return { destroy() {} };
}

const Z_UP = new Set(['.stl', '.3mf', '.ply', '.step', '.stp', '.iges', '.igs', '.brep', '.brp']);

function model(host, o, fail) {
  let alive = true; let cleanup = () => {};
  host.innerHTML = `<div class="lib3d"><p class="libnote" data-st>Loading the 3D viewer…</p></div>`;
  const st = (t) => { const p = host.querySelector('[data-st]'); if (p) p.textContent = t; };
  (async () => {
    const T = await import('./vendor/three-viewer.js?v=59');
    if (!alive) return;
    const url = o.view === 'cad' ? o.viewUrl : o.file;
    st(o.view === 'model' && o.size ? `Loading the model (${fmtSize(o.size)})…` : 'Loading the model…');
    const r = await fetch(url, { credentials: 'same-origin' });
    if (!r.ok) throw new Error(r.status === 409 ? 'the model has not been converted' : `the server answered ${r.status}`);
    const buf = await r.arrayBuffer();
    if (!alive) return;
    const ext = o.view === 'cad' ? '.glb' : o.ext;
    let object;
    const std = () => new T.MeshStandardMaterial({ color: 0xb8bcc6, metalness: 0.15, roughness: 0.6, side: T.DoubleSide });
    if (ext === '.glb' || ext === '.gltf') object = (await new T.GLTFLoader().parseAsync(buf, '')).scene;
    else if (ext === '.stl') object = new T.Mesh(new T.STLLoader().parse(buf), std());
    else if (ext === '.ply') { const g = new T.PLYLoader().parse(buf); g.computeVertexNormals(); object = new T.Mesh(g, std()); }
    else if (ext === '.obj') { object = new T.OBJLoader().parse(new TextDecoder().decode(buf)); object.traverse((c) => { if (c.isMesh) c.material = std(); }); }
    else if (ext === '.3mf') object = new T.ThreeMFLoader().parse(buf);
    else throw new Error(`no 3D loader for ${ext}`);
    const canvas = document.createElement('canvas');
    let renderer;
    try { renderer = new T.WebGLRenderer({ canvas, antialias: true, alpha: false }); } catch { throw new Error('this browser cannot show 3D (WebGL is unavailable)'); }
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.outputColorSpace = T.SRGBColorSpace;
    renderer.toneMapping = T.NeutralToneMapping;
    const scene = new T.Scene(); scene.background = new T.Color(0x1b1f27);
    const zUp = Z_UP.has(o.ext);
    const camera = new T.PerspectiveCamera(40, 1, 0.01, 1e7);
    if (zUp) camera.up.set(0, 0, 1);
    scene.add(new T.HemisphereLight(0xffffff, 0x445066, 1.6));
    const key = new T.DirectionalLight(0xffffff, 1.8); camera.add(key); key.position.set(1, 1, 2); scene.add(camera);
    scene.add(object);
    const box = new T.Box3().setFromObject(object);
    if (box.isEmpty()) throw new Error('the model is empty');
    const sphere = box.getBoundingSphere(new T.Sphere());
    const r0 = sphere.radius || 1;
    const home = () => {
      // Far enough that the bounding sphere fits the NARROWER of the two fields of view (a phone is portrait).
      const v = (camera.fov * Math.PI) / 360; const h = Math.atan(Math.tan(v) * camera.aspect);
      const dist = (r0 / Math.sin(Math.min(v, h))) * 1.08;
      const dir = zUp ? new T.Vector3(1, -1.2, 0.8) : new T.Vector3(1, 0.8, 1.2);
      camera.position.copy(sphere.center).add(dir.normalize().multiplyScalar(dist));
      camera.near = r0 / 100; camera.far = r0 * 100; camera.updateProjectionMatrix();
      controls.target.copy(sphere.center); controls.update();
    };
    const wrap = host.querySelector('.lib3d');
    wrap.innerHTML = '';
    wrap.append(canvas);
    const bar = document.createElement('div'); bar.className = 'lib3dbar';
    bar.innerHTML = `<button type="button" data-home>Reset view</button><span>${esc(`${Math.round((box.max.x - box.min.x) * 10) / 10} × ${Math.round((box.max.y - box.min.y) * 10) / 10} × ${Math.round((box.max.z - box.min.z) * 10) / 10}`)}</span>`;
    wrap.append(bar);
    const controls = new T.OrbitControls(camera, canvas);
    controls.enableDamping = false; controls.screenSpacePanning = true;
    const render = () => renderer.render(scene, camera);
    controls.addEventListener('change', render);
    const size = () => { const w = wrap.clientWidth || 320; const h = wrap.clientHeight || 320; renderer.setSize(w, h, false); camera.aspect = w / h; camera.updateProjectionMatrix(); render(); };
    const ro = new ResizeObserver(size); ro.observe(wrap);
    bar.querySelector('[data-home]').addEventListener('click', () => { home(); render(); });
    size(); home(); render();
    cleanup = () => { ro.disconnect(); controls.dispose(); renderer.dispose(); renderer.forceContextLoss?.(); };
  })().catch((e) => { if (alive) fail(`The 3D view could not be shown: ${e?.message || e}.`); });
  return { destroy() { alive = false; cleanup(); } };
}

/** CasaHub's web view has no download UI, so a download there is two taps:
    fetch the file (this), then hand it to the share sheet ("Save to Files")
    from a second tap — the share sheet needs a fresh user gesture. */
export async function fetchAsFile(url, filename) {
  const r = await fetch(url, { credentials: 'same-origin' });
  if (!r.ok) throw new Error(`the server answered ${r.status}`);
  const file = new File([await r.blob()], filename, { type: 'application/octet-stream' });
  if (!navigator.canShare?.({ files: [file] })) throw new Error('this app cannot hand files to the share sheet; share the link and open it in Safari');
  return file;
}
export const inCasaHub = () => !!window.webkit?.messageHandlers;
