import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  computeStats, dur, errorCause, failureCause, ghIssueInfo, humanStopOf, isWaitLine, median, parseArgs, parseRun, percentile, phaseOf,
  readRuns, renderStats, statsMain, computeSeries, renderSeries, bucketStarts, width, parseTime, isIsoTime, compareSplit, computeCompare, renderCompare, blindforgeCommit, localTime,
  parseDuration, parseSlo, sloEvents, evaluateSli, computeSlo, renderSlo, regressScopeOf,
} from "../bin/stats.mjs";

// Synthetic runs of an imaginary app "sample-app" (IDs A1, A2 …), minutes from T0
const T0 = Date.parse("2026-03-02T00:00:00Z");
const iso = (min) => new Date(T0 + min * 60_000).toISOString();
const MIN = 60_000;
const DAY = 24 * 60 * MIN;

function runFile(command, target, start, events, { end = null, result = end === null ? undefined : "ok", app = "sample-app" } = {}) {
  return {
    file: `${app}-${command}-${target}-${start}.json`, command, app, target: String(target), pid: 1, startedAt: iso(start),
    stage: end === null ? "AI working" : "done", result, finishedAt: end === null ? undefined : iso(end),
    events: events.map(([min, msg]) => ({ at: iso(min), msg })),
  };
}

// Issue 1: passes on the first attempt and merges (first pass)
const firstPass = runFile("build", 1, 0, [
  [0, "issue #1: add a thing"],
  [1, "attempt 1: holdout-writer is working…"],
  [3, "holdout: acceptance tests (2 new tests against the unimplemented app)"],
  [4, "attempt 1: reviewing results against the unimplemented app (2 failing, 0 passing already)"],
  [5, "Merged the holdout: https://example.com/holdout/pull/1"],
  [5, "attempt 1: agent is working…"],
  [15, "gates: lint / types / unit / E2E"],
  [18, "holdout: acceptance tests (2 IDs of specs/001-thing.md + @golden)"],
  [20, "attempt 1: passed"],
  [21, "Merged: https://example.com/app/pull/2"],
], { end: 22 });

// Issue 2: gates fail, holdout fails, the judge says the test is wrong, then it runs out of attempts.
// A person fixes things and resumes 60 minutes later; the resume merges
const draft = runFile("build", 2, 0, [
  [0, "attempt 1: agent is working…"],
  [10, "gates: lint / types / unit / E2E"],
  [12, "attempt 1: failed — Failed: gates (one of lint / typecheck / test / e2e)"],
  [12, "attempt 2: agent is working…"],
  [20, "gates: lint / types / unit / E2E"],
  [22, "holdout: acceptance tests (2 IDs of specs/002-other.md + @golden)"],
  [25, "attempt 2: failed — Failed holdout scenarios: A1"],
  [25, "judge: A1 failed in two attempts in a row. Asking the judge whether the test, the implementation or the spec is wrong"],
  [25, "attempt judge: judge is working…"],
  [26, "judge: test A1 / implementation - / spec - / unsure -"],
  [26, "attempt 3: agent is working…"],
  [30, "gates: lint / types / unit / E2E"],
  [31, "holdout: acceptance tests (2 IDs of specs/002-other.md + @golden)"],
  [33, "attempt 3: failed — Failed holdout scenarios when repeated (intermittent): A2"],
  [34, "Finished without passing. Draft PR: https://example.com/app/pull/3"],
], { end: 34, result: "failed" });
const resumed = runFile("resume", 2, 94, [
  [94, "issue #2: resuming from https://example.com/app/pull/3"],
  [95, "attempt 1: scoring the existing implementation"],
  [95, "gates: lint / types / unit / E2E"],
  [97, "holdout: acceptance tests (2 IDs of specs/002-other.md + @golden)"],
  [99, "attempt 1: passed"],
  [100, "Merged: https://example.com/app/pull/3"],
], { end: 101 });

// Issue 3: the holdout can't run twice (infrastructure), after an output stall that was retried
const infra = runFile("build", 3, 200, [
  [200, "attempt 1: agent is working…"],
  [215, "agent produced no output for 15 minutes, so it was stopped. Retrying"],
  [230, "gates: lint / types / unit / E2E"],
  [232, "holdout: acceptance tests (2 IDs of specs/003-x.md + @golden)"],
  [240, "Could not run the holdout: the app did not start (e.g. dependency install failed) (infrastructure). Retrying"],
  [241, "holdout: acceptance tests (2 IDs of specs/003-x.md + @golden)"],
  [250, "Could not run the holdout: the app did not start (e.g. dependency install failed) (infrastructure)."],
  [250, "Error: Could not run the holdout twice. Logs: /tmp/x/compose.log"],
], { end: 250, result: "error" });

// Issue 4: still running (no finishedAt), with an unknown line
const running = runFile("build", 4, 300, [
  [300, "attempt 1: agent is working…"],
  [301, "something nobody has seen before"],
  [302, "attempt 1: agent is working…"],
]);

// Issue 5: exception paths: waits for a person, who merges by hand (only gh knows)
const exception = runFile("build", 5, 400, [
  [400, "attempt 1: agent is working…"],
  [410, "gates: lint / types / unit / E2E"],
  [412, "holdout: acceptance tests (2 IDs of specs/005-y.md + @golden)"],
  [414, "attempt 1: passed"],
  [415, "Hit exception paths; waiting for approval: https://example.com/app/pull/6"],
], { end: 415 });

const ALL = [firstPass, draft, resumed, infra, running, exception];
const NOW = T0 + 2 * DAY;

test("parseRun: every judge call in a run counts", () => {
  const raw = runFile("build", 9, 0, [
    [0, "attempt 1: agent is working…"],
    [5, "attempt 1: failed — Failed holdout scenarios: A1, A2"],
    [5, "judge: A1, A2 failed in attempt 1. Asking the judge whether the test, the implementation or the spec is wrong"],
    [5, "attempt judge: judge is working…"],
    [6, "judge: test A1 / implementation A2 / spec - / unsure -"],
    [6, "attempt 2: agent is working…"],
    [10, "attempt 2: failed — Failed holdout scenarios: A2, A3"],
    [10, "judge: A2, A3 failed in attempt 2. Asking the judge whether the test, the implementation or the spec is wrong"],
    [10, "attempt judge: judge is working…"],
    [11, "judge: test - / implementation A2, A3 / spec - / unsure -"],
  ], { end: 12, result: "failed" });
  const run = parseRun(raw);
  assert.equal(run.judges.length, 2);
  assert.deepEqual(run.judges.map((j) => j.implementation), [["A2"], ["A2", "A3"]]);
  assert.equal(run.phases.filter((p) => p.phase === "judge").length, 2);
  const s = computeStats([raw], { app: "sample-app", since: T0, now: NOW });
  assert.deepEqual(s.wastedAttempts.judgeVerdicts, { runs: 2, test: 1, implementation: 2, spec: 0, unsure: 0 });
  assert.equal(s.phases.judge.count, 2);
});

