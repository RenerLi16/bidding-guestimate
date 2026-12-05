// Reads reveals from an in-game screenshot of the board (表格 panel closed).
// Pure functions on ImageData-like objects { width, height, data: RGBA }, so it runs in the browser and in Node.
//
// What the game draws:  fill colour = rarity · solid border = exact outline · dashed single cell = partial reveal
//                       light-grey glyph in the middle = type · no glyph = type unknown
import { boardPlanes, tilesFrom, looksLikeArt, identify, catalogFeature } from './itemart.js?v=202612052003';
import { TYPE_ICONS } from './typeicons.js?v=202612052003';

const COLS = 12, ROWS = 10, CELL = 100, NW = COLS * CELL, NH = ROWS * CELL;
const GAP_LINE = 0.85;     // share of a boundary that must show a dividing line for it to count as a gap between items
const MAYBE_ACCEPT = 0.6;  // match score needed to call an icon-less reveal an item picture
const SHAPES = [[1, 1], [2, 1], [1, 2], [2, 2], [3, 2], [2, 3], [3, 3], [4, 3], [3, 4]];

// OpenCV-style HSV: H 0..180, S 0..255, V 0..255
function hsvOf(r, g, b) {
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
  const v = mx, s = mx === 0 ? 0 : (d * 255) / mx;
  let h = 0;
  if (d > 0) {
    if (mx === r) h = 60 * (((g - b) / d) % 6);
    else if (mx === g) h = 60 * ((b - r) / d + 2);
    else h = 60 * ((r - g) / d + 4);
    if (h < 0) h += 360;
  }
  return [h / 2, s, v];
}
function toHSV(img) {
  const n = img.width * img.height, H = new Float32Array(n), S = new Float32Array(n), V = new Float32Array(n);
  const d = img.data;
  for (let i = 0; i < n; i++) { const [h, s, v] = hsvOf(d[4 * i], d[4 * i + 1], d[4 * i + 2]); H[i] = h; S[i] = s; V[i] = v; }
  return { w: img.width, h: img.height, H, S, V };
}
function grayOf(img) {
  const n = img.width * img.height, g = new Float32Array(n), d = img.data;
  for (let i = 0; i < n; i++) g[i] = 0.299 * d[4 * i] + 0.587 * d[4 * i + 1] + 0.114 * d[4 * i + 2];
  return g;
}
function bilinear(img, x, y, out, o) {
  const W = img.width, H = img.height, d = img.data;
  x = Math.min(W - 1.001, Math.max(0, x)); y = Math.min(H - 1.001, Math.max(0, y));
  const x0 = x | 0, y0 = y | 0, fx = x - x0, fy = y - y0;
  const i00 = 4 * (y0 * W + x0), i10 = i00 + 4, i01 = i00 + 4 * W, i11 = i01 + 4;
  for (let c = 0; c < 3; c++)
    out[o + c] = (d[i00 + c] * (1 - fx) + d[i10 + c] * fx) * (1 - fy) + (d[i01 + c] * (1 - fx) + d[i11 + c] * fx) * fy;
  out[o + 3] = 255;
}
function resample(img, x0, y0, sx, sy, W, H) {
  const out = new Uint8ClampedArray(W * H * 4);
  for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) bilinear(img, x0 + (i + 0.5) * sx - 0.5, y0 + (j + 0.5) * sy - 0.5, out, 4 * (j * W + i));
  return { width: W, height: H, data: out };
}
// connected components (4-connected) of a 0/1 mask, returns labels and per-label stats
function components(mask, w, h) {
  const lab = new Int32Array(w * h).fill(-1), stats = [];
  const stack = [];
  for (let s = 0; s < w * h; s++) {
    if (!mask[s] || lab[s] >= 0) continue;
    const id = stats.length; let x0 = w, y0 = h, x1 = -1, y1 = -1, area = 0;
    lab[s] = id; stack.push(s);
    while (stack.length) {
      const p = stack.pop(), x = p % w, y = (p / w) | 0; area++;
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      const nb = [x > 0 ? p - 1 : -1, x < w - 1 ? p + 1 : -1, y > 0 ? p - w : -1, y < h - 1 ? p + w : -1];
      for (const q of nb) if (q >= 0 && mask[q] && lab[q] < 0) { lab[q] = id; stack.push(q); }
    }
    stats.push({ x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1, area });
  }
  return { lab, stats };
}

