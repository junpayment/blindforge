import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  baseMovedLine, conflictedFiles, conflictMarkerLines, decideBaseMerge, diffCheckMarkerFiles, exceptionFiles, judgeResolution, leftoverMarkers, mergeBase, mergeMovingBase,
  shouldResolve, unrelatedChanges,
} from "../bin/conflicts.mjs";

test("conflictedFiles reads git diff --name-only --diff-filter=U output", () => {
  assert.deepEqual(conflictedFiles("src/app.css\ne2e/flow.spec.ts\n"), ["src/app.css", "e2e/flow.spec.ts"]);
  assert.deepEqual(conflictedFiles("a\n\na\n"), ["a"]);
  assert.deepEqual(conflictedFiles(""), []);
  assert.deepEqual(conflictedFiles(undefined), []);
});

test("conflictMarkerLines finds markers left in text", () => {
  const text = ["a", "<<<<<<< HEAD", "x", "=======", "y", ">>>>>>> origin/main", "b"].join("\n");
  assert.deepEqual(conflictMarkerLines(text), [2, 4, 6]);
  assert.deepEqual(conflictMarkerLines("<<<<<<< ours\n||||||| base\n=======\n>>>>>>> theirs"), [1, 2, 3, 4]);
  assert.deepEqual(conflictMarkerLines("clean\ntext\n"), []);
});

test("a bare ======= (e.g. a Markdown heading underline) is not a marker on its own", () => {
  assert.deepEqual(conflictMarkerLines("Title\n=======\n\nbody"), []);
  assert.deepEqual(conflictMarkerLines("a <<<<<<< b\n  >>>>>>> c\n========\n"), []);
});

test("diffCheckMarkerFiles keeps only leftover-marker complaints", () => {
  const out = [
    "src/app.css:12: leftover conflict marker",
    "src/app.css:14: leftover conflict marker",
    "src/x.ts:3: trailing whitespace.",
    "+const a = 1;   ",
    "e2e/flow.spec.ts:40: leftover conflict marker",
  ].join("\n");
  assert.deepEqual(diffCheckMarkerFiles(out), ["src/app.css", "e2e/flow.spec.ts"]);
  assert.deepEqual(diffCheckMarkerFiles(""), []);
});

test("exceptionFiles matches like the exception paths (trailing / = directory)", () => {
  assert.deepEqual(exceptionFiles(["db/migrate/1.sql", "src/a.ts", "package.json"], ["db/", "package.json"]), ["db/migrate/1.sql", "package.json"]);
  assert.deepEqual(exceptionFiles(["dbx/a"], ["db/"]), []);
  assert.deepEqual(exceptionFiles(["a"], undefined), []);
});

test("shouldResolve: on by default, off with resolveConflicts: false, nothing to do without conflicted files", () => {
  assert.equal(shouldResolve({ enabled: undefined, conflicted: ["a"] }).resolve, true);
  assert.equal(shouldResolve({ enabled: true, conflicted: ["a"] }).resolve, true);
  assert.equal(shouldResolve({ enabled: false, conflicted: ["a"] }).resolve, false);
  assert.equal(shouldResolve({ enabled: true, conflicted: [] }).resolve, false);
});

test("judgeResolution falls back unless the merge is committed with no markers", () => {
  assert.deepEqual(judgeResolution({ merged: true, leftover: [] }), { ok: true });
  assert.equal(judgeResolution({ merged: false, leftover: [] }).ok, false);
  const left = judgeResolution({ merged: true, leftover: ["src/app.css"] });
  assert.equal(left.ok, false);
  assert.match(left.reason, /src\/app\.css/);
});

// ---- In a real git repo ----

