import { DATA } from './data.js?v=202612052003';
import { STR } from './i18n.js?v=202612052003';
import { readReveals, identifyItems } from './ingame.js?v=202612052003';
import { prepare, solveBounds, bidTable, allowedFor, prefixTiles, SHAPES, COLS, ROWS, DEFAULT_SETTINGS } from './engine.js?v=202612052003';

const model = prepare(DATA);
const RNAMES = ['Z', 'S', 'A', 'B', 'C'];
const TYPES = DATA.types;
const fmt = n => (n === null || n === undefined || Number.isNaN(n)) ? '—' : Math.round(n).toLocaleString('en-US');
const $ = id => document.getElementById(id);

// ------------------------------------------------------------------ state
const emptyRow = () => ({ count: null, total: null, avg: null, tiles: null, max: null, one: null });
const freshClues = () => ({ chart: { all: emptyRow(), R: RNAMES.map(emptyRow), T: TYPES.map(emptyRow) }, reveals: [] });
let state = { clues: freshClues(), settings: { ...DEFAULT_SETTINGS }, selected: null };
try {
  const saved = JSON.parse(localStorage.getItem('bg-state') || 'null');
  if (saved && saved.clues) state = { ...state, ...saved, settings: { ...DEFAULT_SETTINGS, ...saved.settings }, selected: null };
  // the old default 10,000,000 cap turned out to be wrong (boards above 10M happen): drop it from saved settings
  if (state.settings.valueCap === 10000000) state.settings.valueCap = null;
} catch (e) { /* storage unavailable */ }
const save = () => { try { localStorage.setItem('bg-state', JSON.stringify({ clues: state.clues, settings: state.settings })); } catch (e) { } };
let lang = 'zh';
try { lang = localStorage.getItem('bg-lang') || 'zh'; } catch (e) { }
const T = () => STR[lang];
function applyLang() {
  document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en';
  document.querySelectorAll('[data-i18n]').forEach(el => { el.textContent = T()[el.dataset.i18n]; });
  document.querySelectorAll('[data-i18n-ph]').forEach(el => { el.placeholder = T()[el.dataset.i18nPh]; });
}
let nextId = 1 + Math.max(0, ...state.clues.reveals.map(r => r.id || 0));

// ------------------------------------------------------------------ board
const board = $('board');
for (let r = 0; r < ROWS; r++) for (let c = 0; c < COLS; c++) {
  const d = document.createElement('div'); d.className = 'cell'; d.dataset.r = r; d.dataset.c = c; board.appendChild(d);
}
const preview = document.createElement('div'); preview.className = 'preview'; preview.hidden = true; board.appendChild(preview);
const cellSize = () => board.getBoundingClientRect().width / COLS;
const cellAt = (e) => {
  const b = board.getBoundingClientRect(), s = b.width / COLS;
  const c = Math.floor((e.clientX - b.left) / s), r = Math.floor((e.clientY - b.top) / s);
  return (r < 0 || r >= ROWS || c < 0 || c >= COLS) ? null : [r, c];
};
const occupiedBy = (r, c) => state.clues.reveals.find(rv => rv.cells.some(([a, b]) => a === r && b === c));
const isShape = (w, h) => SHAPES.some(([a, b]) => a === w && b === h);