// ---------------------------------------------------------------- 1. find the board
function findBoard(img) {
  const k = Math.max(1, Math.ceil(img.width / 1000));             // work on a reduced copy
  const w = Math.floor(img.width / k), h = Math.floor(img.height / k);
  const small = resample(img, 0, 0, k, k, w, h);
  const V = toHSV(small).V;
  let m = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) m[i] = V[i] < 60 ? 1 : 0;
  // close small gaps (dilate then erode, 3x3)
  const morph = (src, dil) => { const o = new Uint8Array(w * h); for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { let v = dil ? 0 : 1; for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) { const X = x + dx, Y = y + dy; const s = (X < 0 || Y < 0 || X >= w || Y >= h) ? (dil ? 0 : 1) : src[Y * w + X]; if (dil) v |= s; else v &= s; } o[y * w + x] = v; } return o; };
  m = morph(morph(m, true), false);
  const { stats } = components(m, w, h);
  const c = stats.filter(s => s.w / s.h > 1.1 && s.w / s.h < 1.3 && s.w > w * 0.2).sort((a, b) => b.area - a.area)[0];
  if (!c) return null;
  return { x: c.x * k, y: c.y * k, w: c.w * k, h: c.h * k };
}
// snap the 12x10 lattice onto the dark lines between cells
function refineGrid(img, b) {
  const g = grayOf(img), W = img.width, H = img.height;
  let c = b.w / COLS;
  const colProfile = (ya, yb) => { const p = new Float32Array(W); const n = yb - ya; for (let y = ya; y < yb; y++) for (let x = 0; x < W; x++) p[x] += g[y * W + x] / n; return p; };
  const Vx = colProfile(Math.floor(b.y + 0.1 * b.h), Math.floor(b.y + 0.9 * b.h));
  let best = null;
  for (let cc = c * 0.94; cc < c * 1.02; cc += 0.1)
    for (let xx = b.x - 0.1 * c; xx < b.x + 0.4 * c; xx += 0.5) {
      let sc = 0, okk = true;
      for (let i = 0; i <= COLS; i++) { const X = Math.floor(xx + i * cc); if (X < 0 || X >= W) { okk = false; break; } sc += Vx[X]; }
      if (okk && (!best || sc < best[0])) best = [sc, xx, cc];
    }
  if (!best) return null;
  const x0 = best[1]; c = best[2];
  const Vy = new Float32Array(H); const xa = Math.floor(x0 + 0.1 * c * COLS), xb = Math.floor(x0 + 0.9 * c * COLS);
  for (let y = 0; y < H; y++) { let s = 0; for (let x = xa; x < xb; x++) s += g[y * W + x]; Vy[y] = s / (xb - xa); }
  let by = null;
  for (let yy = b.y - 0.1 * c; yy < b.y + 0.4 * c; yy += 0.5) {
    let sc = 0, okk = true;
    for (let j = 0; j <= ROWS; j++) { const Y = Math.floor(yy + j * c); if (Y < 0 || Y >= H) { okk = false; break; } sc += Vy[Y]; }
    if (okk && (!by || sc < by[0])) by = [sc, yy];
  }
  if (!by) return null;
  return { x0, y0: by[1], c };
}

