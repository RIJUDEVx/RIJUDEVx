#!/usr/bin/env node
// Builds generated/*-{dark,light}.svg and README.md from profile.config.json.
// Zero dependencies, Node 22+. Output is deterministic: no timestamps, no randomness.
//
// Page model: the profile is ONE browser window. It is drawn as a stack of segments,
// one SVG per segment, so every linked card stays its own image. All segments sample
// the same global Bayer dither grid, so the background and the window edges line up
// across image boundaries.

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = join(ROOT, 'generated');
const cfg = JSON.parse(readFileSync(join(ROOT, 'profile.config.json'), 'utf8'));

// ---------------------------------------------------------------- fonts & metrics
const MONO = 'ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace';
const SANS = 'system-ui, -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif';
// Advance widths in em per character. Wrapping uses these estimates, so text stays inside its box.
const W_MONO = 0.6;
const W_SANS = 0.55;

const CELL = 4;        // background dither cell, px
const SPHERE_CELL = 6; // hero accent dither cell, px
const PAGE_W = 830;
const WIN_L = 14;      // window side edges, page x
const WIN_R = 816;
const WIN_RAD = 14;
const CARD_L = 36;     // card inset inside the window
const CARD_R = 794;
const CARD_RAD = 12;
const TOP = 14;        // space above a card inside its segment
const GAP = 14;        // space below a card inside its segment

const STYLE = `
.m{font-family:${MONO}}
.s{font-family:${SANS}}
.cur{animation:blink 1.1s step-end infinite}
.pulse{animation:pulse 2.4s ease-in-out infinite}
.sa{animation:fa 9s ease-in-out infinite}
.sb{opacity:0;animation:fb 9s ease-in-out infinite}
@keyframes blink{50%{opacity:0}}
@keyframes pulse{0%,100%{opacity:1}50%{opacity:.25}}
@keyframes fa{0%,100%{opacity:1}50%{opacity:0}}
@keyframes fb{0%,100%{opacity:0}50%{opacity:1}}
@media (prefers-reduced-motion: reduce){.cur,.pulse,.sa,.sb{animation:none}.sa{opacity:1}.sb{opacity:0}}
`;

// ---------------------------------------------------------------- palettes
// paper: page background (dithered over with ink). card: solid surfaces that hold text.
const PAL = {
  dark: {
    paper: '#0d1117', ink: '#243041', card: '#161b22', edge: '#30363d', chrome: '#21262d',
    text: '#e6edf3', muted: '#9ba3ad', accent: '#58a6ff', good: '#3fb950', goodInk: '#0f2e1a',
    goodText: '#7ee787', chip: '#1c2330', chipText: '#c9d1d9', url: '#9ba3ad',
    dots: ['#ff5f57', '#febc2e', '#28c840'],
  },
  light: {
    paper: '#f3f5f8', ink: '#d2d9e2', card: '#ffffff', edge: '#d0d7de', chrome: '#e9edf2',
    text: '#1f2328', muted: '#59636e', accent: '#0969da', good: '#1a7f37', goodInk: '#dafbe1',
    goodText: '#1a7f37', chip: '#f6f8fa', chipText: '#1f2328', url: '#59636e',
    dots: ['#ff5f57', '#febc2e', '#28c840'],
  },
};

