import assert from "node:assert/strict";
import { test } from "node:test";
import { skipUnmerged, specIssue, splitUnmerged, unimplementedSpecs, unmergedIds, unmergedNote, withExcluded } from "../bin/unmerged-specs.mjs";

const spec = (issue, ids, { gates = [] } = {}) => [
  "# A feature",
  "",
  ...(issue ? [`issue: #${issue}`] : []),
  "",
  "## Acceptance criteria",
  "",
  "| ID | Criterion |",
  "|----|-----------|",
  ...ids.map((id) => `| ${id} | something |`),
  ...(gates.length ? ["", "### Gates", "", "| ID | Criterion |", "|----|-----------|", ...gates.map((id) => `| ${id} | lint |`)] : []),
  "",
].join("\n");

test("skipUnmerged defaults to on", () => {
  assert.equal(skipUnmerged({}), true);
  assert.equal(skipUnmerged({ regressSkipUnmerged: true }), true);
  assert.equal(skipUnmerged({ regressSkipUnmerged: false }), false);
});

test("specIssue reads the issue: line", () => {
  assert.equal(specIssue(spec(12, ["A1"])), 12);
  assert.equal(specIssue(spec(null, ["A1"])), null);
  assert.equal(specIssue("see issue: #3 in the text"), null);
});

test("unmergedIds maps the holdout IDs of specs whose issue is open", () => {
  const specs = [
    { file: "001-done.md", text: spec(1, ["A1", "A2"]) },
    { file: "002-building.md", text: spec(5, ["B1", "B2"], { gates: ["B9"] }) },
    { file: "003-queued.md", text: spec(7, ["C1"]) },
    { file: "004-no-issue.md", text: spec(null, ["D1"]) },
  ];
  const m = unmergedIds({ specs, openIssues: [5, 7, 99] });
  assert.deepEqual([...m.entries()], [["B1", 5], ["B2", 5], ["C1", 7]]);
  assert.equal(unmergedIds({ specs, openIssues: [] }).size, 0);
});

test("splitUnmerged keeps unmerged tests out of the verdict", () => {
  const unmerged = new Map([["B1", 5], ["B2", 5], ["C1", 7]]);
  const summary = [
    { id: "A1", status: "passed" },
    { id: "A2", status: "failed" },
    { id: "B1", status: "failed" },
    { id: "B2", status: "passed" },
    { id: "C1", status: "timedOut" },
  ];
  const split = splitUnmerged(summary, unmerged);
  assert.deepEqual(split.counted.map((x) => x.id), ["A1", "A2"]);
  assert.deepEqual(split.skipped.map((x) => x.id), ["B1", "B2", "C1"]);
  assert.deepEqual(split.issues, [5, 7]);
  assert.deepEqual(split.counted.filter((x) => x.status !== "passed").map((x) => x.id), ["A2"]);
});

test("splitUnmerged with nothing unmerged counts everything", () => {
  const summary = [{ id: "A1", status: "failed" }];
  const split = splitUnmerged(summary, new Map());
  assert.deepEqual(split.counted, summary);
  assert.deepEqual(split.skipped, []);
  assert.equal(unmergedNote(split), "");
});

test("unmergedNote", () => {
  assert.equal(
    unmergedNote({ skipped: [{}, {}, {}], issues: [5, 7] }),
    "3 tests of unmerged issues (#5, #7) skipped from the verdict",
  );
  assert.equal(unmergedNote({ skipped: [{}], issues: [5] }), "1 test of unmerged issue (#5) skipped from the verdict");
});

test("unimplementedSpecs lists the specs whose issue is open, with their number", () => {
  const specs = [
    { file: "010-later.md", text: spec(7, ["J1"]) },
    { file: "001-done.md", text: spec(1, ["A1"]) },
    { file: "002-building.md", text: spec(5, ["B1"]) },
    { file: "notes.md", text: spec(5, []) },
    { file: "004-no-issue.md", text: spec(null, ["D1"]) },
  ];
  assert.deepEqual(unimplementedSpecs({ specs, openIssues: [5, 7] }), [
    { file: "specs/002-building.md", num: "002", issue: 5 },
    { file: "specs/010-later.md", num: "010", issue: 7 },
    { file: "specs/notes.md", num: null, issue: 5 },
  ]);
  assert.deepEqual(unimplementedSpecs({ specs, openIssues: [] }), []);
});

test("tests excluded from the run count in the note, once, and say they were excluded", () => {
  const unmerged = new Map([["A1", 4], ["A2", 4], ["B1", 7]]);
  // The post-filter still dropped A1 (it ran anyway); A2 and B1 were left out of the run
  const split = splitUnmerged([{ id: "A1", status: "failed" }, { id: "C1", status: "passed" }], unmerged);
  const merged = withExcluded(split, ["A1", "A2", "B1"], unmerged);
  assert.deepEqual(merged.skipped.map((x) => x.id), ["A1", "A2", "B1"]);
  assert.deepEqual(merged.issues, [4, 7]);
  assert.equal(unmergedNote(merged, { excluded: true }), "3 tests of unmerged issues (#4, #7) excluded from the run");
  assert.equal(unmergedNote(withExcluded(splitUnmerged([], unmerged), [], unmerged), { excluded: true }), "");
  assert.equal(unmergedNote(split), "1 test of unmerged issue (#4) skipped from the verdict");
});
