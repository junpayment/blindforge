// What the implementing agent runs to check its own work before it finishes ({{checkNote}} in implement.md and fix.md).
//
// The gates run the app's full suite (gatesCommand) after every attempt anyway, and report failed tests back by name.
// So by default (`agentE2e: "related"`) the agent runs lint, typecheck and unit tests in full, but only the e2e spec
// files related to its change: running the whole browser suite in the agent's container on every attempt, outside the
// heavy slots, loads the machine and slows every build. The cost: a regression in an unrelated e2e test shows up one
// attempt later, in the gates. `"full"` keeps the old behaviour (the whole e2e suite), `"none"` runs no e2e at all.

export const DEFAULT_AGENT_CHECK_COMMAND = "pnpm lint && pnpm typecheck && pnpm test";
export const DEFAULT_AGENT_E2E_COMMAND = "pnpm e2e";
export const DEFAULT_AGENT_E2E = "related";
export const AGENT_E2E_MODES = ["related", "full", "none"];

const command = (v, fallback) => (typeof v === "string" && v.trim() ? v.trim() : fallback);

// The app's settings, with defaults for anything missing or invalid
export const agentCheckSettings = (app) => ({
  checkCommand: command(app?.agentCheckCommand, DEFAULT_AGENT_CHECK_COMMAND),
  e2eCommand: command(app?.agentE2eCommand, DEFAULT_AGENT_E2E_COMMAND),
  e2e: AGENT_E2E_MODES.includes(app?.agentE2e) ? app.agentE2e : DEFAULT_AGENT_E2E,
});

// The {{checkNote}} text. prompt: "implement" (a numbered step) or "fix" (the closing line after the failures)
export function checkNote(app, prompt = "implement") {
  const { checkCommand, e2eCommand, e2e } = agentCheckSettings(app);
  const cmd = e2e === "full" ? `${checkCommand} && ${e2eCommand}` : checkCommand;
  const first = prompt === "fix"
    ? `After fixing, make \`${cmd}\` pass before you finish.`
    : `Keep fixing until \`${cmd}\` all pass.`;
  const gates = "The gates run the full e2e suite afterwards and report failures back to you by test name.";
  if (e2e === "full") return first;
  if (e2e === "none") return `${first} Don't run e2e tests. ${gates}`;
  const failing = prompt === "fix" ? ", the ones with failing tests listed above," : "";
  return `${first} Of the e2e tests, run only the spec files you added or changed${failing} and the spec files that exercise the screens or APIs you changed (\`${e2eCommand} <file> …\`). Don't run the whole e2e suite. ${gates}`;
}
