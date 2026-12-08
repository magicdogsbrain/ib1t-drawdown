#!/usr/bin/env node
// Fits the price model to bitcoin's history. Pure functions plus a command
// that writes model/params.json. Public data only.
//
//   node model/fit.mjs                 fit on everything
//   node model/fit.mjs --to 2020-12-31 fit only on data up to a date
//
// Time is days since bitcoin's first block (3 Jan 2009). Logs are base 10 for
// the trend (the usual power-law chart) and natural for the deviation X.

import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";

const M = createRequire(import.meta.url)("../model.js");

export const DAY = 864e5;
export const GENESIS = Date.parse("2009-01-03");
export const HALVINGS = ["2012-11-28", "2016-07-09", "2020-05-11", "2024-04-19"];
export const tOf = M.tOf, addDays = M.addDays, trendLog10 = M.trendLog10, localExponent = M.localExponent, volAt = M.volAt;
const L10 = Math.log10, LN10 = Math.LN10;

export async function loadHistory(root) {
  const j = JSON.parse(await readFile(join(root, "data", "btc-history.json"), "utf8"));
  return j;
}

function solve(A, y) {
  const n = y.length, M = A.map((r, i) => [...r, y[i]]);
  for (let i = 0; i < n; i++) {
    let p = i;
    for (let k = i + 1; k < n; k++) if (Math.abs(M[k][i]) > Math.abs(M[p][i])) p = k;
    [M[i], M[p]] = [M[p], M[i]];
    for (let k = i + 1; k < n; k++) { const f = M[k][i] / M[i][i]; for (let j = i; j <= n; j++) M[k][j] -= f * M[i][j]; }
  }
  const x = Array(n).fill(0);
  for (let i = n - 1; i >= 0; i--) { let s = M[i][n]; for (let j = i + 1; j < n; j++) s -= M[i][j] * x[j]; x[i] = s / M[i][i]; }
  return x;
}

// Least squares of log10(close) on log10(t) (straight) and on log10(t)² too (curved).
export function fitTrend(rows) {
  const deg = (k) => {
    const S = Array.from({ length: k + 1 }, () => Array(k + 1).fill(0)), v = Array(k + 1).fill(0);
    for (const r of rows) { const x = L10(tOf(r.d)), y = L10(r.c), X = [1, x, x * x].slice(0, k + 1); for (let i = 0; i <= k; i++) { v[i] += X[i] * y; for (let j = 0; j <= k; j++) S[i][j] += X[i] * X[j]; } }
    return solve(S, v);
  };
  const [a1, b1] = deg(1), [a2, b2, c2] = deg(2);
  const sd = (f) => Math.sqrt(rows.reduce((s, r) => s + (L10(r.c) - f(tOf(r.d))) ** 2, 0) / rows.length);
  const straight = { a: a1, b: b1, c: 0 }, curved = { a: a2, b: b2, c: c2 };
  return { straight: { ...straight, sd: sd(t => trendLog10(straight, t)) }, curved: { ...curved, sd: sd(t => trendLog10(curved, t)) } };
}

// Annualised volatility of daily log returns per calendar year, and a fit
// vol = c × age^k where age is years since 3 Jan 2009.
export function fitVol(rows, fromYear = 2013) {
  const by = new Map();
  for (let i = 1; i < rows.length; i++) {
    const y = +rows[i].d.slice(0, 4);
    if (!by.has(y)) by.set(y, []);
    by.get(y).push(Math.log(rows[i].c / rows[i - 1].c));
  }
  const years = [];
  for (const [y, a] of by) {
    if (a.length < 120) continue;
    const m = a.reduce((s, x) => s + x, 0) / a.length;
    const sd = Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / a.length);
    years.push({ year: y, vol: sd * Math.sqrt(365), mean: m, sdDaily: sd, days: a.length });
  }
  const pts = years.filter(x => x.year >= fromYear).map(x => [Math.log(x.year + 0.5 - 2009), Math.log(x.vol)]);
  const n = pts.length, sx = pts.reduce((s, p) => s + p[0], 0), sy = pts.reduce((s, p) => s + p[1], 0);
  const sxx = pts.reduce((s, p) => s + p[0] * p[0], 0), sxy = pts.reduce((s, p) => s + p[0] * p[1], 0);
  const k = (n * sxy - sx * sy) / (n * sxx - sx * sx), c = Math.exp((sy - k * sx) / n);
  return { c, k, years };
}

// Deviation from the trend: X = ln(close) − ln(trend).
export function deviation(rows, tr) { return rows.map(r => ({ d: r.d, x: Math.log(r.c) - trendLog10(tr, tOf(r.d)) * LN10 })); }

