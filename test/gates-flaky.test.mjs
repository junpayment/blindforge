import assert from "node:assert/strict";
import { test } from "node:test";
import {
  allUnrelated, failedTwice, flakyItem, gatesFeedback, gatesFeedbackFromLog, parseConfirmedReal, parseGatesFailures,
  parsePlaywrightFailures, parseTestLine, parseUnitFailures, retryable, retryDecision, rerunCommand, serializeConfirmedReal, stripAnsi, testKey,
} from "../bin/gates-flaky.mjs";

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

// Unit tests (vitest, jest)

const p = (prefix, lines) => lines.map((l) => (l ? `${prefix} ${l}` : prefix)).join("\n");

// A vitest run in a pnpm workspace (each line after "<package dir> test: "), with one test that timed out
const vitestTimeout = p("apps/web test:", [
  " RUN  v3.2.4 /app/apps/web",
  `  ${red("❯")} test/lint.test.ts (28 tests | 1 failed) 57469ms`,
  `    ${red("×")} lint: rules > rejects rgb() 5003ms`,
  "",
  red("⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯"),
  "",
  ` ${red("FAIL")}  test/lint.test.ts > lint: rules > rejects rgb()`,
  red("Error: Test timed out in 5000ms."),
  "If this is a long-running test, pass a timeout value as the last argument or configure it globally with \"testTimeout\".",
  " ❯ test/lint.test.ts:41:3",
  "",
  "⎯⎯⎯⎯⎯⎯⎯[1/1]⎯",
  "",
  ` Test Files  ${red("1 failed")} | 34 passed (35)`,
  `      Tests  ${red("1 failed")} | 280 passed (281)`,
]);

test("parses a vitest timeout behind the pnpm workspace prefix, with colour codes", () => {
  assert.deepEqual(parseUnitFailures(vitestTimeout),
    [{ dir: "apps/web", file: "test/lint.test.ts", title: "lint: rules › rejects rgb()", timeout: true }]);
});

test("vitest output without the Failed Tests header still adds up against the Tests count", () => {
  const out = p("apps/web test:", [
    " ❯ test/lint.test.ts (28 tests | 1 failed) 57469ms",
    " FAIL  test/lint.test.ts > lint: rules > rejects rgb()",
    "Error: Test timed out in 5000ms.",
    " Test Files  1 failed | 34 passed (35)",
    "      Tests  1 failed | 280 passed (281)",
  ]);
  assert.deepEqual(parseUnitFailures(out),
    [{ dir: "apps/web", file: "test/lint.test.ts", title: "lint: rules › rejects rgb()", timeout: true }]);
});

test("vitest: an assertion failure is not a timeout; FAIL lines that share one error share its kind", () => {
  const out = [
    "⎯⎯⎯⎯⎯⎯⎯ Failed Tests 3 ⎯⎯⎯⎯⎯⎯⎯",
    " FAIL  src/a.test.ts > adds",
    "AssertionError: expected 1 to be 2 // Object.is equality",
    "Received value: 3",
    "⎯⎯⎯⎯⎯⎯⎯[1/2]⎯",
    " FAIL  src/b.test.ts > slow one",
    " FAIL  src/b.test.ts > slow two",
    "Error: Hook timed out in 10000ms.",
    "⎯⎯⎯⎯⎯⎯⎯[2/2]⎯",
    " Test Files  2 failed | 1 passed (3)",
    "      Tests  3 failed | 9 passed (12)",
  ].join("\n");
  assert.deepEqual(parseUnitFailures(out).map((t) => `${t.dir} ${t.file} ${t.title} ${t.timeout}`),
    ["null src/a.test.ts adds false", "null src/b.test.ts slow one true", "null src/b.test.ts slow two true"]);
});

