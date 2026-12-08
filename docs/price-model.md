# The price model

A stress test for the plan's rules. It makes thousands of made-up but history-shaped bitcoin price paths, turns each into IB1T months, runs the rules in `engine.js` (unchanged) over each, and reports how often every payment is met and what level monthly amount the pot could pay. It is not a forecast and not advice.

Built 8 Dec 2026. No personal numbers in this file: the plan comes from `config.json`, and the results go to `stress.md`, which git ignores.

## In the dashboard

The **What-if** tab has a "Simulated prices" panel that runs this same model in your browser:
- **Settings:** the bitcoin price at purchase, the trend line and the number of paths.
- **The story:** five parts, each switched on or off, so they can be combined.
- **Buttons:** **Run this story**, or **Compare all presets and this story**.

Under each result, the **How sure do you want to be?** slider (50% to 99%) shows what it would take to reach that chance of paying every month. Each option is shown on its own, not combined with the others:
- **Take less:** the monthly amount the same pot pays in that share of paths.
- **Add to CSH2:** extra buffer at the start, with the cap raised to match.
- **Lower the ladder step:** a gentler step, with the IB1T holding re-sized for it.

These figures are read from the run's own paths, so the slider is instant. Each path records the extra cash it would have needed and the highest step that would still have paid every month. A test checks that re-running with the suggested figure reaches the target. A lower bitcoin price at purchase changes the paths themselves, so for that, set the price and run again.

Your settings and last results are saved in the browser with the rest of your plan and included in backups. A run takes a few seconds; comparing 6 stories at 1,000 paths each takes about 20 seconds.

The page can't read files, so it loads `data/model-params.js`: the fitted figures plus the resampled daily moves, written by `node model/fit.mjs`. The model code is `model.js`, shared by the page and the scripts like `engine.js`.

## Commands

```sh
node model/history.mjs        # refresh data/btc-history.json (public prices, needs internet)
node model/fit.mjs            # fit and print the model; writes model/params.json
node model/stress.mjs         # the stress test from the latest price; writes stress.md (gitignored)
node model/stress.mjs --check # test the model: fit to 2020, simulate 2021-2026, compare; writes model/check.md
node model/stress.mjs --start 2021-11-01   # a past start, fitted only on what was known before it,
                                           # with what really happened alongside
```

Options for `stress.mjs`: `--paths N`, `--seed N`, `--trend curved|straight|slowing`, `--btc 45000` (bitcoin price on the purchase day), `--start YYYY-MM-DD`, `--fit-to YYYY-MM-DD`, `--config file`, `--scenarios file`, `--out file`, `--quick` (skip the trend comparison).

## How a path is made

Each day, bitcoin's dollar price is the trend line times a deviation from it:

```
price = trend × e^X
X tomorrow = X today + pull × (target − X today) + volatility × a real day's move
```

- **Trend:** a power law, the straight line on a log-log chart of price against bitcoin's age.
- **X:** how far above or below the trend the price is. ×0.42 today means 58% below.
- **Pull:** draws X back towards its target. It's set by a half-life: the number of months for half the gap to close.
- **Target:** 0 (the trend itself) unless a scenario or the 4-year cycle sets another.
- **A real day's move:** taken from bitcoin's own history since 2013, in runs of 20 days so calm and wild spells stay together, rescaled to the volatility expected on that date.

IB1T then follows bitcoin in pounds from your entry price, less its annual charge (0.15% in 2026, 0.25% from 2027). Only weekdays count, because IB1T trades in London. Each month's high is reduced to what London hours can reach. The rules then run on each month's high and close, exactly as the dashboard runs them.

## Every input

Defaults live in `model/scenarios.json`. To change any of them, copy that file to `model/scenarios.local.json` (gitignored) and edit it: the local file overrides the defaults field by field.

### Start

| Input | Default | What it is | How to think about it |
|---|---|---|---|
| `start` | latest price date | The purchase day. Paths begin here and run for the length of your plan | Set a past date to back-test; the model is then fitted only on data before it |
| `startBtcUsd` | that day's close | Bitcoin's dollar price on the purchase day | Change it to ask "what if I buy when bitcoin is at $40,000?". A lower price starts further below the trend, so the pull upwards is stronger |
| entry price | `entryPrice` in config.json | IB1T price you pay | IB1T moves in step with bitcoin in pounds from this price |

### Trend: which power law the price is pulled towards