test("phaseOf / humanStopOf / failureCause / errorCause classify each line kind", () => {
  assert.equal(phaseOf("attempt 2: agent is working…"), "agent");
  assert.equal(phaseOf("attempt 1: holdout-writer is working…"), "holdout-writer");
  assert.equal(phaseOf("attempt judge: judge is working…"), "judge");
  assert.equal(phaseOf("gates: lint / types / unit / E2E"), "gates");
  assert.equal(phaseOf("gates: only e2e tests in files this attempt didn't change failed (a.spec.ts). Running the gates once more"), "gates");
  assert.equal(phaseOf("holdout: acceptance tests (3 new tests against the unimplemented app)"), "holdout-writer");
  assert.equal(phaseOf("holdout: acceptance tests (this spec's tests 3 more times, no retries)"), "holdout");
  assert.equal(phaseOf("Merged: https://example.com/app/pull/1"), null);

  assert.equal(humanStopOf("Hit exception paths; waiting for approval: https://example.com/p/1"), "approval");
  assert.equal(humanStopOf("judge: waiting for a human: https://example.com/p/1"), "judge");
  assert.equal(humanStopOf("judge: spec problem. Spec PR: https://example.com/p/2. Draft: https://example.com/p/1"), "spec");
  assert.equal(humanStopOf("Finished without passing. Draft PR: https://example.com/p/1"), "draft");
  assert.equal(humanStopOf("The holdout had 0 scenarios; waiting for a human to check: https://example.com/p/1"), "empty-holdout");
  assert.equal(humanStopOf("Conflicts with the new main. Draft PR: https://example.com/p/1"), "conflict");
  assert.equal(humanStopOf("Merged the holdout: https://example.com/p/1"), null);

  assert.equal(failureCause("Failed: gates (one of lint / typecheck / test / e2e)"), "gates");
  assert.equal(failureCause("Failed holdout scenarios: A1, A2"), "holdout");
  assert.equal(failureCause("Failed holdout scenarios when repeated (intermittent): A1"), "flaky");
  assert.equal(failureCause("something else"), "other");

  assert.equal(errorCause("Error: Could not run the holdout twice. Logs: x"), "infra");
  assert.equal(errorCause("Error: agent produced no output for 15 minutes twice. Log: x"), "stall");
  assert.equal(errorCause("Error: holdout-writer did not finish within 60 minutes twice. Log: x"), "stall");
  assert.equal(errorCause("Error: gates failed twice: Docker did not answer. Log: x"), "infra");
  assert.equal(errorCause("Error: Command failed: gh repo clone example/app /tmp/x"), "infra");
  assert.equal(errorCause("Error: No open PR for blindforge/issue-9. Run blindforge build to start from scratch"), "other");
});

test("parseRun: phase durations run from the start line to the next event, and the last one to finishedAt", () => {
  const r = parseRun(firstPass);
  const d = r.phases.map((p) => [p.phase, (p.end - p.start) / MIN]);
  assert.deepEqual(d, [["holdout-writer", 2], ["holdout-writer", 1], ["agent", 10], ["gates", 3], ["holdout", 2]]);
  assert.equal(r.mergedAt, Date.parse(iso(21)));
  assert.deepEqual(r.attempts.map((a) => [a.n, a.kind, a.outcome]), [[1, "agent", "passed"]]);
  assert.equal(r.issue, "1");
});

test("parseRun: retry lines keep the phase going; infra and stall incidents are counted; the error stops the attempt", () => {
  const r = parseRun(infra);
  const agent = r.phases.find((p) => p.phase === "agent");
  assert.equal((agent.end - agent.start) / MIN, 30); // the stall's "Retrying" didn't end it
  assert.deepEqual(r.incidents.map((i) => i.kind), ["stall", "infra", "infra"]);
  assert.equal(r.stopped, "infra");
  assert.deepEqual(r.attempts.map((a) => [a.outcome, a.cause]), [["stopped", "infra"]]);
  assert.deepEqual(r.humanStops, []); // an infrastructure stop isn't a person's turn
});

test("parseRun: an error that isn't infrastructure waits for a person; a run still going leaves its last phase open", () => {
  const err = parseRun(runFile("resume", 9, 0, [[0, "Error: No open PR for blindforge/issue-9. Run blindforge build"]], { end: 0, result: "error" }));
  assert.equal(err.stopped, "other");
  assert.deepEqual(err.humanStops.map((s) => s.kind), ["error"]);

  const r = parseRun(running);
  assert.equal(r.done, false);
  assert.equal(r.phases.at(-1).end, null);
  assert.equal(r.phases[0].end, Date.parse(iso(301))); // the unknown line ends the phase
  assert.deepEqual(r.attempts.map((a) => a.outcome), ["open", "open"]);
});

test("parseRun: robust to missing events, bad timestamps and non-issue runs", () => {
  assert.deepEqual(parseRun({ command: "deploy", app: "sample-app", target: "main", startedAt: iso(0) }).phases, []);
  assert.equal(parseRun({ command: "regress", target: "main", events: [] }).issue, null);
  const r = parseRun({ command: "build", target: "7", startedAt: iso(0), events: [{ at: "nope", msg: "attempt 1: agent is working…" }, { msg: null }] });
  assert.deepEqual(r.attempts, []);
});

test("median / percentile / dur / width", () => {
  assert.equal(median([]), null);
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([1, 2, 3, 4]), 2.5);
  assert.equal(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 90), 9);
  assert.equal(percentile([5], 90), 5);
  assert.equal(dur(null), "-");
  assert.equal(dur(30_000), "30s");
  assert.equal(dur(12 * MIN), "12m");
  assert.equal(dur(125 * MIN), "2h05m");
  assert.equal(dur(2 * DAY + 4 * 60 * MIN), "2d04h");
  assert.equal(width("abc"), 3);
  assert.equal(width("マージ"), 6);
});

