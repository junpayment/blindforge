import assert from "node:assert/strict";
import { test } from "node:test";
import { allUnrelated, flakyItem, gatesFeedback, parsePlaywrightFailures, parseTestLine, stripAnsi } from "../bin/gates-flaky.mjs";

const red = (s) => `\x1b[31m${s}\x1b[39m`;
const dim = (s) => `\x1b[2m${s}\x1b[22m`;

const oneFailure = [
  "> lint && typecheck && test && e2e",
  "Running 125 tests using 4 workers",
  `  ${red("✘")}  105 [chromium] › e2e/profile.spec.ts:54:1 › saves the display name ${dim("(10.6s)")}`,
  `  ${red("✘")}  126 [chromium] › e2e/profile.spec.ts:54:1 › saves the display name (retry #1) ${dim("(9.1s)")}`,
  `  ${red("1) [chromium] › e2e/profile.spec.ts:54:1 › saves the display name ─────────────────────")}`,
  "    Error: expect(locator).toHaveText(expected) failed",
  `  ${red("1 failed")}`,
  `    [chromium] › e2e/profile.spec.ts:54:1 › saves the display name ──────────────────────────`,
  `  ${dim("124 passed (4.6m)")}`,
].join("\n");

test("stripAnsi removes colour codes", () => {
  assert.equal(stripAnsi(`${red("1 failed")} ${dim("x")}`), "1 failed x");
});

test("parseTestLine reads the project, file, line and title", () => {
  assert.deepEqual(parseTestLine("    [chromium] › e2e/a.spec.ts:12:3 › list › shows items ─────"),
    { project: "chromium", file: "e2e/a.spec.ts", line: 12, title: "list › shows items" });
  assert.deepEqual(parseTestLine("  ✘  3 e2e/a.spec.ts:5:1 › adds an item (retry #2) (1.2s)"),
    { project: null, file: "e2e/a.spec.ts", line: 5, title: "adds an item" });
  assert.equal(parseTestLine("  124 passed (4.6m)"), null);
});

test("parses the failed tests from the summary, with colour codes and retry lines", () => {
  assert.deepEqual(parsePlaywrightFailures(oneFailure),
    [{ project: "chromium", file: "e2e/profile.spec.ts", line: 54, title: "saves the display name" }]);
});

test("parses several failures and ignores the flaky list", () => {
  const out = [
    "  2 failed",
    "    [chromium] › e2e/a.spec.ts:10:1 › first ───",
    "    [firefox] › e2e/b.spec.ts:20:5 › group › second ───",
    "  1 flaky",
    "    [chromium] › e2e/c.spec.ts:3:1 › third ───",
    "  40 passed (1.0m)",
  ].join("\n");
  assert.deepEqual(parsePlaywrightFailures(out).map((t) => `${t.file}:${t.line} ${t.title}`),
    ["e2e/a.spec.ts:10 first", "e2e/b.spec.ts:20 group › second"]);
});

test("zero failures: nothing to go on", () => {
  assert.equal(parsePlaywrightFailures("Running 3 tests\n  3 passed (5.0s)\n"), null);
  assert.equal(parsePlaywrightFailures(""), null);
});

test("a lint failure with no Playwright summary: nothing to go on", () => {
  const out = [
    "> eslint .",
    "/app/src/a.ts",
    "  3:7  error  'x' is assigned a value but never used  @typescript-eslint/no-unused-vars",
    "✖ 1 problem (1 error, 0 warnings)",
    " ELIFECYCLE  Command failed with exit code 1.",
  ].join("\n");
  assert.equal(parsePlaywrightFailures(out), null);
});

test("a unit test failure (vitest) with no Playwright summary: nothing to go on", () => {
  assert.equal(parsePlaywrightFailures(" Test Files  1 failed | 4 passed (5)\n      Tests  1 failed | 30 passed (31)\n"), null);
});

test("a summary whose list doesn't add up, or an interrupted run: nothing to go on", () => {
  assert.equal(parsePlaywrightFailures("  2 failed\n    [chromium] › e2e/a.spec.ts:1:1 › a ───\n  3 passed\n"), null);
  assert.equal(parsePlaywrightFailures("  1 failed\n    [chromium] › e2e/a.spec.ts:1:1 › a ───\n  1 interrupted\n    [chromium] › e2e/b.spec.ts:1:1 › b ───\n"), null);
});

test("allUnrelated: every failure is in a file the attempt didn't change", () => {
  const failed = parsePlaywrightFailures(oneFailure);
  assert.equal(allUnrelated(failed, ["src/app.ts", "e2e/other.spec.ts"]), true);
  assert.equal(allUnrelated(failed, []), true);
});

test("allUnrelated: a failure in a changed file, or a changed Playwright config, counts as related", () => {
  const failed = [{ file: "e2e/a.spec.ts" }, { file: "e2e/b.spec.ts" }];
  assert.equal(allUnrelated(failed, ["src/app.ts", "e2e/b.spec.ts"]), false);
  // Playwright prints paths relative to its config, git relative to the repository root
  assert.equal(allUnrelated(failed, ["web/e2e/a.spec.ts"]), false);
  assert.equal(allUnrelated(failed, ["playwright.config.ts"]), false);
  assert.equal(allUnrelated([], ["src/app.ts"]), false);
  assert.equal(allUnrelated(null, []), false);
});

test("gatesFeedback lists the failed tests, at most 10", () => {
  assert.equal(gatesFeedback(null), "Failed: gates (one of lint / typecheck / test / e2e)");
  assert.match(gatesFeedback(parsePlaywrightFailures(oneFailure)), /These e2e tests failed:\n- e2e\/profile\.spec\.ts:54 › saves the display name$/);
  const many = Array.from({ length: 12 }, (_, i) => ({ file: `e2e/t${i}.spec.ts`, line: i + 1, title: `test ${i}` }));
  const text = gatesFeedback(many);
  assert.equal(text.split("\n").filter((l) => l.startsWith("- e2e/")).length, 10);
  assert.match(text, /…and 2 more$/);
});

test("flakyItem names the test by file and title", () => {
  assert.deepEqual(flakyItem({ file: "e2e/a.spec.ts", line: 3, title: "adds" }),
    { id: "e2e/a.spec.ts › adds", title: "e2e/a.spec.ts › adds", file: "e2e/a.spec.ts" });
});