let drag = null;
board.addEventListener('pointerdown', e => {
  if (e.target.closest('.rv')) return;
  const p = cellAt(e); if (!p) return;
  drag = { start: p, end: p }; board.setPointerCapture(e.pointerId); drawPreview();
});
board.addEventListener('pointermove', e => { if (!drag) return; const p = cellAt(e); if (p) { drag.end = p; drawPreview(); } });
board.addEventListener('pointerup', e => {
  if (!drag) return;
  const { r0, c0, w, h } = rectOf(drag); preview.hidden = true; drag = null;
  const cells = []; for (let r = r0; r < r0 + h; r++) for (let c = c0; c < c0 + w; c++) cells.push([r, c]);
  if (cells.some(([r, c]) => occupiedBy(r, c))) { flash(T().overlap); return; }
  if (w === 1 && h === 1) addReveal({ cells, w: null, h: null, partial: true });
  else if (isShape(w, h)) addReveal({ cells, w, h, partial: false });
  else flash(T().badShape(w, h));
});
board.addEventListener('pointercancel', () => { drag = null; preview.hidden = true; });
function rectOf(d) {
  const r0 = Math.min(d.start[0], d.end[0]), r1 = Math.max(d.start[0], d.end[0]);
  const c0 = Math.min(d.start[1], d.end[1]), c1 = Math.max(d.start[1], d.end[1]);
  return { r0, c0, w: c1 - c0 + 1, h: r1 - r0 + 1 };
}
function drawPreview() {
  const { r0, c0, w, h } = rectOf(drag), s = cellSize();
  Object.assign(preview.style, { left: c0 * s + 'px', top: r0 * s + 'px', width: w * s + 'px', height: h * s + 'px' });
  preview.classList.toggle('bad', !(w === 1 && h === 1) && !isShape(w, h));
  preview.hidden = false;
}
function addReveal({ cells, w, h, partial }) {
  const rv = { id: nextId++, cells, w, h, partial, rarity: null, type: null, item: null };
  state.clues.reveals.push(rv); state.selected = rv.id; changed();
}

function renderBoard() {
  board.querySelectorAll('.rv').forEach(n => n.remove());
  const s = cellSize(), pre = prefixTiles(state.clues);
  board.querySelectorAll('.cell').forEach(d => d.classList.toggle('prefix', (+d.dataset.r) * COLS + (+d.dataset.c) < pre));
  for (const rv of state.clues.reveals) {
    const rs = rv.cells.map(x => x[0]), cs = rv.cells.map(x => x[1]);
    const r0 = Math.min(...rs), c0 = Math.min(...cs), w = Math.max(...cs) - c0 + 1, h = Math.max(...rs) - r0 + 1;
    const d = document.createElement('div');
    d.className = 'rv' + (rv.partial ? ' partial' : '') + (rv.unsure ? ' unsure' : '') + (state.selected === rv.id ? ' sel' : '');
    Object.assign(d.style, { left: c0 * s + 2 + 'px', top: r0 * s + 2 + 'px', width: w * s - 4 + 'px', height: h * s - 4 + 'px' });
    const it = rv.item !== null ? model.items[rv.item] : null;
    const r = it ? it.r : rv.rarity, t = it ? it.t : rv.type;
    const col = r === null ? 'var(--U)' : `var(--${RNAMES[r]})`;
    d.style.borderColor = col; d.style.background = `color-mix(in srgb, ${col} 38%, transparent)`;
    if (it) {
      const img = document.createElement('img'); img.src = `img/icons/${it.id}.png`; img.alt = it.id; d.appendChild(img);
      const v = document.createElement('div'); v.className = 'v'; v.textContent = fmt(it.v); d.appendChild(v);
    } else {
      const lab = document.createElement('div'); lab.className = 't';
      lab.textContent = [r !== null ? RNAMES[r] : '', t !== null ? TYPES[t].slice(0, 2) : ''].filter(Boolean).join(' ') || '?';
      d.appendChild(lab);
    }
    d.addEventListener('pointerdown', e => { e.stopPropagation(); state.selected = rv.id; renderBoard(); renderProps(); });
    board.appendChild(d);
  }
}
new ResizeObserver(() => renderBoard()).observe(board);

