// Stopping a regression run early when something big broke, and telling the tests that failed from the tests that
// never ran.
//
// A full regression run used to run every hidden test to the end. When a change broke most of the app, most tests
// failed, many of them by waiting for their timeouts, so the run took hours or hit its time limit, and the triage
// then refused anyway (more than regressTriageMaxIds failures). Now a regression run (`blindforge regress`, the run
// at the end of a queue, the run after a merge) stops:
//   - after regressMaxFailures failed tests (Playwright's --max-failures; a test counts once its last retry failed,
//     a timed-out test counts as failed). Default: regressTriageMaxIds (60) minus the workers (regressWorkers when
//     it is a plain number, else 5), at least 1: tests already running when the limit is hit still finish, so the
//     run ends with up to that many more failures, and this keeps it under the triage's cap. A run stopped early is
//     triaged even when it ends over the cap (decideTriage in bin/regress-triage.mjs)
//   - once at least regressMinTestsBeforeRatio tests (default 50) finished and more than regressMaxFailureRatio
//     (default 0.5) of them failed (reporter/progress-reporter.cjs stops Playwright as on Ctrl+C)
// Either way Playwright still writes its report. The tests it didn't get to are "not run", never "failing":
// they are left out of the failing list, the issue's list and the triage, and reported as a count.
// The same goes for a run that hit its time limit (Playwright's --global-timeout).
// Pure functions; blindforge.mjs runs the holdout and reads the report.

import { triageSettings } from "./regress-triage.mjs";

export const DEFAULT_MAX_FAILURE_RATIO = 0.5;
export const DEFAULT_MIN_TESTS_BEFORE_RATIO = 50;
// How many tests may still be running when --max-failures is hit, when regressWorkers doesn't say (a percentage, or
// the holdout's own setting)
export const DEFAULT_IN_FLIGHT = 5;

// The workers of a regression run when regressWorkers is a plain number (5, "5"), else DEFAULT_IN_FLIGHT
export function inFlight(app) {
  const w = app?.regressWorkers;
  if (Number.isInteger(w) && w > 0) return w;
  if (typeof w === "string" && /^\d+$/.test(w.trim()) && Number(w.trim()) > 0) return Number(w.trim());
  return DEFAULT_IN_FLIGHT;
}

const wholeAtLeast = (v, min) => Number.isInteger(v) && v >= min;

// regressMaxFailures: whole number, 0 = no limit. Unset: regressTriageMaxIds (default 60) minus inFlight(app), at least 1
//   (regressTriageMaxIds 0 = no limit, so none here either)
// regressMaxFailureRatio: a share in (0, 1), 0 or false = off. Unset: 0.5
// regressMinTestsBeforeRatio: whole number ≥ 1. Unset: 50
export function failFastSettings(app) {
  const maxIds = triageSettings(app).maxIds;
  const maxFailures = wholeAtLeast(app?.regressMaxFailures, 0) ? app.regressMaxFailures : maxIds > 0 ? Math.max(1, maxIds - inFlight(app)) : 0;
  const r = app?.regressMaxFailureRatio;
  const ratio = r === 0 || r === false ? 0 : typeof r === "number" && r > 0 && r < 1 ? r : DEFAULT_MAX_FAILURE_RATIO;
  const minTests = wholeAtLeast(app?.regressMinTestsBeforeRatio, 1) ? app.regressMinTestsBeforeRatio : DEFAULT_MIN_TESTS_BEFORE_RATIO;
  return { maxFailures, ratio, minTests };
}

// Extra Playwright arguments for a regression run: "--max-failures=N", or "" without a limit
export const maxFailuresArg = (s) => (s.maxFailures > 0 ? `--max-failures=${s.maxFailures}` : "");

// Environment for the holdout container (read by reporter/fail-fast.cjs); {} when the ratio is off
export const ratioEnv = (s) => (s.ratio > 0 ? { BLINDFORGE_STOP_RATIO: String(s.ratio), BLINDFORGE_STOP_MIN_TESTS: String(s.minTests) } : {});

// The space-separated Playwright arguments for a regression run, without empty parts
export const joinArgs = (...parts) => parts.filter(Boolean).join(" ");

