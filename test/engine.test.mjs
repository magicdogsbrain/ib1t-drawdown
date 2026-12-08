// Rule tests. Neutral example numbers only: real plan numbers belong in a
// gitignored *.local.test.mjs file.
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";

const require = createRequire(import.meta.url);
const E = require("../engine.js");

const BASE = { monthlyAmount: 1000, entryPrice: 4, entryDate: "2027-01-10", monthlyGrowthPct: 3, cashYieldPct: 0, phase1Months: 24, phase2Months: 6, rungs: 5, cashStart: 6000, cashCap: 6000 };
const cfgOf = (o = {}) => E.fromConfig({ ...BASE, ...o });
const near = (a, b, eps = 0.01) => assert.ok(Math.abs(a - b) <= eps, `${a} != ${b}`);

test("ladder prices step up and round to 4 decimals; shares round up", () => {
  const cfg = cfgOf();
  assert.equal(E.glide(cfg, 1), 4.12);
  assert.equal(E.glide(cfg, 2), 4.2436);
  const l = E.ladder(cfg, E.init(cfg), 1);
  assert.equal(l.length, 5);
  for (const o of l) { assert.ok(o.value >= 1000, "each rung raises at least its amount"); assert.ok((o.shares - 1) * o.price < 1000); }
  assert.equal(l[0].shares, 243); // 1000 / 4.12 = 242.7
});

test("sizing: shares for every rung, and CSH2 sized for phase 2", () => {
  const cfg = E.fromConfig({ ...BASE, cashStart: null, cashCap: null, cashYieldPct: 0 });
  assert.equal(cfg.shares0, E.sharesForPlan(cfg));
  assert.equal(cfg.csh0, 6000); // 6 payments, no interest
  assert.equal(cfg.cap, 6000);
  const withInterest = E.fromConfig({ ...BASE, cashStart: null, cashYieldPct: 4 });
  assert.ok(withInterest.csh0 < 6000 && withInterest.csh0 > 5850);
});

test("rule 1: rung 1 fills, withdraw from proceeds, excess to CSH2", () => {
  const cfg = cfgOf();
  const { st, rec } = E.step(cfg, E.init(cfg), { high: 4.2, close: 4.1 });
  assert.equal(rec.kind, "fill");
  near(rec.fromIB, 1000); near(rec.sweepIn, rec.proceeds - 1000);
  assert.equal(rec.fromCSH, 0);
  assert.equal(st.next, 2); assert.equal(st.owed, 0);
  assert.equal(st.shares, cfg.shares0 - 243);
});

test("rule 2: no fill, CSH2 pays and the missed amount stacks on the next rung", () => {
  const cfg = cfgOf();
  const a = E.step(cfg, E.init(cfg), { high: 4.1, close: 4.0 });
  assert.equal(a.rec.kind, "miss");
  near(a.rec.fromCSH, 1000); near(a.st.csh, 5000);
  assert.equal(a.st.shares, cfg.shares0, "IB1T untouched");
  near(a.st.owed, 1000); assert.equal(a.st.next, 2);
  const l = E.ladder(cfg, a.st, 2);
  assert.equal(l[0].tranche, 2); near(l[0].amount, 2000); assert.ok(l[0].stacked);
  // The stacked rung fills: owed clears, proceeds refill the buffer.
  const b = E.step(cfg, a.st, { high: 4.33, close: 4.3 });
  assert.equal(b.rec.kind, "stackfill");
  assert.equal(b.st.owed, 0); near(b.rec.fromIB, 1000); assert.ok(b.rec.sweepIn >= 1000);
});

test("rule 3: several rungs fill, later months are prepaid, not misses", () => {
  const cfg = cfgOf();
  const a = E.step(cfg, E.init(cfg), { high: 4.5, close: 4.4 }); // rungs 1 to 3 (4.12, 4.2436, 4.3709; rung 4 is 4.5020)
  assert.equal(a.rec.kind, "multi"); assert.equal(a.rec.fills, 3);
  assert.equal(a.st.next, 4);
  assert.ok(a.rec.sweepIn > 2000);
  const b = E.step(cfg, a.st, { high: 4.0, close: 4.0 });
  assert.equal(b.rec.kind, "prepaid");
  assert.equal(b.st.owed, 0); assert.equal(b.st.next, 4);
});

test("rule 4: buffer empty, sell IB1T at market; ladder and stack unchanged", () => {
  const cfg = cfgOf({ cashStart: 500 });
  const a = E.step(cfg, E.init(cfg), { high: 4.0, close: 3.5 });
  assert.equal(a.rec.kind, "miss");
  near(a.rec.fromCSH, 500); near(a.rec.fromMkt, 500);
  assert.equal(a.rec.mktShares, Math.ceil(500 / 3.5));
  assert.equal(a.rec.shortfall, 0);
  assert.equal(a.st.next, 2); near(a.st.owed, 500);
});

test("rule 5: IB1T left after the ladder ends follows the ladder up as one order", () => {
  const cfg = cfgOf({ phase1Months: 2, phase2Months: 2, sharesHeld: 2000 });
  let st = E.init(cfg);
  st = E.step(cfg, st, { high: 4.2, close: 4.1 }).st;
  st = E.step(cfg, st, { high: 4.33, close: 4.3 }).st;
  const l = E.ladder(cfg, st, 3);
  assert.equal(l.length, 1); assert.ok(l[0].sweep);
  assert.equal(l[0].shares, st.shares); assert.equal(l[0].price, E.glide(cfg, 3));
});

