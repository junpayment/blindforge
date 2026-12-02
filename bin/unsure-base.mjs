// A build's judge answered `unsure` for some failing IDs. Before the build stops for a human, blindforge runs just
// those IDs against the base branch (the branch's merge base, i.e. the app without this change), BASE_RUNS times
// without retries, the same way the holdout writer's check runs against the unimplemented app:
//
//   passes on base every time  → the change broke it: the verdict becomes `implementation`, with a hint that says so
//   passes once, fails once    → the test is intermittent on base too: noted as flaky, and the build doesn't stop for it
//   fails on base every time   → stays `unsure` (the test, or the spec, needs a human)
//   no result on base          → stays `unsure` (e.g. the test doesn't exist on base, or was skipped)
//
// Pure functions; blindforge.mjs runs the tests and acts on the decision.

export const BASE_RUNS = 2;

// Per ID: { passed, failed } over the base runs. tests: [{ id, status }] as blindforge's reportTests returns them
// (Playwright's "expected", "unexpected", "flaky", "skipped"). A "flaky" result (passed on a retry) counts as both
export function baseOutcomes(tests, ids) {
  const out = new Map(ids.map((id) => [id, { passed: 0, failed: 0 }]));
  for (const t of tests ?? []) {
    const o = out.get(t.id);
    if (!o) continue;
    if (t.status === "expected") o.passed++;
    else if (t.status === "unexpected") o.failed++;
    else if (t.status === "flaky") { o.passed++; o.failed++; }
  }
  return out;
}

// What a run on base says about one ID: "passes", "flaky", "fails" or "none"
export function baseVerdict(outcome, { runs = BASE_RUNS } = {}) {
  const { passed = 0, failed = 0 } = outcome ?? {};
  if (passed > 0 && failed > 0) return "flaky";
  if (failed > 0) return "fails";
  if (passed >= runs) return "passes";
  return "none";
}

const ANSI = /\u001b\[[0-9;]*[A-Za-z]/g;

// The first line of the first failure's error message of this ID in a Playwright JSON report, without colours,
// at most `max` characters. "" when there is none
export function failureMessage(report, id, { max = 300 } = {}) {
  let found = "";
  const walk = (suite) => {
    for (const spec of suite.specs ?? []) {
      if (found || String(spec.title ?? "").split(/\s+/)[0] !== id) continue;
      for (const t of spec.tests ?? []) {
        for (const r of t.results ?? []) {
          const msg = r.error?.message ?? r.errors?.[0]?.message;
          if (found || r.status === "passed" || r.status === "skipped" || typeof msg !== "string") continue;
          const line = msg.replace(ANSI, "").split("\n").map((l) => l.trim()).find(Boolean) ?? "";
          found = line.length > max ? `${line.slice(0, max - 1)}…` : line;
        }
      }
    }
    for (const child of suite.suites ?? []) walk(child);
  };
  for (const suite of report?.suites ?? []) walk(suite);
  return found;
}

// The implementer's hint for an ID that passes on base and fails with this change. It goes through the hint ledger
// like any other (recordHints), so sentences that look like test code, such as most raw assertion messages, are dropped
export function baseHint({ id, specFile, failure = "", question = "" }) {
  const end = (s) => (/[.!?。…]$/.test(s) ? s : `${s}.`);
  return [
    `This passes on the base branch and fails with this change, so the change broke it.`,
    // "spec 003-offline A1", not the file name: the hint is split into sentences at ". "
    `Required (${specFile ? `spec ${String(specFile).replace(/^.*\//, "").replace(/\.md$/, "")} ` : ""}${id}): the behaviour that worked before this change must still work.`,
    failure ? `Observed with this change: ${end(failure)}` : "",
    question ? `The reviewer's note: ${end(question.trim())}` : "",
    "Where to look: what this change altered that the earlier behaviour relies on (moved, renamed, split or no longer loaded files, routes, data or settings).",
  ].filter(Boolean).join(" ");
}

// The judge's unsure items ([{ id, question }]) and the base outcomes (baseOutcomes) → what to do.
// failures: { <id>: first failure line on the branch } (failureMessage). Returns
// { implementation: [judge-shaped implementation items], flaky: [id], unsure: [items], lines: [log lines] }
export function decideUnsure(unsure, outcomes, { specFile, failures = {}, runs = BASE_RUNS } = {}) {
  const out = { implementation: [], flaky: [], unsure: [], lines: [] };
  for (const x of unsure) {
    const v = baseVerdict(outcomes.get(x.id), { runs });
    if (v === "passes") {
      out.implementation.push({
        id: x.id, verdict: "implementation", fromUnsure: true,
        toImplementer: baseHint({ id: x.id, specFile, failure: failures[x.id] ?? "", question: x.question ?? "" }),
      });
      out.lines.push(`judge: unsure → implementation for ${x.id} (passes on base, fails with this change)`);
    } else if (v === "flaky") {
      out.flaky.push(x.id);
      out.lines.push(`judge: ${x.id} passed once and failed once on base: flaky, not stopping the build for it`);
    } else {
      out.unsure.push(x);
      out.lines.push(v === "fails"
        ? `judge: ${x.id} also fails on base: still unsure`
        : `judge: ${x.id} has no result on base: still unsure`);
    }
  }
  return out;
}
