#!/usr/bin/env python3
"""
Rebuild js/data.js (the statistics the estimator uses) from the board recognizer's output.

Usage:
    python3 tools/update_data.py CATALOG_JSON --showoff DIR [DIR ...] [--mine DIR [DIR ...]]

CATALOG_JSON  recognizer/data/catalog.json
--showoff     recognizer result folders of boards collected from posts/comments (biased toward high values)
--mine        recognizer result folders of boards from your own games, kept regardless of outcome (unbiased)
--target N    average board value to correct toward (overrides the automatic target from --mine)
Only boards verified against the on-screen board value are used.

Bias correction: show-off boards are weighted by exp(-beta * value), with beta chosen so their weighted
average board value matches the average of your own boards (shrunk slightly toward the show-off average
while you have fewer than 8 of your own). Your own boards get full weight. Re-run after adding boards.
"""
import csv, json, math, os, sys
from collections import Counter, defaultdict

R = 'ZSABC'
TYPES = ['音像文件', '收藏纪念', '战术装备', '工业物资', '珠宝饰品', '日用服饰']
THETA_SD = [0.6, 0.4, 0.45, 0.6, 0.6]      # spread of the per-rarity value factor (fitted on the first 65 boards)


def smooth(vals, lo, hi, sigma, floor=0.002):
    out = [sum(math.exp(-0.5 * ((x - v) / sigma) ** 2) for v in vals) + floor * len(vals) for x in range(lo, hi + 1)]
    s = sum(out)
    return [round(o / s, 6) for o in out]


def load(dirs):
    boards = defaultdict(list)
    for d in dirs:
        good = {b['board'] for b in csv.DictReader(open(os.path.join(d, 'boards.csv'), encoding='utf-8-sig')) if b['verified'] == 'yes'}
        for r in csv.DictReader(open(os.path.join(d, 'items.csv'), encoding='utf-8-sig')):
            if r['board'] in good: boards[(d, r['board'])].append(r['item_id'])
    return boards


def wsmooth(vals, ws, lo, hi, sigma, floor=0.002):
    out = [sum(w * math.exp(-0.5 * ((x - v) / sigma) ** 2) for v, w in zip(vals, ws)) + floor * sum(ws) for x in range(lo, hi + 1)]
    s = sum(out)
    return [round(o / s, 6) for o in out]


