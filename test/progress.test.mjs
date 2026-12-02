import assert from "node:assert/strict";
import { mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  appSettings, attemptHistory, attemptLabel, classify, estimate, fmt, lastRunActivity, NO_COLORS as c, pipeline, renderActivity,
  renderEstimate, renderHistory, renderPipeline, renderQueue, stageLabel, stallLevel, stageMedians, timeline,
} from "../bin/progress.mjs";
import { iso, judgedBuild, passingBuild, runningBuild } from "./fixtures.mjs";

const min = (x) => x * 60_000;
const at = (x) => Date.parse(iso(x));

test("classify: events map to stages", () => {
  assert.equal(classify("issue #5: something").stage, "spec");
  assert.equal(classify("specs/x.md: writing tests for acceptance criteria A1").stage, "holdout");
  assert.equal(classify("attempt 1: holdout-writer is working…").stage, "holdout");
  assert.deepEqual(classify("attempt 2: agent is working…"), { stage: "attempt", attempt: 2, sub: "ai", start: true });
  assert.equal(classify("gates: lint / types / unit / E2E").sub, "gates");
  assert.equal(classify("holdout: acceptance tests (3 IDs of specs/x.md + @golden)").sub, "holdout");
  assert.deepEqual(classify("attempt 1: failed — Failed holdout scenarios: A1, B22"),
    { stage: "attempt", attempt: 1, result: "failed", ids: ["A1", "B22"] });
  assert.equal(classify("attempt 1: failed — Failed: gates (one of lint)").gatesFailed, true);
  // The judge's start line, old (two in a row) and new (after the first failing attempt)
  for (const why of ["failed in two attempts in a row", "failed in attempt 1", "failed in 3 attempts in a row"]) {
    assert.equal(classify(`judge: A1 ${why}. Asking the judge whether the test, the implementation or the spec is wrong`).stage, "judge");
  }
  assert.equal(classify("judge: not asking after attempt 1: 13 tests failed").stage, undefined);
  assert.deepEqual(classify("judge: test A1 / implementation - / spec - / unsure -").verdict,
    { test: ["A1"], implementation: [], spec: [], unsure: [] });
  assert.equal(classify("Merged: https://example.com/pull/1").stage, "deploy");
  assert.equal(classify("Hit exception paths; waiting for approval: https://example.com/pull/1").waiting, "approval");
  assert.deepEqual(classify("regress: 2 failing: A1, A2"), { stage: "regress", result: "failed", ids: ["A1", "A2"] });
  assert.deepEqual(classify("regress: 2 failing (540 not run): A1, A2"), { stage: "regress", result: "failed", ids: ["A1", "A2"] });
  assert.equal(classify("regress: stopped early after 2 failures (540 of 542 tests not run): something big broke").result, undefined);
  assert.equal(classify("\x1b[31msomething else\x1b[0m").stage, undefined);
});

test("pipeline: a finished build is done all the way", () => {
  const items = pipeline(passingBuild());
  assert.deepEqual(items.map((x) => [x.label, x.status]), [
    ["spec", "done"], ["holdout", "done"], ["attempt 1/3", "done"], ["merge", "done"], ["deploy", "done"], ["regress", "done"],
  ]);
  assert.equal(items[1].ms, min(4)); // holdout 1 → 5
  assert.equal(items[2].ms, min(17)); // attempt 5 → 22 (AI 10 + gates 3 + holdout 4)
});

test("pipeline: a running build marks the current stage and its steps", () => {
  const run = runningBuild(10); // up to "holdout: acceptance tests" in attempt 1
  const now = at(19.5);
  const items = pipeline(run, { now, regressAfterMerge: true });
  assert.deepEqual(items.map((x) => x.status), ["done", "done", "current", "pending", "pending", "pending"]);
  const attempt = items[2];
  assert.deepEqual(attempt.subs.map((s) => [s.label, s.status, s.ms]),
    [["AI", "done", min(10)], ["gates", "done", min(3)], ["holdout", "current", min(1.5)]]);
  assert.equal(renderPipeline(items, { c, max: 200 }),
    "✓spec 1m › ✓holdout 4m › ▶attempt 1/3 14m30s (✓AI 10m ✓gates 3m ▶holdout 1m30s) › ○merge › ○deploy › ○regress");
});

