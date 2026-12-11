/*
 * A small JSONC tokenizer: strings, line and block comments and brackets are
 * told apart properly, so neither a "//" inside a URL string nor a bracket
 * inside a comment confuses it. Offsets always refer to the ORIGINAL text, so
 * an edit can be spliced in and every other byte (comments, CRLF, tabs,
 * a BOM) stays exactly as it was.
 */

/** @returns {{tokens: {k: 'str'|'p'|'lit', s: number, e: number, v: string}[], comments: [number, number][]}} */
export function lexJsonc(text) {
  const tokens = [];
  const comments = [];
  const n = text.length;
  let i = 0;
  while (i < n) {
    const c = text[i];
    if (c === '﻿' || /\s/.test(c)) { i++; continue; }
    if (c === '/' && text[i + 1] === '/') {
      let j = i + 2;
      while (j < n && text[j] !== '\n' && text[j] !== '\r') j++;
      comments.push([i, j]); i = j; continue;
    }
    if (c === '/' && text[i + 1] === '*') {
      const j = text.indexOf('*/', i + 2);
      if (j === -1) throw new Error(`unterminated /* comment at offset ${i}`);
      comments.push([i, j + 2]); i = j + 2; continue;
    }
    if (c === '"') {
      let j = i + 1;
      while (j < n && text[j] !== '"') {
        if (text[j] === '\\') j++;
        else if (text[j] === '\n' || text[j] === '\r') throw new Error(`unterminated string at offset ${i}`);
        j++;
      }
      if (j >= n) throw new Error(`unterminated string at offset ${i}`);
      let v;
      try { v = JSON.parse(text.slice(i, j + 1)); } catch { v = text.slice(i + 1, j); }
      tokens.push({ k: 'str', s: i, e: j + 1, v }); i = j + 1; continue;
    }
    if ('{}[]:,'.includes(c)) { tokens.push({ k: 'p', s: i, e: i + 1, v: c }); i++; continue; }
    let j = i;
    while (j < n && !/[\s{}\[\]:,"]/.test(text[j]) && !(text[j] === '/' && (text[j + 1] === '/' || text[j + 1] === '*'))) j++;
    if (j === i) throw new Error(`unexpected "${c}" at offset ${i}`);
    tokens.push({ k: 'lit', s: i, e: j, v: text.slice(i, j) }); i = j;
  }
  return { tokens, comments };
}

/**
 * Plain JSON text for JSON.parse: comments and trailing commas blanked, same
 * length and line structure (so a parse error's position still fits the file).
 */
export function stripJsonc(text) {
  text = String(text);
  const { tokens, comments } = lexJsonc(text);
  const out = [...text];
  const blank = (s, e) => { for (let x = s; x < e; x++) if (out[x] !== '\n' && out[x] !== '\r') out[x] = ' '; };
  for (const [s, e] of comments) blank(s, e);
  for (let t = 0; t < tokens.length - 1; t++) {
    if (tokens[t].k === 'p' && tokens[t].v === ',' && tokens[t + 1].k === 'p' && (tokens[t + 1].v === ']' || tokens[t + 1].v === '}')) blank(tokens[t].s, tokens[t].e);
  }
  if (out[0] === '﻿') out[0] = ' ';
  return out.join('');
}

/**
 * Where the top-level "projects" array and its object elements sit.
 * @returns {{open: number, close: number, elements: {s: number, e: number}[], comma: number}}
 *   open/close: offsets of "[" and "]"; elements: each object's [s, e); comma: offset of a trailing comma after the last element, or -1
 */
export function findArray(text, key) {
  const { tokens } = lexJsonc(text);
  if (!tokens.length || tokens[0].v !== '{' || tokens[0].k !== 'p') throw new Error('the config is not a JSON object');
  let depth = 0;
  let t = 0;
  for (; t < tokens.length; t++) {
    const tk = tokens[t];
    if (tk.k === 'p' && (tk.v === '{' || tk.v === '[')) depth++;
    else if (tk.k === 'p' && (tk.v === '}' || tk.v === ']')) depth--;
    else if (depth === 1 && tk.k === 'str' && tk.v === key && tokens[t + 1]?.v === ':' && tokens[t + 1].k === 'p' && tokens[t + 2]?.v === '[' && tokens[t + 2].k === 'p') { t += 2; break; }
  }
  if (t >= tokens.length) throw new Error(`no "${key}" array at the top level of the config`);
  const open = tokens[t].s;
  const elements = [];
  let d = 0, start = -1, close = -1, comma = -1;
  for (let u = t + 1; u < tokens.length; u++) {
    const tk = tokens[u];
    if (tk.k === 'p' && (tk.v === '{' || tk.v === '[')) { if (d === 0) { if (tk.v !== '{') throw new Error(`"${key}" holds something that is not an object`); start = tk.s; } d++; }
    else if (tk.k === 'p' && (tk.v === '}' || tk.v === ']')) {
      if (d === 0) { if (tk.v !== ']') throw new Error('mismatched brackets'); close = tk.s; if (tokens[u - 1].v === ',' && tokens[u - 1].k === 'p' && elements.length) comma = tokens[u - 1].s; break; }
      d--; if (d === 0) elements.push({ s: start, e: tk.e });
    } else if (d === 0 && tk.k !== 'p') throw new Error(`"${key}" holds something that is not an object`);
  }
  if (close === -1) throw new Error(`"${key}" array is not closed`);
  return { open, close, elements, comma };
}