test("computeStats: lead time, first pass, attempts, wasted attempts by cause, phases, human wait, infra stops", () => {
  const s = computeStats(ALL, { app: "sample-app", since: T0, now: NOW });
  // Merged: #1 (22 → 21 min) and #2 (0 → 100 min). #5 merged by hand isn't visible without gh. Open: #3, #4, #5
  assert.equal(s.leadTime.merged, 2);
  assert.equal(s.leadTime.open, 3);
  assert.equal(s.leadTime.medianMs, (21 + 100) / 2 * MIN);
  assert.equal(s.leadTime.p90Ms, 100 * MIN);
  assert.deepEqual(s.firstPass, { merged: 2, firstPass: 1, rate: 0.5 });
  // #1: 1 agent attempt; #2: 3 in the build (the resume only scored)
  assert.deepEqual(s.attemptsPerMerged, { median: 2, mean: 2 });

  const w = s.wastedAttempts;
  assert.equal(w.attempts, 1 + 3 + 1 + 2 + 1);
  assert.equal(w.wasted, 4);
  assert.deepEqual(w.byCause, { infra: 1, stall: 0, flaky: 1, gates: 1, holdout: 1, other: 0 });
  assert.equal(w.share.gates, 0.25);
  assert.deepEqual(w.incidents, { infra: 2, stall: 1, flaky: 0 });
  assert.deepEqual(w.judgeVerdicts, { runs: 1, test: 1, implementation: 0, spec: 0, unsure: 0 });

  assert.equal(s.phases.judge.count, 1);
  assert.equal(s.phases.judge.totalMs, MIN);
  assert.equal(s.phases.agent.count, 1 + 3 + 1 + 1 + 1); // #4's last agent phase is still open
  assert.equal(s.phases.gates.medianMs, 2 * MIN);

  // #2 waited 60 minutes (draft at 34 → resume at 94). #5 still waits (approval at 415)
  assert.equal(s.humanWait.closed, 1);
  assert.equal(s.humanWait.totalMs, 60 * MIN);
  assert.equal(s.humanWait.open, 1);
  assert.equal(s.humanWait.openMs, NOW - Date.parse(iso(415)));
  assert.deepEqual(s.humanWait.byKind, { draft: 1, approval: 1 });

  assert.deepEqual(s.stoppedByInfra, { runs: 1, infra: 1, stall: 0 });
  assert.deepEqual(s.runs, { total: 6, unfinished: 1, abandoned: 0 });
});

test("computeStats: gh's closedAt counts as the merge and ends the wait", () => {
  const issueInfo = new Map([["5", { closedAt: iso(475) }]]);
  const s = computeStats(ALL, { app: "sample-app", since: T0, now: NOW, issueInfo });
  assert.equal(s.leadTime.merged, 3);
  assert.equal(s.humanWait.closed, 2);
  assert.equal(s.humanWait.totalMs, 120 * MIN);
  assert.equal(s.humanWait.open, 0);
  assert.equal(s.issues.find((i) => i.issue === "5").leadMs, 75 * MIN);
  // closedAt before the first run is ignored
  const early = computeStats(ALL, { app: "sample-app", since: T0, now: NOW, issueInfo: new Map([["1", { closedAt: iso(-10) }]]) });
  assert.equal(early.issues.find((i) => i.issue === "1").leadMs, 21 * MIN);
});

test("computeStats: --since keeps run-level numbers in the window, but lead time counts from the issue's first run", () => {
  const since = T0 + 90 * MIN; // after #1 and #2's build, before #2's resume
  const s = computeStats(ALL, { app: "sample-app", since, now: NOW });
  assert.equal(s.leadTime.merged, 1); // only #2 merged in the window
  assert.equal(s.leadTime.medianMs, 100 * MIN); // from the build at 0, before the window
  assert.equal(s.firstPass.firstPass, 0);
  assert.equal(s.wastedAttempts.attempts, 1 + 2 + 1); // #3, #4, #5 (the resume only scored)
  assert.equal(s.humanWait.count, 1); // the draft stop at 34 is before the window
  // Another app's runs are left out
  assert.equal(computeStats(ALL, { app: "other-app", since: T0, now: NOW }).runs.total, 0);
});

