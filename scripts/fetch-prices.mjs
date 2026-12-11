#!/usr/bin/env node
// Daily IB1T prices for the dashboard: data/prices.json and data/prices.js
// (the page loads the .js copy).
//
// Two sources, both public market data. Nothing personal is read or written.
//  1. IB1T's own London quotes from Yahoo Finance's chart feed. Real, but the
//     feed is unofficial and often refuses requests (HTTP 429).
//  2. Worked out from bitcoin: Bitstamp's BTC/GBP half-hour prices during
//     London trading hours (08:00 to 16:30, weekdays, not bank holidays),
//     times the bitcoin each IB1T share holds. Coinbase is the backup.
//     Checked against real IB1T prices: within about 0.1% to 0.4%.
// Real quotes always win. A day worked out from bitcoin is listed in
// "derived" and is replaced when a real quote for it arrives.
//
//   node scripts/fetch-prices.mjs                  last few weeks (2 years if the file holds less)
//   node scripts/fetch-prices.mjs --from 2026-11-01 work out from this date
//   node scripts/fetch-prices.mjs --range 5d       shorter Yahoo window
//   node scripts/fetch-prices.mjs --no-yahoo       bitcoin source only
//   node scripts/fetch-prices.mjs --rebuild        rewrite prices.js from prices.json

import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { get, isoDay } from "./net.mjs";

const require = createRequire(import.meta.url);
const E = require("../engine.js");
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const JSON_PATH = join(ROOT, "data", "prices.json");
const JS_PATH = join(ROOT, "data", "prices.js");
const SYMBOL = "IB1T.L";
const DAY = 864e5;
const HISTORY_DAYS = 731; // about 2 years

function arg(name, def) { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : def; }

async function readExisting() {
  try { return JSON.parse(await readFile(JSON_PATH, "utf8")); } catch { return { rows: [] }; }
}

/* ---------------- Source 1: Yahoo ---------------- */

async function fetchYahoo(range) {
  let lastErr;
  for (const host of ["query1", "query2", "query1", "query2"]) {
    try { return await get(`https://${host}.finance.yahoo.com/v8/finance/chart/${SYMBOL}?range=${range}&interval=1d`, { tries: 1 }); }
    catch (e) { lastErr = e; await new Promise(r => setTimeout(r, 2000)); }
  }
  throw lastErr;
}

// Yahoo quotes LSE lines in pence (GBp) or pounds (GBP). Return pounds.
export function parseChart(json) {
  const res = json?.chart?.result?.[0];
  if (!res) throw new Error("No chart result in the feed: " + JSON.stringify(json?.chart?.error ?? "").slice(0, 200));
  const cur = res.meta?.currency;
  const scale = cur === "GBp" || cur === "GBX" ? 0.01 : 1;
  const tz = res.meta?.exchangeTimezoneName || "Europe/London";
  const q = res.indicators?.quote?.[0] || {};
  const ts = res.timestamp || [];
  const dfmt = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" });
  const rows = [];
  ts.forEach((t, i) => {
    const c = q.close?.[i];
    if (c == null) return;
    rows.push({ d: dfmt.format(new Date(t * 1000)), h: (q.high?.[i] ?? c) * scale, l: (q.low?.[i] ?? c) * scale, c: c * scale });
  });
  return { rows: E.cleanRows(rows), currency: cur };
}

/* ---------------- Source 2: bitcoin in pounds ---------------- */

const LDN = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", weekday: "short", hourCycle: "h23" });
export const OPEN_MIN = 8 * 60, CLOSE_MIN = 16 * 60 + 30;

// Candles { t: start in seconds, h, l, c } -> one row per London session:
// high and low over 08:00-16:30, close at 16:30. Weekends and holidays skipped.
export function londonSessions(candles, holidays = new Set()) {
  const days = new Map();
  for (const k of [...candles].sort((a, b) => a.t - b.t)) {
    const p = Object.fromEntries(LDN.formatToParts(new Date(k.t * 1000)).map(x => [x.type, x.value]));
    if (p.weekday === "Sat" || p.weekday === "Sun") continue;
    const d = `${p.year}-${p.month}-${p.day}`, min = +p.hour * 60 + +p.minute;
    if (holidays.has(d) || min < OPEN_MIN || min >= CLOSE_MIN) continue;
    const s = days.get(d) || { d, h: 0, l: Infinity, c: 0, n: 0 };
    s.h = Math.max(s.h, k.h); s.l = Math.min(s.l, k.l); s.c = k.c; s.n++;
    days.set(d, s);
  }
  return [...days.values()];
}

