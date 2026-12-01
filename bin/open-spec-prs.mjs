// IDs and spec file numbers taken by spec PRs that are still open, for `blindforge spec`.
//
// A spec draft avoids the IDs of the specs on the base branch and of the holdout tests. When several spec PRs are
// drafted before any of them is merged, none of them is on the base branch yet, so every draft would pick the same
// next file number (specs/NNN-...) and the same acceptance criteria IDs. The open spec PRs (branches `spec/issue-<n>`)
// are taken into account too.

import { acceptanceIds } from "./flaky-spec.mjs";

// Only NNN-<name>.md files under specs/ are specs. Others (a README with example tables, notes) are ignored
export const isSpecFile = (name) => /^\d+-.+\.md$/.test(name);

// The branch `blindforge spec` uses for an issue's spec PR
export const specBranch = (issue) => `spec/issue-${issue}`;

// The issue number of a spec PR's branch, or null for other branches
export function specBranchIssue(branch) {
  const m = String(branch ?? "").match(/^spec\/issue-(\d+)$/);
  return m ? Number(m[1]) : null;
}

// The number of a spec file (specs/012-x.md → 12), or null
export function specNumber(path) {
  const name = String(path ?? "").split("/").pop();
  if (!isSpecFile(name)) return null;
  return Number(name.match(/^(\d+)-/)[1]);
}

// IDs a spec's text takes: its acceptance criteria (gates included) and IDs on lines marked as retired (or 欠番)
export function specTextIds(text) {
  const ids = new Set();
  const { holdoutIds, gateIds } = acceptanceIds(text);
  for (const id of [...holdoutIds, ...gateIds]) ids.add(id);
  for (const line of String(text).split("\n").filter((l) => l.includes("欠番") || /retired/i.test(l))) {
    for (const m of line.matchAll(/\b([A-Z]\d+)\b/g)) ids.add(m[1]);
  }
  return [...ids];
}

// The open PRs that are spec PRs of an issue other than `issue`.
// prs: [{ number, headRefName, ... }] from `gh pr list --json number,headRefName,...`
export function otherSpecPrs(prs, issue) {
  return (prs ?? []).filter((p) => {
    const n = specBranchIssue(p.headRefName);
    return n !== null && String(n) !== String(issue);
  });
}

// specs: [{ file: "specs/012-x.md", text }] read from other open spec PRs.
// Returns { ids, numbers }: the IDs those specs take and their file numbers (both sorted)
export function takenByOpenPrs(specs) {
  const ids = new Set();
  const numbers = new Set();
  for (const s of specs ?? []) {
    const n = specNumber(s.file);
    if (n === null) continue;
    numbers.add(n);
    for (const id of specTextIds(s.text ?? "")) ids.add(id);
  }
  return { ids: sortIds([...ids]), numbers: [...numbers].sort((a, b) => a - b) };
}

// Unique IDs of all lists, in natural order (A2 before A10)
export const sortIds = (ids) => [...new Set(ids)].sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
export const mergeIds = (...lists) => sortIds(lists.flat());

// The spec file number a new draft should use: one past the highest number on the base branch or in open spec PRs,
// formatted as 3 digits (more if the numbers have grown past 999)
export function nextSpecNumber(baseFiles, takenNumbers = []) {
  const nums = [...(baseFiles ?? []).map(specNumber).filter((n) => n !== null), ...takenNumbers];
  const next = (nums.length ? Math.max(...nums) : 0) + 1;
  return String(next).padStart(3, "0");
}