// Both branches add the same token with different values
function repoWithConflict() {
  const dir = mkdtempSync(join(tmpdir(), "conflicts-test-"));
  const git = (...a) => execFileSync("git", ["-C", dir, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.name", "t");
  git("config", "user.email", "t@localhost");
  git("config", "commit.gpgsign", "false");
  writeFileSync(join(dir, "tokens.css"), ":root {\n  --space: 4px;\n}\n");
  writeFileSync(join(dir, "other.txt"), "untouched\n");
  git("add", "-A");
  git("commit", "-q", "-m", "init");
  git("checkout", "-q", "-b", "issue");
  writeFileSync(join(dir, "tokens.css"), ":root {\n  --space: 4px;\n  --accent: red;\n}\n");
  git("commit", "-q", "-am", "issue adds --accent");
  git("checkout", "-q", "main");
  writeFileSync(join(dir, "tokens.css"), ":root {\n  --space: 4px;\n  --accent: blue;\n}\n");
  git("commit", "-q", "-am", "base adds --accent");
  git("checkout", "-q", "issue");
  return { dir, git, head: git("rev-parse", "HEAD") };
}

function inRepo(fn) {
  return async () => {
    const r = repoWithConflict();
    try {
      await fn(r);
    } finally {
      rmSync(r.dir, { recursive: true, force: true });
    }
  };
}

const assertBackAt = (git, head) => {
  assert.equal(git("rev-parse", "HEAD"), head);
  assert.equal(git("status", "--porcelain"), "");
  assert.throws(() => git("rev-parse", "-q", "--verify", "MERGE_HEAD"));
};

test("a real conflict: markers are reported, and a resolver that leaves them falls back with the merge aborted", inRepo(async ({ dir, git, head }) => {
  const logs = [];
  let seen;
  const res = await mergeBase(dir, "main", {
    log: (m) => logs.push(m),
    exceptions: ["tokens.css"],
    resolve: ({ conflicted, exceptional }) => {
      seen = { conflicted, exceptional };
      assert.ok(conflictMarkerLines(readFileSync(join(dir, "tokens.css"), "utf8")).length > 0);
      git("add", "-A"); // stages the file with its markers still in it
    },
  });
  assert.deepEqual(seen, { conflicted: ["tokens.css"], exceptional: ["tokens.css"] });
  assert.equal(res.ok, false);
  assert.match(res.reason, /tokens\.css/);
  assert.ok(logs.some((l) => /exception paths: tokens\.css/.test(l)));
  assert.ok(logs.some((l) => /Aborting the merge/.test(l)));
  assertBackAt(git, head);
}));

test("leftoverMarkers sees markers in a committed merge", inRepo(({ dir, git, head }) => {
  assert.throws(() => git("merge", "-q", "--no-edit", "main"));
  git("add", "-A");
  git("commit", "-q", "--no-edit");
  assert.deepEqual(leftoverMarkers(dir, head, ["tokens.css"]), ["tokens.css"]);
}));

test("a resolver that keeps both sides gets the merge committed", inRepo(async ({ dir, git, head }) => {
  const res = await mergeBase(dir, "main", {
    resolve: () => {
      writeFileSync(join(dir, "tokens.css"), ":root {\n  --space: 4px;\n  --accent: blue;\n  --issue-accent: red;\n}\n");
    },
  });
  assert.deepEqual(res, { ok: true, conflicted: ["tokens.css"], reverted: [] });
  assert.equal(git("rev-parse", "HEAD^1"), head);
  assert.equal(git("rev-parse", "HEAD^2"), git("rev-parse", "main"));
  assert.equal(git("status", "--porcelain"), "");
  assert.match(readFileSync(join(dir, "tokens.css"), "utf8"), /--issue-accent: red/);
}));

test("a resolver that commits the merge itself is accepted when it is clean", inRepo(async ({ dir, git, head }) => {
  const res = await mergeBase(dir, "main", {
    resolve: () => {
      writeFileSync(join(dir, "tokens.css"), ":root {\n  --space: 4px;\n  --accent: blue;\n  --issue-accent: red;\n}\n");
      git("add", "-A");
      git("commit", "-q", "--no-edit");
    },
  });
  assert.equal(res.ok, true);
  assert.equal(git("rev-parse", "HEAD^1"), head);
}));

test("a resolver that aborts the merge falls back", inRepo(async ({ dir, git, head }) => {
  const res = await mergeBase(dir, "main", { resolve: () => git("merge", "--abort") });
  assert.equal(res.ok, false);
  assert.match(res.reason, /not committed/);
  assertBackAt(git, head);
}));

test("resolveConflicts: false aborts without calling the resolver", inRepo(async ({ dir, git, head }) => {
  const res = await mergeBase(dir, "main", { enabled: false, resolve: () => assert.fail("must not be called") });
  assert.equal(res.ok, false);
  assertBackAt(git, head);
}));

test("a resolver that throws aborts the merge and passes the error on", inRepo(async ({ dir, git, head }) => {
  await assert.rejects(mergeBase(dir, "main", { resolve: () => { throw new Error("agent down"); } }), /agent down/);
  assertBackAt(git, head);
}));

test("a clean merge needs no resolver", inRepo(async ({ dir, git }) => {
  git("reset", "-q", "--hard", "main~1");
  writeFileSync(join(dir, "other.txt"), "changed on the issue\n");
  git("commit", "-q", "-am", "issue edits other.txt");
  assert.deepEqual(await mergeBase(dir, "main", { resolve: () => assert.fail("must not be called") }), { ok: true });
}));

// ---- The AI may only touch the conflicted files ----

test("unrelatedChanges leaves out the conflicted files", () => {
  assert.deepEqual(unrelatedChanges(["tokens.css", "b.txt", "a.txt", "b.txt"], ["tokens.css"]), ["a.txt", "b.txt"]);
  assert.deepEqual(unrelatedChanges(["tokens.css"], ["tokens.css"]), []);
});

const resolvedTokens = ":root {\n  --space: 4px;\n  --accent: blue;\n  --issue-accent: red;\n}\n";

test("changes outside the conflicted files are put back as git merged them, and logged", inRepo(async ({ dir, git, head }) => {
  // The base also changes a file the issue never touched: git merges it on its own
  git("checkout", "-q", "main");
  writeFileSync(join(dir, "shared.txt"), "from the base\n");
  git("add", "-A");
  git("commit", "-q", "-m", "base adds shared.txt");
  git("checkout", "-q", "issue");
  writeFileSync(join(dir, "stray.log"), "untracked before the merge\n");

  const logs = [];
  const res = await mergeBase(dir, "main", {
    log: (m) => logs.push(m),
    resolve: () => {
      writeFileSync(join(dir, "tokens.css"), resolvedTokens);
      writeFileSync(join(dir, "other.txt"), "the AI tidied this up\n"); // unrelated, tracked
      writeFileSync(join(dir, "shared.txt"), "the AI rewrote the base's file\n"); // merged by git, not in conflict
      writeFileSync(join(dir, "new.txt"), "the AI added this\n"); // a new file
      writeFileSync(join(dir, "stray.log"), "touched\n"); // was untracked before the AI
    },
  });
  assert.equal(res.ok, true);
  assert.deepEqual(res.reverted, ["new.txt", "other.txt", "shared.txt"]);
  assert.ok(logs.some((l) => /not in conflict.*new\.txt, other\.txt, shared\.txt/.test(l)));
  assert.equal(git("rev-parse", "HEAD^1"), head);
  assert.equal(git("rev-parse", "HEAD^2"), git("rev-parse", "main"));
  assert.equal(git("show", "HEAD:tokens.css") + "\n", resolvedTokens);
  assert.equal(git("show", "HEAD:other.txt"), "untouched");
  assert.equal(git("show", "HEAD:shared.txt"), "from the base");
  assert.throws(() => git("cat-file", "-e", "HEAD:new.txt"));
  assert.throws(() => git("cat-file", "-e", "HEAD:stray.log"));
  assert.equal(readFileSync(join(dir, "other.txt"), "utf8"), "untouched\n");
  assert.equal(readFileSync(join(dir, "shared.txt"), "utf8"), "from the base\n");
  assert.throws(() => readFileSync(join(dir, "new.txt")));
  assert.equal(readFileSync(join(dir, "stray.log"), "utf8"), "touched\n"); // not the AI's to delete, and not committed
}));

test("an unrelated change the AI committed with the merge is reverted in a commit on top", inRepo(async ({ dir, git, head }) => {
  const res = await mergeBase(dir, "main", {
    resolve: () => {
      writeFileSync(join(dir, "tokens.css"), resolvedTokens);
      writeFileSync(join(dir, "other.txt"), "the AI tidied this up\n");
      git("add", "-A");
      git("commit", "-q", "--no-edit");
    },
  });
  assert.equal(res.ok, true);
  assert.deepEqual(res.reverted, ["other.txt"]);
  assert.equal(git("show", "HEAD:other.txt"), "untouched");
  assert.equal(git("rev-parse", "HEAD~1^1"), head);
  assert.equal(git("status", "--porcelain"), "");
}));

// ---- A build whose base keeps moving (syncWithBase) ----

// A workspace cloned from the repo above, on the issue branch; the base is origin/main.
// Another build merging = a commit on main in the origin repo
function buildWithConflict() {
  const origin = repoWithConflict();
  const dir = mkdtempSync(join(tmpdir(), "conflicts-build-"));
  execFileSync("git", ["clone", "-q", origin.dir, dir]);
  const git = (...a) => execFileSync("git", ["-C", dir, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("config", "user.name", "t");
  git("config", "user.email", "t@localhost");
  git("config", "commit.gpgsign", "false");
  git("checkout", "-q", "issue");
  const from = git("merge-base", "HEAD", "origin/main");
  const otherBuildMerges = (file, text) => {
    origin.git("checkout", "-q", "main");
    writeFileSync(join(origin.dir, file), text);
    origin.git("add", "-A");
    origin.git("commit", "-q", "-m", `another build changes ${file}`);
    return origin.git("rev-parse", "HEAD");
  };
  const cleanup = () => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(origin.dir, { recursive: true, force: true });
  };
  return { dir, git, from, head: git("rev-parse", "HEAD"), otherBuildMerges, cleanup };
}

function inBuild(fn) {
  return async () => {
    const r = buildWithConflict();
    try {
      await fn(r);
    } finally {
      r.cleanup();
    }
  };
}

// The lock and the fetch, recorded
function lockSpy(git) {
  const events = [];
  return {
    events,
    fetch: () => { events.push("fetch"); git("fetch", "-q", "origin"); },
    acquire: async () => { events.push("acquire"); },
    release: () => { events.push("release"); },
  };
}

test("build: the lock is let go while the AI resolves, and a base that moved meanwhile is merged too", inBuild(async ({ dir, git, from, head, otherBuildMerges }) => {
  const spy = lockSpy(git);
  let later;
  const logs = [];
  const res = await mergeMovingBase(dir, "origin/main", {
    from, ...spy, log: (m) => logs.push(m),
    resolve: ({ conflicted, round }) => {
      spy.events.push(`resolve ${round}`);
      assert.deepEqual(conflicted, ["tokens.css"]);
      writeFileSync(join(dir, "tokens.css"), resolvedTokens);
      writeFileSync(join(dir, "other.txt"), "the AI tidied this up\n");
      later = otherBuildMerges("later.txt", "merged while the AI worked\n");
    },
  });
  assert.equal(res.ok, true);
  assert.equal(res.resolved, 1);
  assert.equal(res.head, later);
  assert.deepEqual(spy.events, ["fetch", "release", "resolve 1", "acquire", "fetch"]);
  assert.equal(git("rev-parse", "HEAD^2"), later); // the second, clean merge
  assert.equal(git("rev-parse", "HEAD^1^1"), head); // on top of the resolved one
  assert.equal(git("show", "HEAD:other.txt"), "untouched");
  assert.equal(git("show", "HEAD:later.txt"), "merged while the AI worked");
  assert.match(git("show", "HEAD:tokens.css"), /--issue-accent: red/);
  assert.ok(logs.some((l) => /not in conflict.*other\.txt/.test(l)));
}));

test("build: a base that keeps conflicting stops after maxResolutions, with the lock let go", inBuild(async ({ dir, git, from, otherBuildMerges }) => {
  const spy = lockSpy(git);
  let n = 0;
  const res = await mergeMovingBase(dir, "origin/main", {
    from, ...spy, maxResolutions: 2,
    resolve: () => {
      n++;
      // Keep both sides, then another build changes the same line again
      const theirs = git("show", "MERGE_HEAD:tokens.css").split("\n").find((l) => l.includes("--accent:"));
      writeFileSync(join(dir, "tokens.css"), `:root {\n  --space: 4px;\n${theirs}\n  --issue-accent: red;\n}\n`);
      otherBuildMerges("tokens.css", `:root {\n  --space: 4px;\n  --accent: green${n};\n}\n`);
    },
  });
  assert.equal(res.ok, false);
  assert.equal(res.resolved, 2);
  assert.equal(n, 2);
  assert.equal(spy.events.at(-1), "release");
  // Back at the second good merge, nothing half-done
  assert.equal(git("rev-parse", "HEAD^2"), res.head);
  assert.equal(git("status", "--porcelain"), "");
  assert.throws(() => git("rev-parse", "-q", "--verify", "MERGE_HEAD"));
}));

test("build: resolveConflicts off keeps today's behaviour (no AI, lock let go, branch untouched)", inBuild(async ({ dir, git, from, head }) => {
  const spy = lockSpy(git);
  const res = await mergeMovingBase(dir, "origin/main", { from, ...spy, enabled: false, resolve: () => assert.fail("must not be called") });
  assert.equal(res.ok, false);
  assert.equal(res.head, from);
  assert.deepEqual(spy.events, ["fetch", "release"]);
  assert.equal(git("rev-parse", "HEAD"), head);
  assert.equal(git("status", "--porcelain"), "");
}));

test("build: a base that did not move is left alone, and the lock is kept", inBuild(async ({ dir, git, head }) => {
  const spy = lockSpy(git);
  const main = git("rev-parse", "origin/main");
  const res = await mergeMovingBase(dir, "origin/main", { from: main, ...spy, resolve: () => assert.fail("must not be called") });
  assert.deepEqual(res, { ok: true, head: main, resolved: 0 });
  assert.deepEqual(spy.events, ["fetch"]);
  assert.equal(git("rev-parse", "HEAD"), head);
}));

// ---- Before every attempt and scoring run (mergeBaseBefore) ----

test("decideBaseMerge: merge only when the base moved since the branch last merged it", () => {
  assert.deepEqual(decideBaseMerge({ merged: "aaa", current: "aaa" }), { merge: false, reason: "the base branch has not moved" });
  assert.deepEqual(decideBaseMerge({ merged: "aaa", current: "bbb" }), { merge: true, reason: "the base branch moved" });
  assert.equal(decideBaseMerge({ merged: null, current: "bbb" }).merge, true);
  assert.equal(decideBaseMerge({ merged: "aaa", current: null }).merge, false);
});

test("baseMovedLine: says what moved and before what", () => {
  assert.equal(
    baseMovedLine("origin/main", "abc1234def", "def5678abc", "attempt 3"),
    "origin/main moved (abc1234 → def5678): merging it in before attempt 3",
  );
});

test("before an attempt: another issue merged meanwhile, so its code is merged in (with the attempt's own log line)", inBuild(async ({ dir, git, from, otherBuildMerges }) => {
  // Resolve the existing conflict first, as the branch's last merge of the base
  const first = await mergeMovingBase(dir, "origin/main", {
    from, fetch: () => git("fetch", "-q", "origin"),
    resolve: () => writeFileSync(join(dir, "tokens.css"), resolvedTokens),
  });
  assert.equal(first.ok, true);
  const merged = first.head;
  git("fetch", "-q", "origin");
  assert.equal(decideBaseMerge({ merged, current: git("rev-parse", "origin/main") }).merge, false);

  // Another issue merges its implementation; the base moved
  const other = otherBuildMerges("feature-x.txt", "the other issue's behaviour\n");
  git("fetch", "-q", "origin");
  assert.equal(decideBaseMerge({ merged, current: git("rev-parse", "origin/main") }).merge, true);
  const logs = [];
  const res = await mergeMovingBase(dir, "origin/main", {
    from: merged, fetch: () => git("fetch", "-q", "origin"), log: (m) => logs.push(m),
    movedLine: (a, b) => baseMovedLine("origin/main", a, b, "attempt 2"),
    resolve: () => assert.fail("a clean merge needs no AI"),
  });
  assert.deepEqual(res, { ok: true, head: other, resolved: 0 });
  assert.equal(git("show", "HEAD:feature-x.txt"), "the other issue's behaviour");
  assert.deepEqual(logs.filter((l) => /moved/.test(l)), [`origin/main moved (${merged.slice(0, 7)} → ${other.slice(0, 7)}): merging it in before attempt 2`]);
}));
