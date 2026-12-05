// Board-value estimator engine. Pure functions, no DOM: used by the page (bounds) and the worker (sampling).
//
// clues = {
//   chart:   { all: Row, R: [Row x5], T: [Row x6] }      Row = { count, total, avg, tiles, max, one } (numbers or null)
//   reveals: [ { cells: [[row,col],...], w, h, rarity, type, item } ]   w/h null when the shape is unknown
// }
// settings = { avgMeans: 'item'|'tile', zMax, valueCap (number|null), useLimits, tileMin, tileMax, maxCopies,
//              startBid, bidStep, loserShare }

export const SHAPES = [[1, 1], [2, 1], [1, 2], [2, 2], [3, 2], [2, 3], [3, 3], [4, 3], [3, 4]];
export const COLS = 12, ROWS = 10;
export const FIELDS = ['count', 'total', 'avg', 'tiles', 'max', 'one'];

export const DEFAULT_SETTINGS = {
  avgMeans: 'item', zMax: 3, valueCap: 10000000, useLimits: true, tileMin: 88, tileMax: 120, maxCopies: 6,
  startBid: 600000, bidStep: 500000, loserShare: 0.25, useValuePrior: true,
};

// ------------------------------------------------------------------ model
export function prepare(DATA) {
  const items = DATA.items.map((it, k) => ({ ...it, k }));
  const byR = [0, 1, 2, 3, 4].map(r => items.filter(i => i.r === r).map(i => i.k));
  const cum = byR.map(ks => { let s = 0; return ks.map(k => (s += items[k].p)); });
  const logCount = DATA.countPrior.map(cp => (n => (n < cp.lo || n >= cp.lo + cp.p.length) ? -30 : Math.log(cp.p[n - cp.lo])));
  const tp = DATA.tilesPrior;
  const logTiles = T => (T < tp.lo || T >= tp.lo + tp.p.length) ? -30 : Math.log(tp.p[T - tp.lo]);
  // typical item value per group, used to scale value residuals
  const groups = groupList();
  const scale = groups.map(g => {
    const ks = items.filter(i => inGroup(i, g));
    const w = ks.reduce((s, i) => s + i.p, 0) || 1;
    return Math.max(1, ks.reduce((s, i) => s + i.p * i.v, 0) / w);
  });
  // board-level value factor theta: p(i | r, theta) ∝ p_i * exp(theta * f_i)
  const f = DATA.f, grid = DATA.thetaGrid;
  const logZ = byR.map(ks => grid.map(t => Math.log(ks.reduce((s, k) => s + items[k].p * Math.exp(t * f[k]), 0))));
  const cumG = byR.map(ks => grid.map(t => { let s = 0; return Float64Array.from(ks.map(k => (s += items[k].p * Math.exp(t * f[k])))); }));
  const vp = DATA.valuePrior;
  const logValue = V => { if (!vp) return 0; const b = Math.min(vp.p.length - 1, Math.max(0, Math.floor(V / vp.step))); return Math.log(vp.p[b]); };
  const byRV = byR.map(ks => { const m = new Map(); for (const k of ks) { const v = items[k].v; if (!m.has(v)) m.set(v, []); m.get(v).push(k); } return m; });
  return { DATA, items, byR, byRV, cum, cumG, logZ, f, grid, logCount, logTiles, logValue, groups, scale, obs: DATA.observed };
}

export function groupList() {
  const g = [{ kind: 'all' }];
  for (let r = 0; r < 5; r++) g.push({ kind: 'R', idx: r });
  for (let t = 0; t < 6; t++) g.push({ kind: 'T', idx: t });
  return g;
}
export function inGroup(item, g) {
  return g.kind === 'all' || (g.kind === 'R' ? item.r === g.idx : item.t === g.idx);
}
function rowOf(clues, gi) {
  const g = groupList()[gi];
  if (!clues.chart) return {};
  return (g.kind === 'all' ? clues.chart.all : g.kind === 'R' ? clues.chart.R[g.idx] : clues.chart.T[g.idx]) || {};
}
const num = x => (x === null || x === undefined || x === '' || Number.isNaN(Number(x))) ? null : Number(x);

// allowed catalog items for a reveal
export function allowedFor(model, rv, shapes) {
  if (rv.item !== null && rv.item !== undefined) return [rv.item];
  return model.items.filter(i => (!shapes || shapes.includes(i.w + 'x' + i.h)) &&
    (rv.rarity === null || rv.rarity === undefined || i.r === rv.rarity) &&
    (rv.type === null || rv.type === undefined || i.t === rv.type) &&
    (!rv.w || (i.w === rv.w && i.h === rv.h))).map(i => i.k);
}

