import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_JUDGE_AFTER, DEFAULT_JUDGE_ESCALATE_AFTER, DEFAULT_JUDGE_MAX_CALLS, DEFAULT_JUDGE_MAX_IDS, allowJudgeCall, decideJudge, escalatedIds, judgeCallNames, judgeSettings,
} from "../bin/judge-trigger.mjs";

const held = (...ids) => ({ gates: true, ids });
const gatesFailed = { gates: false, ids: [] };
const flaky = (...ids) => ({ gates: true, ids, intermittent: true });
const many = (n, prefix = "A") => Array.from({ length: n }, (_, i) => `${prefix}${i + 1}`);

test("judgeSettings: defaults, and bad values fall back to them", () => {
  assert.deepEqual(judgeSettings({}), { judgeAfter: DEFAULT_JUDGE_AFTER, judgeMaxIds: DEFAULT_JUDGE_MAX_IDS, judgeMaxCalls: DEFAULT_JUDGE_MAX_CALLS, judgeEscalateAfter: DEFAULT_JUDGE_ESCALATE_AFTER });
  assert.deepEqual(judgeSettings(undefined), { judgeAfter: 1, judgeMaxIds: 12, judgeMaxCalls: 3, judgeEscalateAfter: 2 });
  assert.deepEqual(judgeSettings({ judgeAfter: 2, judgeMaxIds: 0, judgeMaxCalls: 1, judgeEscalateAfter: 0 }), { judgeAfter: 2, judgeMaxIds: 0, judgeMaxCalls: 1, judgeEscalateAfter: 0 });
  assert.deepEqual(judgeSettings({ judgeAfter: 0, judgeMaxIds: -1, judgeMaxCalls: 0, judgeEscalateAfter: -1 }), { judgeAfter: 1, judgeMaxIds: 12, judgeMaxCalls: 3, judgeEscalateAfter: 2 });
  assert.deepEqual(judgeSettings({ judgeAfter: "2", judgeMaxIds: 1.5, judgeMaxCalls: "5", judgeEscalateAfter: "3" }), { judgeAfter: 1, judgeMaxIds: 12, judgeMaxCalls: 3, judgeEscalateAfter: 2 });
});

test("judgeAfter 1: judges the holdout failures of the first failing attempt", () => {
  const d = decideJudge([held("A1", "B2")]);
  assert.deepEqual(d.ids, ["A1", "B2"]);
  assert.equal(d.why, "failed in attempt 1");
  assert.equal(d.gatesBroke, false);
  assert.equal(d.from, 0);
  assert.equal(d.skipped, null);
  // A later attempt's new failures too
  assert.equal(decideJudge([held("A1"), held("B2")]).why, "failed in attempt 2");
});

test("judgeAfter 1: says how many attempts in a row when every ID repeated", () => {
  assert.equal(decideJudge([held("A1"), held("A1")]).why, "failed in 2 attempts in a row");
  assert.equal(decideJudge([held("A1"), held("A1", "B2")]).why, "failed in attempt 2");
});

test("no judge after a pass-less attempt with nothing to judge", () => {
  assert.deepEqual(decideJudge([]).ids, []);
  assert.deepEqual(decideJudge([held()]).ids, []);
  assert.deepEqual(decideJudge([held("HARNESS")]).ids, []);
  assert.equal(decideJudge([held("HARNESS")]).skipped, null);
});

test("gates failures are never judged early", () => {
  const d = decideJudge([gatesFailed]);
  assert.deepEqual(d.ids, []);
  assert.equal(d.skipped, null);
  assert.deepEqual(decideJudge([held("A1"), gatesFailed]).ids, []);
});

test("a run without a usable report (HARNESS) isn't judged early", () => {
  const d = decideJudge([held("A1", "HARNESS")]);
  assert.deepEqual(d.ids, []);
  assert.match(d.skipped, /HARNESS/);
  // The two-in-a-row rule still applies, as before
  assert.deepEqual(decideJudge([held("A1"), held("A1", "HARNESS")]).ids, ["A1"]);
});

