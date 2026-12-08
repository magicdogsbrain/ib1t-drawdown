// Price model and price-source tests. Public data and neutral numbers only.
import test from "node:test";
import assert from "node:assert/strict";
import { fitAll, loadHistory, volAt, addDays, tOf } from "../model/fit.mjs";
import { createRequire } from "node:module";
const { rng, dateList, trendSeries, onePath, cycleTarget, monthlyIB1T } = createRequire(import.meta.url)("../model.js");
import { londonSessions, perShare, calibrate } from "../scripts/fetch-prices.mjs";

const ROOT = new URL("..", import.meta.url).pathname;
const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg || ""} ${a} vs ${b}`);
let P;
test.before(async () => { P = fitAll(await loadHistory(ROOT), "2024-12-31"); });

function run(o, sc = { key: "T" }, days = 400, seed = 5) {
  const dates = dateList("2025-01-01", addDays("2025-01-01", days));
  const trend = trendSeries(P, o.trend || "curved", dates);
  return { dates, trend, path: onePath(P, { blockDays: 20, fx: "fixed", startFx: 1.25, startBtcUsd: 90000, ...o }, sc, dates, trend, rng(seed)) };
}

test("same seed, same path; different seed, different path", () => {
  const a = run({}).path.close, b = run({}).path.close, c = run({}, { key: "T" }, 400, 6).path.close;
  assert.deepEqual(a, b);
  assert.notDeepEqual(a, c);
});

test("simulated volatility matches the fitted volatility", () => {
  let s = 0, s2 = 0, n = 0;
  for (let seed = 1; seed <= 40; seed++) {
    const { path } = run({}, { key: "T" }, 365, seed);
    for (let i = 1; i < path.close.length; i++) { const r = Math.log(path.close[i] / path.close[i - 1]); s += r; s2 += r * r; n++; }
  }
  const sd = Math.sqrt(s2 / n - (s / n) ** 2) * Math.sqrt(365);
  near(sd, volAt(P.vol, "2025-07-01"), 0.08, "annual volatility");
});

test("with no noise, half the gap to the trend closes in one half-life", () => {
  const { dates, trend, path } = run({ volScale: 0, halfLifeMonths: 6 }, { key: "T" }, 200);
  const x0 = Math.log(90000) - trend[0];
  const i = dates.indexOf(addDays("2025-01-01", Math.round(6 * 30.4375)));
  near(Math.log(path.close[i]) - trend[i], x0 / 2, 0.01, "deviation after 6 months");
});

test("the cycle target hits each top and low, and later tops shrink", () => {
  const c = { nextTop: "2029-10-01", topLn: Math.log(2), lowLn: Math.log(0.5), topShrink: 0.5, periodDays: 1461, topToLowDays: 380 };
  near(cycleTarget(c, "2029-10-01"), Math.log(2), 1e-9);
  near(cycleTarget(c, addDays("2029-10-01", 380)), Math.log(0.5), 1e-9);
  near(cycleTarget(c, addDays("2029-10-01", 1461)), Math.log(2) * 0.5, 1e-9);
});

test("IB1T months: a flat bitcoin price gives the entry price less the fee", () => {
  const dates = dateList("2027-01-01", "2027-03-31");
  const flat = { close: new Float64Array(dates.length).fill(50000), high: new Float64Array(dates.length).fill(50000), fx: new Float64Array(dates.length).fill(1.3) };
  const m = monthlyIB1T(dates, flat, 4, 0.75, () => 0.25, 3);
  assert.equal(m.length, 3);
  near(m[0].close, 4 * Math.pow(0.9975, 28 / 365), 1e-6); // last weekday is Fri 29 Jan, 28 days after the start
  assert.ok(m[2].high >= m[2].close && m[2].high - m[2].close < 0.001, "high is the month's first, least-charged close");
});

test("the slowing trend grows more slowly than the curved trend", () => {
  const dates = dateList("2025-01-01", "2029-01-01");
  const c = trendSeries(P, "curved", dates), s = trendSeries(P, "slowing", dates);
  near(s[0], c[0], 1e-9, "same start");
  assert.ok(s.at(-1) - s[0] < c.at(-1) - c[0]);
});

test("London sessions: 08:00 to 16:30 only, weekends and holidays skipped", () => {
  const t = iso => Date.parse(iso) / 1000; // December: London time = UTC
  const c = [
    { t: t("2026-12-07T07:30:00Z"), h: 99, l: 1, c: 50 },   // before the open
    { t: t("2026-12-07T08:00:00Z"), h: 11, l: 9, c: 10 },
    { t: t("2026-12-07T16:00:00Z"), h: 12, l: 10, c: 11 },  // last half hour
    { t: t("2026-12-07T16:30:00Z"), h: 99, l: 1, c: 50 },   // after the close
    { t: t("2026-12-05T10:00:00Z"), h: 20, l: 20, c: 20 },  // Saturday
    { t: t("2026-12-25T10:00:00Z"), h: 20, l: 20, c: 20 }   // holiday
  ];
  const s = londonSessions(c, new Set(["2026-12-25"]));
  assert.equal(s.length, 1);
  assert.deepEqual([s[0].d, s[0].h, s[0].l, s[0].c], ["2026-12-07", 12, 9, 11]);
});

test("bitcoin per share falls by the annual charge, and calibration takes the median", () => {
  near(perShare({ value: 1, date: "2027-01-01" }, "2028-01-01"), 0.9975, 1e-6);
  near(perShare({ value: 1, date: "2028-01-01" }, "2027-01-01"), 1 / 0.9975, 1e-6);
  const real = [1, 2, 3, 4].map(i => ({ d: `2027-01-0${i + 3}`, c: 4 * (i === 4 ? 1.1 : 1) }));
  const ses = real.map(r => ({ d: r.d, c: 40000, n: 17 }));
  near(calibrate(real, ses).value, 1e-4, 1e-8);
});

test("story parts combine: tight ends at the fall, rescue follows it, AI and cycle fill the gaps", () => {
  const M = createRequire(import.meta.url)("../model.js");
  const all = M.PRESETS.find(p => p.key === "E");
  const sc = M.buildScenario(all.parts, "E");
  assert.equal(sc.windows.length, 1); assert.ok(sc.windows[0].endAtCrash);
  assert.equal(sc.crash.fall, 0.4); assert.equal(sc.afterCrash[0].multiple, 1.5);
  assert.equal(sc.halfLifeMonths, 18); assert.ok(sc.cycle);
  assert.equal(M.describe(all.parts), "Tight money, a crash then rescue, AI disinflation and 4-year cycle");
  assert.equal(M.buildScenario({ rescue: { months: 6, multiple: 2 } }).afterCrash.length, 0, "a rescue needs a fall");
});

test("with no noise, a crash takes the stated share off the price", () => {
  const M = createRequire(import.meta.url)("../model.js");
  const sc = M.buildScenario({ crash: { fall: 0.4, fromMonth: 2, toMonth: 2 } }, "X");
  const { dates, trend, path } = run({ volScale: 0, halfLifeMonths: 1e9 }, sc, 200, 7);
  const x = path.close.map((c, i) => Math.log(c) - trend[i]);
  const i0 = dates.indexOf("2025-03-01");
  const drop = Math.exp(x[i0 + 40] - x[i0 - 1]);
  near(drop, 0.6, 0.01, "price after the fall against before");
});

test("the runner gives the same results for the same seed", () => {
  const M = createRequire(import.meta.url)("../model.js");
  const E = createRequire(import.meta.url)("../engine.js");
  const base = { ...E.cleanConfig({ monthlyAmount: 1000, entryPrice: 4 }), entryDate: "2025-01-02" };
  const spec = { P, E, base, months: 40, start: "2025-01-02", startBtcUsd: 90000, startFx: 1.25, trend: "slowing", paths: 20, seed: 3, scenario: M.buildScenario(M.PRESETS[4].parts, "E") };
  const a = M.runner(spec); a.step(20); const b = M.runner(spec); b.step(20);
  assert.deepEqual(a.results.map(r => r.level), b.results.map(r => r.level));
  const s = M.summarize(a.results);
  assert.ok(s.okShare >= 0 && s.okShare <= 1 && s.level[0] <= s.level[2]);
});

test("the how-sure figures hit their target when the plan is re-run with them", () => {
  const M = createRequire(import.meta.url)("../model.js");
  const E = createRequire(import.meta.url)("../engine.js");
  const base = { ...E.cleanConfig({ monthlyAmount: 1000, entryPrice: 4 }), entryDate: "2025-01-02" };
  const spec = b => ({ P, E, base: b, months: 30, start: "2025-01-02", startBtcUsd: 60000, startFx: 1.25, trend: "slowing", paths: 200, seed: 5, scenario: M.buildScenario(M.PRESETS[0].parts, "A") });
  const r = M.runner(spec(base)); r.step(200);
  const s = M.summarize(r.results), n = M.needFor(s, 0.9);
  assert.equal(s.levelPct.length, 101); assert.ok(s.levelPct[10] <= s.levelPct[50]);
  const c = E.fromConfig(base);
  const okWith = b => { const q = M.runner(spec(b)); q.step(200); return M.summarize(q.results).okShare; };
  if (n.extraCash > 0) assert.ok(okWith({ ...base, sharesHeld: c.shares0, cashStart: c.csh0 + n.extraCash, cashCap: c.cap + n.extraCash }) >= 0.895);
  if (n.step >= 0 && n.step < 10) assert.ok(okWith({ ...base, monthlyGrowthPct: n.step, cashStart: c.csh0, cashCap: c.cap }) >= 0.895);
  assert.ok(okWith({ ...base, monthlyAmount: n.level, sharesHeld: c.shares0, cashStart: c.csh0, cashCap: c.cap }) >= 0.895);
});
