// Identifies fully revealed items (the item's picture is shown) by matching against the catalog icons.
// Port of the board recognizer's matcher: cut the picture out of its background, shortlist catalog items
// of the same rarity and shape with a small colour descriptor, then decide with normalized template matching.
// Images are { width, height, data: RGBA } objects (canvas ImageData or decoded PNG/JPEG in Node).

// ------------------------------------------------------------------ small image helpers (3-channel float planes)
function planes(img) {                       // ImageData -> { w, h, c: [R, G, B] Float32Array }
  const n = img.width * img.height, c = [new Float32Array(n), new Float32Array(n), new Float32Array(n)];
  for (let i = 0; i < n; i++) { c[0][i] = img.data[4 * i]; c[1][i] = img.data[4 * i + 1]; c[2][i] = img.data[4 * i + 2]; }
  return { w: img.width, h: img.height, c };
}
function crop(p, x0, y0, w, h) {
  const c = p.c.map(() => new Float32Array(w * h));
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const s = (y0 + y) * p.w + x0 + x, d = y * w + x; for (let k = 0; k < 3; k++) c[k][d] = p.c[k][s]; }
  return { w, h, c };
}
// area-average resize when shrinking, bilinear when growing (like OpenCV INTER_AREA)
function resize(p, W, H) {
  W = Math.max(1, Math.round(W)); H = Math.max(1, Math.round(H));
  const c = p.c.map(() => new Float32Array(W * H)), sx = p.w / W, sy = p.h / H;
  if (sx >= 1 && sy >= 1) {
    for (let Y = 0; Y < H; Y++) {
      const y0 = Y * sy, y1 = y0 + sy;
      for (let X = 0; X < W; X++) {
        const x0 = X * sx, x1 = x0 + sx; let a = 0; const acc = [0, 0, 0];
        for (let y = Math.floor(y0); y < Math.min(p.h, Math.ceil(y1)); y++) {
          const wy = Math.min(y + 1, y1) - Math.max(y, y0); if (wy <= 0) continue;
          for (let x = Math.floor(x0); x < Math.min(p.w, Math.ceil(x1)); x++) {
            const wx = Math.min(x + 1, x1) - Math.max(x, x0); if (wx <= 0) continue;
            const wt = wx * wy, s = y * p.w + x; a += wt; acc[0] += wt * p.c[0][s]; acc[1] += wt * p.c[1][s]; acc[2] += wt * p.c[2][s];
          }
        }
        for (let k = 0; k < 3; k++) c[k][Y * W + X] = acc[k] / a;
      }
    }
  } else {
    for (let Y = 0; Y < H; Y++) for (let X = 0; X < W; X++) {
      const x = Math.min(p.w - 1, Math.max(0, (X + 0.5) * sx - 0.5)), y = Math.min(p.h - 1, Math.max(0, (Y + 0.5) * sy - 0.5));
      const xa = Math.floor(x), ya = Math.floor(y), xb = Math.min(p.w - 1, xa + 1), yb = Math.min(p.h - 1, ya + 1), fx = x - xa, fy = y - ya;
      for (let k = 0; k < 3; k++) {
        const q = p.c[k];
        c[k][Y * W + X] = (q[ya * p.w + xa] * (1 - fx) + q[ya * p.w + xb] * fx) * (1 - fy) + (q[yb * p.w + xa] * (1 - fx) + q[yb * p.w + xb] * fx) * fy;
      }
    }
  }
  return { w: W, h: H, c };
}
// OpenCV 8-bit RGB -> Lab (L*255/100, a+128, b+128)
const lin = v => { v /= 255; return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
const LIN = Float32Array.from({ length: 256 }, (_, i) => lin(i));
function labOf(r, g, b) {
  const R = LIN[Math.round(Math.min(255, Math.max(0, r)))], G = LIN[Math.round(Math.min(255, Math.max(0, g)))], B = LIN[Math.round(Math.min(255, Math.max(0, b)))];
  let X = (0.412453 * R + 0.357580 * G + 0.180423 * B) / 0.950456, Y = 0.212671 * R + 0.715160 * G + 0.072169 * B, Z = (0.019334 * R + 0.119193 * G + 0.950227 * B) / 1.088754;
  const f = t => t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116;
  const L = Y > 0.008856 ? 116 * Math.cbrt(Y) - 16 : 903.3 * Y;
  return [L * 255 / 100, 500 * (f(X) - f(Y)) + 128, 200 * (f(Y) - f(Z)) + 128];
}
function toLab(p) {
  const n = p.w * p.h, c = [new Float32Array(n), new Float32Array(n), new Float32Array(n)];
  for (let i = 0; i < n; i++) { const l = labOf(p.c[0][i], p.c[1][i], p.c[2][i]); c[0][i] = l[0]; c[1][i] = l[1]; c[2][i] = l[2]; }
  return { w: p.w, h: p.h, c };
}

// ------------------------------------------------------------------ cut the picture out of its (gradient) background
function bgPlane(p, valid) {
  const { w, h } = p, r = Math.max(3, Math.floor(Math.min(h, w) / 16)), idx = [];
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++)
    if ((y < r || y >= h - r || x < r || x >= w - r) && (!valid || valid[y * w + x])) idx.push(y * w + x);
  return p.c.map(ch => {
    let sel = idx, coef = [ch[idx[0]] || 0, 0, 0];
    for (let it = 0; it < 3 && sel.length >= 3; it++) {
      // least squares v = a + b x/w + c y/h (normal equations)
      const S = [[0, 0, 0], [0, 0, 0], [0, 0, 0]], t = [0, 0, 0];
      for (const i of sel) { const a = [1, (i % w) / w, Math.floor(i / w) / h]; for (let u = 0; u < 3; u++) { t[u] += a[u] * ch[i]; for (let v = 0; v < 3; v++) S[u][v] += a[u] * a[v]; } }
      coef = solve3(S, t) || coef;
      const res = idx.map(i => Math.abs(coef[0] + coef[1] * (i % w) / w + coef[2] * Math.floor(i / w) / h - ch[i]));
      const sorted = Float32Array.from(res).sort(), cut = Math.max(6, sorted[Math.min(sorted.length - 1, Math.floor(0.7 * (sorted.length - 1)))]);
      sel = idx.filter((_, j) => res[j] < cut);
    }
    const out = new Float32Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) out[y * w + x] = coef[0] + coef[1] * x / w + coef[2] * y / h;
    return out;
  });
}
function solve3(A, b) {
  const m = A.map((r, i) => [...r, b[i]]);
  for (let c = 0; c < 3; c++) {
    let p = c; for (let r = c + 1; r < 3; r++) if (Math.abs(m[r][c]) > Math.abs(m[p][c])) p = r;
    if (Math.abs(m[p][c]) < 1e-9) return null; [m[c], m[p]] = [m[p], m[c]];
    for (let r = 0; r < 3; r++) if (r !== c) { const f = m[r][c] / m[c][c]; for (let k = c; k < 4; k++) m[r][k] -= f * m[c][k]; }
  }
  return [m[0][3] / m[0][0], m[1][3] / m[1][1], m[2][3] / m[2][2]];
}
function morph(m, w, h, k, dilate) {
  const o = new Uint8Array(w * h), r = k >> 1;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let v = dilate ? 0 : 1;
    for (let dy = -r; dy <= r && (dilate ? !v : v); dy++) for (let dx = -r; dx <= r; dx++) {
      const X = x + dx, Y = y + dy;
      const s = (X < 0 || Y < 0 || X >= w || Y >= h) ? (dilate ? 0 : 1) : m[Y * w + X];
      if (dilate && s) { v = 1; break; } if (!dilate && !s) { v = 0; break; }
    }
    o[y * w + x] = v;
  }
  return o;
}
function fgMask(p, valid, thr = 28) {
  const lab = toLab(p), bg = bgPlane(lab, valid), { w, h } = p, n = w * h;
  let m = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const d = Math.hypot(lab.c[0][i] - bg[0][i], lab.c[1][i] - bg[1][i], lab.c[2][i] - bg[2][i]);
    m[i] = d > thr && (!valid || valid[i]) ? 1 : 0;
  }
  m = morph(morph(m, w, h, 3, false), w, h, 3, true);                   // open
  // keep components of a reasonable size
  const lab2 = new Int32Array(n).fill(-1), keep = new Uint8Array(n), minA = Math.max(15, 0.01 * n), st = [];
  for (let s = 0; s < n; s++) {
    if (!m[s] || lab2[s] >= 0) continue;
    const comp = [s]; lab2[s] = s; st.push(s);
    while (st.length) { const q = st.pop(), x = q % w, y = (q / w) | 0;
      for (const [X, Y] of [[x - 1, y], [x + 1, y], [x, y - 1], [x, y + 1], [x - 1, y - 1], [x + 1, y - 1], [x - 1, y + 1], [x + 1, y + 1]]) {
        if (X < 0 || Y < 0 || X >= w || Y >= h) continue; const t = Y * w + X;
        if (m[t] && lab2[t] < 0) { lab2[t] = s; st.push(t); comp.push(t); } } }
    if (comp.length >= minA) for (const t of comp) keep[t] = 1;
  }
  return morph(morph(keep, w, h, 5, true), w, h, 5, false);              // close
}
function artCrop(p, mask, pad = 4) {
  const { w, h } = p; let x0 = w, y0 = h, x1 = -1, y1 = -1, cnt = 0;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (mask[y * w + x]) { cnt++; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  if (cnt < 20) return null;
  x0 = Math.max(0, x0 - pad); y0 = Math.max(0, y0 - pad); x1 = Math.min(w, x1 + 1 + pad); y1 = Math.min(h, y1 + 1 + pad);
  const half = resize(crop(p, x0, y0, x1 - x0, y1 - y0), (x1 - x0) / 2, (y1 - y0) / 2);
  return { img: half, aw: half.w, ah: half.h };
}

// ------------------------------------------------------------------ descriptors and matching
const DS = 24;
function descriptor(a) {
  if (!a) return null;
  const r = resize(a.img, DS, DS), q = { w: DS, h: DS, c: r.c.map(ch => ch.map(v => Math.round(Math.min(255, Math.max(0, v))))) };
  const lab = toLab(q), v = new Float32Array(DS * DS * 3);
  for (let k = 0; k < 3; k++) { const ch = lab.c[k]; let m = 0; for (const x of ch) m += x; m /= ch.length; for (let i = 0; i < ch.length; i++) v[i * 3 + k] = ch[i] - m; }
  let nrm = 0; for (const x of v) nrm += x * x; nrm = Math.sqrt(nrm) + 1e-6; for (let i = 0; i < v.length; i++) v[i] /= nrm;
  return { v, aspect: a.aw / a.ah };
}
function descScore(a, b) {
  if (!a || !b) return -1;
  let s = 0; for (let i = 0; i < a.v.length; i++) s += a.v[i] * b.v[i];
  return s - 0.5 * Math.abs(Math.log(a.aspect / b.aspect));
}
// best TM_CCOEFF_NORMED (colour, summed over channels like OpenCV) of a template slid over a tile
function ccoeff(T, I) {
  const tw = T.w, th = T.h, n = tw * th, tz = T.c.map(ch => { let m = 0; for (const x of ch) m += x; m /= n; return ch.map(x => x - m); });
  let tn = 0; for (const ch of tz) for (const x of ch) tn += x * x;
  let best = -1;
  for (let oy = 0; oy + th <= I.h; oy++) for (let ox = 0; ox + tw <= I.w; ox++) {
    let num = 0, ss = 0;
    for (let k = 0; k < 3; k++) {
      const ic = I.c[k], tc = tz[k]; let sum = 0, sq = 0, dot = 0;
      for (let y = 0; y < th; y++) { const ro = (oy + y) * I.w + ox, to = y * tw; for (let x = 0; x < tw; x++) { const v = ic[ro + x]; sum += v; sq += v * v; dot += v * tc[to + x]; } }
      num += dot; ss += sq - sum * sum / n;
    }
    const den = Math.sqrt(Math.max(ss, 0) * tn);
    if (den > 1e-6) { const v = num / den; if (v > best) best = v; }
  }
  return best;
}
function pad(p, q) {                                                     // replicate border
  const W = p.w + 2 * q, H = p.h + 2 * q, c = p.c.map(() => new Float32Array(W * H));
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const s = Math.min(p.h - 1, Math.max(0, y - q)) * p.w + Math.min(p.w - 1, Math.max(0, x - q));
    for (let k = 0; k < 3; k++) c[k][y * W + x] = p.c[k][s];
  }
  return { w: W, h: H, c };
}
function matchScore(t, tile, factors = [0.8, 0.88, 0.96, 1.04]) {
  if (!t) return -1;
  const s0 = Math.min(tile.w / t.aw, tile.h / t.ah), q = Math.max(3, Math.floor(0.06 * Math.min(tile.h, tile.w)));
  const P = pad(tile, q); let best = -1;
  for (const f of factors) {
    const nw = Math.round(t.aw * s0 * f), nh = Math.round(t.ah * s0 * f);
    if (nw < 8 || nh < 8 || nw > P.w || nh > P.h) continue;
    best = Math.max(best, ccoeff(resize(t.img, nw, nh), P));
  }
  return best;
}

