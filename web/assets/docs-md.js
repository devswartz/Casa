/*
 * GitHub-flavoured markdown for the Docs reader. Pure (no DOM), so tests and
 * tools/docs-render import it directly. Not a CommonMark-complete parser: it
 * covers what the repo's docs and agents' handoffs use — headings, paragraphs,
 * emphasis, code, tables (with alignment), nested and task lists, blockquotes,
 * hr, links, images, reference links, autolinks, footnote-free.
 *
 * SAFETY. Everything is escaped by default. Raw HTML goes through sanitizeHtml
 * below: a tag/attribute allowlist, script-like elements dropped with their
 * content, every URL checked against a scheme allowlist. Nothing here returns
 * markup that was not built from escaped text or an allowlisted tag.
 *
 *   renderDoc(text, { id })  ->  { html, outline: [{level, text, id}], words }
 *
 * `id` is the doc's id ("repo/map-review.md"); relative links and images are
 * resolved against it, so `![x](img/a.png)` becomes a /api/v1/docs/raw URL and
 * `[y](other.md#sec)` becomes a #docs/ link. A link that leaves the doc root
 * is shown as plain text.
 */
export const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const escText = (s) => String(s).replace(/&(?!#?\w+;)/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const TEXT_RE = /\.(md|markdown|txt)$/i;
const IMG_RE = /\.(png|jpe?g|gif|webp|svg)$/i;

/** GitHub-style heading slug. */
export function slugify(t) {
  return String(t).toLowerCase().replace(/<[^>]*>/g, '').replace(/[^\p{L}\p{N}\s_-]/gu, '').trim().replace(/\s/g, '-');
}

/** Resolve a doc-relative path against a doc id; null if it leaves the root. */
export function resolveRel(docId, rel) {
  const root = docId.slice(0, docId.indexOf('/'));
  const dir = docId.slice(root.length + 1).split('/').slice(0, -1);
  const stack = rel.startsWith('/') ? [] : dir;
  for (const seg of rel.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') { if (!stack.length) return null; stack.pop(); } else stack.push(seg);
  }
  return stack.length ? `${root}/${stack.join('/')}` : null;
}

const JUNK = new RegExp('[\\u0000-\\u0020\\u007f-\\u009f\\u200b-\\u200f\\u2028\\u2029\\ufeff]+', 'g');

/**
 * One URL, classified. Returns {kind:'external'|'anchor'|'doc'|'image'|'dead', href}.
 * Anything with a scheme other than http(s)/mailto/tel is dead (javascript:, data:, file:…).
 */
export function classifyUrl(raw, ctx, forImage = false) {
  // Browsers ignore tabs/newlines/control chars inside a scheme; so must the check.
  const u = String(raw ?? '').replace(JUNK, '');
  if (!u) return { kind: 'dead', href: '' };
  if (/^(https?:|mailto:|tel:)/i.test(u)) {
    if (forImage && !/^https?:/i.test(u)) return { kind: 'dead', href: '' };
    return { kind: 'external', href: u };
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(u) || u.startsWith('//')) return { kind: 'dead', href: '' };
  if (u.startsWith('#')) return { kind: 'anchor', href: u.slice(1) };
  if (!ctx?.id) return { kind: 'dead', href: '' };
  const m = /^([^?#]*)(?:\?[^#]*)?(?:#(.*))?$/.exec(raw.trim());
  let path = m[1];
  try { path = decodeURIComponent(path); } catch { return { kind: 'dead', href: '' }; }
  const id = resolveRel(ctx.id, path);
  if (!id) return { kind: 'dead', href: '' };
  if (IMG_RE.test(id)) return { kind: 'image', href: `/api/v1/docs/raw?id=${encodeURIComponent(id)}` };
  if (TEXT_RE.test(id)) return { kind: 'doc', href: `#docs/${id.split('/').map(encodeURIComponent).join('/')}`, id, frag: m[2] || '' };
  return { kind: 'dead', href: '' };
}

// ------------------------------------------------------------ html sanitiser
const KEEP = new Set(['a', 'abbr', 'b', 'blockquote', 'br', 'caption', 'center', 'code', 'dd', 'del', 'details', 'div', 'dl', 'dt', 'em', 'figcaption', 'figure',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'i', 'img', 'ins', 'kbd', 'li', 'mark', 'ol', 'p', 'pre', 'q', 's', 'samp', 'small', 'span', 'strike', 'strong', 'sub', 'summary',
  'sup', 'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'tr', 'tt', 'u', 'ul', 'var']);
const DROP_WITH_CONTENT = new Set(['script', 'style', 'iframe', 'object', 'embed', 'textarea', 'title', 'noscript', 'template', 'svg', 'math', 'select', 'form', 'frameset', 'xmp', 'plaintext']);
const ATTRS = { a: ['href', 'title'], img: ['src', 'alt', 'title', 'width', 'height'], td: ['align', 'colspan', 'rowspan'], th: ['align', 'colspan', 'rowspan'], ol: ['start'], details: ['open'], p: ['align'], div: ['align'], h1: ['align'], h2: ['align'], h3: ['align'] };
const TAG_RE = /<!--[\s\S]*?-->|<\/?([a-zA-Z][a-zA-Z0-9-]*)((?:\s+[^\s"'<>\/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*)\s*\/?>/g;
const ATTR_RE = /([^\s"'<>\/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
const decodeEntities = (s) => s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp|colon|tab|newline);?/gi, (m, e) => {
  e = e.toLowerCase();
  if (e[0] === '#') { const n = e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); return n > 0 && n < 0x110000 ? String.fromCodePoint(n) : ''; }
  return { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', colon: ':', tab: '\t', newline: '\n' }[e] ?? '';
});

export function sanitizeHtml(html, ctx) {
  let out = ''; let last = 0; let m;
  TAG_RE.lastIndex = 0;
  while ((m = TAG_RE.exec(html))) {
    out += escText(html.slice(last, m.index));
    last = TAG_RE.lastIndex;
    const name = (m[1] || '').toLowerCase();
    if (!name) continue;                                    // a comment
    const closing = m[0][1] === '/';
    if (DROP_WITH_CONTENT.has(name)) {
      if (!closing) {
        const re = new RegExp(`</${name}\\s*>`, 'ig'); re.lastIndex = last;
        const end = re.exec(html);
        TAG_RE.lastIndex = last = end ? re.lastIndex : html.length;
      }
      continue;
    }
    if (!KEEP.has(name)) continue;                          // unknown tag: drop the tag, keep its text
    if (closing) { out += `</${name}>`; continue; }
    let attrs = '';
    const allowed = ATTRS[name] || [];
    ATTR_RE.lastIndex = 0; let a;
    while ((a = ATTR_RE.exec(m[2] || ''))) {
      const k = a[1].toLowerCase();
      const v = decodeEntities(a[2] ?? a[3] ?? a[4] ?? '');
      if (!allowed.includes(k)) continue;
      if (k === 'href' || k === 'src') {
        const c = classifyUrl(v, ctx, k === 'src');
        if (name === 'img' && (c.kind === 'external' || c.kind === 'image')) attrs += ` src="${esc(c.href)}"`;
        else if (name === 'a' && c.kind !== 'dead') attrs += ` href="${esc(c.kind === 'anchor' ? '#docs-anchor' : c.href)}"${c.kind === 'anchor' ? ` data-anchor="${esc(c.href)}"` : ''}`;
      } else if (k === 'width' || k === 'height' || k === 'colspan' || k === 'rowspan' || k === 'start') { if (/^\d{1,4}%?$/.test(v)) attrs += ` ${k}="${v}"`; }
      else if (k === 'align') { if (/^(left|right|center)$/i.test(v)) attrs += ` align="${v.toLowerCase()}"`; }
      else if (k === 'open') attrs += ' open';
      else attrs += ` ${k}="${esc(v)}"`;
    }
    if (name === 'a' && /href=/.test(attrs) && !/data-anchor/.test(attrs)) attrs += ' target="_blank" rel="noopener noreferrer"';
    if (name === 'img') attrs += ' loading="lazy"';
    out += `<${name}${attrs}>`;
  }
  return out + escText(html.slice(last));
}

// ------------------------------------------------------------------- inline
export function inline(src, st) {
  const ph = [];
  const hold = (h) => { ph.push(h); return `\u0001${ph.length - 1}\u0002`; };
  let t = String(src).replace(/[\u0001\u0002]/g, '');
  t = t.replace(/\\([\\`*_{}\[\]()#+\-.!|<>~"'&])/g, (_, c) => hold(esc(c)));
  t = t.replace(/(`+)([\s\S]*?[^`])\1(?!`)/g, (_, _q, c) => hold(`<code>${esc(c.replace(/^ (.*) $/, '$1'))}</code>`));
  t = t.replace(/<(https?:\/\/[^\s<>]+|[^\s<>@]+@[^\s<>@]+\.[a-z]+)>/gi, (_, u) => hold(/^https?:/i.test(u)
    ? `<a href="${esc(u)}" target="_blank" rel="noopener noreferrer">${esc(u)}</a>` : `<a href="mailto:${esc(u)}">${esc(u)}</a>`));
  t = t.replace(TAG_RE, (tag) => hold(sanitizeHtml(tag, st)));
  t = escText(t);
  const link = (text, url, title, isImg) => {
    const c = classifyUrl(decodeEntities(url), st, isImg);
    const ti = title ? ` title="${title}"` : '';
    if (isImg) {
      if (c.kind !== 'external' && c.kind !== 'image') return hold(`<span class="dead">[image: ${text}]</span>`);
      return hold(`<img src="${esc(c.href)}" alt="${text.replace(/\u0001\d+\u0002/g, '')}"${ti} loading="lazy">`);
    }
    if (c.kind === 'dead') return hold(`<span class="dead" title="not available in Docs">${text}</span>`);
    if (c.kind === 'anchor') return hold(`<a href="#docs-anchor" data-anchor="${esc(c.href)}"${ti}>${text}</a>`);
    if (c.kind === 'doc') return hold(`<a href="${esc(c.href)}"${c.frag ? ` data-frag="${esc(c.frag)}"` : ''}${ti}>${text}</a>`);
    return hold(`<a href="${esc(c.href)}" target="_blank" rel="noopener noreferrer"${ti}>${text}</a>`);
  };
  const URLP = '((?:[^\\s()]|\\([^\\s()]*\\))*)';
  const TITLE = '(?:\\s+&quot;(.*?)&quot;)?';
  t = t.replace(new RegExp(`!\\[([^\\]]*)\\]\\(\\s*<?${URLP}>?${TITLE}\\s*\\)`, 'g'), (_, a, u, ti) => link(a, u, ti, true));
  t = t.replace(new RegExp(`\\[((?:[^\\[\\]]|\\u0001\\d+\\u0002)+)\\]\\(\\s*<?${URLP}>?${TITLE}\\s*\\)`, 'g'), (_, a, u, ti) => link(a, u, ti, false));
  // reference style: ![alt][ref] / [text][ref] / [ref]
  const ref = (k) => st.refs?.[k.toLowerCase().replace(/\s+/g, ' ')];
  t = t.replace(/(!?)\[([^\]]+)\]\[([^\]]*)\]/g, (m, bang, a, k) => { const r = ref(k || a); return r ? link(a, esc(r), '', !!bang) : m; });
  t = t.replace(/\[([^\]]+)\](?!\()/g, (m, a) => { const r = st.refs && ref(a); return r ? link(a, esc(r), '', false) : m; });
  t = t.replace(/\bhttps?:\/\/[^\s<>\u0001]+[^\s<>\u0001.,;:!?)'"\]]/g, (u) => hold(`<a href="${u}" target="_blank" rel="noopener noreferrer">${u}</a>`));
  t = t.replace(/(\*\*\*|___)(?=\S)([\s\S]*?\S)\1/g, '<b><i>$2</i></b>')
    .replace(/(\*\*|__)(?=\S)([\s\S]*?\S)\1/g, (m, d, c) => (d === '__' && /\w$/.test(c) && false ? m : `<b>${c}</b>`))
    .replace(/(^|[^*\w])\*(?=\S)([^*]*?\S)\*(?!\w)/g, '$1<i>$2</i>')
    .replace(/(^|[^_\w])_(?=\S)([^_]*?\S)_(?![\w])/g, '$1<i>$2</i>')
    .replace(/~~(?=\S)([\s\S]*?\S)~~/g, '<s>$1</s>');
  t = t.replace(/(?: {2,}|\\)\n/g, '<br>\n');
  let guard = 0;
  while (/\u0001\d+\u0002/.test(t) && guard++ < 8) t = t.replace(/\u0001(\d+)\u0002/g, (_, i) => ph[+i]);
  return t;
}

// -------------------------------------------------------------------- blocks
const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([^\s`]*)[^`]*$/;
const HR = /^ {0,3}([-*_])( *\1){2,}\s*$/;
const ATX = /^ {0,3}(#{1,6})[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/;
const LIST = /^( *)([-*+]|\d{1,9}[.)])[ \t]+(.*)$/;
const TBL_SEP = /^ *\|? *:?-{1,}:? *(\| *:?-{1,}:? *)*\|? *$/;
const BLOCK_HTML = /^ {0,3}(<!--|<\/?(?:details|summary|div|p|table|thead|tbody|tr|td|th|img|picture|br|h[1-6]|center|hr|pre|ul|ol|li|dl|dt|dd|figure|figcaption|blockquote|script|style|iframe|a)\b)/i;
const isStart = (l) => FENCE.test(l) || ATX.test(l) || HR.test(l) || /^ {0,3}>/.test(l) || BLOCK_HTML.test(l);

function splitRow(line) {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  const cells = []; let cur = '';
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '\\' && s[i + 1] === '|') { cur += '|'; i++; } else if (s[i] === '|') { cells.push(cur.trim()); cur = ''; } else cur += s[i];
  }
  cells.push(cur.trim());
  return cells;
}

function heading(level, raw, st) {
  const html = inline(raw, st);
  const text = html.replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
  let id = slugify(text) || 'section'; const base = id;
  for (let n = 1; st.ids.has(id); n++) id = `${base}-${n}`;
  st.ids.add(id); st.outline.push({ level, text, id });
  return `<h${level} id="${esc(id)}"><a class="hlink" href="#docs-anchor" data-anchor="${esc(id)}" aria-label="Link to this section">#</a>${html}</h${level}>`;
}

function blocks(lines, st) {
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }
    let m;
    if ((m = FENCE.exec(line))) {
      const ch = m[1][0]; const n = m[1].length; const body = []; i++;
      while (i < lines.length && !new RegExp(`^ {0,3}\\${ch}{${n},}\\s*$`).test(lines[i])) body.push(lines[i++]);
      i++;
      const lang = m[2].replace(/[^\w+#.-]/g, '');
      out.push(`<pre class="code"><code${lang ? ` class="lang-${lang}"` : ''}>${esc(body.join('\n'))}</code></pre>`);
      continue;
    }
    if ((m = ATX.exec(line))) { out.push(heading(m[1].length, m[2], st)); i++; continue; }
    if (HR.test(line)) { out.push('<hr>'); i++; continue; }
    if (BLOCK_HTML.test(line)) {
      const buf = [];
      if (/^ {0,3}<!--/.test(line) && !/-->/.test(line)) { while (i < lines.length && !/-->/.test(lines[i])) i++; i++; continue; }
      while (i < lines.length && lines[i].trim()) buf.push(lines[i++]);
      out.push(sanitizeHtml(buf.join('\n'), st));
      continue;
    }
    if (/^ {0,3}>/.test(line)) {
      const buf = [];
      while (i < lines.length && lines[i].trim() && (/^ {0,3}>/.test(lines[i]) || !isStart(lines[i]))) buf.push(lines[i++].replace(/^ {0,3}> ?/, ''));
      out.push(`<blockquote>${blocks(buf, st)}</blockquote>`);
      continue;
    }
    if (i + 1 < lines.length && line.includes('|') && TBL_SEP.test(lines[i + 1]) && lines[i + 1].includes('-') && (lines[i + 1].includes('|') || splitRow(line).length === 1)) {
      const head = splitRow(line); const sep = splitRow(lines[i + 1]);
      if (head.length === sep.length) {
        const al = sep.map((c) => (/^:-+:$/.test(c) ? 'center' : /-:$/.test(c) ? 'right' : /^:-/.test(c) ? 'left' : ''));
        const cell = (tag, c, k) => `<${tag}${al[k] ? ` style="text-align:${al[k]}"` : ''}>${inline(c, st)}</${tag}>`;
        const rows = []; i += 2;
        while (i < lines.length && lines[i].trim() && lines[i].includes('|') && !isStart(lines[i])) rows.push(splitRow(lines[i++]));
        out.push(`<div class="dtbl"><table><thead><tr>${head.map((c, k) => cell('th', c, k)).join('')}</tr></thead><tbody>${rows.map((r) =>
          `<tr>${al.map((_, k) => cell('td', r[k] ?? '', k)).join('')}</tr>`).join('')}</tbody></table></div>`);
        continue;
      }
    }
    if ((m = LIST.exec(line)) && !HR.test(line)) { const r = list(lines, i, st); out.push(r.html); i = r.next; continue; }
    if (/^( {4}|\t)/.test(line)) {
      const buf = [];
      while (i < lines.length && (/^( {4}|\t)/.test(lines[i]) || !lines[i].trim())) buf.push(lines[i++].replace(/^( {4}|\t)/, ''));
      while (buf.length && !buf[buf.length - 1].trim()) buf.pop();
      out.push(`<pre class="code"><code>${esc(buf.join('\n'))}</code></pre>`);
      continue;
    }
    // paragraph (with setext headings)
    const buf = [line]; i++;
    while (i < lines.length && lines[i].trim() && !isStart(lines[i]) && !(LIST.test(lines[i]) && /^( *)([-*+]|1[.)])[ \t]/.test(lines[i]))
      && !(i + 1 < lines.length && lines[i].includes('|') && TBL_SEP.test(lines[i + 1]))) {
      if (/^ {0,3}(=+|-+)\s*$/.test(lines[i])) break;
      buf.push(lines[i++]);
    }
    if (i < lines.length && /^ {0,3}(=+|-+)\s*$/.test(lines[i]) && buf.length) {
      out.push(heading(lines[i].trim()[0] === '=' ? 1 : 2, buf.join(' '), st)); i++;
      continue;
    }
    out.push(`<p>${inline(buf.map((l) => l.trimStart()).join('\n'), st)}</p>`);
  }
  return out.join('\n');
}

function list(lines, start, st) {
  const first = LIST.exec(lines[start]);
  const ordered = /\d/.test(first[2]);
  const baseIndent = first[1].length;
  const items = []; let i = start; let loose = false; let pendingBlank = false;
  while (i < lines.length) {
    const m = LIST.exec(lines[i]);
    if (!m || m[1].length > baseIndent + 1 || m[1].length < baseIndent || /\d/.test(m[2]) !== ordered || HR.test(lines[i])) break;
    if (pendingBlank) loose = true;
    const content = m[1].length + m[2].length + 1 + (/^\s{5,}/.test(m[3]) ? 0 : 0);
    const body = [m[3]]; i++;
    let blank = false;
    while (i < lines.length) {
      const l = lines[i];
      if (!l.trim()) { blank = true; i++; continue; }
      const ind = /^ */.exec(l)[0].length;
      if (ind >= content || (!blank && ind > baseIndent && !LIST.test(l) && !isStart(l))) {
        if (blank) { body.push(''); loose = true; blank = false; }
        body.push(l.slice(Math.min(ind, content)));
        i++; continue;
      }
      if (!blank && !LIST.test(l) && !isStart(l) && ind <= baseIndent) { body.push(l.trim()); i++; continue; }   // lazy continuation
      break;
    }
    pendingBlank = blank;
    items.push(body);
  }
  const tag = ordered ? 'ol' : 'ul';
  const startNum = ordered ? parseInt(first[2], 10) : 1;
  const html = items.map((body) => {
    let task = '';
    const t = /^\[([ xX])\][ \t]+/.exec(body[0]);
    if (t) { body[0] = body[0].slice(t[0].length); task = `<input type="checkbox" disabled${t[1] !== ' ' ? ' checked' : ''}> `; }
    let inner = blocks(body, st);
    if (!loose) inner = inner.replace(/^<p>([\s\S]*?)<\/p>/, '$1').replace(/<\/p>\n<p>/g, '<br>');
    return `<li${task ? ' class="task"' : ''}>${task}${inner}</li>`;
  }).join('');
  return { html: `<${tag}${ordered && startNum !== 1 ? ` start="${startNum}"` : ''}>${html}</${tag}>`, next: i };
}

/** Render a whole document. */
export function renderDoc(text, { id = '' } = {}) {
  const src = String(text ?? '').replace(/\r\n?/g, '\n').replace(/^﻿/, '');
  const st = { id, ids: new Set(), outline: [], refs: {} };
  const body = src.split('\n').filter((l) => {
    const r = /^ {0,3}\[([^\]]+)\]:\s*<?(\S+?)>?(?:\s+["'(].*)?$/.exec(l);
    if (r) { st.refs[r[1].toLowerCase().replace(/\s+/g, ' ')] = r[2]; return false; }
    return true;
  });
  // YAML front matter is metadata, not content.
  if (body[0] === '---') { const e = body.indexOf('---', 1); if (e > 0 && e < 40) body.splice(0, e + 1); }
  const html = blocks(body, st);
  return { html, outline: st.outline, words: (src.match(/\S+/g) || []).length };
}