// ------------------------------------------------------------------ properties panel
const props = $('props');
function renderProps() {
  const rv = state.clues.reveals.find(x => x.id === state.selected);
  if (!rv) { props.hidden = true; props.innerHTML = ''; return; }
  props.hidden = false;
  const it = rv.item !== null ? model.items[rv.item] : null;
  const L = T(), shapeTxt = rv.w ? `${rv.w}×${rv.h}` : L.unknown;
  props.innerHTML = `
    <h3>${rv.partial ? L.partial : L.outline} · ${L.pos(rv.cells[0][0] + 1, rv.cells[0][1] + 1)} · ${L.shape} ${shapeTxt}</h3>
    <div class="row"><span class="lbl">${L.rarity}</span>${['?', ...RNAMES].map((n, i) => `<button class="chip ${i ? 'r-' + n : ''} ${((i ? i - 1 : null) === (it ? it.r : rv.rarity)) ? 'on' : ''}" data-k="rarity" data-v="${i ? i - 1 : ''}">${n}</button>`).join('')}</div>
    <div class="row"><span class="lbl">${L.type}</span>${['?', ...TYPES].map((n, i) => `<button class="chip ${((i ? i - 1 : null) === (it ? it.t : rv.type)) ? 'on' : ''}" data-k="type" data-v="${i ? i - 1 : ''}">${n}</button>`).join('')}</div>
    ${rv.partial ? `<div class="row"><span class="lbl">${L.shape}</span>${['?', ...SHAPES.map(([a, b]) => `${a}×${b}`)].map((n, i) => `<button class="chip ${(i === 0 ? !rv.w : (rv.w === SHAPES[i - 1][0] && rv.h === SHAPES[i - 1][1])) ? 'on' : ''}" data-k="shape" data-v="${i ? i - 1 : ''}">${n}</button>`).join('')}</div>` : ''}
    <div class="row"><span class="lbl">${L.item}</span><span>${it ? `<b>${it.id}</b> · ${fmt(it.v)} · ${TYPES[it.t]} · ${it.w}×${it.h}` : L.notIdentified}</span>${it ? `<button data-k="clearitem">${L.clearItem}</button>` : ''}</div>
    <div class="picker" id="picker"></div>
    <div class="props-foot"><button class="danger" data-k="delete">${L.del}</button><button data-k="close">${L.done}</button></div>`;
  const cand = allowedFor(model, { ...rv, item: null }).map(k => model.items[k]).sort((a, b) => b.v - a.v);
  $('picker').innerHTML = cand.length ? cand.map(c => `<div class="pick ${rv.item === c.k ? 'on' : ''}" data-item="${c.k}" title="${c.id} ${TYPES[c.t]}"><img loading="lazy" src="img/icons/${c.id}.png" alt="${c.id}">${fmt(c.v)}</div>`).join('') : `<div class="chart-foot">${L.noFit}</div>`;
}
props.addEventListener('click', e => {
  const rv = state.clues.reveals.find(x => x.id === state.selected); if (!rv) return;
  const pick = e.target.closest('.pick');
  if (pick) {
    const it = model.items[+pick.dataset.item];
    rv.item = it.k; rv.rarity = it.r; rv.type = it.t;
    if (rv.partial) { rv.w = it.w; rv.h = it.h; }
    changed(); return;
  }
  const b = e.target.closest('button'); if (!b) return;
  const k = b.dataset.k, v = b.dataset.v === '' ? null : +b.dataset.v;
  rv.unsure = false;
  if (k === 'rarity') { rv.rarity = v; rv.item = null; }
  else if (k === 'type') { rv.type = v; rv.item = null; }
  else if (k === 'shape') { if (v === null) { rv.w = rv.h = null; } else { rv.w = SHAPES[v][0]; rv.h = SHAPES[v][1]; } rv.item = null; }
  else if (k === 'clearitem') { rv.item = null; }
  else if (k === 'delete') { state.clues.reveals = state.clues.reveals.filter(x => x !== rv); state.selected = null; }
  else if (k === 'close') { state.selected = null; }
  changed();
});
document.addEventListener('keydown', e => {
  if (e.target.matches('input, select')) return;
  if ((e.key === 'Delete' || e.key === 'Backspace') && state.selected) { state.clues.reveals = state.clues.reveals.filter(x => x.id !== state.selected); state.selected = null; changed(); }
  if (e.key === 'Escape') { state.selected = null; renderBoard(); renderProps(); }
});

