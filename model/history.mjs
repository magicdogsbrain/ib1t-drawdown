#!/usr/bin/env node
// Long-run public price history for the price model: data/btc-history.json.
//   - bitcoin in dollars, daily high, low, close: Bitstamp (Coinbase as backup)
//   - pounds in dollars, daily: US Federal Reserve via FRED (ECB via Frankfurter as backup)
//   - how big the daily high is during London hours against the full 24 hours,
//     from a year of Bitstamp half-hour BTC/GBP prices
// Nothing personal is read or written.
//
//   node model/history.mjs

import { writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { get, isoDay } from "../scripts/net.mjs";
import { londonSessions } from "../scripts/fetch-prices.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = join(ROOT, "data", "btc-history.json");
const DAY = 864e5, START = Date.parse("2011-09-01");

async function bitstampDaily() {
  const out = new Map();
  for (let s = START / 1000; s < Date.now() / 1000;) {
    const j = await get(`https://www.bitstamp.net/api/v2/ohlc/btcusd/?step=86400&limit=1000&start=${s}`);
    const rows = j?.data?.ohlc || [];
    if (!rows.length) break;
    for (const r of rows) out.set(isoDay(+r.timestamp * 1000), { h: +r.high, l: +r.low, c: +r.close });
    const last = +rows.at(-1).timestamp;
    if (last <= s) break;
    s = last + 86400;
  }
  return out;
}
async function coinbaseDaily() {
  const out = new Map(), span = 300 * DAY;
  for (let a = Date.parse("2015-07-20"); a < Date.now(); a += span) {
    const j = await get(`https://api.exchange.coinbase.com/products/BTC-USD/candles?granularity=86400&start=${new Date(a).toISOString()}&end=${new Date(Math.min(Date.now(), a + span)).toISOString()}`);
    for (const r of j || []) out.set(isoDay(r[0] * 1000), { l: +r[1], h: +r[2], c: +r[4] });
  }
  return out;
}
async function fxDaily() {
  try {
    const t = await get("https://fred.stlouisfed.org/graph/fredgraph.csv?id=DEXUSUK&cosd=2011-08-01", { as: "text" });
    const m = new Map();
    for (const l of t.trim().split("\n").slice(1)) { const [d, v] = l.split(","); if (v && v !== ".") m.set(d, +v); }
    if (m.size > 1000) return { fx: m, from: "FRED DEXUSUK" };
  } catch (e) { console.warn("FRED failed: " + e.message); }
  const j = await get("https://api.frankfurter.app/2011-08-01..?from=GBP&to=USD");
  return { fx: new Map(Object.entries(j.rates).map(([d, r]) => [d, r.USD])), from: "ECB via Frankfurter" };
}

// How far a month's high reaches above its highest close, in log terms,
// during London hours only, as a share of the same measure over all 24 hours
// (weekdays). From a year of half-hour prices. The model uses it to turn a
// simulated 24-hour monthly high into an IB1T monthly high.
async function londonWick() {
  const candles = [];
  for (let s = Math.floor((Date.now() - 365 * DAY) / 1000); s < Date.now() / 1000;) {
    const j = await get(`https://www.bitstamp.net/api/v2/ohlc/btcgbp/?step=1800&limit=1000&start=${s}`);
    const rows = j?.data?.ohlc || [];
    if (!rows.length) break;
    for (const r of rows) candles.push({ t: +r.timestamp, h: +r.high, l: +r.low, c: +r.close });
    const last = +rows.at(-1).timestamp;
    if (last <= s) break;
    s = last + 1800;
  }
  const L = new Map(), D = new Map();
  const bump = (m, k, h, c) => { const x = m.get(k) || { h: 0, c: 0 }; x.h = Math.max(x.h, h); x.c = Math.max(x.c, c); m.set(k, x); };
  for (const s of londonSessions(candles)) bump(L, s.d.slice(0, 7), s.h, s.c);
  const day = new Map();
  for (const k of [...candles].sort((a, b) => a.t - b.t)) { const d = isoDay(k.t * 1000); const x = day.get(d) || { h: 0, c: 0 }; x.h = Math.max(x.h, k.h); x.c = k.c; day.set(d, x); }
  for (const [d, x] of day) { const wd = new Date(d + "T12:00:00Z").getUTCDay(); if (wd !== 0 && wd !== 6) bump(D, d.slice(0, 7), x.h, x.c); }
  const months = [...L.keys()].filter(k => D.has(k)).sort().slice(1, -1); // whole months only
  let a = 0, b = 0;
  for (const k of months) { a += Math.log(L.get(k).h / L.get(k).c); b += Math.log(D.get(k).h / D.get(k).c); }
  return { ratio: +(a / b).toFixed(3), months: months.length };
}

async function main() {
  let btc, from = "Bitstamp BTC/USD daily";
  try { btc = await bitstampDaily(); } catch (e) { console.warn("Bitstamp failed: " + e.message); }
  if (!btc || btc.size < 1000) { btc = await coinbaseDaily(); from = "Coinbase BTC-USD daily"; }
  const { fx, from: fxFrom } = await fxDaily();
  let wick = null;
  try { wick = await londonWick(); } catch (e) { console.warn("London-hours calibration skipped: " + e.message); }
  const rows = [];
  let lastFx = null;
  for (const d of [...btc.keys()].sort()) {
    if (fx.has(d)) lastFx = fx.get(d);
    const r = btc.get(d);
    if (!lastFx || !(r.c > 0)) continue;
    rows.push({ d, h: +r.h.toFixed(2), l: +r.l.toFixed(2), c: +r.c.toFixed(2), fx: lastFx });
  }
  const head = { about: "Bitcoin in US dollars (daily high, low, close, UTC days) and US dollars per pound (last published rate). Public data for the price model.", btcSource: from, fxSource: fxFrom, fetched: isoDay(Date.now()), londonWick: wick, first: rows[0].d, last: rows.at(-1).d };
  const body = JSON.stringify(head, null, 1).replace(/\n}$/, ',\n "rows": [\n' + rows.map(r => "  " + JSON.stringify(r)).join(",\n") + "\n ]\n}");
  await writeFile(OUT, body + "\n");
  console.log(`History: ${rows.length} days, ${head.first} to ${head.last}. ${from}; ${fxFrom}. London-hours wick ratio ${wick ? wick.ratio : "n/a"}.`);
}

main().catch(e => { console.error("History fetch failed:", e.message); process.exit(1); });
