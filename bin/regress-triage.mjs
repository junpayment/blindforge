// Triage of a failing regression run: instead of only opening a regress issue for a human, ask the judge about each
// failing ID, the same question a build asks (test / implementation / spec), against the base branch and every spec.
//
// After a run of redesign specs, most failures of a full regression are tests that a later spec made outdated (its
// table of changes to earlier criteria), a few are real regressions, a few are test-procedure bugs. Sorting them by
// hand is exactly the judge's job, so `regress` now does it (regressTriage, default on):
//
//   test            the test writer fixes the tests (the same path as a build's judge fix), then those IDs run once more.
//                   The judge names the cause (the spec change that made them outdated), and the writer sweeps the whole
//                   suite for other tests outdated by the same cause; those run once more too (testCauses, sweepNote)
//   implementation  one app issue per cause: the judge names the bug in one user-visible sentence ("cause"), and every
//                   ID with the same cause goes into one issue ("spec: specs/<file>.md" on top for the most relevant
//                   spec, the IDs, the specs involved, the judge's behaviour-level hints, the change it suspects). When
//                   an open regression issue already has that cause (or the judge names it in "existingIssue"), its
//                   IDs are added to it in a comment instead. Not built automatically
//   spec            a spec PR with the judge's corrected spec, left for a human to merge
//   unsure          runs once more; passing, it is resolved (the failure didn't repeat), else it stays in the regress
//                   issue with the judge's question
//
// Specs merged but not implemented yet (issue open) are not in effect: the judge is told so, and a test or implementation
// verdict that still rests on one becomes unsure (guardUnimplemented).
//
// More than regressTriageMaxIds failures (default 60) are not triaged: something bigger broke. Except a run that was
// stopped early on purpose (regressMaxFailures or regressMaxFailureRatio, bin/regress-stop.mjs): the stop already
// bounds what it saw (tests already running when it stops still finish, so it can end a few over the limit), and
// the stop exists so those failures get triaged. A run that ran to the end (or hit its time limit) keeps the cap.
// Pure functions; blindforge.mjs runs the judge, the writer, gh and git.

import { guessSpec, withSpecLine } from "./flaky-spec.mjs";
import { scrubHint } from "./judge-hints.mjs";

export const DEFAULT_TRIAGE_MAX_IDS = 60;
export const TRIAGE_BATCH = 15;
export const VERDICTS = ["test", "implementation", "spec", "unsure"];

const wholeAtLeast = (v, min) => Number.isInteger(v) && v >= min;

// regressTriage (default true; false = only the regress issue, the old behaviour)
// regressTriageMaxIds (default 60; 0 = no limit)
export function triageSettings(app) {
  return {
    on: app?.regressTriage !== false,
    maxIds: wholeAtLeast(app?.regressTriageMaxIds, 0) ? app.regressTriageMaxIds : DEFAULT_TRIAGE_MAX_IDS,
  };
}

// Stop reasons (regressOutcome's stop.reason) that mean the run was stopped early on purpose
export const EARLY_STOPS = ["max-failures", "ratio"];

// Whether to triage these failing IDs (HARNESS, a run without a usable report, is never judged).
// stop: regressOutcome's stop ({ reason }) or null. A run stopped early (EARLY_STOPS) is triaged whatever its count.
// Returns { ids, skip }: skip is the reason for one log line and the regress issue when nothing is triaged
export function decideTriage(failing, settings, { stop = null } = {}) {
  const ids = [...new Set(failing)].filter((id) => id !== "HARNESS");
  if (!settings.on) return { ids: [], skip: "regressTriage is off" };
  if (ids.length === 0) return { ids: [], skip: failing.length ? "only HARNESS failed (no usable report)" : "nothing failed" };
  if (settings.maxIds > 0 && ids.length > settings.maxIds && !EARLY_STOPS.includes(stop?.reason)) {
    return { ids: [], skip: `${ids.length} failing tests is more than regressTriageMaxIds (${settings.maxIds}): something bigger broke, so the judge wasn't asked` };
  }
  return { ids, skip: null };
}

// The spec each ID belongs to: tests [{ id, title, file }] of the report, specs [{ file, text }] of the base branch.
// Returns Map<id, "specs/<file>.md" | null>
export function specsOf(ids, tests, specs) {
  const out = new Map();
  for (const id of ids) {
    const t = tests.find((x) => x.id === id) ?? { title: `${id} `, file: undefined };
    out.set(id, guessSpec({ title: t.title ?? `${id} `, file: t.file }, specs).file);
  }
  return out;
}

// Batches for the judge: the IDs grouped by spec, and small groups packed together, at most `size` IDs per call.
// A spec with more than `size` failing IDs is split into several calls. Returns [{ specs: [file], ids: [id] }]
export function triageBatches(ids, specOf, { size = TRIAGE_BATCH } = {}) {
  const groups = new Map();
  for (const id of ids) {
    const key = specOf.get(id) ?? null;
    groups.set(key, [...(groups.get(key) ?? []), id]);
  }
  // Known specs in file order, then the IDs no spec claims
  const keys = [...groups.keys()].sort((a, b) => (a === null) - (b === null) || String(a).localeCompare(String(b), "en", { numeric: true }));
  const batches = [];
  let cur = null;
  for (const key of keys) {
    const group = groups.get(key);
    for (let i = 0; i < group.length; i += size) {
      const part = group.slice(i, i + size);
      if (!cur || cur.ids.length + part.length > size) {
        cur = { specs: [], ids: [] };
        batches.push(cur);
      }
      if (key && !cur.specs.includes(key)) cur.specs.push(key);
      cur.ids.push(...part);
    }
  }
  return batches;
}

