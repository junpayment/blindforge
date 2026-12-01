import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { BASE_GREP_INVERT, MAX_EXCLUDED_IDS, excludeGrep, exclusionLine, runExclusion } from "../bin/run-exclusion.mjs";

// What Playwright matches --grep / --grep-invert against: "<project> <file> <describe> <title> <tags>"
const title = (t) => `chromium tests/feature.spec.ts ${t}`;

test("excludeGrep with no IDs is the base pattern as it is", () => {
  assert.equal(excludeGrep([]), "@prod");
  assert.equal(excludeGrep(undefined), "@prod");
  assert.equal(excludeGrep([], { base: "" }), "");
  assert.equal(BASE_GREP_INVERT, "@prod");
});

test("excludeGrep combines @prod and the IDs in one pattern (Playwright takes a single --grep-invert)", () => {
  const p = excludeGrep(["B12", "A2", "A1", "A1"]);
  assert.equal(p, "@prod|(^| )(A1|A2|B12) ");
  const re = new RegExp(p);
  assert.ok(re.test(title("A1 does something")));
  assert.ok(re.test(title("B12 does something")));
  assert.ok(re.test("A2 at the start"));
  assert.ok(re.test(title("C1 something @prod")), "@prod is still left out");
  assert.ok(!re.test(title("A12 does something")), "A1 must not match A12");
  assert.ok(!re.test(title("B1 does something")), "B12 must not match B1");
  assert.ok(!re.test(title("C1 mentions A1x in the title")));
});

test("excludeGrep escapes regex characters in IDs", () => {
  const p = excludeGrep(["A.1", "B(2)", "C|3"], { base: "" });
  const re = new RegExp(p);
  assert.ok(re.test(title("A.1 x")));
  assert.ok(!re.test(title("AX1 x")), "the dot is literal");
  assert.ok(re.test(title("B(2) x")));
  assert.ok(re.test(title("C|3 x")));
  assert.ok(!re.test(title("C x")), "the bar doesn't split the alternation");
  assert.ok(!re.test(title("3 x")));
});

test("runExclusion takes a Map (id -> issue), a Set or an array", () => {
  const fromMap = runExclusion(new Map([["B2", 7], ["A1", 9]]));
  assert.deepEqual(fromMap.ids, ["A1", "B2"]);
  assert.deepEqual(fromMap.env, { HOLDOUT_GREP_INVERT: "@prod|(^| )(A1|B2) " });
  assert.equal(fromMap.overflow, false);
  assert.deepEqual(runExclusion(new Set(["A1"])).ids, ["A1"]);
  assert.deepEqual(runExclusion(["A1", "A1"]).ids, ["A1"]);
});

test("runExclusion with nothing to leave out sets no env, so compose falls back to @prod", () => {
  for (const x of [new Map(), new Set(), [], undefined]) {
    assert.deepEqual(runExclusion(x), { env: {}, ids: [], overflow: false });
  }
  assert.equal(exclusionLine(runExclusion([])), "");
});

test("runExclusion with too many IDs leaves the run as it is and says so (the post-filter still drops them)", () => {
  const ids = Array.from({ length: MAX_EXCLUDED_IDS + 1 }, (_, i) => `A${i + 1}`);
  const r = runExclusion(ids);
  assert.equal(r.overflow, true);
  assert.deepEqual(r.env, {});
  assert.deepEqual(r.ids, []);
  assert.match(exclusionLine(r), /^2001 test\(s\) to leave out is more than 2000: they run/);
  assert.equal(runExclusion(ids.slice(0, MAX_EXCLUDED_IDS)).overflow, false);
  assert.equal(runExclusion(ids, { max: 5000 }).ids.length, MAX_EXCLUDED_IDS + 1);
});

test("a few hundred IDs stay a modest env value", () => {
  const ids = Array.from({ length: 500 }, (_, i) => `ABC${i + 1}`);
  const { env } = runExclusion(ids);
  assert.ok(env.HOLDOUT_GREP_INVERT.length < 8_000);
  assert.ok(new RegExp(env.HOLDOUT_GREP_INVERT).test(title("ABC250 x")));
  assert.ok(!new RegExp(env.HOLDOUT_GREP_INVERT).test(title("ABC501 x")));
});

test("exclusionLine names how many tests were left out of the run", () => {
  assert.equal(exclusionLine(runExclusion(new Map([["A1", 7], ["B2", 9]]))),
    "excluded 2 test(s) from the run (owned by open issues / known regressions / unimplemented specs)");
});

test("compose.yaml passes HOLDOUT_GREP_INVERT as the single --grep-invert, defaulting to @prod", () => {
  const compose = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "compose.yaml"), "utf8");
  assert.match(compose, /- HOLDOUT_GREP_INVERT=\$\{HOLDOUT_GREP_INVERT:-\}/);
  const cmd = compose.split("\n").find((l) => l.includes("npx playwright test"));
  assert.ok(cmd.includes('--grep-invert "$${HOLDOUT_GREP_INVERT:-@prod}"'));
  assert.equal(cmd.match(/--grep-invert/g).length, 1);
});

test("regress, build scoring and the pre-merge full run pass the exclusion to the holdout run", () => {
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "bin", "blindforge.mjs"), "utf8");
  assert.match(src, /const exclusion = runExclusion\(unmerged\);[\s\S]*env: \{ \.\.\.ratioEnv\(failFast\), \.\.\.exclusion\.env \}/, "regress");
  assert.match(src, /const exclusion = runExclusion\(excluded\);[\s\S]*runHoldout\(\{ \.\.\.ctx, notFlaky: new Set\(excluded\.keys\(\)\) \}, \{ \.\.\.scope, env: exclusion\.env \}\)/, "build scoring");
  assert.match(src, /const exclusion = runExclusion\(skip\);[\s\S]*env: exclusion\.env,/, "pre-merge full run");
});