// ---------------------------------------------------------------- helpers
const esc = (s) => String(s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

function assertAscii(value, where) {
  const s = typeof value === 'string' ? value : JSON.stringify(value);
  if (/[^\x00-\x7F]/.test(s)) throw new Error(`Non-ASCII character in ${where}`);
}
assertAscii(cfg, 'profile.config.json');

const up4 = (n) => Math.ceil(n / CELL) * CELL;

// Greedy word wrap. Throws if one word cannot fit, so nothing overflows silently.
function wrap(text, maxPx, size, em) {
  const max = Math.floor(maxPx / (size * em));
  const lines = [];
  let cur = '';
  for (const word of String(text).split(/\s+/).filter(Boolean)) {
    if (word.length > max) throw new Error(`"${word}" does not fit in ${maxPx}px at ${size}px`);
    const next = cur ? `${cur} ${word}` : word;
    if (next.length > max) {
      lines.push(cur);
      cur = word;
    } else {
      cur = next;
    }
  }
  if (cur) lines.push(cur);
  return lines;
}

// Largest size (<= pref) at which a single line fits maxW.
function fitSize(str, maxW, em, pref) {
  const size = Math.min(pref, Math.floor((maxW / (str.length * em)) * 10) / 10);
  if (size < 9) throw new Error(`"${str}" does not fit in ${maxW}px`);
  return size;
}

function assertFits(str, maxW, size, em) {
  if (str.length * size * em > maxW) throw new Error(`"${str}" is wider than ${maxW}px`);
}

const txt = (x, y, str, o = {}) =>
  `<text x="${x}" y="${y}" class="${o.mono ? 'm' : 's'}" font-size="${o.size ?? 14}" font-weight="${o.weight ?? 400}" fill="${o.fill}"${o.anchor ? ` text-anchor="${o.anchor}"` : ''}>${esc(str)}</text>`;

// Lays out wrapped paragraphs as ops (card-relative coordinates). Returns the last baseline.
function textBlock(ops, paras, o) {
  let base = o.base;
  paras.forEach((lines, i) => lines.forEach((line, j) => {
    base += j > 0 ? o.lh : (i === 0 ? o.gap : o.lh + (o.pgap ?? 0));
    ops.push({ str: line, x: o.x, y: base, size: o.size, mono: o.mono, weight: o.weight, color: o.color });
  }));
  return base;
}

// Single-line label that shrinks (down to 9px) so it always fits its box.
function labelOp(str, x, y, maxW, color) {
  return { str, x, y, size: fitSize(str, maxW, W_MONO, 11), mono: true, color };
}

const emit = (ops, pal, dx = 0) => ops
  .map((o) => txt(o.x + dx, o.y, o.str, { mono: o.mono, size: o.size, weight: o.weight, fill: pal[o.color], anchor: o.anchor }))
  .join('');

// Places items left to right, wrapping to a new row when the next one would pass maxX.
function placeFlow(items, { x0, maxX, gap, widthOf }) {
  const placed = [];
  let x = x0;
  let row = 0;
  for (const item of items) {
    const w = widthOf(item);
    if (x + w > maxX && x > x0) {
      x = x0;
      row++;
    }
    placed.push({ item, x, row, w });
    x += w + gap;
  }
  return { placed, rows: row + 1 };
}

// ---------------------------------------------------------------- dither engine
function bayerMatrix(size) {
  let m = [[0]];
  let n = 1;
  while (n < size) {
    const N = n * 2;
    const next = Array.from({ length: N }, () => new Array(N).fill(0));
    for (let y = 0; y < n; y++) {
      for (let x = 0; x < n; x++) {
        const v = 4 * m[y][x];
        next[y][x] = v;
        next[y][x + n] = v + 2;
        next[y + n][x] = v + 3;
        next[y + n][x + n] = v + 1;
      }
    }
    m = next;
    n = N;
  }
  return m;
}
const BAYER = bayerMatrix(8);
const thresh = (gx, gy) => (BAYER[gy % 8][gx % 8] + 0.5) / 64;

// Page-level tone field in [0, 1], in global page px: a diagonal gradient plus a soft glow behind the hero.
let PAGE_H = 1;
const GLOW = { x: 676, y: 240 };
function tone(x, y) {
  const u = x / PAGE_W;
  const v = y / PAGE_H;
  const diag = 0.5 * u + 0.5 * v;
  const glow = Math.exp(-((x - GLOW.x) ** 2) / (2 * 230 ** 2) - ((y - GLOW.y) ** 2) / (2 * 170 ** 2));
  return Math.min(1, Math.max(0, 0.08 + 0.42 * diag + 0.45 * glow));
}

// Ordered (Bayer 8x8) dither of the tone field for one segment. Ink runs become rectangles
// in cell units, scaled by CELL so every edge lands on whole pixels.
function backdrop(x0, y0, w, h, pal) {
  if (x0 % CELL || y0 % CELL) throw new Error('segment origin must sit on the dither grid');
  const cols = Math.ceil(w / CELL);
  const rows = Math.ceil(h / CELL);
  let d = '';
  for (let r = 0; r < rows; r++) {
    const gy = y0 / CELL + r;
    let start = -1;
    for (let c = 0; c <= cols; c++) {
      const gx = x0 / CELL + c;
      const on = c < cols && tone((gx + 0.5) * CELL, (gy + 0.5) * CELL) > thresh(gx, gy);
      if (on && start < 0) start = c;
      if (!on && start >= 0) {
        d += `M${start} ${r}h${c - start}v1h-${c - start}z`;
        start = -1;
      }
    }
  }
  return `<rect width="${w}" height="${h}" fill="${pal.paper}"/>`
    + `<path transform="scale(${CELL})" fill="${pal.ink}" d="${d}"/>`;
}

// Dithered sphere for the hero accent. Returns one path; two light positions are cross-faded in CSS.
const SPHERE = { cx: 676, r: 84 };
function sphereD(cy, light) {
  const m = Math.hypot(...light);
  const [lx, ly, lz] = light.map((v) => v / m);
  const { cx, r } = SPHERE;
  const cell = SPHERE_CELL;
  const n = (2 * r) / cell;
  const x0 = cx - r;
  const y0 = cy - r;
  let d = '';
  for (let row = 0; row < n; row++) {
    let start = -1;
    for (let c = 0; c <= n; c++) {
      let on = false;
      if (c < n) {
        const dx = (x0 + (c + 0.5) * cell - cx) / r;
        const dy = (y0 + (row + 0.5) * cell - cy) / r;
        const q = dx * dx + dy * dy;
        if (q < 1) {
          const diff = Math.max(0, dx * lx + dy * ly + Math.sqrt(1 - q) * lz);
          on = 0.1 + 0.9 * diff > thresh(c, row);
        }
      }
      if (on && start < 0) start = c;
      if (!on && start >= 0) {
        const len = (c - start) * cell;
        d += `M${x0 + start * cell} ${y0 + row * cell}h${len}v${cell}h-${len}z`;
        start = -1;
      }
    }
  }
  return d;
}
const SPHERE_LIGHTS = [[-0.55, -0.55, 0.63], [0.45, -0.35, 0.82]];

// Window outline for one segment. Edges use 0.5px offsets so they stay crisp.
// Sides run the full segment height, so consecutive segments join into one frame.
function frame(x0, h, { left = true, right = true, top = false, bottom = false, pal }) {
  const L = WIN_L + 0.5 - x0;
  const R = WIN_R - 0.5 - x0;
  const T = TOP + 0.5;
  const B = h - 0.5;
  const y1 = top ? T + WIN_RAD : 0;
  const y2 = bottom ? B - WIN_RAD : h;
  let d = '';
  if (top) d += `M${L} ${T + WIN_RAD}A${WIN_RAD} ${WIN_RAD} 0 0 1 ${L + WIN_RAD} ${T}H${R - WIN_RAD}A${WIN_RAD} ${WIN_RAD} 0 0 1 ${R} ${T + WIN_RAD}`;
  if (bottom) d += `M${L} ${B - WIN_RAD}A${WIN_RAD} ${WIN_RAD} 0 0 0 ${L + WIN_RAD} ${B}H${R - WIN_RAD}A${WIN_RAD} ${WIN_RAD} 0 0 0 ${R} ${B - WIN_RAD}`;
  if (left) d += `M${L} ${y1}V${y2}`;
  if (right) d += `M${R} ${y1}V${y2}`;
  return `<path d="${d}" fill="none" stroke="${pal.edge}"/>`;
}

function svgDoc(w, h, title, body) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">`
    + `<title>${esc(title)}</title><style>${STYLE}</style>${body}</svg>\n`;
}