// Month-end deviation, AR(1): how fast the price is pulled back to the trend.
export function fitReversion(rows, tr) {
  const me = new Map();
  for (const p of deviation(rows, tr)) me.set(p.d.slice(0, 7), p.x);
  const xs = [...me.values()], mu = xs.reduce((s, x) => s + x, 0) / xs.length;
  let a1 = 0, a0 = 0;
  for (let i = 1; i < xs.length; i++) { a1 += (xs[i] - mu) * (xs[i - 1] - mu); a0 += (xs[i - 1] - mu) ** 2; }
  const phi = a1 / a0;
  return { phi, halfLifeMonths: Math.log(0.5) / Math.log(phi), mean: mu };
}

// Each halving cycle: the highest close within 30 months after the halving,
// then the lowest close within 20 months after that top.
export function cycles(rows, tr, to) {
  const out = [], last = to || rows.at(-1).d;
  const dev = new Map(deviation(rows, tr).map(p => [p.d, p.x]));
  for (const h of HALVINGS) {
    const end = addDays(h, 913);
    if (h > last) break;
    const win = rows.filter(r => r.d >= h && r.d <= end && r.d <= last);
    if (!win.length) continue;
    const top = win.reduce((m, r) => (r.c > m.c ? r : m));
    const topFinal = end <= last;
    const lowWin = rows.filter(r => r.d > top.d && r.d <= addDays(top.d, 608) && r.d <= last);
    const low = lowWin.length ? lowWin.reduce((m, r) => (r.c < m.c ? r : m)) : null;
    out.push({
      halving: h, top: { d: top.d, c: top.c, multiple: Math.exp(dev.get(top.d)) }, topFinal,
      low: low ? { d: low.d, c: low.c, multiple: Math.exp(dev.get(low.d)) } : null,
      lowFinal: topFinal && addDays(top.d, 608) <= last
    });
  }
  return out;
}

// Next cycle from the past ones: tops above trend shrink by the average ratio
// of successive log tops; lows below trend are the average of past lows;
// spacing and top-to-low gap are averages.
export function projectCycle(cyc) {
  const tops = cyc.filter(c => c.topFinal), lows = cyc.filter(c => c.low && c.lowFinal);
  const lt = tops.map(c => Math.log(c.top.multiple)).filter(x => x > 0);
  let ratio = 1;
  if (lt.length >= 2) { const rs = []; for (let i = 1; i < lt.length; i++) rs.push(lt[i] / lt[i - 1]); ratio = rs.reduce((s, x) => s + x, 0) / rs.length; }
  const nextTopLn = lt.length ? lt.at(-1) * ratio : 0;
  const lowLn = lows.length ? lows.reduce((s, c) => s + Math.log(c.low.multiple), 0) / lows.length : -0.8;
  const gaps = []; for (let i = 1; i < tops.length; i++) gaps.push((Date.parse(tops[i].top.d) - Date.parse(tops[i - 1].top.d)) / DAY);
  const period = gaps.length ? gaps.reduce((s, x) => s + x, 0) / gaps.length : 1461;
  const lag = lows.length ? lows.reduce((s, c) => s + (Date.parse(c.low.d) - Date.parse(c.top.d)) / DAY, 0) / lows.length : 380;
  const lastTop = tops.at(-1);
  return {
    nextTop: lastTop ? addDays(lastTop.top.d, Math.round(period)) : null,
    topMultiple: Math.exp(nextTopLn), lowMultiple: Math.exp(lowLn), topShrink: ratio,
    periodDays: Math.round(period), topToLowDays: Math.round(lag)
  };
}

// Growth exponents between successive cycle tops and between successive lows.
export function cycleExponents(cyc) {
  const ex = (a, b) => (L10(b.c) - L10(a.c)) / (L10(tOf(b.d)) - L10(tOf(a.d)));
  const tops = cyc.filter(c => c.topFinal).map(c => c.top), lows = cyc.filter(c => c.low && c.topFinal).map(c => c.low); // a low only counts once its cycle's top is settled
  const tt = [], ll = [];
  for (let i = 1; i < tops.length; i++) tt.push(ex(tops[i - 1], tops[i]));
  for (let i = 1; i < lows.length; i++) ll.push(ex(lows[i - 1], lows[i]));
  return { topToTop: tt, lowToLow: ll };
}

// Daily moves for resampling, each divided by its own year's volatility so
// that calm and wild years can be mixed and rescaled. r: the day's move with
// the year's average taken off. u: how far the high reached above the higher
// of the previous close and this close.
export function standardDays(rows, vol, fromYear = 2013) {
  const yr = new Map(vol.years.map(y => [y.year, y]));
  const out = [];
  for (let i = 1; i < rows.length; i++) {
    const r = rows[i], p = rows[i - 1], y = yr.get(+r.d.slice(0, 4));
    if (!y || +r.d.slice(0, 4) < fromYear) continue;
    const ret = Math.log(r.c / p.c);
    const up = Math.max(0, Math.log(Math.max(r.h, r.c) / Math.max(p.c, r.c)));
    out.push([(ret - y.mean) / y.sdDaily, up / y.sdDaily]);
  }
  return out;
}

