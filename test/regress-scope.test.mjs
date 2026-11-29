import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  affectedIds, fullRegressDue, fullRegressEvery, holdoutTestIds, noteFullRegress, planRegressAfterMerge,
  readRegressCount, regressMode, regressWorkersArg, runFullRegressIfDue,
} from "../bin/regress-scope.mjs";

const tmp = () => mkdtempSync(join(tmpdir(), "regress-scope-"));

test("regressMode keeps true as full", () => {
  assert.equal(regressMode({ regressAfterMerge: true }), "full");
  assert.equal(regressMode({ regressAfterMerge: "full" }), "full");
  assert.equal(regressMode({ regressAfterMerge: "affected" }), "affected");
  assert.equal(regressMode({ regressAfterMerge: false }), null);
  assert.equal(regressMode({}), null);
});

test("fullRegressEvery defaults to 5", () => {
  assert.equal(fullRegressEvery({}), 5);
  assert.equal(fullRegressEvery({ fullRegressEvery: 3 }), 3);
  assert.equal(fullRegressEvery({ fullRegressEvery: 0 }), 0);
  assert.equal(fullRegressEvery({ fullRegressEvery: -1 }), 5);
});

test("regressWorkersArg", () => {
  assert.equal(regressWorkersArg({}), "");
  assert.equal(regressWorkersArg({ regressWorkers: 4 }), "--workers=4");
  assert.equal(regressWorkersArg({ regressWorkers: "50%" }), "--workers=50%");
  assert.equal(regressWorkersArg({ regressWorkers: 0 }), "");
  assert.equal(regressWorkersArg({ regressWorkers: "4; rm -rf /" }), "");
});

test("affected mode runs full every Nth merge, and a full run resets the count", () => {
  const stateDir = tmp();
  const app = { name: "a", regressAfterMerge: "affected", fullRegressEvery: 3 };
  assert.equal(fullRegressDue(app, { stateDir }), false);
  assert.deepEqual([1, 2, 3].map(() => planRegressAfterMerge(app, { stateDir })), ["affected", "affected", "full"]);
  assert.equal(readRegressCount("a", { stateDir }).mergesSinceFull, 3);
  noteFullRegress("a", { stateDir });
  assert.equal(fullRegressDue(app, { stateDir }), false);
  assert.equal(planRegressAfterMerge(app, { stateDir }), "affected");
  assert.equal(fullRegressDue(app, { stateDir }), true);
});

test("full mode and off", () => {
  const stateDir = tmp();
  assert.equal(planRegressAfterMerge({ name: "b", regressAfterMerge: true }, { stateDir }), "full");
  assert.equal(planRegressAfterMerge({ name: "c" }, { stateDir }), null);
  assert.equal(fullRegressDue({ name: "c" }, { stateDir }), false);
});

test("fullRegressEvery 0 never goes full by count", () => {
  const stateDir = tmp();
  const app = { name: "d", regressAfterMerge: "affected", fullRegressEvery: 0 };
  for (let i = 0; i < 10; i++) assert.equal(planRegressAfterMerge(app, { stateDir }), "affected");
});

test("runFullRegressIfDue", async () => {
  const stateDir = tmp();
  const app = { name: "e", regressAfterMerge: "affected" };
  const calls = [];
  const run = async (name) => { calls.push(name); noteFullRegress(name, { stateDir }); return 0; };
  assert.equal(await runFullRegressIfDue(app, run, { stateDir }), null);
  planRegressAfterMerge(app, { stateDir });
  assert.equal(await runFullRegressIfDue(app, run, { stateDir }), 0);
  assert.deepEqual(calls, ["e"]);
  assert.equal(await runFullRegressIfDue(app, run, { stateDir }), null);
});

test("affectedIds adds only referenced IDs that are holdout tests", () => {
  const spec = "| X10 | new |\n| X11 | new |\nReplaces X3 and builds on Y2. HTTP2 and Z9 are not tests. X10 again.";
  const r = affectedIds({ ownIds: ["X10", "X11"], specText: spec, knownIds: new Set(["X3", "X10", "X11", "Y2", "W1"]) });
  assert.deepEqual(r.ownIds, ["X10", "X11"]);
  assert.deepEqual(r.referencedIds, ["X3", "Y2"]);
  assert.deepEqual(r.ids, ["X10", "X11", "X3", "Y2"]);
});

test("holdoutTestIds reads test titles", () => {
  const dir = tmp();
  mkdirSync(join(dir, "tests", "sub"), { recursive: true });
  mkdirSync(join(dir, "tests", "node_modules"), { recursive: true });
  writeFileSync(join(dir, "tests", "001-a.spec.ts"), `test("A1 does x", () => {});\ntest.skip('A2 y', () => {});`);
  writeFileSync(join(dir, "tests", "sub", "002-b.spec.ts"), "test(`B1 z @golden`, () => {});");
  writeFileSync(join(dir, "tests", "node_modules", "x.js"), `test("N1 no", () => {});`);
  assert.deepEqual([...holdoutTestIds(dir)].sort(), ["A1", "A2", "B1"]);
});