test("pipeline: regress shows only when it happened or the app turns it on", () => {
  const run = runningBuild(10);
  assert.ok(!pipeline(run, { now: at(20) }).some((x) => x.stage === "regress"));
});

test("pipeline: a failed run marks where it stopped, a dead one is stopped", () => {
  const failed = { ...runningBuild(6), running: false, result: "failed", finishedAt: iso(6) };
  assert.equal(pipeline(failed).find((x) => x.stage === "holdout").status, "failed");
  const dead = { ...runningBuild(9), running: false, result: "interrupted", updatedAt: iso(16) };
  const items = pipeline(dead);
  assert.equal(items.find((x) => x.stage === "attempt").status, "stopped");
  assert.equal(items.find((x) => x.stage === "merge").status, "pending");
});

test("pipeline: the strip is squeezed to fit", () => {
  const items = pipeline(runningBuild(10), { now: at(19.5), regressAfterMerge: true });
  const line = renderPipeline(items, { c, max: 80 });
  assert.ok(line.length <= 80, line);
  assert.match(line, /▶attempt 1\/3/);
});

test("timeline: several judge calls in one run, one without a verdict", () => {
  const ev = (m, msg) => ({ at: iso(m), msg });
  const tl = timeline({
    file: "judged-twice", command: "build", app: "sample-app", target: "2", pid: 1, startedAt: iso(0), maxAttempts: 3,
    events: [
      ev(1, "attempt 1: agent is working…"),
      ev(5, "attempt 1: failed — Failed holdout scenarios: A1"),
      ev(5, "judge: A1 failed in attempt 1. Asking the judge whether the test, the implementation or the spec is wrong"),
      ev(5, "attempt judge: judge is working…"),
      ev(6, "judge: no readable verdict.json. Continuing without it"),
      ev(6, "attempt 2: agent is working…"),
      ev(10, "attempt 2: failed — Failed holdout scenarios: A2"),
      ev(10, "judge: A2 failed in attempt 2. Asking the judge whether the test, the implementation or the spec is wrong"),
      ev(10, "attempt judge: judge is working…"),
      ev(11, "judge: test - / implementation A2 / spec - / unsure -"),
      ev(11, "attempt 3: agent is working…"),
    ],
  });
  assert.equal(tl.judges.length, 2);
  assert.equal(tl.judges[0].verdict, null);
  assert.deepEqual(tl.judges[1].verdict.implementation, ["A2"]);
});

test("timeline / pipeline: waiting for a build slot is its own item, not part of the first stage", () => {
  const ev = (m, msg) => ({ at: iso(m), msg });
  const base = { file: "slot", command: "build", app: "sample-app", target: "3", pid: 1, startedAt: iso(0), maxAttempts: 3 };
  const waiting = { ...base, running: true, events: [ev(0, "waiting for a free build slot (3 in use: #1 build, #2 resume, main regress; at most 3 at once)")] };
  const items = pipeline(waiting, { now: at(7) });
  assert.deepEqual(items.map((x) => [x.label, x.status]), [["waiting for slot", "current"]]);
  assert.equal(items[0].ms, min(7));
  assert.equal(estimate(waiting, [], { now: at(7), minHistory: 0 }), null);

  const started = { ...base, running: true, events: [...waiting.events, ev(20, "got build slot 2/3 after waiting 20m"), ev(21, "issue #3: x")] };
  const tl = timeline(started, at(25));
  assert.deepEqual(tl.slotWait, { start: at(0), end: at(20) });
  assert.equal(tl.segments[0].start, at(20)); // spec starts once the slot is held
  const strip = pipeline(started, { now: at(25), tl });
  assert.deepEqual(strip.slice(0, 2).map((x) => [x.stage, x.status, x.ms]), [["slot", "done", min(20)], ["spec", "current", min(5)]]);
});

