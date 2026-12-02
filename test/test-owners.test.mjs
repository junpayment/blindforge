import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  changedHelpers, changedTestIds, excludedByOwners, fileParts, helperCallerIds, knownRegressions, mergeRegressionOwners, ownedBy, parseUpdatedTests, protectedNote, pruneOwners, readOwners,
  recordOwners, recordRegressionOwners, regressionIds, restoreTests, skipLines, splitExcluded, testBlocks,
} from "../bin/test-owners.mjs";

const file = (tests, { prefix = 'import { test, expect } from "@playwright/test";\n\n' } = {}) =>
  prefix + tests.map(([id, body]) => `test("${id} does something", async ({ page }) => {\n  ${body}\n});\n\n`).join("");

const old = file([["A1", "await expect(page).toHaveTitle('one');"], ["A2", "await expect(page).toHaveTitle('two');"], ["B1", "await page.goto('/');"]]);

test("testBlocks splits a file into its prefix and one block per test, losslessly", () => {
  const { prefix, blocks } = testBlocks(old);
  assert.equal(blocks.map((b) => b.id).join(","), "A1,A2,B1");
  assert.match(prefix, /^import/);
  assert.equal(prefix + blocks.map((b) => b.text).join(""), old);
  assert.deepEqual(testBlocks("export const helper = 1;\n").blocks, []);
});

test("testBlocks reads test.only / test.skip and other quotes", () => {
  const src = "test.skip('C1 x', () => {});\ntest(`C2 y`, () => {});\ntest.describe('not an id', () => {});\n";
  assert.deepEqual(testBlocks(src).blocks.map((b) => b.id), ["C1", "C2"]);
});

test("changedTestIds names the tests whose code changed, was added or removed", () => {
  const edited = old.replace("'two'", "'TWO'");
  assert.deepEqual(changedTestIds(old, edited), ["A2"]);
  const added = old + file([["B2", "await page.goto('/b');"]], { prefix: "" });
  assert.deepEqual(changedTestIds(old, added), ["B2"]);
  assert.deepEqual(changedTestIds(old, ""), ["A1", "A2", "B1"]);
  assert.deepEqual(changedTestIds("", old), ["A1", "A2", "B1"]);
  assert.deepEqual(changedTestIds(old, old), []);
});

test("changedTestIds attributes a change above the first test to no ID (the documented limitation)", () => {
  const helper = old.replace("import {", "const helper = () => 1;\nimport {");
  assert.deepEqual(changedTestIds(old, helper), []);
  assert.deepEqual(changedTestIds("export const a = 1;\n", "export const a = 2;\n"), []);
});

// A spec file with helpers above the first test and between tests
const spec = [
  'import { test, expect } from "@playwright/test";',
  'import { login } from "./helpers/auth";',
  "",
  "async function openList(page) {",
  "  await page.goto('/list');",
  "}",
  "",
  'test("L1 shows the list", async ({ page }) => {',
  "  await openList(page);",
  "  await expect(page.getByRole('list')).toBeVisible();",
  "});",
  "",
  "// Cards start expanded",
  "const expandCard = async (page, n) => {",
  "  await page.getByRole('button', { name: `Card ${n}` }).click();",
  "};",
  "",
  "function openFirstCard(page) {",
  "  return openList(page).then(() => expandCard(page, 1));",
  "}",
  "",
  'test("L2 opens a card", async ({ page }) => {',
  "  await expandCard(page, 2);",
  "  const html = `",
  "<div>not a statement</div>",
  "`;",
  "});",
  "",
  'test("L3 opens the first card", async ({ page }) => {',
  "  await openFirstCard(page);",
  "});",
  "",
  'test("L4 logs in", async ({ page }) => {',
  "  await login(page);",
  "  await page.expandCard(3);",
  "});",
  "",
].join("\n");