// ---------------------------------------------------------------- panels
// A panel is one segment of the window: { id, title, x0, w, h, pageY, left, right, top, bottom, draw(pal) }.
// Panels in the same row share pageY and h, so the open source cards sit side by side.

function heroLayout() {
  const summary = wrap(cfg.summary, 480, 14.5, W_SANS);
  const pillDefs = [
    { label: cfg.openToWork.status, status: true },
    { label: cfg.location },
    { label: cfg.openToWork.modes },
  ];
  const pillW = (p) => Math.ceil(p.label.length * 12 * W_MONO) + (p.status ? 40 : 24);
  const flow = placeFlow(pillDefs, { x0: 66, maxX: 546, gap: 8, widthOf: pillW });
  const pillTop = 138 + (summary.length - 1) * 20 + 16;
  const lookingY = pillTop + (flow.rows - 1) * 34 + 26 + 24;
  return { summary, pills: flow.placed, pillTop, lookingY, cardH: lookingY + 26 };
}

function heroPanel() {
  const CT = 98;
  const L = heroLayout();
  const cy = CT + Math.round(L.cardH / 2);
  GLOW.x = SPHERE.cx;
  GLOW.y = cy;
  const sphereA = sphereD(cy, SPHERE_LIGHTS[0]);
  const sphereB = sphereD(cy, SPHERE_LIGHTS[1]);
  const looking = `looking for ${cfg.openToWork.roles}`;
  assertFits(looking, 480, 12, W_MONO);
  assertFits(cfg.name, 480, 36, W_SANS);
  assertFits(cfg.headline, 480, 17, W_SANS);

  return {
    id: 'hero', x0: 0, w: PAGE_W, h: up4(CT + L.cardH + GAP), top: true,
    title: `${cfg.name}, ${cfg.headline}. ${cfg.location}. ${cfg.openToWork.status}.`,
    draw: (pal) => {
      const clipW = WIN_R - WIN_L;
      let s = `<clipPath id="chrome"><rect x="${WIN_L}" y="${TOP}" width="${clipW}" height="200" rx="${WIN_RAD}"/></clipPath>`;
      s += `<g clip-path="url(#chrome)"><rect x="${WIN_L}" y="${TOP}" width="${clipW}" height="70" fill="${pal.chrome}"/></g>`;
      s += `<rect x="${WIN_L}" y="84" width="${clipW}" height="1" fill="${pal.edge}"/>`;
      s += pal.dots.map((c, i) => `<circle cx="${34 + i * 16}" cy="34" r="5" fill="${c}"/>`).join('');
      s += `<rect x="100.5" y="24.5" width="616" height="19" rx="9.5" fill="${pal.card}" stroke="${pal.edge}"/>`;
      s += txt(112, 38, cfg.portfolio.replace('https://', ''), { mono: true, size: 11, fill: pal.url });
      s += txt(36, 74, 'about . work . open source . stack', { mono: true, size: 12, fill: pal.muted });

      s += `<rect x="${CARD_L + 0.5}" y="${CT + 0.5}" width="${CARD_R - CARD_L - 1}" height="${L.cardH - 1}" rx="${CARD_RAD}" fill="${pal.card}" stroke="${pal.edge}"/>`;
      s += `<g class="sa"><path d="${sphereA}" fill="${pal.accent}"/></g>`;
      s += `<g class="sb"><path d="${sphereB}" fill="${pal.accent}"/></g>`;

      s += txt(66, CT + 34, '$ whoami', { mono: true, size: 13, fill: pal.muted });
      s += `<rect class="cur" x="${66 + 8 * 13 * W_MONO + 4}" y="${CT + 20}" width="8" height="15" fill="${pal.accent}"/>`;
      s += txt(66, CT + 80, cfg.name, { size: 36, weight: 700, fill: pal.text });
      s += txt(66, CT + 110, cfg.headline, { size: 17, weight: 600, fill: pal.accent });
      L.summary.forEach((line, i) => {
        s += txt(66, CT + 138 + i * 20, line, { size: 14.5, fill: pal.muted });
      });
      for (const { item, x, row, w } of L.pills) {
        const y = CT + L.pillTop + row * 34;
        if (item.status) {
          s += `<rect x="${x}" y="${y}" width="${w}" height="26" rx="13" fill="${pal.goodInk}" stroke="${pal.good}"/>`;
          s += `<circle class="pulse" cx="${x + 15}" cy="${y + 13}" r="4" fill="${pal.good}"/>`;
          s += txt(x + 27, y + 17, item.label, { mono: true, size: 12, weight: 600, fill: pal.goodText });
        } else {
          s += `<rect x="${x}" y="${y}" width="${w}" height="26" rx="13" fill="${pal.chip}" stroke="${pal.edge}"/>`;
          s += txt(x + 12, y + 17, item.label, { mono: true, size: 12, fill: pal.chipText });
        }
      }
      s += txt(66, CT + L.lookingY, looking, { mono: true, size: 12, fill: pal.muted });
      return s;
    },
  };
}