// ------------------------------------------------------------------ chart
const FIELDS = ['count', 'total', 'avg', 'tiles', 'max', 'one'];
function buildChart() {
  const t = $('chart');
  const L = T();
  const head = `<tr><th></th>${L.cols.map(([zh, en]) => `<th>${zh}${en ? `<small>${en}</small>` : ''}</th>`).join('')}</tr>`;
  const line = (key, name, color) => `<tr><td class="name" style="border-left-color:${color}">${name}</td>${FIELDS.map(f => `<td><input data-row="${key}" data-f="${f}" inputmode="numeric" autocomplete="off"></td>`).join('')}</tr>`;
  t.innerHTML = head + line('all', L.rowAll, 'var(--accent)') +
    `<tr class="sep"><td colspan="7">${L.rowR}</td></tr>` + RNAMES.map((n, i) => line('R' + i, n, `var(--${n})`)).join('') +
    `<tr class="sep"><td colspan="7">${L.rowT}</td></tr>` + TYPES.map((n, i) => line('T' + i, n, 'var(--U)')).join('');
  t.querySelectorAll('input').forEach(inp => {
    const v = rowRef(inp.dataset.row)[inp.dataset.f];
    inp.value = v === null ? '' : v.toLocaleString('en-US');
    inp.addEventListener('input', () => {
      const raw = inp.value.replace(/[,\s，]/g, '');
      const ok = raw === '' || /^\d+(\.\d+)?$/.test(raw);
      inp.classList.toggle('bad', !ok);
      if (!ok) return;
      rowRef(inp.dataset.row)[inp.dataset.f] = raw === '' ? null : Number(raw);
      changed(false);
    });
    inp.addEventListener('blur', () => { const v = rowRef(inp.dataset.row)[inp.dataset.f]; if (v !== null && !inp.classList.contains('bad')) inp.value = v.toLocaleString('en-US'); });
  });
}
function rowRef(key) {
  const ch = state.clues.chart;
  return key === 'all' ? ch.all : key[0] === 'R' ? ch.R[+key.slice(1)] : ch.T[+key.slice(1)];
}

// ------------------------------------------------------------------ settings
const dlg = $('settings'), form = dlg.querySelector('form');
$('btn-settings').onclick = () => {
  const s = state.settings;
  for (const el of form.elements) {
    if (!el.name) continue;
    if (el.type === 'checkbox') el.checked = !!s[el.name];
    else el.value = s[el.name] === null ? '' : s[el.name];
  }
  dlg.showModal();
};
dlg.addEventListener('close', () => {
  if (dlg.returnValue === 'default') { state.settings = { ...DEFAULT_SETTINGS }; changed(); return; }
  const s = { ...state.settings };
  for (const el of form.elements) {
    if (!el.name) continue;
    if (el.type === 'checkbox') s[el.name] = el.checked;
    else if (el.name === 'avgMeans') s[el.name] = el.value;
    else { const raw = el.value.replace(/[,\s]/g, ''); s[el.name] = raw === '' ? (el.name === 'valueCap' ? null : DEFAULT_SETTINGS[el.name]) : Number(raw); }
  }
  state.settings = s; changed();
});
$('btn-reset').onclick = () => {
  $('shot-msg').hidden = true;
  if (!confirm(T().confirmNew)) return;
  state.clues = freshClues(); state.selected = null; buildChart(); changed();
};

