import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const prompt = (name) => readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "prompts", name), "utf8");

test("the holdout writer's prompt has a place for the earlier tests the spec changes", () => {
  assert.match(prompt("holdout.md"), /\{\{referencedNote\}\}/);
});

test("the judge treats an older test that the current spec changes as outdated", () => {
  const judge = prompt("judge.md");
  assert.match(judge, /If a failing test belongs to an older spec but the current spec explicitly changes that criterion/);
  assert.match(judge, /the test is outdated: verdict `test`, and update it to the current spec\./);
});

test("the judge writes a behaviour-level hint for every implementation verdict", () => {
  const judge = prompt("judge.md");
  assert.match(judge, /a \*\*behaviour-level hint\*\*, required for every `implementation` ID/);
  assert.match(judge, /\*\*Steps\*\*: what the user does, in spec terms/);
  assert.match(judge, /\*\*Observed\*\*: what happened, with the magnitude from the failure message/);
  assert.match(judge, /\*\*Required\*\*: what the spec requires\. Quote the acceptance criterion/);
  assert.match(judge, /\*\*Where to look\*\*: 1 to 3 likely areas in the app/);
  assert.match(judge, /test code, selectors or locator strings, test helper names, test file paths/);
  assert.match(judge, /any number or threshold that appears only in the test and not in the spec/);
});

test("the judge sees the hints already given, and the fix prompt has a place for hints", () => {
  assert.match(prompt("judge.md"), /\{\{priorHints\}\}/);
  assert.match(prompt("fix.md"), /\{\{hints\}\}/);
});

test("the judge prompt has a place for the regress mode", () => {
  assert.match(prompt("judge.md"), /\{\{regressNote\}\}/);
});

test("the conflict prompt has a place for the holdout's note", () => {
  assert.match(prompt("resolve-conflicts.md"), /\{\{note\}\}/);
});

test("the test fix may update a test of an older spec that a newer spec changes", () => {
  assert.match(prompt("holdout-fix.md"), /older spec whose criterion a newer spec explicitly changes/);
});

test("the test writer's and the judge's prompts have a place for the tests of other open issues", () => {
  for (const name of ["holdout.md", "holdout-fix.md", "holdout-spec-update.md", "judge.md"]) {
    assert.match(prompt(name), /\{\{protectedNote\}\}/, name);
  }
});

test("the test writer sweeps the suite for tests the spec makes outdated and lists them in the updated-tests file", () => {
  for (const name of ["holdout.md", "holdout-spec-update.md"]) {
    const p = prompt(name);
    assert.match(p, /removes, renames, moves, hides by default/, name);
    assert.match(p, /changes the count or order of/, name);
    assert.match(p, /search the whole holdout suite/, name);
    assert.match(p, /\/work\/\{\{updatedTestsFile\}\}/, name);
  }
});

test("the judge treats an older test as outdated when the current spec changes behaviour it depends on", () => {
  assert.match(prompt("judge.md"), /changes behaviour the older test depends on without naming its ID/);
});

test("the test fix has a place for the sweep, and the judge names the cause of an outdated test", () => {
  assert.match(prompt("holdout-fix.md"), /\{\{sweepNote\}\}/);
  assert.match(prompt("judge.md"), /"cause": "spec 014: /);
  assert.match(prompt("judge.md"), /same `cause`, word for word/);
});