test("vitest: a file that failed to load, a list that doesn't add up, or unhandled errors", () => {
  const loadError = [
    "⎯⎯⎯⎯⎯⎯ Failed Suites 1 ⎯⎯⎯⎯⎯⎯⎯",
    " FAIL  src/a.test.ts [ src/a.test.ts ]",
    "Error: Failed to load url ./missing",
    " Test Files  1 failed (1)",
    "      Tests  no tests",
  ].join("\n");
  assert.deepEqual(parseUnitFailures(loadError), [{ dir: null, file: "src/a.test.ts", title: null, timeout: false }]);
  assert.equal(parseUnitFailures("⎯⎯ Failed Tests 2 ⎯⎯\n FAIL  a.test.ts > x\nError: Test timed out in 5000ms.\n Test Files  1 failed (1)\n"), null);
  assert.equal(parseUnitFailures(" FAIL  a.test.ts > x\nError: Test timed out in 5000ms.\n Test Files  1 failed (1)\n      Tests  2 failed (2)\n"), null);
  assert.equal(parseUnitFailures([
    "⎯⎯ Failed Tests 1 ⎯⎯", " FAIL  a.test.ts > x", "Error: Test timed out in 5000ms.",
    "⎯⎯⎯⎯ Unhandled Errors ⎯⎯⎯⎯", " Test Files  1 failed (1)", "      Tests  1 failed (1)", "     Errors  1 error",
  ].join("\n")), null);
});

test("no unit test failed: an empty list", () => {
  assert.deepEqual(parseUnitFailures(" Test Files  3 passed (3)\n      Tests  12 passed (12)\n"), []);
  assert.deepEqual(parseUnitFailures(oneFailure), []);
  assert.deepEqual(parseUnitFailures(""), []);
});

const jestOut = p("packages/api test:", [
  "FAIL src/slow.test.ts (12.3 s)",
  "  ● orders › lists the orders",
  "",
  "    thrown: \"Exceeded timeout of 5000 ms for a test.",
  "    Add a timeout value to this test to increase the timeout, if this is a long-running test.\"",
  "",
  "  ● Console",
  "",
  "    console.log",
  "      hello",
  "",
  "PASS src/ok.test.ts",
  "Summary of all failing tests",
  "FAIL src/slow.test.ts (12.3 s)",
  "  ● orders › lists the orders",
  "",
  "    thrown: \"Exceeded timeout of 5000 ms for a test.",
  "",
  "Test Suites: 1 failed, 1 passed, 2 total",
  "Tests:       1 failed, 7 passed, 8 total",
]);

test("parses a jest timeout, once even though the summary repeats it", () => {
  assert.deepEqual(parseUnitFailures(jestOut),
    [{ dir: "packages/api", file: "src/slow.test.ts", title: "orders › lists the orders", timeout: true }]);
  const assertion = "FAIL src/a.test.ts\n  ● adds\n\n    expect(received).toBe(expected)\n\nTests:       1 failed, 1 total\n";
  assert.deepEqual(parseUnitFailures(assertion), [{ dir: null, file: "src/a.test.ts", title: "adds", timeout: false }]);
  assert.equal(parseUnitFailures("FAIL src/a.test.ts\n  ● adds\n\n    boom\n\nTests:       2 failed, 2 total\n"), null);
});

test("a package name in the prefix is not a directory", () => {
  assert.equal(parseUnitFailures(vitestTimeout.replaceAll("apps/web test:", "@acme/web test:"))[0].dir, null);
  assert.equal(parseUnitFailures(vitestTimeout.replaceAll("apps/web test:", "web test:"))[0].dir, null);
});

test("parseGatesFailures: e2e and unit failures together; nothing to go on for lint, or an e2e list that doesn't add up", () => {
  const both = parseGatesFailures(`${vitestTimeout}\n${oneFailure}`);
  assert.equal(both.e2e.length, 1);
  assert.equal(both.unit.length, 1);
  assert.deepEqual(parseGatesFailures(oneFailure).unit, []);
  assert.deepEqual(parseGatesFailures(vitestTimeout).e2e, []);
  assert.equal(parseGatesFailures("✖ 1 problem (1 error, 0 warnings)\n"), null);
  assert.equal(parseGatesFailures(`${vitestTimeout}\n  2 failed\n    [chromium] › e2e/a.spec.ts:1:1 › a ───\n`), null);
});

test("retryable: unit tests that timed out in files the attempt didn't change, alone or with unrelated e2e failures", () => {
  assert.equal(retryable(parseGatesFailures(vitestTimeout), ["apps/web/src/screen.tsx"]), true);
  assert.equal(retryable(parseGatesFailures(`${vitestTimeout}\n${oneFailure}`), ["apps/web/src/screen.tsx"]), true);
  assert.equal(retryable(parseGatesFailures(jestOut), ["packages/api/src/orders.ts"]), true);
});

