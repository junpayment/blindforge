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

test("the conflict prompt has a place for the holdout's note", () => {
  assert.match(prompt("resolve-conflicts.md"), /\{\{note\}\}/);
});

test("the test fix may update a test of an older spec that a newer spec changes", () => {
  assert.match(prompt("holdout-fix.md"), /older spec whose criterion a newer spec explicitly changes/);
});
