// Price feed helpers. Public market data only.
import test from "node:test";
import assert from "node:assert/strict";
import { londonCutoff, finishedOnly } from "../scripts/fetch-prices.mjs";

test("today's London session is kept only after the close", () => {
  const rows = [{ d: "2027-03-09" }, { d: "2027-03-10" }];
  const morning = londonCutoff(Date.parse("2027-03-10T08:35:00Z")); // 08:35 in London (GMT)
  assert.deepEqual(morning, { today: "2027-03-10", closed: false });
  assert.deepEqual(finishedOnly(rows, morning).map(r => r.d), ["2027-03-09"]);
  const evening = londonCutoff(Date.parse("2027-03-10T17:20:00Z"));
  assert.equal(evening.closed, true);
  assert.equal(finishedOnly(rows, evening).length, 2);
  // Summer time: 16:00 UTC is 17:00 in London, after the close.
  assert.equal(londonCutoff(Date.parse("2027-06-10T16:00:00Z")).closed, true);
  assert.equal(londonCutoff(Date.parse("2027-06-10T15:00:00Z")).closed, false);
});