const plain = (msg) => String(msg ?? "").replace(/\x1b\[[0-9;]*m/g, "");
const MAX_FAILURES_ERROR = /Testing stopped early after \d+ maximum allowed failures/i;
const TIME_LIMIT_ERROR = /Timed out waiting .* for the (?:teardown for )?(?:test suite|entire test run) to run/i;

// A test Playwright didn't get to (or interrupted when it stopped): no result other than skipped / interrupted.
// A test the holdout itself skips (test.skip) expects "skipped" and is not one of these
const notRunTest = (t) => t.expectedStatus !== "skipped" && (t.results ?? []).every((r) => r.status === "skipped" || r.status === "interrupted");

// Reads a Playwright JSON report (parsed). Returns
//   notRun:  IDs none of whose tests failed and at least one of whose tests never ran (sorted as in the report)
//   reason:  "max-failures" | "time limit" | null, from the report's errors
//   onlyStopErrors: every error of the report is one of those (so summarize's HARNESS is no broken harness)
export function cutShort(report) {
  const byId = new Map();
  const walk = (suite) => {
    for (const spec of suite.specs ?? []) {
      const id = spec.title.split(/\s+/)[0];
      const x = byId.get(id) ?? { failed: false, notRun: false };
      for (const t of spec.tests ?? []) {
        if (notRunTest(t)) x.notRun = true;
        else if (t.status === "unexpected") x.failed = true;
      }
      byId.set(id, x);
    }
    for (const child of suite.suites ?? []) walk(child);
  };
  for (const suite of report?.suites ?? []) walk(suite);
  const errors = (report?.errors ?? []).map((e) => plain(e?.message));
  const reason = errors.some((m) => MAX_FAILURES_ERROR.test(m)) ? "max-failures" : errors.some((m) => TIME_LIMIT_ERROR.test(m)) ? "time limit" : null;
  return {
    notRun: [...byId].filter(([, x]) => x.notRun && !x.failed).map(([id]) => id),
    reason,
    onlyStopErrors: errors.length > 0 && errors.every((m) => MAX_FAILURES_ERROR.test(m) || TIME_LIMIT_ERROR.test(m)),
  };
}

// The outcome of a regression run. summary: summarize.mjs's [{ id, status }] (it calls a test that never ran
// "failed", and adds HARNESS for any error of the report). report: the parsed JSON report. ratioStop: the reporter's
// "stop" event from progress.jsonl, or null. Returns
//   summary: the summary without the not-run IDs (and without HARNESS when the only errors were the stop itself)
//   notRun:  the IDs that never ran; total: how many test IDs there were (HARNESS aside)
//   stop:    null, or { reason: "ratio" | "max-failures" | "time limit" | "stopped" (no reason found) } when the run ended before every test ran
export function regressOutcome({ summary, report, ratioStop = null }) {
  const cut = cutShort(report);
  const notRun = new Set(cut.notRun);
  const dropHarness = cut.onlyStopErrors || (ratioStop && !(report?.errors ?? []).length);
  const kept = summary.filter((x) => !notRun.has(x.id) && !(dropHarness && x.id === "HARNESS"));
  const total = summary.filter((x) => x.id !== "HARNESS").length;
  const reason = ratioStop ? "ratio" : cut.reason ?? (notRun.size ? "stopped" : null);
  return { summary: kept, notRun: [...notRun], total, stop: reason ? { reason } : null };
}

// One log line / issue paragraph for a run that stopped before every test ran
export function stopLine({ failed, notRun, total, reason }) {
  const left = `${notRun} of ${total} tests not run`;
  if (reason === "time limit") return `regress: hit its time limit after ${failed} failures (${left})`;
  return `regress: stopped early after ${failed} failures (${left}): something big broke`;
}

export function stopNote({ failed, notRun, total, reason, settings = {} }) {
  const why = reason === "time limit" ? "The run hit its time limit"
    : reason === "ratio" ? `The run was stopped early: more than ${Math.round((settings.ratio ?? 0) * 100)}% of the tests that finished failed (regressMaxFailureRatio)`
    : reason === "max-failures" ? `The run was stopped early after ${failed} failures (regressMaxFailures${settings?.maxFailures ? ` = ${settings.maxFailures}` : ""})`
    : `The run stopped after ${failed} failures`;
  return `${why}, so ${notRun} of ${total} tests did not run. They are not listed as failing. ` +
    (reason === "time limit" ? "Run `blindforge regress` again once the failures below are fixed." : "Something big broke: fix the failures below first, then run `blindforge regress` again.");
}