function headerPanel(id, label, meta) {
  const mono = 14;
  const labelX = 36 + 3 * mono * W_MONO;
  return {
    id, x0: 0, w: PAGE_W, h: 48, title: label,
    draw: (pal) => `<rect x="${WIN_L}" y="0" width="${WIN_R - WIN_L}" height="48" fill="${pal.paper}"/>`
      + `<rect x="${WIN_L}" y="47" width="${WIN_R - WIN_L}" height="1" fill="${pal.edge}"/>`
      + txt(36, 30, '##', { mono: true, size: mono, fill: pal.muted })
      + txt(labelX, 30, label, { mono: true, size: mono, weight: 700, fill: pal.text })
      + txt(CARD_R, 30, meta, { mono: true, size: 12, fill: pal.muted, anchor: 'end' }),
  };
}

// Full-width card (now building, also). Every card is its own image, so its box is the link target.
function workPanel(p) {
  const ops = [];
  const cardW = CARD_R - CARD_L;
  const inner = cardW - 48;
  ops.push({ str: p.shownUrl, x: 24, y: TOP + 24, size: fitSize(p.shownUrl, 500, W_MONO, 11), mono: true, color: 'muted' });
  ops.push({ str: 'open >', x: cardW - 24, y: TOP + 24, size: 12, mono: true, color: 'accent', anchor: 'end' });
  ops.push({ str: p.name, x: 24, y: TOP + 52, size: 19, weight: 700, color: 'text' });
  const paras = p.body.map((t) => wrap(t, inner, 13.5, W_SANS));
  const lastBody = textBlock(ops, paras, { base: TOP + 52, x: 24, gap: 26, lh: 19, pgap: 6, size: 13.5, color: 'muted' });
  const tags = wrap(p.tags.join(' | '), inner, 11, W_MONO);
  const lastTag = textBlock(ops, [tags], { base: lastBody, x: 24, gap: 26, lh: 16, size: 11, mono: true, color: 'accent' });
  const cardH = lastTag + 22 - TOP;
  return {
    id: p.id, x0: 0, w: PAGE_W, h: up4(cardH + TOP + GAP), title: `${p.name}: ${p.short}`,
    draw: (pal) => `<rect x="${CARD_L + 0.5}" y="${TOP + 0.5}" width="${cardW - 1}" height="${cardH - 1}" rx="${CARD_RAD}" fill="${pal.card}" stroke="${pal.edge}"/>`
      + emit(ops, pal, CARD_L),
  };
}

