import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_TRIAGE_MAX_IDS, decideTriage, fixOutcome, groupBySpec, parseRecentLog, proposedSpecFile, regressionIssue, regressNote, runTriage, sortVerdicts,
  citesSpec, existingIssueOf, groupByCause, knownCausesNote, mainSpec, matchExisting, normalizeCause, regressionCauses, regressionComment, guardUnimplemented, ignoredLines, specsOf, sweepNote, testCauses, triageFixOwners, unimplementedNote, unimplementedWriterNote, triageBatches, triageNames, triageRows, triageSettings, triageTable, unresolvedIds, withSwept,
} from "../bin/regress-triage.mjs";

const spec = (rows) => ["# Spec", "", "## Acceptance criteria", "", "| ID | Criterion |", "| --- | --- |", ...rows.map((id) => `| ${id} | something |`)].join("\n");
const specs = [
  { file: "001-sign-in.md", text: spec(["A1", "A2", "A3"]) },
  { file: "002-timer.md", text: spec(Array.from({ length: 20 }, (_, i) => `B${i + 1}`)) },
  { file: "003-history.md", text: spec(["C1", "C2"]) },
];
const tests = [
  { id: "A1", title: "A1 signs in", file: "sign-in.spec.ts" },
  { id: "C2", title: "C2 lists runs", file: "history.spec.ts" },
  { id: "Z9", title: "Z9 orphan", file: "orphan.spec.ts" },
];

test("triageSettings: on by default, max 60, 0 = no limit, false turns it off", () => {
  assert.deepEqual(triageSettings({}), { on: true, maxIds: DEFAULT_TRIAGE_MAX_IDS });
  assert.equal(DEFAULT_TRIAGE_MAX_IDS, 60);
  assert.deepEqual(triageSettings({ regressTriage: false, regressTriageMaxIds: 0 }), { on: false, maxIds: 0 });
  assert.equal(triageSettings({ regressTriageMaxIds: -1 }).maxIds, 60);
  assert.equal(triageSettings({ regressTriageMaxIds: "5" }).maxIds, 60);
});

test("decideTriage: off, HARNESS only, too many, and the IDs to judge", () => {
  assert.match(decideTriage(["A1"], { on: false, maxIds: 60 }).skip, /off/);
  assert.match(decideTriage(["HARNESS"], { on: true, maxIds: 60 }).skip, /HARNESS/);
  const many = Array.from({ length: 61 }, (_, i) => `B${i}`);
  const big = decideTriage(many, { on: true, maxIds: 60 });
  assert.deepEqual(big.ids, []);
  assert.match(big.skip, /61 failing tests is more than regressTriageMaxIds \(60\)/);
  assert.equal(decideTriage(many, { on: true, maxIds: 0 }).ids.length, 61);
  assert.deepEqual(decideTriage(["A1", "HARNESS", "A1", "C2"], { on: true, maxIds: 60 }), { ids: ["A1", "C2"], skip: null });
});

test("decideTriage: a run stopped early is triaged even over regressTriageMaxIds; a full run or the time limit is not", () => {
  const many = Array.from({ length: 61 }, (_, i) => `B${i}`);
  const on = { on: true, maxIds: 60 };
  // --max-failures=60 with several workers ends at 61..60+workers failures
  assert.equal(decideTriage(many, on, { stop: { reason: "max-failures" } }).ids.length, 61);
  assert.equal(decideTriage(many, on, { stop: { reason: "ratio" } }).ids.length, 61);
  for (const stop of [null, { reason: "time limit" }, { reason: "stopped" }]) {
    const d = decideTriage(many, on, { stop });
    assert.deepEqual(d.ids, []);
    assert.match(d.skip, /61 failing tests is more than regressTriageMaxIds/);
  }
  // The other reasons still apply to a stopped run
  assert.match(decideTriage(many, { on: false, maxIds: 60 }, { stop: { reason: "max-failures" } }).skip, /off/);
  assert.match(decideTriage(["HARNESS"], on, { stop: { reason: "ratio" } }).skip, /HARNESS/);
});

test("specsOf: by the IDs the specs define, null when none does", () => {
  const m = specsOf(["A1", "C2", "B3", "Z9"], tests, specs);
  assert.equal(m.get("A1"), "specs/001-sign-in.md");
  assert.equal(m.get("C2"), "specs/003-history.md");
  assert.equal(m.get("B3"), "specs/002-timer.md"); // not in the report: the ID alone
  assert.equal(m.get("Z9"), null);
});

test("triageBatches: grouped by spec, small groups packed, big groups split, at most 15 per call", () => {
  const ids = ["C1", "Z9", ...Array.from({ length: 18 }, (_, i) => `B${i + 1}`), "A2", "A1"];
  const specOf = specsOf(ids, tests, specs);
  const batches = triageBatches(ids, specOf);
  assert.ok(batches.every((b) => b.ids.length <= 15));
  assert.deepEqual(batches.flatMap((b) => b.ids).sort(), [...ids].sort());
  // Spec 001's 2 IDs, then spec 002's 18 as 15 + 3, the last 3 packed with spec 003 and the IDs of no spec
  assert.deepEqual(batches, [
    { specs: ["specs/001-sign-in.md"], ids: ["A2", "A1"] },
    { specs: ["specs/002-timer.md"], ids: Array.from({ length: 15 }, (_, i) => `B${i + 1}`) },
    { specs: ["specs/002-timer.md", "specs/003-history.md"], ids: ["B16", "B17", "B18", "C1", "Z9"] },
  ]);
  // Groups are never split across batches unless they're bigger than the batch
  const small = triageBatches(["A1", "A2", "C1", "C2"], specsOf(["A1", "A2", "C1", "C2"], tests, specs), { size: 3 });
  assert.deepEqual(small.map((b) => b.ids), [["A1", "A2"], ["C1", "C2"]]);
});