test("intermittent-only failures aren't judged early, but still are when they repeat", () => {
  const d = decideJudge([flaky("A1")]);
  assert.deepEqual(d.ids, []);
  assert.match(d.skipped, /intermittent/);
  assert.deepEqual(decideJudge([flaky("A1"), flaky("A1")]).ids, ["A1"]);
  assert.deepEqual(decideJudge([held("A1"), flaky("A1")]).ids, ["A1"]);
});

test("judgeMaxIds: too many failures at once skip the early judge", () => {
  const d = decideJudge([held(...many(13))]);
  assert.deepEqual(d.ids, []);
  assert.match(d.skipped, /13 tests failed, more than judgeMaxIds \(12\)/);
  assert.deepEqual(decideJudge([held(...many(12))]).ids, many(12));
  assert.deepEqual(decideJudge([held(...many(3))], { judgeMaxIds: 2 }).ids, []);
  // 0 = no limit
  assert.deepEqual(decideJudge([held(...many(40))], { judgeMaxIds: 0 }).ids, many(40));
});

test("judgeMaxIds: the IDs that failed in a row are still judged, as before", () => {
  const first = many(20);
  const second = [...many(3), ...many(15, "B")];
  const d = decideJudge([held(...first), held(...second)]);
  assert.deepEqual(d.ids, many(3));
  assert.equal(d.why, "failed in 2 attempts in a row");
  assert.equal(d.skipped, null);
  // Even when the repeated set itself is large
  assert.deepEqual(decideJudge([held(...first), held(...first)]).ids, first);
});

test("judgeAfter 2: the old behaviour, the same IDs in two attempts in a row", () => {
  const o = { judgeAfter: 2 };
  assert.deepEqual(decideJudge([held("A1")], o).ids, []);
  assert.equal(decideJudge([held("A1")], o).skipped, null);
  assert.deepEqual(decideJudge([held("A1", "B2"), held("A1", "C3")], o).ids, ["A1"]);
  assert.deepEqual(decideJudge([held("A1"), held("B2")], o).ids, []);
  // A gates failure in between breaks the run of failures
  assert.deepEqual(decideJudge([held("A1"), gatesFailed, held("A1")], o).ids, []);
  // No limit on the count
  assert.deepEqual(decideJudge([held(...many(20)), held(...many(20))], o).ids, many(20));
  // HARNESS is left out
  assert.deepEqual(decideJudge([held("A1", "HARNESS"), held("A1", "HARNESS")], o).ids, ["A1"]);
});

test("judgeAfter 3: three attempts in a row", () => {
  const o = { judgeAfter: 3 };
  assert.deepEqual(decideJudge([held("A1"), held("A1")], o).ids, []);
  const d = decideJudge([held("A1"), held("A1", "B2"), held("A1", "B2")], o);
  assert.deepEqual(d.ids, ["A1"]);
  assert.equal(d.why, "failed in 3 attempts in a row");
});

test("a resumed draft's first score counts as a repeat", () => {
  const d = decideJudge([held("A1")], { judgeAfter: 2, resumedRepeat: true });
  assert.deepEqual(d.ids, ["A1"]);
  assert.equal(d.why, "failed in 2 attempts in a row");
  // Over judgeMaxIds, it's judged anyway (as before)
  assert.deepEqual(decideJudge([held(...many(20))], { resumedRepeat: true }).ids, many(20));
});

test("acceptance tests failed, then the gates failed twice in a row: judge those tests", () => {
  for (const judgeAfter of [1, 2]) {
    const d = decideJudge([held("A1", "HARNESS"), gatesFailed, gatesFailed], { judgeAfter });
    assert.deepEqual(d.ids, ["A1"]);
    assert.equal(d.gatesBroke, true);
    assert.equal(d.from, 0);
    assert.match(d.why, /gates then failed in two attempts in a row/);
  }
  // The latest scored attempt with failures
  assert.equal(decideJudge([held("A1"), held("B2"), gatesFailed, gatesFailed]).from, 1);
  // Only once the gates failed twice
  assert.deepEqual(decideJudge([held("A1"), gatesFailed]).ids, []);
  // Never scored: nothing to judge
  assert.deepEqual(decideJudge([gatesFailed, gatesFailed]).ids, []);
  assert.deepEqual(decideJudge([held("HARNESS"), gatesFailed, gatesFailed]).ids, []);
});

