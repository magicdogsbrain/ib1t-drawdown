#!/usr/bin/env node
// Runs the plan's rules (engine.js, unchanged) over thousands of simulated
// price paths and writes stress.md (gitignored: it uses your plan numbers).
//
//   node model/stress.mjs                           from the latest price
//   node model/stress.mjs --start 2022-11-01 --fit-to 2022-10-31
//                                                   a past start, fitted only on what was known then,
//                                                   compared with what really happened
//   node model/stress.mjs --check                   test the price model itself: fit to 2020,
//                                                   simulate 2021-2026, compare with reality
//                                                   (public prices only: writes model/check.md)
// Options: --paths N  --seed N  --trend curved|straight|slowing  --btc 45000
//          --config file  --scenarios file  --out file

import { readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { fitAll, loadHistory, addDays, tOf, trendLog10, localExponent } from "./fit.mjs";
import { htmlReport, bandsOf } from "./report.mjs";

const require = createRequire(import.meta.url);
const E = require("../engine.js");
const M = require("../model.js");
const { rng, dateList, monthsAfter, trendSeries, onePath, monthlyIB1T, feeOf } = M;
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const arg = (n, d) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : d; };
const has = n => process.argv.includes(n);
const gbp0 = x => "£" + Math.round(x).toLocaleString("en-GB");
const usd0 = x => "$" + Math.round(x).toLocaleString("en-GB");
const pct = x => (x * 100).toFixed(0) + "%";
const runLevels = {}; // each scenario's level amounts, for the weighted mix

async function readJSON(p, fb) { try { return JSON.parse(await readFile(p, "utf8")); } catch (e) { if (fb !== undefined && e.code === "ENOENT") return fb; throw new Error(`Cannot read ${p}: ${e.message}`); } }
function merge(a, b) { const o = { ...a }; for (const [k, v] of Object.entries(b || {})) o[k] = v && typeof v === "object" && !Array.isArray(v) && a[k] && typeof a[k] === "object" ? merge(a[k], v) : v; return o; }

export function quantile(sorted, q) { if (!sorted.length) return NaN; const i = (sorted.length - 1) * q, lo = Math.floor(i), hi = Math.ceil(i); return sorted[lo] + (sorted[hi] - sorted[lo]) * (i - lo); }
// Quantile over several samples, each with its own weight per sample.
function wquantile(groups, q) {
  const all = []; for (const g of groups) for (const v of g.values) all.push([v, g.weight / g.values.length]);
  all.sort((a, b) => a[0] - b[0]);
  const tot = all.reduce((s, x) => s + x[1], 0); let acc = 0;
  for (const [v, w] of all) { acc += w; if (acc >= q * tot) return v; }
  return all.at(-1)?.[0];
}

// The rules on one set of months: result and the highest level monthly amount
// the same pot would have paid in full for every month (ending at or near zero).
export function planOutcome(base, items) { return M.planOutcome(E, base, items); }

function setup(P, o, months) {
  const start = o.start || P.last.d;
  const hist = P._rows.find(r => r.d === start) || P._all.find(r => r.d === start);
  const startBtcUsd = o.startBtcUsd || hist?.c;
  if (!startBtcUsd) throw new Error(`No bitcoin price for ${start}. Give --btc.`);
  const startFx = hist?.fx || P.last.fx;
  const end = addDays(monthsAfter(start, months + 1), 0);
  return { start, startBtcUsd, startFx, dates: dateList(start, end) };
}

function runScenario(P, o, sc, base, S, months) {
  const r = M.runner({ P, E, base, months, start: S.start, startBtcUsd: S.startBtcUsd, startFx: S.startFx, trend: o.trend, slowingPerCycle: o.slowingPerCycle,
    paths: o.paths, seed: o.seed, halfLifeMonths: o.halfLifeMonths, volScale: o.volScale, blockDays: o.blockDays, fx: o.fx, cycle: o.cycle, londonWick: o.londonWick, scenario: sc });
  r.step(o.paths);
  return r.results;
}

function actualItems(history, S, base, wick, months) {
  const byD = new Map(history.rows.map(r => [r.d, r]));
  if (!byD.has(S.dates.at(-1))) return null;
  const path = { close: new Float64Array(S.dates.length), high: new Float64Array(S.dates.length), fx: new Float64Array(S.dates.length) };
  S.dates.forEach((d, i) => { const r = byD.get(d); path.close[i] = r.c; path.high[i] = i ? r.h : r.c; path.fx[i] = r.fx; });
  return monthlyIB1T(S.dates, path, base.entryPrice, wick, feeOf, months);
}

