// The app's own tests (lint / unit / e2e in the gates) that the implementing AI updated because a spec changed the
// behaviour they assert.
//
// When an issue's spec deliberately changes behaviour (or a spec merged earlier did), the app's own tests written for
// the old behaviour become outdated. A human developer would update them; forbidding it makes the AI burn its attempts
// or contort the code to satisfy them. So the AI may update such a test, keeping its intent, as long as it cites the
// spec sentence that makes the old assertion wrong, one line per test in UPDATED_APP_TESTS_FILE at the root of the
// workspace (never committed):
//
//   <test file>:<test title> — <spec file>: "<quoted spec sentence>"
//
// The host reads the file after each attempt, logs the list, and puts it in the PR body. A test file the AI changed
// without a line here is only warned about (log and PR body), never blocked. The hidden holdout still decides whether
// the behaviour is right, so this does not weaken the guarantee.

export const UPDATED_APP_TESTS_FILE = ".blindforge-updated-app-tests";

// What the AI is told about failing app tests that assert behaviour a spec changed (implement.md, fix.md, and the
// gates feedback for tests that failed again on a re-run)
export const appTestsNote = (file = UPDATED_APP_TESTS_FILE) =>
  "Don't change a test to make a wrong implementation pass. But if a failing app test asserts behaviour that contradicts " +
  "this issue's spec (or another spec on the base branch that is newer than what the test assumes), the test is outdated: " +
  "update it to the spec's behaviour, keeping what it is meant to check. Never delete or skip a test. For every test you " +
  `update this way, add a line to \`/work/${file}\` (it is not committed): ` +
  "`<test file>:<test title> — <spec file>: \"<the spec sentence that makes the old assertion wrong, quoted>\"`.";

const DASH = /\s+(?:—|–|--)\s+/;

const normPath = (p) => String(p ?? "").trim().replace(/^`|`$/g, "").replace(/^\/work\//, "").replace(/^\.\//, "");

// One line of the file: { file, title, spec, quote } or null when it doesn't follow the format.
// The title may be given as Playwright prints it (`file:line › title`), so a leading line number and `›` are dropped
export function parseUpdatedAppTestLine(line) {
  const text = String(line ?? "").trim().replace(/^[-*]\s+/, "");
  const parts = text.split(DASH);
  if (parts.length < 2) return null;
  const head = parts[0];
  const tail = parts.slice(1).join(" — ");
  const h = head.match(/^([^:›\s][^:›]*?)\s*(?::|›)\s*(.+)$/);
  const t = tail.match(/^`?([^:"`]+?)`?\s*:\s*["“](.+)["”]\s*$/);
  if (!h || !t) return null;
  const title = h[2].replace(/^\d+(?::\d+)?\s*›\s*/, "").replace(/^›\s*/, "").trim();
  const quote = t[2].trim();
  if (!title || !quote) return null;
  return { file: normPath(h[1]), title, spec: normPath(t[1]), quote };
}

// The whole file: { entries, invalid }. Blank lines and lines starting with # are ignored; repeated tests are kept once
export function parseUpdatedAppTests(text) {
  const entries = [];
  const invalid = [];
  const seen = new Set();
  for (const raw of String(text ?? "").split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const entry = parseUpdatedAppTestLine(line);
    if (!entry) { invalid.push(line); continue; }
    const key = `${entry.file}\0${entry.title}`;
    if (seen.has(key)) continue;
    seen.add(key);
    entries.push(entry);
  }
  return { entries, invalid };
}

// Entries of later attempts added to the earlier ones (a test listed again keeps its latest justification)
export function mergeUpdatedAppTests(earlier = [], later = []) {
  const byKey = new Map(earlier.map((e) => [`${e.file}\0${e.title}`, e]));
  for (const e of later) byKey.set(`${e.file}\0${e.title}`, e);
  return [...byKey.values()];
}

// Whether a path in the app repo is a test file
export const isAppTestFile = (path) =>
  /(^|\/)(e2e|tests?|__tests__)\//.test(path) || /\.(spec|test)\.[cm]?[jt]sx?$/.test(path);

// Existing test files the AI modified or deleted (from `git diff --name-only --diff-filter=MDR`) that no entry justifies.
// New test files need no justification
export const unjustifiedTestChanges = (changedFiles, entries) => {
  const justified = new Set(entries.map((e) => e.file));
  return [...new Set(changedFiles.map(normPath))].filter((f) => isAppTestFile(f) && !justified.has(f));
};

// One entry as text, as in the file
export const describeUpdatedAppTest = (e) => `${e.file}:${e.title} — ${e.spec}: "${e.quote}"`;

// The log line for the tests the AI updated in one attempt, or "" for none
export const updatedAppTestsLog = (entries) =>
  entries.length ? `agent updated ${entries.length} app test(s) to the spec: ${entries.map((e) => `${e.file}:${e.title}`).join(", ")}` : "";

// The PR body's section, or "" when there is nothing to say
export function appTestsPrSection(entries = [], unjustified = []) {
  const parts = [];
  if (entries.length) {
    parts.push([
      "## App tests updated to the spec",
      "",
      "The AI updated these existing app tests because a spec changed the behaviour they asserted (the hidden acceptance tests still decided the result):",
      "",
      ...entries.map((e) => `- \`${e.file}\` › ${e.title}\n  - \`${e.spec}\`: “${e.quote}”`),
    ].join("\n"));
  }
  if (unjustified.length) {
    parts.push([
      "## ⚠️ App tests changed without a cited spec",
      "",
      "The AI changed these existing test files but cited no spec sentence for them. Check that they were not bent to fit the implementation:",
      "",
      ...unjustified.map((f) => `- \`${f}\``),
    ].join("\n"));
  }
  return parts.join("\n\n");
}