| Input | Default | What it is |
|---|---|---|
| `trend` | `slowing` | One of three lines, all fitted to daily closes since 2012 |
| `slowingPerCycle` | 1.1 | For `slowing` only: how much the growth exponent drops every 4 years |

The three lines:
- **`straight`: the classic power law.** Exponent 5.55: price grows as age^5.55. The most optimistic option. It puts today at ×0.34 of trend, the furthest below it ever. The back-test rejects it: real 2026 prices sit below every path it made.
- **`curved`: a power law whose exponent eases down.** Fitted with an extra squared term. Its exponent was 5.7 in 2016 and is 4.6 now. Today is ×0.42 of this line.
- **`slowing`: the default, and the best match in the back-test.** It starts at the curved line's level, but grows at the recent cycle exponent, which falls further each cycle.
  - The recent exponent is the average of the last top-to-top (2.31) and low-to-low (3.93) exponents, so about 3.1. It drops by `slowingPerCycle` every 4 years.
  - Why 1.1: the exponent between tops fell by 1.25 and then 1.17 a cycle. Between lows it fell by 1.03 and then 0.87.

### How the price moves around the trend

| Input | Default | What it is | Where the default comes from |
|---|---|---|---|
| `halfLifeMonths` | fitted, 9.7 | Months for half the gap to the target to close | How much each month-end's deviation carries over to the next, measured since 2012 |
| `volScale` | 1 | Multiplies the fitted volatility | 1 = as fitted. 0.8 = 20% calmer |
| volatility (not an input) | 49% a year now, about 44% four years from now | The typical size of daily moves, as a yearly figure | Fitted as 2.51 × (bitcoin's age in years)^−0.56 to each year's volatility since 2013 (150% in 2013, 42% to 53% in 2023 to 2026). This is the drop in volatility you asked about, carried forward |
| `blockDays` | 20 | How many days of real history are replayed together | Longer keeps streaks and calm spells more intact; shorter mixes history more |
| `fx` | `random` | Pounds against dollars: `random` drifts with history's swings (9% a year); `fixed` holds today's rate | IB1T is priced in pounds, so a stronger pound lowers IB1T even if bitcoin is flat |
| `londonWick` | measured, 0.75 | How far a month's high reaches above its highest close during London hours, as a share of the 24-hour figure | Measured from a year of half-hourly bitcoin prices. Weekend and overnight spikes can't fill your orders |

### The 4-year cycle (used by scenario D)

| Input | Default | What it is | Where it comes from |
|---|---|---|---|
| `cycle.nextTop` | fitted, 16 Sep 2029 | Date of the next cycle top | Last top (6 Oct 2025) plus the average gap between tops (about 4 years) |
| `cycle.topMultiple` | fitted, ×1.28 | Next top as a multiple of the trend | Past tops were ×10.6, ×5.5, ×3.0, ×1.5 of the curved trend. Each shrank to about 0.58 of the one before in log terms |
| `cycle.topShrink` | fitted, 0.58 | How much each later top shrinks | The same measurement |
| `cycle.lowMultiple` | fitted, ×0.49 | Each cycle's low as a multiple of the trend | Average of the 3 finished lows (×0.47, ×0.52, ×0.47). The low so far this cycle is ×0.38 |
| `cycle.followMonths` | 6 | How closely the price follows the cycle: months for half the gap to close | Chosen in the back-test. At 3 the paths followed the cycle too tightly and missed reality |
| `cycle.sizeSd` | 0.3 | Randomness of each path's top height, in log terms (0.3 is about ±35%) | Past tops missed a steady shrink by about this much |
| `cycle.lowSd` | 0.15 | Randomness of each path's low (about ±16%) | The spread of past lows |
| `cycle.timingSdDays` | 60 | Randomness of the top's date, in days | Past gaps between tops were 1,473, 1,423 and 1,428 days |

### The story: five parts that combine

Each part is switched on or off, and any mix can be on at once. Where several are on, they take effect in turn:
1. **Tight money** first.
2. **Something breaks** ends the tight spell.
3. **Rescue** follows the fall.
4. **AI disinflation** and **the 4-year cycle** set the course whenever none of the first three applies.

`multiple` is the price the path is pulled towards, as a multiple of the trend line.

| Part | Settings (defaults) | Meaning |
|---|---|---|
| **1. Tight money** (`tight`) | `multiple` 0.5, `months` 18 | Inflation from energy and the AI buildout keeps rates high. Bitcoin is held as far below trend as in past bear markets, for 18 months or until a fall |
| **2. Something breaks** (`crash`) | `fall` 40%, some time in months `fromMonth` 3 to `toMonth` 18, over 10 days | Over-tightening causes an accident and bitcoin is sold with everything (March 2020: −50% in 2 days) |
| **3. Rescue** (`rescue`) | `multiple` 1.5, `months` 18 | After the fall, emergency easing lifts bitcoin above trend. 1.5× is the 2021 cycle's 3.0× top, shrunk once at the fitted rate. Needs part 2 |
| **4. AI disinflation** (`ai`) | half-life 18 months, volatility ×0.9 | Whenever parts 1 to 3 don't apply: inflation falls and rates come down slowly, so the price returns to trend slowly and calmly |
| **5. Old 4-year cycle** (`cycle`) | the cycle settings above | Whenever parts 1 to 3 don't apply: the halving wave, with smaller tops than before. If part 4 is also on, it only calms the volatility |

With nothing switched on, the price is simply pulled back towards the trend.

**Presets:**

| Preset | Parts |
|---|---|
| A. Tight for longer | 1 |
| B. Fed breaks something, then rescue | 1, 2, 3 |
| C. AI disinflation, gradual easing | 4 |
| D. Old 4-year cycle holds | 5 |
| E. All of them, in turn | 1, 2, 3, 4, 5 |
| T. Trend only | none |

In `model/scenarios.json` each scenario is `{ "key", "name", "weight", "parts": { ... } }`, using the part names above. `weight` is how likely you think it is, and only affects the "Weighted mix" row of `stress.md`.

### Run settings

| Input | Default | What it is |
|---|---|---|
| `paths` | 2,000 | Paths per scenario. More gives steadier percentages, and takes longer |
| `seed` | 1 | Fixes the random numbers, so the same inputs always give the same answer. Change it to see how much the results wobble |

## What the results mean

- **All paid:** the share of paths in which every monthly payment is met in full. Ending at £0 counts as success.
- **Level amount (5% / 25% / median / 75%):** for each path, the highest amount your same pot could have paid every month under your rules. "5%" means 1 path in 20 did worse than this.
- **IB1T sold at market:** the share of paths where CSH2 ran dry and rule 4 sold IB1T at the month-end price, and when that typically started. This is the warning light.
- **Bitcoin at the end of the ladder:** where the paths put bitcoin when the ladder ends, as a sanity check on each scenario.

## Checks run on 8 Dec 2026

**1. Fitted to 2020, then compared with 2021–2026** (1,000 paths, `model/check.md`). For a well-calibrated model, about 50% of real days fall inside the middle half of the paths, about 90% fall inside the 5%–95% band, and no real event ranks near 0% or 100%.

| Trend | Cycle | Real days inside the middle half | Real days inside 5%–95% | 2021 top | 2022 low | 2024–25 top | Dec 2026 close |
|---|---|---:|---:|---:|---:|---:|---:|
| slowing | off | 37% | **91%** | 80% | 38% | 77% | 10% |
| curved | off | 38% | 80% | 86% | 45% | 86% | 14% |
| straight | off | 43% | 84% | 63% | 19% | 30% | **0%** |
| any | on | 29–36% | 62–74% | 7–19% | 5–34% | 1–36% | **0–4%** |

The last four columns show where each real event ranked among the paths.

- **`slowing` without the cycle fits best,** so it's the default trend.
- **The cycle model was too confident.** It expected the 2021 top to be bigger than it was, and today's low to be shallower. Its results are best read as an optimistic case.
- **The straight power law failed.** Real 2026 prices are below every path it made.
- **The middle-half bands catch too few days (29% to 43%, not 50%) under every setting.** So the model runs a little too narrow over a few months, even where the 5%–95% band is right.

**2. Back-tests of your plan.** `node model/stress.mjs --start 2021-11-01 --fit-to 2021-10-31` fits the model only on data before the start, runs your plan from `config.json`, and compares the result with what really happened. Its output is gitignored because it uses your numbers. Starts before 2017 can't be tested meaningfully, because there's too little history to fit from.

## Limits

- **Small sample:** four cycles is very little history. The fall in the growth exponent is itself an extrapolation.
- **Volatility follows its fitted fall:** the model doesn't simulate swings that suddenly widen and narrow, beyond what the 20-day blocks of real history carry.
- **The scenarios are your story, not data:** ×0.5, ×1.5 and the crash size are judgement. Change them and look at how much the results move.
- **The source:** the bitcoin history is from one exchange (Bitstamp). Its early years were thin and spiky; resampling starts in 2013.