// A group of filled cells that is not one valid item shape: split it into valid shapes, cutting where the
// dividing lines are strongest (exact minimum-cost tiling; cost = lines merged over + missing lines cut through).
function retile(cells, frV, frH) {
  if (cells.length > 30) return null;
  const idx = new Map(cells.map(([r, c], k) => [r * COLS + c, k]));
  const has = (r, c) => idx.has(r * COLS + c);
  const rects = cells.map(() => []);
  cells.forEach(([r, c], k) => {
    for (const [w, h] of SHAPES) {
      let ok = true, mask = 0, cost = 0;
      for (let y = r; y < r + h && ok; y++) for (let x = c; x < c + w; x++) { if (!has(y, x)) { ok = false; break; } mask |= 1 << idx.get(y * COLS + x); }
      if (!ok) continue;
      for (let y = r; y < r + h; y++) for (let x = c; x < c + w; x++) {
        if (x < c + w - 1) cost += frV[y][x]; else if (has(y, x + 1)) cost += (1 - frV[y][x]) / 2;
        if (y < r + h - 1) cost += frH[y][x]; else if (has(y + 1, x)) cost += (1 - frH[y][x]) / 2;
        if (x === c && has(y, x - 1)) cost += (1 - frV[y][x - 1]) / 2;
        if (y === r && has(y - 1, x)) cost += (1 - frH[y - 1][x]) / 2;
      }
      rects[k].push({ mask, cost, r0: r, c0: c, w, h });
    }
  });
  const full = cells.length === 31 ? 0x7fffffff : (1 << cells.length) - 1, memo = new Map();
  const solve = cov => {
    if (cov === full) return [0, []];
    if (memo.has(cov)) return memo.get(cov);
    let k = 0; while ((cov >> k) & 1) k++;
    let best = [Infinity, null];
    for (const rc of rects[k]) {
      if (cov & rc.mask) continue;
      const [sc, lst] = solve(cov | rc.mask);
      if (lst && rc.cost + sc < best[0]) best = [rc.cost + sc, [rc, ...lst]];
    }
    memo.set(cov, best); return best;
  };
  const res = solve(0)[1];
  return res && res.map(({ r0, c0, w, h }) => ({ r0, c0, w, h }));
}

// ---------------------------------------------------------------- 2. read the normalized board
function median(arr) { if (!arr.length) return NaN; const a = Float32Array.from(arr).sort(); return a[a.length >> 1]; }
function hueRarity(h) { return (h < 12 || h > 170) ? 0 : h < 40 ? 1 : h < 96 ? 4 : h < 126 ? 3 : 2; }   // Z S C B A -> indices of 'ZSABC'

function glyphFeature(P, cx, cy, half) {
  // light-grey low-saturation pixels in a square around (cx, cy)
  const n = 2 * half, mask = new Uint8Array(n * n);
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
    const X = cx - half + i, Y = cy - half + j;
    if (X < 0 || Y < 0 || X >= NW || Y >= NH) continue;
    const p = Y * NW + X; mask[j * n + i] = (P.S[p] < 60 && P.V[p] > 145) ? 1 : 0;
  }
  const { lab, stats } = components(mask, n, n);
  if (!stats.length) return { frac: 0, feat: null };
  // pieces touching the crop edge are the outline of a grey reveal (white, like the icon), not the icon
  const inner = stats.map((s, i) => (s.x > 0 && s.y > 0 && s.x + s.w < n && s.y + s.h < n ? i : -1)).filter(i => i >= 0);
  if (!inner.length) return { frac: 0, feat: null };
  const big = Math.max(...inner.map(i => stats[i].area));
  const keep = new Set(inner.filter(i => stats[i].area >= 0.02 * big));
  let x0 = n, y0 = n, x1 = -1, y1 = -1, cnt = 0;
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) if (mask[j * n + i] && keep.has(lab[j * n + i])) { cnt++; if (i < x0) x0 = i; if (i > x1) x1 = i; if (j < y0) y0 = j; if (j > y1) y1 = j; }
  const frac = cnt / (n * n);
  if (cnt < 15) return { frac, feat: null };
  const bw = x1 - x0 + 1, bh = y1 - y0 + 1, side = Math.max(bw, bh);
  const ox = Math.round(side / 2 - bw / 2), oy = Math.round(side / 2 - bh / 2);
  const N = 24, feat = new Float32Array(N * N);
  // area resample of the square crop to 24x24
  for (let ty = 0; ty < N; ty++) for (let tx = 0; tx < N; tx++) {
    const sx0 = tx * side / N, sx1 = (tx + 1) * side / N, sy0 = ty * side / N, sy1 = (ty + 1) * side / N;
    let acc = 0, area = 0;
    for (let sy = Math.floor(sy0); sy < Math.ceil(sy1); sy++) for (let sx = Math.floor(sx0); sx < Math.ceil(sx1); sx++) {
      const wgt = (Math.min(sx + 1, sx1) - Math.max(sx, sx0)) * (Math.min(sy + 1, sy1) - Math.max(sy, sy0));
      if (wgt <= 0) continue;
      const i = sx - ox + x0, j = sy - oy + y0;
      const on = (i >= x0 && i <= x1 && j >= y0 && j <= y1 && mask[j * n + i] && keep.has(lab[j * n + i])) ? 1 : 0;
      acc += wgt * on; area += wgt;
    }
    feat[ty * N + tx] = area ? acc / area : 0;
  }
  return { frac, feat };
}
function classifyType(feat) {
  const d = TYPE_ICONS.map(t => { let s = 0; for (let i = 0; i < t.length; i++) s += Math.abs(feat[i] - t[i]); return s / t.length; });
  const order = d.map((v, i) => [v, i]).sort((a, b) => a[0] - b[0]);
  return { type: order[0][1], dist: order[0][0], margin: order[1][0] - order[0][0] };
}