function summary(rs) {
  const lv = rs.map(r => r.level).sort((a, b) => a - b), mk = rs.filter(r => r.firstMkt).map(r => r.firstMkt).sort((a, b) => a - b);
  const u32 = rs.map(r => r.usd32).sort((a, b) => a - b);
  return {
    okShare: rs.filter(r => r.ok).length / rs.length,
    level: [0.05, 0.25, 0.5, 0.75].map(q => quantile(lv, q)),
    mktShare: mk.length / rs.length, firstMktMedian: mk.length ? quantile(mk, 0.5) : null,
    mktMonthsMedian: quantile(rs.map(r => r.mktMonths).sort((a, b) => a - b), 0.5),
    usd32: [0.05, 0.5, 0.95].map(q => quantile(u32, q))
  };
}

function inputsTable(P, o, S, base) {
  const nc = { ...P.nextCycle, ...Object.fromEntries(Object.entries(o.cycle || {}).filter(([, v]) => v != null)) };
  const rows = [
    ["Fitted on", `${P.from} to ${P.fittedTo}`, "Bitcoin prices the model learnt from"],
    ["start", S.start, "Purchase day; the paths begin here"],
    ["startBtcUsd", usd0(S.startBtcUsd), "Bitcoin price on the purchase day"],
    ["entryPrice (your config)", "£" + base.entryPrice.toFixed(4), "IB1T price paid; IB1T moves with bitcoin in pounds from here"],
    ["trend", o.trend, "Which trend line the price is pulled towards"],
    ["  start against trend", "×" + Math.exp(Math.log(S.startBtcUsd) - trendSeries(P, o.trend, [S.start], o.slowingPerCycle)[0]).toFixed(2), "Below 1 means the price starts under the trend"],
    ["slowingPerCycle", o.trend === "slowing" ? String(o.slowingPerCycle) : "not used", "How much the growth exponent falls every 4 years (slowing trend only)"],
    ["halfLifeMonths", (o.halfLifeMonths ?? P.reversion.halfLifeMonths).toFixed(1), "Months for half the gap to the target to close"],
    ["volScale", String(o.volScale), "Multiplies the fitted volatility (1 = as fitted)"],
    ["  volatility at start", pct(P.vol.c * Math.pow(tOf(S.start) / 365.25, P.vol.k) * o.volScale), `Fitted: ${P.vol.c.toFixed(2)} × years^${P.vol.k.toFixed(2)}`],
    ["blockDays", String(o.blockDays), "Days of real history resampled together"],
    ["fx", o.fx + (o.fx === "random" ? ` (${pct(P.fxVol)} a year)` : ""), "Pounds against dollars: random walk or held fixed"],
    ["londonWick", (o.londonWick ?? P.londonWick).toFixed(2), "Share of the 24-hour monthly high reachable in London hours"],
    ["cycle (scenario D)", `top ${nc.nextTop} at ×${(+nc.topMultiple).toFixed(2)}, low ×${(+nc.lowMultiple).toFixed(2)}, each later top ×${(+nc.topShrink).toFixed(2)} in log terms; follows within ${nc.followMonths ?? 6} months; size ±${nc.sizeSd ?? 0.3}, timing ±${nc.timingSdDays ?? 60} days`, "The old 4-year wave with shrinking peaks, varied per path"],
    ["paths, seed", `${o.paths}, ${o.seed}`, "Paths per scenario; the same seed gives the same paths"]
  ];
  return ["| Input | Value | Meaning |", "|---|---|---|", ...rows.map(r => `| ${r.join(" | ")} |`)].join("\n");
}