export function fxVol(rows) {
  const ch = [];
  for (let i = 1; i < rows.length; i++) if (rows[i].fx !== rows[i - 1].fx) ch.push(Math.log(rows[i].fx / rows[i - 1].fx));
  const m = ch.reduce((s, x) => s + x, 0) / ch.length;
  return Math.sqrt(ch.reduce((s, x) => s + (x - m) ** 2, 0) / ch.length) * Math.sqrt(252);
}

export function fitAll(history, to) {
  const rows = history.rows.filter(r => r.c > 0 && r.d >= "2012-01-01" && (!to || r.d <= to));
  const trend = fitTrend(rows);
  const vol = fitVol(rows);
  const rev = fitReversion(rows, trend.curved);
  const cyc = cycles(rows, trend.curved, to);
  const last = rows.at(-1);
  return {
    fittedTo: last.d, from: rows[0].d, count: rows.length,
    trend, vol: { c: vol.c, k: vol.k, years: vol.years.map(y => ({ year: y.year, vol: +y.vol.toFixed(4) })) },
    reversion: rev, cycles: cyc, nextCycle: projectCycle(cyc), exponents: cycleExponents(cyc),
    fxVol: fxVol(rows), londonWick: history.londonWick?.ratio ?? 0.75,
    last: { d: last.d, c: last.c, fx: last.fx, multipleCurved: Math.exp(Math.log(last.c) - trendLog10(trend.curved, tOf(last.d)) * LN10), multipleStraight: Math.exp(Math.log(last.c) - trendLog10(trend.straight, tOf(last.d)) * LN10) },
    _rows: rows, days: standardDays(rows, vol)
  };
}

export function publicParams(p) { const { _rows, _all, days, ...rest } = p; return rest; }

// What the dashboard needs, as a script the page can load (it may not fetch files).
export function pageParams(p) {
  const pub = publicParams(p);
  return { fittedTo: pub.fittedTo, trend: pub.trend, vol: { c: pub.vol.c, k: pub.vol.k }, reversion: pub.reversion, nextCycle: pub.nextCycle,
    exponents: pub.exponents, fxVol: pub.fxVol, londonWick: pub.londonWick, last: pub.last,
    days: p.days.map(d => [+d[0].toFixed(3), +d[1].toFixed(3)]) };
}

async function main() {
  const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
  const i = process.argv.indexOf("--to"), to = i > 0 ? process.argv[i + 1] : null;
  const p = fitAll(await loadHistory(ROOT), to);
  await writeFile(join(ROOT, "model", to ? `params-to-${to}.json` : "params.json"), JSON.stringify(publicParams(p), null, 1) + "\n");
  if (!to) await writeFile(join(ROOT, "data", "model-params.js"), "// Generated by model/fit.mjs from public bitcoin prices. Loaded by the dashboard's What-if tab.\nwindow.IB1T_MODEL = " + JSON.stringify(pageParams(p)) + ";\n");
  const f = (x, n = 2) => x.toFixed(n);
  console.log(`Fitted ${p.from} to ${p.fittedTo} (${p.count} days)`);
  console.log(`Trend: straight exponent ${f(p.trend.straight.b)}; curved local exponent now ${f(localExponent(p.trend.curved, tOf(p.fittedTo)))}`);
  console.log(`Last close $${Math.round(p.last.c)} = ×${f(p.last.multipleCurved)} of curved trend, ×${f(p.last.multipleStraight)} of straight`);
  console.log(`Volatility = ${f(p.vol.c)} × years^${f(p.vol.k)}; pull back to trend: half-life ${f(p.reversion.halfLifeMonths, 1)} months`);
  console.log(`Cycles: ${p.cycles.map(c => `top ${c.top.d} ×${f(c.top.multiple)}${c.topFinal ? "" : "?"}, low ${c.low ? c.low.d + " ×" + f(c.low.multiple) + (c.lowFinal ? "" : "?") : "-"}`).join(" | ")}`);
  const n = p.nextCycle;
  console.log(`Next cycle: top about ${n.nextTop} at ×${f(n.topMultiple)} of trend, low ×${f(n.lowMultiple)} about ${n.topToLowDays} days later`);
  console.log(`Exponents top-to-top ${p.exponents.topToTop.map(x => f(x)).join(", ")}; low-to-low ${p.exponents.lowToLow.map(x => f(x)).join(", ")}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch(e => { console.error(e); process.exit(1); });
