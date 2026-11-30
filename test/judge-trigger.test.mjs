import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_JUDGE_AFTER, DEFAULT_JUDGE_MAX_IDS, decideJudge, judgeSettings } from "../bin/judge-trigger.mjs";

const held = (...ids) => ({ gates: true, ids });
const gatesFailed = { gates: false, ids: [] };
const flaky = (...ids) => ({ gates: true, ids, intermittent: true });
const many = (n, prefix = "A") => Array.from({ length: n }, (_, i) => `${prefix}${i + 1}`);

test("judgeSettings: defaults, and bad values fall back to them", () => {
  assert.deepEqual(judgeSettings({}), { judgeAfter: DEFAULT_JUDGE_AFTER, judgeMaxIds: DEFAULT_JUDGE_MAX_IDS });
  assert.deepEqual(judgeSettings(undefined), { judgeAfter: 1, judgeMaxIds: 12 });
  assert.deepEqual(judgeSettings({ judgeAfter: 2, judgeMaxIds: 0 }), { judgeAfter: 2, judgeMaxIds: 0 });
  assert.deepEqual(judgeSettings({ judgeAfter: 0, judgeMaxIds: -1 }), { judgeAfter: 1, judgeMaxIds: 12 });
  assert.deepEqual(judgeSettings({ judgeAfter: "2", judgeMaxIds: 1.5 }), { judgeAfter: 1, judgeMaxIds: 12 });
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
