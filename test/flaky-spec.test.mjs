import assert from "node:assert/strict";
import { test } from "node:test";
import { acceptanceIds, guessSpec, titleIds, withSpecLine } from "../bin/flaky-spec.mjs";

const spec = (rows, gates = []) => [
  "# Spec", "", "## Acceptance criteria", "", "| ID | Criterion |", "| --- | --- |",
  ...rows.map((id) => `| ${id} | something |`),
  ...(gates.length ? ["", "### Gates", "", "| ID | Criterion |", "| --- | --- |", ...gates.map((id) => `| ${id} | lint |`)] : []),
  "", "## Notes", "| X99 | not a criterion |",
].join("\n");

const specs = [
  { file: "001-sign-in.md", text: spec(["X1", "X2", "X3"]) },
  { file: "002-timer.md", text: spec(["X10", "X11", "X12"], ["X13"]) },
  { file: "003-history.md", text: spec(["Y5"]) },
];

test("acceptanceIds splits holdout and gates IDs and ignores other sections", () => {
  assert.deepEqual(acceptanceIds(specs[1].text), { holdoutIds: ["X10", "X11", "X12"], gateIds: ["X13"] });
});

test("titleIds reads IDs in the title, not in the file path", () => {
  assert.deepEqual(titleIds("e2e/X1.spec.ts › X10〜X12/X11: counts down", "e2e/X1.spec.ts"), ["X10", "X12", "X11"]);
  assert.deepEqual(titleIds("X1000 shows the list"), ["X1000"]);
  assert.deepEqual(titleIds("shows the list on HTTPS"), []);
});

test("guessSpec: one ID, one spec", () => {
  assert.deepEqual(guessSpec({ title: "e2e/a.spec.ts › X2: signs in", file: "e2e/a.spec.ts" }, specs),
    { file: "specs/001-sign-in.md", why: "defines X2" });
});

test("guessSpec: several IDs in the same spec (gates IDs too); unknown IDs are ignored", () => {
  assert.equal(guessSpec({ title: "e2e/a.spec.ts › X10〜X12/X13: counts down (Q7)", file: "e2e/a.spec.ts" }, specs).file, "specs/002-timer.md");
});

test("guessSpec: IDs in different specs fall back to the file name", () => {
  assert.equal(guessSpec({ title: "e2e/history.spec.ts › X1/Y5: shows past", file: "e2e/history.spec.ts" }, specs).file, "specs/003-history.md");
  const g = guessSpec({ title: "e2e/other.spec.ts › X1/Y5: shows past", file: "e2e/other.spec.ts" }, specs);
  assert.equal(g.file, null);
  assert.match(g.why, /more than one spec/);
});

test("guessSpec: no ID, matched by the file name", () => {
  assert.equal(guessSpec({ title: "e2e/timer.spec.ts › counts down", file: "e2e/timer.spec.ts" }, specs).file, "specs/002-timer.md");
  assert.equal(guessSpec({ title: "src/sign-in.test.tsx › renders", file: "src/sign-in.test.tsx" }, specs).file, "specs/001-sign-in.md");
});

test("guessSpec: nothing found", () => {
  const g = guessSpec({ title: "e2e/misc.spec.ts › works", file: "e2e/misc.spec.ts" }, specs);
  assert.equal(g.file, null);
  assert.equal(guessSpec({ title: "X1: x", file: "e2e/x.spec.ts" }, []).file, null);
});

test("withSpecLine puts the spec line on top, or asks for one", () => {
  assert.equal(withSpecLine("body", { file: "specs/002-timer.md" }), "spec: specs/002-timer.md\n\nbody");
  assert.match(withSpecLine("body", { file: null, why: "no match" }), /^body\n\n.*no match.*`spec: specs\/<file>\.md`/s);
  assert.equal(withSpecLine("spec: specs/001-sign-in.md\n\nbody", { file: "specs/002-timer.md" }), "spec: specs/001-sign-in.md\n\nbody");
});
