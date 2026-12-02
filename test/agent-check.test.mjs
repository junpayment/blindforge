import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { agentCheckSettings, checkNote, countAgentE2e, isE2eCommand } from "../bin/agent-check.mjs";

const PROMPTS = join(fileURLToPath(new URL("..", import.meta.url)), "prompts");
// Same substitution as render() in bin/blindforge.mjs
const render = (name, vars) => readFileSync(join(PROMPTS, name), "utf8").replace(/\{\{(\w+)\}\}/g, (_, k) => vars[k] ?? "");

test("agentCheckSettings: defaults, and bad values fall back to them", () => {
  const defaults = { checkCommand: "pnpm lint && pnpm typecheck && pnpm test", e2eCommand: "pnpm e2e", e2e: "related", maxRuns: 3 };
  assert.deepEqual(agentCheckSettings(undefined), defaults);
  assert.deepEqual(agentCheckSettings({}), defaults);
  assert.deepEqual(agentCheckSettings({ agentCheckCommand: " ", agentE2eCommand: 3, agentE2e: "some", agentE2eMaxRuns: -1 }), defaults);
  assert.equal(agentCheckSettings({ agentE2eMaxRuns: 2.5 }).maxRuns, 3);
  assert.equal(agentCheckSettings({ agentE2eMaxRuns: 0 }).maxRuns, 0);
  assert.deepEqual(
    agentCheckSettings({ agentCheckCommand: "make check", agentE2eCommand: "npx playwright test", agentE2e: "none", agentE2eMaxRuns: 5 }),
    { checkCommand: "make check", e2eCommand: "npx playwright test", e2e: "none", maxRuns: 5 },
  );
});

