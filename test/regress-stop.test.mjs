import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  cutShort, DEFAULT_IN_FLIGHT, DEFAULT_MAX_FAILURE_RATIO, DEFAULT_MIN_TESTS_BEFORE_RATIO, failFastSettings, inFlight, joinArgs, maxFailuresArg, ratioEnv,
  regressOutcome, stopLine, stopNote,
} from "../bin/regress-stop.mjs";
import { summarize } from "../bin/holdout-progress.mjs";

const require = createRequire(import.meta.url);
const { ratioSettings, shouldStopOnRatio } = require("../reporter/fail-fast.cjs");

// Playwright JSON reports, shaped like the ones 1.65 writes
const t = (status, results, extra = {}) => ({ expectedStatus: "passed", status, results: results.map((s) => ({ status: s })), annotations: [], ...extra });
const spec = (title, tests) => ({ title, ok: tests.every((x) => x.status !== "unexpected"), tests });
const reportOf = (specs, errors = []) => ({ suites: [{ title: "a.spec.ts", specs, suites: [] }], errors });
const ESC = "\u001b[31m";
const MAX_ERR = { message: `${ESC}Testing stopped early after 3 maximum allowed failures.\u001b[39m` };
const TIME_ERRS = [{ message: `${ESC}Timed out waiting 3420s for the test suite to run\u001b[39m` }, { message: `${ESC}Timed out waiting 3420s for the teardown for test suite to run\u001b[39m` }];

test("inFlight: regressWorkers when it is a plain number, else DEFAULT_IN_FLIGHT", () => {
  assert.equal(inFlight({}), DEFAULT_IN_FLIGHT);
  assert.equal(inFlight({ regressWorkers: 4 }), 4);
  assert.equal(inFlight({ regressWorkers: " 6 " }), 6);
  for (const v of ["50%", 0, "0", -2, 1.5, "x"]) assert.equal(inFlight({ regressWorkers: v }), DEFAULT_IN_FLIGHT);
});

test("failFastSettings: regressMaxFailures defaults to regressTriageMaxIds minus the workers; the ratio to 0.5 after 50 tests", () => {
  assert.deepEqual(failFastSettings({}), { maxFailures: 60 - DEFAULT_IN_FLIGHT, ratio: DEFAULT_MAX_FAILURE_RATIO, minTests: DEFAULT_MIN_TESTS_BEFORE_RATIO });
  assert.equal(failFastSettings({ regressTriageMaxIds: 25 }).maxFailures, 20);
  // regressWorkers as a plain number is what is subtracted; a percentage falls back to DEFAULT_IN_FLIGHT
  assert.equal(failFastSettings({ regressWorkers: 3 }).maxFailures, 57);
  assert.equal(failFastSettings({ regressWorkers: "8" }).maxFailures, 52);
  assert.equal(failFastSettings({ regressWorkers: "50%" }).maxFailures, 55);
  // At least 1 while the triage has a cap
  assert.equal(failFastSettings({ regressTriageMaxIds: 3 }).maxFailures, 1);
  assert.equal(failFastSettings({ regressTriageMaxIds: 2, regressWorkers: 10 }).maxFailures, 1);
  // regressTriageMaxIds 0 (no limit) means no early stop on the count either
  assert.equal(failFastSettings({ regressTriageMaxIds: 0 }).maxFailures, 0);
  // An explicit regressMaxFailures wins, and 0 turns it off
  assert.equal(failFastSettings({ regressTriageMaxIds: 25, regressMaxFailures: 100 }).maxFailures, 100);
  assert.equal(failFastSettings({ regressMaxFailures: 0 }).maxFailures, 0);
  // Anything else falls back to the default
  for (const v of [-1, 1.5, "10", null]) assert.equal(failFastSettings({ regressMaxFailures: v }).maxFailures, 55);
  // The ratio: a share in (0, 1); 0 / false = off
  assert.equal(failFastSettings({ regressMaxFailureRatio: 0.8 }).ratio, 0.8);
  assert.equal(failFastSettings({ regressMaxFailureRatio: 0 }).ratio, 0);
  assert.equal(failFastSettings({ regressMaxFailureRatio: false }).ratio, 0);
  for (const v of [1, 2, -0.5, "0.3"]) assert.equal(failFastSettings({ regressMaxFailureRatio: v }).ratio, 0.5);
  assert.equal(failFastSettings({ regressMinTestsBeforeRatio: 200 }).minTests, 200);
  assert.equal(failFastSettings({ regressMinTestsBeforeRatio: 0 }).minTests, 50);
});