test("timeline: judge and re-scoring", () => {
  const tl = timeline(judgedBuild());
  assert.equal(tl.judges.length, 1);
  assert.deepEqual(tl.judges[0].verdict.test, ["A1"]);
  assert.equal(tl.judges[0].testsFixed, true);
  const rows = attemptHistory(tl);
  assert.deepEqual(rows.map((r) => [r.label, r.note, r.mark, r.text]), [
    ["attempt 1", "", "✗", "failing: A1, A2"],
    ["attempt 2", "", "✗", "gates failed"],
    ["attempt 3", "", "✗", "failing: A1"],
    ["judge", undefined, "◆", "test: A1 → tests fixed"],
    ["attempt 3", "re-scored (corrected tests)", "✓", "passed"],
    ["attempt 3", "re-scored (new main)", "✓", "passed"],
  ]);
  assert.deepEqual(rows[0].steps, ["AI 10m", "gates 3m", "holdout 2m"]);
  const items = pipeline(judgedBuild());
  assert.deepEqual(items.map((x) => x.label), ["spec", "holdout", "attempt 3/3", "judge", "merge", "deploy"]);
  assert.equal(items.find((x) => x.stage === "judge").ms, min(3));
  assert.equal(renderHistory(rows, { c })[0], "    attempt 1  AI 10m  gates 3m  holdout 2m  ✗ failing: A1, A2");
});

test("stageMedians: medians per stage and per attempt step", () => {
  const med = stageMedians([passingBuild({ ai: 10 }), passingBuild({ ai: 20 }), passingBuild({ ai: 30 })]);
  assert.equal(med["attempt.ai"], min(20));
  assert.equal(med["attempt.gates"], min(3));
  assert.equal(med.holdout, min(4));
});

test("estimate: needs enough history, then adds up what's left", () => {
  const past = [passingBuild({ ai: 10, file: "a" }), passingBuild({ ai: 20, file: "b" }), passingBuild({ ai: 30, file: "c" })];
  const run = runningBuild(8, { ai: 20 }); // AI working since minute 5
  const now = at(9);
  assert.equal(estimate(run, [run, ...past.slice(0, 2)], { now }), null);
  const est = estimate(run, [run, ...past], { now, items: pipeline(run, { now, regressAfterMerge: true }) });
  // attempt: AI 20 - 4 + gates 3 + holdout 4 = 23; then merge 0.5 + deploy 0.1 + regress 17.4
  assert.equal(est.stageMs, min(23));
  assert.equal(Math.round(est.totalMs / 1000), 23 * 60 + 30 + 6 + 17.4 * 60);
  assert.equal(est.samples, 3);
  assert.match(renderEstimate(est, { c }), /^est\. ~23m left in attempt 1\/3 · ~41m left overall \(median of 3 past runs\)$/);
  assert.equal(estimate({ ...run, running: false }, past, { now }), null);
});

test("history: a phase stopped by the watchdog says so", () => {
  const run = runningBuild(8);
  run.events = [...run.events,
    { at: iso(40), msg: "agent produced no output for 10 minutes, so it was stopped. Retrying" },
    { at: iso(41), msg: "attempt 1: failed — Failed holdout scenarios: A1" }];
  const rows = attemptHistory(timeline(run, at(42)));
  assert.equal(rows[0].text, "failing: A1 (stopped: agent: no output for 10 min)");
});

test("stall: levels and the line", () => {
  assert.equal(stallLevel(min(60), 0), "ok"); // watchdog off
  assert.equal(stallLevel(min(4), 10), "ok");
  assert.equal(stallLevel(min(5), 10), "warn");
  assert.equal(stallLevel(min(9), 10), "danger");
  assert.equal(renderActivity(min(2), 10, { c }), "◦ last activity 2 min ago");
  assert.equal(renderActivity(min(6), 10, { c }), "! last activity 6 min ago (counts as stalled at 10 min)");
  assert.match(renderActivity(min(9.5), 10, { c }), /^!! /);
});

test("lastRunActivity: the newest of the last event and the report files", () => {
  const dir = mkdtempSync(join(tmpdir(), "progress-"));
  const run = { startedAt: iso(0), events: [{ at: iso(1), msg: "x" }], reportDir: dir };
  assert.equal(lastRunActivity(run), at(1));
  writeFileSync(join(dir, "agent.log"), "");
  utimesSync(join(dir, "agent.log"), new Date(at(3)), new Date(at(3)));
  assert.equal(lastRunActivity(run), at(3));
});

