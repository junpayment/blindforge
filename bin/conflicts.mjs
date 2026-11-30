// Merging the base branch into an issue branch, and letting the AI resolve the conflicts instead of stopping for a human.
// Used by `resume`. Builds that run side by side often touch the same shared files (a global stylesheet, a shared e2e test);
// when one merges first, the other conflicts with the new base.
//
// The pure parts (reading git's output, finding leftover markers, deciding) are exported for the tests.
// mergeBase does the git work and takes the AI as a callback, so it can be tested in a temp repo with a stub.

import { spawnSync } from "node:child_process";

// Files git still lists as unmerged, from `git diff --name-only --diff-filter=U`
export function conflictedFiles(nameOnlyOutput) {
  return [...new Set(String(nameOnlyOutput ?? "").split("\n").map((l) => l.trim()).filter(Boolean))];
}

// Line numbers (1-based) of conflict markers left in a file's text.
// `<<<<<<< ` and `>>>>>>> ` always count. A bare `=======` line also appears in ordinary text (e.g. a Markdown heading underline),
// so it counts only when the file also has one of the other two markers
export function conflictMarkerLines(text) {
  const strong = [];
  const weak = [];
  String(text ?? "").split(/\r?\n/).forEach((line, i) => {
    if (/^(<<<<<<<|>>>>>>>)( |$)/.test(line)) strong.push(i + 1);
    else if (line === "=======" || /^\|\|\|\|\|\|\|( |$)/.test(line)) weak.push(i + 1);
  });
  return strong.length > 0 ? [...strong, ...weak].sort((a, b) => a - b) : [];
}

// Files `git diff --check` reports a leftover conflict marker in (its other complaints, about whitespace, are ignored:
// either side may already have them)
export function diffCheckMarkerFiles(diffCheckOutput) {
  const files = new Set();
  for (const line of String(diffCheckOutput ?? "").split("\n")) {
    const m = line.match(/^(.+?):\d+: leftover conflict marker/);
    if (m) files.add(m[1]);
  }
  return [...files];
}

// Same matching as the exception paths: a trailing `/` means a directory, otherwise the exact path
export const pathMatches = (file, pattern) => (pattern.endsWith("/") ? file.startsWith(pattern) : file === pattern);
export const exceptionFiles = (files, exceptions = []) => files.filter((f) => (exceptions ?? []).some((p) => pathMatches(f, p)));

// Whether to hand a conflict to the AI at all (`resolveConflicts` in the app config; default true)
export function shouldResolve({ enabled, conflicted }) {
  if (enabled === false) return { resolve: false, reason: "resolveConflicts is off" };
  if (conflicted.length === 0) return { resolve: false, reason: "git reported no conflicted files" };
  return { resolve: true };
}

// After the AI: keep the merge only if it was committed and no markers are left; otherwise fall back (abort the merge)
export function judgeResolution({ merged, leftover }) {
  if (!merged) return { ok: false, reason: "the merge was not committed (or it dropped one side's history)" };
  if (leftover.length > 0) return { ok: false, reason: `conflict markers are left in ${leftover.join(", ")}` };
  return { ok: true };
}

const git = (dir, args) => spawnSync("git", ["-C", dir, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
const out = (dir, args) => {
  const r = git(dir, args);
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout.trim();
};
const ok = (dir, args) => git(dir, args).status === 0;
const merging = (dir) => ok(dir, ["rev-parse", "-q", "--verify", "MERGE_HEAD"]);

// Put the branch back where it was before the merge
export function abortMerge(dir, head) {
  if (merging(dir)) git(dir, ["merge", "--abort"]);
  git(dir, ["reset", "-q", "--hard", head]);
}

// Leftover markers in the committed result: `git diff --check` from the branch's old head, plus a look at each conflicted file
export function leftoverMarkers(dir, head, files) {
  const leftover = new Set(diffCheckMarkerFiles(git(dir, ["diff", "--check", head, "HEAD", "--", ...files]).stdout));
  for (const f of files) {
    const shown = git(dir, ["show", `HEAD:${f}`]);
    if (shown.status === 0 && conflictMarkerLines(shown.stdout).length > 0) leftover.add(f);
  }
  return [...leftover].sort();
}

// Merge `base` (a ref such as origin/main) into the checked-out branch.
// On a conflict, call resolve({ conflicted, exceptional }) (the AI, which edits the working tree; it should not commit),
// then commit the merge here and check it. Anything wrong: abort the merge and report why.
// Returns { ok, conflicted?, reason? }; ok with conflicted set means the AI resolved them
export async function mergeBase(dir, base, { enabled = true, exceptions = [], resolve, log = () => {} } = {}) {
  const head = out(dir, ["rev-parse", "HEAD"]);
  if (ok(dir, ["merge", "-q", "--no-edit", base])) return { ok: true };

  const conflicted = conflictedFiles(git(dir, ["diff", "--name-only", "--diff-filter=U"]).stdout);
  const decision = shouldResolve({ enabled, conflicted });
  if (!decision.resolve) {
    abortMerge(dir, head);
    return { ok: false, conflicted, reason: decision.reason };
  }

  const exceptional = exceptionFiles(conflicted, exceptions);
  log(`Merging ${base} conflicts in ${conflicted.length} file(s): ${conflicted.join(", ")}. Asking the AI to resolve them` +
    (exceptional.length ? ` (exception paths: ${exceptional.join(", ")}; the PR will wait for a human)` : ""));
  try {
    await resolve({ conflicted, exceptional });
  } catch (e) {
    abortMerge(dir, head);
    throw e;
  }

  // Commit what the AI left. If it committed the merge itself, commit anything it left on top
  if (merging(dir)) {
    git(dir, ["add", "-A"]);
    const c = git(dir, ["commit", "-q", "--no-edit"]);
    if (c.status !== 0) log(`Could not commit the merge: ${(c.stderr || c.stdout).trim()}`);
  } else if (out(dir, ["status", "--porcelain"])) {
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-q", "-m", "blindforge: finish resolving the merge conflicts"]);
  }
  const merged = !merging(dir) && out(dir, ["rev-parse", "HEAD"]) !== head &&
    ok(dir, ["merge-base", "--is-ancestor", base, "HEAD"]) && ok(dir, ["merge-base", "--is-ancestor", head, "HEAD"]);
  const leftover = merged ? leftoverMarkers(dir, head, conflicted) : [];
  const verdict = judgeResolution({ merged, leftover });
  if (!verdict.ok) {
    log(`The AI did not resolve the conflicts: ${verdict.reason}. Aborting the merge`);
    abortMerge(dir, head);
    return { ok: false, conflicted, reason: verdict.reason };
  }
  log(`The AI resolved the conflicts and the merge is committed (${out(dir, ["rev-parse", "--short", "HEAD"])}); no conflict markers left`);
  return { ok: true, conflicted };
}
