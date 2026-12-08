/*
 * IB1T drawdown engine. The plan's rules as pure functions.
 *
 * Shared by the dashboard (index.html loads it as a classic script and gets
 * a global `Engine`) and the Node scripts and tests (require or import it).
 *
 * Rules for this file: no file or network access, no clock, no page code.
 * Anything that depends on today's date takes it as an argument.
 * Plan numbers live in config, never here.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.Engine = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  var EPS = 1e-9, PENNY = 0.005;

  /* ------------------------------------------------------------------ */
  /* Config                                                              */
  /* ------------------------------------------------------------------ */

  // The fields a plan config may carry, with the structure defaults. These are
  // the rules' shape (how many months, how many rungs), not money amounts.
  var CONFIG_FIELDS = {
    ticker: "IB1T", assetName: "iShares Bitcoin ETP", cashName: "CSH2",
    monthlyAmount: null, entryPrice: null, entryDate: null, firstMonth: null,
    sharesHeld: null, cashStart: null, cashCap: null,
    monthlyGrowthPct: 3, cashYieldPct: 4, phase1Months: 24, phase2Months: 6, rungs: 5
  };

  function num(v) { var n = Number(v); return v === null || v === "" || v === undefined || !isFinite(n) ? null : n; }
  function isYM(s) { return /^\d{4}-(0[1-9]|1[0-2])$/.test(String(s)); }
  function isYMD(s) { return /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(String(s)); }

  // Clean a config.json-shaped object. Unknown fields are dropped, bad values
  // fall back to null or the structure default.
  function cleanConfig(c) {
    c = c || {};
    var o = {};
    Object.keys(CONFIG_FIELDS).forEach(function (k) { o[k] = CONFIG_FIELDS[k]; });
    ["ticker", "assetName", "cashName"].forEach(function (k) { if (typeof c[k] === "string" && c[k].trim()) o[k] = c[k].trim().slice(0, 40); });
    function pos(k, lo, hi) { var n = num(c[k]); if (n !== null && n >= lo && n <= hi) o[k] = n; }
    pos("monthlyAmount", 1, 1e8); pos("entryPrice", 0.0001, 1e6);
    pos("sharesHeld", 0, 1e10); pos("cashStart", 0, 1e10); pos("cashCap", 0, 1e10);
    pos("monthlyGrowthPct", 0, 50); pos("cashYieldPct", 0, 50);
    pos("phase1Months", 1, 120); pos("phase2Months", 0, 120); pos("rungs", 1, 12);
    if (o.sharesHeld !== null) o.sharesHeld = Math.round(o.sharesHeld);
    o.phase1Months = Math.round(o.phase1Months); o.phase2Months = Math.round(o.phase2Months); o.rungs = Math.round(o.rungs);
    o.entryDate = isYMD(c.entryDate) ? String(c.entryDate) : null;
    o.firstMonth = isYM(c.firstMonth) ? String(c.firstMonth) : null;
    return o;
  }

  function configProblems(c) {
    var p = [];
    if (!(c.monthlyAmount > 0)) p.push("Set the monthly amount.");
    if (!(c.entryPrice > 0)) p.push("Set the entry price.");
    return p;
  }

  // Internal working config. Sizes the IB1T holding and CSH2 buffer when the
  // config leaves them null.
  function fromConfig(c) {
    c = cleanConfig(c);
    var cfg = {
      ticker: c.ticker, assetName: c.assetName, cashName: c.cashName,
      W: c.monthlyAmount || 0, p0: c.entryPrice || 0, g: c.monthlyGrowthPct, aer: c.cashYieldPct,
      n1: c.phase1Months, n2: c.phase2Months, rungs: c.rungs,
      entryDate: c.entryDate, firstMonth: c.firstMonth || (c.entryDate ? c.entryDate.slice(0, 7) : null),
      sized: { shares: c.sharesHeld === null, cash: c.cashStart === null, cap: c.cashCap === null }
    };
    cfg.shares0 = c.sharesHeld !== null ? c.sharesHeld : (cfg.W > 0 && cfg.p0 > 0 ? sharesForPlan(cfg) : 0);
    cfg.csh0 = c.cashStart !== null ? c.cashStart : cashForPhase2(cfg);
    cfg.cap = c.cashCap !== null ? c.cashCap : cfg.csh0;
    return cfg;
  }

  /* ------------------------------------------------------------------ */
  /* Sums                                                                */
  /* ------------------------------------------------------------------ */

  function r4(x) { return Math.round(x * 1e4) / 1e4; }
  function glide(cfg, j) { return r4(cfg.p0 * Math.pow(1 + cfg.g / 100, j)); }
  function monthly(cfg) { return Math.pow(1 + cfg.aer / 100, 1 / 12) - 1; }
  function sharesFor(amount, price) { return amount > 0 && price > 0 ? Math.ceil(amount / price - EPS) : 0; }
  function total(cfg) { return cfg.n1 + cfg.n2; }
  function init(cfg) { return { m: 0, shares: cfg.shares0, csh: cfg.csh0, owed: 0, next: 1, short: 0, paid: 0 }; }

  // Cost at the start of phase 2 of paying the phase 2 months from CSH2.
  function cashForPhase2(cfg) {
    if (!(cfg.W > 0)) return 0;
    var r = monthly(cfg), t = 0;
    for (var i = 1; i <= cfg.n2; i++) t += cfg.W / Math.pow(1 + r, i);
    return Math.round(t * 100) / 100;
  }

  // Orders open during month k, given the state after decision k-1.
  function ladder(cfg, st, k) {
    var out = [], left = st.shares;
    if (left <= 0 || k > total(cfg)) return out;
    if (st.next <= cfg.n1) {
      for (var j = st.next, i = 0; j <= cfg.n1 && i < cfg.rungs && left > 0; j++, i++) {
        var price = glide(cfg, j), amount = cfg.W + (i === 0 ? st.owed : 0);
        var sh = Math.min(left, sharesFor(amount, price));
        out.push({ tranche: j, price: price, amount: amount, shares: sh, value: sh * price, stacked: i === 0 && st.owed > PENNY, sweep: false });
        left -= sh;
      }
    } else {
      // Rule 5: one order for all remaining shares follows the ladder up.
      var p = glide(cfg, k);
      out.push({ tranche: 0, price: p, amount: st.owed, shares: left, value: left * p, stacked: st.owed > PENNY, sweep: true });
    }
    return out;
  }

  // One monthly decision. inp: { high, close, csh?, fills? }.
  function step(cfg, st, inp) {
    inp = inp || {};
    var k = st.m + 1, W = cfg.W;
    var modelled = st.csh * (1 + monthly(cfg));
    var actual = inp.csh != null && isFinite(inp.csh);
    var csh = actual ? Number(inp.csh) : modelled;
    var open = ladder(cfg, st, k);
    var high = +inp.high || 0, close = +inp.close || 0;
    var auto = 0;
    for (var a = 0; a < open.length; a++) { if (high >= open[a].price - EPS) auto++; else break; }
    var hasFills = inp.fills != null && isFinite(inp.fills);
    var nFill = hasFills ? Math.max(0, Math.min(open.length, Math.round(inp.fills))) : auto;
    var shares = st.shares, owed = st.owed, next = st.next, proceeds = 0, sold = [];
    for (var i = 0; i < nFill; i++) {
      var o = open[i], sh = Math.min(shares, o.shares), val = sh * o.price;
      if (sh <= 0) break;
      shares -= sh; proceeds += val;
      sold.push({ tranche: o.tranche, price: o.price, shares: sh, value: val, stacked: o.stacked, sweep: o.sweep });
      if (i === 0) owed = 0;
      if (!o.sweep) next = o.tranche + 1;
    }
    var hadTranche = k <= cfg.n1;
    var prepaid = hadTranche && st.next > k;
    var covered = !hadTranche || next > k;
    var need = W;
    // Rules 1 and 3: pay from proceeds, sweep the rest into CSH2.
    var fromIB = Math.min(proceeds, need); need -= fromIB;
    var sweepIn = proceeds - fromIB; csh += sweepIn;
    // Rules 2 and 6: pay from CSH2.
    var fromCSH = Math.min(csh, need); csh -= fromCSH; need -= fromCSH;
    var miss = hadTranche && !covered;
    if (miss) { owed += fromCSH; next = k + 1; }
    // Rule 4: buffer empty, sell IB1T at market for the difference.
    var mktShares = 0, mktValue = 0, fromMkt = 0;
    if (need > PENNY && shares > 0 && close > 0) {
      mktShares = Math.min(shares, sharesFor(need, close));
      mktValue = mktShares * close; shares -= mktShares;
      fromMkt = Math.min(mktValue, need); need -= fromMkt; csh += mktValue - fromMkt;
    }
    var shortfall = need > PENNY ? need : 0;
    var ns = { m: k, shares: shares, csh: csh, owed: owed, next: next, short: st.short + shortfall, paid: st.paid + (W - shortfall) };
    var kind = !hadTranche ? "phase2" : miss ? "miss" : (prepaid && sold.length === 0) ? "prepaid" : sold.length > 1 ? "multi" : (sold.length === 1 && sold[0].stacked) ? "stackfill" : "fill";
    var rec = {
      k: k, high: high, close: close, kind: kind, open: open, auto: auto, fills: nFill,
      overridden: hasFills && Math.round(inp.fills) !== auto,
      sold: sold, proceeds: proceeds, fromIB: fromIB, sweepIn: sweepIn, fromCSH: fromCSH,
      mktShares: mktShares, mktValue: mktValue, fromMkt: fromMkt, shortfall: shortfall,
      cshStart: csh0Of(actual, inp, modelled), cshActual: actual, interest: modelled - st.csh, drift: actual ? Number(inp.csh) - modelled : 0,
      before: st, after: ns, owedBefore: st.owed
    };
    return { st: ns, rec: rec };
  }
  function csh0Of(actual, inp, modelled) { return actual ? Number(inp.csh) : modelled; }

  // Replay months. Each item is an input, or null for a month with no prices
  // yet. A null stops the replay while IB1T is still held, because the rules
  // need that month's high and close.
  function run(cfg, items) {
    var st = init(cfg), recs = [], pending = null;
    for (var i = 0; i < items.length && st.m < total(cfg); i++) {
      var inp = items[i];
      if ((inp == null || inp.noPrices) && st.shares > 0) { pending = st.m + 1; break; }
      var r = step(cfg, st, inp || {}); st = r.st; recs.push(r.rec);
    }
    return { st: st, recs: recs, pending: pending, ladder: ladder(cfg, st, st.m + 1), done: st.m >= total(cfg) };
  }

  // Sell the monthly amount at market every month from price px growing gr% a
  // month. Counts payments met in full. Not the rules: a simple yardstick.
  function forecast(cfg, st, px, gr, W) {
    W = W || cfg.W;
    var shares = st.shares, csh = st.csh, im = monthly(cfg), funded = 0, left = total(cfg) - st.m, price = px;
    for (var i = 1; i <= left; i++) {
      var k = st.m + i, need = W; price = px * Math.pow(1 + gr / 100, i); csh *= 1 + im;
      var ibFirst = k <= cfg.n1;
      for (var pass = 0; pass < 2 && need > PENNY; pass++) {
        if ((pass === 0) === ibFirst) {
          if (shares > 0 && price > 0) { var sh = Math.min(shares, sharesFor(need, price)), v = sh * price; shares -= sh; var u = Math.min(v, need); need -= u; csh += v - u; }
        } else { var t = Math.min(csh, need); csh -= t; need -= t; }
      }
      if (need > PENNY) break;
      funded++;
    }
    return { funded: funded, left: left, spare: funded === left ? csh + shares * price : 0 };
  }

  // The level monthly amount the pot could pay for every month left, if the
  // price grows gr% a month and is sold at market. Rounded down to £10.
  function supportable(cfg, st, px, gr) {
    var left = total(cfg) - st.m;
    if (left <= 0) return 0;
    var lo = 0, hi = Math.max(cfg.W * 4, (st.csh + st.shares * px * Math.pow(1 + Math.max(gr, 0) / 100, left)) / left * 2 + 10);
    for (var it = 0; it < 50; it++) {
      var mid = (lo + hi) / 2;
      if (forecast(cfg, st, px, gr, mid).funded === left) lo = mid; else hi = mid;
    }
    return Math.floor(lo / 10) * 10;
  }

  // Follow the rules forward on a made-up price path: each month closes at
  // px*(1+gr)^i and its high is the close plus hiPct%. Returns the replay.
  function simulate(cfg, st, px, gr, hiPct) {
    var cur = st, recs = [], left = total(cfg) - st.m;
    for (var i = 1; i <= left; i++) {
      var c = px * Math.pow(1 + gr / 100, i);
      var r = step(cfg, cur, { high: c * (1 + (hiPct || 0) / 100), close: c });
      cur = r.st; recs.push(r.rec);
    }
    var paidFull = recs.filter(function (r) { return r.shortfall <= PENNY; }).length;
    return { st: cur, recs: recs, left: left, paidFull: paidFull, misses: recs.filter(function (r) { return r.kind === "miss"; }).length, spare: cur.csh + cur.shares * px * Math.pow(1 + gr / 100, left) };
  }

  function sharesToFinish(cfg, st) {
    var n = 0;
    for (var j = st.next; j <= cfg.n1; j++) n += sharesFor(cfg.W + (j === st.next ? st.owed : 0), glide(cfg, j));
    return n;
  }
  function sharesForPlan(cfg) { return sharesToFinish(cfg, { next: 1, owed: 0 }); }

  function status(cfg, st) {
    var ahead = st.m < cfg.n1 ? Math.max(0, st.next - 1 - st.m) : 0;
    if (st.short > PENNY) return { level: "bad", text: "Short by " + gbp0(st.short), ahead: ahead };
    if (st.owed > PENNY) return { level: "warn", text: "Behind: " + nf1.format(st.owed / cfg.W) + " months stacked", ahead: ahead };
    if (ahead > 0) return { level: "good", text: "Ahead: " + ahead + (ahead === 1 ? " month" : " months") + " prepaid", ahead: ahead };
    return { level: st.m === 0 ? "plain" : "good", text: st.m === 0 ? "Not started" : "On schedule", ahead: 0 };
  }

  /* ------------------------------------------------------------------ */
  /* Calendar                                                            */
  /* ------------------------------------------------------------------ */

  var MN = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
  function addMonths(ym, n) { var p = ym.split("-"), m = (+p[1] - 1) + n, y = +p[0] + Math.floor(m / 12); m = ((m % 12) + 12) % 12; return y + "-" + String(m + 1).padStart(2, "0"); }
  function monthKey(cfg, k) { return addMonths(cfg.firstMonth, k - 1); }
  function ymName(ym) { var p = ym.split("-"); return MN[+p[1] - 1] + " " + p[0]; }
  function ymShort(ym) { var p = ym.split("-"); return MN[+p[1] - 1].slice(0, 3) + " " + p[0]; }
  // Before purchase there is no calendar yet, so months are numbered.
  function monthName(cfg, k) { return cfg.firstMonth ? ymName(monthKey(cfg, k)) : "month " + k; }
  function monthShort(cfg, k) { return cfg.firstMonth ? ymShort(monthKey(cfg, k)) : "Month " + k; }
  function decisionDate(cfg, k) { return cfg.firstMonth ? "1 " + monthName(cfg, k + 1) : "the decision after month " + k; }
  function decisionShort(cfg, k) { return cfg.firstMonth ? "1 " + monthShort(cfg, k + 1) : "After month " + k; }
  function decisionISO(cfg, k) { return monthKey(cfg, k + 1) + "-01"; }
  function niceDate(iso) { var p = String(iso || "").split("-"); return p.length === 3 ? (+p[2]) + " " + MN[+p[1] - 1].slice(0, 3) + " " + p[0] : ""; }
  function daysBetween(a, b) { return Math.round((Date.UTC(+b.slice(0, 4), +b.slice(5, 7) - 1, +b.slice(8, 10)) - Date.UTC(+a.slice(0, 4), +a.slice(5, 7) - 1, +a.slice(8, 10))) / 864e5); }
  // Which month k a date falls in (may be < 1 or > total).
  function kOf(cfg, iso) { var a = cfg.firstMonth.split("-"); return (+iso.slice(0, 4) - +a[0]) * 12 + (+iso.slice(5, 7) - +a[1]) + 1; }

  /* ------------------------------------------------------------------ */
  /* Prices                                                              */
  /* ------------------------------------------------------------------ */

  // Clean daily rows [{d,h,l,c}], sorted, one per date.
  function cleanRows(rows) {
    var byD = {};
    (Array.isArray(rows) ? rows : []).forEach(function (r) {
      if (!r || !isYMD(r.d)) return;
      var h = Number(r.h), l = Number(r.l), c = Number(r.c);
      if (!(c > 0)) return;
      if (!(h > 0)) h = c; if (!(l > 0)) l = c;
      byD[r.d] = { d: r.d, h: r4(Math.max(h, c)), l: r4(Math.min(l, c)), c: r4(c) };
    });
    return Object.keys(byD).sort().map(function (d) { return byD[d]; });
  }
  function mergeRows(a, b) { return cleanRows((a || []).concat(b || [])); }

  // High, low and close for one calendar month. When `after` is given, only
  // days strictly after that date count towards the high (the purchase month).
  function monthStats(rows, ym, after) {
    var hi = 0, hd = "", lo = 0, close = 0, last = "", days = 0;
    rows.forEach(function (r) {
      if (r.d.slice(0, 7) !== ym) return;
      days++; close = r.c; last = r.d;
      if (after && r.d <= after) return;
      if (r.h > hi) { hi = r.h; hd = r.d; }
      if (!lo || r.l < lo) lo = r.l;
    });
    if (!days) return null;
    return { high: hi, highDate: hd, low: lo, close: close, last: last, days: days, countedFrom: after || "" };
  }

  // Build the replay inputs, one per finished month, from saved months
  // (confirmed decisions and corrections) and the price feed.
  //   saved: { "YYYY-MM": { high, close, csh, fills, confirmedAt } }
  //   prices: { rows, fetched }  fetched = ISO date the feed was last pulled
  //   today: ISO date
  // Each item: { k, key, input, source, provisional, stats, finished }
  function buildItems(cfg, saved, prices, today) {
    var out = [];
    if (!cfg.firstMonth || !cfg.entryDate) return out;
    var rows = prices && prices.rows ? prices.rows : [], fetched = prices && prices.fetched || "";
    for (var k = 1; k <= total(cfg); k++) {
      var key = monthKey(cfg, k), nextFirst = addMonths(key, 1) + "-01";
      if (today < nextFirst) break; // month not finished
      var sv = saved && saved[key] || null;
      var after = k === 1 && cfg.entryDate.slice(0, 7) === key ? cfg.entryDate : null;
      var stats = monthStats(rows, key, after);
      var input = null, source = "", provisional = false;
      if (sv && sv.high > 0 && sv.close > 0) { input = { high: +sv.high, close: +sv.close }; source = sv.confirmedAt ? "confirmed" : "manual"; }
      else if (stats && stats.close > 0) {
        input = { high: stats.high, close: stats.close }; source = "feed";
        provisional = fetched < nextFirst; // feed pulled before the month ended
      } else if (sv) { input = { high: 0, close: 0, noPrices: true }; source = sv.confirmedAt ? "confirmed" : "manual"; }
      if (input && sv) {
        if (sv.csh != null && isFinite(sv.csh)) input.csh = +sv.csh;
        if (sv.fills != null && isFinite(sv.fills)) input.fills = Math.round(+sv.fills);
      }
      out.push({ k: k, key: key, input: input, source: source, provisional: provisional, stats: stats, confirmed: !!(sv && sv.confirmedAt) });
    }
    return out;
  }

  // Replay from saved months and feed. Phase 2 months with no IB1T left need
  // no prices, so an empty input is used for them.
  function replay(cfg, saved, prices, today) {
    var items = buildItems(cfg, saved, prices, today);
    var res = run(cfg, items.map(function (it) { return it.input; }));
    res.items = items.slice(0, res.recs.length + (res.pending ? 1 : 0));
    return res;
  }

  // The month in progress: high so far against the open ladder.
  function monthSoFar(cfg, st, rows, today) {
    var k = st.m + 1;
    if (!cfg.firstMonth || k > total(cfg)) return null;
    var key = monthKey(cfg, k);
    var after = k === 1 && cfg.entryDate && cfg.entryDate.slice(0, 7) === key ? cfg.entryDate : null;
    var s = monthStats(rows || [], key, after);
    var open = ladder(cfg, st, k), touched = [];
    if (s) open.forEach(function (o, i) { if (s.high >= o.price - EPS && touched.length === i) touched.push(o); });
    return { k: k, key: key, stats: s, open: open, touched: touched, finished: today >= addMonths(key, 1) + "-01",
      gapPct: s && open.length ? (open[0].price / s.close - 1) * 100 : null };
  }

  /* ------------------------------------------------------------------ */
  /* Wording. Shared by the page and DECISION.md so they read the same.   */
  /* ------------------------------------------------------------------ */

  var nf2 = new Intl.NumberFormat("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  var nf0 = new Intl.NumberFormat("en-GB", { maximumFractionDigits: 0 });
  var nf1 = new Intl.NumberFormat("en-GB", { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  function gbp(x) { return (x < 0 ? "-" : "") + "£" + nf2.format(Math.abs(x)); }
  function gbp0(x) { return (Math.round(x) < 0 ? "-" : "") + "£" + nf0.format(Math.abs(Math.round(x))); }
  function px(x) { return "£" + Number(x).toFixed(4); }
  function int(x) { return nf0.format(x); }
  function pct(x, d) { return (x > 0 ? "+" : "") + Number(x).toFixed(d == null ? 1 : d) + "%"; }
  var fmt = { gbp: gbp, gbp0: gbp0, px: px, int: int, pct: pct, one: function (x) { return nf1.format(x); } };

  var KIND = { fill: "Rung 1 filled", stackfill: "Stack filled", multi: "Several rungs", miss: "Missed", prepaid: "Prepaid", phase2: "Phase 2" };

  function L(text, level) { return { text: text, level: level || "" }; }

  function actionLines(cfg, r) {
    var out = [], W = cfg.W, T = cfg.ticker, C = cfg.cashName, sh = 0;
    r.sold.forEach(function (x) { sh += x.shares; });
    if (r.kind === "miss") {
      if (r.open.length) {
        out.push(L("No fill. The high of " + px(r.high) + " did not reach rung 1 at " + px(r.open[0].price) + "."));
        if (r.fromCSH > PENNY) out.push(L("Do not sell " + T + " on the ladder. Sell " + gbp(r.fromCSH) + " of " + C + " to fund the month."));
        out.push(L("Cancel the missed rung. Its amount is stacked onto next month's rung, one step higher."));
      } else {
        out.push(L(T + " ran out before the ladder finished." + (r.fromCSH > PENNY ? " Sell " + gbp(r.fromCSH) + " of " + C + " to fund the month." : ""), "warn"));
      }
    } else if (r.kind === "prepaid") {
      out.push(L(monthName(cfg, r.k) + "'s rung was sold early in a previous month. Sell " + gbp(r.fromCSH) + " of " + C + " to fund the month. This is not a miss."));
    } else if (r.kind === "phase2") {
      if (r.sold.length) out.push(L("The remaining " + T + " order filled: " + int(sh) + " shares at " + px(r.sold[0].price) + " for " + gbp(r.proceeds) + "."));
      if (r.fromIB > PENNY) out.push(L("Withdraw " + gbp(r.fromIB) + " from the " + T + " proceeds."));
      if (r.fromCSH > PENNY) out.push(L("Phase 2. Sell " + gbp(r.fromCSH) + " of " + C + " to fund the month."));
    } else {
      var which = r.sold.length > 1 ? "Rungs 1 to " + r.sold.length + " filled" : r.kind === "stackfill" ? "The stacked rung filled" : "Rung 1 filled";
      out.push(L(which + ": " + int(sh) + " " + T + " sold for " + gbp(r.proceeds) + (r.sold.length === 1 ? " at " + px(r.sold[0].price) : "") + "."));
      out.push(L("Withdraw " + gbp(r.fromIB) + " from the " + T + " proceeds."));
      if (r.fromCSH > PENNY) out.push(L(T + " ran out part-way through the rung. Sell " + gbp(r.fromCSH) + " of " + C + " to make up the month."));
    }
    if (r.sweepIn > PENNY) out.push(L("Move " + gbp(r.sweepIn) + " into " + C + (r.owedBefore > PENNY ? " to refill the buffer." : r.sweepIn > W / 2 ? " as months paid ahead." : ".")));
    if (r.mktShares > 0) out.push(L(C + " is empty. Sell " + int(r.mktShares) + " " + T + " at market, about " + gbp(r.mktValue) + " at the last close of " + px(r.close) + ", to make up " + gbp(r.fromMkt) + ". This is the empty-buffer rule.", "warn"));
    if (r.shortfall > PENNY) out.push(L("The pot cannot cover the month. It is " + gbp(r.shortfall) + " short of " + gbp(W) + ".", "bad"));
    if (r.overridden) out.push(L("Fills were set by hand to " + r.fills + ". The high alone implied " + r.auto + "."));
    return out;
  }

  function stateLines(cfg, st, r, ref) {
    var out = [], s = status(cfg, st), T = cfg.ticker, C = cfg.cashName;
    out.push(L(T + ": " + int(st.shares) + " shares" + (st.shares > 0 && ref ? ", about " + gbp0(st.shares * ref.p) + " at " + px(ref.p) + "." : ".")));
    if (r) out.push(L(C + ": " + gbp(st.csh) + ". " + (r.cshActual ? "You entered " + gbp(r.cshStart) + " before this month's action, " + gbp(Math.abs(r.drift)) + (r.drift >= 0 ? " above" : " below") + " the model." : "Modelled interest this month " + gbp(r.interest) + ".")));
    else out.push(L(C + ": " + gbp(st.csh) + "."));
    out.push(L("Buffer: " + nf1.format(st.csh / cfg.W) + " months of payments. " + capText(st.csh, cfg.cap) + "."));
    out.push(L(st.owed > PENNY ? "Behind: " + gbp(st.owed) + " is stacked on rung 1, which is " + nf1.format(st.owed / cfg.W) + " months." : s.ahead > 0 ? "Ahead: " + s.ahead + (s.ahead === 1 ? " month is" : " months are") + " already sold and sitting in " + C + "." : st.m === 0 ? "Nothing stacked and nothing prepaid yet." : "On schedule. Nothing stacked and nothing prepaid.", st.owed > PENNY ? "warn" : ""));
    if (st.m >= cfg.n1 && st.shares > 0 && st.m < total(cfg)) out.push(L(T + " is still held after month " + cfg.n1 + ". Selling it all at market would raise about " + gbp0(st.shares * (ref ? ref.p : 0)) + ". The rules follow the ladder up; selling at market instead is your call.", "warn"));
    return out;
  }

  function capText(csh, cap) {
    if (Math.abs(csh - cap) < 0.5) return "At the " + gbp0(cap) + " cap";
    return csh > cap ? gbp0(csh - cap) + " over the " + gbp0(cap) + " cap" : gbp0(cap - csh) + " under the " + gbp0(cap) + " cap";
  }

  function ticketText(cfg, k, orders) {
    if (!orders.length) return "No " + cfg.ticker + " orders to place.";
    var t = cfg.ticker + " limit sell orders, placed " + (k <= 1 ? "at entry" : decisionDate(cfg, k - 1)) + ". Longest expiry available.\n";
    orders.forEach(function (o, i) {
      t += (i + 1) + ") SELL " + int(o.shares) + " " + cfg.ticker + " limit " + px(o.price) + " (raises " + gbp(o.value) + ")" + (o.sweep ? " all remaining shares" : " for " + monthShort(cfg, o.tranche)) + (o.stacked ? " STACKED" : "") + "\n";
    });
    return t.trim();
  }

  return {
    CONFIG_FIELDS: CONFIG_FIELDS, cleanConfig: cleanConfig, configProblems: configProblems, fromConfig: fromConfig,
    glide: glide, monthly: monthly, sharesFor: sharesFor, total: total, init: init, cashForPhase2: cashForPhase2,
    ladder: ladder, step: step, run: run, forecast: forecast, supportable: supportable, simulate: simulate,
    sharesToFinish: sharesToFinish, sharesForPlan: sharesForPlan, status: status,
    addMonths: addMonths, monthKey: monthKey, ymName: ymName, ymShort: ymShort, monthName: monthName, monthShort: monthShort,
    decisionDate: decisionDate, decisionShort: decisionShort, decisionISO: decisionISO, niceDate: niceDate, daysBetween: daysBetween, kOf: kOf,
    cleanRows: cleanRows, mergeRows: mergeRows, monthStats: monthStats, buildItems: buildItems, replay: replay, monthSoFar: monthSoFar,
    fmt: fmt, capText: capText, KIND: KIND, actionLines: actionLines, stateLines: stateLines, ticketText: ticketText, isYM: isYM, isYMD: isYMD
  };
});
