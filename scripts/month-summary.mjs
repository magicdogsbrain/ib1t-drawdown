#!/usr/bin/env node
// Markdown summary of last month's public prices, for the monthly reminder
// issue. Holds no plan numbers: those stay in your browser.
//   node scripts/month-summary.mjs [--today YYYY-MM-DD]
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const E = require("../engine.js");
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const i = process.argv.indexOf("--today");
const today = i > 0 ? process.argv[i + 1] : new Date().toISOString().slice(0, 10);
const prices = JSON.parse(await readFile(join(ROOT, "data", "prices.json"), "utf8"));
const rows = E.cleanRows(prices.rows);
const ym = E.addMonths(today.slice(0, 7), -1);
const s = E.monthStats(rows, ym, null);
const out = [`Monthly decision day: ${E.niceDate(today)}.`, ""];
if (s) {
  out.push(`${E.ymName(ym)} for ${prices.symbol}: high ${E.fmt.px(s.high)} on ${E.niceDate(s.highDate)}, low ${E.fmt.px(s.low)}, close ${E.fmt.px(s.close)} on ${E.niceDate(s.last)} (${s.days} trading days).`);
  out.push("", "If you bought during the month, only the high after your purchase date counts. The dashboard works that out.");
} else out.push(`No prices for ${E.ymName(ym)} in the price file. Run the Update prices workflow, or enter the high and close by hand.`);
out.push("", "Open your dashboard to check fills, confirm the decision and place the new ticket. Your plan numbers stay in your browser and are not in this issue.");
console.log(out.join("\n"));