test("renderStats prints every KPI; parseArgs; statsMain reads a state dir and prints JSON", () => {
  const text = renderStats(computeStats(ALL, { app: "sample-app", since: T0, now: NOW }));
  for (const n of ["1.", "2.", "3.", "4.", "5.", "6.", "7."]) assert.match(text, new RegExp(`^${n.replace(".", "\\.")} `, "m"));
  assert.match(text, /holdout-writer/);

  const now = Date.parse("2026-03-10T00:00:00Z");
  assert.equal(parseArgs(["sample-app"], now).since, now - 7 * DAY);
  assert.equal(parseArgs(["sample-app", "--since", "3d"], now).since, now - 3 * DAY);
  assert.deepEqual(parseArgs(["sample-app", "--since", "2026-03-01", "--json", "--gh", "--state-dir", "/x"], now),
    { app: "sample-app", since: Date.parse("2026-03-01"), until: null, compare: null, json: true, gh: true, stateDir: "/x", slo: false, check: false, windowGiven: true, by: null });
  assert.throws(() => parseArgs([], now), /usage/);
  assert.throws(() => parseArgs(["a", "--since", "someday"], now), /not a date/);
  assert.throws(() => parseArgs(["a", "--bogus"], now), /unknown option/);
  assert.equal(parseArgs(["a"], now).gh, false);
  assert.equal(parseArgs(["a", "--slo"], now).gh, true);
  assert.equal(parseArgs(["a", "--slo", "--no-gh"], now).gh, false);

  const dir = mkdtempSync(join(tmpdir(), "stats-test-"));
  try {
    ALL.forEach((r, i) => writeFileSync(join(dir, `r${i}.json`), JSON.stringify(r)));
    writeFileSync(join(dir, "broken.json"), "{");
    writeFileSync(join(dir, "flaky.jsonl"), "{}\n");
    assert.equal(readRuns(dir).length, ALL.length);
    // A run without a result whose process is gone counts as abandoned, not unfinished; the file is left alone
    const unfinished = readRuns(dir, { alive: () => false }).filter((r) => r.abandoned);
    assert.ok(unfinished.length >= 1);
    assert.ok(unfinished.every((r) => !r.result && !r.finishedAt));
    assert.equal(readRuns(dir, { alive: () => true }).filter((r) => r.abandoned).length, 0);
    const s = computeStats(readRuns(dir, { alive: () => false }), { app: "sample-app", since: Date.parse(iso(0)), now: NOW });
    assert.equal(s.runs.unfinished, 0);
    assert.ok(s.runs.abandoned >= 1);
    assert.match(renderStats(s), /放棄 \d+/);
    let printed = "";
    const code = statsMain("/nonexistent", ["sample-app", "--since", iso(0), "--json", "--state-dir", dir], { now: NOW, out: (s) => (printed = s) });
    assert.equal(code, 0);
    assert.equal(JSON.parse(printed).leadTime.merged, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ghIssueInfo: one list call for the closed issues, only the ones asked for", () => {
  const calls = [];
  const exec = (_cmd, args) => {
    calls.push(args[1]);
    return JSON.stringify([{ number: 1, closedAt: iso(5) }, { number: 9, closedAt: iso(6) }]);
  };
  const info = ghIssueInfo("example/app", ["1", "2"], { exec });
  assert.deepEqual([...info], [["1", { closedAt: iso(5) }]]);
  assert.deepEqual(calls, ["list"]);
});

test("ghIssueInfo: when the list fails, one lookup per issue; closed issues only; a failed lookup is skipped", () => {
  const exec = (_cmd, args) => {
    const n = args[2];
    if (n === "1") return JSON.stringify({ state: "CLOSED", closedAt: iso(5) });
    if (n === "2") return JSON.stringify({ state: "OPEN", closedAt: null });
    throw new Error("offline");
  };
  const info = ghIssueInfo("example/app", ["1", "2", "3"], { exec });
  assert.deepEqual([...info], [["1", { closedAt: iso(5) }]]);
});

test("parseRun / computeStats: attempts beyond maxAttempts are counted like any other, and the extensions are counted", () => {
  const raw = runFile("build", 8, 0, [
    ...[1, 2, 3, 4].flatMap((n) => [
      [n * 10, `attempt ${n}: agent is working…`],
      [n * 10 + 5, `attempt ${n}: failed — Failed holdout scenarios: ${["A1", "A2", "A3", "A4"].slice(0, 5 - n).join(", ")}`],
    ]),
    [35, "attempt 3: still improving (failing 3 → 2); allowing one more attempt (4 of max 6)"],
    [50, "attempt 5: agent is working…"],
    [55, "attempt 5: passed"],
    [56, "Merged: https://example.com/app/pull/4"],
  ], { end: 57 });
  const run = parseRun(raw);
  assert.deepEqual(run.attempts.map((a) => [a.n, a.outcome]), [[1, "failed"], [2, "failed"], [3, "failed"], [4, "failed"], [5, "passed"]]);
  assert.equal(run.extensions, 1);
  const s = computeStats([raw], { app: "sample-app", since: T0, now: NOW });
  assert.deepEqual(s.extraAttempts, { granted: 1, runs: 1 });
  assert.equal(s.wastedAttempts.attempts, 5);
  assert.match(renderStats(s), /maxAttempts 超えの追加\s+1 回（1 run）/);
  assert.doesNotMatch(renderStats(computeStats(ALL, { app: "sample-app", since: T0, now: NOW })), /maxAttempts 超え/);
});

test("parseRun / computeStats: waits for build and heavy slots end the phase before them and count toward no phase", () => {
  const raw = runFile("build", 9, 0, [
    [0, "waiting for a free build slot (2 in use: #7 build, #8 resume; at most 2 at once)"],
    [10, "got build slot 1/2 after waiting 10m"],
    [10, "issue #9: a thing"],
    [11, "attempt 1: agent is working…"],
    [21, "waiting for a heavy slot for gates (1 in use: #7 gates; at most 1 at once)"],
    [26, "still waiting for a heavy slot for gates (5m; in use: #7 gates)"],
    [28, "got heavy slot 1/1 for gates after waiting 7m"],
    [28, "gates: lint / types / unit / E2E"],
    [31, "waiting for a heavy slot for holdout (1 in use: #8 holdout; at most 1 at once)"],
    [33, "got heavy slot 1/1 for holdout after waiting 2m"],
    [33, "holdout: acceptance tests (2 IDs of specs/009-thing.md + @golden)"],
    [36, "attempt 1: passed"],
  ], { end: 37 });
  Object.assign(raw, { slotWaitMs: 10 * MIN, heavyWaitMs: 9 * MIN });
  const r = parseRun(raw);
  assert.deepEqual(r.phases.map((p) => [p.phase, (p.end - p.start) / MIN]), [["agent", 10], ["gates", 3], ["holdout", 3]]);
  assert.equal(r.slotWaitMs, 10 * MIN);
  assert.equal(r.heavyWaitMs, 9 * MIN);
  assert.deepEqual(r.incidents, []);
  for (const m of ["waiting for a heavy slot for gates (x)", "still waiting for a heavy slot for regress (5m)", "got heavy slot 2/2 for holdout after waiting 1m",
    "waiting for a free build slot (x)", "got build slot 1/2 after waiting 3m"]) assert.equal(isWaitLine(m), true, m);
  assert.equal(isWaitLine("gates: lint / types / unit / E2E"), false);

  // Every run of the app counts (regress too); runs that never waited don't
  const regress = runFile("regress", "main", 40, [[40, "regress: every hidden test against example/app@abc"]], { end: 50 });
  regress.heavyWaitMs = 3 * MIN;
  const s = computeStats([raw, regress, firstPass], { app: "sample-app", since: T0, now: NOW });
  assert.deepEqual(s.slotWait.build, { runs: 1, totalMs: 10 * MIN, medianMs: 10 * MIN });
  assert.deepEqual(s.slotWait.heavy, { runs: 2, totalMs: 12 * MIN, medianMs: 6 * MIN });
  assert.equal(s.phases.gates.totalMs, (3 + 3) * MIN); // this run's 3 min + firstPass's 3 min, no wait in them
  const text = renderStats(s);
  assert.match(text, /^8\. スロット待ち/m);
  assert.match(text, /heavy スロット\s+12m \/ 6m \/ 2/);
  assert.match(renderStats(computeStats(ALL, { app: "sample-app", since: T0, now: NOW })), /heavy スロット\s+0s \/ - \/ 0/);
});

test("agent の e2e: the run files' agentE2e counts add up under the phases; runs without them don't count", () => {
  const a = runFile("build", 21, 0, [[0, "issue #21: a thing"], [1, "attempt 1: agent is working…"]], { end: 10 });
  a.agentE2e = { attempts: 2, runs: 9, ms: 9 * MIN };
  const b = runFile("build", 22, 0, [[0, "issue #22: a thing"], [1, "attempt 1: agent is working…"]], { end: 10 });
  b.agentE2e = { attempts: 1, runs: 3, ms: 3 * MIN };
  const old = runFile("build", 23, 0, [[0, "issue #23: a thing"]], { end: 10 }); // from before it was recorded
  assert.deepEqual(parseRun(old).agentE2e, { attempts: 0, runs: 0, ms: 0 });
  assert.deepEqual(parseRun({ ...old, agentE2e: { attempts: "x", runs: -1 } }).agentE2e, { attempts: 0, runs: 0, ms: 0 });
  const s = computeStats([a, b, old], { app: "sample-app", since: T0, now: NOW });
  assert.deepEqual(s.agentE2e, { attempts: 3, runs: 12, totalMs: 12 * MIN, perAttempt: 4 });
  assert.match(renderStats(s), /^5\. フェーズごと[^]*\n  agent の e2e\s+12 回 \/ 12m（試行あたり 4\.0 回）\n\n6\./m);
  // Nothing recorded: no line
  assert.doesNotMatch(renderStats(computeStats(ALL, { app: "sample-app", since: T0, now: NOW })), /agent の e2e/);
});

test("parseTime / parseArgs: --since and --until take an ISO date-time (local without a zone), a date or <N>d", () => {
  const now = Date.parse("2026-03-10T00:00:00Z");
  assert.equal(parseTime("2026-01-02T13:40", now, "--since"), new Date(2026, 0, 2, 13, 40).getTime());
  assert.equal(parseTime("2026-01-02T13:40Z", now, "--since"), Date.UTC(2026, 0, 2, 13, 40));
  assert.equal(parseTime("2026-01-02T13:40:30+09:00", now, "--since"), Date.UTC(2026, 0, 2, 4, 40, 30));
  assert.equal(parseTime("2026-01-02", now, "--since"), Date.UTC(2026, 0, 2));
  assert.equal(parseTime("3d", now, "--until"), now - 3 * DAY);
  assert.throws(() => parseTime("someday", now, "--until"), /--until: not a date/);
  for (const v of ["2026-01-02", "2026-01-02T13:40", "2026-01-02T13:40:00Z"]) assert.equal(isIsoTime(v), true, v);
  for (const v of ["main", "abc1234", "HEAD~3", "v1.2.3", "2026-13-45"]) assert.equal(isIsoTime(v), false, v);

  const o = parseArgs(["sample-app", "--since", "2026-03-01T09:00Z", "--until", "2026-03-02T09:00Z", "--compare", "abc1234"], now);
  assert.deepEqual([o.since, o.until, o.compare], [Date.UTC(2026, 2, 1, 9), Date.UTC(2026, 2, 2, 9), "abc1234"]);
  assert.throws(() => parseArgs(["a", "--since", "2026-03-02", "--until", "2026-03-01"], now), /before --since/);
  assert.throws(() => parseArgs(["a", "--compare"], now), /needs a value/);
  assert.equal(localTime(new Date(2026, 0, 2).toISOString()), "2026-01-02");
  assert.equal(localTime(new Date(2026, 0, 2, 13, 40).toISOString()), "2026-01-02 13:40");
});

test("computeStats: --until ends the window", () => {
  const s = computeStats(ALL, { app: "sample-app", since: T0, until: T0 + 90 * MIN, now: NOW });
  assert.equal(s.leadTime.merged, 1); // #1 merged at 21; #2 merges at 100, after the window
  assert.equal(s.runs.total, 2); // #1's and #2's builds
  assert.equal(s.until, iso(90));
  assert.equal(s.now, new Date(NOW).toISOString());
  assert.equal(s.humanWait.count, 1); // the draft stop at 34
});

test("compare by time: runs split at the time; issues with runs on both sides count on neither side", () => {
  const at150 = compareSplit(iso(150), { git: () => assert.fail("no git for a time") });
  assert.equal(at150.by, "time");
  const c = computeCompare(ALL, at150, { app: "sample-app", since: T0, now: NOW });
  assert.deepEqual([c.before.runs.total, c.after.runs.total], [3, 3]);
  assert.deepEqual([c.before.leadTime.merged, c.after.leadTime.merged], [2, 0]);
  assert.deepEqual([c.before.wastedAttempts.attempts, c.after.wastedAttempts.attempts], [4, 4]);
  assert.deepEqual([c.before.straddling, c.after.straddling], [0, 0]);
  assert.equal(c.split.at, iso(150));

  // At 50, #2's build is before and its resume after
  const c50 = computeCompare(ALL, compareSplit(iso(50), {}), { app: "sample-app", since: T0, now: NOW });
  assert.deepEqual([c50.before.straddling, c50.after.straddling], [1, 1]);
  assert.deepEqual(c50.before.issues.map((i) => i.issue), ["1"]);
  assert.equal(c50.after.issues.some((i) => i.issue === "2"), false);
  assert.equal(c50.before.wastedAttempts.attempts, 1 + 3); // run-level numbers still count #2's build
  assert.deepEqual(c50.before.humanWait.byKind, { draft: 1 }); // the wait belongs to the run that stopped
  assert.deepEqual(c50.after.humanWait.byKind, { approval: 1 });
});

test("compare by commit: a run's recorded commit decides, by ancestry checked once per commit; else the commit's time", () => {
  const withCommit = (r, c) => ({ ...r, blindforgeCommit: c });
  const runs = [
    withCommit(firstPass, "aaa"), withCommit(draft, "aaa"), // before: aaa doesn't include the ref
    withCommit(resumed, "bbb"), // after, although it started before the ref's time
    infra, // no commit: started at 200, before the ref's time (300)
    withCommit(running, "zzz"), // git doesn't know zzz: by time, 300 → after
    withCommit(exception, "bbb"),
  ];
  const calls = [];
  const git = (args) => {
    calls.push(args.join(" "));
    if (args[0] === "log") {
      if (args.at(-1) !== "abc1234") throw Object.assign(new Error("bad revision"), { status: 128 });
      return `${iso(300).replace(".000Z", "Z")}\n`;
    }
    const commit = args.at(-1);
    if (commit === "bbb") return "";
    throw Object.assign(new Error("no"), { status: commit === "aaa" ? 1 : 128 });
  };
  const split = compareSplit("abc1234", { git });
  assert.equal(split.by, "commit");
  assert.equal(split.at, Date.parse(iso(300)));
  const c = computeCompare(runs, split, { app: "sample-app", since: T0, now: NOW });
  assert.deepEqual(c.before.issues.map((i) => i.issue).sort(), ["1", "3"]);
  assert.deepEqual(c.after.issues.map((i) => i.issue).sort(), ["4", "5"]);
  assert.equal(c.before.straddling, 1); // #2: build on aaa, resume on bbb
  assert.deepEqual([c.before.runs.total, c.after.runs.total], [3, 3]);
  const ancestry = calls.filter((x) => x.startsWith("merge-base"));
  assert.deepEqual(ancestry.sort(), ["merge-base --is-ancestor abc1234 aaa", "merge-base --is-ancestor abc1234 bbb", "merge-base --is-ancestor abc1234 zzz"]);
  assert.deepEqual(c.split, { by: "commit", ref: "abc1234", at: iso(300) });

  assert.throws(() => compareSplit("nope", { git }), /not an ISO time or a commit/);
});

test("renderCompare: before / after / change with arrows, narrow, and (n small) for merge-based numbers", () => {
  const c = computeCompare(ALL, compareSplit(iso(150), {}), { app: "sample-app", since: T0, now: NOW });
  const text = renderCompare(c);
  assert.match(text, /前後の境目: /);
  assert.match(text, /runs: 前 3 \/ 後 3/);
  assert.match(text, /試行の数\s+4\s+4\s+0 →/);
  assert.match(text, /無駄になった試行\s+75%\s+25%\s+-50pt ↓/);
  assert.match(text, /^\s+agent\s+\S+\s+\S+\s+[-+]?\S+ [↑↓→]$/m);
  assert.match(text, /^\s+マージ\s+2\s+0\s+-2 ↓  \(n small\)$/m);
  assert.match(text, /リードタイム 中央値\s+\S+\s+-\s+-  \(n small\)/);
  for (const line of text.split("\n")) assert.ok(width(line) <= 72, line);

  // statsMain --compare --json prints both sides
  const dir = mkdtempSync(join(tmpdir(), "stats-test-"));
  try {
    ALL.forEach((r, i) => writeFileSync(join(dir, `r${i}.json`), JSON.stringify(r)));
    let printed = "";
    statsMain("/nonexistent", ["sample-app", "--since", iso(0), "--compare", iso(150), "--json", "--state-dir", dir], { now: NOW, out: (s) => (printed = s) });
    const j = JSON.parse(printed);
    assert.deepEqual(Object.keys(j), ["split", "before", "after"]);
    assert.equal(j.before.leadTime.merged, 2);
    statsMain("/nonexistent", ["sample-app", "--since", iso(0), "--compare", "abc1234", "--state-dir", dir],
      { now: NOW, out: (s) => (printed = s), git: () => `${iso(150)}\n` });
    assert.match(printed, /前後の境目: commit abc1234/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("blindforgeCommit: the short HEAD of the checkout at root; null outside the top of a checkout", () => {
  const root = mkdtempSync(join(tmpdir(), "bf-root-"));
  try {
    assert.equal(blindforgeCommit(root, { git: () => `${root}\nabc1234\n` }), "abc1234");
    assert.equal(blindforgeCommit(root, { git: () => `${tmpdir()}\nabc1234\n` }), null); // root is inside another repository
    assert.equal(blindforgeCommit(root, { git: () => { throw new Error("not a git repository"); } }), null);
    assert.equal(parseRun({ ...firstPass, blindforgeCommit: "abc1234" }).commit, "abc1234");
    assert.equal(parseRun(firstPass).commit, null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---- SLOs ----

test("parseDuration / parseSlo: durations, defaults, phase order and config errors", () => {
  assert.equal(parseDuration("30m"), 30 * MIN);
  assert.equal(parseDuration("1h30m"), 90 * MIN);
  assert.equal(parseDuration("7d"), 7 * DAY);
  assert.equal(parseDuration("45s"), 45_000);
  for (const v of ["", "30", "m", "3x", "1h 30m", null]) assert.equal(parseDuration(v), null, String(v));

  assert.equal(parseSlo(undefined), null);
  const slo = parseSlo({
    phases: { gates: { within: "12m", target: 0.9 }, agent: { within: "30m", target: 0.9 } },
    leadTime: { within: "3h", target: 0.75 }, infraFree: { target: 0.95 },
  });
  assert.equal(slo.window, "7d");
  assert.equal(slo.windowMs, 7 * DAY);
  assert.deepEqual(slo.slis.map((s) => [s.key, s.withinMs, s.target]),
    [["phases.agent", 30 * MIN, 0.9], ["phases.gates", 12 * MIN, 0.9], ["leadTime", 180 * MIN, 0.75], ["infraFree", null, 0.95]]);
  assert.equal(parseSlo({ window: "30d" }).windowMs, 30 * DAY);

  assert.throws(() => parseSlo({ bogus: {} }), /slo\.bogus: unknown SLO/);
  assert.throws(() => parseSlo({ phases: { deploy: { within: "1m", target: 0.9 } } }), /phases\.deploy: unknown phase/);
  assert.throws(() => parseSlo({ leadTime: { target: 0.9 } }), /leadTime\.within: not a duration/);
  assert.throws(() => parseSlo({ leadTime: { within: "3h", target: 90 } }), /leadTime\.target: a fraction/);
  assert.throws(() => parseSlo({ infraFree: { within: "3h", target: 0.9 } }), /infraFree: takes only target/);
  assert.throws(() => parseSlo({ window: "a week" }), /window: not a duration/);
  assert.throws(() => parseSlo([]), /must be a map/);
});

test("evaluateSli: actual share, ✅/❌ and the error budget (floor((1 − target) × n) bad events allowed)", () => {
  const ev = { leadTime: [...Array(18).fill(MIN), 5 * MIN, 5 * MIN] };
  const at = (target) => evaluateSli({ key: "leadTime", label: "x", within: "2m", withinMs: 2 * MIN, target }, ev);
  // 20 events, 2 bad. 90%: 2 allowed (no float error from (1 − 0.9) × 20), none left
  assert.deepEqual(at(0.9), { key: "leadTime", label: "x", target: 0.9, within: "2m", n: 20, good: 18, bad: 2, actual: 0.9, ok: true, allowedBad: 2, budgetLeft: 0, budgetLeftShare: 0 });
  assert.equal(at(0.8).budgetLeft, 2);
  assert.equal(at(0.8).budgetLeftShare, 0.5);
  assert.deepEqual([at(0.95).ok, at(0.95).budgetLeft, at(0.95).budgetLeftShare], [false, -1, -1]);
  assert.deepEqual([at(1).ok, at(1).allowedBad, at(1).budgetLeftShare], [false, 0, null]);
  const none = evaluateSli({ key: "leadTime", label: "x", within: "2m", withinMs: 2 * MIN, target: 0.9 }, { leadTime: [] });
  assert.deepEqual([none.n, none.actual, none.ok, none.budgetLeft], [0, null, null, null]);
});

test("sloEvents: what each SLI counts, from the same history as computeStats", () => {
  const ev = sloEvents(ALL, { app: "sample-app", since: T0, now: NOW });
  // Finished phases of issue runs (#4's open agent phase isn't counted)
  assert.deepEqual(ev.phases.judge, [MIN]);
  assert.equal(ev.phases.agent.length, 7);
  assert.deepEqual(ev.leadTime, [21 * MIN, 100 * MIN]);
  // #2's draft (closed after 60m); #5's approval is still waiting
  assert.deepEqual(ev.humanWait, [{ ms: 60 * MIN, open: false }, { ms: NOW - Date.parse(iso(415)), open: true }]);
  assert.deepEqual(ev.infraFree, [true, true, true, false, true]); // #4 is still running
  assert.equal(ev.slotWait.length, 5);
  assert.deepEqual([ev.regressAffected, ev.regressFull], [[], []]);
});

test("parseRun / sloEvents: regression runs, after a merge (affected / full) or by hand, minus their heavy-slot wait", () => {
  assert.equal(regressScopeOf("regress: affected: specs/001-thing.md (A1, A2) against example/app@abc"), "affected");
  assert.equal(regressScopeOf("regress: every hidden test against example/app@abc (--workers=4)"), "full");
  assert.equal(regressScopeOf("regress: all 120 passed"), null);
  assert.equal(regressScopeOf("regressAfterMerge: running the affected tests against the merged base branch"), null);

  const afterMerge = runFile("build", 6, 500, [
    [500, "attempt 1: agent is working…"],
    [510, "attempt 1: passed"],
    [511, "Merged: https://example.com/app/pull/7"],
    [511, "regressAfterMerge: running the affected tests against the merged base branch"],
    [512, "regress: affected: specs/006-z.md (A1) against example/app@abc"],
    [512, "waiting for a heavy slot for regress (1 in use: #7 gates; at most 1 at once)"],
    [515, "got heavy slot 1/1 for regress after waiting 3m"],
    [515, "holdout: acceptance tests (affected)"],
    [530, "regress: all 12 passed (affected tests only)"],
  ], { end: 532 });
  const byHand = runFile("regress", "main", 600, [
    [600, "regress: every hidden test against example/app@abc"],
    [650, "regress: 1 failing: A9"],
  ], { end: 680 });
  const going = runFile("regress", "main", 700, [[700, "regress: every hidden test against example/app@abc"]]);
  assert.deepEqual(parseRun(afterMerge).regress, [{ scope: "affected", start: Date.parse(iso(512)), end: Date.parse(iso(532)), waitMs: 3 * MIN, cut: null }]);
  const ev = sloEvents([afterMerge, byHand, going], { app: "sample-app", since: T0, now: NOW });
  assert.deepEqual(ev.regressAffected, [17 * MIN]);
  assert.deepEqual(ev.regressFull, [80 * MIN]); // the one still going isn't counted
  assert.deepEqual(ev.infraFree, [true]); // regress isn't an issue run
});

test("parseRun / computeStats / renderStats: regression runs stopped early or at the time limit are counted; the duration SLI still measures them", () => {
  const early = runFile("regress", "main", 600, [
    [600, "regress: every hidden test against example/app@abc (--max-failures=60)"],
    [620, "regress: stopped early after 60 failures (540 of 650 tests not run): something big broke"],
    [621, "regress: 60 failing (540 not run): A1, A2"],
  ], { end: 640 });
  const late = runFile("regress", "main", 700, [
    [700, "regress: every hidden test against example/app@abc"],
    [760, "regress: hit its time limit after 3 failures (100 of 650 tests not run)"],
  ], { end: 765 });
  const whole = runFile("regress", "main", 800, [[800, "regress: every hidden test against example/app@abc"], [810, "regress: all 650 passed"]], { end: 812 });
  assert.equal(parseRun(early).regress[0].cut, "early");
  assert.equal(parseRun(late).regress[0].cut, "time limit");
  assert.equal(parseRun(whole).regress[0].cut, null);
  const s = computeStats([early, late, whole], { app: "sample-app", since: T0, now: NOW });
  assert.deepEqual(s.regressRuns, { runs: 3, stoppedEarly: 1, timeLimit: 1 });
  assert.match(renderStats(s), /regress を途中で止めた\s+2\/3 {2}\(失敗が多くて早めに 1 \/ 時間切れ 1\)/);
  assert.doesNotMatch(renderStats(computeStats([whole], { app: "sample-app", since: T0, now: NOW })), /regress を途中で止めた/);
  assert.deepEqual(sloEvents([early, late, whole], { app: "sample-app", since: T0, now: NOW }).regressFull, [40 * MIN, 65 * MIN, 12 * MIN]);
});

test("computeSlo / renderSlo: a wait still going counts once it is past within; rows with target, actual, budget", () => {
  const slo = parseSlo({
    window: "2d",
    phases: { agent: { within: "12m", target: 0.5 }, judge: { within: "5m", target: 0.9 } },
    humanWait: { within: "2h", target: 0.5 },
    leadTime: { within: "30m", target: 0.9 },
    regressFull: { within: "1h", target: 0.9 },
    infraFree: { target: 0.75 },
  });
  const r = computeSlo(ALL, slo, { app: "sample-app", since: T0, until: NOW, now: NOW, label: "2d" });
  const by = Object.fromEntries(r.slis.map((s) => [s.key, s]));
  assert.deepEqual([by["phases.judge"].n, by["phases.judge"].ok], [1, true]);
  // The draft wait (60m) is good; the approval wait has gone on past 2h: bad
  assert.deepEqual([by.humanWait.good, by.humanWait.bad, by.humanWait.ok], [1, 1, true]);
  assert.deepEqual([by.leadTime.good, by.leadTime.bad, by.leadTime.ok, by.leadTime.budgetLeft], [1, 1, false, -1]);
  assert.deepEqual([by.regressFull.n, by.regressFull.ok], [0, null]);
  assert.deepEqual([by.infraFree.good, by.infraFree.n, by.infraFree.ok], [4, 5, true]);
  assert.deepEqual(r.violated, ["leadTime"]);
  // A wait not yet past within isn't counted either way
  const fresh = computeSlo(ALL, parseSlo({ humanWait: { within: "3d", target: 0.5 } }), { app: "sample-app", since: T0, until: NOW, now: NOW });
  assert.deepEqual([fresh.slis[0].good, fresh.slis[0].bad], [1, 0]);

  const text = renderSlo(r);
  assert.match(text, /^SLO（直近 2d: /);
  assert.match(text, /^\s+リードタイム\s+90% ≤ 30m\s+50% \(1\/2\)\s+❌ -1\/0$/m);
  assert.match(text, /^\s+judge\s+90% ≤ 5m\s+100% \(1\/1\)\s+✅ 0\/0$/m);
  assert.match(text, /^\s+インフラで止まらない run\s+75%\s+80% \(4\/5\)\s+✅ 0\/1 \(0%\)$/m);
  assert.match(text, /^\s+regress（full）\s+90% ≤ 1h\s+-\s+-\s+-$/m);
  for (const line of text.split("\n")) assert.ok(width(line) <= 80, line);
});

test("statsMain: section 9 from the app config's slo; --slo prints only it, --slo --check exits 1 on a violation", () => {
  const dir = mkdtempSync(join(tmpdir(), "stats-test-"));
  const app = (slo) => () => ({ repo: "example/app", slo });
  const ok = { infraFree: { target: 0.5 } };
  const bad = { leadTime: { within: "30m", target: 0.9 } };
  try {
    ALL.forEach((r, i) => writeFileSync(join(dir, `r${i}.json`), JSON.stringify(r)));
    let printed = "";
    const asked = [];
    const ghInfo = (repo) => (asked.push(repo), new Map());
    const run = (args, loadApp) => statsMain("/nonexistent", [...args, "--state-dir", dir], { now: NOW, out: (s) => (printed = s), loadApp, ghInfo });

    // No --since / --until: the SLO window is slo.window back from now (here all of the history)
    assert.equal(run(["sample-app"], app({ window: "3d", ...bad })), 0);
    assert.match(printed, /^9\. SLO（直近 3d: /m);
    assert.match(printed, /^8\. スロット待ち/m);
    // With --since, the explicit window wins: from 90 min on, #2 is the only merge, and 100m > 30m
    run(["sample-app", "--since", iso(90), "--slo", "--json"], app(bad));
    const j = JSON.parse(printed);
    assert.equal(j.window.label, null);
    assert.equal(j.window.since, iso(90));
    assert.deepEqual([j.slis[0].n, j.violated], [1, ["leadTime"]]);

    assert.equal(run(["sample-app", "--slo"], app(bad)), 0);
    assert.match(printed, /^blindforge stats sample-app --slo\nSLO（直近 7d: /);
    assert.doesNotMatch(printed, /^1\. /m);
    assert.equal(run(["sample-app", "--slo", "--check"], app(bad)), 1);
    assert.equal(run(["sample-app", "--slo", "--check"], app(ok)), 0);
    // --slo asks gh for the close times by default; --no-gh keeps it offline; the plain numbers stay offline
    asked.length = 0;
    run(["sample-app", "--slo"], app(ok));
    run(["sample-app", "--slo", "--no-gh"], app(ok));
    run(["sample-app"], app(ok));
    assert.deepEqual(asked, ["example/app"]);

    // --json includes slo; no config, no slo; a bad config or --slo without one is an error
    run(["sample-app", "--json"], app(ok));
    assert.equal(JSON.parse(printed).slo.slis[0].key, "infraFree");
    run(["sample-app", "--json"], () => { throw new Error("unknown app: sample-app"); });
    assert.equal(JSON.parse(printed).slo, undefined);
    run(["sample-app", "--json"], undefined);
    assert.equal(JSON.parse(printed).slo, undefined);
    assert.throws(() => run(["sample-app"], app({ leadTime: { within: "soon", target: 0.9 } })), /apps\/sample-app\.yaml slo\.leadTime\.within/);
    assert.throws(() => run(["sample-app", "--slo"], app(undefined)), /no slo in apps\/sample-app\.yaml/);
    assert.throws(() => run(["sample-app", "--check"], app(ok)), /--check works only with --slo/);
    assert.throws(() => run(["sample-app", "--slo", "--compare", iso(150)], app(ok)), /--slo doesn't work with --compare/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("computeSeries / --by: one row per local day or week; the rows add up to the whole window", () => {
  const s = computeSeries(ALL, { app: "sample-app", since: T0 - DAY, until: NOW, now: NOW });
  const total = (k) => s.rows.reduce((n, r) => n + r[k], 0);
  // Six issue runs; five finished (the running one isn't); ok: #1, the resume of #2 and #5 (failed #2 and error #3 aren't)
  assert.deepEqual([total("runs"), total("finished"), total("ok"), total("merged")], [6, 5, 3, 2]);
  assert.equal(total("stoppedByInfra"), 1);
  const busy = s.rows.find((r) => r.runs > 0);
  assert.ok(busy.runMedianMs > 0);
  // Buckets start at local midnight, a day apart (a week apart from a Monday with --by week)
  const days = bucketStarts(T0, T0 + 3 * DAY, "day");
  assert.ok(days.length >= 3 && days.every((t) => new Date(t).getHours() === 0 && new Date(t).getMinutes() === 0));
  const weeks = bucketStarts(T0, T0 + 20 * DAY, "week");
  assert.ok(weeks.every((t) => new Date(t).getDay() === 1));
  assert.ok(weeks[0] <= T0 && weeks.length >= 3);
  const text = renderSeries(s);
  assert.match(text, /--by day/);
  assert.equal(text.split("\n").length, 2 + s.rows.length);

  const now = Date.parse("2026-03-10T00:00:00Z");
  assert.equal(parseArgs(["a", "--by", "week"], now).by, "week");
  assert.throws(() => parseArgs(["a", "--by", "month"], now), /day or week/);
  assert.throws(() => parseArgs(["a", "--by", "day", "--slo"], now), /--by doesn't work/);

  const dir = mkdtempSync(join(tmpdir(), "stats-test-"));
  try {
    ALL.forEach((r, i) => writeFileSync(join(dir, `r${i}.json`), JSON.stringify(r)));
    let printed = "";
    statsMain("/nonexistent", ["sample-app", "--since", iso(-DAY / 60_000), "--by", "day", "--json", "--state-dir", dir], { now: NOW, out: (x) => (printed = x) });
    const j = JSON.parse(printed);
    assert.equal(j.step, "day");
    assert.equal(j.rows.reduce((n, r) => n + r.runs, 0), 6);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("parseRun: hidden tests run by a regression inside a build are the regress phase, not holdout", () => {
  const raw = runFile("build", 7, 0, [
    [0, "attempt 1: agent is working…"],
    [10, "holdout: acceptance tests (2 IDs of specs/007-z.md + @golden)"],
    [14, "attempt 1: passed"],
    [15, "Merged: https://example.com/app/pull/7"],
    [16, "regress: every hidden test against example/app@abc1234"],
    [16, "holdout: acceptance tests (all tests)"],
    [46, "regress: all 10 passed"],
  ], { end: 47 });
  const r = parseRun(raw);
  assert.deepEqual(r.phases.map((p) => [p.phase, p.end - p.start]), [["agent", 600_000], ["holdout", 240_000], ["regress", 1_800_000]]);
});

test("sloEvents: a regression run killed, abandoned or ended by an error mid-run is not counted as a quick one", () => {
  const killed = runFile("regress", "main", 800, [[800, "regress: every hidden test against example/app@abc"]], { end: 800, result: "abandoned" });
  const errored = runFile("regress", "main", 810, [
    [810, "regress: every hidden test against example/app@abc"],
    [810, "Error: Could not build the factory image: ERROR: Cannot connect to the Docker daemon"],
  ], { end: 810, result: "error" });
  const finished = runFile("regress", "main", 900, [
    [900, "regress: every hidden test against example/app@abc"],
    [925, "regress: all 10 passed"],
  ], { end: 926 });
  const ev = sloEvents([killed, errored, finished], { app: "sample-app", since: T0, now: NOW });
  assert.deepEqual(ev.regressFull, [26 * MIN]);
  assert.equal(parseRun(killed).regress[0].unfinished, true);
});