test("retryable: not when a unit test failed without timing out, its file or the test config changed, or a file failed", () => {
  const timeout = parseGatesFailures(vitestTimeout);
  // the path is resolved against the package's directory before it's compared with git's
  assert.equal(retryable(timeout, ["apps/web/test/lint.test.ts"]), false);
  assert.equal(retryable(timeout, ["apps/other/test/lint.test.ts"]), true);
  assert.equal(retryable(timeout, ["apps/web/vitest.config.ts"]), false);
  const assertion = parseGatesFailures(vitestTimeout.replace("Error: Test timed out in 5000ms.", "AssertionError: expected 1 to be 2"));
  assert.equal(retryable(assertion, []), false);
  assert.equal(retryable(parseGatesFailures(`${vitestTimeout}\n${oneFailure}`), ["e2e/profile.spec.ts"]), false);
  assert.equal(retryable({ e2e: [], unit: [{ dir: null, file: "a.test.ts", title: null, timeout: true }] }, []), false);
  assert.equal(retryable(null, []), false);
});

test("flakyItem and the feedback name a unit test by its path from the workspace root", () => {
  const [t] = parseUnitFailures(vitestTimeout);
  assert.deepEqual(flakyItem(t), {
    id: "apps/web/test/lint.test.ts › lint: rules › rejects rgb()",
    title: "apps/web/test/lint.test.ts › lint: rules › rejects rgb()",
    file: "apps/web/test/lint.test.ts",
  });
  const text = gatesFeedbackFromLog(`${vitestTimeout}\n${oneFailure}`);
  assert.match(text, /These e2e tests failed:\n- e2e\/profile\.spec\.ts:54 › saves the display name\n\nThese unit tests failed:\n- apps\/web\/test\/lint\.test\.ts › lint: rules › rejects rgb\(\) \(timed out\)$/);
  assert.equal(gatesFeedbackFromLog("✖ 1 problem\n"), "Failed: gates (one of lint / typecheck / test / e2e)");
});

test("gatesFeedback caps e2e and unit tests at 10 in all", () => {
  const e2e = Array.from({ length: 7 }, (_, i) => ({ file: `e2e/t${i}.spec.ts`, line: 1, title: `e ${i}` }));
  const unit = Array.from({ length: 6 }, (_, i) => ({ dir: null, file: `t${i}.test.ts`, title: `u ${i}`, timeout: false }));
  const text = gatesFeedback({ e2e, unit });
  assert.equal(text.split("\n").filter((l) => /^- (e2e|t\d)/.test(l)).length, 10);
  assert.match(text, /- t2\.test\.ts › u 2\n- …and 3 more$/);
});

// Tests that failed again on a re-run

test("testKey: file › title for e2e, dir/file › title for unit", () => {
  assert.equal(testKey(parsePlaywrightFailures(oneFailure)[0]), "e2e/profile.spec.ts › saves the display name");
  assert.equal(testKey(parseUnitFailures(vitestTimeout)[0]), "apps/web/test/lint.test.ts › lint: rules › rejects rgb()");
});

test("failedTwice: the tests that failed in both runs of the gates", () => {
  const first = parseGatesFailures(`${vitestTimeout}\n${oneFailure}`);
  assert.deepEqual(failedTwice(first, parseGatesFailures(oneFailure)), ["e2e/profile.spec.ts › saves the display name"]);
  assert.equal(failedTwice(first, first).length, 2);
  // the re-run failed on something that can't be read (lint), or on other tests
  assert.deepEqual(failedTwice(first, null), []);
  assert.deepEqual(failedTwice(first, { e2e: [{ file: "e2e/other.spec.ts", line: 1, title: "x" }], unit: [] }), []);
});

test("retryDecision: re-runs unrelated failures, but not one that already failed on a re-run", () => {
  const failures = parseGatesFailures(oneFailure);
  assert.deepEqual(retryDecision(failures, ["src/app.ts"]), { retry: true, known: [] });
  const confirmed = new Map([["e2e/profile.spec.ts › saves the display name", { attempt: 2, earlier: false }]]);
  const d = retryDecision(failures, ["src/app.ts"], confirmed);
  assert.equal(d.retry, false);
  assert.deepEqual(d.known, [{ key: "e2e/profile.spec.ts › saves the display name", attempt: 2, earlier: false }]);
  assert.equal(d.why, "gates: not re-running: e2e/profile.spec.ts › saves the display name already failed on a re-run in attempt 2");
  // one known test among others is enough not to re-run
  assert.equal(retryDecision(parseGatesFailures(`${vitestTimeout}\n${oneFailure}`), ["src/app.ts"], confirmed).retry, false);
  // a different test still gets its re-run
  const other = new Map([["e2e/other.spec.ts › x", { attempt: 1, earlier: false }]]);
  assert.deepEqual(retryDecision(failures, ["src/app.ts"], other), { retry: true, known: [] });
  // not retryable anyway: no log line
  assert.deepEqual(retryDecision(failures, ["e2e/profile.spec.ts"], confirmed), { retry: false, known: [] });
  assert.deepEqual(retryDecision(null, [], confirmed), { retry: false, known: [] });
});

