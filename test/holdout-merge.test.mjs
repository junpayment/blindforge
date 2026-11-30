import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { HoldoutConflict, isMergeConflict, mergeHoldoutPr, syncHoldoutBranch } from "../bin/holdout-merge.mjs";

test("isMergeConflict: marked by mergePr, or GitHub's message", () => {
  assert.equal(isMergeConflict(Object.assign(new Error("Command failed"), { conflict: true })), true);
  assert.equal(isMergeConflict(new Error("Pull request is not mergeable: the merge commit cannot be cleanly created")), true);
  assert.equal(isMergeConflict(new Error("HTTP 502: Bad Gateway")), false);
  assert.equal(isMergeConflict(undefined), false);
});

test("mergeHoldoutPr: a conflict syncs and merges again", () => {
  let merges = 0;
  let syncs = 0;
  mergeHoldoutPr({
    merge: () => {
      if (++merges === 1) throw Object.assign(new Error("not mergeable"), { conflict: true });
    },
    sync: () => syncs++,
  });
  assert.deepEqual({ merges, syncs }, { merges: 2, syncs: 1 });
});

test("mergeHoldoutPr: other failures are thrown as they are, without a sync", () => {
  let syncs = 0;
  assert.throws(() => mergeHoldoutPr({ merge: () => { throw new Error("HTTP 502"); }, sync: () => syncs++ }), /HTTP 502/);
  assert.equal(syncs, 0);
});

test("mergeHoldoutPr: gives up after `rounds` syncs", () => {
  let syncs = 0;
  assert.throws(() => mergeHoldoutPr({
    merge: () => { throw Object.assign(new Error("still conflicting"), { conflict: true }); },
    sync: () => syncs++,
    rounds: 2,
  }), /still conflicting/);
  assert.equal(syncs, 2);
});

// ---- In a real git repo: a holdout whose main moved while blindforge fixed a test on its branch ----

const ROW_BASE = "test('A1 shows the total', () => expect(total).toBe('10'));\n";
const ROW_BRANCH = "test('A1 shows the total', () => expect(total).toBe('12'));\n";
const ROW_MAIN = "test('A1 shows the total', () => expect(total).toBe('11'));\n";

function holdoutRepo({ conflict }) {
  const dir = mkdtempSync(join(tmpdir(), "holdout-merge-test-"));
  const git = (...a) => execFileSync("git", ["-C", dir, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.name", "t");
  git("config", "user.email", "t@localhost");
  git("config", "commit.gpgsign", "false");
  execFileSync("mkdir", ["-p", join(dir, "tests")]);
  writeFileSync(join(dir, "tests", "total.spec.ts"), ROW_BASE);
  writeFileSync(join(dir, "README.md"), "holdout\n");
  git("add", "-A");
  git("commit", "-q", "-m", "init");
  git("checkout", "-q", "-b", "holdout/judge-issue-1");
  writeFileSync(join(dir, "tests", "total.spec.ts"), ROW_BRANCH);
  git("commit", "-q", "-am", "judge fix");
  git("checkout", "-q", "main");
  if (conflict) writeFileSync(join(dir, "tests", "total.spec.ts"), ROW_MAIN);
  else writeFileSync(join(dir, "tests", "other.spec.ts"), "test('B1 other', () => {});\n");
  git("add", "-A");
  git("commit", "-q", "-m", "a human's edit");
  git("checkout", "-q", "holdout/judge-issue-1");
  return { dir, git, head: git("rev-parse", "HEAD") };
}

const inRepo = (opts, fn) => () => {
  const r = holdoutRepo(opts);
  try {
    fn(r);
  } finally {
    rmSync(r.dir, { recursive: true, force: true });
  }
};

test("a clean merge: main's tests come in, no AI, no lint", inRepo({ conflict: false }, ({ dir, git, head }) => {
  let fetched = 0;
  const res = syncHoldoutBranch(dir, "main", {
    fetch: () => fetched++,
    resolve: () => assert.fail("must not be called"),
    check: () => assert.fail("must not be called"),
  });
  assert.deepEqual(res, { changed: true, conflicted: [] });
  assert.equal(fetched, 1);
  assert.equal(git("rev-parse", "HEAD^1"), head);
  assert.equal(readFileSync(join(dir, "tests", "total.spec.ts"), "utf8"), ROW_BRANCH);
  assert.match(readFileSync(join(dir, "tests", "other.spec.ts"), "utf8"), /B1/);
}));

test("already up to date: nothing changes", inRepo({ conflict: false }, ({ dir, git, head }) => {
  git("merge", "-q", "--no-edit", "main");
  const merged = git("rev-parse", "HEAD");
  assert.notEqual(merged, head);
  assert.deepEqual(syncHoldoutBranch(dir, "main", { resolve: () => assert.fail("must not be called") }), { changed: false, conflicted: [] });
  assert.equal(git("rev-parse", "HEAD"), merged);
}));

test("a conflict: the AI resolves it, then lint runs", inRepo({ conflict: true }, ({ dir, git, head }) => {
  const calls = [];
  const res = syncHoldoutBranch(dir, "main", {
    resolve: ({ conflicted }) => {
      calls.push(["resolve", conflicted]);
      // Keep the branch's (newer) row; an unrelated edit is put back
      writeFileSync(join(dir, "tests", "total.spec.ts"), ROW_BRANCH);
      writeFileSync(join(dir, "README.md"), "rewritten\n");
    },
    check: ({ conflicted }) => calls.push(["check", conflicted]),
  });
  assert.deepEqual(res, { changed: true, conflicted: ["tests/total.spec.ts"] });
  assert.deepEqual(calls, [["resolve", ["tests/total.spec.ts"]], ["check", ["tests/total.spec.ts"]]]);
  assert.equal(git("rev-parse", "HEAD^1"), head);
  assert.equal(git("rev-parse", "HEAD^2"), git("rev-parse", "main"));
  assert.equal(readFileSync(join(dir, "tests", "total.spec.ts"), "utf8"), ROW_BRANCH);
  assert.equal(readFileSync(join(dir, "README.md"), "utf8"), "holdout\n");
  assert.equal(git("status", "--porcelain"), "");
}));

test("a conflict the AI leaves unresolved: the merge is aborted and the error names the files", inRepo({ conflict: true }, ({ dir, git, head }) => {
  let checked = false;
  assert.throws(
    () => syncHoldoutBranch(dir, "main", {
      branch: "holdout/judge-issue-1",
      resolve: () => git("add", "-A"), // markers left in
      check: () => { checked = true; },
    }),
    (e) => e instanceof HoldoutConflict && /holdout\/judge-issue-1/.test(e.message) &&
      /conflicts in tests\/total\.spec\.ts/.test(e.message) && e.files.join() === "tests/total.spec.ts",
  );
  assert.equal(checked, false);
  assert.equal(git("rev-parse", "HEAD"), head);
  assert.equal(git("status", "--porcelain"), "");
}));