// minimum number of occupied tiles implied by reveal positions (board fills row by row with no gaps)
export function prefixTiles(clues) {
  let m = 0;
  for (const rv of clues.reveals || []) for (const [r, c] of rv.cells) m = Math.max(m, r * COLS + c + 1);
  return m;
}

// Geometry from the reveals: which shapes fit around each partial reveal, and how many items of each shape
// can fit in the unrevealed space (an upper bound: cells coverable by that shape / its area).
export function geometry(clues) {
  const rv = clues.reveals || [];
  const key = (r, c) => r * COLS + c;
  const taken = new Map();                       // cell -> reveal index
  rv.forEach((x, i) => { if (!x.partial && x.w) x.cells.forEach(([r, c]) => taken.set(key(r, c), i)); });
  rv.forEach((x, i) => { if (x.partial || !x.w) x.cells.forEach(([r, c]) => taken.set(key(r, c), i)); });
  const freeCell = (r, c, own) => r >= 0 && r < ROWS && c >= 0 && c < COLS && (!taken.has(key(r, c)) || taken.get(key(r, c)) === own);
  const fits = (r0, c0, w, h, own) => { for (let r = r0; r < r0 + h; r++) for (let c = c0; c < c0 + w; c++) if (!freeCell(r, c, own)) return false; return true; };
  // shapes possible for each partial reveal
  const partialShapes = rv.map((x, i) => {
    if (!(x.partial || !x.w)) return null;
    const [r, c] = x.cells[0];
    return SHAPES.filter(([w, h]) => { for (let dr = 0; dr < h; dr++) for (let dc = 0; dc < w; dc++) if (fits(r - dr, c - dc, w, h, i)) return true; return false; })
      .map(([w, h]) => w + 'x' + h);
  });
  // capacity of the unrevealed space per shape
  const cap = {};
  for (const [w, h] of SHAPES) {
    const cov = new Set();
    for (let r = 0; r + h <= ROWS; r++) for (let c = 0; c + w <= COLS; c++) if (fits(r, c, w, h, -1))
      for (let a = r; a < r + h; a++) for (let b = c; b < c + w; b++) cov.add(key(a, b));
    cap[w + 'x' + h] = Math.floor(cov.size / (w * h));
  }
  return { partialShapes, cap };
}

export function limits(model, s, clues) {
  const o = model.obs;
  const tMin = Math.max(s.tileMin, prefixTiles(clues));
  const L = { tMin, tMax: s.tileMax, zMax: s.zMax, cap: s.valueCap || null, copies: s.useLimits ? s.maxCopies : null };
  if (s.useLimits) {
    L.rLo = o.rarityMin.map(v => Math.max(0, v - 2));
    L.rHi = o.rarityMax.map(v => v + 3);
    L.rHi[0] = Math.min(L.rHi[0], s.zMax);
    L.nLo = Math.max(0, o.itemsMin - 5); L.nHi = o.itemsMax + 6;
  }
  return L;
}

