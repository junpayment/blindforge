import assert from "node:assert/strict";
import { test } from "node:test";
import { recordHints, emptyLedger } from "../bin/judge-hints.mjs";
import { baseHint, baseOutcomes, baseVerdict, decideUnsure, failureMessage } from "../bin/unsure-base.mjs";

const runs = (id, ...statuses) => statuses.map((status) => ({ id, status }));

test("baseOutcomes counts passes and failures per ID, ignoring other IDs and skips", () => {
  const o = baseOutcomes([...runs("A1", "expected", "expected"), ...runs("B2", "unexpected", "skipped"), ...runs("Z9", "expected"), ...runs("C3", "flaky")], ["A1", "B2", "C3", "D4"]);
  assert.deepEqual(o.get("A1"), { passed: 2, failed: 0 });
  assert.deepEqual(o.get("B2"), { passed: 0, failed: 1 });
  assert.deepEqual(o.get("C3"), { passed: 1, failed: 1 });
  assert.deepEqual(o.get("D4"), { passed: 0, failed: 0 });
  assert.equal(o.has("Z9"), false);
});

test("baseVerdict: passes only when every run passed, flaky when mixed", () => {
  assert.equal(baseVerdict({ passed: 2, failed: 0 }), "passes");
  assert.equal(baseVerdict({ passed: 1, failed: 0 }), "none"); // one run is not enough
  assert.equal(baseVerdict({ passed: 1, failed: 1 }), "flaky");
  assert.equal(baseVerdict({ passed: 0, failed: 2 }), "fails");
  assert.equal(baseVerdict({ passed: 0, failed: 0 }), "none");
  assert.equal(baseVerdict(undefined), "none");
});

test("decideUnsure turns a test that passes on base into an implementation verdict", () => {
  const unsure = [{ id: "A1", verdict: "unsure", question: "Is the offline reload expected to work for every font file?" }];
  const d = decideUnsure(unsure, baseOutcomes(runs("A1", "expected", "expected"), ["A1"]), {
    specFile: "specs/003-offline.md", failures: { A1: "net::ERR_FAILED while loading the page offline" },
  });
  assert.deepEqual(d.unsure, []);
  assert.deepEqual(d.flaky, []);
  assert.equal(d.implementation.length, 1);
  const x = d.implementation[0];
  assert.equal(x.id, "A1");
  assert.equal(x.verdict, "implementation");
  assert.match(x.toImplementer, /^This passes on the base branch and fails with this change, so the change broke it\./);
  assert.match(x.toImplementer, /\(spec 003-offline A1\)/);
  assert.match(x.toImplementer, /net::ERR_FAILED while loading the page offline\./);
  assert.match(x.toImplementer, /offline reload/);
  assert.deepEqual(d.lines, ["judge: unsure → implementation for A1 (passes on base, fails with this change)"]);
});

test("decideUnsure keeps a test that also fails on base unsure, and marks a mixed one flaky", () => {
  const unsure = [{ id: "A1", question: "?" }, { id: "B2", question: "?" }, { id: "C3", question: "?" }];
  const o = baseOutcomes([...runs("A1", "unexpected", "unexpected"), ...runs("B2", "expected", "unexpected")], ["A1", "B2", "C3"]);
  const d = decideUnsure(unsure, o);
  assert.deepEqual(d.implementation, []);
  assert.deepEqual(d.unsure.map((x) => x.id), ["A1", "C3"]);
  assert.deepEqual(d.flaky, ["B2"]);
  assert.deepEqual(d.lines, [
    "judge: A1 also fails on base: still unsure",
    "judge: B2 passed once and failed once on base: flaky, not stopping the build for it",
    "judge: C3 has no result on base: still unsure",
  ]);
});

test("the base hint goes through the hint scrubber: a raw assertion message is dropped, the rest is kept", () => {
  const hint = baseHint({ id: "A1", specFile: "specs/003-offline.md", failure: "Error: expect(locator).toBeVisible() failed" });
  const { ledger, dropped } = recordHints(emptyLedger(), [{ id: "A1", toImplementer: hint }], { attempt: 2, run: "r" });
  assert.equal(dropped.length, 1);
  assert.match(dropped[0].sentence, /expect\(/);
  const kept = ledger.ids.A1[0].hint;
  assert.match(kept, /passes on the base branch and fails with this change/);
  assert.doesNotMatch(kept, /expect\(/);
});

test("failureMessage returns the first line of the first failure, without colours, capped", () => {
  const report = {
    suites: [{
      suites: [{
        specs: [
          { title: "A1 reloads offline", tests: [{ results: [{ status: "passed" }, { status: "failed", error: { message: "\u001b[31mError: net::ERR_FAILED\u001b[39m\n  at somewhere" } }] }] },
          { title: "B2 other", tests: [{ results: [{ status: "failed", errors: [{ message: "x".repeat(500) }] }] }] },
        ],
      }],
    }],
  };
  assert.equal(failureMessage(report, "A1"), "Error: net::ERR_FAILED");
  assert.equal(failureMessage(report, "B2").length, 300);
  assert.equal(failureMessage(report, "C3"), "");
  assert.equal(failureMessage(null, "A1"), "");
});