// IB1T's annual charge, taken out of the bitcoin each share holds.
export function feePct(d) { return d < "2027-01-01" ? 0.15 : 0.25; }
// Bitcoin per share on day d, from a calibration { value, date }.
export function perShare(cal, d) {
  let a = Date.parse(cal.date), b = Date.parse(d), sign = 1, lg = 0;
  if (b < a) { [a, b] = [b, a]; sign = -1; }
  for (let t = a; t < b; t += DAY) lg += Math.log(1 - feePct(isoDay(t)) / 100) / 365;
  return cal.value * Math.exp(sign * lg);
}

// Bitcoin per share from days with both a real IB1T close and a bitcoin close.
export function calibrate(realRows, sessions, prev) {
  const btc = new Map(sessions.map(s => [s.d, s]));
  const both = realRows.filter(r => btc.has(r.d) && btc.get(r.d).n >= 10).slice(-20);
  if (both.length < 3) return prev || null;
  const date = both.at(-1).d;
  const ks = both.map(r => perShare({ value: r.c / btc.get(r.d).c, date: r.d }, date)).sort((a, b) => a - b);
  return { value: +ks[Math.floor(ks.length / 2)].toPrecision(6), date, days: both.length };
}

export function derivedRows(sessions, cal) {
  return E.cleanRows(sessions.map(s => { const k = perShare(cal, s.d); return { d: s.d, h: s.h * k, l: s.l * k, c: s.c * k }; }));
}

async function bitstampCandles(fromMs, toMs) {
  const out = [];
  for (let start = Math.floor(fromMs / 1000); start < toMs / 1000;) {
    const j = await get(`https://www.bitstamp.net/api/v2/ohlc/btcgbp/?step=1800&limit=1000&start=${start}`);
    const rows = j?.data?.ohlc || [];
    if (!rows.length) break;
    for (const r of rows) out.push({ t: +r.timestamp, h: +r.high, l: +r.low, c: +r.close });
    const last = +rows.at(-1).timestamp;
    if (last <= start) break;
    start = last + 1800;
  }
  return out;
}

async function coinbaseCandles(fromMs, toMs) {
  const out = [], step = 900, span = 300 * step * 1000;
  for (let a = fromMs; a < toMs; a += span) {
    const b = Math.min(toMs, a + span);
    const j = await get(`https://api.exchange.coinbase.com/products/BTC-GBP/candles?granularity=${step}&start=${new Date(a).toISOString()}&end=${new Date(b).toISOString()}`);
    for (const r of j || []) out.push({ t: r[0], l: +r[1], h: +r[2], c: +r[4] });
  }
  return out;
}

async function ukHolidays() {
  try {
    const j = await get("https://www.gov.uk/bank-holidays.json");
    return new Set(j["england-and-wales"].events.map(e => e.date));
  } catch (e) { console.warn("Bank holidays not loaded (" + e.message + "); only weekends are skipped."); return new Set(); }
}

async function btcSessions(fromMs, toMs) {
  const hol = await ukHolidays();
  try { const c = await bitstampCandles(fromMs, toMs); if (c.length) return { sessions: londonSessions(c, hol), from: "Bitstamp" }; }
  catch (e) { console.warn("Bitstamp failed: " + e.message); }
  const c = await coinbaseCandles(fromMs, toMs);
  return { sessions: londonSessions(c, hol), from: "Coinbase" };
}

// A day's London session counts only once it has closed (16:30 plus a few
// minutes for the closing auction). Before then today's row would be a part
// day: a run at 08:35 once saved half an hour of trading as a whole day.
export function londonCutoff(nowMs) {
  const p = Object.fromEntries(LDN.formatToParts(new Date(nowMs)).map(x => [x.type, x.value]));
  const today = `${p.year}-${p.month}-${p.day}`, min = +p.hour * 60 + +p.minute;
  return { today, closed: min >= CLOSE_MIN + 5 };
}
export function finishedOnly(rows, cut) { return rows.filter(r => r.d < cut.today || (r.d === cut.today && cut.closed)); }

/* ---------------- Write ---------------- */

