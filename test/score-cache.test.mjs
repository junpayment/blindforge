import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  SCORE_RECORD_VERSION, decideReuse, describeResult, gitTree, hashText, makeRecord, parseRecord, reusableResult, sameKey, scoreKey,
} from "../bin/score-cache.mjs";

const parts = { workspaceTree: "t1", baseCommit: "b1", holdoutTree: "h1", selection: { grep: "(^| )(A1|A2) |@golden", repeatCheck: 3 }, specHash: hashText("spec") };
const failed = { passed: false, gates: true, empty: false, ids: ["A2"], failures: "Failed holdout scenarios: A2" };
const recordOf = (result = failed, keyParts = parts) =>
  parseRecord(JSON.stringify(makeRecord({ key: scoreKey(keyParts), result, at: "2026-01-01T00:00:00.000Z", reportDir: "/r/attempt-3" })));

test("the key needs every part; the selection is compared as text", () => {
  assert.equal(scoreKey({ ...parts, workspaceTree: null }), null);
  assert.equal(scoreKey({ ...parts, holdoutTree: "" }), null);
  assert.equal(scoreKey({ ...parts, baseCommit: null }), null);
  assert.equal(scoreKey({ ...parts, specHash: undefined }), null);
  assert.equal(scoreKey({ ...parts, selection: undefined }), null);
  assert.ok(sameKey(scoreKey(parts), scoreKey({ ...parts, selection: { ...parts.selection } })));
  assert.ok(!sameKey(scoreKey(parts), scoreKey({ ...parts, selection: { ...parts.selection, repeatCheck: 0 } })));
  assert.ok(!sameKey(scoreKey(parts), null));
});

test("same key: the score is reused", () => {
  const d = decideReuse({ record: recordOf(), key: scoreKey(parts) });
  assert.equal(d.reuse, true);
});

test("any part of the key differs: score again, saying what changed", () => {
  const record = recordOf();
  const cases = [
    [{ workspaceTree: "t2" }, "the code changed"],
    [{ baseCommit: "b2" }, "a newer base branch was merged in"],
    [{ holdoutTree: "h2" }, "the hidden tests changed"],
    [{ selection: { grep: "(^| )(A1) |@golden", repeatCheck: 3 } }, "the test selection changed"],
    [{ specHash: hashText("spec v2") }, "the spec changed"],
  ];
  for (const [change, reason] of cases) {
    const d = decideReuse({ record, key: scoreKey({ ...parts, ...change }) });
    assert.deepEqual(d, { reuse: false, reason });
  }
});

test("a base merge that left the tree as it was still invalidates the score", () => {
  // e.g. the other issue's change was already in the branch, but its tests are released only now that it merged
  const record = recordOf();
  const key = scoreKey({ ...parts, baseCommit: "b2" });
  assert.equal(key.workspaceTree, record.key.workspaceTree);
  assert.ok(!sameKey(record.key, key));
  assert.deepEqual(decideReuse({ record, key }), { reuse: false, reason: "a newer base branch was merged in" });
});

test("records of the previous version (no base commit in the key) are ignored", () => {
  const { baseCommit, ...v1Key } = scoreKey(parts);
  const v1 = { ...makeRecord({ key: scoreKey(parts), result: failed }), version: 1, key: v1Key };
  assert.equal(parseRecord(JSON.stringify(v1)), null);
  assert.equal(parseRecord(JSON.stringify({ ...v1, version: SCORE_RECORD_VERSION })), null);
});

test("a scope that now includes referenced IDs does not reuse the old score", () => {
  const record = recordOf();
  const withReferenced = { grep: "(^| )(A1|A2|P4) |@golden", repeatCheck: 3 };
  assert.deepEqual(decideReuse({ record, key: scoreKey({ ...parts, selection: withReferenced }) }),
    { reuse: false, reason: "the test selection changed" });
});

test("no record, no key, or reuseScores off: score again", () => {
  assert.equal(decideReuse({ record: null, key: scoreKey(parts) }).reuse, false);
  assert.equal(decideReuse({ record: recordOf(), key: null }).reuse, false);
  assert.deepEqual(decideReuse({ record: recordOf(), key: scoreKey(parts), enabled: false }), { reuse: false, reason: "reuseScores is off" });
});

