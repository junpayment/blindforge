import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { escalatedIds } from "../bin/judge-trigger.mjs";
import {
  emptyLedger, escalationNote, implementationCounts, latestHints, leaks, parseHintLedger, priorHintsNote, recordHints, renderHints, scrubHint, serializeHintLedger, stillFailing,
} from "../bin/judge-hints.mjs";

const good = "Steps: open the list screen and tap Add. Observed: the dialog opens behind the toolbar, 0 of its buttons can be reached with Tab. Required (spec 003 A2): \"The dialog is above every other element and traps focus\". Where to look: CSS stacking, focus handling.";

test("leaks spots test code, selectors and test files", () => {
  for (const s of [
    "The test calls page.getByRole('button') and fails.",
    "It uses locator('.toolbar button').",
    "Run page.click on it.",
    "expect(x).toBe(3) fails.",
    "See tests/a2-dialog.spec.ts for details.",
    "The helper in tests/helpers/login waits for the dialog.",
    "It checks toHaveCount( on the list.",
    "The element with data-testid toolbar.",
  ]) assert.equal(leaks(s), true, s);
  for (const s of [
    "Scrolling makes the page jump by 900 px.",
    "Tapping the field moves the page. Nothing else happens.",
    "Check focus handling and the expected order of the list.",
  ]) assert.equal(leaks(s), false, s);
});

test("scrubHint drops only the sentences that leak", () => {
  const { text, dropped } = scrubHint(`Tap Add. The test runs page.getByRole('dialog') and sees nothing. The dialog never opens.`);
  assert.equal(text, "Tap Add. The dialog never opens.");
  assert.deepEqual(dropped, ["The test runs page.getByRole('dialog') and sees nothing."]);
  assert.deepEqual(scrubHint(good), { text: good, dropped: [] });
});

test("recordHints scrubs, keeps the history per ID, and skips hints left empty", () => {
  let { ledger, dropped } = recordHints(emptyLedger(), [
    { id: "A2", toImplementer: good },
    { id: "B1", toImplementer: "expect(page.locator('x')).toBeVisible() fails." },
  ], { attempt: 1, run: "r1" });
  assert.deepEqual(Object.keys(ledger.ids), ["A2"]);
  assert.equal(dropped.length, 1);
  assert.equal(dropped[0].id, "B1");
  ({ ledger } = recordHints(ledger, [{ id: "A2", toImplementer: "More specific." }], { attempt: 3, run: "r1" }));
  assert.deepEqual(ledger.ids.A2.map((e) => e.attempt), [1, 3]);
  assert.deepEqual(latestHints(ledger, ["A2", "B1", "C9"]), [{ id: "A2", hint: "More specific." }]);
});

test("the ledger survives a round trip, as resume reads it", () => {
  const { ledger } = recordHints(emptyLedger(), [{ id: "A2", toImplementer: good }], { attempt: 2, run: "r1" });
  const back = parseHintLedger(serializeHintLedger(ledger));
  assert.deepEqual(back, ledger);
  assert.deepEqual(parseHintLedger(""), emptyLedger());
  assert.deepEqual(parseHintLedger("{\"version\":2}"), emptyLedger());
  assert.deepEqual(parseHintLedger("{\"version\":1,\"ids\":{\"A2\":[{\"hint\":\"\"}],\"B1\":\"x\"}}"), emptyLedger());
});

test("resume: only the hints of IDs still failing in the latest scored attempt are passed on", () => {
  const { ledger } = recordHints(emptyLedger(), [
    { id: "A2", toImplementer: "Hint A." },
    { id: "B1", toImplementer: "Hint B." },
  ], { attempt: 1, run: "r1" });
  // A resumed run: attempt 1 re-scores the draft, B1 now passes
  const history = [{ attempt: 1, gates: true, ids: ["A2", "C3"] }];
  assert.deepEqual(latestHints(ledger, stillFailing(history)), [{ id: "A2", hint: "Hint A." }]);
  // An attempt that failed the gates ran no holdout: the latest one that did counts
  history.push({ attempt: 2, gates: false, ids: [] });
  assert.deepEqual(stillFailing(history), ["A2", "C3"]);
  assert.deepEqual(stillFailing([{ attempt: 1, gates: true, ids: ["HARNESS"] }]), []);
  assert.deepEqual(stillFailing([]), []);
});

