import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  affectedIds, buildScopeIds, fullRegressDue, fullRegressEvery, holdoutTestIds, noteFullRegress, planRegressAfterMerge,
  preMergeFailures, preMergeFullRegress, readRegressCount, fullRunPassedOn, regressPlanNow, referencedNote, regressMode, regressWorkersArg, scoreWorkersArg, runFullRegressIfDue, scopeLabel,
  scoreReferenced,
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

test("a passing full run moves lastPassAt; a failing one and the merges after it keep it", () => {
  const stateDir = tmp();
  assert.equal(readRegressCount("p", { stateDir }).lastPassAt, null);
  noteFullRegress("p", { stateDir, at: "2026-01-01T00:00:00Z", passed: true });
  noteFullRegress("p", { stateDir, at: "2026-01-02T00:00:00Z" });
  planRegressAfterMerge({ name: "p", regressAfterMerge: "affected" }, { stateDir });
  assert.deepEqual(readRegressCount("p", { stateDir }), { mergesSinceFull: 1, lastFullAt: "2026-01-02T00:00:00Z", lastPassAt: "2026-01-01T00:00:00Z", lastPassShas: null });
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

// A spec that changes a row of an earlier spec, in a table, and builds on another
const changingSpec = [
  "| ID | Criterion |",
  "|---|---|",
  "| Q1 | the bar is 8px wide |",
  "| Q2 | the bar has a label |",
  "",
  "## Changes to earlier specs",
  "| Spec | Was | Now |",
  "|---|---|---|",
  "| 001 P4 | bar width ≥ 24px | 8px (Q1) |",
  "",
  "Builds on P7. HTTP2 and R9 are not tests.",
].join("\n");
const known = new Set(["P4", "P7", "P8", "Q1", "Q2"]);

test("buildScopeIds adds the referenced IDs by default, the same ones as affectedIds", () => {
  const r = buildScopeIds({ app: {}, ownIds: ["Q1", "Q2"], specText: changingSpec, knownIds: known });
  assert.deepEqual(r, { ...affectedIds({ ownIds: ["Q1", "Q2"], specText: changingSpec, knownIds: known }), updatedIds: [] });
  assert.deepEqual(r.referencedIds, ["P4", "P7"]);
  assert.deepEqual(r.ids, ["Q1", "Q2", "P4", "P7"]);
  assert.equal(scopeLabel({ file: "specs/002-bar.md", ...r }), "2 IDs of specs/002-bar.md + 2 referenced (P4, P7) + @golden");
});

test("scoreReferenced: false keeps only the spec's own IDs", () => {
  assert.equal(scoreReferenced({}), true);
  assert.equal(scoreReferenced(undefined), true);
  assert.equal(scoreReferenced({ scoreReferenced: false }), false);
  const r = buildScopeIds({ app: { scoreReferenced: false }, ownIds: ["Q1", "Q2", "Q1"], specText: changingSpec, knownIds: known });
  assert.deepEqual(r, { ownIds: ["Q1", "Q2"], referencedIds: [], updatedIds: [], ids: ["Q1", "Q2"] });
  assert.equal(scopeLabel({ file: "specs/002-bar.md", ...r }), "2 IDs of specs/002-bar.md + @golden");
});

test("referencedNote tells the writer which earlier tests it may update, or nothing", () => {
  assert.equal(referencedNote([]), "");
  const note = referencedNote(["P4", "P7"]);
  assert.match(note, /P4, P7/);
  assert.match(note, /explicitly changes/);
});

test("buildScopeIds adds the tests of other specs changed for this issue, once, after own and referenced", () => {
  const knownIds = new Set(["A1", "B2", "C3", "D4"]);
  const r = buildScopeIds({ app: {}, ownIds: ["E1"], specText: "replaces B2", knownIds, updatedIds: ["D4", "B2", "E1", "C3", "D4"] });
  assert.deepEqual(r.referencedIds, ["B2"]);
  assert.deepEqual(r.updatedIds, ["C3", "D4"]);
  assert.deepEqual(r.ids, ["E1", "B2", "C3", "D4"]);
  // Scored even with scoreReferenced off: they expect this issue's behaviour
  const off = buildScopeIds({ app: { scoreReferenced: false }, ownIds: ["E1"], specText: "replaces B2", knownIds, updatedIds: ["C3"] });
  assert.deepEqual(off.ids, ["E1", "C3"]);
  assert.deepEqual(buildScopeIds({ app: {}, ownIds: ["E1"] }).updatedIds, []);
});

test("scopeLabel names the updated tests", () => {
  assert.equal(scopeLabel({ file: "specs/005-x.md", ownIds: ["E1"], referencedIds: [], updatedIds: ["C3", "D4"] }),
    "1 IDs of specs/005-x.md + 2 updated for this issue (C3, D4) + @golden");
  assert.equal(scopeLabel({ file: "specs/005-x.md", ownIds: ["E1"], referencedIds: ["B2"] }), "1 IDs of specs/005-x.md + 1 referenced (B2) + @golden");
});

test("preMergeFullRegress is off by default and with holdoutScope all", () => {
  assert.equal(preMergeFullRegress({}), false);
  assert.equal(preMergeFullRegress({ preMergeFullRegress: "yes" }), false);
  assert.equal(preMergeFullRegress({ preMergeFullRegress: true }), true);
  assert.equal(preMergeFullRegress({ preMergeFullRegress: true, holdoutScope: "all" }), false);
});

test("preMergeFailures counts failures that aren't excluded and names those outside the scored set", () => {
  const summary = [
    { id: "E1", status: "passed" }, { id: "A1", status: "failed" }, { id: "A10", status: "timedOut" },
    { id: "A2", status: "failed" }, { id: "B1", status: "failed" }, { id: "E2", status: "failed" }, { id: "A1", status: "failed" },
  ];
  const r = preMergeFailures({ summary, scopeIds: ["E1", "E2"], excluded: new Map([["B1", 7]]) });
  assert.deepEqual(r.failing, ["A1", "A2", "A10", "E2"]);
  assert.deepEqual(r.outside, ["A1", "A2", "A10"]);
  assert.deepEqual(preMergeFailures({ summary: [{ id: "A1", status: "passed" }] }), { failing: [], outside: [] });
});

test("fullRunPassedOn: true only for the commits of the last full run that passed", () => {
  const stateDir = mkdtempSync(join(tmpdir(), "regress-count-"));
  try {
    const shas = { app: "a1", holdout: "h1" };
    assert.equal(fullRunPassedOn("s", shas, { stateDir }), false);
    noteFullRegress("s", { stateDir, passed: true, shas });
    assert.equal(fullRunPassedOn("s", shas, { stateDir }), true);
    assert.equal(fullRunPassedOn("s", { app: "a2", holdout: "h1" }, { stateDir }), false);
    assert.equal(fullRunPassedOn("s", { app: "a1", holdout: "h2" }, { stateDir }), false);
    assert.equal(fullRunPassedOn("s", null, { stateDir }), false);
    // A failing full run keeps the last pass's commits; a pass without commits clears them
    noteFullRegress("s", { stateDir, passed: false, shas: { app: "a3", holdout: "h3" } });
    assert.equal(fullRunPassedOn("s", shas, { stateDir }), true);
    noteFullRegress("s", { stateDir, passed: true });
    assert.equal(fullRunPassedOn("s", shas, { stateDir }), false);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("regressPlanNow: a due full run is put off while other builds or runs work; queues alone don't count", () => {
  assert.deepEqual(regressPlanNow("full", []), { plan: "full", putOff: false });
  assert.deepEqual(regressPlanNow("full", [{ command: "queue", pid: 1 }]), { plan: "full", putOff: false });
  assert.deepEqual(regressPlanNow("full", [{ command: "build", pid: 2, target: "7" }]), { plan: "affected", putOff: true });
  assert.deepEqual(regressPlanNow("affected", [{ command: "build", pid: 2 }]), { plan: "affected", putOff: false });
  assert.deepEqual(regressPlanNow(null, [{ command: "build", pid: 2 }]), { plan: null, putOff: false });
});

test("scoreWorkersArg: like regressWorkers, from scoreWorkers", () => {
  assert.equal(scoreWorkersArg({ scoreWorkers: 3 }), "--workers=3");
  assert.equal(scoreWorkersArg({ scoreWorkers: "50%" }), "--workers=50%");
  assert.equal(scoreWorkersArg({ scoreWorkers: 0 }), "");
  assert.equal(scoreWorkersArg({ regressWorkers: 4 }), "");
  assert.equal(scoreWorkersArg(undefined), "");
});