// Open source cards: three segments that share one height and one card height.
// Segment 1 carries the left window edge, segment 3 the right one; the card is inside each segment.
const OSS_SEGS = [
  { x0: 0, w: 288, cardX: 36, left: true, right: false },
  { x0: 288, w: 256, cardX: 292, left: false, right: false },
  { x0: 544, w: 286, cardX: 548, left: false, right: true },
];
const OSS_CARD_W = 246;

function ossLayout(p) {
  const inner = OSS_CARD_W - 36;
  const ops = [];
  ops.push(labelOp(p.repo, 18, TOP + 24, inner, 'muted'));
  ops.push({ str: p.name, x: 18, y: TOP + 46, size: 18, weight: 700, color: 'text' });
  const meta = wrap(p.meta, inner, 11, W_MONO);
  const lastMeta = textBlock(ops, [meta], { base: TOP + 46, x: 18, gap: 20, lh: 16, size: 11, mono: true, color: 'muted' });
  const paras = p.body.map((t) => wrap(t, inner, 12.5, W_SANS));
  const lastBody = textBlock(ops, paras, { base: lastMeta, x: 18, gap: 26, lh: 17, pgap: 8, size: 12.5, color: 'text' });
  const tags = wrap(p.tags.join(' | '), inner, 11, W_MONO);
  const lastTag = textBlock(ops, [tags], { base: lastBody, x: 18, gap: 26, lh: 16, size: 11, mono: true, color: 'accent' });
  return { ops, cardH: lastTag + 22 - TOP };
}

function ossRow() {
  const laid = cfg.oss.map(ossLayout);
  const cardH = Math.max(...laid.map((l) => l.cardH));
  const h = up4(cardH + TOP + GAP);
  return cfg.oss.map((p, i) => {
    const seg = OSS_SEGS[i];
    return {
      id: p.id, x0: seg.x0, w: seg.w, h, title: `${p.name}: ${p.short}`,
      left: seg.left, right: seg.right,
      draw: (pal) => `<rect x="${seg.cardX - seg.x0 + 0.5}" y="${TOP + 0.5}" width="${OSS_CARD_W - 1}" height="${cardH - 1}" rx="${CARD_RAD}" fill="${pal.card}" stroke="${pal.edge}"/>`
        + emit(laid[i].ops, pal, seg.cardX - seg.x0),
    };
  });
}

