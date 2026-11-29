// node --test test/*.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { capacity, classify, findCycle, parseArgs, parseDependencies, plan } from "../bin/queue.mjs";

test("parseDependencies: lines starting with 依存 / Depends on / Blocked by", () => {
  const body = [
    "## What",
    "Something about #3 that is not a dependency",
    "依存: #12",
    "依存: 土台 #7 と #8",
    "- Depends on #20, #21",
    "**Blocked by** #5",
    "> blocked by #6",
    "depends on owner/repo#99 and #4",
    "We depend on #30 later in a sentence",
  ].join("\n");
  assert.deepEqual(parseDependencies(body, "12"), ["4", "5", "6", "7", "8", "20", "21"]);
  assert.deepEqual(parseDependencies("", "1"), []);
  assert.deepEqual(parseDependencies(null), []);
});

test("parseArgs", () => {
  assert.deepEqual(parseArgs(["app", "3", "#4", "3", "--parallel", "2", "--dry-run"]),
    { app: "app", issues: ["3", "4"], parallel: 2, regressAtEnd: false, dryRun: true });
  assert.equal(parseArgs(["app", "1", "--parallel=3", "--regress-at-end"]).regressAtEnd, true);
  assert.throws(() => parseArgs(["app"]));
  assert.throws(() => parseArgs(["app", "1", "--parallel", "0"]));
  assert.throws(() => parseArgs(["app", "x"]));
  assert.throws(() => parseArgs(["app", "1", "--nope"]));
});

test("capacity: capped by Docker memory", () => {
  const GB = 1024 ** 3;
  assert.deepEqual(capacity(4, 7.7 * GB, 4).effective, 1);
  assert.equal(capacity(4, 7.7 * GB, 4).cappedByMemory, true);
  assert.equal(capacity(2, 16 * GB, 4).effective, 2);
  assert.equal(capacity(2, 16 * GB, 4).cappedByMemory, false);
  assert.equal(capacity(1, 3 * GB, 4).effective, 0);
});

test("findCycle", () => {
  assert.equal(findCycle({ 1: [], 2: ["1"], 3: ["2", "99"] }), null);
  assert.deepEqual(findCycle({ 1: ["3"], 2: ["1"], 3: ["2"] }), ["1", "3", "2", "1"]);
});

const items = (...xs) => xs.map(([issue, status = "waiting", result = null]) => ({ issue, status, result, waitingFor: null }));

test("plan: in order, up to the free slots", () => {
  const p = plan(items(["1"], ["2"], ["3"]), {}, {}, 2);
  assert.deepEqual(p.launch, ["1", "2"]);
  assert.deepEqual(p.waitingFor, { 3: null });
  assert.deepEqual(plan(items(["1"], ["2"]), {}, {}, 1, { cappedByMemory: true }).waitingFor, { 2: "memory" });
});

test("plan: a dependency inside the queue goes first, even if listed later", () => {
  const deps = { 1: ["2"], 2: [] };
  const p = plan(items(["1"], ["2"]), deps, {}, 2);
  assert.deepEqual(p.launch, ["2"]);
  assert.deepEqual(p.waitingFor, { 1: "#2" });
  // once #2 merged, #1 goes
  assert.deepEqual(plan(items(["1"], ["2", "done", "merged"]), deps, {}, 1).launch, ["1"]);
});

test("plan: a failed dependency inside the queue fails the dependent", () => {
  const p = plan(items(["1"], ["2", "failed", "draft"]), { 1: ["2"] }, {}, 1);
  assert.deepEqual(p.launch, []);
  assert.deepEqual(p.fail, [{ issue: "1", reason: "dependency #2 ended draft" }]);
});

test("plan: an exception PR inside the queue counts once its issue closes", () => {
  const its = items(["1"], ["2", "done", "exception"]);
  assert.deepEqual(plan(its, { 1: ["2"] }, {}, 1).waitingFor, { 1: "#2" });
  assert.deepEqual(plan(its, { 1: ["2"] }, { 2: "closed" }, 1).launch, ["1"]);
});

test("plan: an open dependency outside the queue holds only that issue", () => {
  const deps = { 1: ["50"], 2: [] };
  const p = plan(items(["1"], ["2"]), deps, { 50: "open" }, 1);
  assert.deepEqual(p.launch, ["2"]);
  assert.deepEqual(p.waitingFor, { 1: "#50" });
  assert.deepEqual(plan(items(["1"]), deps, { 50: "unknown" }, 1).launch, []);
  assert.deepEqual(plan(items(["1"]), deps, { 50: "closed" }, 1).launch, ["1"]);
});

test("classify: exit code + the build's state file", () => {
  const st = (...msgs) => ({ events: msgs.map((msg) => ({ at: "", msg })) });
  assert.equal(classify(0, st("Merged the holdout: u", "Merged: u")), "merged");
  assert.equal(classify(0, st("Merged the holdout: u", "Hit exception paths; waiting for approval: u")), "exception");
  assert.equal(classify(0, st("The holdout had 0 scenarios; waiting for a human to check: u")), "exception");
  assert.equal(classify(1, st("Finished without passing. Draft PR: u")), "draft");
  assert.equal(classify(1, st("judge: spec problem. Draft: u")), "draft");
  assert.equal(classify(1, st("Error: boom")), "failed");
  assert.equal(classify(1, null), "failed");
});