test("judgeCallNames: the first call keeps the old names, later calls get their own", () => {
  assert.deepEqual(judgeCallNames(7, 1), { dir: "judge", branch: "holdout/judge-issue-7", repairBranch: "holdout/judge-issue-7-repair" });
  assert.deepEqual(judgeCallNames(7, 2), { dir: "judge-2", branch: "holdout/judge-issue-7-2", repairBranch: "holdout/judge-issue-7-2-repair" });
  const names = [1, 2, 3].map((n) => judgeCallNames(7, n));
  for (const k of ["dir", "branch", "repairBranch"]) assert.equal(new Set(names.map((x) => x[k])).size, 3);
});

const call = (attempt, ids, implementation = [], extra = {}) => ({ attempt, ids, from: attempt - 1, gatesBroke: false, implementation, ...extra });

test("allowJudgeCall: nothing to judge, nothing to say", () => {
  assert.deepEqual(allowJudgeCall({ ids: [] }, { attempt: 1 }), { ask: false, skipped: null });
  assert.deepEqual(allowJudgeCall(null, { attempt: 1 }), { ask: false, skipped: null });
  assert.deepEqual(allowJudgeCall({ ids: ["A1"] }, { attempt: 1 }), { ask: true, skipped: null });
});

test("allowJudgeCall: up to judgeMaxCalls per run (1 = the old once per run)", () => {
  const d = { ids: ["B2"] };
  assert.equal(allowJudgeCall(d, { attempt: 2, calls: [call(1, ["A1"])] }).ask, true);
  const once = allowJudgeCall(d, { attempt: 2, calls: [call(1, ["A1"])], judgeMaxCalls: 1 });
  assert.equal(once.ask, false);
  assert.match(once.skipped, /already asked 1 time in this run \(judgeMaxCalls 1\)/);
  const three = [call(1, ["A1"]), call(2, ["B2"]), call(3, ["C3"])];
  assert.match(allowJudgeCall({ ids: ["D4"] }, { attempt: 4, calls: three }).skipped, /already asked 3 times in this run \(judgeMaxCalls 3\)/);
  assert.equal(allowJudgeCall({ ids: ["D4"] }, { attempt: 4, calls: three, judgeMaxCalls: 4 }).ask, true);
});

test("allowJudgeCall: the same failures it blamed on the implementation wait for the old two-in-a-row rule", () => {
  const calls = [call(1, ["A1", "B2"], ["A1", "B2"])];
  // The next attempt fails the same set (or part of it): the answer would be the same
  const same = allowJudgeCall({ ids: ["A1", "B2"] }, { attempt: 2, calls });
  assert.equal(same.ask, false);
  assert.match(same.skipped, /A1, B2 already judged as implementation after attempt 1; asking again once they fail 2 attempts after that/);
  assert.equal(allowJudgeCall({ ids: ["A1"] }, { attempt: 2, calls }).ask, false);
  // Two attempts after the verdict, the hints had their chance: ask again
  assert.equal(allowJudgeCall({ ids: ["A1", "B2"] }, { attempt: 3, calls }).ask, true);
  // judgeAfter 3: three attempts after
  assert.equal(allowJudgeCall({ ids: ["A1"] }, { attempt: 3, calls, judgeAfter: 3 }).ask, false);
  assert.equal(allowJudgeCall({ ids: ["A1"] }, { attempt: 4, calls, judgeAfter: 3 }).ask, true);
  // A new failure among them: ask
  assert.equal(allowJudgeCall({ ids: ["A1", "C3"] }, { attempt: 2, calls }).ask, true);
  // Only IDs blamed on the implementation count: a test verdict (the tests were fixed) or no verdict doesn't
  assert.equal(allowJudgeCall({ ids: ["A1"] }, { attempt: 2, calls: [call(1, ["A1"], [])] }).ask, true);
  assert.equal(allowJudgeCall({ ids: ["A1", "B2"] }, { attempt: 2, calls: [call(1, ["A1", "B2"], ["A1"])] }).ask, true);
  // The latest implementation verdict counts
  const twice = [call(1, ["A1"], ["A1"]), call(3, ["A1"], ["A1"])];
  assert.equal(allowJudgeCall({ ids: ["A1"] }, { attempt: 4, calls: twice }).ask, false);
  assert.match(allowJudgeCall({ ids: ["A1"] }, { attempt: 4, calls: twice }).skipped, /after attempt 3/);
});

