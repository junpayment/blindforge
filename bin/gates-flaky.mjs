// Gates that fail only on tests the attempt didn't touch: read the failed Playwright tests and the failed unit tests
// (vitest, jest) from the gates output, decide whether every one of them is outside the attempt's change (and, for a
// unit test, timed out), and word the feedback for the AI.
// Pure functions; blindforge.mjs runs the gates again and records the flaky test.

import { appTestsNote } from "./app-test-updates.mjs";

const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
export const stripAnsi = (s) => String(s ?? "").replace(ANSI, "");

// One test in Playwright's list / line reporter: "[project] › file:line:col › describe › title", where the project is
// absent for an unnamed one. The summary pads the line with "─", and progress lines end in "(retry #1)" and a duration
const TEST_LINE = /(?:\[([^\]]+)\] › )?([^\s›]+?):(\d+):(\d+) › (.+)$/;

export function parseTestLine(line) {
  const m = stripAnsi(line).trimEnd().match(TEST_LINE);
  if (!m) return null;
  const title = m[5]
    .replace(/\s*─+\s*$/, "")
    .replace(/\s*\(\d+(?:\.\d+)?m?s\)\s*$/, "")
    .replace(/\s*\(retry #\d+\)\s*$/, "")
    .trim();
  return { project: m[1] ?? null, file: m[2], line: Number(m[3]), title };
}

// The failed tests in the gates output, from Playwright's end-of-run summary ("N failed" and the N tests under it).
// null when there is nothing to go on: no Playwright summary with failures (so lint, typecheck or unit tests failed,
// or the e2e run never finished), a summary whose list doesn't add up, or an interrupted run
export function parsePlaywrightFailures(output) {
  const lines = stripAnsi(output).split(/\r?\n/);
  const failures = [];
  let found = false;
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*\d+ interrupted\s*$/.test(lines[i])) return null;
    const m = lines[i].match(/^\s*(\d+) failed\s*$/);
    if (!m) continue;
    const n = Number(m[1]);
    const listed = [];
    for (let j = i + 1; j < lines.length && listed.length < n; j++) {
      const t = parseTestLine(lines[j]);
      if (!t) break;
      listed.push(t);
    }
    if (n === 0 || listed.length !== n) return null;
    found = true;
    failures.push(...listed);
  }
  if (!found) return null;
  const seen = new Set();
  return failures.filter((t) => {
    const key = `${t.project} ${t.file} ${t.title}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// Unit tests (vitest, jest). In a workspace, pnpm puts "<package dir> <script>: " before each line of a package's
// output. A prefix counts only when it also comes before a line from the test runner, so that a line such as
// "Received value: 3" isn't taken for one
const PREFIX = /^(\S+ [\w:.-]+):(?: |$)(.*)$/;
const RUNNER_LINE = /^\s*(?:RUN\s+v\d|Test Files\s|Tests:?\s|Test Suites:|FAIL\s|PASS\s|❯ |✓ |× |●|⎯)/;
const TIMEOUT = /Test timed out in|Hook timed out in|Exceeded timeout/;
const VITEST_SUMMARY = /^\s*Test Files\s+(\d+) failed/;
const JEST_SUMMARY = /^\s*(?:Tests|Test Suites):\s+(\d+) failed/;

// The package's directory from the prefix, when the prefix is a path ("apps/web"), not a package name ("@acme/web",
// or a bare "web", which could be either)
function packageDir(prefix) {
  const name = prefix?.split(" ")[0];
  if (!name || name.startsWith("@")) return null;
  if (name === ".") return "";
  return /^[\w.-]+(\/[\w.-]+)+$/.test(name) ? name : null;
}

// The output's lines grouped by package prefix ("" for lines without one), with the prefix taken off
function byPackage(output) {
  const lines = stripAnsi(output).split(/\r?\n/);
  const prefixes = new Set();
  for (const l of lines) {
    const m = l.match(PREFIX);
    if (m && RUNNER_LINE.test(m[2])) prefixes.add(m[1]);
  }
  const groups = new Map();
  for (const l of lines) {
    const m = l.match(PREFIX);
    const key = m && prefixes.has(m[1]) ? m[1] : "";
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(key ? m[2] : l);
  }
  return groups;
}

// The first line of the error printed after a failed test says whether it timed out
const timedOut = (text) => TIMEOUT.test(text.find((l) => l.trim()) ?? "");

// vitest: "⎯⎯ Failed Tests N ⎯⎯" (and "Failed Suites N") sections of " FAIL  file > describe > test" lines, each run
// of FAIL lines followed by the error they share. [] when vitest reported no failures, null when they don't add up
function vitestFailures(lines) {
  if (!lines.some((l) => VITEST_SUMMARY.test(l) && !/^\s*Test Files\s+0 failed/.test(l))) return [];
  const failures = [];
  const sections = [];
  let section = null;
  let group = null;
  let failedTests = 0;
  const close = () => {
    if (group) for (const f of group.fails) failures.push({ ...f, timeout: timedOut(group.text) });
    group = null;
  };
  for (const l of lines) {
    if (/^\s*⎯.*Unhandled/.test(l) || /^\s*Errors\s+\d+ errors?/.test(l)) return null;
    const h = l.match(/^\s*⎯+\s*Failed (?:Tests|Suites) (\d+)\s*⎯+\s*$/);
    if (h) {
      close();
      section = { n: Number(h[1]), count: 0 };
      sections.push(section);
      continue;
    }
    const t = l.match(/^\s*Tests\s+(\d+) failed/);
    if (t) failedTests += Number(t[1]);
    if (VITEST_SUMMARY.test(l) || /^\s*⎯+\[\d+\/\d+\]⎯+\s*$/.test(l)) {
      close();
      if (VITEST_SUMMARY.test(l)) section = null;
      continue;
    }
    const f = l.match(/^\s*FAIL\s+(?:\|[^|]+\|\s+)?(\S+)(?:\s+>\s+(.+?)|\s+\[.*\])?\s*$/);
    if (f) {
      if (group?.text.some((x) => x.trim())) close();
      group ??= { fails: [], text: [] };
      group.fails.push({ file: f[1], title: f[2] ? f[2].split(/\s+>\s+/).join(" › ") : null });
      if (section) section.count++;
      continue;
    }
    if (group) group.text.push(l);
  }
  close();
  if (!failures.length) return null;
  if (sections.length) {
    if (sections.some((s) => s.count !== s.n)) return null;
  } else if (failures.filter((f) => f.title).length !== failedTests) return null;
  return failures;
}

// jest: "FAIL file", then "● describe › test" and its error; "Summary of all failing tests" repeats them.
// [] when jest reported no failures, null when they don't add up
function jestFailures(lines) {
  if (!lines.some((l) => JEST_SUMMARY.test(l) && !/:\s+0 failed/.test(l))) return [];
  const failures = [];
  let file = null;
  let current = null;
  let failedTests = 0;
  const close = () => {
    if (current) failures.push({ file: current.file, title: current.title, timeout: timedOut(current.text) });
    current = null;
  };
  for (const l of lines) {
    const t = l.match(/^\s*Tests:\s+(\d+) failed/);
    if (t) failedTests += Number(t[1]);
    const f = l.match(/^\s*(FAIL|PASS)\s+(\S+)/);
    if (f || /^\s*(?:Summary of all failing tests|Test Suites:|Tests:)/.test(l)) {
      close();
      if (f) file = f[1] === "FAIL" ? f[2] : null;
      continue;
    }
    const b = l.match(/^\s*● (.+?)\s*$/);
    if (b) {
      close();
      if (b[1] === "Console" || !file) continue;
      current = { file, title: b[1] === "Test suite failed to run" ? null : b[1], text: [] };
      continue;
    }
    if (current) current.text.push(l);
  }
  close();
  const seen = new Set();
  const unique = failures.filter((x) => {
    const key = `${x.file} ${x.title}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  if (!unique.length || unique.filter((x) => x.title).length !== failedTests) return null;
  return unique;
}

// The failed unit tests in the gates output: { dir, file, title, timeout }, where dir is the package's directory when
// the workspace prefix gives it (null otherwise) and title is null for a whole file that failed (an import error).
// [] when no unit test failed, null when the output shows failures that can't be read
export function parseUnitFailures(output) {
  const all = [];
  for (const [prefix, lines] of byPackage(output)) {
    const vitest = vitestFailures(lines);
    const jest = jestFailures(lines);
    if (vitest === null || jest === null) return null;
    const dir = packageDir(prefix);
    for (const f of [...vitest, ...jest]) all.push({ dir, ...f });
  }
  return all;
}

// Every failed test in the gates output: { e2e, unit }. null when there's nothing to go on: no test failure that
// could be read (so lint or typecheck failed), or a Playwright or unit-test summary whose list doesn't add up
export function parseGatesFailures(output) {
  const text = stripAnsi(output);
  const e2e = parsePlaywrightFailures(text);
  if (!e2e && /^\s*\d+ (?:failed|interrupted)\s*$/m.test(text)) return null;
  const unit = parseUnitFailures(text);
  if (!unit) return null;
  if (!e2e?.length && !unit.length) return null;
  return { e2e: e2e ?? [], unit };
}

// Where a unit test lives, relative to the workspace root when the package's directory is known
export const unitPath = (t) => (t.dir ? `${t.dir}/${t.file}` : t.file);

// Playwright prints the file relative to its config's directory, git relative to the repository root
const sameFile = (changed, file) => changed === file || changed.endsWith(`/${file}`) || file.endsWith(`/${changed}`);

// True when every failed e2e test lives in a file the attempt didn't change (and it didn't change the Playwright config)
export function allUnrelated(failures, changedFiles) {
  if (!failures?.length) return false;
  if (changedFiles.some((f) => /(^|\/)playwright\.config\.[cm]?[jt]s$/.test(f))) return false;
  return failures.every((t) => !changedFiles.some((f) => sameFile(f, t.file)));
}

// True when the gates are worth running once more: every failed e2e test is in a file the attempt didn't change, and
// every failed unit test timed out in a file the attempt didn't change (with no change to the vitest / jest config)
export function retryable(failures, changedFiles) {
  if (!failures) return false;
  const { e2e = [], unit = [] } = failures;
  if (!e2e.length && !unit.length) return false;
  if (e2e.length && !allUnrelated(e2e, changedFiles)) return false;
  if (!unit.length) return true;
  if (changedFiles.some((f) => /(^|\/)(vitest|vite|jest)\.(config|workspace)\.[cm]?[jt]s$/.test(f))) return false;
  return unit.every((t) => t.timeout && t.title && !changedFiles.some((f) => sameFile(f, unitPath(t))));
}

const isUnit = (t) => t.line === undefined;

// The entry for the flaky ledger
export function flakyItem(t) {
  const file = isUnit(t) ? unitPath(t) : t.file;
  return { id: `${file} › ${t.title}`, title: `${file} › ${t.title}`, file };
}

// One failed test, for the log and the feedback
export const describeFailure = (t) => (isUnit(t)
  ? `${unitPath(t)}${t.title ? ` › ${t.title}` : ""}${t.timeout ? " (timed out)" : ""}`
  : `${t.file}:${t.line} › ${t.title}`);

// What the AI gets for the next attempt when the gates failed: { e2e, unit } (an array counts as e2e tests), at most
// `max` tests in all. confirmedReal (keys as testKey gives them) marks the tests that already failed again on a re-run:
// they get a sentence of their own, since the AI would otherwise take a failure in a file it didn't touch for flaky
export function gatesFeedback(failures, max = 10, { confirmedReal } = {}) {
  const head = "Failed: gates (one of lint / typecheck / test / e2e)";
  const { e2e = [], unit = [] } = Array.isArray(failures) ? { e2e: failures } : (failures ?? {});
  if (!e2e.length && !unit.length) return head;
  const shownE2e = e2e.slice(0, max);
  const shownUnit = unit.slice(0, max - shownE2e.length);
  const parts = [head];
  const list = (tests) => tests.map((t) => `- ${describeFailure(t)}`).join("\n");
  if (shownE2e.length) parts.push(`These e2e tests failed:\n${list(shownE2e)}`);
  if (shownUnit.length) parts.push(`These unit tests failed:\n${list(shownUnit)}`);
  const rest = e2e.length + unit.length - shownE2e.length - shownUnit.length;
  const text = parts.join("\n\n") + (rest > 0 ? `\n- …and ${rest} more` : "");
  const real = confirmedReal?.size ? [...e2e, ...unit].filter((t) => t.title && confirmedReal.has(testKey(t))) : [];
  if (!real.length) return text;
  return `${text}\n\nThese tests failed again on a re-run, so they are not flaky: your change made them fail, even though you didn't touch their files (most likely through shared code they use, such as a component, a style or a helper, or because the spec changed the behaviour they assert). Unless they are outdated (below), fix the code so they pass again:\n${list(real.slice(0, max))}\n\n${appTestsNote()}`;
}

// The feedback from the gates log: whatever failed tests can be read from it, even when the log as a whole can't be
// (a Playwright list that doesn't add up still leaves the unit tests, and the other way round)
export const gatesFeedbackFromLog = (output, max = 10, opts = {}) =>
  gatesFeedback({ e2e: parsePlaywrightFailures(output) ?? [], unit: parseUnitFailures(output) ?? [] }, max, opts);

// ---- Tests that failed again on a re-run ----
// A test that failed in the gates and failed again when the gates ran once more is a real failure (usually something
// the attempt broke through shared code), not a flaky one: later attempts of the run don't re-run the gates for it.
// confirmedReal: Map<testKey, { attempt, earlier }>, where earlier marks one carried over from a previous run of the issue

// The key of a failed test: "file › title" for an e2e test, "dir/file › title" for a unit test (as in the flaky ledger)
export const testKey = (t) => flakyItem(t).id;

const allFailed = (failures) => (failures ? [...(failures.e2e ?? []), ...(failures.unit ?? [])] : []);

// Whether to run the gates once more: { retry, known, why }. known: the failed tests that already failed on a re-run
// ({ key, attempt, earlier }); why: the log line when they are the reason not to
export function retryDecision(failures, changedFiles, confirmedReal = new Map()) {
  if (!retryable(failures, changedFiles)) return { retry: false, known: [] };
  const known = [...new Set(allFailed(failures).map(testKey))]
    .filter((key) => confirmedReal.has(key))
    .map((key) => ({ key, ...confirmedReal.get(key) }));
  if (!known.length) return { retry: true, known };
  const where = (k) => `attempt ${k.attempt}${k.earlier ? " of an earlier run" : ""}`;
  const why = `gates: not re-running: ${known.map((k) => `${k.key} already failed on a re-run in ${where(k)}`).join("; ")}`;
  return { retry: false, known, why };
}

// The command for re-running only the failed e2e tests (gatesRerunCommand, with {tests} for their `file:line`s), or
// null to re-run the whole gates: no template, a template without {tests}, or a unit test among the failures (the unit
// tests then have to run again too). The lint, typecheck and unit tests came before e2e and passed, so only the
// failed e2e tests are left to tell a flaky failure from a real one
export function rerunCommand(template, failures) {
  if (typeof template !== "string" || !template.includes("{tests}")) return null;
  const { e2e = [], unit = [] } = failures ?? {};
  if (!e2e.length || unit.length) return null;
  const quote = (x) => `'${String(x).replace(/'/g, "'\\''")}'`;
  const tests = [...new Set(e2e.map((t) => `${t.file}:${t.line}`))].map(quote).join(" ");
  return template.split("{tests}").join(tests);
}

// The keys of the tests that failed in the first run of the gates and again on the re-run
export function failedTwice(first, second) {
  const again = new Set(allFailed(second).map(testKey));
  return [...new Set(allFailed(first).map(testKey))].filter((key) => again.has(key));
}

// confirmedReal as JSON, and back. What comes back is marked earlier; anything unreadable gives an empty map
export const serializeConfirmedReal = (confirmedReal) =>
  JSON.stringify({ version: 1, tests: Object.fromEntries([...confirmedReal].map(([k, v]) => [k, { attempt: v.attempt }])) }, null, 2);

export function parseConfirmedReal(text) {
  const map = new Map();
  try {
    const data = JSON.parse(text);
    if (data?.version !== 1 || !data.tests || typeof data.tests !== "object") return map;
    for (const [key, v] of Object.entries(data.tests)) {
      if (Number.isInteger(v?.attempt)) map.set(key, { attempt: v.attempt, earlier: true });
    }
  } catch { /* none yet, or unreadable */ }
  return map;
}
