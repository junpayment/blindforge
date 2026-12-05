import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_EXTRA_ATTEMPTS, decideExtension, extraAttemptsSetting } from "../bin/extend-attempts.mjs";

const held = (...ids) => ({ gates: true, ids });
const gatesFailed = { gates: false, ids: [] };
const fixedAs = (testFixed, ...ids) => ({ gates: true, ids, testFixed });
const many = (n, prefix = "A") => Array.from({ length: n }, (_, i) => `${prefix}${i + 1}`);
// The last attempt of a 3-attempt run (extraAttempts 3) unless said otherwise
const decide = (history, opts = {}) => decideExtension(history, { attempt: history.length, maxAttempts: 3, extraAttempts: 3, ...opts });

test("extraAttemptsSetting: default 3, 0 allowed, bad values fall back", () => {
  assert.equal(DEFAULT_EXTRA_ATTEMPTS, 3);
  assert.equal(extraAttemptsSetting({}), 3);
  assert.equal(extraAttemptsSetting(undefined), 3);
  assert.equal(extraAttemptsSetting({ extraAttempts: 0 }), 0);
  assert.equal(extraAttemptsSetting({ extraAttempts: 5 }), 5);
  for (const bad of [-1, 1.5, "2", null]) assert.equal(extraAttemptsSetting({ extraAttempts: bad }), 3);
});

test("before maxAttempts, or with extraAttempts 0, there is nothing to decide (no log line)", () => {
  assert.deepEqual(decide([held(...many(8)), held("A1")]), { extend: false, reason: null });
  assert.deepEqual(decide([held(...many(45)), held(...many(20)), held(...many(8))], { extraAttempts: 0 }), { extend: false, reason: null });
});

test("rule 1: gates passed and fewer holdout failures than the best earlier attempt", () => {
  assert.deepEqual(decide([held(...many(45)), held(...many(20)), held(...many(8))]), { extend: true, reason: "failing 20 → 8" });
  // Compared with the best earlier attempt, not just the previous one
  assert.deepEqual(decide([held(...many(5)), held(...many(9)), held(...many(6))]),
    { extend: false, reason: "failing 6, not fewer than the best earlier attempt (5)" });
  // An earlier gates failure isn't a holdout result
  assert.deepEqual(decide([held(...many(4)), gatesFailed, held(...many(2))]), { extend: true, reason: "failing 4 → 2" });
  // Extended attempts keep going while it improves
  assert.deepEqual(decide([held(...many(9)), held(...many(7)), held(...many(5)), held(...many(3))]), { extend: true, reason: "failing 5 → 3" });
});

test("rule 2: only the tests the judge just fixed are left", () => {
  assert.deepEqual(decide([held("A1", "A2"), held("A1", "A2"), fixedAs(["A1", "A2"], "A1")]),
    { extend: true, reason: "only A1 left, which the judge just fixed as test problems" });
  // Something else still failing: falls through to the counts, where the fixed IDs don't count
  assert.equal(decide([held("A1", "B1", "B2"), held("A1", "B1", "B2"), fixedAs(["A1"], "A1", "B1", "B2")]).extend, false);
});

test("no double counting: a test fix is not also counted as fewer failures", () => {
  // 3 → 1 only because the judge fixed A1 and A2 as test problems and the re-score passed them
  assert.deepEqual(decide([held("A1", "A2", "B1"), held("A1", "A2", "B1"), fixedAs(["A1", "A2"], "B1")]),
    { extend: false, reason: "failing 1, not fewer than the best earlier attempt (1)" });
  // A real improvement on top of the fix still counts
  assert.deepEqual(decide([held("A1", "B1", "B2"), held("A1", "B1", "B2"), fixedAs(["A1"], "B1")]), { extend: true, reason: "failing 2 → 1" });
});

test("rule 3: the previous attempt failed the gates and this one reached the holdout", () => {
  assert.deepEqual(decide([gatesFailed, gatesFailed, held("A1", "A2")]), { extend: true, reason: "the gates pass again and the holdout ran: failing 2" });
  assert.deepEqual(decide([held("A1", "A2"), gatesFailed, held("A1", "A2")]),
    { extend: true, reason: "the gates pass again and the holdout ran: failing 2, best before 2" });
  // ...but not when it is worse than before the gates broke
  assert.deepEqual(decide([held("A1"), gatesFailed, held("A1", "A2")]), { extend: false, reason: "failing 2, not fewer than the best earlier attempt (1)" });
});

test("not extended: the last two attempts failed the same way", () => {
  assert.deepEqual(decide([held(...many(9)), held("A2", "A1"), held("A1", "A2")]),
    { extend: false, reason: "the last two attempts failed the same tests (A1, A2)" });
  assert.deepEqual(decide([held("A1"), gatesFailed, gatesFailed]), { extend: false, reason: "the last two attempts both failed the gates" });
  assert.deepEqual(decide([held("A1"), held("A1", "A2"), gatesFailed]), { extend: false, reason: "the gates failed" });
  // Same IDs, but the tests were just corrected: rule 2 applies instead
  assert.equal(decide([held("A1"), held("A1"), fixedAs(["A1"], "A1")]).extend, true);
  // Intermittent failures of the same tests are the same failure
  const flaky = { gates: true, ids: ["A1"], intermittent: true };
  assert.equal(decide([held("A1", "A2", "A3"), flaky, flaky]).extend, false);
});

test("not extended: the hard cap, a person is needed, or no usable report", () => {
  const improving = [held(...many(9)), held(...many(7)), held(...many(5)), held(...many(4)), held(...many(3)), held(...many(2))];
  assert.deepEqual(decide(improving), { extend: false, reason: "reached the cap of 6 attempts (maxAttempts 3 + extraAttempts 3)" });
  assert.equal(decide(improving.slice(0, 5)).extend, true);
  assert.deepEqual(decide([held(...many(9)), held(...many(7)), held(...many(5))], { waiting: "spec PR" }),
    { extend: false, reason: "waiting for a human (spec PR)" });
  assert.deepEqual(decide([held(...many(9)), held(...many(7)), held("HARNESS")]),
    { extend: false, reason: "the test run produced no usable report (HARNESS)" });
  // A HARNESS attempt isn't a holdout result to beat
  assert.deepEqual(decide([held(...many(9)), held("HARNESS"), held(...many(5))]), { extend: true, reason: "failing 9 → 5" });
  // maxAttempts 1: nothing earlier to compare with
  assert.deepEqual(decideExtension([held("A1")], { attempt: 1, maxAttempts: 1, extraAttempts: 3 }),
    { extend: false, reason: "no earlier holdout result to compare with" });
});

test("a pass broken only by merging the new base branch gets one more attempt, not two in a row", () => {
  const broken = { attempt: 3, gates: false, ids: [], brokenByBaseMerge: true };
  const r = decideExtension([{ attempt: 2, gates: true, ids: ["Z1"] }, broken], { attempt: 3, maxAttempts: 3 });
  assert.equal(r.extend, true);
  assert.match(r.reason, /after merging the new base branch/);
  const again = decideExtension([broken, { ...broken, attempt: 4 }], { attempt: 4, maxAttempts: 3 });
  assert.equal(again.extend, false);
  // Never past the cap, nor while waiting for a person
  assert.equal(decideExtension([broken], { attempt: 6, maxAttempts: 3, extraAttempts: 3 }).extend, false);
  assert.equal(decideExtension([broken], { attempt: 3, maxAttempts: 3, waiting: "spec" }).extend, false);
});