// The judge's verdict.json for a batch, sorted: { test, implementation, spec, unsure, missing }. Items are the judge's
// objects; missing are the batch's IDs it said nothing about. Only IDs of the batch count; the first verdict per ID wins
export function sortVerdicts(verdict, ids) {
  const want = new Set(ids);
  const seen = new Set();
  const out = { test: [], implementation: [], spec: [], unsure: [], missing: [] };
  for (const x of verdict?.ids ?? []) {
    if (!want.has(x?.id) || seen.has(x.id) || !VERDICTS.includes(x.verdict)) continue;
    seen.add(x.id);
    out[x.verdict].push(x);
  }
  out.missing = ids.filter((id) => !seen.has(id));
  return out;
}

// ---- The sweep for tests outdated by the same cause ----
// A failing regression run (stopped early, or one batch of the triage) shows only some of the tests a spec change made
// outdated. The judge names the cause of each `test` verdict (optional "cause": the spec and the change), and the
// writer looks for every other test that depends on the old behaviour, so the next run doesn't find them one batch at
// a time.

// The distinct causes of these `test` items, in order (whitespace collapsed, at most 300 characters each)
export function testCauses(items) {
  const out = [];
  for (const x of items ?? []) {
    if (typeof x?.cause !== "string") continue;
    const c = x.cause.replace(/\s+/g, " ").trim().slice(0, 300);
    if (c && !out.includes(c)) out.push(c);
  }
  return out;
}

// The {{sweepNote}} block of holdout-fix.md for these causes ("" when there are none: fix exactly the findings)
export function sweepNote(causes, updatedTestsFile) {
  if (!causes?.length) return "";
  return [
    "## Sweep for other tests outdated by the same cause",
    "",
    "The judge traced these findings to spec changes. The failing tests above may be only some of the tests each change made outdated (others may not have run yet):",
    "",
    ...causes.map((c) => `- ${c}`),
    "",
    "After fixing the tests above, for each cause:",
    "",
    "1. Name the user-visible elements, texts, role/names, counts, URLs or default states the change affects (removed, renamed, moved, hidden by default, recounted, reordered)",
    "2. Search the whole holdout suite (every file in `/work/tests/`, including `tests/helpers/`, e.g. with `grep -rn` for the role names, texts and regions involved) for other tests that depend on the old behaviour",
    "3. Fix those tests the same way, keeping what they check and their names. Where many tests depend on it through a shared helper, fix the helper once. Don't change a test the cause doesn't make wrong, and skip tests you were told not to modify",
    `4. Write the IDs of every other test you updated this way, directly or through a helper, to \`/work/${updatedTestsFile}\`, one per line (create the file even if there are none, and leave it empty then). Don't list the IDs of the findings above. blindforge runs those tests again too`,
  ].join("\n");
}

// The IDs to re-run after the test fixes: the fixed ones, then the swept ones not among them. Returns { ids, extra }
export function withSwept(fixed, swept) {
  const ids = [...new Set(fixed)];
  const extra = [...new Set(swept ?? [])].filter((id) => !ids.includes(id));
  return { ids: [...ids, ...extra], extra };
}

// fixTests' result: true / false (the fix merged or not), or { ok, swept: [id] }
export function fixOutcome(res) {
  if (res && typeof res === "object") return { ok: res.ok === true, swept: res.ok === true && Array.isArray(res.swept) ? res.swept : [] };
  return { ok: res === true, swept: [] };
}