async function stress() {
  const history = await loadHistory(ROOT);
  let o = await readJSON(resolve(arg("--scenarios", join(ROOT, "model", "scenarios.json"))));
  o = merge(o, await readJSON(join(ROOT, "model", "scenarios.local.json"), {}));
  if (arg("--paths")) o.paths = +arg("--paths");
  if (arg("--seed")) o.seed = +arg("--seed");
  if (arg("--trend")) o.trend = arg("--trend");
  if (arg("--btc")) o.startBtcUsd = +arg("--btc");
  if (arg("--start")) o.start = arg("--start");
  o.scenarios = o.scenarios.map(sc => (sc.parts ? { ...M.buildScenario(sc.parts, sc.key, sc.name), weight: sc.weight } : sc));
  const config = await readJSON(resolve(arg("--config", join(ROOT, "config.json"))));
  const probs = E.configProblems(E.cleanConfig(config));
  if (probs.length) throw new Error("Config: " + probs.join(" "));
  const P = fitAll(history, arg("--fit-to") || (o.start && o.start < history.last ? addDays(o.start, -1) : null));
  P._all = history.rows;
  const months = E.total(E.fromConfig(config));
  const S = setup(P, o, months);
  const base = { ...E.cleanConfig(config), entryDate: S.start };
  const t0 = Date.now();

  const res = {};
  const raw = {};
  for (const sc of o.scenarios) { const rs = runScenario(P, o, sc, base, S, months); raw[sc.key] = rs; runLevels[sc.key] = rs.map(r => r.level); res[sc.key] = summary(rs); }
  const trendsCmp = {};
  if (!has("--quick")) for (const tk of ["curved", "straight", "slowing"]) {
    trendsCmp[tk] = {};
    for (const sc of o.scenarios) trendsCmp[tk][sc.key] = tk === o.trend ? res[sc.key].okShare : summary(runScenario(P, { ...o, trend: tk, paths: Math.min(o.paths, 1000) }, sc, base, S, months)).okShare;
  }
  // Weighted mix of the scenarios.
  const groups = o.scenarios.map(sc => ({ weight: sc.weight ?? 1, key: sc.key }));
  const wsum = groups.reduce((s, g) => s + g.weight, 0);
  const mixOk = groups.reduce((s, g) => s + g.weight * res[g.key].okShare, 0) / wsum;

  const wick = o.londonWick ?? P.londonWick;
  const act = actualItems(history, S, base, wick, months);
  const actual = act ? planOutcome(base, act) : null;

  const W = base.monthlyAmount;
  const L = [];
  L.push(`# Stress test: the plan's rules on simulated bitcoin prices`, "");
  L.push(`Run ${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC in ${((Date.now() - t0) / 1000).toFixed(0)} s. ${o.paths} paths per scenario. A tool for testing your own rules against made-up but history-shaped prices. Not a forecast and not advice.`, "");
  L.push(`Plan: ${gbp0(W)} a month for ${months} months from ${E.fromConfig(base).shares0.toLocaleString("en-GB")} IB1T shares at £${base.entryPrice} and ${gbp0(E.fromConfig(base).csh0)} of CSH2. Ending at zero counts as success.`, "");
  L.push("## Results", "");
  L.push(`| Scenario | Weight | All ${months} paid | Level amount the pot pays in full: 5% / 25% / median / 75% | Paths with IB1T sold at market (rule 4) | Bitcoin at month 32: 5% / median / 95% |`, "|---|---:|---:|---|---:|---|");
  for (const sc of o.scenarios) {
    const r = res[sc.key];
    L.push(`| ${sc.key}. ${sc.name} | ${(sc.weight ?? 1).toFixed(2)} | **${pct(r.okShare)}** | ${r.level.map(gbp0).join(" / ")} | ${pct(r.mktShare)}${r.firstMktMedian ? `, typically from month ${Math.round(r.firstMktMedian)}` : ""} | ${r.usd32.map(usd0).join(" / ")} |`);
  }
  const mixLevel = [0.05, 0.25, 0.5, 0.75].map(q => wquantile(o.scenarios.map(sc => ({ weight: sc.weight ?? 1, values: runLevels[sc.key] || [] })), q));
  L.push(`| **Weighted mix** | 1.00 | **${pct(mixOk)}** | ${mixLevel.every(Number.isFinite) ? mixLevel.map(gbp0).join(" / ") : "see rows"} | | |`, "");
  if (actual) L.push(`**What really happened from ${S.start}:** ${actual.ok ? `all ${months} paid` : `${actual.paidFull} of ${months} paid in full, ${gbp0(actual.short)} short`}; the pot could have paid ${gbp0(actual.level)} a month level${actual.firstMkt ? `; IB1T sold at market from month ${actual.firstMkt}` : ""}.`, "");
  if (Object.keys(trendsCmp).length) {
    L.push("## Same scenarios on each trend line (chance all paid)", "", `| Trend | ${o.scenarios.map(s => s.key).join(" | ")} |`, `|---|${o.scenarios.map(() => "---:").join("|")}|`);
    for (const [tk, v] of Object.entries(trendsCmp)) L.push(`| ${tk}${tk === o.trend ? " (above)" : ""} | ${o.scenarios.map(s => pct(v[s.key])).join(" | ")} |`);
    L.push("", "Rows other than the chosen trend use up to 1,000 paths each.", "");
  }
  L.push("## Inputs used", "", inputsTable(P, o, S, base), "");
  const scenarioLines = [];
  L.push("## Scenario settings", "");
  for (const sc of o.scenarios) {
    const bits = [];
    for (const w of sc.windows || []) bits.push(`months ${w.from} to ${w.to}${w.endAtCrash && sc.crash ? " (or until the fall)" : ""}: pulled towards ×${w.multiple} of trend`);
    if (sc.crash) bits.push(`a ${pct(sc.crash.fall)} fall over ${sc.crash.days} days, some time in months ${sc.crash.fromMonth} to ${sc.crash.toMonth}`);
    for (const w of sc.afterCrash || []) bits.push(`then months ${w.from} to ${w.to} after the fall: pulled towards ×${w.multiple}`);
    if (sc.halfLifeMonths) bits.push(`half-life ${sc.halfLifeMonths} months`);
    if (sc.volScale) bits.push(`volatility ×${sc.volScale}`);
    if (sc.cycle) bits.push(P.nextCycle.nextTop ? "follows the 4-year cycle" : "would follow the 4-year cycle, but the fitted data holds no finished cycle, so it is pulled towards the trend instead");
    if (!bits.length) bits.push("pulled towards the trend");
    L.push(`- **${sc.key}. ${sc.name}:** ${bits.join("; ")}.`);
    scenarioLines.push(`${sc.key}. ${sc.name}: ${bits.join("; ")}.`);
  }
  const outPath = resolve(arg("--out", join(ROOT, "stress.md")));
  await writeFile(outPath, L.join("\n") + "\n");
  console.log(L.slice(0, 14 + o.scenarios.length).join("\n"));
  console.log(`\nWrote ${outPath}`);
  if (!has("--no-html")) {
    const cfg = E.fromConfig(base);
    const charts = o.scenarios.map(sc => {
      const rs = raw[sc.key], r = res[sc.key];
      return {
        name: `${sc.key}. ${sc.name}`, entry: base.entryPrice,
        sub: `All ${months} paid in ${pct(r.okShare)} of paths. IB1T sold at market in ${pct(r.mktShare)}. Median level amount ${gbp0(r.level[2])}, worst 5% ${gbp0(r.level[0])}.`,
        bands: bandsOf(rs.map(x => x.closes), months),
        ladder: Array.from({ length: cfg.n1 }, (_, i) => ({ k: i + 1, price: E.glide(cfg, i + 1) })),
        samples: rs.slice(0, 3).map(x => x.closes)
      };
    });
    const resultsMd = L.slice(L.indexOf("## Results") + 2).filter((l, i, a) => l.startsWith("|") && a.slice(0, i).every(x => x.startsWith("|"))).join("\n");
    const html = htmlReport({
      title: "Stress test: your rules on simulated prices",
      intro: `${o.paths} paths per scenario from ${S.start}, bitcoin at ${usd0(S.startBtcUsd)}, ${o.trend} trend. ${gbp0(W)} a month for ${months} months. Hover over a chart to read each month.`,
      resultsMd, inputsMd: inputsTable(P, o, S, base), scenarioLines, charts,
      actualLine: actual ? `What really happened from ${S.start}: ${actual.ok ? `all ${months} paid` : `${actual.paidFull} of ${months} paid in full`}; the pot could have paid ${gbp0(actual.level)} a month level.` : ""
    });
    const htmlPath = outPath.replace(/\.md$/, "") + ".html";
    await writeFile(htmlPath, html);
    console.log(`Wrote ${htmlPath}`);
  }
}