test("renderHints names each ID and is empty without hints", () => {
  assert.equal(renderHints([]), "");
  const text = renderHints([{ id: "A2", hint: "Hint A." }]);
  assert.match(text, /^- \*\*A2\*\*: Hint A\.$/m);
  assert.match(text, /what a user does, what happens now, what the spec requires/);
});

test("priorHintsNote lists earlier hints and asks for a more specific one", () => {
  let { ledger } = recordHints(emptyLedger(), [{ id: "A2", toImplementer: "First." }], { attempt: 1, run: "r1" });
  ({ ledger } = recordHints(ledger, [{ id: "A2", toImplementer: "Second." }], { attempt: 3, run: "r2" }));
  assert.equal(priorHintsNote(ledger, ["B1"]), "");
  const note = priorHintsNote(ledger, ["A2", "B1"]);
  assert.match(note, /\(attempt 1, run r1\) First\./);
  assert.match(note, /\(attempt 3, run r2\) Second\./);
  assert.match(note, /more specific/);
  assert.match(note, /what the earlier attempts apparently didn't address/);
  assert.doesNotMatch(note, /B1/);
  assert.doesNotMatch(priorHintsNote(ledger, ["A2"], { max: 1 }), /First/);
});

test("implementationCounts counts implementation verdicts per ID across runs, also after a resume", () => {
  assert.deepEqual(implementationCounts(emptyLedger()), {});
  assert.deepEqual(implementationCounts(undefined), {});
  let { ledger } = recordHints(emptyLedger(), [{ id: "A2", toImplementer: "First." }, { id: "B1", toImplementer: "Once." }], { attempt: 1, run: "r1" });
  // The next run resumes from the saved ledger
  ledger = parseHintLedger(serializeHintLedger(ledger));
  ({ ledger } = recordHints(ledger, [{ id: "A2", toImplementer: "Second." }], { attempt: 2, run: "r2" }));
  // A verdict whose hint was scrubbed away isn't recorded, so it isn't counted
  ({ ledger } = recordHints(ledger, [{ id: "B1", toImplementer: "expect(x).toBe(1) fails." }], { attempt: 2, run: "r2" }));
  const counts = implementationCounts(ledger);
  assert.deepEqual(counts, { A2: 2, B1: 1 });
  assert.deepEqual(escalatedIds(["A2", "B1"], counts), [{ id: "A2", times: 2 }]);
});

test("escalationNote asks to re-derive the test's procedure and to justify another implementation verdict", () => {
  assert.equal(escalationNote([]), "");
  const note = escalationNote([{ id: "A2", times: 3 }, { id: "B1", times: 1 }]);
  assert.match(note, /^## Escalation/);
  assert.match(note, /\*\*A2\*\*: judged `implementation` 3 times already/);
  assert.match(note, /\*\*B1\*\*: judged `implementation` 1 time already/);
  assert.match(note, /Re-derive the test's procedure step by step against the spec text/);
  for (const fault of [
    /outside the viewport or hidden/, /auto-scroll/, /only handle one direction/, /before layout or scrolling has settled/,
    /Frozen or fake clocks/, /Viewport or size assumptions/, /more strictly or more loosely than written/,
    /incidental DOM structure or exact text nodes/, /intermediate state/,
  ]) assert.match(note, fault);
  assert.match(note, /the verdict is `test`/);
  assert.match(note, /"whyTestIsRight"/);
});

// The same substitution as render() in bin/blindforge.mjs
const renderJudge = (vars) => readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "prompts", "judge.md"), "utf8")
  .replace(/\{\{(\w+)\}\}/g, (_, k) => vars[k] ?? "");

test("judge.md carries the escalation only when there is one", () => {
  const base = { specFile: "specs/001-x.md", ids: "- A2", gatesNote: "", priorHints: "", attachments: "" };
  const plain = renderJudge({ ...base, escalation: "" });
  assert.doesNotMatch(plain, /## Escalation/);
  assert.doesNotMatch(plain, /\{\{/);
  const escalated = renderJudge({ ...base, escalation: escalationNote([{ id: "A2", times: 2 }]) });
  assert.match(escalated, /## Escalation: suspect the test procedure first/);
  assert.match(escalated, /\*\*A2\*\*: judged `implementation` 2 times already/);
  // Before the decision rules; the output section says when whyTestIsRight is required
  assert.ok(escalated.indexOf("## Escalation") < escalated.indexOf("## How to decide"));
  assert.match(escalated, /`whyTestIsRight` is required only for the IDs listed under "Escalation"/);
});
