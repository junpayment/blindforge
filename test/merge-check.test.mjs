import { test } from "node:test";
import assert from "node:assert/strict";
import { reviewedPrIssue } from "../bin/merge-check.mjs";

const pr = (o) => ({ url: "u", state: "OPEN", isDraft: false, headRefName: "blindforge/issue-12", ...o });

test("an open build PR gives its issue", () => {
  assert.equal(reviewedPrIssue(pr()), 12);
});

test("refuses spec PRs and other branches", () => {
  assert.throws(() => reviewedPrIssue(pr({ headRefName: "spec/issue-12" })), /not a blindforge build PR/);
  assert.throws(() => reviewedPrIssue(pr({ headRefName: "feature/x" })), /not a blindforge build PR/);
});

test("refuses merged, closed and draft PRs", () => {
  assert.throws(() => reviewedPrIssue(pr({ state: "MERGED" })), /merged, not open/);
  assert.throws(() => reviewedPrIssue(pr({ state: "CLOSED" })), /closed, not open/);
  assert.throws(() => reviewedPrIssue(pr({ isDraft: true })), /draft/);
});
