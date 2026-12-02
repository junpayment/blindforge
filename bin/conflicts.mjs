// Merging the base branch into an issue branch, and letting the AI resolve the conflicts instead of stopping for a human.
// Used by `resume` and by a build whose base branch moved (syncWithBase). Builds that run side by side often touch the same shared files (a global stylesheet, a shared e2e test);
// when one merges first, the other conflicts with the new base.
//
// The pure parts (reading git's output, finding leftover markers, deciding) are exported for the tests.
// mergeBase does the git work and takes the AI as a callback, so it can be tested in a temp repo with a stub.

import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";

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

// Paths the AI changed that it was not asked to: everything that differs from the state before the AI, except the conflicted files
export function unrelatedChanges(changed, conflicted) {
  const asked = new Set(conflicted);
  return [...new Set(changed)].filter((f) => !asked.has(f)).sort();
}

const git = (dir, args, env) => spawnSync("git", ["-C", dir, ...args], {
  encoding: "utf8", maxBuffer: 64 * 1024 * 1024, ...(env ? { env: { ...process.env, ...env } } : {}),
});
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

const nulList = (s) => String(s ?? "").split("\0").filter(Boolean);

// The merge as git left it, before the AI: a tree of every path git merged on its own (the conflicted ones left out),
// and the untracked files already there. Built in a copy of the index, so the merge in progress is not touched
export function snapshotBeforeResolve(dir, conflicted) {
  const tmp = mkdtempSync(join(tmpdir(), "blindforge-index-"));
  try {
    const index = join(tmp, "index");
    copyFileSync(resolvePath(dir, out(dir, ["rev-parse", "--git-path", "index"])), index);
    const env = { GIT_INDEX_FILE: index };
    if (conflicted.length > 0) {
      const r = git(dir, ["update-index", "--force-remove", "--", ...conflicted], env);
      if (r.status !== 0) throw new Error(`git update-index failed: ${r.stderr}`);
    }
    const tree = git(dir, ["write-tree"], env);
    if (tree.status !== 0) throw new Error(`git write-tree failed: ${tree.stderr}`);
    const untracked = nulList(git(dir, ["ls-files", "-z", "--others", "--exclude-standard"]).stdout);
    return { tree: tree.stdout.trim(), untracked };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

// After the AI, with everything staged: put every path outside the conflicted files back the way git merged it.
// A file the AI added is unstaged and deleted (an untracked file that was there before is only unstaged). Returns the paths
export function revertUnrelated(dir, snapshot, conflicted) {
  const changed = nulList(git(dir, ["diff", "--cached", "--name-only", "-z", "--no-renames", snapshot.tree]).stdout);
  const unrelated = unrelatedChanges(changed, conflicted);
  const before = new Set(snapshot.untracked);
  for (const f of unrelated) {
    if (git(dir, ["cat-file", "-e", `${snapshot.tree}:${f}`]).status === 0) {
      out(dir, ["checkout", "-q", snapshot.tree, "--", f]);
    } else {
      out(dir, ["rm", "-q", "--cached", "--", f]);
      if (!before.has(f)) rmSync(join(dir, f), { force: true });
    }
  }
  return unrelated.filter((f) => !before.has(f));
}

// Merge `base` (a ref such as origin/main) into the checked-out branch.
// On a conflict, call resolve({ conflicted, exceptional }) (the AI, which edits the working tree; it should not commit),
// then commit the merge here and check it. The AI may only touch the conflicted files: its changes to any other path
// are put back the way git merged it (and logged) before the commit. Anything wrong: abort the merge and report why.
// Returns { ok, conflicted?, reverted?, reason? }; ok with conflicted set means the AI resolved them
export async function mergeBase(dir, base, opts = {}) {
  const started = startMerge(dir, base, opts);
  if (started.done) return started.done;
  try {
    await opts.resolve({ conflicted: started.conflicted, exceptional: started.exceptional });
  } catch (e) {
    abortMerge(dir, started.head);
    throw e;
  }
  return finishMerge(dir, base, started, opts);
}

// The same as mergeBase, for a resolve that runs synchronously (the holdout repo's own PRs, see holdout-merge.mjs)
export function mergeBaseSync(dir, base, opts = {}) {
  const started = startMerge(dir, base, opts);
  if (started.done) return started.done;
  try {
    opts.resolve({ conflicted: started.conflicted, exceptional: started.exceptional });
  } catch (e) {
    abortMerge(dir, started.head);
    throw e;
  }
  return finishMerge(dir, base, started, opts);
}

// Start the merge. { done } when there is nothing for the AI to do (a clean merge, or a conflict it should not resolve);
// otherwise the merge is left in progress for it
function startMerge(dir, base, { enabled = true, exceptions = [], log = () => {} }) {
  const head = out(dir, ["rev-parse", "HEAD"]);
  if (ok(dir, ["merge", "-q", "--no-edit", base])) return { done: { ok: true } };

  const conflicted = conflictedFiles(git(dir, ["diff", "--name-only", "--diff-filter=U"]).stdout);
  const decision = shouldResolve({ enabled, conflicted });
  if (!decision.resolve) {
    abortMerge(dir, head);
    return { done: { ok: false, conflicted, reason: decision.reason } };
  }

  const snapshot = snapshotBeforeResolve(dir, conflicted);
  const exceptional = exceptionFiles(conflicted, exceptions);
  log(`Merging ${base} conflicts in ${conflicted.length} file(s): ${conflicted.join(", ")}. Asking the AI to resolve them` +
    (exceptional.length ? ` (exception paths: ${exceptional.join(", ")}; the PR will wait for a human)` : ""));
  return { head, conflicted, snapshot, exceptional };
}

// After the AI: commit what it left, without its changes outside the conflicted files, and check the result.
// If it committed the merge itself, the reverts and anything it left go in a commit on top
function finishMerge(dir, base, { head, conflicted, snapshot }, { log = () => {} }) {
  git(dir, ["add", "-A"]);
  let reverted;
  try {
    reverted = revertUnrelated(dir, snapshot, conflicted);
  } catch (e) {
    abortMerge(dir, head);
    throw e;
  }
  if (reverted.length > 0) {
    log(`The AI changed files that were not in conflict; put them back as git merged them: ${reverted.join(", ")}`);
  }
  if (merging(dir)) {
    const c = git(dir, ["commit", "-q", "--no-edit"]);
    if (c.status !== 0) log(`Could not commit the merge: ${(c.stderr || c.stdout).trim()}`);
  } else if (!ok(dir, ["diff", "--cached", "--quiet"])) {
    git(dir, ["commit", "-q", "-m", "blindforge: finish resolving the merge conflicts"]);
  }
  const merged = !merging(dir) && out(dir, ["rev-parse", "HEAD"]) !== head &&
    ok(dir, ["merge-base", "--is-ancestor", base, "HEAD"]) && ok(dir, ["merge-base", "--is-ancestor", head, "HEAD"]);
  const leftover = merged ? leftoverMarkers(dir, head, conflicted) : [];
  const verdict = judgeResolution({ merged, leftover });
  if (!verdict.ok) {
    log(`The AI did not resolve the conflicts: ${verdict.reason}. Aborting the merge`);
    abortMerge(dir, head);
    return { ok: false, conflicted, reverted, reason: verdict.reason };
  }
  log(`The AI resolved the conflicts and the merge is committed (${out(dir, ["rev-parse", "--short", "HEAD"])}); no conflict markers left`);
  return { ok: true, conflicted, reverted };
}

// The build's side (syncWithBase): the base branch moved while the build ran, and may keep moving.
// Called with the merge lock held. Fetch, and merge `baseRef` while it differs from what was merged last (`from` at first).
// On a conflict the lock is let go before resolve({ conflicted, exceptional, round }) runs (the AI can take as long as
// an attempt, and other builds' merges should not wait for it), and taken again after a resolution; then the base is
// fetched again, since another build may have merged meanwhile. After `maxResolutions` resolutions a further conflict
// is not resolved. Returns { ok, head, resolved, reason? }: head is the base commit merged last. On ok the lock is held;
// otherwise it is let go and the branch is where the last good merge left it
// movedLine(head, next): the log line for each merge (default: the one for the merge before merging the PR)
export async function mergeMovingBase(dir, baseRef, {
  from, fetch = () => {}, acquire = async () => {}, release = () => {}, enabled = true, maxResolutions = 3, exceptions = [],
  resolve, log = () => {}, movedLine = null,
} = {}) {
  let head = from;
  for (let resolved = 0; ;) {
    await fetch();
    const next = out(dir, ["rev-parse", baseRef]);
    if (next === head) return { ok: true, head, resolved };
    log(movedLine ? movedLine(head, next) : `${baseRef} moved while this build ran (${String(head).slice(0, 7)} → ${next.slice(0, 7)}). Merging it in`);
    const round = resolved + 1;
    const merge = await mergeBase(dir, baseRef, {
      enabled: enabled && resolved < maxResolutions,
      exceptions,
      log,
      resolve: async (args) => {
        release();
        await resolve({ ...args, round });
      },
    });
    if (!merge.ok) {
      log(enabled && resolved >= maxResolutions
        ? `Merging ${baseRef} conflicted again after ${resolved} resolution(s); stopping for a human`
        : `Could not merge ${baseRef}: ${merge.reason}`);
      release();
      return { ok: false, head, resolved, reason: merge.reason };
    }
    head = next;
    if (!merge.conflicted) return { ok: true, head, resolved };
    resolved++;
    await acquire();
  }
}

// ---- Before every attempt and every scoring run ----
// A build can run for hours. Meanwhile another issue may merge, and its tests (rewritten to its new behaviour) stop
// being excluded from this build's runs as soon as it closes (bin/test-owners.mjs). Scored against a branch still on
// the old base, they fail through no fault of this issue's code or of the tests. So, as a person would, the build
// merges the latest base before each attempt and before each scoring run, not only once it passed.
// merged: the base commit the branch last merged (or was cloned from); current: the base branch's commit now.
// Returns { merge, reason }
export function decideBaseMerge({ merged, current }) {
  if (!current) return { merge: false, reason: "could not read the base branch" };
  if (!merged) return { merge: true, reason: "no base merged yet" };
  if (String(merged) === String(current)) return { merge: false, reason: "the base branch has not moved" };
  return { merge: true, reason: "the base branch moved" };
}

// "origin/main moved (abc1234 → def5678): merging it in before attempt 3"
export function baseMovedLine(baseRef, from, to, when) {
  return `${baseRef} moved (${String(from ?? "").slice(0, 7)} → ${String(to ?? "").slice(0, 7)}): merging it in before ${when}`;
}
