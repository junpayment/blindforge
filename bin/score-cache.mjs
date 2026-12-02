// Decide whether `resume` can reuse the last score instead of scoring the same code again.
// Each score (gates + holdout) leaves a small record: what was scored (the key) and what came out (the result).
// When the key on resume is the same, the score would only reproduce the known result, so it is reused.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";

// Bump when the record's shape or the key's meaning changes. Records of other versions are ignored
export const SCORE_RECORD_VERSION = 2; // 2: the key has the merged base commit

export const hashText = (text) => createHash("sha256").update(String(text)).digest("hex");

// The tree of a checkout's HEAD. Trees, not commits: merging the same base again makes a new commit with the same tree.
// null when it can't be read, or when tracked files differ from HEAD (then HEAD isn't what would be scored)
export function gitTree(dir, { requireClean = false } = {}) {
  const git = (...a) => execFileSync("git", ["-C", dir, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  try {
    if (requireClean && git("status", "--porcelain", "--untracked-files=no") !== "") return null;
    return git("rev-parse", "HEAD^{tree}");
  } catch {
    return null;
  }
}

// Everything that decides the score: the app's code (workspace tree), the base commit last merged into the branch
// (baseCommit: a score from before a base merge is never reused after it, even when the merge left the tree as it was,
// since tests released by an issue that merged meanwhile are then scored), the hidden tests (holdout tree), which tests
// run and how (selection), and the spec. null when any part is missing: such a key never matches
export function scoreKey({ workspaceTree, baseCommit, holdoutTree, selection, specHash }) {
  if (!workspaceTree || !baseCommit || !holdoutTree || !specHash || selection == null) return null;
  return {
    workspaceTree: String(workspaceTree),
    baseCommit: String(baseCommit),
    holdoutTree: String(holdoutTree),
    selection: typeof selection === "string" ? selection : JSON.stringify(selection),
    specHash: String(specHash),
  };
}

export function sameKey(a, b) {
  if (!a || !b) return false;
  return a.workspaceTree === b.workspaceTree && a.baseCommit === b.baseCommit && a.holdoutTree === b.holdoutTree
    && a.selection === b.selection && a.specHash === b.specHash;
}

// A result that says something about the code. An infrastructure failure throws instead of returning a result,
// but a run that produced no usable report (HARNESS) is also about the test run, not the code: never reuse it
export function reusableResult(result) {
  if (!result || typeof result !== "object") return false;
  if (typeof result.passed !== "boolean" || typeof result.gates !== "boolean") return false;
  if (!Array.isArray(result.ids) || typeof result.failures !== "string") return false;
  if (result.ids.includes("HARNESS")) return false;
  return true;
}

// meta: { at, head, holdoutCommit, reportDir } for people reading the record and for copying the reports
export function makeRecord({ key, result, at = new Date().toISOString(), ...meta }) {
  return {
    version: SCORE_RECORD_VERSION,
    at,
    ...meta,
    key,
    result: { passed: result.passed, gates: result.gates, empty: !!result.empty, ids: [...result.ids], failures: result.failures },
  };
}

// The record as written to disk, or null when it's unreadable, from another version, or missing a part
export function parseRecord(text) {
  let r;
  try {
    r = JSON.parse(text);
  } catch {
    return null;
  }
  if (!r || r.version !== SCORE_RECORD_VERSION || typeof r.at !== "string") return null;
  if (!scoreKey(r.key ?? {}) || !reusableResult(r.result)) return null;
  return r;
}

// Returns { reuse, reason }. enabled: the app's reuseScores (default true)
export function decideReuse({ record, key, enabled = true }) {
  if (enabled === false) return { reuse: false, reason: "reuseScores is off" };
  if (!record) return { reuse: false, reason: "no earlier score" };
  if (!key) return { reuse: false, reason: "could not tell what would be scored" };
  if (!reusableResult(record.result)) return { reuse: false, reason: "the earlier score is not reusable" };
  const k = record.key;
  if (k.workspaceTree !== key.workspaceTree) return { reuse: false, reason: "the code changed" };
  if (k.baseCommit !== key.baseCommit) return { reuse: false, reason: "a newer base branch was merged in" };
  if (k.holdoutTree !== key.holdoutTree) return { reuse: false, reason: "the hidden tests changed" };
  if (k.selection !== key.selection) return { reuse: false, reason: "the test selection changed" };
  if (k.specHash !== key.specHash) return { reuse: false, reason: "the spec changed" };
  return { reuse: true, reason: "nothing changed since" };
}

// One line for the log
export function describeResult(result) {
  if (result.passed) return result.empty ? "gates passed, the holdout had 0 scenarios" : "passed";
  if (!result.gates) return "gates failed";
  return result.failures;
}
