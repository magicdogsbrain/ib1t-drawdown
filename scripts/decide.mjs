#!/usr/bin/env node
// Replay every finished month and write the latest decision as Markdown.
//
// Your numbers come from files that git ignores:
//   config.json      plan settings          (copy config.example.json)
//   overrides.json   real fills and balances by month (optional)
// or from a backup saved by the dashboard:
//   --backup ib1t-backup-2027-01-01.json   (an unencrypted backup)
//
//   node scripts/decide.mjs
//   node scripts/decide.mjs --today 2027-03-01 --config what-if.json --out what-if.md
//   node scripts/decide.mjs --backup ~/Downloads/ib1t-backup.json --stdout
//
// The output holds personal numbers. DECISION.md and what-if*.md are gitignored.

import { readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const E = require("../engine.js");
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const { fmt } = E;

function arg(name, def) { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : def; }
async function readJSON(p, fallback) {
  try { return JSON.parse(await readFile(p, "utf8")); }
  catch (e) { if (fallback !== undefined && e.code === "ENOENT") return fallback; throw new Error(`Cannot read ${p}: ${e.message}`); }
}

export function render(cfg, res, rows, today) {
  const st = res.st, r = res.recs.at(-1) ?? null, T = cfg.ticker, C = cfg.cashName;
  const lastClose = r?.close > 0 ? r.close : rows.at(-1)?.c ?? cfg.p0;
  const ref = { p: lastClose };
  const out = [];
  const line = l => `- ${l.level === "bad" ? "**Short:** " : l.level === "warn" ? "**Note:** " : ""}${l.text}`;
  out.push(`# ${T} drawdown decision`, "");
  out.push(`Worked out for ${E.niceDate(today)}. A calculator for your own rules. It gives no advice and places no orders.`, "");
  if (!cfg.entryDate) {
    out.push("Not bought yet. Set `entryDate` in config.json on the day you buy.", "");
    out.push(`At ${fmt.px(cfg.p0)} the ${cfg.n1}-rung ladder needs ${fmt.int(cfg.shares0)} shares (${fmt.gbp(cfg.shares0 * cfg.p0)}). ${C} start ${fmt.gbp(cfg.csh0)}.`, "");
  }
  const s = E.status(cfg, st);
  out.push(`**Status:** ${s.text}. ${st.m} of ${E.total(cfg)} payments worked out, ${fmt.gbp0(st.paid)} paid.`, "");
  if (res.pending) out.push(`**Waiting:** ${E.monthName(cfg, res.pending)} has finished but has no prices yet. Run \`node scripts/fetch-prices.mjs\` or add its high and close to overrides.json.`, "");
  const prov = (res.items || []).filter(it => it.provisional && !it.confirmed);
  if (prov.length) out.push(`**Provisional:** ${prov.map(it => E.ymName(it.key)).join(", ")} uses prices fetched before the month ended. Refetch prices to make it final.`, "");

  out.push(`## 1. Monthly action${r ? ` for ${E.decisionDate(cfg, r.k)}` : ""}`, "");
  if (r) {
    out.push(`Judged ${E.monthName(cfg, r.k)}: high ${fmt.px(r.high)}, close ${fmt.px(r.close)}.`, "");
    E.actionLines(cfg, r).forEach(l => out.push(line(l)));
  } else out.push(`- No month judged yet.${cfg.entryDate ? ` The first decision is due ${E.decisionDate(cfg, 1)}.` : ""}`);
  out.push("", "## 2. Pot state", "");
  E.stateLines(cfg, st, r, ref).forEach(l => out.push(line(l)));
  out.push("", "## 3. Order ticket", "");
  if (res.ladder.length) {
    out.push("Cancel any other " + T + " sell orders first, then place these.", "", "| Rung | For | Limit | Shares | Raises |", "|---|---|---:|---:|---:|");
    res.ladder.forEach((o, i) => out.push(`| ${i + 1} | ${o.sweep ? "all left" : E.monthShort(cfg, o.tranche)}${o.stacked ? " (stacked)" : ""} | ${fmt.px(o.price)} | ${fmt.int(o.shares)} | ${fmt.gbp(o.value)} |`));
    out.push("", "```", E.ticketText(cfg, st.m + 1, res.ladder), "```");
  } else out.push(res.done ? "The plan is complete." : `No ${T} orders to place.`);

  if (!res.done) {
    out.push("", "## Outlook", "");
    for (const g of [cfg.g, 0]) {
      const f = E.forecast(cfg, st, ref.p, g);
      out.push(`- If ${T} ${g ? `rises ${g}% a month` : "stays flat"} from ${fmt.px(ref.p)}: pays ${f.funded} of the ${f.left} payments left${f.funded === f.left ? `, about ${fmt.gbp0(f.spare)} spare` : ""}. Level amount the pot supports: ${fmt.gbp0(E.supportable(cfg, st, ref.p, g))} a month.`);
    }
    out.push("- These lines assume selling at market each month.");
  }
  if (res.recs.length) {
    out.push("", "## History", "", `| Decision | High | Close | Result | ${T} sold | ${C} after | ${T} after |`, "|---|---:|---:|---|---:|---:|---:|");
    for (const x of res.recs) {
      const sold = x.sold.reduce((a, b) => a + b.shares, x.mktShares);
      out.push(`| ${E.decisionShort(cfg, x.k)} | ${x.high > 0 ? x.high.toFixed(4) : ""} | ${x.close > 0 ? x.close.toFixed(4) : ""} | ${E.KIND[x.kind]}${x.mktShares ? " + market sale" : ""}${x.shortfall > 0.005 ? " (short)" : ""} | ${fmt.int(sold)} | ${fmt.gbp0(x.after.csh)} | ${fmt.int(x.after.shares)} |`);
    }
  }
  return out.join("\n") + "\n";
}

async function main() {
  const today = arg("--today", new Date().toISOString().slice(0, 10));
  if (!E.isYMD(today)) throw new Error("--today must be YYYY-MM-DD");
  let config, saved;
  const backup = arg("--backup");
  if (backup) {
    const b = await readJSON(resolve(backup));
    if (b.enc) throw new Error("That backup is encrypted. Save an unencrypted backup from the dashboard to use it here.");
    const state = b.state || b;
    config = state.config; saved = state.months || {};
  } else {
    config = await readJSON(resolve(arg("--config", join(ROOT, "config.json"))));
    saved = await readJSON(resolve(arg("--overrides", join(ROOT, "overrides.json"))), {});
  }
  delete saved._readme;
  const problems = E.configProblems(E.cleanConfig(config));
  if (problems.length) throw new Error("Config: " + problems.join(" "));
  const cfg = E.fromConfig(config);
  const prices = await readJSON(join(ROOT, "data", "prices.json"), { rows: [] });
  prices.rows = E.cleanRows(prices.rows);
  const res = E.replay(cfg, saved, prices, today);
  const md = render(cfg, res, prices.rows, today);
  if (process.argv.includes("--stdout")) { process.stdout.write(md); return; }
  const outPath = resolve(arg("--out", join(ROOT, "DECISION.md")));
  await writeFile(outPath, md);
  console.log(`Wrote ${outPath}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(e => { console.error(e.message); process.exit(1); });
}