// ------------------------------------------------------------------ computation
const worker = new Worker(new URL('./worker.js?v=202612052003', import.meta.url), { type: 'module' });
let glpkP = import('../vendor/glpk.js').then(m => m.default()).catch(err => { console.error(err); return null; });
let reqId = 0, last = { bounds: null, post: null };
let timer = null;
function changed(rerenderChart = false) {
  save(); renderBoard(); renderProps();
  if (rerenderChart) buildChart();
  $('avg-note').textContent = state.settings.avgMeans === 'tile' ? T().avgTile : T().avgItem;
  clearTimeout(timer); timer = setTimeout(compute, 250);
}
async function compute() {
  const id = ++reqId;
  const clues = JSON.parse(JSON.stringify({ chart: state.clues.chart, reveals: state.clues.reveals }));
  const settings = { ...state.settings };
  setStatus(T().calculating);
  const postP = new Promise(res => {
    const h = e => { if (e.data.id === id) { worker.removeEventListener('message', h); res(e.data); } };
    worker.addEventListener('message', h); worker.postMessage({ id, clues, settings });
  });
  const boundsP = glpkP.then(g => g ? solveBounds(model, clues, settings, g) : null).catch(err => ({ error: String(err) }));
  last = { post: null, bounds: null };
  const runWorker = (seeds, more) => new Promise(res => {
    const h = e => { if (e.data.id === id) { worker.removeEventListener('message', h); res(e.data); } };
    worker.addEventListener('message', h); worker.postMessage({ id, clues, settings, seeds, more });
  });
  postP.then(post => { if (id !== reqId) return; last.post = post; renderResults(); });
  // if few boards matched, sample again: from boards the solver found, then with other random starts and longer runs
  Promise.all([postP, boundsP]).then(async ([post, bounds]) => {
    if (id !== reqId || (bounds && bounds.infeasible)) return;
    const seeds = bounds && bounds.seeds;
    let best = post, n = post && post.ok && post.res ? post.res.n : 0;
    const tries = [[seeds, null], [seeds, { seed: 999, chains: 12 }], [seeds, { seed: 4242, burn: 80000 }]].filter(([s, m]) => s || m);
    for (const [s, m] of tries) {
      if (n >= 200) break;
      const again = await runWorker(s, m);
      if (id !== reqId) return;
      const n2 = again.ok && again.res ? again.res.n : 0;
      if (n2 > n) { best = again; n = n2; last.post = again; renderResults(); }
    }
  });
  boundsP.then(bounds => { if (id !== reqId) return; last.bounds = bounds; renderResults(); });
}
function setStatus(t, cls = '') { const s = $('status'); s.textContent = t; s.className = 'status ' + cls; }
function renderResults() {
  const { post, bounds } = last;
  if (!post && !bounds) return;
  const res = post && post.ok ? post.res : null;
  if (bounds && bounds.infeasible) {
    ['r-min', 'r-mean', 'r-max'].forEach(i => $(i).textContent = '—'); $('r-range').textContent = '';
    setStatus(T().contradict, 'err');
    $('bid-head').textContent = '—'; $('bids').innerHTML = ''; return;
  }
  const L = T();
  if (!post) setStatus(L.calculating);
  $('r-min').textContent = bounds && !bounds.error ? fmt(bounds.min) : '—';
  $('r-max').textContent = bounds && !bounds.error ? fmt(bounds.max) : '—';
  $('r-min-note').textContent = bounds && bounds.minExact === false ? L.safeBound : '';
  const atCap = state.settings.valueCap && bounds && bounds.max >= state.settings.valueCap;
  if (atCap) $('r-max').textContent = fmt(state.settings.valueCap);
  $('r-max-note').textContent = atCap ? L.atCap : (bounds && bounds.maxExact === false ? L.safeBound : '');
  if (!post) return;
  if (!res || !res.n) {
    $('r-mean').textContent = '—'; $('r-range').textContent = '';
    setStatus(res && res.error ? L.noCatalog : (post && !post.ok ? L.error(post.error) : L.noMatch), 'warn');
    $('bid-head').textContent = '—'; $('bids').innerHTML = ''; return;
  }
  const okB = bounds && !bounds.error && !bounds.infeasible;
  const clamp = v => okB ? Math.min(bounds.max, Math.max(bounds.min, v)) : v;
  $('r-mean').textContent = fmt(clamp(res.mean));
  $('r-range').textContent = L.likely(fmt(clamp(res.p05)), fmt(clamp(res.p95)));
  const q = res.quality === 'exact' ? '' : res.quality === 'approx' ? L.approx : L.rough;
  setStatus(L.sampled(res.n.toLocaleString(), post.ms) + q + (!bounds ? L.boundsPending : bounds.error ? L.boundsNA : ''), res.quality === 'exact' ? '' : 'warn');
  renderBids(res, bounds);
}
function renderBids(res, bounds) {
  const s = state.settings;
  const bt = bidTable(res.samples, s, bounds && bounds.min, bounds && bounds.max);
  const lo = res.p05 - 2 * s.bidStep, hi = res.p95 + s.bidStep;
  const rows = bt.rows.filter(r => r.price >= lo && r.price <= hi);
  const L = T();
  $('bid-head').innerHTML = bt.maxBid ? L.stayIn(fmt(bt.maxBid)) : L.dontBid(fmt(s.startBid));
  $('bids').innerHTML = `<tr>${L.bidCols.map(c => `<th>${c}</th>`).join('')}</tr>` +
    rows.map(r => `<tr class="${r.price === bt.maxBid ? 'max' : ''}"><td>${fmt(r.price)}</td><td class="${r.profit >= 0 ? 'pos' : 'neg'}">${r.profit >= 0 ? '+' : ''}${fmt(r.profit)}</td><td>${Math.round(r.chanceProfit * 100)}%</td><td>+${fmt(r.payoutIfOutbid)}</td></tr>`).join('');
  $('bid-note').textContent = L.bidNote(Math.round(s.loserShare * 100));
}
let flashT = null;
function flash(t) { setStatus(t, 'warn'); clearTimeout(flashT); flashT = setTimeout(() => renderResults(), 3500); }