// Inner part of a reveal (away from its outline): an item picture has dark outlines and colours unlike the fill;
// a type icon is a flat light-grey glyph on the fill colour.
// rarity of a reveal from the background colour along its edge (a picture can cover most of the middle)
function edgeRarity(P, pt) {
  const X0 = pt.c0 * CELL + 4, Y0 = pt.r0 * CELL + 4, X1 = (pt.c0 + pt.w) * CELL - 4, Y1 = (pt.r0 + pt.h) * CELL - 4, k = 8, cnt = [0, 0, 0, 0, 0];
  for (let y = Y0; y < Y1; y++) for (let x = X0; x < X1; x++) {
    if (y >= Y0 + k && y < Y1 - k && x >= X0 + k && x < X1 - k) continue;
    const p = y * NW + x; if (P.S[p] > 50 && P.V[p] > 60) cnt[hueRarity(P.H[p])]++;
  }
  return cnt.indexOf(Math.max(...cnt));
}
function artStats(P, pt, fillHue, fillV) {
  const X0 = pt.c0 * CELL, Y0 = pt.r0 * CELL, W = pt.w * CELL, H = pt.h * CELL, m = 14;
  let n = 0, dark = 0, off = 0, mixed = 0;
  for (let y = Y0 + m; y < Y0 + H - m; y++) for (let x = X0 + m; x < X0 + W - m; x++) {
    const p = y * NW + x, s = P.S[p], v = P.V[p]; n++;
    let d = Math.abs(P.H[p] - fillHue); d = Math.min(d, 180 - d);
    if (v < Math.min(70, 0.5 * fillV)) dark++;
    else if (s > 70 && d > 15) off++;
    // neither the fill colour nor the near-white of a type icon (pale pictures)
    else if (!(s > 70 && d <= 15 && Math.abs(v - fillV) < 45) && !(s < 60 && v > 190)) mixed++;
  }
  const st = { dark: dark / n, off: off / n, mixed: mixed / n };
  st.art = st.dark + st.off > 0.02;
  return st;
}