function stackPanel() {
  const groups = Object.entries(cfg.stack);
  const inner = 710;
  const chipW = (t) => Math.ceil(t.length * 12 * W_MONO) + 22;
  let y = 66;
  const laid = groups.map(([label, items]) => {
    const f = placeFlow(items, { x0: 60, maxX: 770, gap: 8, widthOf: chipW });
    const top = y + 14;
    const g = { label, placed: f.placed, base: y + 4, top };
    y = top + (f.rows - 1) * 34 + 24 + 22;
    return g;
  });
  const fun = wrap(`fun: ${cfg.fun.join('. ')}.`, inner, 11, W_MONO);
  const funBase = y + 10;
  const lastFun = funBase + (fun.length - 1) * 16;
  const cardBottom = lastFun + 26;
  const h = up4(cardBottom + GAP + 34);
  const host = cfg.portfolio.replace('https://', '');
  return {
    id: 'stack', x0: 0, w: PAGE_W, h, bottom: true,
    title: `Stack: ${groups.map(([k, v]) => `${k}: ${v.join(', ')}`).join('. ')}`,
    draw: (pal) => {
      const cardW = CARD_R - CARD_L;
      let s = `<rect x="${CARD_L + 0.5}" y="${TOP + 0.5}" width="${cardW - 1}" height="${cardBottom - TOP - 1}" rx="${CARD_RAD}" fill="${pal.card}" stroke="${pal.edge}"/>`;
      s += txt(60, 38, 'rijudevx.github.io/stack', { mono: true, size: 11, fill: pal.muted });
      for (const g of laid) {
        s += txt(60, g.base, g.label, { mono: true, size: 11, weight: 700, fill: pal.muted });
        for (const { item, x, row } of g.placed) {
          const cy = g.top + row * 34;
          s += `<rect x="${x}" y="${cy}" width="${chipW(item)}" height="24" rx="12" fill="${pal.chip}" stroke="${pal.edge}"/>`;
          s += txt(x + 11, cy + 16, item, { mono: true, size: 12, fill: pal.chipText });
        }
      }
      fun.forEach((line, i) => {
        s += txt(60, funBase + i * 16, line, { mono: true, size: 11, fill: pal.muted });
      });
      // Footer band closes the window: rounded bottom corners via a clip that starts above the band.
      s += `<clipPath id="foot"><rect x="${WIN_L}" y="${h - 48}" width="${WIN_R - WIN_L}" height="48" rx="${WIN_RAD}"/></clipPath>`;
      s += `<g clip-path="url(#foot)"><rect x="${WIN_L}" y="${h - 34}" width="${WIN_R - WIN_L}" height="34" fill="${pal.chrome}"/></g>`;
      s += `<rect x="${WIN_L}" y="${h - 34}" width="${WIN_R - WIN_L}" height="1" fill="${pal.edge}"/>`;
      s += txt(CARD_L, h - 13, cfg.name, { mono: true, size: 11, fill: pal.muted });
      s += txt(CARD_R, h - 13, host, { mono: true, size: 11, fill: pal.muted, anchor: 'end' });
      return s;
    },
  };
}

// ---------------------------------------------------------------- assemble
const rows = [
  [heroPanel()],
  [headerPanel('sec-now', 'now building', `${cfg.now.length} projects`)],
  ...cfg.now.map((p) => [workPanel(p)]),
  [headerPanel('sec-oss', 'open source', `${cfg.oss.length} repos`)],
  ossRow(),
  [headerPanel('sec-also', 'also', 'shipped')],
  ...cfg.also.map((p) => [workPanel(p)]),
  [headerPanel('sec-stack', 'stack', 'backend first')],
  [stackPanel()],
];

let y = 0;
for (const row of rows) {
  for (const p of row) {
    if (p.h !== row[0].h) throw new Error(`${p.id}: panels in a row must share a height`);
    p.pageY = y;
    p.left = p.left ?? true;
    p.right = p.right ?? true;
    p.top = p.top ?? false;
    p.bottom = p.bottom ?? false;
  }
  y += row[0].h;
}
PAGE_H = y;
const panels = rows.flat();

const hashes = {};
const files = new Set();
mkdirSync(OUT_DIR, { recursive: true });