test("sortVerdicts: only the batch's IDs, first verdict wins, unknown verdicts and silence are missing", () => {
  const s = sortVerdicts({ ids: [
    { id: "A1", verdict: "test", toWriter: "x" },
    { id: "A1", verdict: "implementation" },
    { id: "A2", verdict: "bogus" },
    { id: "Q1", verdict: "test" },
    { id: "A3", verdict: "unsure", question: "?" },
  ] }, ["A1", "A2", "A3", "C1"]);
  assert.deepEqual(s.test.map((x) => x.id), ["A1"]);
  assert.deepEqual(s.implementation, []);
  assert.deepEqual(s.unsure.map((x) => x.id), ["A3"]);
  assert.deepEqual(s.missing, ["A2", "C1"]);
  assert.deepEqual(sortVerdicts(null, ["A1"]).missing, ["A1"]);
});

test("proposedSpecFile: only an existing spec file", () => {
  const files = ["specs/001-sign-in.md"];
  assert.equal(proposedSpecFile({ specFile: "/impl/specs/001-sign-in.md" }, files), "specs/001-sign-in.md");
  assert.equal(proposedSpecFile({ specFile: "specs/009-nope.md" }, files), null);
  assert.equal(proposedSpecFile({ specFile: "../etc/passwd" }, files), null);
  assert.equal(proposedSpecFile({}, files), null);
});