// ------------------------------------------------------------------ exact bounds (integer program)
// Returns an LP object for glpk.js. direction: 'min' | 'max'
export function buildLP(model, clues, s, direction, G) {
  const items = model.items, groups = model.groups;
  const L = limits(model, s, clues);
  const X = k => 'x' + k;
  const rows = [];
  const bounds = items.map(i => ({ name: X(i.k), type: L.copies ? G.GLP_DB : G.GLP_LO, lb: 0, ub: L.copies || 0 }));
  const binaries = [];
  const GEO = geometry(clues);
  const allowedS = s_ => allowedFor(model, clues.reveals[s_], GEO.partialShapes[s_]);
  const add = (name, vars, type, lb, ub) => rows.push({ name, vars, bnds: { type, lb, ub } });
  const sumVars = (pred, coef) => items.filter(pred).map(i => ({ name: X(i.k), coef: coef(i) })).filter(v => v.coef !== 0);
  // reveals: each revealed item is a distinct item on the board
  (clues.reveals || []).forEach((rv, s_) => {
    const al = allowedS(s_);
    const ys = al.map(k => ({ name: `y${s_}_${k}`, coef: 1 }));
    al.forEach(k => binaries.push(`y${s_}_${k}`));
    add(`slot${s_}`, ys, G.GLP_FX, 1, 1);
  });
  // link: x_k >= sum of slots that picked k
  const link = {};
  (clues.reveals || []).forEach((rv, s_) => allowedS(s_).forEach(k => (link[k] = link[k] || []).push(`y${s_}_${k}`)));
  // items not tied to a reveal must fit in the unrevealed space: per-shape capacity
  for (const [w, h] of SHAPES) {
    const sk = w + 'x' + h, capS = GEO.cap[sk];
    const xs = items.filter(i => i.w === w && i.h === h).map(i => ({ name: X(i.k), coef: 1 }));
    const ys = [];
    (clues.reveals || []).forEach((rv, s_) => allowedS(s_).forEach(k => { if (items[k].w === w && items[k].h === h) ys.push({ name: `y${s_}_${k}`, coef: -1 }); }));
    add(`cap${sk}`, [...xs, ...ys], G.GLP_UP, 0, capS);
  }
  for (const k in link) add(`link${k}`, [{ name: X(k), coef: 1 }, ...link[k].map(n => ({ name: n, coef: -1 }))], G.GLP_LO, 0, 0);
  // chart rows
  groups.forEach((g, gi) => {
    const row = rowOf(clues, gi); const inG = i => inGroup(i, g);
    const c = num(row.count), tot = num(row.total), avg = num(row.avg), til = num(row.tiles), mx = num(row.max), one = num(row.one);
    if (c !== null) add(`c${gi}`, sumVars(inG, () => 1), G.GLP_FX, c, c);
    if (tot !== null) add(`v${gi}`, sumVars(inG, i => i.v), G.GLP_FX, tot, tot);
    if (til !== null) add(`t${gi}`, sumVars(inG, i => i.n), G.GLP_FX, til, til);
    if (avg !== null) {
      const per = i => (s.avgMeans === 'tile' ? i.n : 1);
      // |sum v - avg * k| <= k  (allows for rounding of the displayed average)
      add(`a${gi}lo`, sumVars(inG, i => i.v - (avg - 1) * per(i)), G.GLP_LO, 0, 0);
      add(`a${gi}hi`, sumVars(inG, i => i.v - (avg + 1) * per(i)), G.GLP_UP, 0, 0);
    }
    if (mx !== null) {
      items.filter(i => inG(i) && i.v > mx).forEach(i => { bounds[i.k].type = G.GLP_FX; bounds[i.k].lb = 0; bounds[i.k].ub = 0; });
      add(`m${gi}`, sumVars(i => inG(i) && i.v === mx, () => 1), G.GLP_LO, 1, 0);
    }
    if (one !== null) add(`o${gi}`, sumVars(i => inG(i) && i.v === one, () => 1), G.GLP_LO, 1, 0);
  });
  // rules
  add('tiles', sumVars(() => true, i => i.n), G.GLP_DB, L.tMin, L.tMax);
  add('zmax', sumVars(i => i.r === 0, () => 1), G.GLP_UP, 0, L.zMax);
  if (L.cap) add('cap', sumVars(() => true, i => i.v), G.GLP_UP, 0, L.cap);
  if (L.rLo) {
    for (let r = 0; r < 5; r++) add(`r${r}`, sumVars(i => i.r === r, () => 1), G.GLP_DB, L.rLo[r], L.rHi[r]);
    add('nitems', sumVars(() => true, () => 1), G.GLP_DB, L.nLo, L.nHi);
  }
  // a variable that never appears in a row still needs to exist for the objective; fine for glpk
  return {
    name: 'board',
    objective: { direction: direction === 'max' ? G.GLP_MAX : G.GLP_MIN, name: 'value', vars: items.map(i => ({ name: X(i.k), coef: i.v })) },
    subjectTo: rows.filter(r => r.vars.length > 0 || r.bnds.type === G.GLP_UP || r.bnds.type === G.GLP_DB),
    bounds: bounds.map(b => (b.type === G.GLP_DB && b.ub === 0) ? { ...b, type: G.GLP_LO } : b),
    generals: items.map(i => X(i.k)),
    binaries,
  };
}

// rows with empty var lists must be feasible at 0; check them up front so an impossible clue is reported
export function trivialInfeasible(lp, G) {
  for (const r of lp.subjectTo) if (r.vars.length === 0) {
    const { type, lb, ub } = r.bnds;
    if ((type === G.GLP_FX && lb !== 0) || (type === G.GLP_LO && lb > 0) || (type === G.GLP_DB && lb > 0)) return r.name;
  }
  return null;
}