export function readReveals(img, opts = {}) {
  const b = opts.box || findBoard(img);
  if (!b) return { error: 'board' };
  const gr = refineGrid(img, b);
  if (!gr) return { error: 'board' };
  const norm = resample(img, gr.x0, gr.y0, gr.c / CELL, gr.c / CELL, NW, NH);
  const P = { ...toHSV(norm) };
  const at = (x, y) => y * NW + x;
  // occupancy
  const occ = [];
  for (let j = 0; j < ROWS; j++) { occ.push([]); for (let i = 0; i < COLS; i++) {
    let sat = 0, n = 0; const vs = [];
    for (let y = j * CELL + 12; y < (j + 1) * CELL - 12; y += 2) for (let x = i * CELL + 12; x < (i + 1) * CELL - 12; x += 2) { const p = at(x, y); n++; if (P.S[p] > 70) sat++; vs.push(P.V[p]); }
    occ[j].push(sat / n > 0.25 || median(vs) > 75);
  } }
  // is there a dark gap on the boundary? (none inside one reveal)
  // a boundary between two items is a dark line along (nearly) its whole length; inside one item there is none
  // (an item picture's own dark outlines only cross the boundary here and there)
  const lineFrac = (vertical, a, bb, half) => {
    let dark = 0, n = 0;
    const V = (u, t) => vertical ? P.V[at(u, t)] : P.V[at(t, u)];
    for (let t = bb + 15; t < bb + 85; t++) {
      let m = 255; for (let u = a - half; u <= a + half; u++) { const v = V(u, t); if (v < m) m = v; }
      // either properly dark, or (blurry/compressed screenshots) clearly darker than the item on both sides
      const left = (V(a - half - 6, t) + V(a - half - 7, t) + V(a - half - 8, t)) / 3, right = (V(a + half + 6, t) + V(a + half + 7, t) + V(a + half + 8, t)) / 3;
      n++; if (m < 60 || m < Math.min(left, right) - 25) dark++;
    }
    return dark / n;
  };
  const gapScore = (vertical, a, bb) => {
    const fr = lineFrac(vertical, a, bb, 4);
    if (globalThis.GAP_DEBUG) globalThis.GAP_DEBUG.push({ vertical, a, bb, fr, wide: lineFrac(vertical, a, bb, 12) });
    return fr;
  };
  // how strongly each boundary between two filled cells looks like a gap (0..1)
  const frV = [], frH = [];
  for (let j = 0; j < ROWS; j++) { frV.push([]); frH.push([]); for (let i = 0; i < COLS; i++) {
    frV[j].push(i < COLS - 1 && occ[j][i] && occ[j][i + 1] ? gapScore(true, (i + 1) * CELL, j * CELL) : 1);
    frH[j].push(j < ROWS - 1 && occ[j][i] && occ[j + 1][i] ? gapScore(false, (j + 1) * CELL, i * CELL) : 1);
  } }
  const par = Array.from({ length: ROWS * COLS }, (_, i) => i);
  const f = x => { while (par[x] !== x) { par[x] = par[par[x]]; x = par[x]; } return x; };
  for (let j = 0; j < ROWS; j++) for (let i = 0; i < COLS; i++) {
    if (!occ[j][i]) continue;
    if (i < COLS - 1 && occ[j][i + 1] && frV[j][i] < GAP_LINE) par[f(j * COLS + i)] = f(j * COLS + i + 1);
    if (j < ROWS - 1 && occ[j + 1][i] && frH[j][i] < GAP_LINE) par[f(j * COLS + i)] = f((j + 1) * COLS + i);
  }
  const groups = new Map();
  for (let j = 0; j < ROWS; j++) for (let i = 0; i < COLS; i++) if (occ[j][i]) { const r = f(j * COLS + i); if (!groups.has(r)) groups.set(r, []); groups.get(r).push([j, i]); }

  const reveals = [], warnings = [];
  let bp = null;                                  // lower-resolution copies of the board, made only if needed
  for (const cells0 of groups.values()) {
    const rs = cells0.map(c => c[0]), cs = cells0.map(c => c[1]);
    const r0 = Math.min(...rs), c0 = Math.min(...cs), w = Math.max(...cs) - c0 + 1, h = Math.max(...rs) - r0 + 1;
    const rect = cells0.length === w * h && SHAPES.some(([a, bb]) => a === w && bb === h);
    let parts = rect ? [{ r0, c0, w, h }] : retile(cells0, frV, frH);
    if (!parts) { parts = cells0.map(([r, c]) => ({ r0: r, c0: c, w: 1, h: 1, forcedPartial: true })); warnings.push(`r${r0 + 1}c${c0 + 1}`); }
    for (const pt of parts) {
      const X0 = pt.c0 * CELL, Y0 = pt.r0 * CELL, X1 = (pt.c0 + pt.w) * CELL, Y1 = (pt.r0 + pt.h) * CELL;
      // fill colour
      const hues = [], vals = [];
      for (let y = Y0 + 14; y < Y1 - 14; y += 2) for (let x = X0 + 14; x < X1 - 14; x += 2) { const p = at(x, y); if (P.S[p] > 70 && P.V[p] > 50) { hues.push(P.H[p]); vals.push(P.V[p]); } }
      const colored = hues.length > 30;
      const hm = colored ? median(hues) : NaN, fillV = colored ? median(vals) : 120;
      // solid or dashed border: share of bright pixels in a band just inside the outline
      let br = 0, bn = 0;
      const band = (x, y) => { bn++; if (P.V[at(x, y)] > fillV + 25) br++; };
      for (let x = X0 + 10; x < X1 - 10; x++) for (let t = 3; t < 9; t++) { band(x, Y0 + t); band(x, Y1 - 1 - t); }
      for (let y = Y0 + 10; y < Y1 - 10; y++) for (let t = 3; t < 9; t++) { band(X0 + t, y); band(X1 - 1 - t, y); }
      const solid = br / bn > 0.64;
      const partial = pt.forcedPartial || (pt.w === 1 && pt.h === 1 && !solid);
      // type icon
      const g = glyphFeature(P, Math.round((X0 + X1) / 2), Math.round((Y0 + Y1) / 2), 39);
      let type = null, unsure = false;
      if (g.feat && g.frac > 0.06) { const ct = classifyType(g.feat); if (ct.dist < 0.3) { type = ct.type; unsure = ct.margin < 0.05; } else unsure = true; }
      const cells = []; for (let r = pt.r0; r < pt.r0 + pt.h; r++) for (let c = pt.c0; c < pt.c0 + pt.w; c++) cells.push([r, c]);
      // a picture of the item instead of a type icon: the whole item is revealed (identified later by identifyItems)
      let art = null;
      if (!pt.forcedPartial && colored) {
        bp = bp || boardPlanes(norm);
        const tiles = tilesFrom(bp, pt.r0, pt.c0, pt.w, pt.h);
        const st = artStats(P, pt, hm, fillV);
        if (globalThis.ART_DEBUG) globalThis.ART_DEBUG.push({ r: pt.r0, c: pt.c0, w: pt.w, h: pt.h, ...st });
        if (st.art) art = tiles;
      }
      const rv = art
        ? { cells, w: pt.w, h: pt.h, partial: false, rarity: edgeRarity(P, pt), type: null, item: null, unsure: false }
        : { cells: partial ? [[pt.r0, pt.c0]] : cells, w: partial ? null : pt.w, h: partial ? null : pt.h, partial,
            rarity: colored ? hueRarity(hm) : null, type, item: null, unsure };
      if (art) Object.defineProperty(rv, 'art', { value: art, enumerable: false });
      else if (!rv.partial && rv.type === null && colored) {         // no type icon: maybe a pale item picture
        bp = bp || boardPlanes(norm);
        Object.defineProperty(rv, 'maybeArt', { value: tilesFrom(bp, pt.r0, pt.c0, pt.w, pt.h), enumerable: false });
      }
      reveals.push(rv);
    }
  }
  reveals.sort((a, b) => a.cells[0][0] - b.cells[0][0] || a.cells[0][1] - b.cells[0][1]);
  return { reveals, grid: gr, warnings };
}

