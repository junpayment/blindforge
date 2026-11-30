// Gates that fail only on an e2e test the attempt didn't touch: read the failed Playwright tests from the gates
// output, decide whether every one of them is outside the attempt's change, and word the feedback for the AI.
// Pure functions; blindforge.mjs runs the gates again and records the flaky test.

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

// Playwright prints the file relative to its config's directory, git relative to the repository root
const sameFile = (changed, file) => changed === file || changed.endsWith(`/${file}`) || file.endsWith(`/${changed}`);

// True when every failed test lives in a file the attempt didn't change (and it didn't change the Playwright config)
export function allUnrelated(failures, changedFiles) {
  if (!failures?.length) return false;
  if (changedFiles.some((f) => /(^|\/)playwright\.config\.[cm]?[jt]s$/.test(f))) return false;
  return failures.every((t) => !changedFiles.some((f) => sameFile(f, t.file)));
}

// The entry for the flaky ledger
export const flakyItem = (t) => ({ id: `${t.file} › ${t.title}`, title: `${t.file} › ${t.title}`, file: t.file });

// What the AI gets for the next attempt when the gates failed
export function gatesFeedback(failures, max = 10) {
  const head = "Failed: gates (one of lint / typecheck / test / e2e)";
  if (!failures?.length) return head;
  const lines = failures.slice(0, max).map((t) => `- ${t.file}:${t.line} › ${t.title}`);
  if (failures.length > max) lines.push(`- …and ${failures.length - max} more`);
  return `${head}\n\nThese e2e tests failed:\n${lines.join("\n")}`;
}
