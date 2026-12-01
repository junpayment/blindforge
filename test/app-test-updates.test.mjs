import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  UPDATED_APP_TESTS_FILE, appTestsNote, appTestsPrSection, isAppTestFile, mergeUpdatedAppTests,
  parseUpdatedAppTestLine, parseUpdatedAppTests, unjustifiedTestChanges, updatedAppTestsLog,
} from "../bin/app-test-updates.mjs";

const prompt = (name) => readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "prompts", name), "utf8");

test("parseUpdatedAppTestLine reads the file, the title, the spec and the quoted sentence", () => {
  assert.deepEqual(
    parseUpdatedAppTestLine('e2e/list.spec.ts:shows the first page — specs/012-list.md: "The list shows 72 items per page."'),
    { file: "e2e/list.spec.ts", title: "shows the first page", spec: "specs/012-list.md", quote: "The list shows 72 items per page." },
  );
});

test("parseUpdatedAppTestLine accepts Playwright's file:line › title, -- for the dash, /work/ and list markers", () => {
  assert.deepEqual(
    parseUpdatedAppTestLine('- /work/e2e/list.spec.ts:54 › list › shows the first page -- `specs/012-list.md`: "Shows 72 items: no paging."'),
    { file: "e2e/list.spec.ts", title: "list › shows the first page", spec: "specs/012-list.md", quote: "Shows 72 items: no paging." },
  );
  assert.equal(parseUpdatedAppTestLine("src/a.test.ts › sums — specs/001-a.md: “Sums are rounded.”").quote, "Sums are rounded.");
});

test("parseUpdatedAppTestLine rejects a line without a spec or a quoted sentence", () => {
  assert.equal(parseUpdatedAppTestLine("e2e/list.spec.ts:shows the first page"), null);
  assert.equal(parseUpdatedAppTestLine("e2e/list.spec.ts:shows the first page — specs/012-list.md"), null);
  assert.equal(parseUpdatedAppTestLine("e2e/list.spec.ts:shows the first page — specs/012-list.md: no quote"), null);
  assert.equal(parseUpdatedAppTestLine('shows the first page — specs/012-list.md: "x"'), null);
});

test("parseUpdatedAppTests skips blanks and comments, keeps a test once and collects the lines it can't read", () => {
  const text = [
    "# tests updated to the spec",
    'e2e/list.spec.ts:shows the first page — specs/012-list.md: "The list shows 72 items."',
    "",
    'e2e/list.spec.ts:shows the first page — specs/012-list.md: "The list shows 72 items."',
    "updated some tests",
  ].join("\n");
  const { entries, invalid } = parseUpdatedAppTests(text);
  assert.equal(entries.length, 1);
  assert.deepEqual(invalid, ["updated some tests"]);
  assert.deepEqual(parseUpdatedAppTests(""), { entries: [], invalid: [] });
});

test("mergeUpdatedAppTests adds later attempts' entries, the latest justification winning", () => {
  const a = { file: "e2e/a.spec.ts", title: "t", spec: "specs/1.md", quote: "old" };
  const b = { file: "e2e/b.spec.ts", title: "t", spec: "specs/1.md", quote: "b" };
  assert.deepEqual(mergeUpdatedAppTests([a], [b, { ...a, quote: "new" }]), [{ ...a, quote: "new" }, b]);
  assert.deepEqual(mergeUpdatedAppTests(undefined, [a]), [a]);
});

test("unjustifiedTestChanges lists changed existing test files no entry cites", () => {
  assert.equal(isAppTestFile("e2e/list.spec.ts"), true);
  assert.equal(isAppTestFile("src/sum.test.tsx"), true);
  assert.equal(isAppTestFile("packages/web/tests/helpers.ts"), true);
  assert.equal(isAppTestFile("src/list.tsx"), false);
  const entries = [{ file: "e2e/list.spec.ts", title: "t", spec: "specs/1.md", quote: "q" }];
  assert.deepEqual(unjustifiedTestChanges(["e2e/list.spec.ts", "e2e/cart.spec.ts", "src/list.tsx"], entries), ["e2e/cart.spec.ts"]);
});

test("the log line and the PR body name the updated tests and the cited sentences", () => {
  const entries = [{ file: "e2e/list.spec.ts", title: "shows the first page", spec: "specs/012-list.md", quote: "The list shows 72 items." }];
  assert.equal(updatedAppTestsLog(entries), "agent updated 1 app test(s) to the spec: e2e/list.spec.ts:shows the first page");
  assert.equal(updatedAppTestsLog([]), "");
  const body = appTestsPrSection(entries, ["e2e/cart.spec.ts"]);
  assert.match(body, /^## App tests updated to the spec\n/);
  assert.match(body, /- `e2e\/list\.spec\.ts` › shows the first page\n {2}- `specs\/012-list\.md`: “The list shows 72 items\.”/);
  assert.match(body, /## ⚠️ App tests changed without a cited spec[\s\S]*- `e2e\/cart\.spec\.ts`$/);
  assert.equal(appTestsPrSection([], []), "");
});

test("the note lets the AI update an outdated app test citing the spec, never to fit a wrong implementation", () => {
  const note = appTestsNote();
  assert.match(note, /^Don't change a test to make a wrong implementation pass\./);
  assert.match(note, /asserts behaviour that contradicts this issue's spec \(or another spec on the base branch that is newer than what the test assumes\)/);
  assert.match(note, /update it to the spec's behaviour, keeping what it is meant to check\. Never delete or skip a test\./);
  assert.ok(note.includes(`\`/work/${UPDATED_APP_TESTS_FILE}\``));
  assert.ok(note.includes('`<test file>:<test title> — <spec file>: "<the spec sentence that makes the old assertion wrong, quoted>"`'));
});

test("the implement and fix prompts have a place for the note", () => {
  assert.match(prompt("implement.md"), /\{\{appTestsNote\}\}/);
  assert.match(prompt("fix.md"), /\{\{appTestsNote\}\}/);
});
