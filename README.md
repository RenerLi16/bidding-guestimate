# Bidding Guestimate

A live board-value estimator for the 绝区零 (Zenless Zone Zero) auction event. You enter what you've learned during a game, and it shows:

- **Lowest possible / highest possible**: the cheapest and most expensive boards that still fit every clue, plus the rules in Settings.
- **Expected**: the average over thousands of random boards that fit every clue, with a likely (90%) range.
- **Bidding**: for each price in the open auction, the expected profit if you win there, the chance that winning there is profitable, and your expected share if someone else wins there and overpays.

Everything runs in your browser, with no server.

## Using it

- **Revealed outline** (location and shape known): drag across the tiles. Then set rarity and type in the panel below, or pick the exact item if it was fully revealed.
- **Partial reveal** (rarity/type shown on one tile): click that tile once.
- **Chart (表格)**: type any numbers you know. Leave the rest empty.
  - Rows are the whole board, each rarity and each type.
  - Columns are 总件数, 总价值, 平均单价, 总占格数, the priciest item, and the value of one item in that group.
- **New game** clears everything. Your inputs are saved in the browser between page loads.

## Run locally

Browsers block module scripts from `file://`, so serve the folder:

```
python3 -m http.server 8000
```

Then open http://localhost:8000.

## Publish on GitHub Pages

Push this folder to the repo. In GitHub, go to Settings → Pages → Build and deployment, choose "Deploy from a branch", select `main` / root, and save.

## Updating the statistics

`js/data.js` holds the catalog and the statistics learned from recorded boards: how often each item appears, how many items of each rarity a board has, tiles used, and board values.

Boards come in two kinds:

- **Show-off boards** (`results_all`), collected from posts and comments. These lean toward high values.
- **Your own boards** (`my_games` → `results_my`), screenshot after every game you play, good or bad. These are unbiased.

To add your games: put the end-of-game screenshots in `AI/random/my_games`, then run from `AI/random/recognizer`:

```
python3 recognize.py ../my_games --out ../results_my
```

Then rebuild the data from this repo folder:

```
python3 tools/update_data.py ../../AI/random/recognizer/data/catalog.json --showoff ../../AI/random/results_all --mine ../../AI/random/results_my
```

To force a specific average instead (for example, if you know a typical board is about 5M), add `--target 5100000`. The site currently ships with `--target 5100000`, which puts the no-clue estimate at about 5M.

**Bias correction.** Show-off boards are down-weighted by value, using a weight of exp(−β·value). β is chosen so their weighted average matches the average of your own boards. While you have only a few of your own, that target is pulled partway toward the show-off average, so one unusual game can't swing it. The correction strengthens automatically as you add games, and the script prints the β it chose and the corrected average.

## How it works

- **Model**
  - The board fills row by row with no gaps, using 88–120 tiles.
  - Each rarity's item count follows the recorded boards.
  - Items within a rarity follow their recorded frequencies.
  - Each rarity also has a "value level" factor, so cheap boards tend to be cheap across the board.
  - A smoothed prior on total board value is applied on top.
- **Expected value**: a Markov chain Monte Carlo sampler (`js/engine.js`, run in `js/worker.js`) keeps only boards that satisfy every clue exactly.
- **Lowest/highest**: an integer program solved with GLPK (`vendor/glpk.js`). If the exact solve takes longer than a moment, it shows the relaxed problem's bound instead, which is still guaranteed to contain the true value. That case is marked "safe bound".

`vendor/glpk.js` is [glpk.js](https://github.com/jvail/glpk.js) (GPL-3.0, license in `vendor/GLPK-LICENSE`).

## 截图识别 / Reading a screenshot

Click **截图识别**, paste a screenshot (⌘V / Ctrl+V), or drop one on the board. Close the 表格 panel first so the whole board shows.
The reader (`js/ingame.js`, runs entirely in the browser) finds the 12×10 board, then for each reveal reads:
fill colour → rarity, solid vs dashed border → full outline vs partial (one cell), centre icon → type (`js/typeicons.js` templates).
Reveals whose type icon is uncertain get a yellow dashed outline — check those. Rebuild templates with `ingame/icons.py`.
Not handled yet: reveals that show the item picture, grey shape-only reveals, photos of a screen taken at an angle.

## Publishing an update

Run `python3 tools/bump_version.py` before you commit. It stamps a new version on every link between the site's files,
so visitors' browsers load the new JavaScript and CSS right away instead of mixing cached old files with new ones.