// Fill in the exact item for reveals that show the item picture.
// items: the site's item list [{ k, id, r, t, w, h }]; loadIcon(id) -> Promise<ImageData> of img/icons/<id>.png
export async function identifyItems(res, items, loadIcon, progress = () => {}) {
  const cache = new Map();
  const feature = id => { if (!cache.has(id)) cache.set(id, loadIcon(id).then(catalogFeature).catch(() => null)); return cache.get(id); };
  const todo = (res.reveals || []).filter(rv => rv.art || rv.maybeArt);
  let n = 0, done = 0;
  for (const rv of todo) {
    progress(done++, todo.length);
    await new Promise(r => setTimeout(r, 0));     // let the page repaint between items
    if (!rv.art && rv.maybeArt) {                 // accept only a clear match
      const cands = items.filter(i => i.w === rv.w && i.h === rv.h && i.r === rv.rarity);
      const m = cands.length ? await identify(rv.maybeArt, cands, feature) : null;
      if (globalThis.MAYBE_DEBUG) globalThis.MAYBE_DEBUG.push({ at: rv.cells[0], w: rv.w, h: rv.h, m });
      if (m && m.score >= MAYBE_ACCEPT && m.margin >= 0.1) { const it = items[m.k]; rv.item = it.k; rv.type = it.t; n++; }
      continue;
    }
    let cands = items.filter(i => i.w === rv.w && i.h === rv.h && i.r === rv.rarity);
    if (!cands.length) cands = items.filter(i => i.w === rv.w && i.h === rv.h);
    const m = cands.length ? await identify(rv.art, cands, feature) : null;
    if (m) { const it = items[m.k]; rv.item = it.k; rv.rarity = it.r; rv.type = it.t; rv.unsure = m.margin < 0.05 || m.score < 0.35; n++; }
    else rv.unsure = true;
  }
  return n;
}
