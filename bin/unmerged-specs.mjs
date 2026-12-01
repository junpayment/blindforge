// Tests of specs whose issue isn't merged yet, for `blindforge regress`.
//
// A build merges its spec's tests into the holdout repo when it starts, but the implementation reaches the base
// branch only when the build merges. Until then those tests fail on the base branch by design, and a regression run
// would report them next to the real regressions. A spec made by `blindforge spec` names its issue (`issue: #<n>`),
// and a merged build closes it ("Closes #<n>"), so the tests of a spec whose issue is still open are left out of the
// verdict: they still run, but they aren't failures, don't go into the regress issue and don't count as flaky.

import { acceptanceIds } from "./flaky-spec.mjs";

// regressSkipUnmerged (default true)
export const skipUnmerged = (app) => app?.regressSkipUnmerged !== false;

// The issue a spec was made for (`issue: #<n>` on a line of its own), or null
export function specIssue(text) {
  const m = String(text ?? "").match(/^issue:\s*#(\d+)\b/m);
  return m ? Number(m[1]) : null;
}

// specs: [{ file, text }] of the base branch; openIssues: issue numbers that are open.
// Returns Map<id, issue number> of the holdout IDs of specs whose issue is open
export function unmergedIds({ specs = [], openIssues = [] }) {
  const open = new Set([...openIssues].map(Number));
  const out = new Map();
  for (const s of specs) {
    const issue = specIssue(s.text);
    if (issue === null || !open.has(issue)) continue;
    for (const id of acceptanceIds(s.text).holdoutIds) if (!out.has(id)) out.set(id, issue);
  }
  return out;
}

// summary: [{ id, status }] of a holdout run. Returns { counted, skipped, issues }: counted is what the verdict looks
// at, skipped the tests of unmerged issues (passing or not), issues their sorted issue numbers
export function splitUnmerged(summary, unmerged) {
  const counted = [];
  const skipped = [];
  const issues = new Set();
  for (const x of summary) {
    const issue = unmerged.get(x.id);
    if (issue === undefined) counted.push(x);
    else { skipped.push(x); issues.add(issue); }
  }
  return { counted, skipped, issues: [...issues].sort((a, b) => a - b) };
}

// "3 tests of unmerged issues (#4, #7) skipped from the verdict", or "" when none were. excluded: they were left out
// of the run itself ("... excluded from the run")
export function unmergedNote({ skipped, issues }, { excluded = false } = {}) {
  if (!skipped.length) return "";
  const n = skipped.length;
  return `${n} test${n === 1 ? "" : "s"} of unmerged issue${issues.length === 1 ? "" : "s"} (${issues.map((i) => `#${i}`).join(", ")}) ${excluded ? "excluded from the run" : "skipped from the verdict"}`;
}

// split (splitUnmerged's result) plus the IDs left out of the run (they aren't in its report), each once.
// unmerged: Map<id, issue>. Returns { skipped, issues } for unmergedNote
export function withExcluded(split, excludedIds = [], unmerged = new Map()) {
  const ids = new Set([...split.skipped.map((x) => x.id), ...excludedIds]);
  const issues = new Set(split.issues);
  for (const id of excludedIds) if (unmerged.has(id)) issues.add(unmerged.get(id));
  return { skipped: [...ids].map((id) => ({ id })), issues: [...issues].sort((a, b) => a - b) };
}

// The specs on the base branch whose issue is open: merged (a spec PR merges before its build), but not implemented.
// specs: [{ file, text }] (file: "<nnn>-<name>.md"). Returns [{ file: "specs/<file>", num: "<nnn>" | null, issue }]
// in file order
export function unimplementedSpecs({ specs = [], openIssues = [] }) {
  const open = new Set([...openIssues].map(Number));
  return specs
    .map((s) => ({ file: `specs/${s.file}`, num: String(s.file).match(/^(\d+)-/)?.[1] ?? null, issue: specIssue(s.text) }))
    .filter((s) => s.issue !== null && open.has(s.issue))
    .sort((a, b) => a.file.localeCompare(b.file, "en", { numeric: true }));
}
