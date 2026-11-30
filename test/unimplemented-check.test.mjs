import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  changedTestIds, diffFiles, mergeResults, planUnimplementedCheck, splitTests, unimplementedCheckArgs,
} from "../bin/unimplemented-check.mjs";

const file = (tests, { head = 'import { test, expect } from "@playwright/test";\n\n' } = {}) =>
  head + tests.map(([id, body]) => `test("${id} does a thing", async ({ page }) => {\n  ${body}\n});\n\n`).join("");

const IDS = ["B1", "B2", "B3", "B4"];

test("unimplementedCheckArgs: default 4 workers, keeps no retries and the short timeout", () => {
  assert.equal(unimplementedCheckArgs({}), "--retries=0 --timeout=10000 --workers=4");
  assert.equal(unimplementedCheckArgs(undefined), "--retries=0 --timeout=10000 --workers=4");
  assert.equal(unimplementedCheckArgs({ unimplementedCheckWorkers: 6 }), "--retries=0 --timeout=10000 --workers=6");
  assert.equal(unimplementedCheckArgs({ unimplementedCheckWorkers: " 50% " }), "--retries=0 --timeout=10000 --workers=50%");
  for (const bad of [0, -1, 1.5, "0", "0%", "many", null]) {
    assert.equal(unimplementedCheckArgs({ unimplementedCheckWorkers: bad }), "--retries=0 --timeout=10000 --workers=4", String(bad));
  }
});

test("splitTests: one segment per ID, preamble before the first test, hooks marked", () => {
  const src = file([["B1", "await page.goto('/')"], ["B2", "test.beforeEach(async () => {});"]]);
  const { preamble, tests, shared } = splitTests(src);
  assert.match(preamble, /^import/);
  assert.deepEqual([...tests.keys()], ["B1", "B2"]);
  assert.deepEqual([...shared], ["B2"]);
  assert.equal(splitTests("").tests.size, 0);
});

test("changedTestIds: only the tests whose body changed or that were added", () => {
  const before = file([["B1", "a()"], ["B2", "b()"]]);
  const after = file([["B1", "a()"], ["B2", "b2()"], ["B3", "c()"]]);
  assert.deepEqual(changedTestIds([{ path: "tests/x.spec.ts", before, after }], IDS), { all: false, ids: ["B2", "B3"], notes: [] });
});

test("changedTestIds: a new file counts all its tests; a deleted test is not re-run if it's not wanted", () => {
  const added = changedTestIds([{ path: "tests/new.spec.ts", before: null, after: file([["B4", "d()"]]) }], IDS);
  assert.deepEqual(added.ids, ["B4"]);
  const removed = changedTestIds([{ path: "tests/x.spec.ts", before: file([["B1", "a()"], ["Z9", "z()"]]), after: file([["B1", "a()"]]) }], IDS);
  assert.deepEqual(removed.ids, []);
});

test("changedTestIds: a changed preamble or hook re-runs every test in that file only", () => {
  const before = file([["B1", "a()"], ["B2", "b()"]]);
  const after = file([["B1", "a()"], ["B2", "b()"]], { head: 'import { test } from "@playwright/test";\nconst user = "x";\n\n' });
  const r = changedTestIds([{ path: "tests/x.spec.ts", before, after }, { path: "tests/y.spec.ts", before: file([["B3", "c()"]]), after: file([["B3", "c()"]]) }], IDS);
  assert.equal(r.all, false);
  assert.deepEqual(r.ids, ["B1", "B2"]);
  assert.match(r.notes[0], /tests\/x\.spec\.ts/);

  const hookBefore = file([["B1", "a()"], ["B2", "b()"]]);
  const hookAfter = file([["B1", "a(); test.beforeEach(async () => {});"], ["B2", "b()"]]);
  assert.deepEqual(changedTestIds([{ path: "tests/x.spec.ts", before: hookBefore, after: hookAfter }], IDS).ids, ["B1", "B2"]);
});