test("rule 6: phase 2 pays from CSH2 and needs no prices once IB1T is sold", () => {
  const cfg = cfgOf({ phase1Months: 1, phase2Months: 2, sharesHeld: 241 });
  const res = E.run(cfg, [{ high: 4.2, close: 4.1 }, null, null]);
  assert.equal(res.recs.length, 3);
  assert.equal(res.recs[1].kind, "phase2"); near(res.recs[1].fromCSH, 1000);
  assert.ok(res.done);
});

test("shortfall when the whole pot is gone", () => {
  const cfg = cfgOf({ cashStart: 0, sharesHeld: 0 });
  const { st, rec } = E.step(cfg, E.init(cfg), { high: 5, close: 5 });
  near(rec.shortfall, 1000); near(st.short, 1000); assert.equal(E.status(cfg, st).level, "bad");
});

test("fills set by hand override the high", () => {
  const cfg = cfgOf();
  const r = E.step(cfg, E.init(cfg), { high: 4.5, close: 4.4, fills: 1 }).rec;
  assert.equal(r.fills, 1); assert.equal(r.auto, 3); assert.ok(r.overridden);
});

test("first month: only the high after the purchase date counts", () => {
  const cfg = cfgOf({ entryDate: "2027-01-10" });
  const prices = { fetched: "2027-02-02", rows: E.cleanRows([
    { d: "2027-01-05", h: 4.9, l: 4.5, c: 4.6 }, // before purchase, ignored for the high
    { d: "2027-01-10", h: 4.8, l: 4.0, c: 4.0 }, // purchase day, ignored for the high
    { d: "2027-01-20", h: 4.1, l: 3.9, c: 4.0 },
    { d: "2027-01-29", h: 4.05, l: 3.95, c: 4.02 }] ) };
  const items = E.buildItems(cfg, {}, prices, "2027-02-01");
  assert.equal(items.length, 1);
  assert.equal(items[0].input.high, 4.1); assert.equal(items[0].input.close, 4.02);
  assert.equal(items[0].provisional, false);
  const res = E.replay(cfg, {}, prices, "2027-02-01");
  assert.equal(res.recs[0].kind, "miss");
});

test("unfinished months are not judged; saved months beat the feed; feed fetched early is provisional", () => {
  const cfg = cfgOf({ entryDate: "2027-01-10" });
  const prices = { fetched: "2027-01-31", rows: E.cleanRows([{ d: "2027-01-29", h: 4.0, l: 3.9, c: 3.95 }]) };
  assert.equal(E.buildItems(cfg, {}, prices, "2027-01-31").length, 0);
  const it = E.buildItems(cfg, {}, prices, "2027-02-01")[0];
  assert.ok(it.provisional);
  const saved = { "2027-01": { high: 4.2, close: 4.1, csh: 7990, confirmedAt: "2027-02-01T09:00:00Z" } };
  const it2 = E.buildItems(cfg, saved, prices, "2027-02-01")[0];
  assert.equal(it2.source, "confirmed"); assert.equal(it2.input.high, 4.2); assert.equal(it2.input.csh, 7990);
  const res = E.replay(cfg, saved, prices, "2027-02-01");
  assert.equal(res.recs[0].kind, "fill"); assert.ok(res.recs[0].cshActual);
});

test("a finished month with no prices stops the replay while IB1T is held", () => {
  const cfg = cfgOf({ entryDate: "2027-01-10" });
  const res = E.replay(cfg, { "2027-01": { csh: 8000 } }, { rows: [], fetched: "2027-02-01" }, "2027-02-15");
  assert.equal(res.recs.length, 0); assert.equal(res.pending, 1);
});

test("nothing is judged before the entry date is set", () => {
  const cfg = cfgOf({ entryDate: null });
  assert.equal(E.buildItems(cfg, {}, { rows: [] }, "2030-01-01").length, 0);
});

test("supportable amount is the most the pot can pay level", () => {
  const cfg = cfgOf();
  const st = E.init(cfg);
  const s = E.supportable(cfg, st, 3, 0);
  assert.equal(E.forecast(cfg, st, 3, 0, s).funded, 30);
  assert.ok(E.forecast(cfg, st, 3, 0, s + 20).funded < 30);
});

test("rules simulation on a steady path at the ladder step pays every month", () => {
  const cfg = cfgOf();
  const sim = E.simulate(cfg, E.init(cfg), 4, 3, 0.5);
  assert.equal(sim.left, 30); assert.equal(sim.paidFull, 30); assert.equal(sim.misses, 0);
});

test("month in progress flags touched rungs", () => {
  const cfg = cfgOf();
  const rows = E.cleanRows([{ d: "2027-01-20", h: 4.2, l: 4, c: 4.1 }]);
  const m = E.monthSoFar(cfg, E.init(cfg), rows, "2027-01-21");
  assert.equal(m.touched.length, 1); assert.equal(m.finished, false);
});

test("config cleaning drops unknown fields and bad values", () => {
  const c = E.cleanConfig({ monthlyAmount: "1000", entryPrice: -1, hack: "<script>", entryDate: "2027-13-01", rungs: 6.4 });
  assert.equal(c.monthlyAmount, 1000); assert.equal(c.entryPrice, null);
  assert.equal(c.entryDate, null); assert.equal(c.rungs, 6); assert.ok(!("hack" in c));
});

test("committed examples hold only known fields", () => {
  const ex = JSON.parse(readFileSync(new URL("../config.example.json", import.meta.url)));
  for (const k of Object.keys(ex)) if (k !== "_readme") assert.ok(k in E.CONFIG_FIELDS, k);
  assert.deepEqual(E.configProblems(E.cleanConfig(ex)), []);
});

test("month labels work before the purchase date is set", () => {
  const cfg = cfgOf({ entryDate: null });
  assert.equal(E.monthShort(cfg, 3), "Month 3");
  assert.match(E.ticketText(cfg, 1, E.ladder(cfg, E.init(cfg), 1)), /for Month 1/);
});
