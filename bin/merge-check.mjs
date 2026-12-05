// blindforge merge only merges an open, non-draft PR of a blindforge build (branch blindforge/issue-<n>), so a spec PR,
// a draft that did not pass, or someone else's PR can't go through it. Returns the issue number
export function reviewedPrIssue(pr) {
  const m = /^blindforge\/issue-(\d+)$/.exec(pr.headRefName ?? "");
  if (!m) throw new Error(`${pr.url} is not a blindforge build PR (branch ${pr.headRefName})`);
  if (pr.state !== "OPEN") throw new Error(`${pr.url} is ${String(pr.state).toLowerCase()}, not open`);
  if (pr.isDraft) throw new Error(`${pr.url} is a draft (it did not pass). Fix it with blindforge resume, not a merge`);
  return Number(m[1]);
}