test("fileParts splits tests from the helpers and hooks around them", () => {
  const p = fileParts(spec);
  assert.deepEqual(p.tests.map((t) => t.id), ["L1", "L2", "L3", "L4"]);
  assert.deepEqual(p.helpers.map((h) => h.name), ["openList", "expandCard", "openFirstCard"]);
  assert.match(p.tests[0].body, /^test\("L1[\s\S]*\}\);\n\n\/\/ Cards start expanded\n$/);
  assert.match(p.tests[1].body, /not a statement/, "a template literal line at column 0 stays in its test");
  assert.equal(p.tests[3].tail, "");
  assert.match(p.other.join(""), /^import/);
  const exported = fileParts("export async function signIn(page) {}\nexport const go = (p) => p;\nexport const N = 3;\n").helpers;
  assert.deepEqual(exported.map((h) => [h.name, h.exported]), [["signIn", true], ["go", true]]);
});

test("changedTestIds no longer gives a helper between two tests to the test above it", () => {
  const changed = spec.replace("`Card ${n}`", "`Card ${n} header`");
  assert.deepEqual(changedTestIds(spec, changed), []);
  assert.deepEqual(changedHelpers(spec, changed), [{ name: "expandCard", exported: false }]);
  assert.deepEqual(changedTestIds(spec, spec.replace("toBeVisible()", "toBeHidden()")), ["L1"]);
  assert.deepEqual(changedHelpers(spec, spec.replace("toBeVisible()", "toBeHidden()")), []);
});

test("helperCallerIds attributes a changed helper to the tests that call it, directly or through another helper", () => {
  const changed = spec.replace("`Card ${n}`", "`Card ${n} header`");
  const other = 'test("M1 elsewhere", async ({ page }) => {\n  await expandCard(page, 1);\n});\n';
  const r = helperCallerIds([{ file: "tests/list.spec.ts", before: spec, after: changed }],
    [{ file: "tests/list.spec.ts", source: changed }, { file: "tests/other.spec.ts", source: other }]);
  // L2 calls it, L3 through openFirstCard; L4's page.expandCard( is a method; a local helper isn't looked for in other files
  assert.deepEqual(r, { helpers: ["expandCard"], ids: ["L2", "L3"] });
  // openList is called by L1 and, through openFirstCard, by L3
  const r2 = helperCallerIds([{ file: "tests/list.spec.ts", before: spec, after: spec.replace("'/list'", "'/lists'") }],
    [{ file: "tests/list.spec.ts", source: spec.replace("'/list'", "'/lists'") }]);
  assert.deepEqual(r2, { helpers: ["openList"], ids: ["L1", "L3"] });
  assert.deepEqual(helperCallerIds([{ file: "tests/list.spec.ts", before: spec, after: spec }], [{ file: "tests/list.spec.ts", source: spec }]),
    { helpers: [], ids: [] });
  assert.deepEqual(helperCallerIds([], []), { helpers: [], ids: [] });
});

test("helperCallerIds follows a shared helper file into every spec, and a hook that calls it into all its file's tests", () => {
  const before = "export async function login(page) {\n  await page.goto('/login');\n}\n\nexport function loginAs(page, who) {\n  return login(page);\n}\n";
  const after = before.replace("'/login'", "'/sign-in'");
  const hooked = [
    'import { test } from "@playwright/test";',
    'import { loginAs } from "./helpers/auth";',
    "",
    "test.beforeEach(async ({ page }) => {",
    "  await loginAs(page, 'admin');",
    "});",
    "",
    'test("H1 a", async () => {});',
    'test("H2 b", async () => {});',
    "",
  ].join("\n");
  const r = helperCallerIds([{ file: "tests/helpers/auth.ts", before, after }], [
    { file: "tests/helpers/auth.ts", source: after },
    { file: "tests/list.spec.ts", source: spec },
    { file: "tests/admin.spec.ts", source: hooked },
  ]);
  assert.deepEqual(r, { helpers: ["login"], ids: ["H1", "H2", "L4"] });
  // A removed helper still counts as changed
  assert.deepEqual(changedHelpers(before, ""), [{ name: "login", exported: true }, { name: "loginAs", exported: true }]);
});

test("restoreTests puts back only the test, not a helper changed after it", () => {
  const changed = spec.replace("toBeVisible()", "toBeHidden()").replace("`Card ${n}`", "`Card ${n} header`");
  const r = restoreTests(spec, changed, ["L1"]);
  assert.deepEqual(r.restored, ["L1"]);
  assert.match(r.text, /toBeVisible\(\)/);
  assert.match(r.text, /Card \$\{n\} header/);
  assert.deepEqual(changedTestIds(spec, r.text), []);
});

test("restoreTests puts protected blocks back and keeps the other changes", () => {
  const changed = old.replace("'one'", "'ONE'").replace("'two'", "'TWO'");
  const r = restoreTests(old, changed, ["A1"]);
  assert.deepEqual(r.restored, ["A1"]);
  assert.deepEqual(r.unrestorable, []);
  assert.deepEqual(changedTestIds(old, r.text), ["A2"]);
  assert.match(r.text, /'one'/);
  assert.match(r.text, /'TWO'/);
});

test("restoreTests leaves unprotected or unchanged tests alone and reports what it can't put back", () => {
  assert.equal(restoreTests(old, old, ["A1"]).text, old);
  assert.deepEqual(restoreTests(old, old, ["A1"]).restored, []);
  const removed = file([["A2", "await expect(page).toHaveTitle('two');"], ["B1", "await page.goto('/');"]]);
  const r = restoreTests(old, removed, ["A1"]);
  assert.deepEqual(r.restored, []);
  assert.deepEqual(r.unrestorable, ["A1"]);
  assert.equal(r.text, removed);
});

test("excludedByOwners keeps other open issues' tests, not our own or closed ones", () => {
  const owners = { A1: { issue: 7 }, A2: { issue: 7 }, B1: { issue: 9 }, C1: { issue: 3 } };
  const m = excludedByOwners(owners, { self: 9, openIssues: [7, 9] });
  assert.deepEqual([...m.entries()], [["A1", 7], ["A2", 7]]);
  // regress has no issue of its own: every open issue's tests are excluded
  assert.deepEqual([...excludedByOwners(owners, { openIssues: [7, 9] }).keys()], ["A1", "A2", "B1"]);
  // the issue that just merged counts as closed even while GitHub still shows it open
  assert.deepEqual([...excludedByOwners(owners, { openIssues: [7, 9], merged: 7 }).keys()], ["B1"]);
  assert.equal(excludedByOwners({}, { openIssues: [7] }).size, 0);
});

test("skipLines writes one line per issue", () => {
  const m = new Map([["A2", 7], ["B1", 9], ["A1", 7]]);
  assert.deepEqual(skipLines(m), [
    "skipping 2 test(s) owned by open #7: A1, A2",
    "skipping 1 test(s) owned by open #9: B1",
  ]);
  assert.deepEqual(skipLines(m, { regressions: new Set([9]) }), [
    "skipping 2 test(s) owned by open #7: A1, A2",
    "skipping 1 test(s) of known regression #9: B1",
  ]);
  assert.deepEqual(skipLines(new Map()), []);
});

test("splitExcluded leaves the excluded tests out of what counts", () => {
  const summary = [{ id: "A1", status: "failed" }, { id: "B1", status: "passed" }, { id: "HARNESS", status: "failed" }];
  const { counted, skipped } = splitExcluded(summary, new Map([["A1", 7]]));
  assert.deepEqual(counted.map((x) => x.id), ["B1", "HARNESS"]);
  assert.deepEqual(skipped.map((x) => x.id), ["A1"]);
});

test("protectedNote names the tests and their issue, or is empty", () => {
  assert.equal(protectedNote(new Map()), "");
  const note = protectedNote(new Map([["A2", 7], ["A1", 7], ["B1", 9]]));
  assert.match(note, /Do not modify these tests/);
  assert.match(note, /A1, A2 \(#7\); B1 \(#9\)/);
});

test("the ledger records, overwrites with the latest issue, and prunes closed issues", () => {
  const stateDir = mkdtempSync(join(tmpdir(), "owners-"));
  try {
    assert.deepEqual(readOwners("app", { stateDir }), {});
    assert.deepEqual(recordOwners("app", 7, ["A2", "A1", "A1"], { stateDir, at: "t1" }), ["A1", "A2"]);
    recordOwners("app", 9, ["A2", "B1"], { stateDir, at: "t2" });
    // A2 was changed by #7 and then #9: #9 owns it, and #7 is kept until it closes
    assert.deepEqual(readOwners("app", { stateDir }), { A1: { issue: 7, at: "t1" }, A2: { issue: 9, at: "t2", others: [7] }, B1: { issue: 9, at: "t2" } });
    assert.deepEqual(recordOwners("app", "regress", ["A1"], { stateDir }), []);
    assert.deepEqual(recordOwners("app", 7, [], { stateDir }), []);
    assert.equal(pruneOwners("app", [9], { stateDir }), 1);
    assert.deepEqual(Object.keys(readOwners("app", { stateDir })), ["A2", "B1"]);
    assert.equal(pruneOwners("app", [9], { stateDir }), 0);
    writeFileSync(join(stateDir, "app.test-owners.json"), "{ not json");
    assert.deepEqual(readOwners("app", { stateDir }), {});
    writeFileSync(join(stateDir, "app.test-owners.json"), JSON.stringify({ A1: { issue: "x" }, "bad id": { issue: 1 }, B2: { issue: 4 } }));
    assert.deepEqual(readOwners("app", { stateDir }), { B2: { issue: 4, at: null } });
    assert.match(readFileSync(join(stateDir, "app.test-owners.json"), "utf8"), /B2/);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("parseUpdatedTests reads IDs in any list form, drops own IDs and IDs without a test", () => {
  const text = "B2\nC3, D4\n- A1 (cards start collapsed)\nZ99\nnot-an-id b5\n";
  assert.deepEqual(parseUpdatedTests(text, { ownIds: ["A1"], knownIds: new Set(["A1", "B2", "C3", "D4"]) }), ["B2", "C3", "D4"]);
  assert.deepEqual(parseUpdatedTests("C10 C9 C9"), ["C9", "C10"]);
  assert.deepEqual(parseUpdatedTests(""), []);
  assert.deepEqual(parseUpdatedTests(undefined), []);
});

test("ownedBy lists the IDs the ledger records for one issue", () => {
  const owners = { A2: { issue: 7, at: null }, A10: { issue: 7, at: null }, B1: { issue: 9, at: null } };
  assert.deepEqual(ownedBy(owners, 7), ["A2", "A10"]);
  assert.deepEqual(ownedBy(owners, "9"), ["B1"]);
  assert.deepEqual(ownedBy(owners, 3), []);
  assert.deepEqual(ownedBy(owners, "regress"), []);
  assert.deepEqual(ownedBy(undefined, 7), []);
});

test("regressionIds reads the IDs: line and any line like it people add", () => {
  const body = [
    "<!-- blindforge -->",
    "🔁 A regression run found these acceptance tests failing on `main` at `abc1234`.",
    "",
    "IDs: A10, A2, B1",
    "",
    "- **A2**: the list is empty (C5 is mentioned here but not listed)",
    "追加の対象 ID: X1, X2",
    "対象ID：Y3",
    "Spec IDs: Z4",
  ].join("\n");
  assert.deepEqual(regressionIds(body), ["A2", "A10", "B1", "X1", "X2", "Y3", "Z4"]);
  assert.deepEqual(regressionIds("IDs: A1, A1,  bogus, a2"), ["A1"]);
  assert.deepEqual(regressionIds("no ids here, A1 B2"), []);
  assert.deepEqual(regressionIds(undefined), []);
});

test("knownRegressions keeps open regression issues with the marker, reading the body and comments", () => {
  const mark = "<!-- blindforge -->";
  const issues = [
    { number: 12, title: "regression on main: specs/003-x.md", body: `${mark}\nIDs: C1, C2`, comments: [{ body: `${mark}\nIDs: C3` }, { body: "追加の対象 ID: C4" }] },
    { number: 5, title: "regression on develop: specs/001-a.md", body: `${mark}\nIDs: A1`, comments: [] },
    { number: 7, title: "regression on main: no marker", body: "IDs: B1" },
    { number: 8, title: "Add a regression on main page", body: `${mark}\nIDs: B2` },
    { number: 9, title: "regression on main: no IDs", body: mark },
  ];
  assert.deepEqual(knownRegressions(issues, { mark }), [{ issue: 5, ids: ["A1"] }, { issue: 12, ids: ["C1", "C2", "C3", "C4"] }]);
  assert.deepEqual(knownRegressions(issues).map((r) => r.issue), [5, 7, 12]);
  assert.deepEqual(knownRegressions(undefined), []);
});

test("mergeRegressionOwners takes unowned IDs and IDs of closed issues, never another open issue's", () => {
  const owners = { A1: { issue: 7, at: "t0" }, A2: { issue: 3, at: "t0" }, A3: { issue: 12, at: "t0" } };
  const { owners: out, added } = mergeRegressionOwners(owners, [{ issue: 12, ids: ["A1", "A2", "A3", "A4", "bad"] }, { issue: 15, ids: ["A4", "A5"] }],
    { openIssues: [7, 12, 15], at: "t1" });
  assert.deepEqual(out, {
    A1: { issue: 7, at: "t0" }, // #7 is open: its build changed the test
    A2: { issue: 12, at: "t1" }, // #3 is closed
    A3: { issue: 12, at: "t0" }, // already #12's
    A4: { issue: 12, at: "t1" }, // the lower-numbered regression issue listed it first
    A5: { issue: 15, at: "t1" },
  });
  assert.deepEqual([...added], [["A2", 12], ["A4", 12], ["A5", 15]]);
  assert.equal(owners.A2.issue, 3, "the input is not changed");
  // Open issues unknown: only unowned IDs are taken
  assert.deepEqual([...mergeRegressionOwners(owners, [{ issue: 12, ids: ["A2", "A9"] }], { at: "t1" }).added], [["A9", 12]]);
});

test("recordRegressionOwners writes the ledger only when something is added", () => {
  const stateDir = mkdtempSync(join(tmpdir(), "owners-"));
  try {
    recordOwners("app", 7, ["A1"], { stateDir, at: "t0" });
    const added = recordRegressionOwners("app", [{ issue: 12, ids: ["A1", "B1"] }], { stateDir, openIssues: [7, 12], at: "t1" });
    assert.deepEqual([...added], [["B1", 12]]);
    assert.deepEqual(readOwners("app", { stateDir }), { A1: { issue: 7, at: "t0" }, B1: { issue: 12, at: "t1" } });
    assert.equal(recordRegressionOwners("app", [{ issue: 12, ids: ["B1"] }], { stateDir, openIssues: [7, 12] }).size, 0);
    assert.deepEqual(ownedBy(readOwners("app", { stateDir }), 12), ["B1"]);
    // Once #12 closes, its entries are pruned like any other
    pruneOwners("app", [7], { stateDir });
    assert.deepEqual(Object.keys(readOwners("app", { stateDir })), ["A1"]);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("a test two open issues changed waits for both: excluded from each one's build until the other closes", () => {
  const stateDir = mkdtempSync(join(tmpdir(), "owners-multi-"));
  try {
    recordOwners("app", 373, ["K75", "H37"], { stateDir, at: "t1" });
    recordOwners("app", 371, ["K75"], { stateDir, at: "t2" });
    const owners = readOwners("app", { stateDir });
    assert.deepEqual(owners.K75, { issue: 371, at: "t2", others: [373] });
    // Each build leaves it out (the other is open); a run with no issue of its own leaves it out too
    assert.deepEqual([...excludedByOwners(owners, { self: 371, openIssues: [371, 373] })], [["H37", 373], ["K75", 373]]);
    assert.deepEqual([...excludedByOwners(owners, { self: 373, openIssues: [371, 373] })], [["K75", 371]]);
    assert.deepEqual(ownedBy(owners, 373), ["H37", "K75"]);
    assert.deepEqual(ownedBy(owners, 371), ["K75"]);
    // #373 closes: K75 is #371's alone and its build scores it
    assert.equal(pruneOwners("app", [371], { stateDir }), 1);
    assert.deepEqual(readOwners("app", { stateDir }), { K75: { issue: 371, at: "t2" } });
    assert.equal(excludedByOwners(readOwners("app", { stateDir }), { self: 371, openIssues: [371] }).size, 0);
    // The latest owner closing first hands the entry to the earlier one still open
    recordOwners("app", 5, ["Z1"], { stateDir, at: "t3" });
    recordOwners("app", 6, ["Z1"], { stateDir, at: "t4" });
    pruneOwners("app", [5, 371], { stateDir });
    assert.deepEqual(readOwners("app", { stateDir }).Z1, { issue: 5, at: "t4" });
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});