def main():
    args = sys.argv[1:]
    if not args or '--showoff' not in args: sys.exit(__doc__)
    cat = json.load(open(args[0], encoding='utf-8'))
    showoff, mine, cur, target = [], [], None, None
    it = iter(args[1:])
    for a in it:
        if a == '--showoff': cur = showoff
        elif a == '--mine': cur = mine
        elif a == '--target': target = float(next(it).replace(',', ''))
        else: cur.append(a)
    byid = {c['id']: c for c in cat}
    bs, bm = load(showoff), load(mine)
    value = lambda its: sum(byid[i]['value'] for i in its)
    vs = [value(i) for i in bs.values()]; vm = [value(i) for i in bm.values()]
    beta = 0.0
    if target is None and vm:
        # with few boards of your own, lean a little on the show-off average; from 8 boards on, trust your own average
        K = 2 if len(vm) < 8 else 0
        target = (sum(vm) + K * (sum(vs) / len(vs))) / (len(vm) + K)
    if target is not None:
        lo_b, hi_b = 0.0, 5e-6
        for _ in range(60):                           # weighted mean decreases as beta grows: bisect
            mid = (lo_b + hi_b) / 2
            w = [math.exp(-mid * (v - min(vs))) for v in vs]
            m = sum(wi * v for wi, v in zip(w, vs)) / sum(w)
            lo_b, hi_b = (mid, hi_b) if m > target else (lo_b, mid)
        beta = (lo_b + hi_b) / 2
    ws = [math.exp(-beta * (v - min(vs))) for v in vs]
    ws = [w * len(ws) / sum(ws) for w in ws]          # mean weight 1
    ess = sum(ws) ** 2 / sum(w * w for w in ws)
    boards = list(bs.values()) + list(bm.values())
    weights = ws + [1.0] * len(bm)
    seen = Counter()
    for its, w in zip(boards, weights):
        for i in its: seen[i] += w
    items = []
    for c in cat:
        items.append(dict(id=c['id'], r=R.index(c['rarity']), t=TYPES.index(c['category']), v=c['value'], n=c['tiles'], w=c['w'], h=c['h'], p=0.0))
    for r in range(5):
        ks = [i for i in items if i['r'] == r]
        tot = sum(seen[i['id']] for i in ks)
        for i in ks: i['p'] = round((seen[i['id']] + 0.5) / (tot + 0.5 * len(ks)), 6)
    counts = [[sum(1 for i in its if byid[i]['rarity'] == k) for its in boards] for k in R]
    tiles = [sum(byid[i]['tiles'] for i in its) for its in boards]
    nitems = [len(its) for its in boards]
    values = [value(its) for its in boards]
    copies = max(max(Counter(its).values()) for its in boards)
    # standardized log value within rarity (weighted by p) for the value factor
    f = [0.0] * len(items)
    for r in range(5):
        ks = [k for k, i in enumerate(items) if i['r'] == r]
        w = sum(items[k]['p'] for k in ks)
        mu = sum(items[k]['p'] * math.log(items[k]['v']) for k in ks) / w
        sd = math.sqrt(sum(items[k]['p'] * (math.log(items[k]['v']) - mu) ** 2 for k in ks) / w) or 1
        for k in ks: f[k] = round((math.log(items[k]['v']) - mu) / sd, 4)
    grid = [round(-2 + 0.05 * i, 2) for i in range(81)]
    step, nb, bw = 100000, 200, 700000                 # value prior covers 0-20M
    vp = [sum(w * math.exp(-0.5 * (((b + 0.5) * step - v) / bw) ** 2) for v, w in zip(values, weights)) + 0.2 * sum(weights) / nb for b in range(nb)]
    s = sum(vp)
    data = dict(
        rarities=list(R), types=TYPES, items=items,
        countPrior=[dict(lo=0, p=wsmooth(v, weights, 0, max(v) + 6, 1.6)) for v in counts],
        tilesPrior=dict(lo=80, p=wsmooth(tiles, weights, 80, 120, 2.5)),
        observed=dict(rarityMin=[min(v) for v in counts], rarityMax=[max(v) for v in counts], itemsMin=min(nitems), itemsMax=max(nitems),
                      tilesMin=min(tiles), tilesMax=max(tiles), maxCopies=copies, boards=len(boards), valueMax=max(values)),
        f=f, thetaGrid=grid, thetaPriorR=[dict(mu=0, sd=sd) for sd in THETA_SD],
        valuePrior=dict(step=step, p=[round(x / s, 6) for x in vp]),
        correction=dict(beta=beta, showoffBoards=len(bs), myBoards=len(bm), effectiveShowoff=round(ess, 1),
                        weightedMean=round(sum(w * v for w, v in zip(weights, values)) / sum(weights))),
    )
    out = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'js', 'data.js')
    with open(out, 'w', encoding='utf-8') as fh:
        fh.write('// Generated by tools/update_data.py from verified boards. Do not edit by hand.\n')
        fh.write('export const DATA = ' + json.dumps(data, ensure_ascii=False, separators=(',', ':')) + ';\n')
    wm = sum(w * v for w, v in zip(weights, values)) / sum(weights)
    print(f'wrote {out}: {len(bs)} show-off + {len(bm)} own boards; beta={beta:.3g}; '
          f'show-off avg {sum(vs)/len(vs):,.0f} -> corrected avg {wm:,.0f}; effective show-off boards {ess:.1f}')


if __name__ == '__main__':
    main()
