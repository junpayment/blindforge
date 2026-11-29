import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_SYNC_IGNORE_PATHS, decideRescore, globToRegExp, matchesAny } from "../bin/sync-paths.mjs";

const m = (glob, path) => globToRegExp(glob).test(path);

test("** matches across directories, including none", () => {
  assert.ok(m("specs/**", "specs/a.md"));
  assert.ok(m("specs/**", "specs/x/y/z.yaml"));
  assert.ok(!m("specs/**", "specsx/a.md"));
  assert.ok(!m("specs/**", "src/specs/a.md"));
  assert.ok(m("**/*.md", "README.md"));
  assert.ok(m("**/*.md", "a/b/c.md"));
  assert.ok(!m("**/*.md", "a/b/c.mdx"));
  assert.ok(m("src/**/test.js", "src/test.js"));
  assert.ok(m("src/**/test.js", "src/a/b/test.js"));
});

test("* and ? stay within one directory", () => {
  assert.ok(m("docs/*.png", "docs/a.png"));
  assert.ok(!m("docs/*.png", "docs/sub/a.png"));
  assert.ok(m("file?.txt", "file1.txt"));
  assert.ok(!m("a?b", "a/b"));
});

test("a pattern without / matches the file name at any depth; a trailing / means a directory", () => {
  assert.ok(m("*.md", "README.md"));
  assert.ok(m("*.md", "x/y/NOTES.md"));
  assert.ok(m("docs/", "docs/a/b.txt"));
  assert.ok(!m("docs/", "src/docs.ts"));
});

test("regex characters in globs are literal", () => {
  assert.ok(m("a+b.(c)", "a+b.(c)"));
  assert.ok(!m("a.b", "axb"));
  assert.ok(m("[x].md", "[x].md"));
});

test("defaults ignore specs, docs, design and Markdown, not code", () => {
  for (const p of ["specs/foo.md", "docs/arch.png", "design/screen.fig", "README.md", "src/notes.md"]) {
    assert.ok(matchesAny(p, DEFAULT_SYNC_IGNORE_PATHS), p);
  }
  for (const p of ["src/index.ts", "package.json", "specs.ts", "e2e/docs/run.ts"]) {
    assert.ok(!matchesAny(p, DEFAULT_SYNC_IGNORE_PATHS), p);
  }
});

test("only ignored paths changed: no re-score", () => {
  const d = decideRescore({ changed: ["specs/a.md", "docs/b.png", "README.md"] });
  assert.equal(d.rescore, false);
  assert.deepEqual(d.ignored, ["specs/a.md", "docs/b.png", "README.md"]);
  assert.deepEqual(d.relevant, []);
});

test("any app path changed: re-score", () => {
  const d = decideRescore({ changed: ["specs/a.md", "src/app.ts"] });
  assert.equal(d.rescore, true);
  assert.deepEqual(d.relevant, ["src/app.ts"]);
});

test("the hidden tests moved: re-score even if only ignored paths changed", () => {
  assert.equal(decideRescore({ changed: ["specs/a.md"], holdoutMoved: true }).rescore, true);
  assert.equal(decideRescore({ changed: [], holdoutMoved: true }).rescore, true);
});

test("no file changes (e.g. an empty or reverted merge): no re-score", () => {
  assert.equal(decideRescore({ changed: [] }).rescore, false);
});

test("custom and empty ignore lists", () => {
  assert.equal(decideRescore({ changed: ["specs/a.md"], ignorePaths: [] }).rescore, true);
  assert.equal(decideRescore({ changed: ["assets/x.svg"], ignorePaths: ["assets/**"] }).rescore, false);
  assert.equal(decideRescore({ changed: ["specs/a.md"], ignorePaths: null }).rescore, false);
});