test("unreadable or older records are ignored", () => {
  assert.equal(parseRecord("{not json"), null);
  assert.equal(parseRecord(""), null);
  assert.equal(parseRecord("null"), null);
  const good = makeRecord({ key: scoreKey(parts), result: failed });
  assert.ok(parseRecord(JSON.stringify(good)));
  assert.equal(parseRecord(JSON.stringify({ ...good, version: SCORE_RECORD_VERSION - 1 })), null);
  assert.equal(parseRecord(JSON.stringify({ ...good, version: undefined })), null);
  assert.equal(parseRecord(JSON.stringify({ ...good, key: { ...good.key, holdoutTree: null } })), null);
  assert.equal(parseRecord(JSON.stringify({ ...good, result: { ...good.result, ids: "A2" } })), null);
});

test("a test run that produced no usable report (HARNESS) is never reused", () => {
  const harness = { passed: false, gates: true, empty: false, ids: ["HARNESS"], failures: "Failed holdout scenarios: HARNESS" };
  assert.equal(reusableResult(harness), false);
  assert.equal(recordOf(harness), null);
  // Even if one got on disk somehow
  const record = { ...makeRecord({ key: scoreKey(parts), result: harness }) };
  assert.equal(decideReuse({ record, key: scoreKey(parts) }).reuse, false);
  assert.equal(reusableResult(undefined), false);
});

test("the record keeps the result as it was handed to the AI", () => {
  const unstable = { passed: false, gates: true, empty: false, ids: ["A1"], failures: "Failed holdout scenarios when repeated (intermittent): A1" };
  assert.deepEqual(recordOf(unstable).result, unstable);
  const gates = { passed: false, gates: false, empty: false, ids: [], failures: "lint failed:\n..." };
  assert.deepEqual(recordOf(gates).result, gates);
  const passed = { passed: true, gates: true, empty: false, ids: [], failures: "Failed holdout scenarios: (no result)" };
  assert.deepEqual(recordOf(passed).result, passed);
});

test("describeResult: one line for the log", () => {
  assert.equal(describeResult({ passed: true, empty: false }), "passed");
  assert.match(describeResult({ passed: true, empty: true }), /0 scenarios/);
  assert.equal(describeResult({ passed: false, gates: false }), "gates failed");
  assert.equal(describeResult(failed), "Failed holdout scenarios: A2");
});

test("tree key: the same after a merge redone, different after a real change", () => {
  const dir = mkdtempSync(join(tmpdir(), "score-cache-"));
  try {
    const git = (...a) => execFileSync("git", ["-C", dir, ...a], {
      encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
    }).trim();
    const write = (f, text) => writeFileSync(join(dir, f), text);
    git("init", "-q", "-b", "main");
    write("app.txt", "v1\n");
    git("add", "-A");
    git("commit", "-q", "-m", "base");
    git("checkout", "-q", "-b", "issue");
    write("feature.txt", "feature\n");
    git("add", "-A");
    git("commit", "-q", "-m", "attempt");
    git("checkout", "-q", "main");
    write("other.txt", "another build\n");
    git("add", "-A");
    git("commit", "-q", "-m", "other");
    git("checkout", "-q", "issue");
    const attempt = git("rev-parse", "HEAD");

    // The scored state: the issue branch with main merged in
    git("merge", "-q", "--no-ff", "--no-edit", "main");
    const scoredCommit = git("rev-parse", "HEAD");
    const scored = gitTree(dir);
    assert.match(scored, /^[0-9a-f]{40}$/);

    // resume: a fresh merge of the same base makes another commit, with the same tree
    git("reset", "-q", "--hard", attempt);
    git("merge", "-q", "--no-ff", "--no-edit", "-m", "merge again", "main");
    assert.notEqual(git("rev-parse", "HEAD"), scoredCommit);
    assert.equal(gitTree(dir, { requireClean: true }), scored);
    assert.ok(sameKey(scoreKey({ ...parts, workspaceTree: scored }), scoreKey({ ...parts, workspaceTree: gitTree(dir) })));

    // A tracked file changed but not committed: HEAD isn't what would be scored
    write("app.txt", "dirty\n");
    assert.equal(gitTree(dir, { requireClean: true }), null);
    git("checkout", "-q", "--", "app.txt");

    // The base moved for real: the merge gives another tree, so the key differs
    git("checkout", "-q", "main");
    write("app.txt", "v2\n");
    git("commit", "-q", "-am", "change");
    git("checkout", "-q", "issue");
    git("merge", "-q", "--no-edit", "main");
    const changed = gitTree(dir);
    assert.notEqual(changed, scored);
    assert.equal(
      decideReuse({ record: recordOf(failed, { ...parts, workspaceTree: scored }), key: scoreKey({ ...parts, workspaceTree: changed }) }).reason,
      "the code changed",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("gitTree: null outside a repository", () => {
  const dir = mkdtempSync(join(tmpdir(), "score-cache-none-"));
  try {
    assert.equal(gitTree(dir), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