// ------------------------------------------------------------------ public
// catalog card icon (138x156): paint over the rarity badge, then cut out the picture
export function catalogFeature(iconImg) {
  const p = crop(planes(iconImg), 3, 8, 132, 140), { w, h } = p, valid = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) valid[y * w + x] = ((x - (w - 18)) ** 2 + (y - (h - 16)) ** 2) < 36 * 36 ? 0 : 1;
  const bg = bgPlane(p, valid);
  for (let i = 0; i < w * h; i++) if (!valid[i]) for (let k = 0; k < 3; k++) p.c[k][i] = Math.min(255, Math.max(0, Math.round(bg[k][i])));
  const art = artCrop(p, fgMask(p, valid));
  if (!art) return null;
  const quarter = resize(art.img, art.aw / 2, art.ah / 2);
  return { desc: descriptor(art), tmpl: { img: quarter, aw: quarter.w, ah: quarter.h } };
}
// a reveal's cut-outs from the normalized board (100 px per cell, RGBA)
export function revealTiles(norm, r, c, w, h) {
  const P = planes(norm), small = resize(P, P.w / 2, P.h / 2), quarter = resize(P, P.w / 4, P.h / 4);
  return { small: crop(small, c * 50 + 4, r * 50 + 4, w * 50 - 8, h * 50 - 8), quarter: crop(quarter, c * 25 + 2, r * 25 + 2, w * 25 - 4, h * 25 - 4) };
}
export function boardPlanes(norm) { const P = planes(norm); return { small: resize(P, P.w / 2, P.h / 2), quarter: resize(P, P.w / 4, P.h / 4) }; }
export function tilesFrom(bp, r, c, w, h) {
  return { small: crop(bp.small, c * 50 + 4, r * 50 + 4, w * 50 - 8, h * 50 - 8), quarter: crop(bp.quarter, c * 25 + 2, r * 25 + 2, w * 25 - 4, h * 25 - 4) };
}
// does this reveal show an item picture (rather than a plain type icon)?
export function looksLikeArt(tiles) {
  const p = tiles.small, m = fgMask(p); let fg = 0, other = 0;
  for (let i = 0; i < p.w * p.h; i++) {
    if (!m[i]) continue; fg++;
    const r = p.c[0][i], g = p.c[1][i], b = p.c[2][i], mx = Math.max(r, g, b), mn = Math.min(r, g, b), s = mx ? (mx - mn) * 255 / mx : 0;
    if (!(s < 60 && mx > 145)) other++;                                  // not the light-grey type icon
  }
  return { fg: fg / (p.w * p.h), other: fg ? other / fg : 0, art: fg > 0.03 * p.w * p.h && other > 0.35 * fg };
}
// candidates: [{ k, id }] of the right rarity and shape; feature(id) -> Promise<catalogFeature>
export async function identify(tiles, candidates, feature, shortlist = 8) {
  const bd = descriptor(artCrop(tiles.small, fgMask(tiles.small)));
  const feats = await Promise.all(candidates.map(c => feature(c.id)));
  const ranked = candidates.map((c, i) => ({ c, f: feats[i], d: feats[i] ? descScore(bd, feats[i].desc) : -2 })).sort((a, b) => b.d - a.d).slice(0, shortlist);
  for (const x of ranked) x.s = matchScore(x.f && x.f.tmpl, tiles.quarter);
  ranked.sort((a, b) => b.s - a.s);
  if (!ranked.length) return null;
  return { k: ranked[0].c.k, score: ranked[0].s, margin: ranked.length > 1 ? ranked[0].s - ranked[1].s : 1 };
}
