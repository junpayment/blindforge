import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  changedTestIds, excludedByOwners, ownedBy, parseUpdatedTests, protectedNote, pruneOwners, readOwners, recordOwners, restoreTests, skipLines, splitExcluded, testBlocks,
} from "../bin/test-owners.mjs";

const file = (tests, { prefix = 'import { test, expect } from "@playwright/test";\n\n' } = {}) =>
  prefix + tests.map(([id, body]) => `test("${id} does something", async ({ page }) => {\n  ${body}\n});\n\n`).join("");

const old = file([["A1", "await expect(page).toHaveTitle('one');"], ["A2", "await expect(page).toHaveTitle('two');"], ["B1", "await page.goto('/');"]]);

test("testBlocks splits a file into its prefix and one block per test, losslessly", () => {
  const { prefix, blocks } = testBlocks(old);
  assert.equal(blocks.map((b) => b.id).join(","), "A1,A2,B1");
  assert.match(prefix, /^import/);
  assert.equal(prefix + blocks.map((b) => b.text).join(""), old);
  assert.deepEqual(testBlocks("export const helper = 1;\n").blocks, []);
});

test("testBlocks reads test.only / test.skip and other quotes", () => {
  const src = "test.skip('C1 x', () => {});\ntest(`C2 y`, () => {});\ntest.describe('not an id', () => {});\n";
  assert.deepEqual(testBlocks(src).blocks.map((b) => b.id), ["C1", "C2"]);
});

test("changedTestIds names the tests whose code changed, was added or removed", () => {
  const edited = old.replace("'two'", "'TWO'");
  assert.deepEqual(changedTestIds(old, edited), ["A2"]);
  const added = old + file([["B2", "await page.goto('/b');"]], { prefix: "" });
  assert.deepEqual(changedTestIds(old, added), ["B2"]);
  assert.deepEqual(changedTestIds(old, ""), ["A1", "A2", "B1"]);
  assert.deepEqual(changedTestIds("", old), ["A1", "A2", "B1"]);
  assert.deepEqual(changedTestIds(old, old), []);
});

test("changedTestIds attributes a change above the first test to no ID (the documented limitation)", () => {
  const helper = old.replace("import {", "const helper = () => 1;\nimport {");
  assert.deepEqual(changedTestIds(old, helper), []);
  assert.deepEqual(changedTestIds("export const a = 1;\n", "export const a = 2;\n"), []);
});

test("restoreTests puts protected blocks back and keeps the other changes", () => {
  const changed = old.replace("'one'", "'ONE'").replace("'two'", "'TWO'");
  const r = restoreTests(old, changed, ["A1"]);
  assert.deepEqual(r.restored, ["A1"]);
  assert.deepEqual(r.unrestorable, []);
  assert.deepEqual(changedTestIds(old, r.text), ["A2"]);
  assert.match(r.text, /'one'/);
  assert.match(r.text, /'TWO'/);
});

test("restoreTests leaves unprotected or unchanged tests alone and reports what it can't put back", () => {
  assert.equal(restoreTests(old, old, ["A1"]).text, old);
  assert.deepEqual(restoreTests(old, old, ["A1"]).restored, []);
  const removed = file([["A2", "await expect(page).toHaveTitle('two');"], ["B1", "await page.goto('/');"]]);
  const r = restoreTests(old, removed, ["A1"]);
  assert.deepEqual(r.restored, []);
  assert.deepEqual(r.unrestorable, ["A1"]);
  assert.equal(r.text, removed);
});

test("excludedByOwners keeps other open issues' tests, not our own or closed ones", () => {
  const owners = { A1: { issue: 7 }, A2: { issue: 7 }, B1: { issue: 9 }, C1: { issue: 3 } };
  const m = excludedByOwners(owners, { self: 9, openIssues: [7, 9] });
  assert.deepEqual([...m.entries()], [["A1", 7], ["A2", 7]]);
  // regress has no issue of its own: every open issue's tests are excluded
  assert.deepEqual([...excludedByOwners(owners, { openIssues: [7, 9] }).keys()], ["A1", "A2", "B1"]);
  // the issue that just merged counts as closed even while GitHub still shows it open
  assert.deepEqual([...excludedByOwners(owners, { openIssues: [7, 9], merged: 7 }).keys()], ["B1"]);
  assert.equal(excludedByOwners({}, { openIssues: [7] }).size, 0);
});