test("maxFailuresArg / ratioEnv / joinArgs: what a regression run passes to Playwright and the holdout container", () => {
  assert.equal(maxFailuresArg({ maxFailures: 60 }), "--max-failures=60");
  assert.equal(maxFailuresArg({ maxFailures: 0 }), "");
  assert.deepEqual(ratioEnv({ ratio: 0.5, minTests: 50 }), { BLINDFORGE_STOP_RATIO: "0.5", BLINDFORGE_STOP_MIN_TESTS: "50" });
  assert.deepEqual(ratioEnv({ ratio: 0, minTests: 50 }), {});
  assert.equal(joinArgs("--workers=4", "--max-failures=60"), "--workers=4 --max-failures=60");
  assert.equal(joinArgs("", "--max-failures=60"), "--max-failures=60");
  assert.equal(joinArgs("", ""), "");
});

test("ratioSettings / shouldStopOnRatio: stop once at least minTests finished and more than ratio of them failed", () => {
  const s = ratioSettings({ BLINDFORGE_STOP_RATIO: "0.5", BLINDFORGE_STOP_MIN_TESTS: "50" });
  assert.deepEqual(s, { ratio: 0.5, minTests: 50 });
  assert.equal(shouldStopOnRatio({ finished: 49, failed: 49 }, s), false); // too few yet
  assert.equal(shouldStopOnRatio({ finished: 50, failed: 25 }, s), false); // exactly half is not more than half
  assert.equal(shouldStopOnRatio({ finished: 50, failed: 26 }, s), true);
  assert.equal(shouldStopOnRatio({ finished: 400, failed: 150 }, s), false);
  // Off: unset, empty (compose passes ""), 0, 1 or more
  for (const env of [{}, { BLINDFORGE_STOP_RATIO: "" }, { BLINDFORGE_STOP_RATIO: "0" }, { BLINDFORGE_STOP_RATIO: "1" }]) {
    assert.equal(ratioSettings(env), null);
    assert.equal(shouldStopOnRatio({ finished: 100, failed: 100 }, ratioSettings(env)), false);
  }
  assert.deepEqual(ratioSettings({ BLINDFORGE_STOP_RATIO: "0.3", BLINDFORGE_STOP_MIN_TESTS: "" }), { ratio: 0.3, minTests: 1 });
});

