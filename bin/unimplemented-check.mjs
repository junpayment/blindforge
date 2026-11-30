// The holdout writer's check run against the unimplemented app (main).
//
// Against the unimplemented app most tests just wait for locators to time out, so the run is bound by waiting,
// not by CPU: it runs with more Playwright workers (unimplementedCheckWorkers, default 4).
// The check runs again after the writer revises the tests (the review round). That second run only re-runs the
// tests whose IDs the revision added or changed, and keeps the previous run's results for the rest.
// When it can't tell which tests a change touches (a shared helper, a hook, a non-test file), it runs them all.

import { spawnSync } from "node:child_process";

export const DEFAULT_UNIMPLEMENTED_CHECK_WORKERS = 4;

// Playwright arguments for the check: no retries and a short timeout (every new test is expected to fail,
// and production's 30 s × retries would blow the time limit), plus the workers
export function unimplementedCheckArgs(app) {
  const w = app?.unimplementedCheckWorkers;
  let workers = String(DEFAULT_UNIMPLEMENTED_CHECK_WORKERS);
  if (Number.isInteger(w) && w > 0) workers = String(w);
  else if (typeof w === "string" && /^(\d+|\d+%)$/.test(w.trim()) && !/^0+%?$/.test(w.trim())) workers = w.trim();
  return `--retries=0 --timeout=10000 --workers=${workers}`;
}

// The same title form the rest of blindforge reads: test("<ID> description", ...), test.only, test.fixme, etc.
const TEST_START = /\btest(?:\.\w+)?\(\s*["'`]([A-Z]+\d+)\s/g;
// Things inside a segment that affect other tests than the one it starts with
const SHARED = /\b(?:beforeEach|afterEach|beforeAll|afterAll|describe)\s*[.(]|\btest\.use\s*\(/;

// Splits a test file into what comes before the first test, and one segment per test (from its test( to the next).
// Several tests with the same ID are joined
export function splitTests(source) {
  const starts = [...String(source ?? "").matchAll(TEST_START)].map((m) => ({ at: m.index, id: m[1] }));
  const preamble = starts.length ? source.slice(0, starts[0].at) : String(source ?? "");
  const tests = new Map();
  const shared = new Set();
  starts.forEach((s, i) => {
    const text = source.slice(s.at, starts[i + 1]?.at ?? source.length);
    tests.set(s.id, (tests.get(s.id) ?? "") + text);
    if (SHARED.test(text.slice(text.indexOf("(") + 1))) shared.add(s.id);
  });
  return { preamble, tests, shared };
}

const isTestSource = (path) => /\.(ts|tsx|js|mjs|cjs)$/.test(path);

// Which of `ids` a revision touches. `files` are the changed files, as { path, before, after } (null when the file
// didn't exist on that side). Returns { all: true, reason } when it can't say, else { all: false, ids, notes }
export function changedTestIds(files, ids) {
  const wanted = new Set(ids);
  const changed = new Set();
  const notes = [];
  for (const { path, before, after } of files) {
    if (path.startsWith("scenarios/")) continue; // the writer's notes; never run
    if (!path.startsWith("tests/") || !isTestSource(path)) return { all: true, reason: `${path} changed and is not a test file` };
    const a = splitTests(before ?? "");
    const b = splitTests(after ?? "");
    if (a.tests.size === 0 && b.tests.size === 0) return { all: true, reason: `${path} changed and has no tests of its own (a shared helper?)` };
    const fileIds = new Set([...a.tests.keys(), ...b.tests.keys()]);
    const touched = [...fileIds].filter((id) => a.tests.get(id) !== b.tests.get(id));
    const wholeFile = a.preamble !== b.preamble || touched.some((id) => a.shared.has(id) || b.shared.has(id));
    if (/\bexport\b/.test(a.preamble + b.preamble) && a.preamble !== b.preamble) {
      return { all: true, reason: `${path} changed what it exports to other files` };
    }
    if (wholeFile) notes.push(`${path}: the code shared by its tests changed, so all of its tests`);
    for (const id of wholeFile ? fileIds : touched) changed.add(id);
  }
  return { all: false, ids: ids.filter((id) => changed.has(id) && wanted.has(id)), notes };
}

// The results to use after a partial run: the new run's results for the IDs it re-ran, the previous run's for the
// rest. A harness failure in the new run is kept (and makes the whole run count as broken)
export function mergeResults(previous, latest, rerunIds) {
  const rerun = new Set(rerunIds);
  const fresh = new Map(latest.map((r) => [r.id, r]));
  const out = [];
  for (const r of previous) {
    if (r.id === "HARNESS") continue;
    if (!rerun.has(r.id)) out.push(r);
    else if (fresh.has(r.id)) { out.push(fresh.get(r.id)); fresh.delete(r.id); }
  }
  for (const r of fresh.values()) out.push(r);
  return out;
}

// What the next check runs, given the previous good run ({ sha, summary } or null) and the files changed since.
// Returns { ids, reuse: summary | null, log }
export function planUnimplementedCheck({ ids, previous, files }) {
  const every = (why) => ({ ids, reuse: null, log: `running all ${ids.length} new tests${why ? ` (${why})` : ""}` });
  if (!previous) return every("");
  if (!files) return every("could not diff against the previous run");
  const scope = changedTestIds(files, ids);
  if (scope.all) return every(scope.reason);
  const kept = ids.length - scope.ids.length;
  const notes = scope.notes.length ? `; ${scope.notes.join("; ")}` : "";
  if (scope.ids.length === 0) return { ids: [], reuse: previous.summary, log: `no new test changed since the previous run; reusing its ${kept} result(s)${notes}` };
  return {
    ids: scope.ids, reuse: previous.summary,
    log: `re-running only the ${scope.ids.length} changed test(s) (${scope.ids.join(", ")}); reusing ${kept} result(s) from the previous run${notes}`,
  };
}

// The files changed in a git clone between two commits, with their contents on both sides. null if git fails
export function diffFiles(dir, from, to) {
  const git = (...a) => spawnSync("git", ["-C", dir, ...a], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const res = git("diff", "--no-renames", "--name-only", from, to);
  if (res.status !== 0) return null;
  const show = (rev, path) => { const r = git("show", `${rev}:${path}`); return r.status === 0 ? r.stdout : null; };
  return res.stdout.split("\n").filter(Boolean).map((path) => ({ path, before: show(from, path), after: show(to, path) }));
}