test("retryDecision: says when the test failed on a re-run in an earlier run of the issue", () => {
  const confirmed = new Map([["apps/web/test/lint.test.ts › lint: rules › rejects rgb()", { attempt: 3, earlier: true }]]);
  assert.match(retryDecision(parseGatesFailures(vitestTimeout), [], confirmed).why, /already failed on a re-run in attempt 3 of an earlier run$/);
});

test("gatesFeedback flags the tests that failed again on a re-run as real failures", () => {
  const confirmed = new Map([["e2e/profile.spec.ts › saves the display name", { attempt: 1, earlier: false }]]);
  const text = gatesFeedbackFromLog(`${vitestTimeout}\n${oneFailure}`, 10, { confirmedReal: confirmed });
  assert.match(text, /These tests failed again on a re-run, so they are not flaky: your change made them fail, even though you didn't touch their files/);
  assert.match(text, /fix the code so they pass again:\n- e2e\/profile\.spec\.ts:54 › saves the display name\n\n/);
  // an app test the spec made outdated may be updated, citing the spec; never deleted or skipped
  assert.match(text, /Don't change a test to make a wrong implementation pass\./);
  assert.match(text, /contradicts this issue's spec \(or another spec on the base branch that is newer than what the test assumes\)/);
  assert.match(text, /Never delete or skip a test\./);
  assert.match(text, /`\/work\/\.blindforge-updated-app-tests`/);
  assert.doesNotMatch(text, /don't change or skip the tests/);
  // no such sentence without confirmed tests, or when none of them failed this time
  assert.doesNotMatch(gatesFeedbackFromLog(oneFailure), /not flaky/);
  assert.doesNotMatch(gatesFeedbackFromLog(vitestTimeout, 10, { confirmedReal: confirmed }), /not flaky/);
});

test("confirmedReal survives a resume as JSON, marked as from an earlier run", () => {
  const map = new Map([["e2e/a.spec.ts › adds", { attempt: 2, earlier: false }]]);
  assert.deepEqual([...parseConfirmedReal(serializeConfirmedReal(map))], [["e2e/a.spec.ts › adds", { attempt: 2, earlier: true }]]);
  assert.equal(parseConfirmedReal("").size, 0);
  assert.equal(parseConfirmedReal("{not json").size, 0);
  assert.equal(parseConfirmedReal(JSON.stringify({ version: 2, tests: { a: { attempt: 1 } } })).size, 0);
  assert.equal(parseConfirmedReal(JSON.stringify({ version: 1, tests: { a: { attempt: "x" } } })).size, 0);
});

test("rerunCommand: only the failed e2e tests, quoted, when the template has {tests} and no unit test failed", () => {
  const e2e = [
    { project: null, file: "e2e/a.spec.ts", line: 12, title: "one" },
    { project: null, file: "e2e/a.spec.ts", line: 12, title: "one" },
    { project: null, file: "e2e/it's.spec.ts", line: 3, title: "two" },
  ];
  assert.equal(rerunCommand("pnpm e2e {tests}", { e2e, unit: [] }), "pnpm e2e 'e2e/a.spec.ts:12' 'e2e/it'\\''s.spec.ts:3'");
  // No template, a template without {tests}, a unit test among the failures, or no e2e failure: the whole gates
  assert.equal(rerunCommand(undefined, { e2e, unit: [] }), null);
  assert.equal(rerunCommand("pnpm e2e", { e2e, unit: [] }), null);
  assert.equal(rerunCommand("pnpm e2e {tests}", { e2e, unit: [{ file: "x.test.ts", title: "t", timeout: true }] }), null);
  assert.equal(rerunCommand("pnpm e2e {tests}", { e2e: [], unit: [] }), null);
});