test("progress reporter: counts settled tests, writes a stop event and stops Playwright with SIGINT once", () => {
  const dir = mkdtempSync(join(tmpdir(), "bf-stop-"));
  const file = join(dir, "progress.jsonl");
  const saved = { ...process.env };
  const kill = process.kill;
  const signals = [];
  Object.assign(process.env, { BLINDFORGE_PROGRESS: file, BLINDFORGE_STOP_RATIO: "0.5", BLINDFORGE_STOP_MIN_TESTS: "4" });
  process.kill = (pid, sig) => { signals.push([pid, sig]); };
  try {
    delete require.cache[require.resolve("../reporter/progress-reporter.cjs")];
    const Reporter = require("../reporter/progress-reporter.cjs");
    const r = new Reporter();
    r.onBegin({ workers: 2 }, { allTests: () => new Array(10) });
    const end = (title, status, retry = 0, retries = 1) => r.onTestEnd({ title, retries }, { status, retry, duration: 5 });
    end("A1 a", "failed", 0); // a retry is still coming: not settled
    end("A1 a", "failed", 1);
    end("A2 b", "passed");
    end("A3 c", "skipped"); // skipped doesn't count as finished
    end("A4 d", "timedOut", 1);
    end("A5 e", "interrupted", 1); // cut off by the stop itself: not a result
    assert.equal(signals.length, 0); // 3 finished so far
    end("A6 f", "failed", 1); // 4 finished, 3 failed: 75% > 50%
    end("A7 g", "failed", 1);
    assert.deepEqual(signals, [[process.pid, "SIGINT"]]);
    r.onEnd({ status: "interrupted" });
    const s = summarize(readFileSync(file, "utf8"));
    assert.deepEqual({ ...s.stop, at: undefined }, { reason: "ratio", failed: 3, finished: 4, total: 10, at: undefined });
  } finally {
    process.kill = kill;
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
});

test("progress reporter: without the ratio settings (builds) it never stops the run", () => {
  const dir = mkdtempSync(join(tmpdir(), "bf-stop-"));
  const saved = { ...process.env };
  const kill = process.kill;
  let killed = false;
  process.env.BLINDFORGE_PROGRESS = join(dir, "progress.jsonl");
  delete process.env.BLINDFORGE_STOP_RATIO;
  process.kill = () => { killed = true; };
  try {
    delete require.cache[require.resolve("../reporter/progress-reporter.cjs")];
    const r = new (require("../reporter/progress-reporter.cjs"))();
    r.onBegin({ workers: 1 }, { allTests: () => new Array(100) });
    for (let i = 0; i < 100; i++) r.onTestEnd({ title: `A${i} x`, retries: 0 }, { status: "failed", retry: 0, duration: 1 });
    assert.equal(killed, false);
  } finally {
    process.kill = kill;
    Object.assign(process.env, saved);
  }
});

test("cutShort: tests Playwright never got to (or interrupted) are not run; a test the holdout skips is not one of them", () => {
  const report = reportOf([
    spec("A1 fails", [t("unexpected", ["failed", "failed"])]),
    spec("A2 passes", [t("expected", ["passed"])]),
    spec("A3 timed out", [t("unexpected", ["timedOut", "timedOut"])]),
    spec("A4 interrupted", [t("skipped", ["interrupted"])]),
    spec("A5 never ran", [t("skipped", [])]),
    spec("A6 skipped by the holdout", [t("skipped", [], { expectedStatus: "skipped", annotations: [{ type: "skip" }] })]),
    // Failed, then the retry was interrupted: still a failure
    spec("A7 failed then interrupted", [t("unexpected", ["failed", "interrupted"])]),
    // Two tests under one ID: one failed, one never ran -> failing, not "not run"
    spec("A8 first", [t("unexpected", ["failed", "failed"])]),
    spec("A8 second", [t("skipped", [])]),
    // One passed, one never ran -> not run (it can't be called passing)
    spec("A9 first", [t("expected", ["passed"])]),
    spec("A9 second", [t("skipped", [])]),
  ], [MAX_ERR]);
  assert.deepEqual(cutShort(report), { notRun: ["A4", "A5", "A9"], reason: "max-failures", onlyStopErrors: true });
  // A time limit (global timeout) leaves the running test as skipped
  assert.deepEqual(cutShort(reportOf([spec("A1 x", [t("skipped", ["skipped"])])], TIME_ERRS)), { notRun: ["A1"], reason: "time limit", onlyStopErrors: true });
  // Another error next to the stop is a real harness problem
  assert.equal(cutShort(reportOf([], [MAX_ERR, { message: "Error: Cannot find module" }])).onlyStopErrors, false);
  assert.deepEqual(cutShort(reportOf([spec("A1 x", [t("expected", ["passed"])])])), { notRun: [], reason: null, onlyStopErrors: false });
  assert.deepEqual(cutShort(null), { notRun: [], reason: null, onlyStopErrors: false });
});

test("regressOutcome: not-run IDs and the stop's own HARNESS are left out; the stop says why", () => {
  // summarize.mjs calls every test without a passing result "failed" and adds HARNESS for the report's error
  const summary = [
    { id: "A1", status: "failed" }, { id: "A2", status: "passed" }, { id: "A3", status: "failed" },
    { id: "A4", status: "failed" }, { id: "A5", status: "failed" }, { id: "HARNESS", status: "failed" },
  ];
  const report = reportOf([
    spec("A1 x", [t("unexpected", ["failed"])]), spec("A2 x", [t("expected", ["passed"])]), spec("A3 x", [t("unexpected", ["timedOut"])]),
    spec("A4 x", [t("skipped", ["interrupted"])]), spec("A5 x", [t("skipped", [])]),
  ], [MAX_ERR]);
  const out = regressOutcome({ summary, report });
  assert.deepEqual(out.summary, [{ id: "A1", status: "failed" }, { id: "A2", status: "passed" }, { id: "A3", status: "failed" }]);
  assert.deepEqual(out.notRun, ["A4", "A5"]);
  assert.equal(out.total, 5);
  assert.deepEqual(out.stop, { reason: "max-failures" });

  // The time limit: hundreds of tests that never ran are not "failing"
  const late = regressOutcome({ summary, report: { ...report, errors: TIME_ERRS } });
  assert.deepEqual(late.summary.filter((x) => x.status !== "passed").map((x) => x.id), ["A1", "A3"]);
  assert.deepEqual(late.stop, { reason: "time limit" });

  // The ratio stop (SIGINT) leaves no error in the report; the progress event says why
  const ratio = regressOutcome({ summary: summary.filter((x) => x.id !== "HARNESS"), report: { ...report, errors: [] }, ratioStop: { reason: "ratio" } });
  assert.deepEqual(ratio.stop, { reason: "ratio" });
  assert.deepEqual(ratio.notRun, ["A4", "A5"]);

  // A real harness error stays
  const broken = regressOutcome({ summary, report: { ...report, errors: [MAX_ERR, { message: "SyntaxError" }] } });
  assert.ok(broken.summary.some((x) => x.id === "HARNESS"));

  // A run where every test ran: nothing changes
  const whole = [{ id: "A1", status: "failed" }, { id: "A2", status: "passed" }];
  const full = regressOutcome({ summary: whole, report: reportOf([spec("A1 x", [t("unexpected", ["failed"])]), spec("A2 x", [t("expected", ["passed"])])]) });
  assert.deepEqual(full, { summary: whole, notRun: [], total: 2, stop: null });
  // No readable report: summarize's HARNESS stays and nothing is called not run
  assert.deepEqual(regressOutcome({ summary: [{ id: "HARNESS", status: "failed" }], report: null }).summary, [{ id: "HARNESS", status: "failed" }]);
});

test("stopLine / stopNote: the log line and the regress issue's paragraph", () => {
  assert.equal(stopLine({ failed: 60, notRun: 540, total: 650, reason: "max-failures" }),
    "regress: stopped early after 60 failures (540 of 650 tests not run): something big broke");
  assert.equal(stopLine({ failed: 40, notRun: 560, total: 650, reason: "ratio" }),
    "regress: stopped early after 40 failures (560 of 650 tests not run): something big broke");
  assert.equal(stopLine({ failed: 230, notRun: 610, total: 900, reason: "time limit" }),
    "regress: hit its time limit after 230 failures (610 of 900 tests not run)");
  const settings = { maxFailures: 60, ratio: 0.5, minTests: 50 };
  assert.match(stopNote({ failed: 60, notRun: 540, total: 650, reason: "max-failures", settings }),
    /^The run was stopped early after 60 failures \(regressMaxFailures = 60\), so 540 of 650 tests did not run\. They are not listed as failing\. Something big broke/);
  assert.match(stopNote({ failed: 40, notRun: 560, total: 650, reason: "ratio", settings }), /more than 50% of the tests that finished failed \(regressMaxFailureRatio\)/);
  assert.match(stopNote({ failed: 230, notRun: 610, total: 900, reason: "time limit", settings }), /^The run hit its time limit, so 610 of 900 tests did not run/);
});