test("skipLines writes one line per issue", () => {
  const m = new Map([["A2", 7], ["B1", 9], ["A1", 7]]);
  assert.deepEqual(skipLines(m), [
    "skipping 2 test(s) changed for unmerged #7: A1, A2",
    "skipping 1 test(s) changed for unmerged #9: B1",
  ]);
  assert.deepEqual(skipLines(new Map()), []);
});

test("splitExcluded leaves the excluded tests out of what counts", () => {
  const summary = [{ id: "A1", status: "failed" }, { id: "B1", status: "passed" }, { id: "HARNESS", status: "failed" }];
  const { counted, skipped } = splitExcluded(summary, new Map([["A1", 7]]));
  assert.deepEqual(counted.map((x) => x.id), ["B1", "HARNESS"]);
  assert.deepEqual(skipped.map((x) => x.id), ["A1"]);
});

test("protectedNote names the tests and their issue, or is empty", () => {
  assert.equal(protectedNote(new Map()), "");
  const note = protectedNote(new Map([["A2", 7], ["A1", 7], ["B1", 9]]));
  assert.match(note, /Do not modify these tests/);
  assert.match(note, /A1, A2 \(#7\); B1 \(#9\)/);
});

test("the ledger records, overwrites with the latest issue, and prunes closed issues", () => {
  const stateDir = mkdtempSync(join(tmpdir(), "owners-"));
  try {
    assert.deepEqual(readOwners("app", { stateDir }), {});
    assert.deepEqual(recordOwners("app", 7, ["A2", "A1", "A1"], { stateDir, at: "t1" }), ["A1", "A2"]);
    recordOwners("app", 9, ["A2", "B1"], { stateDir, at: "t2" });
    assert.deepEqual(readOwners("app", { stateDir }), { A1: { issue: 7, at: "t1" }, A2: { issue: 9, at: "t2" }, B1: { issue: 9, at: "t2" } });
    assert.deepEqual(recordOwners("app", "regress", ["A1"], { stateDir }), []);
    assert.deepEqual(recordOwners("app", 7, [], { stateDir }), []);
    assert.equal(pruneOwners("app", [9], { stateDir }), 1);
    assert.deepEqual(Object.keys(readOwners("app", { stateDir })), ["A2", "B1"]);
    assert.equal(pruneOwners("app", [9], { stateDir }), 0);
    writeFileSync(join(stateDir, "app.test-owners.json"), "{ not json");
    assert.deepEqual(readOwners("app", { stateDir }), {});
    writeFileSync(join(stateDir, "app.test-owners.json"), JSON.stringify({ A1: { issue: "x" }, "bad id": { issue: 1 }, B2: { issue: 4 } }));
    assert.deepEqual(readOwners("app", { stateDir }), { B2: { issue: 4, at: null } });
    assert.match(readFileSync(join(stateDir, "app.test-owners.json"), "utf8"), /B2/);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("parseUpdatedTests reads IDs in any list form, drops own IDs and IDs without a test", () => {
  const text = "B2\nC3, D4\n- A1 (cards start collapsed)\nZ99\nnot-an-id b5\n";
  assert.deepEqual(parseUpdatedTests(text, { ownIds: ["A1"], knownIds: new Set(["A1", "B2", "C3", "D4"]) }), ["B2", "C3", "D4"]);
  assert.deepEqual(parseUpdatedTests("C10 C9 C9"), ["C9", "C10"]);
  assert.deepEqual(parseUpdatedTests(""), []);
  assert.deepEqual(parseUpdatedTests(undefined), []);
});

test("ownedBy lists the IDs the ledger records for one issue", () => {
  const owners = { A2: { issue: 7, at: null }, A10: { issue: 7, at: null }, B1: { issue: 9, at: null } };
  assert.deepEqual(ownedBy(owners, 7), ["A2", "A10"]);
  assert.deepEqual(ownedBy(owners, "9"), ["B1"]);
  assert.deepEqual(ownedBy(owners, 3), []);
  assert.deepEqual(ownedBy(owners, "regress"), []);
  assert.deepEqual(ownedBy(undefined, 7), []);
});