/* ---------------- --check: does the generator match reality? ---------------- */

async function check() {
  const history = await loadHistory(ROOT);
  const fitTo = arg("--fit-to", "2020-12-31");
  const P = fitAll(history, fitTo);
  const start = addDays(fitTo, 1), end = history.last;
  const dates = dateList(start, end);
  const byD = new Map(history.rows.map(r => [r.d, r]));
  const actual = dates.map(d => byD.get(d)?.c);
  const startBtcUsd = byD.get(start).c, startFx = byD.get(start).fx;
  const N = +arg("--paths", 1000);
  const defaults = await readJSON(join(ROOT, "model", "scenarios.json"));
  const yrs = [...new Set(dates.map(d => d.slice(0, 4)))];
  const winMax = (a, b) => i => dates[i] >= a && dates[i] <= b;
  const events = [
    ["Highest close 2021-2022", winMax(`${yrs[0]}-01-01`, `${+yrs[0] + 1}-12-31`), "max"],
    ["Lowest close 2022-2023", winMax(`${+yrs[0] + 1}-01-01`, `${+yrs[0] + 2}-12-31`), "min"],
    ["Highest close 2024-2025", winMax(`${+yrs[0] + 3}-01-01`, `${+yrs[0] + 4}-12-31`), "max"],
    ["Last close " + end, i => i === dates.length - 1, "last"]
  ];
  const evVal = (arr, f, kind) => { let v = kind === "min" ? Infinity : -Infinity; arr.forEach((x, i) => { if (!f(i) || !(x > 0)) return; v = kind === "min" ? Math.min(v, x) : kind === "max" ? Math.max(v, x) : x; }); return v; };
  const L = [`# Price model check`, "", `Fitted only on bitcoin prices from ${P.from} to ${P.fittedTo}, then ${N} paths simulated from ${start} (${usd0(startBtcUsd)}) to ${end} and compared with what really happened. Public prices only.`, ""];
  L.push(`Fit to ${P.fittedTo}: straight exponent ${P.trend.straight.b.toFixed(2)}, curved local exponent ${localExponent(P.trend.curved, tOf(P.fittedTo)).toFixed(2)}; volatility ${P.vol.c.toFixed(2)} × years^${P.vol.k.toFixed(2)}; half-life ${P.reversion.halfLifeMonths.toFixed(1)} months; next cycle top ${P.nextCycle.nextTop} at ×${P.nextCycle.topMultiple.toFixed(2)} of trend.`, "");
  L.push("| Trend | Cycle | Days inside the middle 50% | Days inside 5%-95% | " + events.map(e => e[0] + ": real, and where it ranks among the paths").join(" | ") + " |", "|---|---|---:|---:|" + events.map(() => "---|").join(""));
  for (const trendKind of ["curved", "straight", "slowing"]) for (const cyc of [false, true]) {
    const o = { paths: N, seed: 3, trend: trendKind, slowingPerCycle: 1.1, volScale: 1, blockDays: 20, fx: "random", cycle: defaults.cycle, startBtcUsd, startFx };
    const trend = trendSeries(P, trendKind, dates, 1.1);
    const rand = rng(99 + (cyc ? 1 : 0) + trendKind.length * 10);
    const cols = Array.from({ length: dates.length }, () => new Float64Array(N));
    const ev = events.map(() => []);
    for (let p = 0; p < N; p++) {
      const path = onePath(P, o, { key: "X", cycle: cyc }, dates, trend, rand);
      for (let i = 0; i < dates.length; i++) cols[i][p] = path.close[i];
      events.forEach((e, k) => ev[k].push(evVal(path.close, e[1], e[2])));
    }
    let in50 = 0, in90 = 0, n = 0;
    for (let i = 1; i < dates.length; i++) {
      if (!(actual[i] > 0)) continue;
      const s = Array.from(cols[i]).sort((a, b) => a - b);
      const a = actual[i]; n++;
      if (a >= quantile(s, 0.25) && a <= quantile(s, 0.75)) in50++;
      if (a >= quantile(s, 0.05) && a <= quantile(s, 0.95)) in90++;
    }
    const evTxt = events.map((e, k) => { const real = evVal(actual, e[1], e[2]); const below = ev[k].filter(v => v < real).length / N; return `${usd0(real)}, ${pct(below)} of paths lower`; });
    L.push(`| ${trendKind} | ${cyc ? "on" : "off"} | ${pct(in50 / n)} | ${pct(in90 / n)} | ${evTxt.join(" | ")} |`);
  }
  L.push("", "A well-calibrated model has about 50% of days inside its middle 50% band and about 90% inside its 5%-95% band, and real events ranking neither near 0% nor near 100%.");
  const outPath = join(ROOT, "model", "check.md");
  await writeFile(outPath, L.join("\n") + "\n");
  console.log(L.join("\n"));
}

(has("--check") ? check() : stress()).catch(e => { console.error(e.message); process.exit(1); });