async function write(data) {
  await mkdir(dirname(JSON_PATH), { recursive: true });
  // One row per line keeps diffs small and readable.
  const { rows, ...head } = data;
  const body = JSON.stringify(head, null, 1).replace(/\n}$/, ',\n "rows": [\n' + (rows || []).map(r => "  " + JSON.stringify(r)).join(",\n") + "\n ]\n}");
  await writeFile(JSON_PATH, body + "\n");
  await writeFile(JS_PATH, "// Generated by scripts/fetch-prices.mjs. Public market data only.\nwindow.IB1T_PRICES = " + body + ";\n");
}

async function main() {
  const old = await readExisting();
  if (process.argv.includes("--rebuild")) { await write(old); console.log("Rewrote data/prices.js from data/prices.json."); return; }
  const now = Date.now(), today = isoDay(now);
  const oldDerived = new Set(old.derived || []);
  const oldReal = (old.rows || []).filter(r => !oldDerived.has(r.d));

  let real = [], yahooNote = "not tried";
  if (!process.argv.includes("--no-yahoo")) {
    try { const p = parseChart(await fetchYahoo(arg("--range", "2y"))); real = p.rows; yahooNote = `${real.length} days`; }
    catch (e) { yahooNote = "failed: " + e.message; console.warn("Yahoo " + yahooNote + ". Using bitcoin prices instead."); }
  }
  const cut = londonCutoff(now);
  real = finishedOnly(real, cut);
  const allReal = finishedOnly(E.mergeRows(oldReal, real), cut);
  const realDates = new Set(allReal.map(r => r.d));

  // Normally only recent weeks are worked out. While the file holds less than
  // HISTORY_DAYS of history (Yahoo refusing the 2-year request), reach back
  // that far, so the dashboard always has about 2 years to work from.
  const lastKnown = old.rows?.at(-1)?.d;
  const earliest = [allReal[0]?.d, old.rows?.[0]?.d].filter(Boolean).sort()[0];
  const want = isoDay(now - HISTORY_DAYS * DAY);
  const backfill = !earliest || earliest > isoDay(Date.parse(want) + 7 * DAY);
  const from = arg("--from") || (backfill ? want : isoDay(Math.min(now - 30 * DAY, lastKnown ? Date.parse(lastKnown) - 10 * DAY : now)));
  if (backfill && !arg("--from")) console.log(`History starts ${earliest || "nowhere"}: working out days back to ${want} from bitcoin.`);
  let derived = [], btcFrom = "", cal = old.btcPerShare || null;
  try {
    const { sessions, from: src } = await btcSessions(Date.parse(from), now);
    btcFrom = src;
    cal = calibrate(allReal, sessions, cal);
    if (!cal) throw new Error("no bitcoin-per-share figure yet: needs 3 days of real IB1T prices to calibrate");
    derived = finishedOnly(derivedRows(sessions, cal), cut).filter(r => !realDates.has(r.d));
  } catch (e) {
    if (!real.length) throw new Error(`Yahoo ${yahooNote}; bitcoin source failed: ${e.message}`);
    console.warn("Bitcoin source failed: " + e.message);
  }

  const derivedDates = new Set([...oldDerived, ...derived.map(r => r.d)].filter(d => !realDates.has(d)));
  for (const d of [...derivedDates]) if (!finishedOnly([{ d }], cut).length) derivedDates.delete(d);
  const keepOldDerived = (old.rows || []).filter(r => oldDerived.has(r.d) && derivedDates.has(r.d));
  const merged = E.mergeRows(E.mergeRows(keepOldDerived, derived), allReal);
  const data = {
    symbol: SYMBOL, currency: "GBP",
    source: "IB1T London quotes (Yahoo) where available; other days worked out from bitcoin's price in pounds during London hours",
    fetched: today, first: merged[0]?.d ?? null, last: merged.at(-1)?.d ?? null,
    btcPerShare: cal, derived: [...derivedDates].sort(),
    rows: merged
  };
  await write(data);
  console.log(`Prices: ${merged.length} days, ${data.first} to ${data.last}. Yahoo ${yahooNote}. Worked out from bitcoin (${btcFrom || "none"}): ${derived.length} days. Bitcoin per share ${cal ? cal.value + " at " + cal.date : "unknown"}.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(e => { console.error("Price fetch failed:", e.message); process.exit(1); });
}
