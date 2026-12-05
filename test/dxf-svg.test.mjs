import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dxfToSvg } from '../dist/dxf-svg.js';

// Build a DXF from [code, value] pairs; sections() wraps entity lists.
const dxf = (pairs) => pairs.map(([c, v]) => `  ${c}\r\n${v}`).join('\r\n') + '\r\n';
const section = (name, pairs) => [[0, 'SECTION'], [2, name], ...pairs, [0, 'ENDSEC']];
const doc = (entities, blocks = []) => dxf([...(blocks.length ? section('BLOCKS', blocks) : []), ...section('ENTITIES', entities), [0, 'EOF']]);
const near = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);
const nearBounds = (b, [x0, y0, x1, y1], eps) => { near(b.minX, x0, eps); near(b.minY, y0, eps); near(b.maxX, x1, eps); near(b.maxY, y1, eps); };

test('line + circle + arc bounds, flipped group', () => {
  const r = dxfToSvg(doc([
    [0, 'LINE'], [8, '0'], [10, 0], [20, 0], [11, 10], [21, 5],
    [0, 'CIRCLE'], [10, 20], [20, 0], [40, 2],
    [0, 'ARC'], [10, 0], [20, 0], [40, 3], [50, 90], [51, 180], [62, 1],
  ]));
  assert.equal(r.entities, 3);
  nearBounds(r.bounds, [-3, -2, 22, 5]);
  assert.match(r.svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox=/);
  assert.match(r.svg, /<g transform="scale\(1,-1\)"/);
  assert.match(r.svg, /<circle cx="20" cy="0" r="2"/);
  assert.match(r.svg, /stroke="#d00000"/);
  assert.match(r.svg, /vector-effect="non-scaling-stroke"/);
});

test('closed LWPOLYLINE with a bulge becomes an arc', () => {
  // (0,0)->(10,0) with bulge 1 = semicircle below the chord (CCW from (0,0)), then up and back.
  const r = dxfToSvg(doc([
    [0, 'LWPOLYLINE'], [90, 3], [70, 1],
    [10, 0], [20, 0], [42, 1], [10, 10], [20, 0], [10, 10], [20, 4],
  ]));
  nearBounds(r.bounds, [0, -5, 10, 4], 1e-3);
  const pts = r.svg.match(/points="([^"]+)"/)[1].split(' ');
  assert.ok(pts.length > 10, 'arc was sampled');
  assert.equal(pts[0], pts[pts.length - 1], 'closed polyline returns to its start');
});

test('INSERT applies scale, rotation and block base point', () => {
  const blocks = [
    [0, 'BLOCK'], [2, 'SQ'], [70, 0], [10, 1], [20, 1],
    [0, 'LINE'], [10, 1], [20, 1], [11, 3], [21, 1],
    [0, 'ENDBLK'],
  ];
  // Line (1,1)-(3,1) relative to base (1,1) => (0,0)-(2,0); scale x3 => (0,0)-(6,0); rotate 90 => (0,0)-(0,6); insert at (10,20).
  const r = dxfToSvg(doc([[0, 'INSERT'], [2, 'SQ'], [10, 10], [20, 20], [41, 3], [42, 3], [50, 90]], blocks));
  assert.equal(r.entities, 1);
  nearBounds(r.bounds, [10, 20, 10, 26], 1e-9);
});

test('text is escaped and counter-flipped', () => {
  const r = dxfToSvg(doc([
    [0, 'TEXT'], [10, 0], [20, 0], [40, 2.5], [1, '<script>alert("x")</script> & \'q\''],
    [0, 'MTEXT'], [10, 0], [20, 10], [40, 1], [1, '{\\fArial|b1;Hello}\\Pworld'],
  ]));
  assert.ok(!r.svg.includes('<script'));
  assert.ok(r.svg.includes('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &apos;q&apos;'));
  assert.match(r.svg, /scale\(1,-1\) rotate\(0\)" y="0" font-size="2.5"/);
  assert.ok(r.svg.includes('>Hello</text>') && r.svg.includes('>world</text>'));
  const tags = new Set([...r.svg.matchAll(/<([a-z]+)/g)].map((m) => m[1]));
  for (const t of tags) assert.ok(['svg', 'g', 'rect', 'line', 'polyline', 'path', 'circle', 'ellipse', 'text'].includes(t), t);
});

test('unsupported entities are counted in skipped', () => {
  const r = dxfToSvg(doc([
    [0, 'LINE'], [10, 0], [20, 0], [11, 1], [21, 1],
    [0, 'HATCH'], [10, 0], [20, 0],
    [0, '3DSOLID'], [0, 'HATCH'],
  ]));
  assert.deepEqual(r.skipped, { HATCH: 2, '3DSOLID': 1 });
  assert.equal(r.entities, 1);
});

test('empty drawing throws', () => {
  assert.throws(() => dxfToSvg(doc([])), /no drawable entities/);
  assert.throws(() => dxfToSvg(doc([[0, 'HATCH']])), /no drawable entities/);
});

test('binary DXF throws', () => {
  assert.throws(() => dxfToSvg('AutoCAD Binary DXF\r\n\x1a\x00...'), /binary DXF is not supported/);
});

test('maxEntities caps output and counts the rest', () => {
  const lines = [];
  for (let i = 0; i < 10; i++) lines.push([0, 'LINE'], [10, i], [20, 0], [11, i], [21, 1]);
  const r = dxfToSvg(doc(lines), { maxEntities: 4 });
  assert.equal(r.entities, 4);
  assert.equal(r.skipped['(limit)'], 6);
  assert.equal(r.svg.match(/<polyline/g).length, 4);
  near(r.bounds.maxX, 3);
});