test("appSettings: stallMinutes and regressAfterMerge, with defaults", () => {
  const root = mkdtempSync(join(tmpdir(), "progress-"));
  assert.deepEqual(appSettings(root, "none"), { stallMinutes: 10, regressAfterMerge: false });
  const { mkdirSync } = process.getBuiltinModule("node:fs");
  mkdirSync(join(root, "apps"));
  writeFileSync(join(root, "apps", "x.yaml"), "repo: a/b\nstallMinutes: 20 # minutes\nregressAfterMerge: true\n");
  assert.deepEqual(appSettings(root, "x"), { stallMinutes: 20, regressAfterMerge: true });
  writeFileSync(join(root, "apps", "off.yaml"), "stallMinutes: 0\n");
  assert.equal(appSettings(root, "off").stallMinutes, 0);
});

test("queue: waiting items say what they wait for", () => {
  const q = {
    command: "queue", app: "sample-app", parallel: 1, startedAt: iso(0),
    items: [
      { issue: 1, status: "done" }, { issue: 2, status: "running", startedAt: iso(0) },
      { issue: 3, status: "waiting", waitingFor: "#2" }, { issue: 4, status: "waiting", waitingFor: "memory" },
    ],
  };
  assert.deepEqual(renderQueue(q, { c, now: at(5) }), [
    "  sample-app parallel 1 · 1 running · 2 waiting · 1 done · 0 failed",
    "    ▶ #2 running 5m00s",
    "    … #3 waiting for #2",
    "    … #4 waiting for free memory",
    "    ✓ #1",
  ]);
});

test("fmt", () => {
  assert.equal(fmt(45_000), "45s");
  assert.equal(fmt(min(12.5)), "12m");
  assert.equal(fmt(min(12.5), { seconds: true }), "12m30s");
  assert.equal(fmt(min(65)), "1h05m");
});

test("attempts beyond maxAttempts: the label shows the extra ones, and the history lists every attempt", () => {
  const ev = (x, msg) => ({ at: iso(x), msg });
  const run = {
    file: "extended", command: "run", app: "sample-app", target: "7", pid: 1, startedAt: iso(0), maxAttempts: 3,
    result: "failed", finishedAt: iso(60),
    events: [
      ...[1, 2, 3, 4].flatMap((n) => [
        ev(n * 10, `attempt ${n}: agent is working…`),
        ev(n * 10 + 5, "gates: lint / types / unit / E2E"),
        ev(n * 10 + 7, "holdout: acceptance tests (5 IDs of specs/001-thing.md + @golden)"),
        ev(n * 10 + 9, `attempt ${n}: failed — Failed holdout scenarios: ${["A1", "A2", "A3", "A4"].slice(0, 5 - n).join(", ")}`),
      ]),
      ev(39.5, "attempt 3: still improving (failing 3 → 2); allowing one more attempt (4 of max 6)"),
      ev(49.5, "attempt 4: not extending: failing 1, not fewer than the best earlier attempt (1)"),
      ev(50, "Finished without passing. Draft PR: https://example.com/app/pull/3"),
    ],
  };
  assert.equal(pipeline(run).find((x) => x.stage === "attempt").label, "attempt 4/3+1");
  assert.deepEqual(attemptHistory(timeline(run)).map((r) => r.label), ["attempt 1", "attempt 2", "attempt 3", "attempt 4"]);
  assert.deepEqual(classify("attempt 3: still improving (failing 3 → 2); allowing one more attempt (4 of max 6)"), {});
  assert.equal(attemptLabel(2, { maxAttempts: 3, events: [] }), "2/3");
  assert.equal(attemptLabel(4, { maxAttempts: 3 }), "4/3+");
  assert.equal(attemptLabel(1, {}), "1/?");
});

test("stageLabel: short stage keys get readable names; a heavy-slot wait is not taken for a build-slot wait", () => {
  assert.equal(stageLabel("waiting-slot"), "waiting for slot");
  assert.equal(stageLabel("waiting-heavy"), "waiting (heavy)");
  assert.equal(stageLabel("gates"), "gates");
  assert.equal(stageLabel(undefined), "");
  assert.deepEqual(classify("waiting for a heavy slot for gates (1 in use: #7 gates; at most 1 at once)"), {});
  assert.deepEqual(classify("got heavy slot 1/1 for gates after waiting 2m"), {});
});

test("classify: merging a moved base before an attempt belongs to the attempt stage", () => {
  assert.deepEqual(classify("origin/main moved (abc1234 → def5678): merging it in before attempt 3"), { stage: "attempt" });
  assert.deepEqual(classify("origin/main moved (abc1234 → def5678): merging it in before re-scoring attempt 2"), { stage: "attempt" });
});