// turn an integer solution into a starting board for the sampler: { slots: [item per reveal], free: [items] }
function seedFrom(model, clues, vars) {
  const x = {}; for (const k in vars) if (k[0] === 'x' && vars[k] > 0.5) x[+k.slice(1)] = Math.round(vars[k]);
  const slots = (clues.reveals || []).map((rv, s_) => {
    const GEO = geometry(clues), al = allowedFor(model, rv, GEO.partialShapes[s_]);
    for (const k of al) if ((vars[`y${s_}_${k}`] || 0) > 0.5) return k;
    return al[0];
  });
  for (const k of slots) x[k] = (x[k] || 0) - 1;
  const free = []; for (const k in x) for (let j = 0; j < x[k]; j++) free.push(+k);
  return { slots, free };
}

export async function solveBounds(model, clues, s, glpk, mipSeconds = 1.5) {
  const out = {};
  for (const dir of ['min', 'max']) {
    const lp = buildLP(model, clues, s, dir, glpk);
    const bad = trivialInfeasible(lp, glpk);
    if (bad) return { infeasible: true, why: bad };
    lp.subjectTo = lp.subjectTo.filter(r => r.vars.length > 0);
    const res = await glpk.solve(lp, { msglev: glpk.GLP_MSG_OFF, tmlim: mipSeconds, mipgap: 0 });
    const st = res.result.status;
    if (st === glpk.GLP_NOFEAS || st === glpk.GLP_INFEAS) return { infeasible: true };
    if (st === glpk.GLP_OPT || st === glpk.GLP_FEAS) (out.seeds = out.seeds || []).push(seedFrom(model, clues, res.result.vars));
    if (st === glpk.GLP_OPT) { out[dir] = Math.round(res.result.z); out[dir + 'Exact'] = true; continue; }
    // not proven optimal in time: fall back to the relaxed problem, whose optimum is a guaranteed outer bound
    const relaxed = { ...lp, generals: [], binaries: [], bounds: [...(lp.bounds || []), ...lp.binaries.map(n => ({ name: n, type: glpk.GLP_DB, lb: 0, ub: 1 }))] };
    const r2 = await glpk.solve(relaxed, { msglev: glpk.GLP_MSG_OFF, tmlim: 4 });
    if (r2.result.status === glpk.GLP_NOFEAS || r2.result.status === glpk.GLP_INFEAS) return { infeasible: true };
    out[dir] = dir === 'min' ? Math.floor(r2.result.z) : Math.ceil(r2.result.z);
    out[dir + 'Exact'] = false;
  }
  return out;
}

