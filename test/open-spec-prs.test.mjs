import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  mergeIds, nextSpecNumber, otherSpecPrs, specBranch, specBranchIssue, specNumber, specTextIds, takenByOpenPrs,
} from "../bin/open-spec-prs.mjs";

const spec = (ids, { gates = [], extra = [] } = {}) => [
  "# A feature",
  "",
  "## Acceptance criteria",
  "",
  "| ID | Criterion |",
  "|----|-----------|",
  ...ids.map((id) => `| ${id} | something |`),
  ...(gates.length ? ["", "### Gates", "", "| ID | Criterion |", "|----|-----------|", ...gates.map((id) => `| ${id} | lint |`)] : []),
  "",
  ...extra,
].join("\n");

test("spec branches map to their issue", () => {
  assert.equal(specBranch(12), "spec/issue-12");
  assert.equal(specBranchIssue("spec/issue-12"), 12);
  assert.equal(specBranchIssue("blindforge/issue-12"), null);
  assert.equal(specBranchIssue("spec/issue-12-old"), null);
  assert.equal(specBranchIssue(undefined), null);
});

test("specNumber reads the number of a spec file", () => {
  assert.equal(specNumber("specs/012-countdown.md"), 12);
  assert.equal(specNumber("065-x.md"), 65);
  assert.equal(specNumber("specs/README.md"), null);
  assert.equal(specNumber("specs/012-x.txt"), null);
});

test("specTextIds takes acceptance, gate and retired IDs", () => {
  assert.deepEqual(specTextIds(spec(["A1", "A2"], { gates: ["A9"], extra: ["A3: retired"] })).sort(), ["A1", "A2", "A3", "A9"]);
});

test("otherSpecPrs keeps spec PRs of other issues only", () => {
  const prs = [
    { number: 1, headRefName: "spec/issue-10" },
    { number: 2, headRefName: "spec/issue-11" },
    { number: 3, headRefName: "blindforge/issue-12" },
    { number: 4, headRefName: "feature/x" },
  ];
  assert.deepEqual(otherSpecPrs(prs, 10).map((p) => p.number), [2]);
  assert.deepEqual(otherSpecPrs(prs, "11").map((p) => p.number), [1]);
  assert.deepEqual(otherSpecPrs(undefined, 1), []);
});

test("takenByOpenPrs collects the IDs and numbers of the open PRs' specs", () => {
  const taken = takenByOpenPrs([
    { file: "specs/066-b.md", text: spec(["B1", "B10", "B2"]) },
    { file: "specs/065-a.md", text: spec(["A1"], { gates: ["A5"] }) },
    { file: "specs/README.md", text: spec(["Z1"]) },
  ]);
  assert.deepEqual(taken.numbers, [65, 66]);
  assert.deepEqual(taken.ids, ["A1", "A5", "B1", "B2", "B10"]);
  assert.deepEqual(takenByOpenPrs([]), { ids: [], numbers: [] });
});

test("mergeIds unions and sorts naturally", () => {
  assert.deepEqual(mergeIds(["A10", "A2"], ["A2", "S1"], []), ["A2", "A10", "S1"]);
  assert.deepEqual(mergeIds(), []);
});

test("nextSpecNumber skips the numbers open spec PRs take", () => {
  const base = ["001-a.md", "064-b.md", "README.md"];
  assert.equal(nextSpecNumber(base), "065");
  assert.equal(nextSpecNumber(base, [65, 66]), "067");
  assert.equal(nextSpecNumber(base, [3]), "065");
  assert.equal(nextSpecNumber([], []), "001");
  assert.equal(nextSpecNumber(["999-z.md"]), "1000");
});

test("the spec prompt is told the number to use", () => {
  const p = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "prompts", "spec.md"), "utf8");
  assert.match(p, /specs\/\{\{specNumber\}\}-/);
  assert.match(p, /\{\{usedIds\}\}/);
});
