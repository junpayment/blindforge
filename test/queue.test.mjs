// node --test test/*.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { capacity, classify, endRegressAction, findCycle, othersAtWork, parseArgs, parseDependencies, plan } from "../bin/queue.mjs";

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
  // No issues only with --regress-at-end: the full run once the app is idle
  assert.deepEqual(parseArgs(["app", "--regress-at-end"]).issues, []);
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
  // The machine's slots are what limits it (held, or claimed by builds already waiting in line)
  assert.deepEqual(plan(items(["1"], ["2"]), {}, {}, 0, { cappedByMemory: true, slotsBusy: true }).waitingFor, { 1: "slot", 2: "slot" });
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

test("endRegressAction: run when idle, skip a due run while others work, --regress-at-end waits", () => {
  const busy = [{ pid: 200, command: "build", target: "7" }];
  assert.equal(endRegressAction({ due: false, force: false, others: busy }), "none");
  assert.equal(endRegressAction({ due: false, force: false, others: [] }), "none");
  assert.equal(endRegressAction({ due: true, force: false, others: [] }), "run");
  assert.equal(endRegressAction({ due: true, force: false, others: busy }), "skip");
  assert.equal(endRegressAction({ due: false, force: true, others: [] }), "run");
  assert.equal(endRegressAction({ due: false, force: true, others: busy }), "wait");
  assert.equal(endRegressAction({ due: true, force: true, others: busy }), "wait");
});

test("othersAtWork: live runs, queues and slot holders of the same app, not this queue", () => {
  const live = new Set([100, 200, 201, 300, 400, 500]);
  const alive = (pid) => live.has(pid);
  const states = [
    { command: "queue", app: "app", pid: 100, items: [] }, // this queue
    { command: "build", app: "app", target: "7", pid: 200 }, // running build (maybe waiting for a slot)
    { command: "resume", app: "app", target: "8", pid: 201, result: "ok" }, // finished
    { command: "build", app: "app", target: "9", pid: 999 }, // died without a result
    { command: "build", app: "other", target: "1", pid: 300 }, // another app
    { command: "queue", app: "app", pid: 400, items: [] }, // another queue still building
    { command: "queue", app: "app", pid: 401, items: [], finishedAt: "2026-01-01T00:00:00Z" },
    { command: "spec", app: "app", target: "x", pid: 500 }, // starts no containers
    null,
  ];
  const slotHolders = [
    { app: "app", command: "regress", target: "main", pid: 500 },
    { app: "app", command: "build", target: "7", pid: 200 }, // same pid as its run file: listed once
    { app: "app", command: "holdout", target: "3", pid: 998 }, // dead holder
    { app: "other", command: "build", target: "2", pid: 300 },
  ];
  const got = othersAtWork({ app: "app", selfPid: 100, states, slotHolders, alive });
  assert.deepEqual(got.map((o) => [o.pid, o.command, o.target]), [
    [200, "build", "7"], [400, "queue", "pid 400"], [500, "regress", "main"],
  ]);
  assert.deepEqual(othersAtWork({ app: "app", selfPid: 100, states: [states[0]], slotHolders: [], alive }), []);
});

test("othersAtWork: queues draining together leave the regression to the lowest pid", () => {
  const alive = () => true;
  const q = (pid, endRegress) => ({ command: "queue", app: "app", pid, items: [], endRegress });
  // Both checking: the lower pid sees nobody and runs it; the higher one sees the lower and skips
  assert.deepEqual(othersAtWork({ app: "app", selfPid: 10, states: [q(10, "checking"), q(20, "checking")], alive }), []);
  assert.deepEqual(othersAtWork({ app: "app", selfPid: 20, states: [q(10, "checking"), q(20, "checking")], alive }).map((o) => o.pid), [10]);
  // A higher-pid queue waiting with --regress-at-end doesn't hold back a lower one; a lower one does
  assert.deepEqual(othersAtWork({ app: "app", selfPid: 10, states: [q(20, "waiting")], alive }), []);
  assert.deepEqual(othersAtWork({ app: "app", selfPid: 20, states: [q(10, "waiting")], alive }).map((o) => o.pid), [10]);
  // One that skipped no longer counts; one running the regression always does
  assert.deepEqual(othersAtWork({ app: "app", selfPid: 20, states: [q(10, "skipped")], alive }), []);
  assert.deepEqual(othersAtWork({ app: "app", selfPid: 10, states: [q(20, "running")], alive }).map((o) => o.pid), [20]);
});

test("othersAtWork: a build killed hard whose pid now belongs to another process is not at work", () => {
  const T = Date.parse("2026-03-01T10:00:00Z");
  // What ps would say: pid 200 is a build still running; 300 and 301 were reused by system daemons a day later
  const actual = new Map([[200, T], [300, T + 86_400_000], [301, T + 86_400_000]]);
  const alive = (pid, rec) => actual.has(pid) && (rec?.pidStartedAt === undefined || actual.get(pid) === rec.pidStartedAt);
  const states = [
    { command: "build", app: "app", target: "7", pid: 200, pidStartedAt: T },
    { command: "build", app: "app", target: "8", pid: 300, pidStartedAt: T }, // dead a day, no result: abandoned
    { command: "resume", app: "app", target: "9", pid: 301, pidStartedAt: T },
  ];
  const slotHolders = [{ app: "app", command: "build", target: "8", pid: 300, pidStartedAt: T }];
  assert.deepEqual(othersAtWork({ app: "app", selfPid: 100, states, slotHolders, alive }).map((o) => o.pid), [200]);
  assert.deepEqual(othersAtWork({ app: "app", selfPid: 100, states: states.slice(1), slotHolders, alive }), []);
});
