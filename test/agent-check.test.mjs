import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { agentCheckSettings, checkNote } from "../bin/agent-check.mjs";

const PROMPTS = join(fileURLToPath(new URL("..", import.meta.url)), "prompts");
// Same substitution as render() in bin/blindforge.mjs
const render = (name, vars) => readFileSync(join(PROMPTS, name), "utf8").replace(/\{\{(\w+)\}\}/g, (_, k) => vars[k] ?? "");

test("agentCheckSettings: defaults, and bad values fall back to them", () => {
  const defaults = { checkCommand: "pnpm lint && pnpm typecheck && pnpm test", e2eCommand: "pnpm e2e", e2e: "related" };
  assert.deepEqual(agentCheckSettings(undefined), defaults);
  assert.deepEqual(agentCheckSettings({}), defaults);
  assert.deepEqual(agentCheckSettings({ agentCheckCommand: " ", agentE2eCommand: 3, agentE2e: "some" }), defaults);
  assert.deepEqual(
    agentCheckSettings({ agentCheckCommand: "make check", agentE2eCommand: "npx playwright test", agentE2e: "none" }),
    { checkCommand: "make check", e2eCommand: "npx playwright test", e2e: "none" },
  );
});

test("related (default): full checks, only related e2e spec files, the gates run the rest", () => {
  const note = checkNote({}, "implement");
  assert.match(note, /^Keep fixing until `pnpm lint && pnpm typecheck && pnpm test` all pass\./);
  assert.match(note, /run only the spec files you added or changed and the spec files that exercise the screens or APIs you changed \(`pnpm e2e <file> …`\)/);
  assert.match(note, /Don't run the whole e2e suite\./);
  assert.match(note, /The gates run the full e2e suite afterwards and report failures back to you by test name\./);
  // The fix prompt also points at the failing tests listed above it
  const fix = checkNote({ agentE2eCommand: "npx playwright test" }, "fix");
  assert.match(fix, /^After fixing, make `pnpm lint && pnpm typecheck && pnpm test` pass before you finish\./);
  assert.match(fix, /the ones with failing tests listed above/);
  assert.match(fix, /`npx playwright test <file> …`/);
});

test("full: the whole suite, as before", () => {
  assert.equal(checkNote({ agentE2e: "full" }, "implement"), "Keep fixing until `pnpm lint && pnpm typecheck && pnpm test && pnpm e2e` all pass.");
  assert.equal(
    checkNote({ agentE2e: "full", agentCheckCommand: "make check", agentE2eCommand: "make e2e" }, "fix"),
    "After fixing, make `make check && make e2e` pass before you finish.",
  );
});

test("none: no e2e by the agent", () => {
  const note = checkNote({ agentE2e: "none" }, "implement");
  assert.match(note, /^Keep fixing until `pnpm lint && pnpm typecheck && pnpm test` all pass\. Don't run e2e tests\./);
  assert.match(note, /The gates run the full e2e suite afterwards/);
  assert.doesNotMatch(note, /pnpm e2e/);
});

test("implement.md and fix.md take the note, with no e2e command of their own", () => {
  for (const mode of ["related", "full", "none"]) {
    const app = { agentE2e: mode, agentCheckCommand: "make check", agentE2eCommand: "make e2e" };
    const implement = render("implement.md", { checkNote: checkNote(app, "implement") });
    assert.ok(implement.includes(`2. ${checkNote(app, "implement")}\n`), mode);
    const fix = render("fix.md", { checkNote: checkNote(app, "fix") });
    assert.ok(fix.trimEnd().endsWith(checkNote(app, "fix")), mode);
    for (const text of [implement, fix]) {
      assert.doesNotMatch(text, /pnpm/, mode);
      assert.equal(text.includes("make e2e"), mode !== "none", mode);
    }
  }
});