test("allowJudgeCall: the same failures after the gates broke are judged once", () => {
  const d = { ids: ["A1"], from: 0, gatesBroke: true };
  assert.equal(allowJudgeCall(d, { attempt: 3, calls: [] }).ask, true);
  // An earlier early judge of the same failures (implementation, two attempts ago) doesn't stop it: the gates log is new
  assert.equal(allowJudgeCall(d, { attempt: 3, calls: [call(1, ["A1"], ["A1"])] }).ask, true);
  const broke = [call(3, ["A1"], [], { from: 0, gatesBroke: true })];
  assert.match(allowJudgeCall(d, { attempt: 4, calls: broke }).skipped, /already asked about these failures after the gates broke/);
  assert.equal(allowJudgeCall({ ...d, from: 4 }, { attempt: 7, calls: broke }).ask, true);
});

test("decideJudge + allowJudgeCall over a run: a wrong test, then the implementation, then again", () => {
  const history = [];
  const calls = [];
  const step = (entry, verdictImpl) => {
    history.push({ ...entry, attempt: history.length + 1 });
    const d = decideJudge(history);
    const a = allowJudgeCall(d, { calls, attempt: history.length });
    if (a.ask) calls.push({ attempt: history.length, ids: d.ids, from: d.from, gatesBroke: d.gatesBroke, implementation: verdictImpl(d.ids) });
    return a.ask;
  };
  assert.equal(step(held("A1", "B2"), () => ["B2"]), true); // A1: test (fixed), B2: implementation
  assert.equal(step(held("B2"), () => ["B2"]), false); // the same answer again: skipped
  assert.equal(step(held("B2", "C3"), () => ["B2", "C3"]), true); // C3 is new
  assert.equal(step(held("B2", "C3"), () => []), false); // the same answer again
  assert.equal(step(held("B2", "C3"), () => []), true); // two attempts later: ask again
  assert.equal(step(held("D4"), () => []), false); // judgeMaxCalls (3) used up
  assert.equal(calls.length, 3);
  assert.deepEqual(calls.map((c) => c.attempt), [1, 3, 5]);
});

test("escalatedIds: IDs already judged implementation judgeEscalateAfter times that still fail", () => {
  const counts = { A1: 1, B2: 2, C3: 5, HARNESS: 9 };
  assert.deepEqual(escalatedIds(["A1", "B2", "C3", "D4"], counts), [{ id: "B2", times: 2 }, { id: "C3", times: 5 }]);
  // Only the IDs failing now: an ID that passes again isn't escalated however often it was blamed
  assert.deepEqual(escalatedIds(["A1"], counts), []);
  assert.deepEqual(escalatedIds(["A1", "B2"], counts, { judgeEscalateAfter: 1 }), [{ id: "A1", times: 1 }, { id: "B2", times: 2 }]);
  assert.deepEqual(escalatedIds(["C3"], counts, { judgeEscalateAfter: 3 }), [{ id: "C3", times: 5 }]);
  // 0 turns it off; HARNESS is never escalated; duplicates once
  assert.deepEqual(escalatedIds(["C3"], counts, { judgeEscalateAfter: 0 }), []);
  assert.deepEqual(escalatedIds(["HARNESS", "C3", "C3"], counts), [{ id: "C3", times: 5 }]);
  assert.deepEqual(escalatedIds(["C3"]), []);
});
