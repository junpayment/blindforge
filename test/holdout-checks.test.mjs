import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  checkScript, ensureHoldoutChecks, firstLines, holdoutCheckCommands, identifierErrors, parseImports, unionImports,
} from "../bin/holdout-checks.mjs";
import { restoreTests } from "../bin/test-owners.mjs";

// ---- Which checks ----

test("holdoutCheckCommands: auto-detects tsc and the lint script", () => {
  const pkg = { scripts: { lint: "eslint ." }, devDependencies: { typescript: "6.0.0" } };
  assert.deepEqual(holdoutCheckCommands(undefined, { hasTsconfig: true, pkg }), ["npx tsc --noEmit -p .", "npm run lint"]);
  assert.deepEqual(holdoutCheckCommands("auto", { hasTsconfig: false, pkg }), ["npm run lint"]);
  // No TypeScript installed: npx would fetch some other package called tsc
  assert.deepEqual(holdoutCheckCommands(undefined, { hasTsconfig: true, pkg: { scripts: {} } }), []);
  // A lint script that already runs tsc covers the type-check
  const both = { scripts: { lint: "eslint . && tsc --noEmit" }, devDependencies: { typescript: "6.0.0" } };
  assert.deepEqual(holdoutCheckCommands(undefined, { hasTsconfig: true, pkg: both }), ["npm run lint"]);
  // No package.json: nothing installed, nothing to run
  assert.deepEqual(holdoutCheckCommands(undefined, { hasTsconfig: true, pkg: null }), []);
});

test("holdoutCheckCommands: the setting wins; [] disables", () => {
  const pkg = { scripts: { lint: "eslint ." }, devDependencies: { typescript: "6.0.0" } };
  assert.deepEqual(holdoutCheckCommands([], { hasTsconfig: true, pkg }), []);
  assert.deepEqual(holdoutCheckCommands(["npm run typecheck", " "], { hasTsconfig: true, pkg }), ["npm run typecheck"]);
  assert.throws(() => holdoutCheckCommands("yes", { pkg }), /holdoutChecks/);
});

