/* IB1T drawdown: the price model's core. Pure functions, no files, no
 * network, no clock. Shared by the dashboard (global `PriceModel`) and the
 * scripts in model/ (require). The fitting itself is in model/fit.mjs.
 *
 * Bitcoin's dollar price on day d:
 *   ln price = ln trend + X
 * X is how far the price is above or below the trend. Each calendar day:
 *   X += pull × (target − X) + volatility × a real day's move
 * pull comes from a half-life (months for half the gap to close), volatility
 * from the fitted fall over time, the day's move from real history (resampled
 * in blocks so calm and wild spells stay together). The target is 0 (the
 * trend itself) unless the story or the 4-year cycle sets it.
 *
 * Params P (from model/fit.mjs, or window.IB1T_MODEL in the page):
 *   trend.{straight,curved}: {a,b,c}   log10 price = a + b·log10 t + c·(log10 t)²
 *   vol: {c,k}                          yearly volatility = c × (age in years)^k
 *   reversion.halfLifeMonths, nextCycle, exponents, fxVol, londonWick, last, days
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.PriceModel = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  var DAY = 864e5, GENESIS = Date.parse("2009-01-03"), LN10 = Math.LN10;
  function tOf(d) { return (Date.parse(d) - GENESIS) / DAY; }
  function addDays(d, n) { return new Date(Date.parse(d) + n * DAY).toISOString().slice(0, 10); }
  function trendLog10(tr, t) { var x = Math.log10(t); return tr.a + tr.b * x + tr.c * x * x; }
  function localExponent(tr, t) { return tr.b + 2 * tr.c * Math.log10(t); }
  function volAt(vol, d) { return vol.c * Math.pow(tOf(d) / 365.25, vol.k); }
  function last(a) { return a[a.length - 1]; }

  function rng(seed) {
    var a = seed >>> 0;
    return function () { a = (a + 0x6D2B79F5) >>> 0; var t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  }
  function normal(rand) { var u = 0; while (u === 0) u = rand(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rand()); }
  function dateList(start, end) { var out = []; for (var d = start; d <= end; d = addDays(d, 1)) out.push(d); return out; }
  function monthsAfter(start, n) { var p = start.split("-").map(Number); return new Date(Date.UTC(p[0], p[1] - 1 + n, 1)).toISOString().slice(0, 10); }
  function isWeekday(d) { var w = new Date(d + "T12:00:00Z").getUTCDay(); return w !== 0 && w !== 6; }
  function feeOf(d) { return d < "2027-01-01" ? 0.15 : 0.25; }

  /* ---------------- Trend ---------------- */

  // Trend in natural log of dollars, one value per date.
  //   straight: the classic power law
  //   curved:   a power law whose exponent eases down slowly (fitted)
  //   slowing:  starts at the curved trend's level, grows at the recent cycle
  //             exponent (average of the last top-to-top and low-to-low), which
  //             falls by slowingPerCycle every 4 years
  function trendSeries(P, kind, dates, slowingPerCycle) {
    var out = new Float64Array(dates.length), i;
    if (kind === "straight" || kind === "curved") {
      for (i = 0; i < dates.length; i++) out[i] = trendLog10(P.trend[kind], tOf(dates[i])) * LN10;
      return out;
    }
    if (kind !== "slowing") throw new Error("trend must be curved, straight or slowing");
    var e = P.exponents, recent = [last(e.topToTop), last(e.lowToLow)].filter(function (x) { return isFinite(x); });
    var b0 = recent.length ? recent.reduce(function (s, x) { return s + x; }, 0) / recent.length : localExponent(P.trend.curved, tOf(dates[0]));
    var sp = slowingPerCycle == null ? 1.1 : slowingPerCycle, t0 = tOf(dates[0]);
    var lg = trendLog10(P.trend.curved, t0) * LN10;
    out[0] = lg;
    for (i = 1; i < dates.length; i++) {
      var t1 = tOf(dates[i - 1]), t2 = tOf(dates[i]);
      lg += Math.max(0, b0 - sp * ((t2 - t0) / 1461)) * Math.log(t2 / t1);
      out[i] = lg;
    }
    return out;
  }

  /* ---------------- The 4-year cycle ---------------- */

  // Target for X: tops every periodDays from nextTop, each top's height above
  // trend (log terms) shrinking by topShrink per cycle; a low topToLowDays
  // after each top; smooth in between.
  function cycleTarget(cyc, d) {
    var per = cyc.periodDays, lag = cyc.topToLowDays;
    var s = (Date.parse(d) - Date.parse(cyc.nextTop)) / DAY, k = Math.floor(s / per), u = s - k * per;
    var top = function (j) { return cyc.topLn * Math.pow(cyc.topShrink, j); };
    var ease = function (f) { return (1 - Math.cos(Math.PI * f)) / 2; };
    return u <= lag ? top(k) + (cyc.lowLn - top(k)) * ease(u / lag) : cyc.lowLn + (top(k + 1) - cyc.lowLn) * ease((u - lag) / (per - lag));
  }
  // One path's own cycle: the fitted next cycle with random size and timing.
  function pathCycle(P, o, rand) {
    var c = Object.assign({}, P.nextCycle);
    Object.keys(o.cycle || {}).forEach(function (k) { if (o.cycle[k] != null) c[k] = o.cycle[k]; });
    if (!c.nextTop) return null;
    var sizeSd = c.sizeSd == null ? 0.3 : c.sizeSd, lowSd = c.lowSd == null ? 0.15 : c.lowSd, timeSd = c.timingSdDays == null ? 60 : c.timingSdDays;
    return {
      nextTop: addDays(c.nextTop, Math.round(timeSd * normal(rand))),
      topLn: Math.log(c.topMultiple) + sizeSd * normal(rand),
      lowLn: Math.log(c.lowMultiple) + lowSd * normal(rand),
      topShrink: c.topShrink == null ? 1 : c.topShrink, periodDays: c.periodDays, topToLowDays: c.topToLowDays
    };
  }

  /* ---------------- The story ---------------- */

  // Builder parts -> scenario. Each part is optional and they combine:
  //   tight:  { months, multiple }        price held towards multiple × trend
  //   crash:  { fall, fromMonth, toMonth } a sudden fall some time in that range;
  //                                        it ends any tight spell
  //   rescue: { months, multiple }        after the fall, pulled up to multiple × trend
  //   ai:     {}                          after those, a slow, calm return to trend
  //   cycle:  {}                          the 4-year wave wherever nothing else sets the target
  function buildScenario(parts, key, name) {
    parts = parts || {};
    var sc = { key: key || "S", name: name || describe(parts), windows: [], afterCrash: [] };
    if (parts.tight) sc.windows.push({ from: 0, to: parts.tight.months, multiple: parts.tight.multiple, endAtCrash: true });
    if (parts.crash) {
      sc.crash = { fall: parts.crash.fall, fromMonth: parts.crash.fromMonth, toMonth: parts.crash.toMonth, days: parts.crash.days || 10 };
      if (parts.rescue) sc.afterCrash.push({ from: 1, to: 1 + parts.rescue.months, multiple: parts.rescue.multiple });
    }
    if (parts.ai) { sc.halfLifeMonths = parts.ai.halfLifeMonths || 18; sc.volScale = parts.ai.volScale || 0.9; }
    if (parts.cycle) sc.cycle = true;
    return sc;
  }
  function describe(parts) {
    var b = [];
    if (parts.tight) b.push("tight money");
    if (parts.crash) b.push("a crash" + (parts.rescue ? " then rescue" : ""));
    if (parts.ai) b.push("AI disinflation");
    if (parts.cycle) b.push("4-year cycle");
    if (!b.length) return "Trend only";
    var s = b.join(", ").replace(/, ([^,]*)$/, " and $1");
    return s.charAt(0).toUpperCase() + s.slice(1);
  }
  var DEFAULT_PARTS = {
    tight: { months: 18, multiple: 0.5 },
    crash: { fall: 0.4, fromMonth: 3, toMonth: 18 },
    rescue: { months: 18, multiple: 1.5 },
    ai: {}, cycle: {}
  };
  function pick(keys) { var o = {}; keys.forEach(function (k) { o[k] = JSON.parse(JSON.stringify(DEFAULT_PARTS[k])); }); return o; }
  var PRESETS = [
    { key: "A", name: "Tight for longer", parts: pick(["tight"]) },
    { key: "B", name: "Fed breaks something, then rescue", parts: pick(["tight", "crash", "rescue"]) },
    { key: "C", name: "AI disinflation, gradual easing", parts: pick(["ai"]) },
    { key: "D", name: "Old 4-year cycle holds", parts: pick(["cycle"]) },
    { key: "E", name: "All of them, in turn", parts: pick(["tight", "crash", "rescue", "ai", "cycle"]) },
    { key: "T", name: "Trend only", parts: {} }
  ];

  function activeWindow(wins, monthIdx, crashMonth) {
    for (var i = 0; i < (wins || []).length; i++) {
      var w = wins[i], to = w.to === "crash" ? crashMonth : w.to;
      if (w.endAtCrash && crashMonth != null) to = Math.min(to, crashMonth);
      if (to == null) continue;
      if (monthIdx >= w.from && monthIdx < to) return w;
    }
    return null;
  }

  /* ---------------- One path ---------------- */

  // o: { startBtcUsd, startFx, halfLifeMonths?, volScale?, blockDays?, fx?, fxVol?, cycle? }
  // Returns daily closes and highs in dollars, and dollars per pound.
  function onePath(P, o, sc, dates, trend, rand) {
    var n = dates.length, close = new Float64Array(n), high = new Float64Array(n), fx = new Float64Array(n);
    var hl0 = o.halfLifeMonths || P.reversion.halfLifeMonths;
    var pullOf = function (hl) { return 1 - Math.pow(0.5, 1 / (hl * 30.4375)); };
    var pullWin = pullOf(hl0), pullFree = pullOf(sc.halfLifeMonths || hl0);
    var pullCycle = pullOf((o.cycle && o.cycle.followMonths) || 6);
    var volScale = (sc.volScale || 1) * (o.volScale == null ? 1 : o.volScale);
    var days = P.days, blk = o.blockDays || 20;
    var fxSd = o.fx === "fixed" ? 0 : (o.fxVol || P.fxVol) / Math.sqrt(365);
    var cyc = sc.cycle ? pathCycle(P, o, rand) : null;
    var crashMonth = null, crashStart = -1, crashDays = 0, crashStep = 0;
    if (sc.crash) {
      var c = sc.crash;
      crashMonth = c.fromMonth + Math.floor(rand() * (c.toMonth - c.fromMonth + 1));
      var cd = monthsAfter(dates[0], crashMonth), ci = dates.indexOf(cd);
      crashStart = ci < 0 ? n : Math.max(1, ci + Math.floor(rand() * 20));
      crashDays = c.days || 10; crashStep = Math.log(1 - c.fall) / crashDays;
    }
    var x = Math.log(o.startBtcUsd) - trend[0], f = o.startFx, bi = 0, bpos = blk, mi = 0, ym0 = dates[0].slice(0, 7);
    close[0] = o.startBtcUsd; high[0] = o.startBtcUsd; fx[0] = f;
    for (var i = 1; i < n; i++) {
      var d = dates[i], ym = d.slice(0, 7);
      if (ym !== ym0) { mi++; ym0 = ym; }
      if (bpos >= blk) { bi = Math.floor(rand() * (days.length - blk)); bpos = 0; }
      var z = days[bi + bpos++], sd = volAt(P.vol, d) * volScale / Math.sqrt(365);
      var target = 0, pull = pullFree;
      var w = crashMonth != null && i >= crashStart + crashDays ? activeWindow(sc.afterCrash, mi - crashMonth, null) : null;
      if (!w && !(crashMonth != null && i >= crashStart)) w = activeWindow(sc.windows, mi, crashMonth);
      if (w) { target = Math.log(w.multiple); pull = w.halfLifeMonths ? pullOf(w.halfLifeMonths) : pullWin; }
      else if (cyc) { target = cycleTarget(cyc, d); pull = pullCycle; }
      x += pull * (target - x) + sd * z[0];
      if (i >= crashStart && i < crashStart + crashDays) x += crashStep;
      var cl = Math.exp(trend[i] + x);
      close[i] = cl;
      high[i] = Math.max(close[i - 1], cl) * Math.exp(sd * z[1]);
      f *= Math.exp(fxSd * normal(rand));
      fx[i] = f;
    }
    return { close: close, high: high, fx: fx, crashMonth: crashMonth };
  }

  // Month summaries for IB1T in pounds, for the rules. Weekdays only. Month 1
  // counts only days after the start (the purchase day). The month's high is
  // the highest weekday close stretched by the London-hours share of the
  // 24-hour overshoot. IB1T = entry price × bitcoin-in-pounds growth × fee left.
  function monthlyIB1T(dates, path, entryPrice, wick, fee, months) {
    var out = [], c0 = path.close[0] / path.fx[0], cur = null, kept = 1;
    fee = fee || feeOf;
    for (var i = 1; i < dates.length; i++) {
      var d = dates[i];
      kept *= Math.exp(Math.log(1 - fee(d) / 100) / 365);
      if (!isWeekday(d)) continue;
      var ym = d.slice(0, 7);
      if (!cur || cur.ym !== ym) { if (cur) out.push(cur); if (out.length >= months) { cur = null; break; } cur = { ym: ym, cMax: 0, hMax: 0, close: 0, usd: 0 }; }
      var k = entryPrice * kept / c0 / path.fx[i];
      cur.cMax = Math.max(cur.cMax, path.close[i] * k); cur.hMax = Math.max(cur.hMax, path.high[i] * k);
      cur.close = path.close[i] * k; cur.usd = path.close[i];
    }
    if (cur && out.length < months) out.push(cur);
    return out.map(function (m) { return { ym: m.ym, high: m.cMax * Math.pow(m.hMax / m.cMax, wick), close: m.close, usd: m.usd }; });
  }

  /* ---------------- The rules on a path ---------------- */

  // E: the rules engine (engine.js). base: a plan config. Returns the result
  // and the highest level monthly amount the same pot pays in full for every
  // month (ending at or near zero).
  function planOutcome(E, base, items) {
    var cfg = E.fromConfig(base), inputs = items.map(function (m) { return { high: m.high, close: m.close }; });
    var res = E.run(cfg, inputs), total = E.total(cfg);
    var fixed = Object.assign({}, base, { sharesHeld: cfg.shares0, cashStart: cfg.csh0, cashCap: cfg.cap });
    var lo = 0, hi = cfg.W * 3;
    for (var i = 0; i < 18; i++) { var m = (lo + hi) / 2; fixed.monthlyAmount = m; if (E.run(E.fromConfig(fixed), inputs).st.short <= 0.005) lo = m; else hi = m; }
    var firstMkt = null, mkt = 0, paid = 0;
    res.recs.forEach(function (r) { if (r.mktShares > 0) { mkt++; if (firstMkt == null) firstMkt = r.k; } if (r.shortfall <= 0.005) paid++; });
    var ok = res.st.short <= 0.005 && res.recs.length === total;
    // What it would have taken on this path, for the "how sure" slider:
    // needCash: extra CSH2 at the start (cap raised to match) to pay every month; Infinity if even a full extra plan's worth is not enough.
    // maxStep: the highest ladder step (holding re-sized for it, same CSH2) that pays every month; -1 if not even a flat ladder does.
    var plan = Object.assign({}, fixed, { monthlyAmount: cfg.W });
    function pays(c) { return E.run(E.fromConfig(c), inputs).st.short <= 0.005; }
    function withCash(x) { return pays(Object.assign({}, plan, { cashStart: cfg.csh0 + x, cashCap: cfg.cap + x })); }
    var needCash = 0;
    if (!ok) {
      var top = cfg.W * total;
      if (!withCash(top)) needCash = Infinity;
      else { var a = 0, b = top; for (var j = 0; j < 14; j++) { var mid = (a + b) / 2; if (withCash(mid)) b = mid; else a = mid; } needCash = Math.ceil(b / 100) * 100; }
    }
    function withStep(g) { return pays(Object.assign({}, plan, { monthlyGrowthPct: g, sharesHeld: null })); }
    var maxStep;
    if (withStep(10)) maxStep = 10;
    else if (!withStep(0)) maxStep = -1;
    else { var sa = 0, sb = 10; for (var q = 0; q < 10; q++) { var sm = (sa + sb) / 2; if (withStep(sm)) sa = sm; else sb = sm; } maxStep = Math.floor(sa * 100) / 100; }
    return { ok: ok, short: res.st.short, paidFull: paid, level: Math.floor(lo / 10) * 10, firstMkt: firstMkt, mktMonths: mkt, needCash: needCash, maxStep: maxStep };
  }

  // A runner that can be stepped in chunks (so a page stays responsive).
  // spec: { P, E, base, months, start, startBtcUsd, startFx, trend, slowingPerCycle,
  //         paths, seed, halfLifeMonths, volScale, fx, cycle, scenario }
  function runner(spec) {
    var dates = dateList(spec.start, monthsAfter(spec.start, spec.months + 1));
    var trend = trendSeries(spec.P, spec.trend || "slowing", dates, spec.slowingPerCycle);
    var sc = spec.scenario, rand = rng((spec.seed || 1) * 7919 + sc.key.charCodeAt(0));
    var wick = spec.londonWick == null ? spec.P.londonWick : spec.londonWick;
    var o = { startBtcUsd: spec.startBtcUsd, startFx: spec.startFx, halfLifeMonths: spec.halfLifeMonths, volScale: spec.volScale, blockDays: spec.blockDays, fx: spec.fx, cycle: spec.cycle };
    var n1 = Math.min(spec.months, spec.E.fromConfig(spec.base).n1), results = [];
    return {
      dates: dates, trend: trend, results: results,
      done: function () { return results.length >= spec.paths; },
      step: function (count) {
        for (var c = 0; c < count && results.length < spec.paths; c++) {
          var path = onePath(spec.P, o, sc, dates, trend, rand);
          var items = monthlyIB1T(dates, path, spec.base.entryPrice, wick, feeOf, spec.months);
          var r = planOutcome(spec.E, spec.base, items);
          r.usd32 = items[n1 - 1] ? items[n1 - 1].usd : NaN;
          r.closes = items.map(function (m) { return m.close; });
          results.push(r);
        }
        return results.length;
      }
    };
  }

  /* ---------------- Summaries ---------------- */

  function quantile(sorted, q) { if (!sorted.length) return NaN; var i = (sorted.length - 1) * q, lo = Math.floor(i), hi = Math.ceil(i); return sorted[lo] + (sorted[hi] - sorted[lo]) * (i - lo); }
  function sorted(a) { return a.filter(function (x) { return isFinite(x); }).sort(function (p, q) { return p - q; }); }
  // Lower percentiles of a list that may hold Infinity (kept in order, reported as -1).
  function pct101(a) {
    var v = a.filter(function (x) { return x === Infinity || isFinite(x); }).sort(function (p, q) { return p - q; }), out = [];
    for (var i = 0; i <= 100; i++) { var x = v.length ? v[Math.min(v.length - 1, Math.floor((v.length - 1) * i / 100))] : -1; out.push(x === Infinity ? -1 : x); }
    return out;
  }
  // The plan setting each lever needs for a chosen chance of paying every month.
  // sum: a summarize() result; chance: 0.5 to 0.99.
  function needFor(sum, chance) {
    var hi = Math.round(chance * 100), lo = 100 - hi;
    var cash = sum.cashPct ? sum.cashPct[hi] : -1, step = sum.stepPct ? sum.stepPct[lo] : -1;
    return { level: sum.levelPct ? sum.levelPct[lo] : NaN, extraCash: cash, step: step };
  }
  function summarize(rs) {
    var lv = sorted(rs.map(function (r) { return r.level; })), mk = sorted(rs.filter(function (r) { return r.firstMkt; }).map(function (r) { return r.firstMkt; }));
    var u32 = sorted(rs.map(function (r) { return r.usd32; }));
    return {
      paths: rs.length,
      okShare: rs.filter(function (r) { return r.ok; }).length / rs.length,
      level: [0.05, 0.25, 0.5, 0.75].map(function (q) { return quantile(lv, q); }),
      mktShare: mk.length / rs.length, firstMktMedian: mk.length ? quantile(mk, 0.5) : null,
      usd32: [0.05, 0.5, 0.95].map(function (q) { return quantile(u32, q); }),
      // Percentiles 0..100 for the "how sure" slider. Unreachable values are -1.
      levelPct: pct101(rs.map(function (r) { return r.level; })),
      cashPct: pct101(rs.map(function (r) { return r.needCash; })),
      stepPct: pct101(rs.map(function (r) { return r.maxStep; }))
    };
  }
  // Per month: 5%, 25%, 50%, 75%, 95% of IB1T's simulated close.
  function bands(rs, months) {
    var out = [];
    for (var k = 0; k < months; k++) {
      var v = sorted(rs.map(function (r) { return r.closes[k]; }));
      out.push([0.05, 0.25, 0.5, 0.75, 0.95].map(function (q) { return quantile(v, q); }));
    }
    return out;
  }

  return {
    DAY: DAY, tOf: tOf, addDays: addDays, trendLog10: trendLog10, localExponent: localExponent, volAt: volAt,
    rng: rng, normal: normal, dateList: dateList, monthsAfter: monthsAfter, isWeekday: isWeekday, feeOf: feeOf,
    trendSeries: trendSeries, cycleTarget: cycleTarget, pathCycle: pathCycle,
    buildScenario: buildScenario, describe: describe, DEFAULT_PARTS: DEFAULT_PARTS, PRESETS: PRESETS,
    onePath: onePath, monthlyIB1T: monthlyIB1T, planOutcome: planOutcome, runner: runner,
    quantile: quantile, summarize: summarize, bands: bands, needFor: needFor
  };
});