// The spec file the judge's /out/spec.md corrects in regress mode (top-level "specFile"), if it names one that exists
export function proposedSpecFile(verdict, existing) {
  const f = String(verdict?.specFile ?? "").trim().replace(/^\/impl\//, "");
  return /^specs\/[\w.-]+\.md$/.test(f) && existing.includes(f) ? f : null;
}

// `git log --first-parent --format=%x1e%h%x09%cI%x09%s --name-only` of the base branch → [{ sha, at, subject, specs }]
export function parseRecentLog(text) {
  return String(text ?? "").split("\x1e").map((chunk) => chunk.trim()).filter(Boolean).map((chunk) => {
    const [head, ...files] = chunk.split("\n").map((l) => l.trim()).filter(Boolean);
    const [sha, at, ...rest] = head.split("\t");
    return { sha, at, subject: rest.join("\t"), specs: files.filter((f) => /^specs\/[\w.-]+\.md$/.test(f)) };
  });
}

// The {{regressNote}} block of judge.md: regress mode, with the changes on the base branch since the last passing full
// run (since: its time) or the latest ones
export function regressNote({ sha, base, commits = [], since = null }) {
  const lines = commits.map((c) => `- \`${c.sha}\` ${c.subject}${c.specs.length ? ` (specs: ${c.specs.join(", ")})` : ""}`);
  return [
    "## Regress mode",
    "",
    `This is not a build. There is no implementation in flight: \`/impl/\` is the base branch \`${base}\` at \`${sha}\`, and these tests fail there in a regression run of every hidden test. Ignore "the spec for this issue" above: each failing ID belongs to its own spec under \`/impl/specs/\`. Read every spec that touches it, especially later specs with a table of changes to earlier criteria.`,
    "",
    "- `test`: the test doesn't check what the specs say **now**. Most often an older test that a later spec made outdated, or a test-procedure bug. In `toWriter`, quote the current spec text and name the spec that changed the criterion. Give the `cause` (the same sentence for every ID outdated by the same change): the run may have stopped before other tests outdated by it ran, and the test writer looks for them too.",
    "- `implementation` means a **regression on the base branch**: the specs are clear and the app no longer does what they say. The `toImplementer` hint is the same behaviour-level hint as always, and becomes an issue for a later build. Also add `\"suspect\"` to that ID: which recent change most likely caused it, as a spec file and/or a commit or PR from the list below (or \"unknown\"). And add `\"cause\"`: one short sentence naming what the app does wrong, as a user sees it (e.g. \"the preset list hides 2 of the presets\"). One bug often breaks tests of several specs: give every ID broken by the same bug the same `cause`, word for word, whatever spec it belongs to, because blindforge files one issue per cause. If it is a bug listed under \"Regressions already filed\" (if that section is below), copy that cause exactly, and add `\"existingIssue\": <number>` for an open issue.",
    "- `spec`: as usual. Write the corrected spec to `/out/spec.md` only for **one** spec file per call, and name that file at the top level of verdict.json: `\"specFile\": \"specs/<file>.md\"`.",
    "- `/out/history.md` says which run this is. There are no earlier attempts.",
    "",
    lines.length
      ? `Changes on \`${base}\`${since ? ` since the last full regression run that passed (${since})` : " (the latest ones)"}, newest first:\n\n${lines.join("\n")}`
      : "No list of recent changes is available.",
  ].join("\n");
}

// ---- Specs that are merged but not implemented yet ----
// A spec PR merges before its build, so the base branch can hold specs whose issue is still open. Their own tests are
// already left out of the run (bin/unmerged-specs.mjs), but the judge reads every spec, and a later spec's table of
// changes to earlier criteria reads like the current behaviour. So the judge is told which specs aren't in effect yet,
// and a verdict that still rests on one is dropped: a `test` verdict whose cause cites it (the writer would rewrite
// older tests to behaviour the app doesn't have yet, and sweep others too), or an `implementation` verdict that cites
// it (a bogus "regression" whose suspect is the unimplemented spec). unimplemented: [{ file, num, issue }]
// (unimplementedSpecs)

// Whether text cites this spec: its file name ("specs/014-x.md", "014-x"), or "spec 14" / "Spec 014" / "spec #14"
export function citesSpec(text, spec) {
  const t = String(text ?? "");
  if (!t || !spec) return false;
  const base = String(spec.file ?? "").replace(/^specs\//, "").replace(/\.md$/, "");
  if (base && t.includes(base)) return true;
  if (spec.num === null || spec.num === undefined || !/^\d+$/.test(String(spec.num))) return false;
  return new RegExp(`\\bspecs?[\\s#-]*0*${Number(spec.num)}(?!\\d)`, "i").test(t);
}

// The first unimplemented spec the text cites, or null
export const citedUnimplemented = (text, unimplemented) => (unimplemented ?? []).find((s) => citesSpec(text, s)) ?? null;

// What a verdict rests on: a test verdict's cause, an implementation verdict's suspect and hint
const groundsOf = (x, verdict) => verdict === "test" ? x?.cause : [x?.suspect, x?.toImplementer, x?.cause].filter((v) => typeof v === "string").join("\n");

// Drop the test and implementation verdicts that rest on an unimplemented spec: they become `unsure`, with a question
// for a human. Returns { sorted, ignored: [{ spec, ids }] } (ignored in spec order)
export function guardUnimplemented(sorted, unimplemented) {
  const out = { ...sorted, test: [], implementation: [], unsure: [...(sorted.unsure ?? [])] };
  const per = new Map();
  for (const verdict of ["test", "implementation"]) {
    for (const x of sorted[verdict] ?? []) {
      const s = unimplemented?.length ? citedUnimplemented(groundsOf(x, verdict), unimplemented) : null;
      if (!s) { out[verdict].push(x); continue; }
      per.set(s, [...(per.get(s) ?? []), x.id]);
      out.unsure.push({
        id: x.id, verdict: "unsure", ignored: verdict,
        question: `the judge's \`${verdict}\` verdict rests on ${s.file}, which is merged but not implemented yet (issue #${s.issue} is open), so it was ignored. Check this test against the behaviour before that spec.`,
      });
    }
  }
  const ignored = (unimplemented ?? []).filter((s) => per.has(s)).map((spec) => ({ spec, ids: per.get(spec) }));
  return { sorted: out, ignored };
}

// "regress triage: ignored verdict(s) based on unimplemented spec 014 (issue #45 open): A3, B2", one per spec
export const ignoredLines = (ignored) => (ignored ?? []).map(({ spec, ids }) =>
  `regress triage: ignored verdict(s) based on unimplemented spec ${spec.num ?? spec.file} (issue #${spec.issue} open): ${ids.join(", ")}`);

const specList = (unimplemented) => unimplemented.map((s) => `- \`${s.file}\` (issue #${s.issue} is open)`).join("\n");

// The judge's block (appended to the regress note): which specs aren't in effect yet. "" when there are none
export function unimplementedNote(unimplemented) {
  if (!unimplemented?.length) return "";
  return [
    "## Specs that are not in effect yet",
    "",
    specList(unimplemented),
    "",
    "These specs are merged but NOT implemented yet. Judge the app against the behaviour before them. Never give a `test` verdict or a cause based on them, never update tests to their behaviour, and never file an implementation issue because the app lacks their behaviour.",
    "Their tables of changes to earlier criteria don't apply yet either: an older test that still expects the behaviour before them is right. Their own tests are left out of this run.",
  ].join("\n");
}

// The test writer's block in the regress triage: the same specs, which it must not update tests to. "" when none
export function unimplementedWriterNote(unimplemented) {
  if (!unimplemented?.length) return "";
  return [
    "**These specs are merged but NOT implemented yet**:",
    "",
    specList(unimplemented),
    "",
    "Never update a test (in the fixes above or in a sweep) to their behaviour, including the changes they make to earlier criteria. The app doesn't have it yet.",
  ].join("\n");
}

// Tests a regress triage fix already changed to an unimplemented spec's behaviour (before this guard existed, or when
// a cause slipped past it): found in the holdout repo's merged triage fix PRs, whose body lists the findings
// ("- **ID**: what the judge told the writer"), optionally the causes ("Causes: …"), and the tests swept for them
// ("It also updated other tests outdated by the same cause: A1, A2."). A finding that cites an unimplemented spec makes
// its ID that spec's issue's; the swept IDs too when any finding or cause of the PR cites it.
// prs: [{ title, body }], newest first. Returns Map<id, issue> (the newest PR wins)
export function triageFixOwners(prs, unimplemented) {
  const out = new Map();
  if (!unimplemented?.length) return out;
  for (const pr of prs ?? []) {
    if (!/fix tests flagged by the judge \(regress /.test(String(pr?.title ?? ""))) continue;
    const lines = String(pr?.body ?? "").split("\n");
    const findings = lines.map((l) => l.match(/^- \*\*([A-Z]+\d+)\*\*:\s*(.*)$/)).filter(Boolean).map((m) => ({ id: m[1], text: m[2] }));
    const causes = lines.filter((l) => /^Causes?:/.test(l)).join("\n");
    const swept = lines.map((l) => l.match(/other tests outdated by the same cause:\s*(.*)$/)).filter(Boolean)
      .flatMap((m) => m[1].match(/\b[A-Z]+\d+\b/g) ?? []);
    const set = (id, issue) => { if (!out.has(id)) out.set(id, issue); };
    const cited = new Set();
    for (const f of findings) {
      const s = citedUnimplemented(f.text, unimplemented);
      if (s) { set(f.id, s.issue); cited.add(s); }
    }
    const c = citedUnimplemented(causes, unimplemented);
    if (c) cited.add(c);
    // Swept tests were updated for the PR's causes: if they cite one unimplemented spec, they're its issue's
    if (cited.size === 1) for (const id of swept) set(id, [...cited][0].issue);
  }
  return out;
}

// The IDs per spec for the issues of regressions: [{ spec, ids, items }] in spec order (null last)
export function groupBySpec(items, specOf) {
  const groups = new Map();
  for (const x of items) {
    const key = specOf.get(x.id) ?? null;
    groups.set(key, [...(groups.get(key) ?? []), x]);
  }
  return [...groups.entries()]
    .sort(([a], [b]) => (a === null) - (b === null) || String(a).localeCompare(String(b), "en", { numeric: true }))
    .map(([spec, xs]) => ({ spec, ids: xs.map((x) => x.id), items: xs }));
}

// ---- One issue per cause ----
// One bug in the app often breaks tests of many older specs. Filed per spec, that was one issue (and one build) per
// spec for the same fix. So the judge names the bug of every `implementation` verdict ("cause": one user-visible
// sentence, the same words for every ID with the same bug), and the IDs are grouped by it: one issue per cause, or a
// comment on the open regression issue that already has it.

// The judge's cause of an implementation verdict, whitespace collapsed, at most 300 characters. "" when it gave none
export const implCause = (x) => typeof x?.cause === "string" ? x.cause.replace(/\s+/g, " ").trim().slice(0, 300) : "";

// The cause in the form two causes are compared in: lower case, quotes and trailing punctuation dropped, spaces collapsed
export const normalizeCause = (s) => String(s ?? "").toLowerCase().replace(/[`"'“”‘’]/g, "").replace(/\s+/g, " ").trim().replace(/[\s.。!！]+$/, "");

// The issue number the judge names in "existingIssue" (12, "12" or "#12"), or null
export function existingIssueOf(x) {
  const m = String(x?.existingIssue ?? "").trim().match(/^#?(\d+)$/);
  return m ? Number(m[1]) : null;
}

const specNum = (file) => String(file ?? "").replace(/^specs\//, "").match(/^(\d+)/)?.[1] ?? null;
const newestFirst = (a, b) => Number(specNum(b) ?? -1) - Number(specNum(a) ?? -1) || String(b).localeCompare(String(a), "en", { numeric: true });

// The spec a cause's issue is for (its "spec:" line, so `blindforge build` can take it): the spec the judge's hints
// and cause cite most, the newest on a tie (a later spec states the behaviour as it is now); without any citation, the
// spec most of the IDs belong to, again the newest on a tie. candidates: spec files ("specs/<file>.md"). null when none
export function mainSpec(items, specOf, candidates = []) {
  const files = [...new Set([...(candidates ?? []), ...items.map((x) => specOf.get(x.id)).filter(Boolean)])];
  const score = (count) => files.map((f) => [f, count(f)]).filter(([, n]) => n > 0)
    .sort(([a, n], [b, m]) => m - n || newestFirst(a, b))[0]?.[0] ?? null;
  const cited = score((f) => items.filter((x) => citesSpec([x.toImplementer, x.cause].filter((v) => typeof v === "string").join("\n"), { file: f, num: specNum(f) })).length);
  return cited ?? score((f) => items.filter((x) => specOf.get(x.id) === f).length);
}

// The implementation verdicts grouped by cause: [{ key, cause, spec, specs, ids, items, existingIssue }], in the order
// the causes first appear. Verdicts without a cause are grouped by spec, as before (cause ""). existingIssue: the
// issue most of the group's verdicts name in "existingIssue", or null
export function groupByCause(items, specOf, { specFiles = [] } = {}) {
  const groups = new Map();
  for (const x of items ?? []) {
    const cause = implCause(x);
    const key = cause ? `cause:${normalizeCause(cause)}` : `spec:${specOf.get(x.id) ?? ""}`;
    if (!groups.has(key)) groups.set(key, { key, cause, items: [] });
    groups.get(key).items.push(x);
  }
  return [...groups.values()].map((g) => {
    const specs = [...new Set(g.items.map((x) => specOf.get(x.id)).filter(Boolean))].sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
    const named = new Map();
    for (const x of g.items) { const n = existingIssueOf(x); if (n) named.set(n, (named.get(n) ?? 0) + 1); }
    const existingIssue = [...named].sort(([a, n], [b, m]) => m - n || a - b)[0]?.[0] ?? null;
    const spec = g.cause ? mainSpec(g.items, specOf, specFiles) : (specOf.get(g.items[0].id) ?? null);
    return { key: g.key, cause: g.cause, spec, specs, ids: g.items.map((x) => x.id), items: g.items, existingIssue };
  });
}

export const TITLE_CAUSE_MAX = 90;
const truncate = (s, max) => s.length <= max ? s : `${s.slice(0, max - 1).trimEnd()}…`;

// A cause's issue title, or the per-spec one when the judge gave no cause
export function regressionTitle(specOrGroup, base = "main") {
  const g = typeof specOrGroup === "object" && specOrGroup !== null ? specOrGroup : { spec: specOrGroup };
  if (g.cause) return `regression on ${base}: ${truncate(g.cause, TITLE_CAUSE_MAX)}`;
  return `regression on ${base}: ${g.spec ?? "acceptance tests of an unknown spec"}`;
}

// The hints, scrubbed of anything that looks like test code (as they are for the implementer in a build)
function hintLines(items, dropped) {
  return items.map((x) => {
    const { text, dropped: d } = scrubHint(x.toImplementer);
    for (const sentence of d) dropped.push({ id: x.id, sentence });
    return `- **${x.id}**: ${text || "(the judge gave no usable hint)"}`;
  });
}

const suspectLine = (items) => {
  const suspects = [...new Set(items.map((x) => String(x.suspect ?? "").trim()).filter((s) => s && !/^unknown$/i.test(s)))];
  return suspects.length ? `Suspected cause: ${suspects.join("; ")}` : "Suspected cause: unknown";
};

// The app issue for one group of regressions (groupByCause, or { spec, items } of groupBySpec).
// Returns { title, body, dropped: [{ id, sentence }] }
export function regressionIssue(group, { sha, base, regressIssue, mark = "" } = {}) {
  const { spec, items, cause = "" } = group;
  const specs = group.specs ?? [];
  const dropped = [];
  const body = [
    ...(mark ? [mark] : []),
    `🔁 A regression run found these acceptance tests failing on \`${base}\` at \`${sha}\`, and the judge traced them to the implementation: the specs are clear, and the app no longer does what they say.`,
    "",
    ...(cause ? [`Cause: ${cause}`, ""] : []),
    `IDs: ${items.map((x) => x.id).join(", ")}`,
    ...(specs.length > 1 || (specs.length === 1 && specs[0] !== spec) ? ["", `Specs of these tests: ${specs.join(", ")}`] : []),
    "",
    "What to fix (what a user does, what happens now, what the spec requires, where to look):",
    "",
    ...hintLines(items, dropped),
    "",
    suspectLine(items),
    ...(regressIssue ? ["", `Found by the regression run in #${regressIssue}.`] : []),
  ].join("\n");
  const guess = spec ? { file: spec, why: "" } : { file: null, why: "the judge's failing IDs belong to no spec it could find" };
  return { title: regressionTitle(group, base), body: withSpecLine(body, guess), dropped };
}

// The comment that adds a group's IDs to an open regression issue with the same cause. Its `IDs:` line is what the
// known-regressions reader (test-owners.mjs regressionIds) picks up. Returns { body, dropped }
export function regressionComment(group, { sha, base, regressIssue } = {}) {
  const dropped = [];
  const body = [
    `🔁 Another regression run on \`${base}\` at \`${sha}\` found more acceptance tests failing with the same cause${group.cause ? ` (${group.cause})` : ""}.`,
    "",
    `IDs: ${group.ids.join(", ")}`,
    ...(group.specs?.length ? ["", `Specs of these tests: ${group.specs.join(", ")}`] : []),
    "",
    ...hintLines(group.items, dropped),
    "",
    suspectLine(group.items),
    ...(regressIssue ? ["", `Found by the regression run in #${regressIssue}.`] : []),
  ].join("\n");
  return { body, dropped };
}

// The cause of each open regression issue blindforge filed: the body's "Cause:" line, or the title after "regression on
// <base>: " when that isn't a spec file (older issues, filed per spec, have none). issues: gh's issue list
// ([{ number, title, body }]). Returns [{ issue, title, cause }] (cause "" when unknown), lowest number first
export function regressionCauses(issues, { mark = "" } = {}) {
  return (issues ?? [])
    .filter((i) => String(i?.title ?? "").startsWith("regression on ") && (!mark || String(i?.body ?? "").includes(mark)))
    .map((i) => {
      const title = String(i.title);
      const line = String(i.body ?? "").split("\n").map((l) => l.match(/^Cause:\s*(.+)$/)?.[1]).find(Boolean);
      const fromTitle = title.replace(/^regression on [^:]+:\s*/, "");
      const cause = (line ?? (/^specs\/|^acceptance tests of an unknown spec$|…$/.test(fromTitle) ? "" : fromTitle)).trim();
      return { issue: Number(i.number), title, cause };
    })
    .filter((r) => Number.isInteger(r.issue) && r.issue > 0)
    .sort((a, b) => a.issue - b.issue);
}

// The open regression issue a group belongs to: the one the judge names (if it is an open regression issue), else the
// one whose cause matches exactly once normalized. existing: regressionCauses. Returns its number, or null
export function matchExisting(group, existing) {
  const list = existing ?? [];
  if (group.existingIssue && list.some((e) => e.issue === group.existingIssue)) return group.existingIssue;
  if (!group.cause) return null;
  const want = normalizeCause(group.cause);
  return list.find((e) => e.cause && normalizeCause(e.cause) === want)?.issue ?? null;
}

// The judge's block (appended to the regress note): the causes already filed, as open issues or by earlier batches of
// this run, so it reuses their words. existing: regressionCauses; causes: strings. "" when there are none
export function knownCausesNote(existing, causes = []) {
  const filed = (existing ?? []).filter((e) => e.cause || e.title);
  const fresh = [...new Set(causes ?? [])].filter((c) => c && !filed.some((e) => normalizeCause(e.cause) === normalizeCause(c)));
  if (!filed.length && !fresh.length) return "";
  return [
    "## Regressions already filed",
    "",
    "Before you write the `cause` of an `implementation` verdict, check these. When the failure is the same bug, copy its cause word for word (and for an open issue, add `\"existingIssue\": <number>`), so the IDs are added to it instead of a new issue being filed for the same fix:",
    "",
    ...filed.map((e) => `- #${e.issue}: ${e.cause ? e.cause : `${e.title} (no cause recorded)`}`),
    ...fresh.map((c) => `- (this run) ${c}`),
  ].join("\n");
}

const cell = (s) => String(s ?? "").replace(/\|/g, "\\|").replace(/\s*\n\s*/g, " ").trim();

// The triage table for the regress issue. rows: [{ id, spec, verdict, outcome }]. No test content goes in here
// (the app repo never sees the tests): only IDs, specs, the verdict and what blindforge did about it
export function triageTable(rows, { skip } = {}) {
  if (skip) return ["", "### Triage", "", `Not triaged: ${skip}.`].join("\n");
  if (rows.length === 0) return "";
  const count = (v) => rows.filter((r) => r.verdict === v).length;
  const summary = [...VERDICTS, "swept", "none"].filter((v) => count(v)).map((v) => `${v === "none" ? "no verdict" : v} ${count(v)}`).join(", ");
  return [
    "",
    "### Triage",
    "",
    `The judge looked at each failing test against the base branch and every spec: ${summary}.`,
    "",
    "| ID | spec | verdict | outcome |",
    "| --- | --- | --- | --- |",
    ...rows.map((r) => `| ${cell(r.id)} | ${cell(r.spec?.replace(/^specs\//, "") ?? "?")} | ${cell(r.verdict === "none" ? "no verdict" : r.verdict)} | ${cell(r.outcome)} |`),
  ].join("\n");
}

// The table's rows from what happened. sorted: the merged sortVerdicts of every batch.
// testResults: Map<id, "passes" | "fails" | "not-fixed">; issues: Map<id, number>; added: IDs commented onto an open issue; specPrs: Map<id, url>
// swept: IDs the writer updated for the same causes (their result is in testResults too)
export function triageRows({ sorted, specOf, testResults = new Map(), issues = new Map(), added = new Set(), specPrs = new Map(), swept = [] }) {
  const rows = [];
  const spec = (id) => specOf.get(id) ?? null;
  for (const x of sorted.test) {
    const r = testResults.get(x.id);
    rows.push({ id: x.id, spec: spec(x.id), verdict: "test",
      outcome: r === "passes" ? "test fixed in the holdout; passes now" : r === "fails" ? "test fixed in the holdout; still fails (needs a human)" : "test fix not applied (needs a human)" });
  }
  for (const x of sorted.implementation) {
    const n = issues.get(x.id);
    rows.push({ id: x.id, spec: spec(x.id), verdict: "implementation", outcome: testResults.get(x.id) === "passes"
      ? "passed on a re-run: the failure didn't repeat, so no regression issue (an overloaded machine or a flaky test)"
      : n ? `regression: #${n}${added.has(x.id) ? " (added to the open issue with the same cause)" : ""}` : "regression (the issue could not be opened)" });
  }
  for (const x of sorted.spec) {
    const url = specPrs.get(x.id);
    rows.push({ id: x.id, spec: spec(x.id), verdict: "spec", outcome: `${String(x.specProblem ?? "").trim() || "spec problem"}${url ? ` Spec PR: ${url}` : " (no spec PR: fix the spec by hand)"}` });
  }
  for (const x of sorted.unsure) {
    rows.push({ id: x.id, spec: spec(x.id), verdict: "unsure", outcome: testResults.get(x.id) === "passes"
      ? "passed on a re-run: the failure didn't repeat (an overloaded machine or a flaky test)"
      : `needs a human: ${x.question ?? "(no question)"}` });
  }
  for (const id of sorted.missing) rows.push({ id, spec: spec(id), verdict: "none", outcome: "the judge said nothing about it (needs a human)" });
  // Tests the writer swept for the same causes that didn't fail in this run (or didn't run)
  for (const id of swept) {
    if (rows.some((r) => r.id === id)) continue;
    const r = testResults.get(id);
    rows.push({ id, spec: spec(id), verdict: "swept", outcome: r === "passes" ? "updated for the same cause; passes now" : "updated for the same cause; still fails (needs a human)" });
  }
  const order = new Map(rows.map((r, i) => [r.id, i]));
  return rows.sort((a, b) => (a.spec === null) - (b.spec === null) || String(a.spec).localeCompare(String(b.spec), "en", { numeric: true }) || order.get(a.id) - order.get(b.id));
}

// Merge the sortVerdicts of several batches
export function mergeSorted(list) {
  const out = { test: [], implementation: [], spec: [], unsure: [], missing: [] };
  for (const s of list) for (const k of Object.keys(out)) out[k].push(...(s[k] ?? []));
  return out;
}

// The IDs still failing after the triage: every failing ID except the tests that were fixed and pass now
export const unresolvedIds = (failing, testResults) => failing.filter((id) => testResults.get(id) !== "passes");

// Names for one triage call of a regress run (runId: the run's report dir name), so runs side by side don't collide
export function triageNames(runId, n) {
  const safe = String(runId).replace(/[^\w.-]/g, "-");
  return { dir: `triage-${n}`, branch: `holdout/regress-triage-${safe}-${n}`, specBranch: `spec/regress-triage-${safe}-${n}` };
}

// The whole triage, with every effect passed in (so the routing can be tested with a stub judge). Synchronous, like the
// rest of blindforge's phases.
//   judge(batch, n)                      → the parsed verdict.json of that call, or null (no readable verdict)
//   fixTests(items, { batch, n, causes }) → true when the test writer's fix was merged into the holdout, or
//                                          { ok, swept: [id] } with the other tests it updated for the same causes
//   rerun(ids)                           → [{ id, status }] of running those IDs once more
//   openIssue({ title, body, spec, ids }) → the app issue's number, or null
//   commentIssue({ issue, body, ids })   → adds IDs to an open regression issue with the same cause; its number, or null
//   proposeSpec({ items, verdict, batch, n }) → the spec PR's url, or null
// unimplemented: the specs merged but not implemented yet (unimplementedSpecs); verdicts resting on them become unsure
// existing: the open regression issues' causes (regressionCauses); specFiles: every spec file, for the issue's spec line.
// The judge gets (batch, n, { causes }): the implementation causes earlier batches gave, to reuse their words
// Returns { sorted, rows, testResults, issues, specPrs, unresolved }
export function runTriage({ ids, failing = ids, specOf, judge, fixTests, rerun, openIssue, commentIssue = null, proposeSpec, issueContext = {}, unimplemented = [], existing = [], specFiles = [], log = () => {} }) {
  const batches = triageBatches(ids, specOf);
  const perBatch = [];
  const fixed = [];
  const swept = [];
  const specPrs = new Map();
  batches.forEach((batch, i) => {
    const n = i + 1;
    log(`regress triage: asking the judge about ${batch.ids.join(", ")} (${n}/${batches.length}${batch.specs.length ? `; ${batch.specs.join(", ")}` : ""})`);
    let verdict = null;
    const causes = [...new Set(perBatch.flatMap((b) => b.implementation.map(implCause)).filter(Boolean))];
    try { verdict = judge(batch, n, { causes }); } catch (e) { log(`regress triage: the judge call failed: ${String(e?.message ?? e).split("\n")[0]}`); }
    // Verdicts that rest on a spec that isn't implemented yet are dropped before anything acts on them
    const { sorted, ignored } = guardUnimplemented(sortVerdicts(verdict, batch.ids), unimplemented);
    for (const line of ignoredLines(ignored)) log(line);
    perBatch.push(sorted);
    const names = (xs) => xs.map((x) => x.id ?? x).join(", ") || "-";
    log(`regress triage: test ${names(sorted.test)} / implementation ${names(sorted.implementation)} / spec ${names(sorted.spec)} / unsure ${names(sorted.unsure)}${sorted.missing.length ? ` / no verdict ${names(sorted.missing)}` : ""}`);
    if (sorted.test.length) {
      const causes = testCauses(sorted.test);
      let res = false;
      try { res = fixTests(sorted.test, { batch, n, causes }); } catch (e) { log(`regress triage: the test fix failed: ${String(e?.message ?? e).split("\n")[0]}`); }
      const { ok, swept: more } = fixOutcome(res);
      if (ok) fixed.push(...sorted.test.map((x) => x.id));
      const own = new Set(sorted.test.map((x) => x.id));
      const extra = [...new Set(more)].filter((id) => !own.has(id) && !swept.includes(id));
      if (extra.length) {
        swept.push(...extra);
        log(`regress triage: swept ${extra.length} more test(s) for the same causes: ${extra.join(", ")}${causes.length ? ` (${causes.join("; ")})` : ""}`);
      }
    }
    if (sorted.spec.length) {
      let url = null;
      try { url = proposeSpec({ items: sorted.spec, verdict, batch, n }); } catch (e) { log(`regress triage: could not open the spec PR: ${String(e?.message ?? e).split("\n")[0]}`); }
      for (const x of sorted.spec) if (url) specPrs.set(x.id, url);
    }
  });
  const sorted = mergeSorted(perBatch);

  // The fixed tests, and the ones swept for the same causes, run once more against the same base branch. A swept ID
  // the judge gave another verdict (it failed in this run for its own reason) runs too, but its result doesn't count
  const testResults = new Map(sorted.test.map((x) => [x.id, "not-fixed"]));
  const otherVerdict = new Set([...sorted.implementation, ...sorted.spec, ...sorted.unsure].map((x) => x.id));
  const { ids: rerunIds, extra } = withSwept(fixed, swept);
  const counted = rerunIds.filter((id) => !otherVerdict.has(id) || fixed.includes(id));
  // The judge's unsure tests run once more too, in the same run: a failure that doesn't repeat (timeouts while the
  // machine was overloaded, a flaky test) is what a person would rule out first, before asking anyone about it
  // (Not the ones made unsure because their verdict rested on an unimplemented spec: those fail until it is built).
  // So do its implementation verdicts, before any regression issue is filed: a real regression fails again, and one
  // that passes was a timing-sensitive test under load (seen: a "regression" whose build tried three times to fix an
  // app that passed the test 9 times out of 10 on an idle machine)
  const implIds = sorted.implementation.filter((x) => !x.ignored).map((x) => x.id);
  const unsureIds = [...sorted.unsure.filter((x) => !x.ignored).map((x) => x.id), ...implIds].filter((id) => !rerunIds.includes(id));
  if (rerunIds.length || unsureIds.length) {
    let summary = [];
    try { summary = rerun([...rerunIds, ...unsureIds]) ?? []; } catch (e) { log(`regress triage: could not re-run the fixed tests: ${String(e?.message ?? e).split("\n")[0]}`); }
    const outcome = (id) => {
      const results = summary.filter((x) => x.id === id);
      return results.length && results.every((x) => x.status === "passed") ? "passes" : "fails";
    };
    for (const id of counted) testResults.set(id, outcome(id));
    if (counted.length) {
      const passing = counted.filter((id) => testResults.get(id) === "passes");
      log(`regress triage: after the test fix, ${passing.length} of ${counted.length} pass${extra.length ? ` (${extra.length} swept)` : ""}${passing.length < counted.length ? `; still failing: ${counted.filter((id) => !passing.includes(id)).join(", ")}` : ""}`);
    }
    if (unsureIds.length) {
      for (const id of unsureIds) testResults.set(id, outcome(id) === "passes" ? "passes" : "unsure");
      const gone = unsureIds.filter((id) => testResults.get(id) === "passes");
      log(`regress triage: the unsure and implementation tests on a re-run: ${gone.length} of ${unsureIds.length} pass${gone.length ? ` (the failure didn't repeat: ${gone.join(", ")})` : ""}`);
    }
  }
  // An implementation verdict whose test passed on the re-run files no regression issue
  const didntRepeat = new Set(implIds.filter((id) => testResults.get(id) === "passes"));
  const filed = sorted.implementation.filter((x) => !didntRepeat.has(x.id));

  // One issue per cause for the regressions, or a comment on the open one that already has it
  const issues = new Map();
  const added = new Set();
  const short = (c) => c.length > 80 ? `${c.slice(0, 79)}…` : c;
  for (const group of groupByCause(filed, specOf, { specFiles })) {
    const target = commentIssue ? matchExisting(group, existing) : null;
    const { title, body, dropped } = target ? { title: null, ...regressionComment(group, issueContext) } : regressionIssue(group, issueContext);
    if (dropped.length) log(`regress triage: dropped ${dropped.length} sentence${dropped.length === 1 ? "" : "s"} that looked like test details from the hints for ${[...new Set(dropped.map((d) => d.id))].join(", ")}`);
    let n = null;
    try {
      n = target ? commentIssue({ issue: target, body, ids: group.ids }) : openIssue({ title, body, spec: group.spec, ids: group.ids });
    } catch (e) { log(`regress triage: could not ${target ? `comment on #${target}` : "open the issue"} for ${group.ids.join(", ")}: ${String(e?.message ?? e).split("\n")[0]}`); }
    if (!n) continue;
    for (const id of group.ids) issues.set(id, n);
    const about = group.cause ? `cause: ${short(group.cause)}` : `spec: ${group.spec ?? "unknown"}`;
    if (target) {
      for (const id of group.ids) added.add(id);
      log(`regress triage: added IDs to existing #${n} (${about}): ${group.ids.join(", ")}`);
    } else {
      log(`regress triage: regression #${n} (${about}): ${group.ids.join(", ")}`);
      // A later group with the same cause (or naming it) goes to this one
      if (group.cause) existing = [...existing, { issue: n, title, cause: group.cause }];
    }
  }

  const rows = triageRows({ sorted, specOf, testResults, issues, added, specPrs, swept: extra.filter((id) => !otherVerdict.has(id)) });
  return { sorted, rows, testResults, issues, specPrs, swept: extra, unresolved: unresolvedIds(failing, testResults) };
}