test("checkScript: installs, runs every check, fails if any failed", () => {
  const dir = mkdtempSync(join(tmpdir(), "bf-checks-"));
  try {
    const run = (cmds) => {
      try {
        return { ok: true, out: execFileSync("sh", ["-c", checkScript(cmds, { install: "true" })], { cwd: dir, encoding: "utf8" }) };
      } catch (e) {
        return { ok: false, out: e.stdout };
      }
    };
    assert.equal(run(["true", "echo fine"]).ok, true);
    const r = run(["echo first; false", "echo \"second it's run\""]);
    assert.equal(r.ok, false);
    assert.match(r.out, /first/);
    assert.match(r.out, /second it's run/);
    assert.match(r.out, /\$ echo first; false/);
    // A failed install stops before the checks
    assert.throws(() => execFileSync("sh", ["-c", checkScript(["echo never"], { install: "false" })], { encoding: "utf8", stdio: "pipe" }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("identifierErrors and firstLines", () => {
  const out = "$ npx tsc --noEmit -p .\ntests/a.spec.ts(12,5): error TS2304: Cannot find name 'editBtn'.\n";
  assert.equal(identifierErrors(out), true);
  assert.equal(identifierErrors("tests/a.spec.ts(3,1): error TS2322: Type 'string' is not assignable to type 'number'."), false);
  assert.equal(identifierErrors("error TS2305: Module './helpers' has no exported member 'x'."), true);
  assert.match(firstLines(out), /^tests\/a\.spec\.ts\(12,5\): error TS2304/);
  assert.equal(firstLines(""), "(no output)");
});

// ---- The decision flow ----

const runner = (results) => {
  const calls = [];
  return { calls, run: () => { calls.push("run"); return results.shift(); } };
};
const NAME_ERROR = { ok: false, output: "a.spec.ts(1,1): error TS2304: Cannot find name 'editBtn'." };
const TYPE_ERROR = { ok: false, output: "a.spec.ts(1,1): error TS2322: Type 'string' is not assignable." };
const OK = { ok: true, output: "" };

test("ensureHoldoutChecks: passing checks need nothing else", () => {
  const r = runner([OK]);
  let fixed = 0, repaired = 0;
  const res = ensureHoldoutChecks({ run: r.run, fixImports: () => { fixed++; return true; }, repair: () => { repaired++; } });
  assert.deepEqual([res.ok, res.via, fixed, repaired, r.calls.length], [true, "clean", 0, 0, 1]);
});

test("ensureHoldoutChecks: after a put-back, a name error is fixed from the imports before the writer", () => {
  const r = runner([NAME_ERROR, OK]);
  let repaired = 0;
  const logs = [];
  const res = ensureHoldoutChecks({ run: r.run, fixImports: () => true, repair: () => { repaired++; }, log: (m) => logs.push(m) });
  assert.deepEqual([res.ok, res.via, repaired, r.calls.length], [true, "imports", 0, 2]);
  assert.match(logs[0], /imports/);
});

test("ensureHoldoutChecks: the import fix is skipped for other errors and without a put-back", () => {
  let fixed = 0;
  const fix = () => { fixed++; return true; };
  let r = runner([TYPE_ERROR, OK]);
  let res = ensureHoldoutChecks({ run: r.run, fixImports: fix, repair: () => true });
  assert.deepEqual([res.ok, res.via, fixed], [true, "writer", 0]);
  r = runner([NAME_ERROR, OK]);
  res = ensureHoldoutChecks({ run: r.run, fixImports: null, repair: () => true });
  assert.deepEqual([res.ok, res.via], [true, "writer"]);
});

test("ensureHoldoutChecks: the writer gets the output once when the import fix wasn't enough", () => {
  const r = runner([NAME_ERROR, NAME_ERROR, OK]);
  const seen = [];
  const res = ensureHoldoutChecks({ run: r.run, fixImports: () => true, repair: (out) => { seen.push(out); } });
  assert.deepEqual([res.ok, res.via, r.calls.length], [true, "writer", 3]);
  assert.deepEqual(seen, [NAME_ERROR.output]);
});

test("ensureHoldoutChecks: still failing after the repair round means not merging", () => {
  const r = runner([TYPE_ERROR, TYPE_ERROR]);
  const logs = [];
  const res = ensureHoldoutChecks({ run: r.run, repair: () => true, log: (m) => logs.push(m) });
  assert.equal(res.ok, false);
  assert.equal(r.calls.length, 2);
  assert.match(logs.at(-1), /^holdout: static checks failed, not merging: a\.spec\.ts\(1,1\): error TS2322/);
});

test("ensureHoldoutChecks: a writer that changed nothing isn't checked again", () => {
  const r = runner([TYPE_ERROR]);
  const res = ensureHoldoutChecks({ run: r.run, repair: () => false });
  assert.deepEqual([res.ok, r.calls.length], [false, 1]);
});

test("ensureHoldoutChecks: an import fix that changed nothing goes on to the writer", () => {
  const r = runner([NAME_ERROR, OK]);
  const res = ensureHoldoutChecks({ run: r.run, fixImports: () => false, repair: () => true });
  assert.deepEqual([res.ok, res.via, r.calls.length], [true, "writer", 2]);
});

// ---- Import union ----

test("parseImports: named, type, default, namespace, multi-line; side-effect imports skipped", () => {
  const imps = parseImports([
    'import "./setup";',
    'import { test, expect } from "@playwright/test";',
    "import type { Page } from '@playwright/test';",
    'import helpers, { a as b } from "./helpers";',
    'import * as ns from "./ns";',
    "import {",
    "  one,",
    "  two,",
    '} from "./multi";',
  ].join("\n"));
  assert.deepEqual(imps.map((i) => i.module), ["@playwright/test", "@playwright/test", "./helpers", "./ns", "./multi"]);
  assert.equal(imps[1].typeOnly, true);
  assert.equal(imps[2].clause.default, "helpers");
  assert.deepEqual(imps[2].clause.named.map((n) => [n.imported, n.local]), [["a", "b"]]);
  assert.equal(imps[3].clause.namespace, "ns");
  assert.deepEqual(imps[4].clause.named.map((n) => n.local), ["one", "two"]);
});

test("unionImports: a put-back test's helper import comes back into the branch's import", () => {
  const base = [
    'import { test, expect } from "@playwright/test";',
    'import { openList, editBtn } from "./helpers";',
    "",
    'test("A1 edits", async ({ page }) => { await openList(page); await editBtn(page).click(); });',
    'test("A2 saves", async ({ page }) => { await openList(page); });',
    "",
  ].join("\n");
  // The branch replaced editBtn with editButton for A1, and the put-back restored A2... which here still uses editBtn
  const branch = [
    'import { test, expect } from "@playwright/test";',
    'import { openList, editButton } from "./helpers";',
    "",
    'test("A1 edits", async ({ page }) => { await openList(page); await editButton(page).click(); });',
    'test("A2 saves", async ({ page }) => { await openList(page); await editBtn(page).click(); });',
    "",
  ].join("\n");
  const r = unionImports(base, branch);
  assert.equal(r.changed, true);
  assert.deepEqual(r.added, ["editBtn"]);
  assert.match(r.text, /^import \{ openList, editButton, editBtn \} from "\.\/helpers";$/m);
  // Idempotent
  assert.equal(unionImports(base, r.text).changed, false);
});

test("unionImports: names the branch no longer uses don't come back", () => {
  const base = 'import { a, b } from "./h";\nimport c from "./c";\na(); b(); c();\n';
  const branch = 'import { a } from "./h";\na();\n';
  const r = unionImports(base, branch);
  assert.equal(r.changed, false);
  assert.equal(r.text, branch);
});

test("unionImports: no import from that module in the branch adds a line after its imports", () => {
  const base = 'import { test } from "@playwright/test";\nimport { editBtn } from "./helpers";\nimport * as fx from "./fixtures";\nimport type { Row } from "./types";\n';
  const branch = 'import { test } from "@playwright/test";\n\ntest("A1", async () => { editBtn(); fx.load(); const r: Row = {}; });\n';
  const r = unionImports(base, branch);
  assert.equal(r.changed, true);
  assert.deepEqual(r.added.sort(), ["Row", "editBtn", "fx"]);
  const lines = r.text.split("\n");
  assert.equal(lines[0], 'import { test } from "@playwright/test";');
  assert.ok(lines.includes('import { editBtn } from "./helpers";'));
  assert.ok(lines.includes('import * as fx from "./fixtures";'));
  assert.ok(lines.includes('import type { Row } from "./types";'));
  // Added before the tests
  assert.ok(lines.findIndex((l) => l.startsWith("test(")) > lines.indexOf('import type { Row } from "./types";'));
});

test("unionImports: multi-line imports, aliases, and names the branch declares itself", () => {
  const base = 'import {\n  openList,\n  editBtn as edit,\n  save,\n} from "./helpers";\n';
  const branch = 'import {\n  openList,\n} from "./helpers";\nconst save = () => {};\nopenList(); edit(); save();\n';
  const r = unionImports(base, branch);
  assert.deepEqual(r.added, ["edit"]);
  assert.match(r.text, /openList,\s*editBtn as edit \} from "\.\/helpers";/);
  assert.equal((r.text.match(/save/g) ?? []).length, 2); // not imported over the branch's own declaration
});

test("unionImports: one-line declarations above the first test come back too", () => {
  const base = 'import { test } from "@playwright/test";\nconst editBtn = (page) => page.getByRole("button", { name: "Edit" });\n\ntest("A1", async ({ page }) => { await editBtn(page).click(); });\n';
  const branch = 'import { test } from "@playwright/test";\n\ntest("A1", async ({ page }) => { await editBtn(page).click(); });\n';
  const r = unionImports(base, branch);
  assert.deepEqual(r.added, ["editBtn"]);
  assert.match(r.text, /^import \{ test \} from "@playwright\/test";\nconst editBtn = /);
});

test("unionImports: words in comments and property names don't count as uses", () => {
  const base = 'import { editBtn } from "./helpers";\n';
  const branch = '// editBtn was replaced\nfoo.editBtn();\n';
  assert.equal(unionImports(base, branch).changed, false);
});

test("restoreTests then unionImports: the restored test's import comes back", () => {
  const base = [
    'import { test } from "@playwright/test";',
    'import { editBtn } from "./helpers";',
    "",
    'test("B1 other issue", async ({ page }) => {',
    "  await editBtn(page).click();",
    "});",
    "",
  ].join("\n");
  // A fix that swapped the import and (wrongly) changed B1, which another open issue owns
  const branch = [
    'import { test } from "@playwright/test";',
    'import { editButton } from "./helpers";',
    "",
    'test("B1 other issue", async ({ page }) => {',
    "  await editButton(page).click();",
    "});",
    "",
  ].join("\n");
  const put = restoreTests(base, branch, ["B1"]);
  assert.deepEqual(put.restored, ["B1"]);
  assert.match(put.text, /import \{ editButton \}/); // the import line is outside any test, so it stays
  const fixed = unionImports(base, put.text);
  assert.deepEqual(fixed.added, ["editBtn"]);
  assert.match(fixed.text, /import \{ editButton, editBtn \} from "\.\/helpers";/);
});
