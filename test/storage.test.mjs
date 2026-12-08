// Storage tests: plain and encrypted saves, backups, imports.
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { webcrypto } from "node:crypto";

const require = createRequire(import.meta.url);
const Store = require("../storage.js");

function memory() {
  const m = new Map();
  return { getItem: k => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: k => m.delete(k), raw: m };
}
const STATE = { config: { monthlyAmount: 1000 }, months: { "2027-01": { high: 4.2 } } };

test("plain save and load", async () => {
  const s = Store.create({ backend: memory(), crypto: webcrypto });
  assert.equal(s.load().status, "empty");
  await s.save(STATE);
  assert.deepEqual(s.load(), { status: "plain", state: STATE });
});

test("passphrase encrypts at rest; the right passphrase unlocks, a wrong one does not", async () => {
  const be = memory();
  const s = Store.create({ backend: be, crypto: webcrypto });
  await s.setPassphrase("correct horse", STATE);
  const raw = be.getItem(s.KEY);
  assert.ok(!raw.includes("monthlyAmount"), "no plain numbers at rest");
  const s2 = Store.create({ backend: be, crypto: webcrypto });
  assert.equal(s2.load().status, "locked");
  await assert.rejects(s2.unlock("wrong pass"));
  assert.deepEqual(await s2.unlock("correct horse"), STATE);
  await s2.save({ ...STATE, extra: 1 });
  s2.lock();
  assert.equal((await s2.unlock("correct horse")).extra, 1);
  await s2.removePassphrase(STATE);
  assert.equal(s2.load().status, "plain");
});

test("short passphrases are refused", async () => {
  const s = Store.create({ backend: memory(), crypto: webcrypto });
  await assert.rejects(s.setPassphrase("short", STATE));
});

test("backup files round-trip, plain and encrypted", async () => {
  const s = Store.create({ backend: memory(), crypto: webcrypto });
  const plain = s.readImport(await s.exportText(STATE));
  assert.equal(plain.kind, "backup"); assert.deepEqual(plain.state, STATE);
  const locked = s.readImport(await s.exportText(STATE, "a long passphrase"));
  assert.equal(locked.kind, "backup-locked");
  assert.deepEqual(await s.openImport(locked.enc, "a long passphrase"), STATE);
  await assert.rejects(s.openImport(locked.enc, "nope nope nope"));
});

test("imports accept a config.json and refuse other files", () => {
  const s = Store.create({ backend: memory(), crypto: webcrypto });
  assert.equal(s.readImport(JSON.stringify({ monthlyAmount: 1, entryPrice: 2 })).kind, "config");
  assert.throws(() => s.readImport("not json"));
  assert.throws(() => s.readImport(JSON.stringify({ hello: 1 })));
});

test("wipe removes everything this app stored", async () => {
  const be = memory();
  const s = Store.create({ backend: be, crypto: webcrypto });
  await s.save(STATE); s.savePrices({ rows: [] }); s.savePrefs({ theme: "dark" });
  s.wipe();
  assert.equal(be.raw.size, 0);
});
