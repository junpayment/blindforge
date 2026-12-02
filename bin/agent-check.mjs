// What the implementing agent runs to check its own work before it finishes ({{checkNote}} in implement.md and fix.md).
//
// The gates run the app's full suite (gatesCommand) after every attempt anyway, and report failed tests back by name.
// So by default (`agentE2e: "related"`) the agent runs lint, typecheck and unit tests in full, but only the e2e spec
// files related to its change: running the whole browser suite in the agent's container on every attempt, outside the
// heavy slots, loads the machine and slows every build. The cost: a regression in an unrelated e2e test shows up one
// attempt later, in the gates. `"full"` keeps the old behaviour (the whole e2e suite), `"none"` runs no e2e at all.
//
// Each e2e command rebuilds the app and starts a server, so one run takes about a minute even for a single test. Left
// alone, the agent iterates one test at a time and spends far more time in its own e2e runs than in the model. So with
// e2e on, the note also gives an order (lint / typecheck / unit tests first, then the related spec files in one command,
// then only the failed tests) and a budget of `agentE2eMaxRuns` e2e commands per attempt (default 3, 0 = no limit).
// countAgentE2e() measures what the agent actually ran, from its stream-json transcript.

export const DEFAULT_AGENT_CHECK_COMMAND = "pnpm lint && pnpm typecheck && pnpm test";
export const DEFAULT_AGENT_E2E_COMMAND = "pnpm e2e";
export const DEFAULT_AGENT_E2E = "related";
export const AGENT_E2E_MODES = ["related", "full", "none"];
export const DEFAULT_AGENT_E2E_MAX_RUNS = 3;

const command = (v, fallback) => (typeof v === "string" && v.trim() ? v.trim() : fallback);

// The app's settings, with defaults for anything missing or invalid
export const agentCheckSettings = (app) => ({
  checkCommand: command(app?.agentCheckCommand, DEFAULT_AGENT_CHECK_COMMAND),
  e2eCommand: command(app?.agentE2eCommand, DEFAULT_AGENT_E2E_COMMAND),
  e2e: AGENT_E2E_MODES.includes(app?.agentE2e) ? app.agentE2e : DEFAULT_AGENT_E2E,
  maxRuns: Number.isInteger(app?.agentE2eMaxRuns) && app.agentE2eMaxRuns >= 0 ? app.agentE2eMaxRuns : DEFAULT_AGENT_E2E_MAX_RUNS,
});

// How to run e2e economically (related / full): the order, re-running only failed tests, and the budget
function e2eBudget({ checkCommand, e2eCommand, maxRuns }) {
  const budget = maxRuns > 0 ? ` Run at most ${maxRuns} e2e commands per attempt.` : "";
  return `Get \`${checkCommand}\` green before you run any e2e test: each e2e command rebuilds the app and starts a server, so it is slow. ` +
    `When some e2e tests fail, fix them and re-run only the failed tests (\`${e2eCommand} --last-failed\`, or \`<file>:<line>\` / \`-g "<test name>"\`), not whole files.${budget} ` +
    "Never run the same test more than twice: if it still fails, leave the rest of the e2e verification to the gates.";
}

// The tests a change breaks are often not the ones named after the feature: a renamed button, a removed navigation
// element or a moved route breaks the tests of other screens that go through it, and the gates then fail one attempt
// later (measured: most gate failures were app e2e tests of other screens). A person greps the tests for what they
// changed before pushing; so does the agent
const findAffected = "To find the spec files that exercise what you changed, don't go by file names alone: search all of the existing tests " +
  "(e2e and unit) for each user-visible text, accessible name, role, route and test id you changed or removed (for example `git grep -l '<old text>'`), " +
  "and include every e2e spec file that uses one. Update the unit tests the search finds in the same way.";

// The {{checkNote}} text. prompt: "implement" (a numbered step) or "fix" (the closing line after the failures)
export function checkNote(app, prompt = "implement") {
  const settings = agentCheckSettings(app);
  const { checkCommand, e2eCommand, e2e } = settings;
  const cmd = e2e === "full" ? `${checkCommand} && ${e2eCommand}` : checkCommand;
  const first = prompt === "fix"
    ? `After fixing, make \`${cmd}\` pass before you finish.`
    : `Keep fixing until \`${cmd}\` all pass.`;
  const gates = "The gates run the full e2e suite afterwards and report failures back to you by test name.";
  if (e2e === "full") return `${first} ${e2eBudget(settings)}`;
  if (e2e === "none") return `${first} Don't run e2e tests. ${gates}`;
  const failing = prompt === "fix" ? ", the ones with failing tests listed above," : "";
  return `${first} Of the e2e tests, run only the spec files you added or changed${failing} and the spec files that exercise the screens or APIs you changed, all in one command (\`${e2eCommand} <file> <file> …\`). Don't run the whole e2e suite. ${findAffected} ${e2eBudget(settings)} ${gates}`;
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Whether a Bash command the agent ran is an e2e run: the app's agentE2eCommand as a command of its own (followed by an
// argument, a separator or the end), or `playwright test`. Reading or editing e2e files (`cat e2e/x.spec.ts`) is not
export function isE2eCommand(cmd, e2eCommand = DEFAULT_AGENT_E2E_COMMAND) {
  const c = String(cmd ?? "");
  const own = new RegExp(`(^|[\\s;&|(])${escapeRe(e2eCommand.trim()).replace(/ +/g, "\\s+")}(?=$|[\\s;&|)])`);
  return own.test(c) || /\bplaywright\s+test\b/.test(c);
}

// The agent's e2e commands in one session, from its stream-json transcript (agent.jsonl lines, as strings or parsed):
// Bash tool_use blocks whose command is an e2e run (isE2eCommand), timed by their tool_progress heartbeats (the largest
// elapsed_time_seconds with that parent_tool_use_id). Heartbeats come every 30 seconds or so, so a command shorter than
// the first heartbeat counts as 0 and the total is a slight underestimate. → { runs, ms }
export function countAgentE2e(lines, app) {
  const { e2eCommand } = agentCheckSettings(app);
  const ids = new Set();
  const elapsed = new Map();
  for (const line of lines ?? []) {
    let e = line;
    if (typeof line === "string") {
      try { e = JSON.parse(line); } catch { continue; }
    }
    if (e?.type === "assistant" && Array.isArray(e.message?.content)) {
      for (const b of e.message.content) {
        if (b?.type === "tool_use" && b.name === "Bash" && isE2eCommand(b.input?.command, e2eCommand)) ids.add(b.id);
      }
    } else if (e?.type === "tool_progress" && e.parent_tool_use_id && Number.isFinite(e.elapsed_time_seconds)) {
      elapsed.set(e.parent_tool_use_id, Math.max(elapsed.get(e.parent_tool_use_id) ?? 0, e.elapsed_time_seconds));
    }
  }
  let sec = 0;
  for (const id of ids) sec += elapsed.get(id) ?? 0;
  return { runs: ids.size, ms: Math.round(sec * 1000) };
}