test("parseRecentLog and regressNote list the recent changes with their specs", () => {
  const text = "\x1eabc1234\t2026-01-02T00:00:00Z\tAdd export (#12)\n\nspecs/004-export.md\nsrc/a.ts\n\x1edef5678\t2026-01-01T00:00:00Z\tFix\tthing\n\nsrc/b.ts\n";
  const commits = parseRecentLog(text);
  assert.deepEqual(commits, [
    { sha: "abc1234", at: "2026-01-02T00:00:00Z", subject: "Add export (#12)", specs: ["specs/004-export.md"] },
    { sha: "def5678", at: "2026-01-01T00:00:00Z", subject: "Fix\tthing", specs: [] },
  ]);
  const note = regressNote({ sha: "abc1234", base: "main", commits, since: "2025-12-31T00:00:00Z" });
  assert.match(note, /## Regress mode/);
  assert.match(note, /no implementation in flight/);
  assert.match(note, /regression on the base branch/);
  assert.match(note, /"suspect"/);
  assert.match(note, /"specFile": "specs\/<file>.md"/);
  assert.match(note, /since the last full regression run that passed \(2025-12-31T00:00:00Z\)/);
  assert.match(note, /- `abc1234` Add export \(#12\) \(specs: specs\/004-export.md\)/);
  assert.match(regressNote({ sha: "a", base: "main" }), /No list of recent changes/);
});

test("regressionIssue: spec line first, IDs, scrubbed hints, suspected cause", () => {
  const items = [
    { id: "A1", verdict: "implementation", toImplementer: "Steps: sign in. Observed: the list shows 0 items. Use page.getByRole('list') to see.", suspect: "specs/004-export.md (#12)" },
    { id: "A2", verdict: "implementation", toImplementer: "Required (spec 001 A2): the name is shown.", suspect: "unknown" },
  ];
  const { title, body, dropped } = regressionIssue({ spec: "specs/001-sign-in.md", items }, { sha: "abc1234", base: "main", regressIssue: 7, mark: "<!-- mark -->" });
  assert.equal(title, "regression on main: specs/001-sign-in.md");
  assert.equal(body.split("\n")[0], "spec: specs/001-sign-in.md");
  assert.match(body, /IDs: A1, A2/);
  assert.match(body, /- \*\*A1\*\*: Steps: sign in\. Observed: the list shows 0 items\.$/m);
  assert.doesNotMatch(body, /getByRole/);
  assert.deepEqual(dropped.map((d) => d.id), ["A1"]);
  assert.match(body, /Suspected cause: specs\/004-export.md \(#12\)$/m);
  assert.match(body, /Found by the regression run in #7\./);
  assert.match(body, /<!-- mark -->/);

  const unknown = regressionIssue({ spec: null, items: [items[1]] }, { sha: "a", base: "main" });
  assert.doesNotMatch(unknown.body, /^spec:/m);
  assert.match(unknown.body, /Add a `spec: specs\/<file>.md` line/);
  assert.match(unknown.body, /Suspected cause: unknown/);
});

test("groupBySpec: one group per spec, unknown last", () => {
  const specOf = new Map([["A1", "specs/001-sign-in.md"], ["C1", "specs/003-history.md"], ["Z9", null], ["A2", "specs/001-sign-in.md"]]);
  const groups = groupBySpec([{ id: "Z9" }, { id: "C1" }, { id: "A1" }, { id: "A2" }], specOf);
  assert.deepEqual(groups.map((g) => [g.spec, g.ids]), [["specs/001-sign-in.md", ["A1", "A2"]], ["specs/003-history.md", ["C1"]], [null, ["Z9"]]]);
});

test("triageTable: the outcome per ID, no test content, or why nothing was triaged", () => {
  const specOf = new Map([["A1", "specs/001-sign-in.md"], ["A2", "specs/001-sign-in.md"], ["C1", "specs/003-history.md"], ["C2", "specs/003-history.md"], ["Z9", null]]);
  const sorted = {
    test: [{ id: "A1", toWriter: "SECRET test detail" }, { id: "C2", toWriter: "x" }],
    implementation: [{ id: "A2" }],
    spec: [{ id: "C1", specProblem: "C1 contradicts | spec 002" }],
    unsure: [],
    missing: ["Z9"],
  };
  const rows = triageRows({
    sorted, specOf, testResults: new Map([["A1", "passes"], ["C2", "fails"]]), issues: new Map([["A2", 41]]), specPrs: new Map([["C1", "https://example.test/pr/3"]]),
  });
  assert.deepEqual(rows.map((r) => r.id), ["A1", "A2", "C2", "C1", "Z9"]);
  const table = triageTable(rows);
  assert.match(table, /### Triage/);
  assert.match(table, /test 2, implementation 1, spec 1, no verdict 1/);
  assert.match(table, /\| A1 \| 001-sign-in.md \| test \| test fixed in the holdout; passes now \|/);
  assert.match(table, /\| C2 \| 003-history.md \| test \| test fixed in the holdout; still fails/);
  assert.match(table, /\| A2 \| 001-sign-in.md \| implementation \| regression: #41 \|/);
  assert.match(table, /C1 contradicts \\\| spec 002 Spec PR: https:\/\/example.test\/pr\/3/);
  assert.match(table, /\| Z9 \| \? \| no verdict \|/);
  assert.doesNotMatch(table, /SECRET/);
  assert.match(triageTable([], { skip: "too many" }), /Not triaged: too many\./);
  assert.equal(triageTable([]), "");
});

test("unresolvedIds and triageNames", () => {
  assert.deepEqual(unresolvedIds(["A1", "A2", "HARNESS"], new Map([["A1", "passes"], ["A2", "fails"]])), ["A2", "HARNESS"]);
  assert.deepEqual(triageNames("2026-01-01T00-00-00-000Z", 2), {
    dir: "triage-2", branch: "holdout/regress-triage-2026-01-01T00-00-00-000Z-2", specBranch: "spec/regress-triage-2026-01-01T00-00-00-000Z-2",
  });
});

// A stub judge per batch, and recorders for every effect
// By default the re-run passes the tests the writer fixed (and swept) and fails the rest: a regression fails again
function harness(verdicts, { rerun = null, fixOk = true, swept = null } = {}) {
  const calls = { judge: [], fix: [], rerun: [], issues: [], comments: [], specs: [] };
  const fixedIds = new Set();
  rerun ??= (ids) => ids.map((id) => ({ id, status: fixedIds.has(id) ? "passed" : "failed" }));
  let issueNo = 100;
  return {
    calls,
    deps: {
      judge: (batch, n, opts) => { calls.judge.push({ ids: batch.ids, n, causes: opts?.causes ?? [] }); return verdicts(batch, n); },
      fixTests: (items, { n, causes }) => {
        calls.fix.push({ ids: items.map((x) => x.id), n, ...(swept ? { causes } : {}) });
        const more = swept ? swept(items, n) : [];
        if (fixOk) for (const id of [...items.map((x) => x.id), ...(more ?? [])]) fixedIds.add(id);
        return swept ? { ok: fixOk, swept: more } : fixOk;
      },
      rerun: (ids) => { calls.rerun.push(ids); return rerun(ids); },
      openIssue: (x) => { calls.issues.push(x); return ++issueNo; },
      commentIssue: (x) => { calls.comments.push(x); return x.issue; },
      proposeSpec: ({ items, n }) => { calls.specs.push({ ids: items.map((x) => x.id), n }); return `https://example.test/spec/${n}`; },
    },
  };
}

test("runTriage routes each verdict: tests fixed and re-run, regressions to one issue per spec, spec PR, unsure re-run", () => {
  const ids = ["A1", "A2", "A3", "C1", "C2", "Z9"];
  const specOf = specsOf(ids, tests, specs);
  const table = {
    A1: { verdict: "test", toWriter: "w" },
    A2: { verdict: "implementation", toImplementer: "Steps: a. Observed: b. Required (spec 001 A2): c.", suspect: "specs/003-history.md" },
    A3: { verdict: "implementation", toImplementer: "Steps: d." },
    C1: { verdict: "spec", specProblem: "ambiguous" },
    C2: { verdict: "implementation", toImplementer: "Steps: e." },
    Z9: { verdict: "unsure", question: "which?" },
  };
  // On the re-run the fixed A1 and the unsure Z9 pass; the implementation verdicts fail again
  const { calls, deps } = harness((batch) => ({ ids: batch.ids.map((id) => ({ id, ...table[id] })) }),
    { rerun: (ids) => ids.map((id) => ({ id, status: ["A1", "Z9"].includes(id) ? "passed" : "failed" })) });
  const out = runTriage({ ids, failing: ids, specOf, ...deps, issueContext: { sha: "abc", base: "main", regressIssue: 5 } });
  assert.equal(calls.judge.length, 1);
  assert.deepEqual(calls.fix, [{ ids: ["A1"], n: 1 }]);
  // The unsure Z9 and the implementation verdicts run once more with the fixed A1; Z9 passes there
  assert.deepEqual(calls.rerun, [["A1", "Z9", "A2", "A3", "C2"]]);
  assert.deepEqual(calls.issues.map((i) => [i.spec, i.ids]), [["specs/001-sign-in.md", ["A2", "A3"]], ["specs/003-history.md", ["C2"]]]);
  assert.equal(calls.issues[0].body.split("\n")[0], "spec: specs/001-sign-in.md");
  assert.deepEqual(calls.specs, [{ ids: ["C1"], n: 1 }]);
  assert.deepEqual(Object.fromEntries(out.issues), { A2: 101, A3: 101, C2: 102 });
  assert.equal(out.testResults.get("A1"), "passes");
  assert.deepEqual(out.unresolved, ["A2", "A3", "C1", "C2"]);
  const byId = Object.fromEntries(out.rows.map((r) => [r.id, r]));
  assert.equal(byId.Z9.verdict, "unsure");
  assert.match(byId.Z9.outcome, /passed on a re-run: the failure didn't repeat/);
  assert.match(byId.C1.outcome, /Spec PR: https:\/\/example.test\/spec\/1/);
});

test("runTriage: all outdated tests that pass after the fix leave nothing unresolved", () => {
  const ids = ["A1", "C2"];
  const { calls, deps } = harness((batch) => ({ ids: batch.ids.map((id) => ({ id, verdict: "test", toWriter: "w" })) }));
  const out = runTriage({ ids, specOf: specsOf(ids, tests, specs), ...deps });
  assert.deepEqual(calls.issues, []);
  assert.deepEqual(out.unresolved, []);
});

test("runTriage: a fix that wasn't applied isn't re-run, and a still-failing test stays unresolved", () => {
  const ids = ["A1", "C2"];
  const verdicts = (batch) => ({ ids: batch.ids.map((id) => ({ id, verdict: "test", toWriter: "w" })) });
  const notApplied = harness(verdicts, { fixOk: false });
  const a = runTriage({ ids, specOf: specsOf(ids, tests, specs), ...notApplied.deps });
  assert.deepEqual(notApplied.calls.rerun, []);
  assert.equal(a.testResults.get("A1"), "not-fixed");
  assert.deepEqual(a.unresolved, ["A1", "C2"]);

  const stillFails = harness(verdicts, { rerun: (xs) => xs.map((id) => ({ id, status: id === "C2" ? "failed" : "passed" })) });
  const b = runTriage({ ids, specOf: specsOf(ids, tests, specs), ...stillFails.deps });
  assert.deepEqual(b.unresolved, ["C2"]);
});

test("runTriage: batches of at most 15, a judge that fails or says nothing leaves the IDs for a human", () => {
  const ids = Array.from({ length: 20 }, (_, i) => `B${i + 1}`);
  const { calls, deps } = harness((batch, n) => {
    if (n === 1) throw new Error("judge timed out");
    return null;
  });
  const logs = [];
  const out = runTriage({ ids, specOf: specsOf(ids, tests, specs), ...deps, log: (m) => logs.push(m) });
  assert.deepEqual(calls.judge.map((c) => c.ids.length), [15, 5]);
  assert.equal(out.sorted.missing.length, 20);
  assert.equal(out.rows.every((r) => r.verdict === "none"), true);
  assert.ok(logs.some((l) => /the judge call failed: judge timed out/.test(l)));
  assert.deepEqual(calls.fix, []);
});

test("testCauses: the distinct causes of the test items, trimmed, missing or empty ones skipped", () => {
  const items = [
    { id: "A1", cause: "spec 004: cards  other than the current one are collapsed\nby default" },
    { id: "A2", cause: "spec 004: cards other than the current one are collapsed by default" },
    { id: "A3" },
    { id: "A4", cause: "  " },
    { id: "A5", cause: 7 },
    { id: "B1", cause: "spec 005: the preset list now has 12 items" },
  ];
  assert.deepEqual(testCauses(items), ["spec 004: cards other than the current one are collapsed by default", "spec 005: the preset list now has 12 items"]);
  assert.deepEqual(testCauses([]), []);
  assert.deepEqual(testCauses(undefined), []);
  assert.equal(testCauses([{ cause: "x".repeat(500) }])[0].length, 300);
});

test("sortVerdicts keeps the judge's cause on test items (and works without one)", () => {
  const s = sortVerdicts({ ids: [{ id: "A1", verdict: "test", toWriter: "w", cause: "spec 004: c" }, { id: "A2", verdict: "test", toWriter: "w" }] }, ["A1", "A2"]);
  assert.deepEqual(testCauses(s.test), ["spec 004: c"]);
});

test("sweepNote: empty without causes; otherwise the causes, the whole suite incl. helpers, and the updated-tests file", () => {
  assert.equal(sweepNote([], ".f"), "");
  assert.equal(sweepNote(undefined, ".f"), "");
  const note = sweepNote(["spec 004: cards are collapsed by default"], ".blindforge-updated-tests");
  assert.match(note, /- spec 004: cards are collapsed by default/);
  assert.match(note, /every file in `\/work\/tests\/`, including `tests\/helpers\/`/);
  assert.match(note, /fix the helper once/);
  assert.match(note, /skip tests you were told not to modify/);
  assert.match(note, /`\/work\/\.blindforge-updated-tests`/);
});

test("withSwept and fixOutcome: the re-run takes the fixed IDs and the swept ones not among them", () => {
  assert.deepEqual(withSwept(["A1", "A2"], ["A2", "C1", "C1", "B3"]), { ids: ["A1", "A2", "C1", "B3"], extra: ["C1", "B3"] });
  assert.deepEqual(withSwept([], ["C1"]), { ids: ["C1"], extra: ["C1"] });
  assert.deepEqual(withSwept(["A1"], undefined), { ids: ["A1"], extra: [] });
  assert.deepEqual(fixOutcome(true), { ok: true, swept: [] });
  assert.deepEqual(fixOutcome(false), { ok: false, swept: [] });
  assert.deepEqual(fixOutcome({ ok: true, swept: ["C1"] }), { ok: true, swept: ["C1"] });
  assert.deepEqual(fixOutcome({ ok: false, swept: ["C1"] }), { ok: false, swept: [] });
  assert.deepEqual(fixOutcome(null), { ok: false, swept: [] });
});

test("runTriage: tests swept for the same causes are re-run with the fixed ones, logged, and get their own rows", () => {
  const ids = ["A1", "A2"];
  const specOf = specsOf(ids, tests, specs);
  const lines = [];
  const { calls, deps } = harness(
    (batch) => ({ ids: [
      { id: "A1", verdict: "test", toWriter: "w", cause: "spec 003: cards are collapsed by default" },
      { id: "A2", verdict: "implementation", toImplementer: "Steps: a." },
    ] }),
    { swept: () => ["A1", "C1", "B4", "A2"], rerun: (xs) => xs.map((id) => ({ id, status: id === "B4" ? "failed" : "passed" })) },
  );
  const out = runTriage({ ids, specOf, ...deps, log: (l) => lines.push(l) });
  assert.deepEqual(calls.fix, [{ ids: ["A1"], n: 1, causes: ["spec 003: cards are collapsed by default"] }]);
  // A1 fixed, then the swept ones; A2 runs too but its own verdict stands
  assert.deepEqual(calls.rerun, [["A1", "C1", "B4", "A2"]]);
  assert.ok(lines.includes("regress triage: swept 3 more test(s) for the same causes: C1, B4, A2 (spec 003: cards are collapsed by default)"));
  assert.deepEqual(out.swept, ["C1", "B4", "A2"]);
  assert.equal(out.testResults.get("C1"), "passes");
  assert.equal(out.testResults.get("B4"), "fails");
  assert.equal(out.testResults.has("A2"), false);
  assert.deepEqual(out.unresolved, ["A2"]);
  const byId = Object.fromEntries(out.rows.map((r) => [r.id, r]));
  assert.equal(byId.C1.verdict, "swept");
  assert.match(byId.C1.outcome, /passes now/);
  assert.match(byId.B4.outcome, /still fails/);
  assert.equal(byId.A2.verdict, "implementation");
  assert.match(triageTable(out.rows), /test 1, implementation 1, swept 2/);
});

test("runTriage: a fix that didn't merge sweeps nothing", () => {
  const ids = ["A1"];
  const { calls, deps } = harness((batch) => ({ ids: batch.ids.map((id) => ({ id, verdict: "test", toWriter: "w", cause: "c" })) }),
    { fixOk: false, swept: () => ["C1"] });
  const out = runTriage({ ids, specOf: specsOf(ids, tests, specs), ...deps });
  assert.deepEqual(calls.rerun, []);
  assert.deepEqual(out.swept, []);
});

// ---- Specs merged but not implemented yet ----
const unimpl = [{ file: "specs/014-collapse.md", num: "014", issue: 45 }];

test("citesSpec: by number in any common form, or by file name; not another number", () => {
  const s = unimpl[0];
  for (const t of ["spec 014: cards are collapsed", "Spec 14 changes spec 003 A5", "spec #14", "per specs/014-collapse.md", "014-collapse says", "spec-014"]) {
    assert.equal(citesSpec(t, s), true, t);
  }
  for (const t of ["spec 140: x", "spec 0141", "spec 003: x", "14 items", "", null]) assert.equal(citesSpec(t, s), false, String(t));
  assert.equal(citesSpec("spec 7", { file: "specs/x.md", num: null, issue: 1 }), false);
});

test("guardUnimplemented: test verdicts by their cause and implementation verdicts by suspect or hint become unsure", () => {
  const sorted = {
    test: [
      { id: "A1", verdict: "test", toWriter: "w", cause: "spec 014: cards other than the current one are collapsed by default" },
      { id: "A2", verdict: "test", toWriter: "the test depends on spec 014, which isn't implemented yet" }, // no cause: kept
      { id: "A3", verdict: "test", toWriter: "w", cause: "spec 009: the list has 12 items" },
    ],
    implementation: [
      { id: "C1", verdict: "implementation", toImplementer: "Steps: a.", suspect: "spec 14 merged without an implementation build" },
      { id: "C2", verdict: "implementation", toImplementer: "Required (specs/014-collapse.md C2): collapsed." },
      { id: "C3", verdict: "implementation", toImplementer: "Steps: b.", suspect: "specs/003-history.md" },
    ],
    spec: [{ id: "D1", verdict: "spec", specProblem: "spec 014 contradicts spec 003" }],
    unsure: [{ id: "Z9", verdict: "unsure", question: "?" }],
    missing: ["E1"],
  };
  const { sorted: out, ignored } = guardUnimplemented(sorted, unimpl);
  assert.deepEqual(out.test.map((x) => x.id), ["A2", "A3"]);
  assert.deepEqual(out.implementation.map((x) => x.id), ["C3"]);
  assert.deepEqual(out.spec.map((x) => x.id), ["D1"]);
  assert.deepEqual(out.unsure.map((x) => x.id), ["Z9", "A1", "C1", "C2"]);
  assert.match(out.unsure[1].question, /specs\/014-collapse\.md, which is merged but not implemented yet \(issue #45 is open\)/);
  assert.deepEqual(out.missing, ["E1"]);
  assert.deepEqual(ignored, [{ spec: unimpl[0], ids: ["A1", "C1", "C2"] }]);
  assert.deepEqual(ignoredLines(ignored), ["regress triage: ignored verdict(s) based on unimplemented spec 014 (issue #45 open): A1, C1, C2"]);
  // Nothing unimplemented: unchanged
  const same = guardUnimplemented(sorted, []);
  assert.deepEqual(same.sorted.test.map((x) => x.id), ["A1", "A2", "A3"]);
  assert.deepEqual(same.ignored, []);
});

test("runTriage: verdicts resting on an unimplemented spec are not fixed, swept or filed, and are logged", () => {
  const ids = ["A1", "A2", "C2"];
  const { calls, deps } = harness(() => ({ ids: [
    { id: "A1", verdict: "test", toWriter: "w", cause: "spec 014: collapsed by default" },
    { id: "A2", verdict: "test", toWriter: "w", cause: "spec 003: renamed" },
    { id: "C2", verdict: "implementation", toImplementer: "Steps: a.", suspect: "spec 014 merged without an implementation build" },
  ] }));
  const logs = [];
  const out = runTriage({ ids, specOf: specsOf(ids, tests, specs), ...deps, unimplemented: unimpl, log: (m) => logs.push(m) });
  assert.deepEqual(calls.fix, [{ ids: ["A2"], n: 1 }]);
  assert.deepEqual(calls.issues, []);
  assert.ok(logs.includes("regress triage: ignored verdict(s) based on unimplemented spec 014 (issue #45 open): A1, C2"));
  const byId = Object.fromEntries(out.rows.map((r) => [r.id, r]));
  assert.equal(byId.A1.verdict, "unsure");
  assert.equal(byId.C2.verdict, "unsure");
  assert.deepEqual(out.unresolved, ["A1", "C2"]);
});

test("unimplementedNote / unimplementedWriterNote: the specs and the rule, empty when none", () => {
  const n = unimplementedNote(unimpl);
  assert.match(n, /`specs\/014-collapse\.md` \(issue #45 is open\)/);
  assert.match(n, /These specs are merged but NOT implemented yet\. Judge the app against the behaviour before them\. Never give a `test` verdict or a cause based on them, never update tests to their behaviour, and never file an implementation issue because the app lacks their behaviour\./);
  assert.equal(unimplementedNote([]), "");
  assert.match(unimplementedWriterNote(unimpl), /Never update a test .* to their behaviour/);
  assert.equal(unimplementedWriterNote([]), "");
});

test("triageFixOwners: regress fix PRs whose findings or causes cite an unimplemented spec", () => {
  const prs = [
    { title: "holdout: fix tests flagged by the judge (regress o/app@abc)", body: [
      "🤖 The judge found …", "",
      "- **A5**: Spec 014 changes spec 003 A5: cards are collapsed by default.",
      "- **B2**: Spec 002 B2: the total is 3.", "",
      "It also updated other tests outdated by the same cause: A6, A7.",
    ].join("\n") },
    { title: "holdout: fix tests flagged by the judge (regress o/app@def)", body: [
      "- **C1**: the step order is wrong.", "", "Causes: spec 14: collapsed by default", "",
      "It also updated other tests outdated by the same cause: C4.",
    ].join("\n") },
    { title: "holdout: fix tests flagged by the judge (o/app#9)", body: "- **D1**: spec 014: x" }, // a build's fix: its own ledger
    { title: "holdout: fix tests flagged by the judge (regress o/app@ghi)", body: "- **E1**: spec 009: x\n\nIt also updated other tests outdated by the same cause: E2." },
  ];
  assert.deepEqual([...triageFixOwners(prs, unimpl)].sort(), [["A5", 45], ["A6", 45], ["A7", 45], ["C4", 45]]);
  assert.equal(triageFixOwners(prs, []).size, 0);
});

test("normalizeCause and existingIssueOf", () => {
  assert.equal(normalizeCause("  The preset list  hides 2 presets. "), "the preset list hides 2 presets");
  assert.equal(normalizeCause("The \"Preset\" list hides 2 presets"), normalizeCause("the preset list hides 2 presets!"));
  assert.equal(existingIssueOf({ existingIssue: 12 }), 12);
  assert.equal(existingIssueOf({ existingIssue: "#12" }), 12);
  assert.equal(existingIssueOf({ existingIssue: "twelve" }), null);
  assert.equal(existingIssueOf({}), null);
});

const many = [
  { file: "001-sign-in.md", text: spec(["A1", "A2", "A3"]) },
  { file: "003-history.md", text: spec(["C1", "C2"]) },
  { file: "007-presets.md", text: spec(["P1"]) },
];
const manyOf = new Map([["A1", "specs/001-sign-in.md"], ["A2", "specs/001-sign-in.md"], ["C1", "specs/003-history.md"], ["C2", "specs/003-history.md"], ["P1", "specs/007-presets.md"]]);
const files = many.map((s) => `specs/${s.file}`);

test("groupByCause: one group per cause across specs, verdicts without a cause per spec", () => {
  const items = [
    { id: "A1", cause: "The preset list hides 2 presets.", toImplementer: "Required (spec 007 P1): every preset is listed." },
    { id: "C1", cause: "the preset list hides 2 presets", toImplementer: "Required (spec 003 C1): x." },
    { id: "P1", cause: "the preset list  hides 2 presets", toImplementer: "Required (spec 007 P1): every preset is listed." },
    { id: "A2", cause: "the timer does not start", existingIssue: "#40" },
    { id: "C2", toImplementer: "Steps: e." },
  ];
  const groups = groupByCause(items, manyOf, { specFiles: files });
  assert.deepEqual(groups.map((g) => g.ids), [["A1", "C1", "P1"], ["A2"], ["C2"]]);
  assert.equal(groups[0].cause, "The preset list hides 2 presets.");
  assert.deepEqual(groups[0].specs, ["specs/001-sign-in.md", "specs/003-history.md", "specs/007-presets.md"]);
  assert.equal(groups[0].spec, "specs/007-presets.md");
  assert.equal(groups[1].existingIssue, 40);
  assert.equal(groups[2].cause, "");
  assert.equal(groups[2].spec, "specs/003-history.md");
});

test("mainSpec: most cited, newest on a tie, else the spec most IDs belong to", () => {
  const cite = (id, text) => ({ id, toImplementer: text });
  assert.equal(mainSpec([cite("A1", "spec 001"), cite("A2", "spec 003"), cite("C1", "spec 003")], manyOf, files), "specs/003-history.md");
  assert.equal(mainSpec([cite("A1", "spec 001"), cite("C1", "Spec 007")], manyOf, files), "specs/007-presets.md");
  assert.equal(mainSpec([cite("A1", "x"), cite("A2", "y"), cite("C1", "z")], manyOf, files), "specs/001-sign-in.md");
  assert.equal(mainSpec([cite("A1", "x"), cite("C1", "z")], manyOf, files), "specs/003-history.md");
  assert.equal(mainSpec([cite("Z9", "x")], new Map(), []), null);
});

test("regressionIssue for a cause: title from the cause, Cause/IDs/specs lines, spec line first", () => {
  const group = groupByCause([
    { id: "A1", cause: "the preset list hides 2 presets", toImplementer: "Steps: open presets. Required (spec 007 P1): all.", suspect: "specs/007-presets.md" },
    { id: "C1", cause: "the preset list hides 2 presets", toImplementer: "Steps: b." },
  ], manyOf, { specFiles: files })[0];
  const { title, body } = regressionIssue(group, { sha: "abc", base: "main", regressIssue: 5, mark: "<!-- m -->" });
  assert.equal(title, "regression on main: the preset list hides 2 presets");
  assert.equal(body.split("\n")[0], "spec: specs/007-presets.md");
  assert.match(body, /^Cause: the preset list hides 2 presets$/m);
  assert.match(body, /^IDs: A1, C1$/m);
  assert.match(body, /^Specs of these tests: specs\/001-sign-in.md, specs\/003-history.md$/m);
  assert.match(body, /- \*\*C1\*\*: Steps: b\./);
  const long = regressionIssue({ ...group, cause: "x".repeat(200) }, { sha: "a", base: "main" });
  assert.ok(long.title.length <= "regression on main: ".length + 90);
  assert.match(long.title, /…$/);
});

test("regressionCauses and matchExisting: the Cause line, a cause-like title, the judge's existingIssue", () => {
  const existing = regressionCauses([
    { number: 12, title: "regression on main: specs/001-sign-in.md", body: "<!-- m -->\nIDs: A1" },
    { number: 15, title: "regression on main: the preset list hides 2…", body: "<!-- m -->\nCause: The preset list hides 2 presets.\nIDs: P1" },
    { number: 18, title: "regression on main: the timer does not start", body: "<!-- m -->\nIDs: B1" },
    { number: 20, title: "regression on main: other", body: "no mark" },
  ], { mark: "<!-- m -->" });
  assert.deepEqual(existing, [
    { issue: 12, title: "regression on main: specs/001-sign-in.md", cause: "" },
    { issue: 15, title: "regression on main: the preset list hides 2…", cause: "The preset list hides 2 presets." },
    { issue: 18, title: "regression on main: the timer does not start", cause: "the timer does not start" },
  ]);
  assert.equal(matchExisting({ cause: "the preset list hides 2 presets" }, existing), 15);
  assert.equal(matchExisting({ cause: "The timer does not start." }, existing), 18);
  assert.equal(matchExisting({ cause: "something else" }, existing), null);
  assert.equal(matchExisting({ cause: "something else", existingIssue: 12 }, existing), 12);
  assert.equal(matchExisting({ cause: "something else", existingIssue: 99 }, existing), null);
  assert.equal(matchExisting({ cause: "" }, existing), null);
});

test("regressionComment: an IDs line the known-regressions reader picks up", () => {
  const { body } = regressionComment({ cause: "c", ids: ["A1", "C1"], specs: ["specs/001-sign-in.md"], items: [{ id: "A1", toImplementer: "Steps: a." }, { id: "C1" }] }, { sha: "abc", base: "main", regressIssue: 5 });
  assert.match(body, /^IDs: A1, C1$/m);
  assert.match(body, /same cause \(c\)/);
  assert.match(body, /Found by the regression run in #5\./);
});

test("knownCausesNote: open issues and this run's causes, or nothing", () => {
  assert.equal(knownCausesNote([], []), "");
  const note = knownCausesNote([{ issue: 15, title: "t", cause: "the preset list hides 2 presets" }, { issue: 12, title: "regression on main: specs/001-sign-in.md", cause: "" }], ["The preset list hides 2 presets.", "the timer does not start"]);
  assert.match(note, /## Regressions already filed/);
  assert.match(note, /- #15: the preset list hides 2 presets/);
  assert.match(note, /- #12: regression on main: specs\/001-sign-in.md \(no cause recorded\)/);
  assert.match(note, /- \(this run\) the timer does not start/);
  assert.doesNotMatch(note, /\(this run\) The preset/);
  assert.match(note, /existingIssue/);
});

test("runTriage: one issue per cause across specs, IDs of a filed cause added to the open issue", () => {
  const ids = ["A1", "A2", "C1", "C2", "P1"];
  const table = {
    A1: { verdict: "implementation", cause: "the preset list hides 2 presets", toImplementer: "Required (spec 007 P1): all presets." },
    C1: { verdict: "implementation", cause: "The preset list hides 2 presets.", toImplementer: "Steps: c." },
    P1: { verdict: "implementation", cause: "the preset list hides 2 presets", toImplementer: "Steps: p." },
    A2: { verdict: "implementation", cause: "the timer does not start", toImplementer: "Steps: t." },
    C2: { verdict: "implementation", cause: "history shows no runs", existingIssue: 30, toImplementer: "Steps: h." },
  };
  const { calls, deps } = harness((batch) => ({ ids: batch.ids.map((id) => ({ id, ...table[id] })) }));
  const lines = [];
  const out = runTriage({
    ids, specOf: manyOf, ...deps, specFiles: files, log: (l) => lines.push(l),
    existing: [{ issue: 18, title: "regression on main: the timer does not start", cause: "the timer does not start" }, { issue: 30, title: "regression on main: x", cause: "x" }],
    issueContext: { sha: "abc", base: "main", regressIssue: 5 },
  });
  assert.deepEqual(calls.issues.map((i) => [i.title, i.spec, i.ids]), [["regression on main: the preset list hides 2 presets", "specs/007-presets.md", ["A1", "C1", "P1"]]]);
  assert.deepEqual(calls.comments.map((c) => [c.issue, c.ids]), [[18, ["A2"]], [30, ["C2"]]]);
  assert.match(calls.comments[0].body, /^IDs: A2$/m);
  assert.deepEqual(Object.fromEntries(out.issues), { A1: 101, C1: 101, P1: 101, A2: 18, C2: 30 });
  assert.ok(lines.includes("regress triage: regression #101 (cause: the preset list hides 2 presets): A1, C1, P1"));
  assert.ok(lines.includes("regress triage: added IDs to existing #18 (cause: the timer does not start): A2"));
  assert.match(out.rows.find((r) => r.id === "A2").outcome, /regression: #18 \(added to the open issue with the same cause\)/);
});

test("runTriage: later batches get the implementation causes of earlier ones", () => {
  const ids = Array.from({ length: 20 }, (_, i) => `B${i + 1}`);
  const specOf = specsOf(ids, [], specs);
  const { calls, deps } = harness((batch) => ({ ids: batch.ids.map((id) => ({ id, verdict: "implementation", cause: "the timer does not start", toImplementer: "x" })) }));
  runTriage({ ids, specOf, ...deps });
  assert.deepEqual(calls.judge.map((j) => j.causes), [[], ["the timer does not start"]]);
  assert.equal(calls.issues.length, 1);
  assert.equal(calls.issues[0].ids.length, 20);
});

test("runTriage: an unsure test that fails again on the re-run stays for a human, with the judge's question", () => {
  const ids = ["Z9"];
  const logs = [];
  const { calls, deps } = harness(() => ({ ids: [{ id: "Z9", verdict: "unsure", question: "which?" }] }),
    { rerun: (ids) => ids.map((id) => ({ id, status: "failed" })) });
  const out = runTriage({ ids, specOf: specsOf(ids, tests, specs), ...deps, log: (m) => logs.push(m) });
  assert.deepEqual(calls.rerun, [["Z9"]]);
  assert.deepEqual(out.unresolved, ["Z9"]);
  assert.match(out.rows[0].outcome, /^needs a human: which\?/);
  assert.ok(logs.includes("regress triage: the unsure and implementation tests on a re-run: 0 of 1 pass"));
});

test("runTriage: an implementation verdict whose test passes on the re-run files no regression issue", () => {
  const ids = ["A2", "A3"];
  const { calls, deps } = harness(() => ({ ids: [
    { id: "A2", verdict: "implementation", toImplementer: "Steps: a." },
    { id: "A3", verdict: "implementation", toImplementer: "Steps: b." },
  ] }), { rerun: (ids) => ids.map((id) => ({ id, status: id === "A2" ? "passed" : "failed" })) });
  const out = runTriage({ ids, specOf: specsOf(ids, tests, specs), ...deps });
  assert.deepEqual(calls.issues.map((i) => i.ids), [["A3"]]);
  assert.deepEqual(out.unresolved, ["A3"]);
  assert.match(out.rows.find((r) => r.id === "A2").outcome, /passed on a re-run: the failure didn't repeat, so no regression issue/);
});