test("related (default): full checks, only related e2e spec files, the gates run the rest", () => {
  const note = checkNote({}, "implement");
  assert.match(note, /^Keep fixing until `pnpm lint && pnpm typecheck && pnpm test` all pass\./);
  assert.match(note, /run only the spec files you added or changed and the spec files that exercise the screens or APIs you changed, all in one command \(`pnpm e2e <file> <file> …`\)/);
  assert.match(note, /Don't run the whole e2e suite\./);
  // The related files include every test that uses a text, name, role, route or test id the change touched
  assert.match(note, /search all of the existing tests \(e2e and unit\) for each user-visible text, accessible name, role, route and test id you changed or removed/);
  assert.match(note, /The gates run the full e2e suite afterwards and report failures back to you by test name\./);
  // The fix prompt also points at the failing tests listed above it
  const fix = checkNote({ agentE2eCommand: "npx playwright test" }, "fix");
  assert.match(fix, /^After fixing, make `pnpm lint && pnpm typecheck && pnpm test` pass before you finish\./);
  assert.match(fix, /the ones with failing tests listed above/);
  assert.match(fix, /`npx playwright test <file> <file> …`/);
});

test("related / full: checks first, only failed tests re-run, at most agentE2eMaxRuns e2e commands per attempt", () => {
  for (const mode of ["related", "full"]) {
    for (const prompt of ["implement", "fix"]) {
      const note = checkNote({ agentE2e: mode, agentE2eCommand: "make e2e" }, prompt);
      assert.match(note, /Get `pnpm lint && pnpm typecheck && pnpm test` green before you run any e2e test/, mode);
      assert.match(note, /re-run only the failed tests \(`make e2e --last-failed`, or `<file>:<line>` \/ `-g "<test name>"`\), not whole files\./, mode);
      assert.match(note, /Run at most 3 e2e commands per attempt\./, mode);
      assert.match(note, /Never run the same test more than twice: if it still fails, leave the rest of the e2e verification to the gates\./, mode);
    }
    assert.match(checkNote({ agentE2e: mode, agentE2eMaxRuns: 5 }), /at most 5 e2e commands per attempt/, mode);
    // 0 = no limit: no budget sentence, the rest of the advice stays
    const unlimited = checkNote({ agentE2e: mode, agentE2eMaxRuns: 0 });
    assert.doesNotMatch(unlimited, /at most/, mode);
    assert.match(unlimited, /--last-failed/, mode);
  }
  assert.doesNotMatch(checkNote({ agentE2e: "none" }), /at most|--last-failed/);
});

test("isE2eCommand: the e2e command or playwright test, not reading or editing e2e files", () => {
  for (const c of ["pnpm e2e", "timeout 580 pnpm e2e e2e/a.spec.ts 2>&1 | tail -15", "pnpm lint && pnpm e2e --last-failed",
    "(pnpm test && pnpm  e2e e2e/a.spec.ts)", "pnpm exec playwright test e2e/a.spec.ts:12", "npx playwright test -g \"saves\""]) {
    assert.equal(isE2eCommand(c), true, c);
  }
  for (const c of ["cat e2e/a.spec.ts", "sed -n 1,40p e2e/a.spec.ts", "pnpm e2e:smoke", "xpnpm e2e", "pnpm exec playwright install chromium", "pnpm test"]) {
    assert.equal(isE2eCommand(c), false, c);
  }
  assert.equal(isE2eCommand("make e2e FILE=x", "make e2e"), true);
  assert.equal(isE2eCommand("pnpm e2e x", "make e2e"), false);
});

test("countAgentE2e: e2e Bash commands in the transcript, timed by their longest tool_progress heartbeat", () => {
  const use = (id, command, name = "Bash") => ({ type: "assistant", message: { content: [{ type: "text", text: "…" }, { type: "tool_use", id, name, input: { command } }] } });
  const beat = (parent, sec) => ({ type: "tool_progress", tool_use_id: `${parent}-heartbeat`, tool_name: "Bash", parent_tool_use_id: parent, elapsed_time_seconds: sec });
  const lines = [
    { type: "system", subtype: "init" },
    use("t1", "pnpm lint && pnpm typecheck && pnpm test"),
    beat("t1", 30),
    use("t2", "pnpm e2e e2e/a.spec.ts e2e/b.spec.ts 2>&1 | tail -20"),
    beat("t2", 30), beat("t2", 60), beat("t2", 90),
    use("t3", "cat e2e/a.spec.ts"),
    use("t4", "pnpm e2e --last-failed"), // shorter than the first heartbeat: counted, 0 seconds
    use("t5", "pnpm e2e", "Read"), // not Bash
    beat("t5", 30),
    use("t6", "npx playwright test e2e/a.spec.ts:12"),
    beat("t6", 45),
    "not json",
    { type: "result", num_turns: 9 },
  ];
  assert.deepEqual(countAgentE2e(lines, {}), { runs: 3, ms: 135_000 });
  // Lines as written in agent.jsonl
  assert.deepEqual(countAgentE2e(lines.map((l) => (typeof l === "string" ? l : JSON.stringify(l))), {}), { runs: 3, ms: 135_000 });
  // The app's own e2e command
  assert.deepEqual(countAgentE2e([use("a", "make e2e"), beat("a", 30), use("b", "pnpm e2e")], { agentE2eCommand: "make e2e" }), { runs: 1, ms: 30_000 });
  assert.deepEqual(countAgentE2e([], {}), { runs: 0, ms: 0 });
  assert.deepEqual(countAgentE2e(undefined, {}), { runs: 0, ms: 0 });
});

test("full: the whole suite, as before (plus the e2e budget)", () => {
  assert.match(checkNote({ agentE2e: "full" }, "implement"), /^Keep fixing until `pnpm lint && pnpm typecheck && pnpm test && pnpm e2e` all pass\. Get /);
  assert.match(
    checkNote({ agentE2e: "full", agentCheckCommand: "make check", agentE2eCommand: "make e2e" }, "fix"),
    /^After fixing, make `make check && make e2e` pass before you finish\. Get `make check` green /,
  );
  assert.doesNotMatch(checkNote({ agentE2e: "full" }), /Don't run the whole e2e suite/);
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