for (const p of panels) {
  for (const theme of ['dark', 'light']) {
    const pal = PAL[theme];
    const name = `${p.id}-${theme}.svg`;
    const body = backdrop(p.x0, p.pageY, p.w, p.h, pal)
      + p.draw(pal)
      + frame(p.x0, p.h, { left: p.left, right: p.right, top: p.top, bottom: p.bottom, pal });
    const svg = svgDoc(p.w, p.h, p.title, body);
    assertAscii(svg, name);
    const bytes = Buffer.byteLength(svg);
    if (bytes > 150 * 1024) throw new Error(`${name} is ${bytes} bytes (limit ~150 KB)`);
    writeFileSync(join(OUT_DIR, name), svg);
    files.add(name);
    hashes[name] = createHash('sha256').update(svg).digest('hex').slice(0, 8);
  }
}

// Remove stale generated SVGs.
for (const f of existsSync(OUT_DIR) ? readdirSync(OUT_DIR) : []) {
  if (f.endsWith('.svg') && !files.has(f)) rmSync(join(OUT_DIR, f));
}

// ---------------------------------------------------------------- README
const ref = (id, theme) => `generated/${id}-${theme}.svg?v=${hashes[`${id}-${theme}.svg`]}`;

// align="top" keeps each image flush with the next one, so the window edges join with no gap.
// Widths are percentages of the 830 px design so every panel scales together with GitHub's
// README column (735 px on a typical laptop). Floored so the three OSS cards never wrap.
const pct = (px) => `${Math.floor((px / PAGE_W) * 10000) / 100}%`;

function picture(id, alt, width) {
  return [
    '<picture>',
    `  <source media="(prefers-color-scheme: dark)" srcset="${ref(id, 'dark')}">`,
    `  <img align="top" src="${ref(id, 'light')}" alt="${esc(alt)}" width="${pct(width)}">`,
    '</picture>',
  ].join('\n');
}

const stackText = Object.entries(cfg.stack)
  .map(([label, items]) => `- ${label[0].toUpperCase()}${label.slice(1)}: ${items.join(', ')}`)
  .join('\n');
const plainList = (items) => items.map((i) => `- ${i}`).join('\n');

const heroAlt = `${cfg.name}. ${cfg.headline}. ${cfg.summary} ${cfg.location}. ${cfg.openToWork.status}: ${cfg.openToWork.roles}, ${cfg.openToWork.modes}.`;
const linked = (url, inner) => [`<a href="${url}">`, inner, '</a>'].join('\n');

const blocks = [
  linked(cfg.portfolio, picture('hero', heroAlt, 830)),
  picture('sec-now', 'Now building', 830),
  ...cfg.now.map((p) => linked(p.url, picture(p.id, `${p.name}: ${p.short}`, 830))),
  picture('sec-oss', 'Open source', 830),
  // No table: GitHub's CSS pads and borders table cells, which would break the window edges.
  // The three cards sit inline on one line with no whitespace between them.
  cfg.oss.map((p, i) => `<a href="${p.url}">${picture(p.id, `${p.name}: ${p.short}`, OSS_SEGS[i].w).replace(/\n\s*/g, '')}</a>`).join(''),
  picture('sec-also', 'Also', 830),
  ...cfg.also.map((p) => linked(p.url, picture(p.id, `${p.name}: ${p.short}`, 830))),
  picture('sec-stack', 'Stack', 830),
  picture('stack', `Stack: ${stackText.replace(/^- /gm, '').replace(/\n/g, '. ')}`, 830),
];

const linkRow = cfg.links
  .map((l) => `<a href="${l.url}">${l.label}</a>`)
  .join(' . ');

const readme = `<div align="center">
${blocks.join('\n')}
</div>

<p align="center">
<samp>${linkRow}</samp>
</p>

<details>
<summary>Text version</summary>

**${cfg.name}**, ${cfg.headline} in [Selegic](https://selegic.com), ${cfg.location}. ${cfg.summary}

**Open to work:** ${cfg.openToWork.roles}, ${cfg.openToWork.modes}.

### Now building

${cfg.now.map((p) => `- [${p.name}](${p.url}): ${p.short}`).join('\n')}

### Open source

${cfg.oss.map((p) => `- [${p.name}](${p.url}) (${p.meta}): ${p.short}`).join('\n')}

### Also

${cfg.also.map((p) => `- [${p.name}](${p.url}): ${p.short}`).join('\n')}
${plainList([cfg.ios])}

### Stack

${stackText}

### Fun

${plainList(cfg.fun)}

### Links

${cfg.links.map((l) => `- [${l.label}](${l.url})`).join('\n')}

</details>
`;

assertAscii(readme, 'README.md');
writeFileSync(join(ROOT, 'README.md'), readme);
console.log(`Wrote ${files.size} SVGs to generated/ and README.md`);