test("changedTestIds: falls back to all on a shared helper, a non-test file, or a changed export", () => {
  const helper = changedTestIds([{ path: "tests/helpers/login.ts", before: "export const a = 1;", after: "export const a = 2;" }], IDS);
  assert.equal(helper.all, true);
  assert.match(helper.reason, /tests\/helpers\/login\.ts.*shared helper/);
  assert.equal(changedTestIds([{ path: "tests/fixtures/data.json", before: "{}", after: "[]" }], IDS).all, true);
  assert.equal(changedTestIds([{ path: "playwright.config.ts", before: "a", after: "b" }], IDS).all, true);
  const exp = changedTestIds([{
    path: "tests/x.spec.ts",
    before: file([["B1", "a()"]], { head: "export const x = 1;\n" }),
    after: file([["B1", "a()"]], { head: "export const x = 2;\n" }),
  }], IDS);
  assert.equal(exp.all, true);
});

test("changedTestIds: scenario notes never trigger a run", () => {
  assert.deepEqual(changedTestIds([{ path: "scenarios/001-x.md", before: "a", after: "b" }], IDS), { all: false, ids: [], notes: [] });
});

test("mergeResults: re-run IDs take the new result, the rest keep the old one", () => {
  const prev = [{ id: "B1", status: "failed" }, { id: "B2", status: "passed" }, { id: "B3", status: "failed" }];
  const latest = [{ id: "B2", status: "failed" }, { id: "B4", status: "failed" }];
  assert.deepEqual(mergeResults(prev, latest, ["B2", "B4"]), [
    { id: "B1", status: "failed" }, { id: "B2", status: "failed" }, { id: "B3", status: "failed" }, { id: "B4", status: "failed" },
  ]);
  // A re-run ID with no result now (e.g. became @prod) drops out instead of keeping a stale result
  assert.deepEqual(mergeResults(prev, [], ["B3"]), prev.slice(0, 2));
  // A harness failure in the new run is kept
  assert.ok(mergeResults(prev, [{ id: "HARNESS", status: "failed" }], ["B1"]).some((x) => x.id === "HARNESS"));
});

test("planUnimplementedCheck: first run, partial re-run, nothing changed, fallback", () => {
  const ids = ["B1", "B2", "B3"];
  assert.deepEqual(planUnimplementedCheck({ ids, previous: null, files: null }).ids, ids);
  const previous = { sha: "abc", summary: [{ id: "B1", status: "failed" }] };
  const files = [{ path: "tests/x.spec.ts", before: file([["B1", "a()"], ["B2", "b()"]]), after: file([["B1", "a()"], ["B2", "b2()"]]) }];
  const partial = planUnimplementedCheck({ ids, previous, files });
  assert.deepEqual(partial.ids, ["B2"]);
  assert.equal(partial.reuse, previous.summary);
  assert.match(partial.log, /re-running only the 1 changed test\(s\) \(B2\); reusing 2/);
  const none = planUnimplementedCheck({ ids, previous, files: [] });
  assert.deepEqual(none.ids, []);
  assert.equal(none.reuse, previous.summary);
  const helper = planUnimplementedCheck({ ids, previous, files: [{ path: "tests/helpers/a.ts", before: "x", after: "y" }] });
  assert.deepEqual(helper.ids, ids);
  assert.equal(helper.reuse, null);
  assert.match(helper.log, /running all 3 new tests \(.*helper/);
  assert.match(planUnimplementedCheck({ ids, previous, files: null }).log, /could not diff/);
});

test("diffFiles: reads both sides of each changed file from git", () => {
  const dir = mkdtempSync(join(tmpdir(), "unimpl-check-"));
  const git = (...a) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { encoding: "utf8" });
  git("init", "-q");
  mkdirSync(join(dir, "tests"));
  writeFileSync(join(dir, "tests", "a.spec.ts"), "one");
  writeFileSync(join(dir, "tests", "gone.spec.ts"), "bye");
  git("add", "-A"); git("commit", "-q", "-m", "1");
  const from = git("rev-parse", "HEAD").trim();
  writeFileSync(join(dir, "tests", "a.spec.ts"), "two");
  writeFileSync(join(dir, "tests", "b.spec.ts"), "new");
  git("rm", "-q", "tests/gone.spec.ts");
  git("add", "-A"); git("commit", "-q", "-m", "2");
  const to = git("rev-parse", "HEAD").trim();
  assert.deepEqual(diffFiles(dir, from, to), [
    { path: "tests/a.spec.ts", before: "one", after: "two" },
    { path: "tests/b.spec.ts", before: null, after: "new" },
    { path: "tests/gone.spec.ts", before: "bye", after: null },
  ]);
  assert.equal(diffFiles(dir, "nope", to), null);
});
