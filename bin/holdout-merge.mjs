// Merging blindforge's own PRs in the holdout repo (new tests, judge fixes, repairs, spec updates).
// A human or another build may have changed the same tests meanwhile, so the PR can conflict with the holdout's base branch.
// Before merging, the base branch is merged into the PR branch in the holdout clone; a conflict goes to the AI
// (the same flow as bin/conflicts.mjs: only the conflicted files may change, no markers may be left).
// If `gh pr merge` then reports a conflict (the base moved again), merge the base in once more and retry.
//
// Everything outside git (fetch, the AI, lint, push, gh) is passed in, so this can be tested in a temp repo with stubs.

import { spawnSync } from "node:child_process";
import { mergeBaseSync } from "./conflicts.mjs";

// The base branch could not be merged into the holdout PR branch, even with the AI
export class HoldoutConflict extends Error {
  constructor(message, files = []) {
    super(message);
    this.files = files;
  }
}

// Whether a failed `gh pr merge` was a conflict with the base branch (not a 5xx or a race, which are retried as before).
// mergePr marks it (e.conflict) after asking GitHub; GitHub's message is the fallback
export const isMergeConflict = (e) =>
  e?.conflict === true || /not mergeable|cannot be cleanly created|merge conflict/i.test(String(e?.message ?? ""));

const head = (dir) => spawnSync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();

// Fetch, then merge baseRef into the checked-out branch of the holdout clone `dir`.
// On a conflict: resolve({ conflicted }) (the AI edits the working tree), then check({ conflicted }) (lint) after the merge
// is committed. Throws HoldoutConflict, naming the files, when it could not be resolved.
// Returns { changed, conflicted }: whether the branch moved, and the files the AI resolved
export function syncHoldoutBranch(dir, baseRef, { branch = "the PR branch", fetch = () => {}, resolve, check = () => {}, log = () => {} } = {}) {
  fetch();
  const before = head(dir);
  const res = mergeBaseSync(dir, baseRef, { resolve, log });
  if (!res.ok) {
    const files = res.conflicted ?? [];
    throw new HoldoutConflict(
      `Could not merge ${baseRef} into ${branch} in the holdout repo: ${files.length ? `conflicts in ${files.join(", ")}` : "the merge failed"}` +
      ` (${res.reason}). Merge it into the branch by hand and merge the PR`,
      files,
    );
  }
  const conflicted = res.conflicted ?? [];
  if (conflicted.length > 0) check({ conflicted });
  return { changed: head(dir) !== before, conflicted };
}

// Merge the PR. When the merge fails on a conflict, sync() (syncHoldoutBranch and push) and try again, up to `rounds` times.
// Any other failure is thrown as it is (merge() already retried it)
export function mergeHoldoutPr({ merge, sync, rounds = 2, log = () => {} }) {
  for (let i = 1; ; i++) {
    try {
      return merge();
    } catch (e) {
      if (!isMergeConflict(e) || i > rounds) throw e;
      log(`The holdout PR conflicts with the holdout's base branch (it moved). Merging it into the branch again (${i}/${rounds})`);
      sync();
    }
  }
}