// ------------------------------------------------------------------ sampler (Markov chain Monte Carlo)
function rng(seed) { let a = seed >>> 0; return () => { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
const LOGF = (() => { const a = [0]; for (let i = 1; i < 400; i++) a.push(a[i - 1] + Math.log(i)); return a; })();

class Constraint {
  constructor(kind, gi, target, extra) { Object.assign(this, { kind, gi, target, ...extra }); this.a = 0; this.b = 0; }
}

export function sample(model, clues, s, opts = {}) {
  const items = model.items, groups = model.groups, NG = groups.length;
  const chains = opts.chains || 6, burn = opts.burn || 20000, steps = opts.steps || 60000, thin = opts.thin || 20;
  const L = limits(model, s, clues);
  // group membership per item
  const memb = items.map(i => groups.map((g, gi) => inGroup(i, g) ? gi : -1).filter(x => x >= 0));
  // constraints from the chart
  const cons = [];
  groups.forEach((g, gi) => {
    const row = rowOf(clues, gi);
    const c = num(row.count), tot = num(row.total), avg = num(row.avg), til = num(row.tiles), mx = num(row.max), one = num(row.one);
    if (c !== null) cons.push(new Constraint('count', gi, c));
    if (tot !== null) cons.push(new Constraint('total', gi, tot));
    if (til !== null) cons.push(new Constraint('tiles', gi, til));
    if (avg !== null) cons.push(new Constraint('avg', gi, avg));
    if (mx !== null) cons.push(new Constraint('max', gi, mx));
    if (one !== null) cons.push(new Constraint('one', gi, one));
  });
  const consByGroup = groups.map((_, gi) => cons.filter(c => c.gi === gi));
  const GEO = geometry(clues);
  const slotsDef = (clues.reveals || []).map((rv, s_) => ({ allowed: allowedFor(model, rv, GEO.partialShapes[s_]), fixed: rv.item !== null && rv.item !== undefined }));
  const shapeIdx = items.map(i => SHAPES.findIndex(([w, h]) => w === i.w && h === i.h));
  const capArr = SHAPES.map(([w, h]) => GEO.cap[w + 'x' + h]);
  const shapeExcess = (free) => { const n = new Int32Array(SHAPES.length); for (const k of free) n[shapeIdx[k]]++; let e = 0; for (let j = 0; j < n.length; j++) e += Math.max(0, n[j] - capArr[j]); return e; };
  for (const sd of slotsDef) {
    if (sd.allowed.length === 0) return { error: 'A revealed item matches no catalog item (check its rarity, type and shape).' };
    let s_ = 0; sd.cum = sd.allowed.map(k => (s_ += items[k].p * 5)); // p is within-rarity; scale is irrelevant
  }
  const perOf = i => (s.avgMeans === 'tile' ? i.n : 1);

  const useVP = s.useValuePrior !== false;
  const results = [], near = [];
  let bestE = Infinity;
  for (let ch = 0; ch < chains; ch++) {
    const R = rng((opts.seed || 12345) + ch * 7919);
    const pick = (cum, ks) => { const u = R() * cum[cum.length - 1]; let lo = 0, hi = cum.length - 1; while (lo < hi) { const m = (lo + hi) >> 1; if (cum[m] < u) lo = m + 1; else hi = m; } return ks[lo]; };
    const TP = model.DATA.thetaPriorR, grid = model.grid, F = model.f;
    const logTheta = (r, gi) => -0.5 * ((grid[gi] - TP[r].mu) / TP[r].sd) ** 2;
    const gR = TP.map(tp => { const z = tp.mu + tp.sd * Math.sqrt(-2 * Math.log(R() + 1e-12)) * Math.cos(2 * Math.PI * R()); let bd = 1e9, gi = 0; grid.forEach((t, i) => { if (Math.abs(t - z) < bd) { bd = Math.abs(t - z); gi = i; } }); return gi; });
    const th = r => grid[gR[r]];
    const drawR = r => pick(model.cumG[r][gR[r]], model.byR[r]);
    const sumF = new Float64Array(5);
    // state
    const cnt = new Float64Array(NG), val = new Float64Array(NG), til = new Float64Array(NG), per = new Float64Array(NG);
    for (const c of cons) { c.a = 0; c.b = 0; }   // per-chain counters for max/one clues
    const copies = new Int32Array(items.length);
    let excess = 0;
    const seed = opts.seeds && opts.seeds.length ? opts.seeds[ch % opts.seeds.length] : null;
    const free = [];                         // item indices
    const slots = slotsDef.map((sd, si) => ({ ...sd, cur: seed ? seed.slots[si] : pick(sd.cum, sd.allowed) }));
    const addItem = (k, sign) => {
      const it = items[k];
      for (const gi of memb[k]) {
        cnt[gi] += sign; val[gi] += sign * it.v; til[gi] += sign * it.n; per[gi] += sign * perOf(it);
        for (const c of consByGroup[gi]) {
          if (c.kind === 'max') { if (it.v > c.target) c.a += sign; else if (it.v === c.target) c.b += sign; }
          else if (c.kind === 'one') { if (it.v === c.target) c.b += sign; }
        }
      }
      sumF[it.r] += sign * F[k];
      if (L.copies) { const before = Math.max(0, copies[k] - L.copies); copies[k] += sign; excess += Math.max(0, copies[k] - L.copies) - before; }
      else copies[k] += sign;
    };
    // initial board from the prior
    for (const sl of slots) addItem(sl.cur, 1);
    if (seed) for (const k of seed.free) { free.push(k); addItem(k, 1); }
    else for (let r = 0; r < 5; r++) {
      const cp = model.DATA.countPrior[r];
      let u = R(), acc = 0, n = cp.lo;
      for (let j = 0; j < cp.p.length; j++) { acc += cp.p[j]; if (u <= acc) { n = cp.lo + j; break; } }
      const have = slots.filter(sl => items[sl.cur].r === r).length;
      for (let j = have; j < n; j++) { const k = drawR(r); free.push(k); addItem(k, 1); }
    }
    const energy = () => {
      let E = 0;
      for (const c of cons) {
        const gi = c.gi, sc = model.scale[gi];
        if (c.kind === 'count') E += Math.abs(cnt[gi] - c.target);
        else if (c.kind === 'tiles') E += Math.abs(til[gi] - c.target) * 0.5;
        else if (c.kind === 'total') E += Math.abs(val[gi] - c.target) / sc;
        else if (c.kind === 'avg') { const k = per[gi]; E += k > 0 ? Math.max(0, Math.abs(val[gi] - c.target * k) - k) / sc : 1; }
        else if (c.kind === 'max') E += c.a + (c.b > 0 ? 0 : 1);
        else if (c.kind === 'one') E += c.b > 0 ? 0 : 1;
      }
      const T = til[0];
      E += Math.max(0, L.tMin - T, T - L.tMax) * 0.5;
      E += Math.max(0, cnt[1] - L.zMax);
      if (L.cap) E += Math.max(0, val[0] - L.cap) / 300000;
      if (L.rLo) {
        for (let r = 0; r < 5; r++) E += Math.max(0, L.rLo[r] - cnt[1 + r], cnt[1 + r] - L.rHi[r]);
        E += Math.max(0, L.nLo - cnt[0], cnt[0] - L.nHi);
      }
      E += excess + shapeExcess(free);
      return E;
    };
    const exact = () => {
      for (const c of cons) {
        const gi = c.gi;
        if (c.kind === 'count' && cnt[gi] !== c.target) return false;
        if (c.kind === 'tiles' && til[gi] !== c.target) return false;
        if (c.kind === 'total' && val[gi] !== c.target) return false;
        if (c.kind === 'avg' && !(per[gi] > 0 && Math.abs(val[gi] - c.target * per[gi]) <= per[gi])) return false;
        if (c.kind === 'max' && (c.a > 0 || c.b === 0)) return false;
        if (c.kind === 'one' && c.b === 0) return false;
      }
      const T = til[0];
      if (T < L.tMin || T > L.tMax || cnt[1] > L.zMax || (L.cap && val[0] > L.cap) || excess > 0 || shapeExcess(free) > 0) return false;
      if (L.rLo) { for (let r = 0; r < 5; r++) if (cnt[1 + r] < L.rLo[r] || cnt[1 + r] > L.rHi[r]) return false; if (cnt[0] < L.nLo || cnt[0] > L.nHi) return false; }
      return true;
    };
    const nearOK = () => {   // all integer rules exact, value sums within 0.5%
      for (const c of cons) {
        const gi = c.gi;
        if (c.kind === 'count' && cnt[gi] !== c.target) return false;
        if (c.kind === 'tiles' && til[gi] !== c.target) return false;
        if (c.kind === 'total' && Math.abs(val[gi] - c.target) > 0.005 * c.target + 1) return false;
        if (c.kind === 'avg' && !(per[gi] > 0 && Math.abs(val[gi] - c.target * per[gi]) <= 0.005 * c.target * per[gi] + per[gi])) return false;
        if (c.kind === 'max' && (c.a > 0 || c.b === 0)) return false;
        if (c.kind === 'one' && c.b === 0) return false;
      }
      const T = til[0];
      if (T < L.tMin || T > L.tMax || cnt[1] > L.zMax || (L.cap && val[0] > L.cap) || excess > 0 || shapeExcess(free) > 0) return false;
      if (L.rLo) { for (let r = 0; r < 5; r++) if (cnt[1 + r] < L.rLo[r] || cnt[1 + r] > L.rHi[r]) return false; if (cnt[0] < L.nLo || cnt[0] > L.nHi) return false; }
      return true;
    };
    // log prior pieces that change with moves
    const logCountR = r => model.logCount[r](cnt[1 + r]);
    let E = energy();
    const total = burn + steps;
    const movable = slots.filter(sl => !sl.fixed);
    for (let step = 0; step < total; step++) {
      const burning = step < burn;
      const lam = (burning && !seed) ? 0.3 + 40 * Math.pow(step / burn, 2) : 40;
      const u = R();
      // snapshot helpers
      const T0 = til[0], V0 = val[0];
      let logq = 0, logp = 0;        // proposal correction and prior change
      let undo = null;
      const nFree = free.length;
      if (burning && !seed && u < 0.25 && cons.length) {
        // greedy repair (burn-in only): replace one element in a violated group with the best of a few candidates
        const c = cons[Math.floor(R() * cons.length)];
        const cands = [];
        free.forEach((k, idx) => { if (memb[k].includes(c.gi)) cands.push(['f', idx]); });
        movable.forEach(sl => { if (memb[sl.cur].includes(c.gi)) cands.push(['s', sl]); });
        if (c.kind === 'count' && cnt[c.gi] < c.target) {
          const g = groups[c.gi]; const r = g.kind === 'R' ? g.idx : Math.floor(R() * 5);
          let k = drawR(r); if (g.kind === 'T') { for (let t = 0; t < 30 && items[k].t !== g.idx; t++) k = drawR(Math.floor(R() * 5)); if (items[k].t !== g.idx) continue; }
          free.push(k); addItem(k, 1); E = energy(); continue;
        }
        if (c.kind === 'count' && cnt[c.gi] > c.target) {
          const fc = cands.filter(x => x[0] === 'f'); if (!fc.length) continue;
          const idx = fc[Math.floor(R() * fc.length)][1]; const k = free[idx]; free.splice(idx, 1); addItem(k, -1); E = energy(); continue;
        }
        if (!cands.length) continue;
        const [kind, ref] = cands[Math.floor(R() * cands.length)];
        const old = kind === 'f' ? free[ref] : ref.cur;
        addItem(old, -1);
        let best = old, bestE = Infinity;
        for (let t = 0; t < 24; t++) {
          const k = kind === 'f' ? drawR(items[old].r) : pick(ref.cum, ref.allowed);
          addItem(k, 1); const e = energy(); addItem(k, -1);
          if (e < bestE) { bestE = e; best = k; }
        }
        addItem(best, 1); if (kind === 'f') free[ref] = best; else ref.cur = best; E = energy();
        continue;
      }
      const v = R();
      if (v < 0.08) {
        const r = Math.floor(R() * 5), g0 = gR[r];
        let d = 1 + Math.floor(R() * 4); if (R() < 0.5) d = -d;
        const g2 = g0 + d; if (g2 < 0 || g2 >= grid.length) continue;
        const lp = (grid[g2] - grid[g0]) * sumF[r] + logTheta(r, g2) - logTheta(r, g0) - cnt[1 + r] * (model.logZ[r][g2] - model.logZ[r][g0]);
        if (Math.log(R()) < lp) gR[r] = g2;
        continue;
      }
      if (v < 0.45 && (nFree + movable.length) > 0) {
        // resample one element
        const j = Math.floor(R() * (nFree + movable.length));
        if (j < nFree) {
          const old = free[j], r = items[old].r, k = drawR(r);
          if (k === old) continue;
          logp += Math.log(copies[old]) - Math.log(copies[k] + 1);   // multinomial (same rarity, n unchanged)
          addItem(old, -1); addItem(k, 1); free[j] = k;
          undo = () => { addItem(k, -1); addItem(old, 1); free[j] = old; };
        } else {
          const sl = movable[j - nFree], old = sl.cur, k = pick(sl.cum, sl.allowed);
          if (k === old) continue;
          const ro = items[old].r, rn = items[k].r;
          logp += th(rn) * F[k] - th(ro) * F[old] - (model.logZ[rn][gR[rn]] - model.logZ[ro][gR[ro]]);
          if (ro === rn) logp += Math.log(copies[old]) - Math.log(copies[k] + 1);
          else {
            logp += model.logCount[ro](cnt[1 + ro] - 1) - logCountR(ro) + model.logCount[rn](cnt[1 + rn] + 1) - logCountR(rn);
            logp += Math.log(copies[old]) - Math.log(cnt[1 + ro]) + Math.log(cnt[1 + rn] + 1) - Math.log(copies[k] + 1);
          }
          addItem(old, -1); addItem(k, 1); sl.cur = k;
          undo = () => { addItem(k, -1); addItem(old, 1); sl.cur = old; };
        }
      } else if (v < 0.6 && nFree > 0) {
        // move a free item to another rarity
        const j = Math.floor(R() * nFree), old = free[j], ro = items[old].r;
        let rn = Math.floor(R() * 4); if (rn >= ro) rn++;
        const k = drawR(rn);
        logp += model.logCount[ro](cnt[1 + ro] - 1) - logCountR(ro) + model.logCount[rn](cnt[1 + rn] + 1) - logCountR(rn);
        logp += Math.log(copies[old]) - Math.log(cnt[1 + ro]) + Math.log(cnt[1 + rn] + 1) - Math.log(copies[k] + 1);
        addItem(old, -1); addItem(k, 1); free[j] = k;
        undo = () => { addItem(k, -1); addItem(old, 1); free[j] = old; };
      } else if (v < 0.75) {
        // add a free item
        const r = Math.floor(R() * 5), k = drawR(r);
        logp += model.logCount[r](cnt[1 + r] + 1) - logCountR(r) + Math.log(cnt[1 + r] + 1) - Math.log(copies[k] + 1);
        logq += Math.log(5) - Math.log(nFree + 1);
        addItem(k, 1); free.push(k);
        undo = () => { free.pop(); addItem(k, -1); };
      } else if (v < 0.9 && nFree > 0) {
        // remove a free item
        const j = Math.floor(R() * nFree), k = free[j], r = items[k].r;
        logp += model.logCount[r](cnt[1 + r] - 1) - logCountR(r) + Math.log(copies[k]) - Math.log(cnt[1 + r]);
        logq += Math.log(nFree) - Math.log(5);
        addItem(k, -1); free.splice(j, 1);
        undo = () => { free.splice(j, 0, k); addItem(k, 1); };
      } else if (nFree > 1) {
        // value-preserving pair move inside one rarity: change a, compensate with b
        const ja = Math.floor(R() * nFree); let jb = Math.floor(R() * (nFree - 1)); if (jb >= ja) jb++;
        const a = free[ja], b = free[jb], r = items[a].r;
        if (items[b].r !== r) continue;
        const a2 = drawR(r); const need = items[b].v + items[a].v - items[a2].v;
        const C2 = model.byRV[r].get(need); if (!C2) continue;
        const b2 = C2[Math.floor(R() * C2.length)];
        const C1 = model.byRV[r].get(items[b].v).length;
        logp += Math.log(items[b2].p) - Math.log(items[b].p) + th(r) * (F[b2] - F[b]);   // p(a2)/p(a) cancels with the proposal
        logq += Math.log(C2.length) - Math.log(C1);
        // multinomial for two replacements, applied in order
        logp += Math.log(copies[a]); addItem(a, -1); logp -= Math.log(copies[a2] + 1); addItem(a2, 1);
        logp += Math.log(copies[b]); addItem(b, -1); logp -= Math.log(copies[b2] + 1); addItem(b2, 1);
        free[ja] = a2; free[jb] = b2;
        undo = () => { addItem(b2, -1); addItem(b, 1); addItem(a2, -1); addItem(a, 1); free[ja] = a; free[jb] = b; };
      } else continue;
      logp += model.logTiles(til[0]) - model.logTiles(T0);
      if (useVP) logp += model.logValue(val[0]) - model.logValue(V0);
      const E2 = energy();
      const logA = logp + logq - lam * (E2 - E);
      if (Math.log(R()) < logA) E = E2; else undo();
      if (!burning && step % thin === 0) {
        if (E < bestE) bestE = E;
        if (exact()) { results.push(val[0]); if (opts.breakdown) { const b = opts.breakdown; b.n = (b.n || 0) + 1; for (let gi = 0; gi < NG; gi++) { b.v = b.v || new Float64Array(NG); b.c = b.c || new Float64Array(NG); b.v[gi] += val[gi]; b.c[gi] += cnt[gi]; } b.slots = (b.slots || 0) + slots.reduce((a, sl) => a + items[sl.cur].v, 0); } }
        else if (nearOK()) near.push(val[0]);
      }
    }
  }
  const use = results.length >= 200 ? results : results.concat(near);
  const quality = results.length >= 200 ? 'exact' : (use.length >= 100 ? 'approx' : (use.length ? 'weak' : 'none'));
  if (!use.length) return { quality, n: 0, exact: results.length };
  const sorted = Float64Array.from(use).sort();
  const q = p => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
  const mean = sorted.reduce((a, b) => a + b, 0) / sorted.length;
  return { quality, n: sorted.length, exact: results.length, mean, p05: q(0.05), p25: q(0.25), p50: q(0.5), p75: q(0.75), p95: q(0.95), samples: Array.from(sorted.filter((_, i) => i % Math.max(1, Math.floor(sorted.length / 2000)) === 0)) };
}

// ------------------------------------------------------------------ bidding (open ascending auction)
// At price p: if you win, profit = V - p. If someone else wins at p and overpaid, you receive share * (p - V).
// Staying in at p is worth it while E[V - p] >= share * E[max(0, p - V)].
export function bidTable(samples, s, lo, hi) {
  if (!samples || !samples.length) return { rows: [], maxBid: null };
  const n = samples.length; const rows = [];
  const top = Math.max(hi || 0, samples[n - 1]);
  for (let p = s.startBid; p <= top + s.bidStep; p += s.bidStep) {
    let ev = 0, over = 0, win = 0;
    for (const V of samples) { ev += V - p; if (p > V) over += p - V; else win++; }
    ev /= n; over /= n;
    rows.push({ price: p, profit: ev, chanceProfit: win / n, payoutIfOutbid: s.loserShare * over });
  }
  let maxBid = null;
  for (const r of rows) if (r.profit >= r.payoutIfOutbid) maxBid = r.price;
  return { rows, maxBid };
}