// ------------------------------------------------------------------ read reveals from a screenshot
async function loadIcon(id) {
  const img = new Image(); img.src = `img/icons/${id}.png`; await img.decode();
  const cv = document.createElement('canvas'); cv.width = img.naturalWidth; cv.height = img.naturalHeight;
  const cx = cv.getContext('2d', { willReadFrequently: true }); cx.drawImage(img, 0, 0);
  return cx.getImageData(0, 0, cv.width, cv.height);
}
async function importShot(blob) {
  if (!blob) return;
  const msg = $('shot-msg'); const say = (t, cls = '') => { msg.textContent = t; msg.className = 'shot-msg ' + cls; msg.hidden = false; };
  say(T().shotReading);
  try {
    const bmp = await createImageBitmap(blob);
    const cv = document.createElement('canvas'); cv.width = bmp.width; cv.height = bmp.height;
    const cx = cv.getContext('2d', { willReadFrequently: true }); cx.drawImage(bmp, 0, 0);
    await new Promise(r => setTimeout(r, 30));
    const res = readReveals(cx.getImageData(0, 0, cv.width, cv.height));
    if (res.error) { say(T().shotNoBoard, 'err'); return; }
    // reveals that show the item picture: find the exact item among the catalog icons
    await identifyItems(res, model.items, loadIcon, (i, n) => say(T().shotItems(i + 1, n)));
    if (state.clues.reveals.length && !confirm(T().shotReplace)) { msg.hidden = true; return; }
    state.clues.reveals = res.reveals.map(r => ({ ...r, id: nextId++ }));
    state.selected = null; changed();
    const unsure = res.reveals.filter(r => r.unsure).length, named = res.reveals.filter(r => r.item !== null).length;
    say(T().shotDone(res.reveals.length, unsure, named), unsure ? 'warn' : 'ok');
  } catch (err) { console.error(err); say(T().shotFail(err.message || err), 'err'); }
}
$('btn-shot').onclick = () => $('shot-file').click();
const dz = $('dropzone');
dz.onclick = () => $('shot-file').click();
dz.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('shot-file').click(); } };
dz.addEventListener('dragover', e => { e.preventDefault(); dz.classList.add('over'); });
dz.addEventListener('dragleave', () => dz.classList.remove('over'));
dz.addEventListener('drop', e => { e.preventDefault(); dz.classList.remove('over'); const f = [...e.dataTransfer.files].find(f => f.type.startsWith('image/')); if (f) importShot(f); });
$('shot-file').onchange = e => { importShot(e.target.files[0]); e.target.value = ''; };
document.addEventListener('paste', e => {
  if (e.target.matches && e.target.matches('input')) return;
  const it = [...(e.clipboardData?.items || [])].find(i => i.type.startsWith('image/'));
  if (it) { e.preventDefault(); importShot(it.getAsFile()); }
});
const wrap = document.querySelector('.board-wrap');
wrap.addEventListener('dragover', e => { e.preventDefault(); wrap.classList.add('drop'); });
wrap.addEventListener('dragleave', () => wrap.classList.remove('drop'));
wrap.addEventListener('drop', e => { e.preventDefault(); wrap.classList.remove('drop'); const f = [...e.dataTransfer.files].find(f => f.type.startsWith('image/')); if (f) importShot(f); });

$('btn-lang').onclick = () => {
  lang = lang === 'zh' ? 'en' : 'zh';
  try { localStorage.setItem('bg-lang', lang); } catch (e) { }
  applyLang(); buildChart(); renderProps(); renderResults();
  $('avg-note').textContent = state.settings.avgMeans === 'tile' ? T().avgTile : T().avgItem;
};
applyLang();
buildChart();
changed();
