import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  conflictedFiles, conflictMarkerLines, diffCheckMarkerFiles, exceptionFiles, judgeResolution, leftoverMarkers, mergeBase, shouldResolve,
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
  assert.deepEqual(res, { ok: true, conflicted: ["tokens.css"] });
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
