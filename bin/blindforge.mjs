#!/usr/bin/env node
// Orchestrator for the software factory.
//
//   blindforge spec <app> <issue>       Draft a spec from the issue and open a PR (a human merges it).
//                                    If the spec PR is already open, revise it per the PR's unaddressed comments
//   blindforge holdout <app> <issue>    Write the holdout from the spec's acceptance criteria; merge it if the checks pass
//   blindforge run <app> <issue>        Implement the issue and take it through to merge
//   blindforge build <app> <issue>      Run holdout, then run (after the spec is merged, this is all you need)
//   blindforge resume <app> <issue>     Continue from the issue's open draft PR (e.g. after the judge's spec fix is merged)
//   blindforge regress <app>            Run every hidden test against the base branch (builds only run their spec's tests + @golden)
//   blindforge deploy <app>             Tag main and create a Release (also runs automatically after an auto-merge).
//                                    The production deploy is done by the app's GitHub Actions, triggered by the Release
//   blindforge preview <app> <pr|branch> Start it in a container and expose it on localhost so a human can try it
//   blindforge status                   Show running and past factory runs in a TUI (--once to print once)
//   blindforge queue <app> <issue>...   Build issues in order, N at once (--parallel N); see bin/queue.mjs
//
// 1. Clone the app repo into a throwaway workspace
// 2. Have the AI implement it in the agent container (it can only see the workspace)
// 3. Commit on the host and run the gates in the gates container
// 4. Run the acceptance tests in the app / holdout containers (the AI only gets IDs and pass/fail)
// 5. On failure, go back to 2 (up to maxAttempts, plus up to extraAttempts more while it is still improving)
// 6. On success, push and open a PR; merge it unless it touches exception paths
//
// Only this script (on the host) pushes, opens PRs, merges, and creates Releases. The agent container gets no GitHub credentials.
// The factory holds no production credentials (only the app's GitHub Actions touch production).

import { execFileSync, spawnSync } from "node:child_process";
import {
  appendFileSync, closeSync, copyFileSync, cpSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { appPorts, baseUrls } from "./app-ports.mjs";
import { reviewedPrIssue } from "./merge-check.mjs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { baseRunReview } from "./holdout-review.mjs";
import { diffFiles, mergeResults, planUnimplementedCheck, unimplementedCheckArgs } from "./unimplemented-check.mjs";
import { checkNote, countAgentE2e } from "./agent-check.mjs";
import {
  UPDATED_APP_TESTS_FILE, appTestsNote, appTestsPrSection, describeUpdatedAppTest, mergeUpdatedAppTests,
  parseUpdatedAppTests, unjustifiedTestChanges, updatedAppTestsLog,
} from "./app-test-updates.mjs";
import { decideExtension, extraAttemptsSetting } from "./extend-attempts.mjs";
import { allowJudgeCall, decideJudge, escalatedIds, judgeCallNames, judgeSettings } from "./judge-trigger.mjs";
import {
  emptyLedger, escalationNote, implementationCounts, latestHints, parseHintLedger, priorHintsNote, recordHints, renderHints, serializeHintLedger, stillFailing,
} from "./judge-hints.mjs";
import { OUTPUT_PREFIX, attachmentsNote, failureAttachments } from "./judge-evidence.mjs";
import { decideRescore } from "./sync-paths.mjs";
import { decideReuse, describeResult, gitTree, hashText, makeRecord, parseRecord, reusableResult, scoreKey } from "./score-cache.mjs";
import { baseMovedLine, decideBaseMerge, mergeBase, mergeMovingBase } from "./conflicts.mjs";
import { mergeHoldoutPr, syncHoldoutBranch } from "./holdout-merge.mjs";
import { checkScript, ensureHoldoutChecks, holdoutCheckCommands, staticChecksFindings, unionImports } from "./holdout-checks.mjs";
import { acceptanceIds, failureExcerpt, guessSpec, issueFromCommit, withSpecLine } from "./flaky-spec.mjs";
import {
  describeFailure, failedTwice, flakyItem, rerunCommand, gatesFeedbackFromLog, parseConfirmedReal, parseGatesFailures, retryDecision, serializeConfirmedReal,
} from "./gates-flaky.mjs";
import {
  affectedIds, buildScopeIds, holdoutTestIds, noteFullRegress, planRegressAfterMerge, regressPlanNow, preMergeFailures, preMergeFullRegress, readRegressCount,
  referencedNote, regressWorkersArg, scoreWorkersArg, scopeLabel, scoreReferenced,
} from "./regress-scope.mjs";
import {
  decideTriage, knownCausesNote, parseRecentLog, regressionCauses, proposedSpecFile, regressNote, runTriage, specsOf, sweepNote, testCauses, triageFixOwners, triageNames, triageSettings, triageTable,
  unimplementedNote, unimplementedWriterNote,
} from "./regress-triage.mjs";
import { skipUnmerged, splitUnmerged, unimplementedSpecs, unmergedIds, unmergedNote, withExcluded } from "./unmerged-specs.mjs";
import { failFastSettings, joinArgs, maxFailuresArg, ratioEnv, regressOutcome, stopLine, stopNote } from "./regress-stop.mjs";
import { summarize as summarizeProgress } from "./holdout-progress.mjs";
import { exclusionLine, runExclusion } from "./run-exclusion.mjs";
import { BASE_RUNS, baseOutcomes, decideUnsure, failureMessage } from "./unsure-base.mjs";
import {
  changedTestIds, excludedByOwners, HELPER_CALLERS_WARN, helperCallerIds, knownRegressions, ownedBy, parseUpdatedTests, protectedNote,
  pruneOwners, readOwners, recordOwners, recordRegressionOwners, restoreTests, skipLines,
  splitExcluded, UPDATED_TESTS_FILE,
} from "./test-owners.mjs";
import { isSpecFile, mergeIds, nextSpecNumber, otherSpecPrs, specBranch, specTextIds, takenByOpenPrs } from "./open-spec-prs.mjs";
import { blindforgeCommit } from "./stats.mjs";
import {
  acquireSlot, acquireSlotSync, describeHolders, HEAVY_PREFIX, heavyCount, heavyDisabled, SLOT_COMMANDS, slotCount, slotsDisabled,
} from "./slots.mjs";
import { isSameProcessAlive, ownStartedAt } from "./liveness.mjs";
import { checkDocker, dockerFailed, keepAwake, spawnLimited, stallMinutes, STALL_SCRIPT, stopped, stopReason, timedOut, timeouts, waitForDocker, watchEnv } from "./stall.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// ---- Run status (read by blindforge status) ----
// Each run writes state/<app>-<command>-<target>-<runId>.json
const STATE_DIR = join(ROOT, "state");
let current = null;

function startStatus(command, app, target) {
  mkdirSync(STATE_DIR, { recursive: true });
  const startedAt = new Date().toISOString();
  current = {
    file: join(STATE_DIR, `${app.name}-${command}-${target}-${startedAt.replace(/[:.]/g, "-")}.json`),
    command, app: app.name, target: String(target), pid: process.pid, pidStartedAt: ownStartedAt(),
    startedAt, stage: "preparing", attempt: 0, maxAttempts: app.maxAttempts, events: [],
  };
  // Which blindforge ran it, so blindforge stats --compare <commit> can tell runs before and after a change
  const commit = blindforgeCommit(ROOT);
  if (commit) current.blindforgeCommit = commit;
  saveStatus();
}
function saveStatus() {
  if (!current) return;
  current.updatedAt = new Date().toISOString();
  writeFileSync(current.file, JSON.stringify(current, null, 2));
}
function setStatus(patch) {
  if (!current) return;
  Object.assign(current, patch);
  saveStatus();
}

const log = (msg) => {
  console.log(`\x1b[36m[blindforge]\x1b[0m ${msg}`);
  if (current) {
    current.events.push({ at: new Date().toISOString(), msg: String(msg) });
    saveStatus();
  }
};
const sh = (cmd, args, opts = {}) =>
  execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], ...opts }).trim();

// GitHub sometimes answers with a 5xx, or refuses a merge right after the base branch moved. Retry those a few times.
// `done` says whether the call already took effect (e.g. the PR is merged), so a retry never repeats it.
// `stop(e)` says a retry can't help (e.g. the PR conflicts): the error is thrown at once
function ghRetry(args, { tries = 3, waitSec = 15, done, stop } = {}) {
  for (let i = 1; ; i++) {
    try {
      return sh("gh", args);
    } catch (e) {
      if (done?.()) return "";
      if (i >= tries || stop?.(e)) throw e;
      log(`gh ${args.slice(0, 2).join(" ")} failed (${i}/${tries}). Retrying in ${waitSec}s`);
      spawnSync("sleep", [String(waitSec)]);
    }
  }
}
// stopOnConflict: when GitHub says the PR conflicts with its base, throw at once with e.conflict set (the holdout's
// own PRs merge the base in and try again, see bin/holdout-merge.mjs). Other failures are retried as before
function mergePr(url, { stopOnConflict = false } = {}) {
  const view = (field) => {
    try {
      return sh("gh", ["pr", "view", url, "--json", field, "-q", `.${field}`]);
    } catch {
      return "";
    }
  };
  const stop = (e) => {
    if (view("mergeable") !== "CONFLICTING") return false;
    e.conflict = true;
    return true;
  };
  ghRetry(["pr", "merge", url, "--squash", "--delete-branch"], { done: () => view("state") === "MERGED", ...(stopOnConflict ? { stop } : {}) });
}

// App config lives in apps/<name>.yaml (.yml also works)
function loadApp(name) {
  const file = [".yaml", ".yml"].map((ext) => join(ROOT, "apps", `${name}${ext}`)).find((f) => existsSync(f));
  if (!file) throw new Error(`unknown app: ${name} (apps/${name}.yaml not found)`);
  const cfg = parseYaml(readFileSync(file, "utf8"));
  cfg.name = name;
  return cfg;
}

const runIdNow = () => new Date().toISOString().replace(/[:.]/g, "-");

// Make a throwaway clone. Without a branch, it stays on the default branch
// A clone whose connection stalls never ends on its own, so it gets a time limit and is retried a couple of times
const CLONE_TIMEOUT_MS = 10 * 60_000;
function cloneFresh(repo, dir, { branch } = {}) {
  mkdirSync(dirname(dir), { recursive: true });
  for (let i = 1; ; i++) {
    rmSync(dir, { recursive: true, force: true });
    const res = spawnSync("gh", ["repo", "clone", repo, dir, "--", "-q"], { encoding: "utf8", timeout: CLONE_TIMEOUT_MS });
    if (res.status === 0) break;
    const why = timedOut(res) ? `did not finish within ${CLONE_TIMEOUT_MS / 60_000} minutes` : (res.stderr || res.error?.message || "").trim();
    if (i >= 3) throw new InfraError(`Could not clone ${repo}: ${why}`);
    log(`Could not clone ${repo} (${why}). Retrying`);
  }
  sh("git", ["-C", dir, "config", "user.name", "blindforge"]);
  sh("git", ["-C", dir, "config", "user.email", "blindforge@localhost"]);
  if (branch) sh("git", ["-C", dir, "checkout", "-q", "-b", branch]);
  return dir;
}

// Find the spec for an issue and pull the IDs out of its acceptance criteria table.
//   1. The spec the issue references (bug fixes and other issues within an existing spec's scope)
//      - a `spec: specs/<file>.md` line in the body
//      - the "### Related spec" (or "### 関連する spec") field of the bug form
//   2. Otherwise, the spec containing `issue: #<n>` (a spec made by blindforge spec)
class SpecNotFound extends Error {}

function specReference(issueBody) {
  const line = issueBody.match(/^spec:\s*`?(specs\/[\w.-]+\.md)`?\s*$/m)?.[1];
  const form = issueBody.match(/^###\s*(?:関連する spec|[Rr]elated [Ss]pec)\s*\n+\s*`?(specs\/[\w.-]+\.md)`?\s*$/m)?.[1];
  return line ?? form;
}

function findSpec(appDir, issue, issueBody = "") {
  const specsDir = join(appDir, "specs");
  const ref = specReference(issueBody);
  let file;
  if (ref) {
    if (!existsSync(join(appDir, ref))) throw new SpecNotFound(`${ref}, referenced by issue #${issue}, is not on main`);
    file = ref.slice("specs/".length);
  } else {
    file = readdirSync(specsDir)
      .filter(isSpecFile)
      .find((f) => new RegExp(`^issue:\\s*#${issue}\\b`, "m").test(readFileSync(join(specsDir, f), "utf8")));
  }
  if (!file) {
    throw new SpecNotFound(
      `No spec found for issue #${issue}. For a new feature, run blindforge spec and merge the spec. ` +
        `If it falls within an existing spec (e.g. a bug fix), add a \`spec: specs/<file>.md\` line to the issue body`,
    );
  }
  const { holdoutIds, gateIds } = acceptanceIds(readFileSync(join(specsDir, file), "utf8"));
  if (holdoutIds.length + gateIds.length === 0) throw new SpecNotFound(`specs/${file} has no acceptance criteria table`);
  return { file: `specs/${file}`, ids: holdoutIds, gateIds, referenced: Boolean(ref) };
}

// IDs that already have tests in the holdout (the start of the test name). Only reads files on the host; never runs the test code
function usedHoldoutIds(app, dir) {
  cloneFresh(app.holdoutRepo, dir);
  const ids = new Set();
  const walk = (d) => {
    for (const name of readdirSync(d, { withFileTypes: true })) {
      if (name.name === "node_modules" || name.name.startsWith(".")) continue;
      const p = join(d, name.name);
      if (name.isDirectory()) walk(p);
      else if (/\.(ts|js|mjs)$/.test(name.name)) {
        for (const m of readFileSync(p, "utf8").matchAll(/\btest(?:\.\w+)?\(\s*["'`]([A-Z]+\d+)\s/g)) ids.add(m[1]);
      }
    }
  };
  if (existsSync(join(dir, "tests"))) walk(join(dir, "tests"));
  rmSync(dir, { recursive: true, force: true });
  return [...ids].sort();
}

// IDs used by existing specs (acceptance criteria tables, gates sections included), plus IDs on lines marked as retired (or 欠番).
// Even if the holdout has no test for them yet, reusing another spec's ID makes the factory think "the test already exists"
function usedSpecIds(workspace, exceptFile) {
  const dir = join(workspace, "specs");
  if (!existsSync(dir)) return [];
  return mergeIds(...readdirSync(dir)
    .filter((name) => isSpecFile(name) && join("specs", name) !== exceptFile)
    .map((name) => specTextIds(readFileSync(join(dir, name), "utf8"))));
}

// IDs and spec file numbers taken by the other open spec PRs (not merged yet, so not on the base branch).
// Without them, specs drafted before any is merged would all pick the same file number and the same IDs.
// If gh fails, warn and go on with the base branch only
function openSpecPrsTaken(app, issue) {
  try {
    const prs = otherSpecPrs(JSON.parse(sh("gh", ["pr", "list", "-R", app.repo, "--state", "open", "--limit", "200",
      "--json", "number,headRefName,files"])), issue);
    const specs = prs.flatMap((pr) => (pr.files ?? []).map((f) => f.path).filter((f) => f.startsWith("specs/"))
      .map((file) => ({
        file,
        text: sh("gh", ["api", "-H", "Accept: application/vnd.github.raw",
          `repos/${app.repo}/contents/${file.split("/").map(encodeURIComponent).join("/")}?ref=${encodeURIComponent(pr.headRefName)}`]),
      })));
    const taken = takenByOpenPrs(specs);
    if (prs.length) log(`Other open spec PRs (${prs.map((p) => `#${p.number}`).join(", ")}) take spec numbers ${taken.numbers.join(", ") || "(none)"} and ${taken.ids.length} ID(s)`);
    return taken;
  } catch (e) {
    log(`Could not read the other open spec PRs, so only the base branch and the holdout are checked for used IDs: ${e.message.split("\n")[0]}`);
    return { ids: [], numbers: [] };
  }
}

const usedIdsFor = (app, issue, workspace, exceptFile, openIds = []) =>
  mergeIds(usedHoldoutIds(app, join(ROOT, "work", app.name, `spec-issue-${issue}-holdout`)), usedSpecIds(workspace, exceptFile), openIds);

// Acceptance criteria IDs in the spec that are already in use (they would collide with another test's ID)
function idCollisions(specPath, usedIds) {
  const { holdoutIds, gateIds } = acceptanceIds(readFileSync(specPath, "utf8"));
  return [...holdoutIds, ...gateIds].filter((id) => usedIds.includes(id));
}
const collisionWarning = (ids) =>
  ids.length
    ? `⚠️ **Acceptance criteria IDs collide with existing specs, other open spec PRs, holdout tests, or retired IDs: ${ids.join(", ")}**. As is, blindforge will assume the tests already exist and won't write new ones. Change the IDs (or point this out in a PR comment and blindforge will fix it).\n\n`
    : "";

// Failure in the factory's infrastructure (network, Docker, etc.). Stop without using up the AI's attempts
class InfraError extends Error {}
// Per-phase time limits in minutes (`timeouts` in the app config; see bin/stall.mjs for the defaults)
const minutes = (ctx, key) => timeouts(ctx.app)[key];
// The holdout's time limit. The full regression run (`regress`) runs every test, so it has its own, longer limit
const holdoutMinutes = (ctx) => minutes(ctx, ctx.issue === "regress" ? "regress" : "holdout");
// Before retrying a run that docker itself failed (exit 125), wait for Docker to answer again; stop if it doesn't
function awaitDocker(res) {
  if (!dockerFailed(res)) return;
  log("Docker could not run the container (exit 125). Checking that Docker answers before retrying…");
  const down = waitForDocker({ image: cachesReady ? "blindforge-agent" : undefined });
  if (down) throw new InfraError(down);
}

const render = (template, vars) =>
  readFileSync(join(ROOT, "prompts", template), "utf8").replace(/\{\{(\w+)\}\}/g, (_, k) => vars[k] ?? "");

// Named cache volumes can end up owned by root, depending on how they were first created.
// Containers run as pwuser, so fix the owner before use (once per factory process)
const CACHE_VOLUMES = ["blindforge-pnpm-store", "blindforge-pnpm-store-agent", "blindforge-npm-holdout", "blindforge-npm-holdout-writer"];
let cachesReady = false;
function prepareCaches() {
  if (cachesReady) return;
  // Rebuild the image from this checkout's Dockerfile (a few seconds from cache if nothing changed).
  // Prevents running on a stale image whose volume or tool assumptions have drifted
  // Docker that has stopped answering never returns, so every call here has a time limit
  const build = spawnLimited("docker", ["build", "-q", "-f", join(ROOT, "agent.Dockerfile"), "-t", "blindforge-agent", ROOT], { encoding: "utf8", timeout: 30 * 60_000 });
  if (build.status !== 0) throw new InfraError(`Could not build the factory image: ${timedOut(build) ? "Docker did not answer within 30 minutes" : build.stderr}`);
  for (const v of CACHE_VOLUMES) {
    const res = spawnLimited("docker", ["run", "--rm", "-u", "root", "-v", `${v}:/v`, "blindforge-agent", "chown", "pwuser:pwuser", "/v"], { encoding: "utf8", timeout: 5 * 60_000 });
    if (res.status !== 0) throw new InfraError(`Could not prepare cache volume ${v}: ${timedOut(res) ? "Docker did not answer within 5 minutes" : res.stderr}`);
  }
  cachesReady = true;
}

// watch: check that Docker answers first, and cut the command off when its output (and the files listed, if an array)
// stop growing for stallMinutes. The result then has `stalled` set to those minutes
let watchSeq = 0;
function compose(ctx, args, { capture = false, stdio, timeoutMin, watch, keepUp = false } = {}) {
  if (watch) {
    // A Docker that is only slow for a moment (other builds and a regress starting containers at once) misses the 30-second
    // probe now and then and answers again a minute later. Wait for it like after docker's own error, instead of throwing
    // away the whole build on one slow answer; a Docker that is really frozen still fails after the wait
    const image = cachesReady ? "blindforge-agent" : undefined;
    let down = checkDocker({ image });
    if (down) {
      log(`${down}. Waiting up to 3 minutes for it to answer…`);
      down = waitForDocker({ image });
    }
    if (down) throw new InfraError(down);
  }
  prepareCaches();
  const env = {
    ...process.env,
    WORKSPACE: ctx.workspace,
    // Every variable in compose.yaml must be set even for commands that don't use it, so fall back to the report dir
    HOLDOUT: ctx.holdout ?? ctx.reportDir,
    APP_SRC: ctx.appSrc ?? ctx.reportDir,
    REPORT_DIR: ctx.reportDir,
    INSTALL_COMMAND: ctx.app.installCommand,
    GATES_COMMAND: ctx.app.gatesCommand,
    APP_COMMAND: ctx.app.appCommand,
    HEALTH_PATH: ctx.app.healthPath ?? "/",
    APP_PORTS: appPorts(ctx.app).join(" "),
    BASE_URLS: baseUrls(ctx.app),
    ...ctx.extraEnv,
  };
  const base = ["compose", "-f", join(ROOT, "compose.yaml"), "-p", ctx.project];
  const stallMin = watch ? stallMinutes(ctx.app) : 0;
  const marker = stallMin ? join(tmpdir(), `blindforge-stall-${process.pid}-${++watchSeq}`) : null;
  const quick = args.includes("down") || (args.includes("logs") && !args.includes("-f"));
  // Always under the watchdog (with no stall check unless `watch`), so a time limit stops the whole process tree:
  // spawnSync's own timeout sends one SIGTERM to `docker` only, which a frozen Docker Desktop on macOS ignores
  const res = spawnSync(process.execPath, [STALL_SCRIPT, "docker", ...base, ...args], {
    env: { ...env, ...watchEnv({ stallMs: stallMin * 60_000, files: Array.isArray(watch) ? watch : [], marker }) },
    encoding: "utf8",
    stdio: stdio ?? (capture ? ["ignore", "pipe", "pipe"] : "inherit"),
    maxBuffer: 64 * 1024 * 1024,
    // Without a limit, a call to a Docker that has stopped answering waits forever. Calls with no limit of their own get 3 hours
    // (down and logs, which run after a phase is cut off, get 5 minutes)
    timeout: (timeoutMin ?? (quick ? 5 : 180)) * 60_000,
  });
  if (marker && existsSync(marker)) {
    res.stalled = stallMin;
    rmSync(marker, { force: true });
  }
  // `run --rm` removes the container but leaves the project network behind. Left to pile up, they exhaust Docker's address pool
  // and new networks fail with "non-overlapping IPv4 address pool", so clean up every time.
  // down sometimes keeps the network in projects whose services all have profiles, so remove it directly by name.
  // If it's in use this just fails (networks of other commands running in parallel are not removed)
  if (args.includes("run") || args.includes("down")) {
    // keepUp: the caller still needs the project's other containers (their logs) and takes it down itself
    if (keepUp) return res;
    if (args.includes("run")) spawnLimited("docker", [...base, "down", "--remove-orphans"], { env, stdio: "ignore", timeout: 120_000 });
    spawnLimited("docker", ["network", "rm", `${ctx.project}_default`], { stdio: "ignore", timeout: 60_000 });
  }
  return res;
}

// The AI's output is streamed as stream-json into agent.jsonl, one line at a time (blindforge status reads progress from it).
// When done, the final result is written to agent.log. Returns the transcript's lines
function runAgent(ctx, prompt, attempt, service = "agent") {
  setStatus({ stage: service === "agent" ? "AI working" : service, attempt, reportDir: ctx.reportDir });
  log(`attempt ${attempt}: ${service} is working…`);
  const out = openSync(join(ctx.reportDir, "agent.jsonl"), "w");
  const err = openSync(join(ctx.reportDir, "agent.stderr"), "w");
  const limit = minutes(ctx, service === "holdout-writer" ? "holdoutWriter" : "agent");
  let res;
  try {
    // Cut off by the time limit or the output watchdog, or docker's own error: try once more, then stop as an infrastructure failure
    for (let i = 1; ; i++) {
      res = compose(
        ctx,
        [
          "--profile", service, "run", "--rm", "-T", service,
          "claude", "-p", prompt,
          "--dangerously-skip-permissions",
          "--max-turns", String(ctx.app.agent.maxTurns),
          "--output-format", "stream-json", "--verbose",
        ],
        { stdio: ["ignore", out, err], timeoutMin: limit, watch: true },
      );
      if (!stopped(res)) break;
      log(`${service} ${stopReason(res, limit)}, so it was stopped.${i === 1 ? " Retrying" : ""}`);
      compose(ctx, ["--profile", service, "down"], { capture: true });
      if (i >= 2) throw new InfraError(`${service} ${stopReason(res, limit)} twice. Log: ${ctx.reportDir}/agent.jsonl`);
      awaitDocker(res);
    }
  } finally {
    closeSync(out);
    closeSync(err);
  }
  const lines = readFileSync(join(ctx.reportDir, "agent.jsonl"), "utf8").split("\n").filter(Boolean);
  const result = lines.map((l) => { try { return JSON.parse(l); } catch { return null; } })
    .filter((e) => e?.type === "result").pop();
  writeFileSync(
    join(ctx.reportDir, "agent.log"),
    `${result?.result ?? "(no result)"}\n--- stderr ---\n${readFileSync(join(ctx.reportDir, "agent.stderr"), "utf8")}`,
  );
  if (result) setStatus({ turns: (current?.turns ?? 0) + (result.num_turns ?? 0) });
  if (res.status !== 0) log(`${service} exited abnormally (exit ${res.status}). Log: ${ctx.reportDir}/agent.log`);
  return lines;
}

// The implementing AI's own e2e commands in one attempt (bin/agent-check.mjs), added up in the run file as
// agentE2e: { attempts, runs, ms } for blindforge stats
function recordAgentE2e(lines, app) {
  const { runs, ms } = countAgentE2e(lines, app);
  const prev = current?.agentE2e ?? { attempts: 0, runs: 0, ms: 0 };
  setStatus({ agentE2e: { attempts: prev.attempts + 1, runs: prev.runs + runs, ms: prev.ms + ms } });
}

// Paths the AI may not change. Changes there are discarded instead of committed.
// .github/: the app's GitHub Actions hold the deploy secrets. Workflows also run on PRs from branches the factory pushes,
// so to keep AI-written workflows from reading secrets, they are never pushed at all
const DISCARDED_PATHS = [".github"];

// Compare against the commit right after cloning (ctx.baseSha), not HEAD, and restore that commit's state,
// so changes are discarded even if the AI ran git commit inside the container
function discardForbidden(ctx) {
  const git = (...a) => sh("git", ["-C", ctx.workspace, ...a]);
  const touched = [
    git("diff", "--name-only", ctx.baseSha, "--", ...DISCARDED_PATHS),
    git("ls-files", "--others", "--exclude-standard", "--", ...DISCARDED_PATHS),
  ].filter(Boolean).join("\n");
  if (!touched) return;
  for (const p of DISCARDED_PATHS) {
    git("rm", "-r", "-q", "--cached", "--ignore-unmatch", "--", p);
    rmSync(join(ctx.workspace, p), { recursive: true, force: true });
    if (git("ls-tree", "--name-only", ctx.baseSha, "--", p)) git("checkout", "-q", ctx.baseSha, "--", p);
  }
  log(`Discarded the AI's changes under ${DISCARDED_PATHS.join(", ")}:\n${touched}`);
}

// The app tests the implementing AI updated to the spec in this attempt (UPDATED_APP_TESTS_FILE at the root of the
// workspace, bin/app-test-updates.mjs): added to ctx.updatedAppTests for the PR body, logged, and removed so it is
// never committed
function readUpdatedAppTests(ctx) {
  const file = join(ctx.workspace, UPDATED_APP_TESTS_FILE);
  if (!existsSync(file)) return;
  const { entries, invalid } = parseUpdatedAppTests(readFileSync(file, "utf8"));
  rmSync(file, { force: true });
  ctx.updatedAppTests = mergeUpdatedAppTests(ctx.updatedAppTests, entries);
  saveUpdatedAppTests(ctx);
  if (entries.length) log(updatedAppTestsLog(entries));
  for (const e of entries) log(`  ${describeUpdatedAppTest(e)}`);
  if (invalid.length) log(`warning: ${UPDATED_APP_TESTS_FILE} has line(s) not in the format \`<test file>:<title> — <spec file>: "<quote>"\`, ignored:\n${invalid.join("\n")}`);
}

// The list kept across `resume` of the issue: state/app-tests/<app>-issue-<n>.json. A new build of the issue starts without it
const updatedAppTestsFile = (ctx) => join(STATE_DIR, "app-tests", `${ctx.app.name}-issue-${ctx.issue}.json`);

function loadUpdatedAppTests(ctx, { carryOver }) {
  if (typeof ctx.issue !== "number") return [];
  if (!carryOver) {
    rmSync(updatedAppTestsFile(ctx), { force: true });
    return [];
  }
  try {
    const list = JSON.parse(readFileSync(updatedAppTestsFile(ctx), "utf8"));
    return Array.isArray(list) ? list.filter((e) => e?.file && e?.title && e?.spec && e?.quote) : [];
  } catch {
    return [];
  }
}

function saveUpdatedAppTests(ctx) {
  if (typeof ctx.issue !== "number") return;
  try {
    mkdirSync(dirname(updatedAppTestsFile(ctx)), { recursive: true });
    writeFileSync(updatedAppTestsFile(ctx), `${JSON.stringify(ctx.updatedAppTests ?? [], null, 2)}\n`);
  } catch (e) {
    log(`could not save the app tests updated to the spec (${e.message.split("\n")[0]}). Carrying on`);
  }
}

// Existing app test files the branch modified or deleted without a cited spec sentence (new test files are fine)
function unjustifiedAppTests(ctx) {
  try {
    const changed = sh("git", ["-C", ctx.workspace, "diff", "--name-only", "--no-renames", "--diff-filter=MD", `origin/${ctx.app.baseBranch}...HEAD`])
      .split("\n").filter(Boolean);
    return unjustifiedTestChanges(changed, ctx.updatedAppTests ?? []);
  } catch {
    return [];
  }
}

// Warn (never block) when the AI changed existing app tests without citing a spec for them
function warnUnjustifiedTestChanges(ctx) {
  const files = unjustifiedAppTests(ctx);
  if (files.length) log(`warning: the agent changed existing app test file(s) without citing a spec in ${UPDATED_APP_TESTS_FILE}: ${files.join(", ")}`);
}

// The PR body's section on app tests updated to the spec (and ones changed without a cited spec), with a leading blank line
function appTestsBody(ctx) {
  const section = appTestsPrSection(ctx.updatedAppTests ?? [], unjustifiedAppTests(ctx));
  return section ? `\n\n${section}` : "";
}

function commitWorkspace(ctx, attempt) {
  const git = (...a) => sh("git", ["-C", ctx.workspace, ...a]);
  discardForbidden(ctx);
  git("add", "-A");
  const staged = spawnSync("git", ["-C", ctx.workspace, "diff", "--cached", "--quiet"]).status !== 0;
  if (staged) git("commit", "-q", "-m", `blindforge: issue #${ctx.issue} attempt ${attempt}`);
  return staged;
}

// A machine-wide heavy slot (bin/slots.mjs) around one CPU-heavy phase: the gates, a holdout run, regress.
// Taken before the phase's own time limit and stall watchdog start (they start inside compose), and given back as soon
// as the phase ends, so the AI's phases of other builds go on meanwhile. The phase inside never waits for anything
// else, so holding it can't deadlock with the build slots or the merge lock
let heavyDepth = 0;
function withHeavySlot(ctx, phase, fn) {
  if (heavyDepth > 0 || heavyDisabled(ctx.app)) return fn();
  const inMin = (ms) => `${Math.round(ms / 60_000)}m`;
  // The holders by phase: "#12 gates, main regress"
  const holders = (held) => describeHolders(held.map((h) => ({ ...h, command: h.phase ?? h.command })));
  let waited = false;
  const slot = acquireSlotSync(join(STATE_DIR, "slots"), {
    n: heavyCount(ctx.app),
    prefix: HEAVY_PREFIX,
    info: { command: current?.command ?? phase, phase, app: ctx.app.name, target: current?.target ?? String(ctx.issue) },
    onWait: ({ held, n, waitedMs, first, position, waiters }) => {
      if (first) {
        waited = true;
        log(`waiting for a heavy slot for ${phase} (position ${position} of ${waiters}; ${held.length} in use: ${holders(held)}; at most ${n} at once)`);
        setStatus({ stage: "waiting-heavy" });
      } else {
        log(`still waiting for a heavy slot for ${phase} (${inMin(waitedMs)}; position ${position} of ${waiters}; in use: ${holders(held)})`);
      }
    },
  });
  if (waited) {
    log(`got heavy slot ${slot.k + 1}/${slot.n} for ${phase} after waiting ${inMin(slot.waitedMs)}`);
    setStatus({ heavyWaitMs: (current?.heavyWaitMs ?? 0) + slot.waitedMs });
  }
  heavyDepth++;
  try {
    return fn();
  } finally {
    heavyDepth--;
    slot.release();
  }
}

// The gates (both tries when the first is cut off) hold one heavy slot
function runGates(ctx) {
  return withHeavySlot(ctx, "gates", () => runGatesNow(ctx));
}

function runGatesNow(ctx) {
  let why = "dependency install failed (network or similar)";
  for (let i = 1; i <= 2; i++) {
    setStatus({ stage: "gates" });
    log("gates: lint / types / unit / E2E");
    const res = compose(ctx, ["--profile", "gates", "run", "--rm", "-T", "gates"], {
      capture: true, timeoutMin: minutes(ctx, "gates"), watch: true,
    });
    writeFileSync(join(ctx.reportDir, "gates.log"), `${res.stdout}\n--- stderr ---\n${res.stderr}`);
    if (stopped(res)) {
      compose(ctx, ["--profile", "gates", "down"], { capture: true });
      why = stopReason(res, minutes(ctx, "gates"));
      log(`gates ${why} (Docker may have stopped answering, or a test may be hanging).${i === 1 ? " Retrying" : ""}`);
      if (i === 1) awaitDocker(res);
      continue;
    }
    if (res.status !== 97) return res.status === 0;
    why = "dependency install failed (network or similar)";
    log(`gates: dependency install failed (infrastructure).${i === 1 ? " Retrying" : ""}`);
  }
  throw new InfraError(`gates failed twice: ${why}. Log: ${ctx.reportDir}/gates.log`);
}

const readGatesLog = (ctx) => {
  try { return readFileSync(join(ctx.reportDir, "gates.log"), "utf8"); } catch { return ""; }
};

// The gates, run once more when they failed only on e2e tests, or on unit tests that timed out, in files this attempt
// didn't change: an existing test that fails now and then (or runs slow while other builds load the machine) shouldn't
// cost a whole attempt. One re-run per scoring; `gatesRetryUnrelated: false` turns it off.
// A test that fails again on the re-run is a real failure (ctx.confirmedReal): no more re-runs for it in this run
function runGatesRetryingUnrelated(ctx) {
  if (runGates(ctx)) return true;
  if (ctx.app.gatesRetryUnrelated === false) return false;
  const failures = parseGatesFailures(readGatesLog(ctx));
  if (!failures) return false;
  const changed = sh("git", ["-C", ctx.workspace, "diff", "--name-only", `origin/${ctx.app.baseBranch}...HEAD`]).split("\n").filter(Boolean);
  const decision = retryDecision(failures, changed, ctx.confirmedReal);
  if (decision.why) log(decision.why);
  if (!decision.retry) return false;
  const failed = [...failures.e2e, ...failures.unit];
  const names = failed.map(describeFailure).join(", ");
  // Only the failed e2e tests when the app says how (gatesRerunCommand): lint, typecheck, unit tests and the rest of
  // the e2e suite already passed, and running them all again took a whole gates run (about 5 minutes) each time
  const only = rerunCommand(ctx.app.gatesRerunCommand, failures);
  log(`gates: only tests in files this attempt didn't change failed (e2e, or unit tests that timed out: ${names}). Running the gates once more${only ? ", only the failed e2e tests" : ""}`);
  copyFileSync(join(ctx.reportDir, "gates.log"), join(ctx.reportDir, "gates-first.log"));
  const savedEnv = ctx.extraEnv;
  if (only) ctx.extraEnv = { ...ctx.extraEnv, GATES_COMMAND: only };
  let again;
  try {
    again = runGates(ctx);
  } finally {
    ctx.extraEnv = savedEnv;
  }
  if (!again) {
    const twice = failedTwice(failures, parseGatesFailures(readGatesLog(ctx)));
    log(`gates: failed again on the re-run${twice.length ? `; not flaky, so not re-run again in this run: ${twice.join(", ")}` : ""}`);
    if (twice.length && ctx.confirmedReal) {
      for (const key of twice) ctx.confirmedReal.set(key, { attempt: ctx.attempt ?? 1, earlier: false });
      saveConfirmedReal(ctx);
    }
    return false;
  }
  log(`gates: passed on the re-run, so the failure counts as flaky, not against the attempt (${names})`);
  noteFlaky(ctx, failed.map(flakyItem), "failed in the gates, passed on a re-run; the attempt did not touch the file", { repo: ctx.app.repo });
  return true;
}

// The tests of an issue that failed again on a re-run of the gates, kept across `resume` of the issue:
// state/gates-real/<app>-issue-<n>.json. A new build of the issue starts without them
const confirmedRealFile = (ctx) => join(STATE_DIR, "gates-real", `${ctx.app.name}-issue-${ctx.issue}.json`);

function loadConfirmedReal(ctx, { carryOver }) {
  if (typeof ctx.issue !== "number") return new Map();
  if (!carryOver) {
    rmSync(confirmedRealFile(ctx), { force: true });
    return new Map();
  }
  let text = "";
  try { text = readFileSync(confirmedRealFile(ctx), "utf8"); } catch { /* none yet */ }
  const map = parseConfirmedReal(text);
  if (map.size) log(`gates: from an earlier run, these tests failed again on a re-run, so they won't be re-run: ${[...map.keys()].join(", ")}`);
  return map;
}

function saveConfirmedReal(ctx) {
  if (typeof ctx.issue !== "number") return;
  try {
    mkdirSync(dirname(confirmedRealFile(ctx)), { recursive: true });
    writeFileSync(confirmedRealFile(ctx), serializeConfirmedReal(ctx.confirmedReal));
  } catch (e) {
    log(`gates: could not save the tests that failed on a re-run (${e.message.split("\n")[0]}). Carrying on`);
  }
}

// The judge's hints for the implementer, kept across `resume` of the issue: state/judge-hints/<app>-issue-<n>.json
// (bin/judge-hints.mjs). A new build of the issue starts without them
const hintLedgerFile = (ctx) => join(STATE_DIR, "judge-hints", `${ctx.app.name}-issue-${ctx.issue}.json`);

function loadHintLedger(ctx, { carryOver }) {
  if (typeof ctx.issue !== "number") return emptyLedger();
  if (!carryOver) {
    rmSync(hintLedgerFile(ctx), { force: true });
    return emptyLedger();
  }
  let text = "";
  try { text = readFileSync(hintLedgerFile(ctx), "utf8"); } catch { /* none yet */ }
  const ledger = parseHintLedger(text);
  const ids = Object.keys(ledger.ids);
  if (ids.length) log(`judge: from an earlier run, hints for ${ids.join(", ")}`);
  return ledger;
}

function saveHintLedger(ctx) {
  if (typeof ctx.issue !== "number") return;
  try {
    mkdirSync(dirname(hintLedgerFile(ctx)), { recursive: true });
    writeFileSync(hintLedgerFile(ctx), serializeHintLedger(ctx.hintLedger));
  } catch (e) {
    log(`judge: could not save the hints (${e.message.split("\n")[0]}). Carrying on`);
  }
}

// Every holdout run (scoring, the repeat check, the check against the unimplemented app, regress) holds a heavy slot
function runHoldout(ctx, opts = {}) {
  return withHeavySlot(ctx, ctx.issue === "regress" ? "regress" : "holdout", () => runHoldoutNow(ctx, opts));
}

// env: extra environment for the holdout container (regress: the ratio stop, see regress-stop.mjs)
function runHoldoutNow(ctx, { grep, args, label, env } = {}) {
  // A build's runs (an issue number) take scoreWorkers when nothing more specific was asked for (no args here and no
  // HOLDOUT_ARGS of the caller's own, like the check against the unimplemented app); regression runs pass regressWorkers
  if (args === undefined && ctx.extraEnv?.HOLDOUT_ARGS === undefined && typeof ctx.issue === "number") {
    args = scoreWorkersArg(ctx.app) || undefined;
  }
  // Stop Playwright a little before the container's limit, so a test that hangs still leaves a report
  // (the hung test shows up as timed out) instead of an empty one and a wasted retry
  const limit = holdoutMinutes(ctx);
  const globalTimeout = limit ? Math.max(limit - 3, Math.ceil(limit * 0.9)) * 60_000 : undefined;
  ctx = { ...ctx, extraEnv: { ...ctx.extraEnv, ...env, ...(grep ? { HOLDOUT_GREP: grep } : {}), ...(args ? { HOLDOUT_ARGS: args } : {}),
    ...(globalTimeout ? { HOLDOUT_GLOBAL_TIMEOUT: String(globalTimeout) } : {}) } };
  const report = join(ctx.reportDir, "report.json");
  const progress = join(ctx.reportDir, "progress.jsonl"); // written by reporter/progress-reporter.cjs
  for (let i = 1; i <= 2; i++) {
    setStatus({ stage: "holdout", reportDir: ctx.reportDir });
    log(`holdout: acceptance tests${label ? ` (${label})` : ""}`);
    rmSync(report, { force: true });
    rmSync(progress, { force: true });
    // Start the app and wait until it is healthy, then run the tests as a one-off container next to it.
    // `up --abort-on-container-exit` follows Docker's events for the whole run, and an older compose quits with
    // "No such container" when a container it looks up was removed meanwhile; with builds running in parallel,
    // their `run --rm` containers come and go all the time, so a long run was cut off part way with no report
    let appUp, res;
    try {
      appUp = compose(ctx, ["--profile", "holdout", "up", "-d", "--build", "--wait", "app"], { capture: true, timeoutMin: 20 });
      if (appUp.status === 0) {
        // --no-deps: the app is already up and healthy. Without it, `run` re-checks the app against its config, and when
        // another build's `up --build` re-tagged the shared image meanwhile, it recreates the app: install, build and
        // start all over again (a few minutes), seen on about 1 in 10 runs with builds in parallel
        res = compose(ctx, ["--profile", "holdout", "run", "--rm", "--no-deps", "-T", "holdout"], {
          capture: true, timeoutMin: holdoutMinutes(ctx), watch: [progress, report], keepUp: true,
        });
      }
    } finally {
      const logs = compose(ctx, ["--profile", "holdout", "logs", "--no-color", "--no-log-prefix", "app"], { capture: true });
      writeFileSync(join(ctx.reportDir, "app.log"), logs.stdout ?? "");
      // Keep what's needed to tell why a run produced no report: the test runner's own output, each container's exit
      // code and whether it was killed for memory, and compose's output. All of it is gone after down
      writeFileSync(join(ctx.reportDir, "holdout.log"), `${res?.stdout ?? ""}${res?.stderr ?? ""}`);
      const ps = compose(ctx, ["--profile", "holdout", "ps", "-a", "-q"], { capture: true });
      const ids = (ps.stdout ?? "").split("\n").filter(Boolean);
      const states = ids.length
        ? spawnLimited("docker", ["inspect", "--format", "{{.Name}} exit={{.State.ExitCode}} oom={{.State.OOMKilled}} error={{.State.Error}}", ...ids], { encoding: "utf8", timeout: 60_000 }).stdout ?? ""
        : "";
      const status = (r) => (r ? `exit ${r.status ?? "-"} signal ${r.signal ?? "-"} error ${r.error?.code ?? "-"}` : "not run");
      writeFileSync(join(ctx.reportDir, "compose.log"),
        `app (up --wait): ${status(appUp)}\ntests (run): ${status(res)}\n` +
        `containers:\n${states}\n--- app up stdout ---\n${appUp?.stdout ?? ""}\n--- app up stderr ---\n${appUp?.stderr ?? ""}`);
      compose(ctx, ["--profile", "holdout", "down"], { capture: true });
    }
    // When a run is cut off by the timeout, the redirect target report.json is left empty.
    // Don't hand an empty report to the AI as a test failure (HARNESS); treat it as a run that couldn't happen
    if (existsSync(report) && statSync(report).size > 0) {
      const summary = JSON.parse(sh("node", [join(ctx.holdout, "scripts", "summarize.mjs"), report]));
      // ctx.notFlaky: IDs whose results don't count (regress: tests of unmerged issues)
      noteFlaky(ctx, reportTests(report).filter((t) => t.status === "flaky" && !ctx.notFlaky?.has(t.id)), "passed only on retry");
      // Zero scenarios is not a "failure" (the AI can't fix it), but it's no evidence of passing either.
      // Stop the loop, but don't auto-merge; send it to a human instead (holdoutEmpty in finish)
      return { passed: summary.every((x) => x.status === "passed"), empty: summary.length === 0, summary };
    }
    const why = !res ? (stopped(appUp) ? `the app did not start: ${stopReason(appUp, 20)}` : "the app did not start (e.g. dependency install failed)")
      : stopped(res) ? stopReason(res, holdoutMinutes(ctx))
      : res.status === 97 ? "holdout dependency install failed"
      : `the test run ended without a report (exit ${res.status ?? res.signal})`;
    log(`Could not run the holdout: ${why} (infrastructure).${i === 1 ? " Retrying" : ""}`);
    if (i === 1) awaitDocker(res ?? appUp);
  }
  throw new InfraError(`Could not run the holdout twice. Logs: ${ctx.reportDir}/compose.log (exit codes, memory kills), holdout.log (test runner), app.log`);
}

function exceptionHits(ctx) {
  const base = `origin/${ctx.app.baseBranch}`;
  const numstat = sh("git", ["-C", ctx.workspace, "diff", "--numstat", `${base}...HEAD`])
    .split("\n").filter(Boolean)
    .map((l) => { const [add, del, file] = l.split("\t"); return { file, deletions: Number(del) || 0 }; });
  const match = (f, pat) => (pat.endsWith("/") ? f.startsWith(pat) : f === pat);
  return numstat
    .filter(({ file, deletions }) =>
      ctx.app.exceptions.some((p) => match(file, p)) ||
      (deletions > 0 && (ctx.app.contractDeletionPaths ?? []).some((p) => match(file, p))))
    .map((x) => x.file);
}

// List the tests in the holdout clone inside a container and return their IDs (never run AI-written code on the host)
function listHoldoutIds(ctx) {
  const res = compose(
    { ...ctx, workspace: ctx.holdout },
    ["--profile", "holdout-writer", "run", "--rm", "holdout-writer", "sh", "-c",
      "npm ci --silent && BASE_URL=http://localhost:8787 npx playwright test --list"],
    { capture: true, timeoutMin: minutes(ctx, "holdoutWriter"), watch: true },
  );
  if (res.status !== 0) throw new Error(`Could not list the holdout tests:\n${res.stdout}\n${res.stderr}`);
  return new Set([...res.stdout.matchAll(/› ([A-Z]+\d+) /g)].map((m) => m[1]));
}

function openPr(ctx, { draft, body, title = `blindforge: ${ctx.title}`, repo = ctx.app.repo, force = false }) {
  sh("git", ["-C", ctx.workspace, "push", "-q", "-u", ...(force ? ["--force"] : []), "origin", ctx.branch]);
  // Reuse the open PR for this branch (e.g. the draft that `resume` picked up) instead of failing on "already exists"
  const existing = JSON.parse(sh("gh", ["pr", "list", "-R", repo, "--head", ctx.branch, "--state", "open", "--json", "url,isDraft"]))[0];
  let url;
  if (existing) {
    url = existing.url;
    sh("gh", ["pr", "edit", url, "--title", title, "--body", body]);
    if (existing.isDraft && !draft) sh("gh", ["pr", "ready", url]);
    if (!existing.isDraft && draft) sh("gh", ["pr", "ready", url, "--undo"]);
  } else {
    const args = ["pr", "create", "-R", repo, "--base", ctx.app.baseBranch, "--head", ctx.branch,
      "--title", title, "--body", body];
    if (draft) args.push("--draft");
    url = sh("gh", args);
  }
  setStatus({ stage: "PR", pr: url });
  return url;
}

async function run(appName, issue) {
  const app = loadApp(appName);
  if (!process.env.CLAUDE_CODE_OAUTH_TOKEN && !process.env.ANTHROPIC_API_KEY) throw new Error("CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY is not set");

  const issueJson = JSON.parse(sh("gh", ["issue", "view", String(issue), "-R", app.repo, "--json", "title,body"]));
  const runId = runIdNow();
  const ctx = {
    app, issue, title: issueJson.title,
    project: `blindforge-${app.name}-${issue}`,
    branch: `blindforge/issue-${issue}`,
    workspace: join(ROOT, "work", app.name, `issue-${issue}`),
    reportRoot: join(ROOT, "reports", app.name, `issue-${issue}`, runId),
  };

  log(`issue #${issue}: ${ctx.title}`);
  // Close PRs left over from a previous run (failed drafts, etc.) and recreate the branch from scratch
  const previous = JSON.parse(sh("gh", ["pr", "list", "-R", app.repo, "--head", ctx.branch, "--state", "open", "--json", "number,url"]));
  for (const pr of previous) {
    sh("gh", ["pr", "close", String(pr.number), "-R", app.repo, "--delete-branch", "--comment",
      `${FACTORY_MARK}\n🏭 blindforge: implementing issue #${issue} again, so closing this PR.`]);
    log(`Closed the previous PR: ${pr.url}`);
  }
  cloneFresh(app.repo, ctx.workspace, { branch: ctx.branch });
  ctx.baseSha = sh("git", ["-C", ctx.workspace, "rev-parse", "HEAD"]);
  ctx.holdout = cloneFresh(app.holdoutRepo, join(ROOT, "work", app.name, `issue-${issue}-holdout`));

  // Don't start implementing without tests
  const target = withSpec(app, issue, ctx.workspace, issueJson.body);
  ctx.target = target;
  ctx.reportDir = ctx.reportRoot;
  mkdirSync(ctx.reportDir, { recursive: true });
  const listed = listHoldoutIds(ctx);
  const missing = target.ids.filter((id) => !listed.has(id));
  if (missing.length > 0) {
    throw new Error(`Acceptance criteria in ${target.file} with no holdout test: ${missing.join(", ")}. Run blindforge holdout first`);
  }
  log(`${target.file}: found tests for all ${target.ids.length} acceptance criteria`);

  const gateNote = target.gateIds.length
    ? `Of the spec's acceptance criteria, ${target.gateIds.join(", ")} are checked by the gates (lint / typecheck / unit tests / e2e), not by the acceptance tests. Read that section of the spec and also implement the lint rules or tests that satisfy it.`
    : "";
  const prompt = render("implement.md", { issue, title: issueJson.title, body: issueJson.body, specFile: target.file, gateNote, checkNote: checkNote(app, "implement"), appTestsNote: appTestsNote() });

  try {
    return await implementLoop(ctx, prompt);
  } catch (e) {
    if (e instanceof InfraError) {
      sh("gh", ["issue", "comment", String(issue), "-R", app.repo, "--body", [
        FACTORY_MARK,
        "🏭 blindforge: stopped on an infrastructure failure (network, Docker, etc.). This is not a problem with the AI's implementation; once things settle, run `blindforge build` again.",
        "",
        `> ${e.message}`,
      ].join("\n")]);
    }
    throw e;
  }
}

// ---- What the holdout runs, flaky tests, and the full regression run ----

// A Playwright --grep pattern for these acceptance-criteria IDs (test titles start with "<ID> "), optionally plus @golden.
// Playwright matches it against "<project> <file> <describe> <title> <tags>", so the ID is preceded by a space
const idGrep = (ids, { golden = false } = {}) =>
  [`(^| )(${[...new Set(ids)].join("|")}) `, ...(golden ? ["@golden"] : [])].join("|");

// The spec's text in a checkout, or "" when it isn't there
function specTextIn(dir, file) {
  const path = join(dir ?? "", file);
  return dir && existsSync(path) ? readFileSync(path, "utf8") : "";
}

// What a build scores: this spec's tests, tests of other specs the spec mentions (scoreReferenced, default on;
// the same IDs an "affected" regress adds), tests of other specs changed for this issue (the test owners ledger),
// plus the golden path. Or every test (holdoutScope: all).
// The full suite runs separately with `blindforge regress` (or before the merge, preMergeFullRegress)
function buildScope(ctx) {
  if (ctx.app.holdoutScope === "all") return { label: "all tests" };
  const on = scoreReferenced(ctx.app);
  const { ownIds, referencedIds, updatedIds, ids } = buildScopeIds({
    app: ctx.app,
    ownIds: ctx.target.ids,
    specText: on ? specTextIn(ctx.workspace, ctx.target.file) : "",
    knownIds: on && ctx.holdout && existsSync(ctx.holdout) ? holdoutTestIds(ctx.holdout) : new Set(),
    updatedIds: selfOwnedIds(ctx),
  });
  return {
    ids,
    grep: idGrep(ids, { golden: true }),
    label: scopeLabel({ file: ctx.target.file, ownIds, referencedIds, updatedIds }),
  };
}

// Tests in a Playwright JSON report, with their status ("expected", "unexpected", "flaky", "skipped")
function reportTests(reportFile) {
  let report;
  try { report = JSON.parse(readFileSync(reportFile, "utf8")); } catch { return []; }
  const out = [];
  const walk = (suite) => {
    for (const spec of suite.specs ?? []) {
      for (const t of spec.tests) out.push({ id: spec.title.split(/\s+/)[0], title: spec.title, file: spec.file, status: t.status, ok: spec.ok, error: failureExcerpt(t.results) });
    }
    for (const child of suite.suites ?? []) walk(child);
  };
  for (const suite of report.suites ?? []) walk(suite);
  return out;
}

// The flaky ledger: state/flaky.jsonl, one line per test that passed only on retry or failed when repeated.
// `blindforge status` shows it. A test that's been flaky twice gets an issue in the holdout repo (once)
const FLAKY_LEDGER = join(STATE_DIR, "flaky.jsonl");
// repo: where an issue goes for a test that keeps being flaky (the holdout repo, or the app repo for its own e2e tests)
function noteFlaky(ctx, items, how, { repo = ctx.app.holdoutRepo } = {}) {
  const seen = new Map(items.map((x) => [x.id, x]));
  if (seen.size === 0) return;
  mkdirSync(STATE_DIR, { recursive: true });
  const at = new Date().toISOString();
  const source = `${current?.command ?? "run"} ${ctx.app.name} ${ctx.issue === "regress" ? "main" : `#${ctx.issue}`}`;
  appendFileSync(FLAKY_LEDGER, [...seen.values()]
    .map((x) => `${JSON.stringify({ at, app: ctx.app.name, id: x.id, title: x.title, file: x.file, how, source })}\n`).join(""));
  log(`flaky: ${[...seen.keys()].join(", ")} (${how})`);

  const ledger = readFileSync(FLAKY_LEDGER, "utf8").split("\n").filter(Boolean)
    .map((l) => { try { return JSON.parse(l); } catch { return null; } })
    .filter((e) => e?.app === ctx.app.name);
  for (const x of seen.values()) {
    const count = ledger.filter((e) => e.id === x.id).length;
    if (count < 2) continue;
    const title = `flaky: ${x.title}`;
    try {
      const open = JSON.parse(sh("gh", ["issue", "list", "-R", repo, "--state", "open", "--search", `flaky ${x.id} in:title`, "--json", "title"]));
      if (open.some((i) => i.title === title || i.title.startsWith(`flaky: ${x.id} `))) continue;
      let body = [
        `blindforge has seen this test pass only on retry, or fail when repeated, ${count} times.`,
        "",
        `- File: \`${x.file ?? "?"}\``,
        `- Latest: ${how}, during \`${source}\``,
        "",
        "Fix the test so it waits for the state it checks: no fixed sleeps, no reads that don't wait, nothing measured mid-animation. If the app itself is racy, say so here, so it can be fixed in the app.",
        // What failed, so whoever fixes it starts from the evidence instead of digging through the reports
        ...(x.error ? ["", "Latest failure:", "", "```text", x.error.replace(/```/g, "ʼʼʼ"), "```"] : []),
        ...(ctx.reportDir ? ["", `Report: \`${ctx.reportDir}\` (report.json, test-results/ with error-context.md) on the machine that ran it`] : []),
      ].join("\n");
      // In the app repo the issue is something to build: name the spec, so `blindforge build` takes it as it is
      if (repo === ctx.app.repo) body = withSpecLine(body, guessSpec({ ...x, addedBy: addedByIssue(ctx.workspace, x.file) }, appSpecs(ctx.workspace)));
      sh("gh", ["issue", "create", "-R", repo, "--title", title, "--body", body]);
      log(`flaky: opened an issue in ${repo} for ${x.id}`);
    } catch (e) {
      log(`flaky: could not open an issue for ${x.id}: ${e.message.split("\n")[0]}`);
    }
  }
}

// The app's specs as [{ file, text }], for guessSpec
function appSpecs(appDir) {
  const dir = join(appDir ?? "", "specs");
  if (!appDir || !existsSync(dir)) return [];
  return readdirSync(dir).filter(isSpecFile).map((file) => ({ file, text: readFileSync(join(dir, file), "utf8") }));
}

// After a pass: run this spec's tests a few more times without retries. Returns the IDs that failed at least once
function confirmStable(ctx, excluded = new Map()) {
  const times = ctx.app.repeatCheck ?? 3;
  const ids = ctx.target.ids.filter((id) => !excluded.has(id));
  if (!times || !ids.length) return [];
  const rctx = { ...ctx, reportDir: `${ctx.reportDir}-repeat` };
  mkdirSync(rctx.reportDir, { recursive: true });
  runHoldout(rctx, { grep: idGrep(ids), args: `--retries=0 --repeat-each=${times}`, label: `this spec's tests ${times} more times, no retries` });
  const failing = reportTests(join(rctx.reportDir, "report.json")).filter((t) => t.status === "unexpected");
  noteFlaky(ctx, failing, `failed when repeated ${times} times`);
  return [...new Set(failing.map((t) => t.id))];
}

// What the test writer gets when its tests fail lint
const lintPrompt = (output) =>
  `The tests fail \`npm run lint\`. Its rules catch patterns that make tests flaky, and its type-check catches mistakes such as using a helper outside the test that defines it. Fix every problem below (wait for the state instead of sleeping, use web-first assertions such as \`expect(locator).toHaveText\` / \`toHaveAttribute\`). Don't disable rules. Then run \`npm run lint\` and \`npx playwright test --list\`.\n\n\`\`\`\n${output.slice(-6000)}\n\`\`\``;

// Every path where the writer changes tests outside the main holdout step (judge fixes, repairs, spec updates)
// must leave lint passing too, or the next spec's writer would inherit problems it didn't write. One extra round
function lintWriterChange(ctx, wctx, label) {
  const lint = lintHoldout(ctx);
  if (lint.ok) return true;
  log(`${label}: the test writer's change fails lint. Asking it to fix that`);
  writeFileSync(join(wctx.reportDir, "lint.log"), lint.output);
  runAgent(wctx, lintPrompt(lint.output), label, "holdout-writer");
  commitHoldout(ctx.holdout, `holdout: fix lint (issue #${ctx.issue})`);
  const again = lintHoldout(ctx);
  if (!again.ok) log(`${label}: lint still fails after one round. Merging anyway; the next holdout step will flag it`);
  return again.ok;
}

// The holdout repo's lint (if it has one): catches flaky patterns such as fixed sleeps when the tests are written
function lintHoldout(ctx) {
  const res = compose(
    { ...ctx, workspace: ctx.holdout },
    ["--profile", "holdout-writer", "run", "--rm", "holdout-writer", "sh", "-c", "npm ci --silent && npm run --if-present lint"],
    { capture: true, timeoutMin: minutes(ctx, "holdoutWriter"), watch: true },
  );
  return { ok: res.status === 0, output: `${res.stdout ?? ""}\n${res.stderr ?? ""}`.trim() };
}

// The holdout's static checks (bin/holdout-checks.mjs): `holdoutChecks`, else tsc when it has a tsconfig.json and its
// lint script. Run in the test writer's container with the same npm cache as lintHoldout
function holdoutChecks(ctx) {
  let pkg = null;
  try { pkg = JSON.parse(readFileSync(join(ctx.holdout, "package.json"), "utf8")); } catch { /* none or unreadable */ }
  return holdoutCheckCommands(ctx.app.holdoutChecks, { hasTsconfig: existsSync(join(ctx.holdout, "tsconfig.json")), pkg });
}

function runHoldoutChecks(ctx, commands) {
  const res = compose(
    { ...ctx, workspace: ctx.holdout },
    ["--profile", "holdout-writer", "run", "--rm", "holdout-writer", "sh", "-c", checkScript(commands)],
    { capture: true, timeoutMin: minutes(ctx, "holdoutWriter"), watch: true },
  );
  return { ok: res.status === 0, output: `${res.stdout ?? ""}\n${res.stderr ?? ""}`.trim() };
}

// After the put-back (guardOwnedTests): bring back the base's imports and one-line header declarations that the touched
// files still use (a restored test may use a name the branch's change stopped importing). Commits; true if anything changed
function restorePutBackImports(ctx, files) {
  const dir = ctx.holdout;
  const ref = `origin/${ctx.app.baseBranch}`;
  const fixed = [];
  for (const f of files) {
    const before = gitShow(dir, `${ref}:${f}`);
    if (before === null || !existsSync(join(dir, f))) continue;
    const r = unionImports(before, readFileSync(join(dir, f), "utf8"));
    if (!r.changed) continue;
    writeFileSync(join(dir, f), r.text);
    fixed.push(`${f} (${r.added.join(", ")})`);
  }
  if (!fixed.length) return false;
  sh("git", ["-C", dir, "add", "--", "tests"]);
  sh("git", ["-C", dir, "commit", "-q", "-m", "holdout: import what the put-back tests still use"]);
  log(`holdout: brought back imports the put-back tests use: ${fixed.join("; ")}`);
  return true;
}

// Before a holdout PR is opened: the holdout's static checks must pass. After a put-back, names it left undeclared are
// fixed from the base's imports first; then the test writer gets one round (the repair prompt with the errors).
// put: what guardOwnedTests returned. Returns { ok }; when not ok, the caller doesn't merge
function checkHoldoutBeforeMerge(ctx, wctx, put = { ids: [], files: [] }, label = "holdout") {
  const commands = holdoutChecks(ctx);
  if (!commands.length) return { ok: true };
  const rctx = { ...wctx, reportDir: join(wctx.reportDir, "static-checks") };
  return ensureHoldoutChecks({
    run: () => runHoldoutChecks(ctx, commands),
    fixImports: put.files.length ? () => restorePutBackImports(ctx, put.files) : null,
    repair: (output) => {
      mkdirSync(rctx.reportDir, { recursive: true });
      writeFileSync(join(rctx.reportDir, "checks.log"), output);
      runAgent(rctx, render("holdout-fix.md", { findings: staticChecksFindings(output), protectedNote: ownedNote(ctx) }), label, "holdout-writer");
      if (!commitHoldout(ctx.holdout, `holdout: fix static checks (${typeof ctx.issue === "number" ? `issue #${ctx.issue}` : ctx.issue})`)) {
        log(`${label}: the test writer changed nothing`);
        return false;
      }
      // The writer was told to leave other issues' tests alone; if it didn't, put them back (and their imports) again
      const again = guardOwnedTests(ctx);
      if (again.files.length) restorePutBackImports(ctx, again.files);
      return true;
    },
    log,
  });
}

// `blindforge regress <app>`: every hidden test against the base branch, outside of any build.
// Failures go into one issue on the app repo, listing only IDs and spec numbers (no test content).
// With affected ({ file, ids } of the merged spec; regressAfterMerge: "affected"), it runs only that spec's tests,
// tests of other specs the spec mentions, and @golden (see regress-scope.mjs)
// merged: the issue whose merge started this run (regressAfterMerge). GitHub may not have closed it yet, so its tests
// count even if it still shows as open
async function regress(appName, { affected, merged } = {}) {
  const app = loadApp(appName);
  // Builds running side by side can each start a regression run after their merge, so every run gets its own names
  const id = `regress-${process.pid}`;
  const ctx = {
    app, issue: "regress", title: "regression run",
    project: `blindforge-${app.name}-${id}`,
    workspace: join(ROOT, "work", app.name, id),
    reportRoot: join(ROOT, "reports", app.name, "regress", runIdNow()),
  };
  cloneFresh(app.repo, ctx.workspace);
  const sha = sh("git", ["-C", ctx.workspace, "rev-parse", "--short", "HEAD"]);
  ctx.holdout = cloneFresh(app.holdoutRepo, join(ROOT, "work", app.name, `${id}-holdout`));
  ctx.reportDir = ctx.reportRoot;
  mkdirSync(ctx.reportDir, { recursive: true });
  let scope = { label: "all tests" };
  if (affected) {
    const specText = specTextIn(ctx.workspace, affected.file);
    const known = holdoutTestIds(ctx.holdout);
    const { ownIds, referencedIds } = affectedIds({ ownIds: affected.ids, specText, knownIds: known });
    // Plus the tests of other specs changed for the merged issue (read before the ledger prunes its entries)
    const updated = testOwnersOn(app) && merged != null
      ? ownedBy(readOwners(app.name, { stateDir: STATE_DIR }), merged).filter((id) => known.has(id) && !ownIds.includes(id) && !referencedIds.includes(id))
      : [];
    const ids = [...ownIds, ...referencedIds, ...updated];
    scope = {
      grep: ids.length ? idGrep(ids, { golden: true }) : "@golden",
      label: `affected: ${scopeLabel({ file: affected.file, ownIds, referencedIds, updatedIds: updated })}`,
    };
  }
  // Tests of specs whose issue is still open (a build in progress merged them into the holdout; the implementation
  // isn't on the base branch yet) run, but are left out of the verdict, the issue and the flaky ledger
  const unmerged = skipUnmerged(app) ? openSpecIds(app, ctx.workspace, merged) : new Map();
  // Specs merged but not implemented yet: the triage judges against the behaviour before them (bin/regress-triage.mjs)
  ctx.unimplemented = openSpecList(app, ctx.workspace, merged);
  // Tests an earlier triage fix already changed to such a spec's behaviour become its issue's in the ledger
  noteTriageFixOwners(ctx);
  // Tests an open issue's build changed (bin/test-owners.mjs) expect that issue's behavior: left out the same way
  const owned = ownedExclusions(ctx, { merged });
  for (const line of skipLines(owned, { regressions: regressionIssues(app) })) log(`regress: ${line}`);
  for (const [id, issue] of owned) if (!unmerged.has(id)) unmerged.set(id, issue);
  ctx.notFlaky = new Set(unmerged.keys());
  // All of them are left out of the run itself (--grep-invert, bin/run-exclusion.mjs): run, they would only use up
  // --max-failures and time on failures that don't count. The split after the run stays as a safety net
  const exclusion = runExclusion(unmerged);
  const excludedLine = exclusionLine(exclusion);
  if (excludedLine) log(`regress: ${excludedLine}`);
  const workers = regressWorkersArg(app);
  // Stop early when something big broke (regressMaxFailures, regressMaxFailureRatio; bin/regress-stop.mjs).
  // Only here: the triage's re-run and a build's runs still run every test they select
  const failFast = failFastSettings(app);
  const args = joinArgs(workers, maxFailuresArg(failFast));
  const runName = affected ? "`blindforge regress`, affected tests only" : "`blindforge regress`, all tests";
  log(`regress: ${affected ? scope.label : "every hidden test"} against ${app.repo}@${sha}${args ? ` (${args})` : ""}`);
  try {
    const { summary: reported } = runHoldout(ctx, { ...scope, ...(args ? { args } : {}), env: { ...ratioEnv(failFast), ...exclusion.env } });
    // Tests Playwright never got to (stopped early, or the time limit) are "not run", not failing
    let report = null;
    try { report = JSON.parse(readFileSync(join(ctx.reportDir, "report.json"), "utf8")); } catch { /* summarize already said HARNESS */ }
    let ratioStop = null;
    try { ratioStop = summarizeProgress(readFileSync(join(ctx.reportDir, "progress.jsonl"), "utf8")).stop; } catch { /* no progress */ }
    const outcome = regressOutcome({ summary: reported, report, ratioStop });
    const all = outcome.summary;
    const split = splitUnmerged(all, unmerged);
    const summary = split.counted;
    const failing = summary.filter((x) => x.status !== "passed").map((x) => x.id);
    const notRun = outcome.notRun.filter((id) => !unmerged.has(id));
    const stop = outcome.stop && { ...outcome.stop, failed: failing.length, notRun: notRun.length, total: summary.length + notRun.length };
    if (stop) log(stopLine(stop));
    // A run that left tests out shows nothing about them, so it never counts as a pass
    if (!affected) noteFullRegress(app.name, { passed: failing.length === 0 && !notRun.length, shas: testedShas(ctx) });
    // Tests excluded from the run aren't in the report, so the note counts them from the exclusion (plus any the
    // post-filter still dropped)
    const skippedNote = unmergedNote(withExcluded(split, exclusion.ids, unmerged), { excluded: exclusion.ids.length > 0 });
    if (skippedNote) log(`regress: ${skippedNote}`);
    const tests = reportTests(join(ctx.reportDir, "report.json"));
    const specOf = (id) => tests.find((t) => t.id === id)?.file?.match(/(\d{3})-/)?.[1];

    const title = "regress: acceptance tests failing on main";
    const open = JSON.parse(sh("gh", ["issue", "list", "-R", app.repo, "--state", "open", "--search", `"${title}" in:title`, "--json", "number,title"]))
      .find((i) => i.title === title);
    if (failing.length === 0 && !notRun.length) {
      log(`regress: all ${summary.length} passed${affected ? " (affected tests only)" : ""}`);
      // Only a full run shows that everything passes, so an affected run leaves an open issue as it is
      if (open && !affected) sh("gh", ["issue", "close", String(open.number), "-R", app.repo, "--comment", `${FACTORY_MARK}\n✅ All acceptance tests pass on ${sha}.`]);
      return 0;
    }
    const body = [
      FACTORY_MARK,
      `❌ ${failing.length} of ${summary.length} acceptance tests ${stop ? "that ran " : ""}fail on \`${sha}\` (${runName}).`,
      ...(stop ? ["", `⏹ ${stopNote({ ...stop, settings: failFast })}`] : []),
      ...(affected ? ["", `Scope: ${scope.label}. Tests outside this scope were not run.`] : []),
      ...(skippedNote ? ["", `${skippedNote[0].toUpperCase()}${skippedNote.slice(1)} (their implementation isn't on \`${app.baseBranch}\` yet).`] : []),
      "",
      ...failing.map((id) => `- ${id}${specOf(id) ? ` (spec ${specOf(id)})` : ""}`),
      "",
      "Either a change broke these, or the tests are wrong. Check them against their specs.",
    ].join("\n");
    let issue = open?.number;
    if (open) sh("gh", ["issue", "comment", String(open.number), "-R", app.repo, "--body", body]);
    else issue = issueNumber(sh("gh", ["issue", "create", "-R", app.repo, "--title", title, "--body", body]));
    log(`regress: ${failing.length} failing${notRun.length ? ` (${notRun.length} not run)` : ""}: ${failing.join(", ")}`);

    // Ask the judge about the failures (regressTriage), then put what came of it into the issue's body
    let triage;
    try {
      triage = triageRegress(ctx, failing, { sha, tests, regressIssue: issue, workers, stop });
    } catch (e) {
      log(`regress triage: stopped: ${e.message.split("\n")[0]}`);
      triage = { skip: `the triage stopped (${e.message.split("\n")[0]})` };
    }
    if (!triage) return 1;
    const table = triageTable(triage.rows ?? [], { skip: triage.skip });
    if (issue && table) {
      try {
        sh("gh", ["issue", "edit", String(issue), "-R", app.repo, "--body", `${body}\n${table}`]);
      } catch (e) {
        log(`regress triage: could not update the regress issue: ${e.message.split("\n")[0]}`);
      }
    }
    if (triage.unresolved && triage.unresolved.length === 0 && notRun.length) {
      log(`regress: every failure was an outdated test that passes after the fix, or didn't repeat on a re-run, but ${notRun.length} tests did not run: run regress again`);
      return 1;
    }
    if (triage.unresolved && triage.unresolved.length === 0) {
      log("regress: every failure was an outdated test that passes after the fix, or didn't repeat on a re-run");
      if (!affected) noteFullRegress(app.name, { passed: true, shas: testedShas(ctx) });
      if (issue && !affected) {
        sh("gh", ["issue", "close", String(issue), "-R", app.repo, "--comment", `${FACTORY_MARK}\n✅ Every failure was an outdated test (fixed in the holdout) or didn't repeat on a re-run. They pass on ${sha}.`]);
      }
      return 0;
    }
    return 1;
  } finally {
    rmSync(ctx.workspace, { recursive: true, force: true });
    rmSync(ctx.holdout, { recursive: true, force: true });
  }
}

const issueNumber = (url) => Number(String(url).match(/\/issues\/(\d+)/)?.[1]) || null;

// The changes on the base branch the judge should suspect first: since the last full run that passed, or the latest
function recentChanges(ctx) {
  const { lastPassAt } = readRegressCount(ctx.app.name);
  const gitLog = (...range) => parseRecentLog(sh("git", ["-C", ctx.workspace, "log", "--first-parent", "--format=%x1e%h%x09%cI%x09%s", "--name-only", ...range]));
  try {
    const since = lastPassAt ? gitLog(`--since=${lastPassAt}`, "-n", "40") : [];
    return since.length ? { commits: since, since: lastPassAt } : { commits: gitLog("-n", "15") };
  } catch (e) {
    log(`regress triage: could not read the recent changes: ${e.message.split("\n")[0]}`);
    return { commits: [] };
  }
}

// The app and holdout commits a regression run tested (the holdout's HEAD: after a triage re-run, the fixed one), or null
function testedShas(ctx) {
  try {
    return {
      app: sh("git", ["-C", ctx.workspace, "rev-parse", "HEAD"]).trim(),
      holdout: sh("git", ["-C", ctx.holdout, "rev-parse", "HEAD"]).trim(),
    };
  } catch {
    return null;
  }
}

// The regress triage (bin/regress-triage.mjs): the judge looks at the failing IDs in batches, against the base branch
// and every spec. Outdated tests are fixed in the holdout and run again, regressions become app issues (one per cause),
// spec problems become spec PRs, the rest stays in the regress issue. Returns runTriage's outcome, { skip } when
// nothing was triaged, or null when triage is off.
// The judge and the test writer take no heavy slot; the re-run of the fixed tests takes one, like any holdout run
function triageRegress(ctx, failing, { sha, tests, regressIssue, workers, stop = null }) {
  const { app } = ctx;
  const settings = triageSettings(app);
  // A run stopped early (regressMaxFailures / the ratio) is triaged even a few over regressTriageMaxIds
  const decision = decideTriage(failing, settings, { stop });
  if (!settings.on) return null;
  if (decision.skip) {
    log(`regress triage: ${decision.skip}`);
    return { skip: decision.skip };
  }
  if (!process.env.CLAUDE_CODE_OAUTH_TOKEN && !process.env.ANTHROPIC_API_KEY) {
    const skip = "CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY is not set";
    log(`regress triage: ${skip}`);
    return { skip };
  }
  setStatus({ stage: "regress triage" });
  const specs = appSpecs(ctx.workspace);
  const specFiles = specs.map((s) => `specs/${s.file}`);
  const specOf = specsOf(decision.ids, tests, specs);
  const runId = basename(ctx.reportRoot);
  const base = app.baseBranch;
  // Specs merged but not implemented yet: the judge is told, and verdicts that rest on them are dropped (runTriage)
  const unimplemented = ctx.unimplemented ?? [];
  if (unimplemented.length) log(`regress triage: not in effect yet (issue open): ${unimplemented.map((s) => `${s.file} (#${s.issue})`).join(", ")}`);
  const note = [regressNote({ sha, base, ...recentChanges(ctx) }), unimplementedNote(unimplemented)].filter(Boolean).join("\n\n");
  const fetchHoldout = () => sh("git", ["-C", ctx.holdout, "fetch", "-q", "origin", base], { timeout: CLONE_TIMEOUT_MS });
  // The open regression issues and their causes: the judge reuses their words, and IDs of the same bug go to them
  const existing = regressionCauseList(app);
  return runTriage({
    ids: decision.ids, failing, specOf, log, unimplemented, existing, specFiles,
    issueContext: { sha, base, regressIssue, mark: FACTORY_MARK },
    judge: (batch, n, { causes = [] } = {}) => askJudge(ctx, batch.ids, {
      dirName: triageNames(runId, n).dir,
      specFile: batch.specs[0] ?? "specs/",
      history: `- regression run on ${base} at ${sha}: failed ${batch.ids.join(", ")}`,
      regressNote: [note, knownCausesNote(existing, causes)].filter(Boolean).join("\n\n"),
    }).verdict,
    // Each batch's fix starts from the holdout's base branch, which has the earlier batches' fixes merged
    // The writer also sweeps the suite for tests outdated by the same causes; those come back as { swept } and run again
    fixTests: (items, { batch, n, causes }) => {
      const names = triageNames(runId, n);
      fetchHoldout();
      return fixTestsFromJudge(ctx, items, join(ctx.reportRoot, names.dir), n, {
        branch: names.branch, from: `origin/${base}`, mustHave: items.map((x) => x.id), causes,
        about: batch.specs.join(", ") || "the specs", label: `regress ${sha}`, ref: `regress ${app.repo}@${sha}`,
        extraNote: unimplementedWriterNote(unimplemented),
      });
    },
    // Once more, with every fix merged, against the same base branch
    rerun: (ids) => {
      fetchHoldout();
      sh("git", ["-C", ctx.holdout, "checkout", "-q", "--detach", `origin/${base}`]);
      const rctx = { ...ctx, reportDir: join(ctx.reportRoot, "triage-rerun") };
      mkdirSync(rctx.reportDir, { recursive: true });
      return runHoldout(rctx, { grep: idGrep(ids), label: "the tests the judge's fix changed", ...(workers ? { args: workers } : {}) }).summary;
    },
    openIssue: ({ title, body, ids }) => {
      const open = JSON.parse(sh("gh", ["issue", "list", "-R", app.repo, "--state", "open", "--search", `"${title}" in:title`, "--json", "number,title"]))
        .find((i) => i.title === title);
      let n;
      if (open) {
        sh("gh", ["issue", "comment", String(open.number), "-R", app.repo, "--body", body]);
        n = open.number;
      } else {
        n = issueNumber(sh("gh", ["issue", "create", "-R", app.repo, "--title", title, "--body", body]));
      }
      // Its IDs become the issue's in the ledger at once, so the next regression run skips them
      if (n) noteRegressionOwners(app, [{ issue: n, ids }]);
      return n;
    },
    // An open regression issue with the same cause: its IDs are added in a comment (an `IDs:` line the reader picks up)
    commentIssue: ({ issue, body, ids }) => {
      sh("gh", ["issue", "comment", String(issue), "-R", app.repo, "--body", body]);
      noteRegressionOwners(app, [{ issue, ids }]);
      return issue;
    },
    proposeSpec: ({ items, verdict, n }) => proposeRegressSpecChange(ctx, items, verdict, {
      dir: join(ctx.reportRoot, triageNames(runId, n).dir), branch: triageNames(runId, n).specBranch, sha, specFiles, regressIssue,
    }),
  });
}

// A spec verdict in the regress triage: a PR with the judge's corrected spec, left for a human to merge. Returns its url, or null
function proposeRegressSpecChange(ctx, items, verdict, { dir, branch, sha, specFiles, regressIssue }) {
  const file = proposedSpecFile(verdict, specFiles);
  const proposed = join(dir, "spec.md");
  if (!file || !existsSync(proposed)) {
    log(`regress triage: spec problem in ${items.map((x) => x.id).join(", ")}, but the judge didn't propose a spec file${file ? "" : " (or named none it could correct)"}`);
    return null;
  }
  const sdir = join(ROOT, "work", ctx.app.name, `${basename(ctx.workspace)}-${basename(branch)}`);
  try {
    const sctx = { ...ctx, workspace: cloneFresh(ctx.app.repo, sdir, { branch }), branch };
    copyFileSync(proposed, join(sdir, file));
    sh("git", ["-C", sdir, "add", "--", file]);
    if (spawnSync("git", ["-C", sdir, "diff", "--cached", "--quiet"]).status === 0) return null;
    sh("git", ["-C", sdir, "commit", "-q", "-m", `spec: correct ${file} (judge, regress ${sha})`]);
    const url = openPr(sctx, {
      force: true, draft: false,
      title: `spec: correct ${file} (regress)`,
      body: [
        `⚖️ A regression run on \`${sha}\` found failing acceptance tests, and the judge traced them to the spec:`,
        "",
        ...items.map((x) => `- **${x.id}**: ${x.specProblem}`),
        "",
        `Review and merge this by hand.${regressIssue ? ` Found by the regression run in #${regressIssue}.` : ""}`,
      ].join("\n"),
    });
    setStatus({ pr: undefined });
    log(`regress triage: spec PR: ${url}`);
    return url;
  } finally {
    rmSync(sdir, { recursive: true, force: true });
  }
}

// Holdout IDs of the specs on the base branch whose issue (`issue: #<n>`) is still open: Map<id, issue>.
// One gh call per regress. If gh fails, nothing is skipped (every failure counts, as before)
function openSpecIds(app, workspace, merged) {
  const specs = appSpecs(workspace);
  const open = openIssues(app);
  if (!open) {
    log("regress: could not list open issues, so no test is skipped as unmerged");
    return new Map();
  }
  return unmergedIds({ specs, openIssues: open.filter((n) => String(n) !== String(merged)) });
}

// The specs on the base branch whose issue is still open (merged, not implemented): [{ file, num, issue }]. [] when gh
// fails (then nothing is marked, as before)
function openSpecList(app, workspace, merged) {
  const open = openIssues(app);
  if (!open) return [];
  return unimplementedSpecs({ specs: appSpecs(workspace), openIssues: open.filter((n) => String(n) !== String(merged)) });
}

// For a build's judge and test writer: the specs of other open issues (merged, not built into this branch), read once
// per run. This issue's own spec is never among them
function othersUnimplemented(ctx) {
  if (ctx.othersUnimplemented === undefined) {
    try { ctx.othersUnimplemented = openSpecList(ctx.app, ctx.workspace, ctx.issue); } catch { ctx.othersUnimplemented = []; }
  }
  return ctx.othersUnimplemented;
}

// The issue whose build added a file to the app repo, from the commit that added it (git log), or null
function addedByIssue(workspace, file) {
  if (!file) return null;
  try {
    return issueFromCommit(sh("git", ["-C", workspace, "log", "--diff-filter=A", "--format=%B", "--", file]));
  } catch {
    return null;
  }
}

// Tests a merged regress triage fix changed to the behaviour of a spec that isn't implemented yet (its finding or
// cause cites the spec): recorded in the test-owners ledger as that spec's issue's, so regression runs skip them until
// it merges, and its build scores them. Only IDs the ledger doesn't have yet. Best effort: one gh call
const TRIAGE_FIX_PRS = 50;
function noteTriageFixOwners(ctx) {
  const { app } = ctx;
  if (!testOwnersOn(app) || !ctx.unimplemented?.length) return;
  try {
    const prs = JSON.parse(sh("gh", ["pr", "list", "-R", app.holdoutRepo, "--state", "merged", "--limit", String(TRIAGE_FIX_PRS),
      "--search", '"fix tests flagged by the judge (regress" in:title', "--json", "number,title,body"]));
    const owners = readOwners(app.name, { stateDir: STATE_DIR });
    const found = [...triageFixOwners(prs, ctx.unimplemented)].filter(([id]) => !owners[id]);
    const per = new Map();
    for (const [id, issue] of found) per.set(issue, [...(per.get(issue) ?? []), id]);
    for (const [issue, ids] of per) {
      const recorded = recordOwners(app.name, issue, ids, { stateDir: STATE_DIR });
      if (recorded.length) log(`regress: ${recorded.length} test(s) a triage fix changed to the behaviour of unimplemented #${issue}'s spec, recorded as #${issue}'s until it merges: ${recorded.join(", ")}`);
    }
  } catch (e) {
    log(`regress: could not look for triage fixes to unimplemented specs: ${e.message.split("\n")[0]}`);
  }
}

// The app repo's open issue numbers, or null when gh fails. Cached for a few minutes, so a build that scores (and asks
// for its score key) many times makes one call; an issue that merges meanwhile is seen at most that late
const OPEN_ISSUES_TTL_MS = 5 * 60_000;
const openIssuesCache = new Map();
function openIssues(app) {
  const hit = openIssuesCache.get(app.repo);
  if (hit && Date.now() - hit.at < OPEN_ISSUES_TTL_MS) return hit.numbers;
  try {
    const numbers = JSON.parse(sh("gh", ["issue", "list", "-R", app.repo, "--state", "open", "--limit", "1000", "--json", "number"]))
      .map((i) => Number(i.number));
    openIssuesCache.set(app.repo, { at: Date.now(), numbers });
    return numbers;
  } catch (e) {
    log(`Could not list the open issues: ${e.message.split("\n")[0]}`);
    return null;
  }
}

// ---- Tests changed for an open issue (bin/test-owners.mjs) ----
// testOwners (default true): record which issue changed which hidden test, and keep other builds off those tests
const testOwnersOn = (app) => app?.testOwners !== false;

// Map<id, issue> of the tests changed for an open issue other than ctx.issue. Empty when off, or when gh fails
// (then nothing is skipped, as before). Entries of issues that are no longer open are pruned on the way
function ownedExclusions(ctx, { merged = null } = {}) {
  if (!testOwnersOn(ctx.app)) return new Map();
  syncKnownRegressions(ctx.app);
  const owners = readOwners(ctx.app.name, { stateDir: STATE_DIR });
  if (!Object.keys(owners).length) return new Map();
  const open = openIssues(ctx.app);
  if (!open) return new Map();
  try {
    pruneOwners(ctx.app.name, open, { stateDir: STATE_DIR });
  } catch { /* pruning is housekeeping */ }
  const out = excludedByOwners(owners, { self: typeof ctx.issue === "number" ? ctx.issue : null, openIssues: open, merged });
  // This issue's own spec's tests are always its own to score and change, even when another open issue also touched
  // them (a shared helper): they are what the build is about
  for (const id of ctx.target?.ids ?? []) out.delete(id);
  return out;
}

// ---- Known regressions (bin/test-owners.mjs) ----
// The open "regression on <base>: …" issues the triage filed, and their IDs (the body's `IDs:` line, plus any line
// like it people or later triages add, in the body or a comment), recorded in the ledger as each issue's: regression
// runs skip them instead of failing on the same known bugs every time, and `blindforge build <issue>` scores them.
// One gh call per few minutes (like openIssues); when it fails, nothing new is recorded
const knownRegressionsCache = new Map();
function syncKnownRegressions(app) {
  const hit = knownRegressionsCache.get(app.repo);
  if (hit && Date.now() - hit.at < OPEN_ISSUES_TTL_MS) return hit.issues;
  let found, list;
  try {
    list = JSON.parse(sh("gh", ["issue", "list", "-R", app.repo, "--state", "open", "--limit", "200",
      "--search", '"regression on" in:title', "--json", "number,title,body,comments"]));
    found = knownRegressions(list, { mark: FACTORY_MARK });
  } catch (e) {
    log(`Could not list the open regression issues: ${e.message.split("\n")[0]}`);
    knownRegressionsCache.set(app.repo, { at: Date.now(), issues: hit?.issues ?? new Set(), causes: hit?.causes ?? [] });
    return hit?.issues ?? new Set();
  }
  const issues = new Set(found.map((r) => r.issue));
  // Their causes too, so the regress triage adds IDs of the same bug to them instead of filing it again
  knownRegressionsCache.set(app.repo, { at: Date.now(), issues, causes: regressionCauses(list, { mark: FACTORY_MARK }) });
  noteRegressionOwners(app, found);
  return issues;
}

// The open regression issues' numbers as last read (for the log lines)
const regressionIssues = (app) => knownRegressionsCache.get(app.repo)?.issues ?? new Set();

// The open regression issues' causes ([{ issue, title, cause }], regressionCauses) as last read
function regressionCauseList(app) {
  syncKnownRegressions(app);
  return knownRegressionsCache.get(app.repo)?.causes ?? [];
}

// Record regressions ([{ issue, ids }]) in the ledger, keeping IDs another open issue owns. Best effort
function noteRegressionOwners(app, regressions) {
  if (!testOwnersOn(app) || !regressions.length) return;
  try {
    const added = recordRegressionOwners(app.name, regressions, { stateDir: STATE_DIR, openIssues: openIssues(app) });
    const per = new Map();
    for (const [id, issue] of added) per.set(issue, [...(per.get(issue) ?? []), id]);
    for (const [issue, ids] of per) log(`${ids.length} test(s) of known regression #${issue} recorded as #${issue}'s until it closes: ${ids.join(", ")}`);
    // A just-filed issue counts as open and as a regression right away, without waiting for the caches to expire
    const cache = knownRegressionsCache.get(app.repo);
    for (const { issue } of regressions) {
      if (cache) cache.issues.add(Number(issue));
      const open = openIssuesCache.get(app.repo);
      if (open && !open.numbers.includes(Number(issue))) open.numbers.push(Number(issue));
    }
  } catch (e) {
    log(`Could not record the known regressions: ${e.message.split("\n")[0]}`);
  }
}

// For the test writer's prompts
const ownedNote = (ctx) => protectedNote(ownedExclusions(ctx));

// IDs the ledger records as changed for this build's own issue: scored with the build (buildScope)
function selfOwnedIds(ctx) {
  if (!testOwnersOn(ctx.app) || typeof ctx.issue !== "number") return [];
  syncKnownRegressions(ctx.app);
  return ownedBy(readOwners(ctx.app.name, { stateDir: STATE_DIR }), ctx.issue);
}

// The writer's list of tests of other specs it updated (UPDATED_TESTS_FILE at the root of the holdout clone), read and
// removed. Tests another open issue changed are dropped: they aren't this issue's to change (guardOwnedTests)
function takeUpdatedTests(ctx, { ownIds = [] } = {}) {
  const file = join(ctx.holdout, UPDATED_TESTS_FILE);
  if (!existsSync(file)) return [];
  let text = "";
  try { text = readFileSync(file, "utf8"); } catch { /* unreadable: nothing listed */ }
  rmSync(file, { force: true });
  const excluded = ownedExclusions(ctx);
  const ids = parseUpdatedTests(text, { ownIds, knownIds: holdoutTestIds(ctx.holdout) });
  const dropped = ids.filter((id) => excluded.has(id));
  if (dropped.length) log(`holdout: the writer listed ${dropped.join(", ")} as updated, but another open issue changed them; not taking them`);
  const kept = ids.filter((id) => !excluded.has(id));
  if (kept.length) log(`holdout: the writer updated tests of other specs that depend on behaviour this spec changes: ${kept.join(", ")}`);
  return kept;
}

// A file at a revision ("<ref>:<path>"), exactly as stored (sh trims), or null when it isn't there
function gitShow(dir, spec) {
  const res = spawnSync("git", ["-C", dir, "show", spec], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return res.status === 0 ? res.stdout : null;
}

const TEST_SOURCE = /\.(?:[cm]?[jt]sx?)$/;

// IDs whose test code differs between ref and HEAD in the holdout clone (files under tests/), plus the tests that call
// a helper the change touched (a helper between two tests, or in a shared file such as tests/helpers/): those expect the
// new helper's behaviour too. Callers another open issue owns keep their owner
function holdoutChangedIds(ctx, ref) {
  const dir = ctx.holdout;
  const show = (spec) => gitShow(dir, spec) ?? "";
  const files = sh("git", ["-C", dir, "diff", "--name-only", "--no-renames", ref, "HEAD", "--", "tests"]).split("\n").filter(Boolean);
  const changes = files.filter((f) => TEST_SOURCE.test(f)).map((f) => ({ file: f, before: show(`${ref}:${f}`), after: show(`HEAD:${f}`) }));
  const direct = new Set(changes.flatMap((c) => changedTestIds(c.before, c.after)));
  try {
    const all = sh("git", ["-C", dir, "ls-tree", "-r", "--name-only", "HEAD", "--", "tests"]).split("\n").filter((f) => TEST_SOURCE.test(f));
    const { helpers, ids } = helperCallerIds(changes, all.map((f) => ({ file: f, source: show(`HEAD:${f}`) })));
    if (helpers.length) {
      const excluded = ownedExclusions(ctx);
      const kept = ids.filter((id) => !excluded.has(id));
      const who = typeof ctx.issue === "number" ? `#${ctx.issue}` : String(ctx.issue);
      log(`test owners: helper(s) changed: ${helpers.join(", ")} → ${kept.length} calling test(s) attributed to ${who}`);
      if (kept.length > HELPER_CALLERS_WARN) log(`test owners: ⚠️ ${kept.length} tests call the changed helper(s); attributing them all, but other builds won't score them until ${who} merges`);
      const taken = ids.filter((id) => excluded.has(id) && !direct.has(id));
      if (taken.length) log(`test owners: ${taken.join(", ")} also call them but are being changed for another open issue; leaving them with it`);
      for (const id of kept) direct.add(id);
    }
  } catch (e) {
    log(`test owners: could not look for the callers of changed helpers (${e.message.split("\n")[0]}). Carrying on`);
  }
  return [...direct];
}

// Before a holdout PR is opened: put the tests another open issue changed back to the base branch's version, so this
// change can't undo (or redo) that issue's change. The writer was told not to touch them; this catches it if it did.
// Runs after the base branch is merged in. Returns { ids: put back, files: the files it rewrote }
function guardOwnedTests(ctx) {
  const excluded = ownedExclusions(ctx);
  if (!excluded.size) return { ids: [], files: [] };
  const dir = ctx.holdout;
  const ref = `origin/${ctx.app.baseBranch}`;
  const show = (spec) => gitShow(dir, spec);
  const files = sh("git", ["-C", dir, "diff", "--name-only", "--no-renames", ref, "HEAD", "--", "tests"]).split("\n").filter(Boolean);
  const restored = [];
  const touched = [];
  for (const f of files) {
    const before = show(`${ref}:${f}`);
    const after = show(`HEAD:${f}`);
    if (before === null || after === null) continue;
    const r = restoreTests(before, after, [...excluded.keys()]);
    if (r.unrestorable.length) {
      log(`holdout: ⚠️ ${f}: this change adds or removes ${r.unrestorable.join(", ")}, tests being changed for another open issue (${r.unrestorable.map((id) => `#${excluded.get(id)}`).join(", ")}). Could not put them back`);
    }
    if (!r.restored.length) continue;
    writeFileSync(join(dir, f), r.text);
    restored.push(...r.restored);
    touched.push(f);
  }
  if (!restored.length) return { ids: [], files: [] };
  sh("git", ["-C", dir, "add", "--", "tests"]);
  sh("git", ["-C", dir, "commit", "-q", "-m", `holdout: keep tests changed for other open issues as they are (${typeof ctx.issue === "number" ? `issue #${ctx.issue}` : ctx.issue})`]);
  log(`holdout: ⚠️ put back ${restored.join(", ")}: they are being changed for ${[...new Set(restored.map((id) => `#${excluded.get(id)}`))].join(", ")}, not this issue's to change`);
  return { ids: restored, files: touched };
}

// After a holdout PR of an issue merged: record the IDs it changed as that issue's
function noteOwners(ctx, ids) {
  if (!testOwnersOn(ctx.app) || typeof ctx.issue !== "number" || !ids.length) return;
  try {
    const recorded = recordOwners(ctx.app.name, ctx.issue, ids, { stateDir: STATE_DIR });
    if (recorded.length) log(`holdout: ${recorded.length} test(s) recorded as changed for #${ctx.issue} until it merges: ${recorded.join(", ")}`);
  } catch (e) {
    log(`holdout: could not record the changed tests (${e.message.split("\n")[0]}). Carrying on`);
  }
}

// Gates, then the holdout. skipGates re-scores the same commit after only the tests changed.
// Every score leaves a record, so `resume` can reuse it when nothing that affects the score changed (bin/score-cache.mjs)
function score(ctx, opts) {
  const result = scoreNow(ctx, opts);
  recordScore(ctx, result);
  return result;
}

function scoreNow(ctx, { skipGates = false } = {}) {
  if (!skipGates && !runGatesRetryingUnrelated(ctx)) {
    return { gates: false, passed: false, empty: false, ids: [], failures: gatesFeedbackFromLog(readGatesLog(ctx), 10, { confirmedReal: ctx.confirmedReal }) };
  }
  // Tests another open issue changed (bin/test-owners.mjs) don't count: they expect that issue's behavior. They are
  // left out of the run itself (--grep-invert, bin/run-exclusion.mjs); the split below is the safety net
  const excluded = ownedExclusions(ctx);
  for (const line of skipLines(excluded, { regressions: regressionIssues(ctx.app) })) log(`holdout: ${line}`);
  const exclusion = runExclusion(excluded);
  const excludedLine = exclusionLine(exclusion);
  if (excludedLine) log(`holdout: ${excludedLine}`);
  const scope = buildScope(ctx);
  const run = runHoldout({ ...ctx, notFlaky: new Set(excluded.keys()) }, { ...scope, env: exclusion.env });
  const summary = splitExcluded(run.summary, excluded).counted;
  const empty = summary.length === 0;
  const passed = summary.every((x) => x.status === "passed");
  writeFileSync(join(ctx.reportDir, "holdout-result.json"), JSON.stringify(summary));
  const ids = summary.filter((x) => x.status !== "passed").map((x) => x.id);
  if (passed && !empty) {
    // Passing once isn't enough: repeat this spec's tests without retries to catch flaky tests and racy code
    const unstable = confirmStable(ctx, excluded);
    if (unstable.length > 0) {
      return { gates: true, passed: false, empty, intermittent: true, ids: unstable, failures: `Failed holdout scenarios when repeated (intermittent): ${unstable.join(", ")}` };
    }
    if (preMergeFullRegress(ctx.app)) {
      const full = preMergeFullRun(ctx, scope, excluded);
      if (full) return full;
    }
  }
  return { gates: true, passed, empty, ids, failures: `Failed holdout scenarios: ${ids.join(", ") || "(no result)"}` };
}

// preMergeFullRegress: the scored set passed, so run every hidden test against this branch once before the merge.
// The run writes into the attempt's report dir (over the scored run's report, which passed), so the judge reads it
// like any failing attempt: an older test that this spec makes outdated gets a test verdict (fixed for this issue,
// then scored with it), a real breakage goes back to the implementer. Tests other open issues changed and tests of
// specs whose issue is still open don't count, as in `blindforge regress`. Returns a failed result, or null when
// everything that counts passed
function preMergeFullRun(ctx, scope, excluded) {
  const unmerged = skipUnmerged(ctx.app) ? openSpecIds(ctx.app, ctx.workspace, ctx.issue) : new Map();
  const skip = new Map([...unmerged, ...excluded]);
  const workers = regressWorkersArg(ctx.app);
  const exclusion = runExclusion(skip);
  const excludedLine = exclusionLine(exclusion);
  if (excludedLine) log(`holdout: pre-merge full run: ${excludedLine}`);
  const run = runHoldout({ ...ctx, notFlaky: new Set(skip.keys()) }, {
    label: "every hidden test, before the merge (preMergeFullRegress)", ...(workers ? { args: workers } : {}), env: exclusion.env,
  });
  const { failing, outside } = preMergeFailures({ summary: run.summary, scopeIds: scope.ids ?? [], excluded: skip });
  writeFileSync(join(ctx.reportDir, "pre-merge-full.json"), JSON.stringify({ failing, outside, skipped: [...skip.keys()] }));
  if (!failing.length) {
    log(`holdout: pre-merge full run: every hidden test that counts passed (${run.summary.filter((x) => !skip.has(x.id)).length})`);
    return null;
  }
  log(`holdout: pre-merge full run: ${failing.length} failing${outside.length ? `, ${outside.length} outside this build's scored set (${outside.join(", ")})` : ""}`);
  return {
    gates: true, passed: false, empty: false, ids: failing,
    failures: `Failed hidden tests in the full run before the merge (the scored tests passed; these may belong to other specs): ${failing.join(", ")}`,
  };
}

// ---- Reusing a score on resume ----
// state/scores/<app>-issue-<n>.json: the last score of the issue, with what was scored (the key)
const scoreRecordFile = (ctx) => join(STATE_DIR, "scores", `${ctx.app.name}-issue-${ctx.issue}.json`);

// What a score of the workspace as it is now would depend on
function currentScoreKey(ctx, { requireClean = false } = {}) {
  let specHash = null;
  try { specHash = hashText(readFileSync(join(ctx.workspace, ctx.target.file), "utf8")); } catch { /* no spec: no key */ }
  return scoreKey({
    workspaceTree: gitTree(ctx.workspace, { requireClean }),
    baseCommit: ctx.baseSha,
    holdoutTree: gitTree(ctx.holdout),
    selection: {
      grep: buildScope(ctx).grep ?? "(all)", repeatCheck: ctx.app.repeatCheck ?? 3, excluded: [...ownedExclusions(ctx).keys()],
      ...(preMergeFullRegress(ctx.app) ? { preMergeFullRegress: true } : {}),
    },
    specHash,
  });
}

function recordScore(ctx, result) {
  if (typeof ctx.issue !== "number" || !reusableResult(result)) return;
  try {
    const key = currentScoreKey(ctx);
    if (!key) return;
    const head = (dir) => sh("git", ["-C", dir, "rev-parse", "HEAD"]);
    const record = makeRecord({ key, result, head: head(ctx.workspace), holdoutCommit: head(ctx.holdout), reportDir: ctx.reportDir });
    mkdirSync(dirname(scoreRecordFile(ctx)), { recursive: true });
    writeFileSync(scoreRecordFile(ctx), JSON.stringify(record, null, 2));
  } catch (e) {
    log(`Could not record the score (${e.message.split("\n")[0]}). Carrying on`);
  }
}

// The last score's result when the workspace, the hidden tests, the test selection and the spec are all as they
// were then; null otherwise (score as usual). Its reports are copied into ctx.reportDir, as if it had just run
function reuseScore(ctx) {
  let record = null;
  try { record = parseRecord(readFileSync(scoreRecordFile(ctx), "utf8")); } catch { /* none yet */ }
  const enabled = ctx.app.reuseScores !== false;
  const decision = decideReuse({ record, key: enabled && record ? currentScoreKey(ctx, { requireClean: true }) : null, enabled });
  if (!decision.reuse) {
    if (record && enabled) log(`Scoring again: ${decision.reason} since the score from ${record.at}`);
    return null;
  }
  // The judge and the feedback read the reports of the attempt, so they have to be there
  const from = record.reportDir;
  if (!from || !existsSync(from) || (record.result.gates && !existsSync(join(from, "report.json")))) {
    log(`Scoring again: the reports of the score from ${record.at} are gone`);
    return null;
  }
  cpSync(from, ctx.reportDir, { recursive: true });
  if (existsSync(`${from}-repeat`)) cpSync(`${from}-repeat`, `${ctx.reportDir}-repeat`, { recursive: true });
  writeFileSync(join(ctx.reportDir, "reused-score.json"), JSON.stringify({ from, at: record.at }, null, 2));
  return { record, result: { ...record.result, ids: [...record.result.ids] } };
}

// ---- Builds running side by side ----
// Builds of different issues of one app can run at the same time: each has its own compose project, clones and reports.
// What they share is the base branch. A build is scored on the base it cloned, so merges go one at a time under a
// per-app lock, and a build whose base moved meanwhile merges the new base and is scored again before it merges.
const heldLocks = new Set();
process.on("exit", () => { for (const f of heldLocks) rmSync(f, { force: true }); });

async function acquireMergeLock(ctx) {
  if (ctx.lock) return;
  mkdirSync(STATE_DIR, { recursive: true });
  const file = join(STATE_DIR, `${ctx.app.name}.merge.lock`);
  let announced = false;
  for (;;) {
    try {
      writeFileSync(file, JSON.stringify({ pid: process.pid, pidStartedAt: ownStartedAt(), issue: ctx.issue, at: new Date().toISOString() }), { flag: "wx" });
      ctx.lock = file;
      heldLocks.add(file);
      return;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
    }
    let holder = null;
    try {
      holder = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      // Just created and not written yet, or unreadable. Treat an unreadable lock older than a minute as abandoned
      try {
        if (Date.now() - statSync(file).mtimeMs > 60_000) rmSync(file, { force: true });
      } catch { /* already gone */ }
    }
    if (holder && !isSameProcessAlive(holder)) {
      rmSync(file, { force: true }); // its process is gone (or its pid now belongs to another process)
      continue;
    }
    if (!announced && holder) {
      log(`Waiting for issue #${holder.issue} to finish merging (merges go one at a time)`);
      setStatus({ stage: "waiting to merge" });
      announced = true;
    }
    await new Promise((r) => setTimeout(r, 15_000));
  }
}

function releaseMergeLock(ctx) {
  if (!ctx.lock) return;
  rmSync(ctx.lock, { force: true });
  heldLocks.delete(ctx.lock);
  ctx.lock = null;
}

// Take the merge lock. If the base branch moved since this build cloned it, merge it in, bring the holdout up to date
// (other builds may have merged tests), and score again — unless only syncIgnorePaths changed and the tests didn't.
// A conflict goes to the AI (resolveConflicts), as on resume. The lock is let go while it works, so other builds can
// merge meanwhile; then it is taken again, and a base that moved once more is merged too (bin/conflicts.mjs).
// Keeps the lock only when the build can go on to merge
async function syncWithBase(ctx) {
  await acquireMergeLock(ctx);
  const base = ctx.app.baseBranch;
  const git = (...a) => sh("git", ["-C", ctx.workspace, ...a], { timeout: CLONE_TIMEOUT_MS });
  const from = ctx.baseSha;
  const reportDir = ctx.reportDir;
  const merge = await mergeMovingBase(ctx.workspace, `origin/${base}`, {
    from,
    fetch: () => git("fetch", "-q", "origin", base),
    acquire: () => acquireMergeLock(ctx),
    release: () => releaseMergeLock(ctx),
    enabled: ctx.app.resolveConflicts !== false,
    exceptions: ctx.app.exceptions,
    log,
    resolve: ({ conflicted, round }) => {
      try {
        resolveConflicts(ctx, conflicted, join(reportDir, `resolve-conflicts${round > 1 ? `-${round}` : ""}`));
      } finally {
        ctx.reportDir = reportDir;
      }
    },
  });
  if (!merge.ok) return { ok: false, conflict: true };
  if (merge.head === from) return { ok: true };
  const head = merge.head;
  ctx.baseSha = head;
  const changed = git("diff", "--name-only", "--no-renames", from, head).split("\n").filter(Boolean);
  // Judge fixes are merged into the holdout's default branch as they happen, so nothing local is lost
  sh("git", ["-C", ctx.holdout, "fetch", "-q", "origin"], { timeout: CLONE_TIMEOUT_MS });
  // Compare trees, not commits: a judge fix squash-merged from this clone leaves the tests as they were scored
  const holdoutMoved = sh("git", ["-C", ctx.holdout, "rev-parse", "HEAD^{tree}"]) !== sh("git", ["-C", ctx.holdout, "rev-parse", "origin/HEAD^{tree}"]);
  sh("git", ["-C", ctx.holdout, "checkout", "-q", "--detach", "origin/HEAD"]);

  // Only specs, docs and the like changed (syncIgnorePaths): the merge keeps the PR mergeable, scoring again adds nothing
  const decision = decideRescore({ changed, ignorePaths: ctx.app.syncIgnorePaths, holdoutMoved });
  if (!decision.rescore) {
    const shown = decision.ignored.slice(0, 5).join(", ") + (decision.ignored.length > 5 ? `, … (${decision.ignored.length} files)` : "");
    log(`${base} moved (only ignored paths: ${shown || "no file changes"}); not scoring again`);
    return { ok: true };
  }
  log(`Scoring again after merging the new ${base} (${decision.reason}${decision.relevant.length ? `: ${decision.relevant.slice(0, 5).join(", ")}${decision.relevant.length > 5 ? ", …" : ""}` : ""})`);

  ctx.reportDir = join(ctx.reportDir, "after-base-merge");
  mkdirSync(ctx.reportDir, { recursive: true });
  const result = score(ctx);
  if (result.passed) return { ok: true, result };
  log(`Failing after merging the new ${base} — ${result.failures}`);
  releaseMergeLock(ctx);
  return { ok: false, result };
}

// Before an attempt or a scoring run (`when`: "attempt 3", "scoring attempt 3", "re-scoring attempt 3"): fetch the base
// branch and, if it moved since this branch last merged it (ctx.baseSha), merge it in, as a person would before
// carrying on. Otherwise an issue that merged meanwhile has its tests released (no longer owned by an open issue,
// bin/test-owners.mjs) and scored here against code without its implementation. A conflict goes to the AI
// (resolveConflicts), as on resume. No merge lock: this changes only the build's own branch. The hidden tests are
// brought up to date too, as after any base merge. If the merge can't be done, the attempt goes on on the old base
// (the merge before the PR tries again). Returns true when a newer base was merged (then the gates have to run again)
async function mergeBaseBefore(ctx, when) {
  const base = ctx.app.baseBranch;
  const ref = `origin/${base}`;
  const git = (...a) => sh("git", ["-C", ctx.workspace, ...a], { timeout: CLONE_TIMEOUT_MS });
  const fetch = () => git("fetch", "-q", "origin", base);
  let current = null;
  try {
    fetch();
    current = git("rev-parse", ref);
  } catch (e) {
    log(`Could not fetch ${base} before ${when} (${String(e.message).split("\n")[0]}); carrying on with the base merged last`);
    return false;
  }
  if (!decideBaseMerge({ merged: ctx.baseSha, current }).merge) return false;
  const from = ctx.baseSha;
  const reportDir = ctx.reportDir;
  let merge;
  try {
    merge = await mergeMovingBase(ctx.workspace, ref, {
      from,
      fetch,
      enabled: ctx.app.resolveConflicts !== false,
      exceptions: ctx.app.exceptions,
      log,
      movedLine: (a, b) => baseMovedLine(ref, a, b, when),
      resolve: ({ conflicted, round }) => {
        try {
          resolveConflicts(ctx, conflicted, join(reportDir, `resolve-conflicts-before-merge${round > 1 ? `-${round}` : ""}`));
        } finally {
          ctx.reportDir = reportDir;
        }
      },
    });
  } catch (e) {
    if (e instanceof InfraError) throw e;
    log(`Could not merge the new ${base} before ${when} (${String(e.message).split("\n")[0]}); carrying on on ${String(from).slice(0, 7)}`);
    return false;
  }
  if (!merge.ok) log(`Carrying on with ${when} on ${String(merge.head).slice(0, 7)}; the merge before the PR tries ${base} again`);
  if (merge.head === from) return false;
  ctx.baseSha = merge.head;
  sh("git", ["-C", ctx.holdout, "fetch", "-q", "origin"], { timeout: CLONE_TIMEOUT_MS });
  sh("git", ["-C", ctx.holdout, "checkout", "-q", "--detach", "origin/HEAD"]);
  return true;
}

// The implementation passed on the base it started from: merge in a moved base, then finish (merge) or keep fixing
async function passedOn(ctx, result) {
  const synced = await syncWithBase(ctx);
  if (synced.conflict) {
    const url = openPr(ctx, {
      force: true,
      draft: true,
      body: `🔀 Passed the gates and the holdout, but ${ctx.app.baseBranch} changed meanwhile (another build merged) and conflicts with this branch${ctx.app.resolveConflicts === false ? "" : " (the AI could not resolve it)"}. Run \`blindforge resume ${ctx.app.name} ${ctx.issue}\` to have the AI resolve the conflict and continue, \`blindforge build ${ctx.app.name} ${ctx.issue}\` again to start from the new ${ctx.app.baseBranch}, or resolve the conflict by hand.\n\nCloses #${ctx.issue}`,
    });
    log(`Conflicts with the new ${ctx.app.baseBranch}. Draft PR: ${url}`);
    return { done: true, code: 1 };
  }
  if (synced.ok) return { done: true, code: await finish(ctx, true, "", { holdoutEmpty: (synced.result ?? result).empty }) };
  return { done: false, result: synced.result };
}

async function implementLoop(ctx, firstPrompt, { scoreFirst = false } = {}) {
  const { app } = ctx;
  let prompt = firstPrompt;
  let failures = "";
  const history = []; // { attempt, gates, ids } per attempt, for the judge
  const judgeCalls = []; // { attempt, ids, from, gatesBroke, implementation } per judge call in this run
  const settings = judgeSettings(app);
  const extraAttempts = extraAttemptsSetting(app);
  let limit = app.maxAttempts; // grows by one each time a still-improving run gets another attempt (bin/extend-attempts.mjs)
  let attempt = 0;
  // Tests that failed again on a re-run of the gates: kept for the rest of the run, and across `resume`
  ctx.confirmedReal = loadConfirmedReal(ctx, { carryOver: scoreFirst });
  // The judge's hints, per ID: every fix prompt carries the latest one of each ID still failing (also after `resume`)
  ctx.hintLedger = loadHintLedger(ctx, { carryOver: scoreFirst });
  // The app tests the AI updated to the spec, for the PR body (also after \`resume\`)
  ctx.updatedAppTests = loadUpdatedAppTests(ctx, { carryOver: scoreFirst });
  for (attempt = 1; attempt <= limit; attempt++) {
    ctx.attempt = attempt;
    ctx.reportDir = join(ctx.reportRoot, `attempt-${attempt}`);
    mkdirSync(ctx.reportDir, { recursive: true });

    // The latest base first, so this attempt (and its score) is on top of what merged meanwhile
    await mergeBaseBefore(ctx, `attempt ${attempt}`);

    let result = null;
    if (scoreFirst && attempt === 1) {
      const reused = reuseScore(ctx);
      if (reused) {
        result = reused.result;
        log(`attempt ${attempt}: reusing the score from ${reused.record.at} (nothing changed since): ${describeResult(result)}`);
      } else {
        log(`attempt ${attempt}: scoring the existing implementation`);
      }
    } else {
      recordAgentE2e(runAgent(ctx, prompt, attempt), ctx.app);
      readUpdatedAppTests(ctx);
      commitWorkspace(ctx, attempt);
      warnUnjustifiedTestChanges(ctx);
      // The AI may have worked for an hour: merge what landed meanwhile before scoring it
      await mergeBaseBefore(ctx, `scoring attempt ${attempt}`);
    }

    result ??= score(ctx);
    // Passed, then failed only once the base branch that moved meanwhile was merged in: the merge (often a conflict
    // resolution) broke it, not the attempt's own work
    let brokenByBaseMerge = false;
    if (result.passed) {
      log(result.empty ? `attempt ${attempt}: gates passed. The holdout has 0 scenarios` : `attempt ${attempt}: passed`);
      const next = await passedOn(ctx, result);
      if (next.done) return next.code;
      result = next.result;
      brokenByBaseMerge = true;
    }
    failures = brokenByBaseMerge
      ? `This attempt passed, then failed after merging the new ${app.baseBranch ?? "main"} (another issue merged meanwhile; the merge, or its conflict resolution, broke something). Keep both this issue's change and what the other issue added. ${result.failures}`
      : result.failures;
    log(`attempt ${attempt}: failed — ${result.failures}`);
    history.push({ attempt, gates: result.gates, ids: result.ids, intermittent: result.intermittent === true, reportDir: ctx.reportDir, brokenByBaseMerge });

    // Holdout failures: ask the judge whether the test, the implementation or the spec is wrong, up to judgeMaxCalls
    // times per run. By default right after the first failing attempt (judgeAfter), and also when acceptance tests
    // failed and then the gates failed twice in a row. Not again about failures it already blamed on the
    // implementation until they kept failing (bin/judge-trigger.mjs). Also after the last attempt: a test or spec
    // verdict can still unblock the run there
    // A resumed draft already failed repeatedly before, so its first re-score counts as a repeat
    const resumedRepeat = scoreFirst && attempt === 1 && result.gates;
    const decision = decideJudge(history, { ...settings, resumedRepeat });
    const allowed = allowJudgeCall(decision, { ...settings, calls: judgeCalls, attempt });
    const skipped = decision.skipped ?? allowed.skipped;
    if (skipped) log(`judge: not asking after attempt ${attempt}: ${skipped}`);
    if (allowed.ask) {
      const call = { attempt, ids: decision.ids, from: decision.from, gatesBroke: decision.gatesBroke, implementation: [] };
      judgeCalls.push(call);
      const judgeFrom = decision.gatesBroke
        ? { reportDir: history[decision.from].reportDir, gatesLog: join(ctx.reportDir, "gates.log") }
        : { reportDir: ctx.reportDir };
      const outcome = adjudicate(ctx, decision.ids, history, {
        ...judgeFrom, why: decision.why, n: judgeCalls.length, judgeEscalateAfter: settings.judgeEscalateAfter,
      });
      call.implementation = outcome.implementation ?? [];
      if (outcome.stop) return outcome.code;
      if (outcome.rescore) {
        ctx.reportDir = join(ctx.reportRoot, `attempt-${attempt}-rescore`);
        mkdirSync(ctx.reportDir, { recursive: true });
        // A newer base merged in changes the code too: then the gates run again, and a test that newly fails can't be
        // blamed on the test fix alone
        const merged = await mergeBaseBefore(ctx, `re-scoring attempt ${attempt}`);
        log(`attempt ${attempt}: re-scoring the same implementation with the corrected tests${merged ? ` on the new ${app.baseBranch}` : ""}`);
        const before = new Set(result.ids);
        result = score(ctx, { skipGates: !merged });
        // Only the tests changed, so a test that passed before and fails now was broken by the test fix.
        // That goes back to the test writer, never to the implementer (who could never fix it)
        let broken = merged ? [] : result.ids.filter((id) => id !== "HARNESS" && !before.has(id));
        // Up to judgeRepairRounds repairs while tests the fix broke still fail: handing them to the implementer instead
        // costs a whole attempt that can't help (seen: a 14-minute attempt on two tests the first repair didn't fix)
        const rounds = repairRounds(app);
        for (let round = 1; round <= rounds && broken.length > 0; round++) {
          if (!repairTestRegression(ctx, broken, judgeCalls.length, round)) break;
          ctx.reportDir = join(ctx.reportRoot, `attempt-${attempt}-rescore-${round + 1}`);
          mkdirSync(ctx.reportDir, { recursive: true });
          const mergedAgain = await mergeBaseBefore(ctx, `re-scoring attempt ${attempt}`);
          log(`attempt ${attempt}: re-scoring again after repairing the tests${round > 1 ? ` (repair ${round})` : ""}`);
          result = score(ctx, { skipGates: !mergedAgain });
          if (mergedAgain) break;
          const still = new Set(result.ids);
          broken = broken.filter((id) => still.has(id));
        }
        if (result.passed) {
          log(`attempt ${attempt}: passed with the corrected tests`);
          const next = await passedOn(ctx, result);
          if (next.done) return next.code;
          result = next.result;
        }
        failures = result.failures;
        log(`attempt ${attempt}: still failing — ${failures}`);
        // With the re-score's report, which a later judge call may read
        history[history.length - 1] = {
          attempt, gates: true, ids: result.ids, intermittent: result.intermittent === true, reportDir: ctx.reportDir, testFixed: outcome.tests ?? [],
        };
      }
    }
    const hints = renderHints(latestHints(ctx.hintLedger, stillFailing(history)));
    if (attempt === limit) {
      const ext = decideExtension(history, { attempt, maxAttempts: app.maxAttempts, extraAttempts });
      if (ext.extend) {
        limit++;
        log(`attempt ${attempt}: still improving (${ext.reason}); allowing one more attempt (${attempt + 1} of max ${app.maxAttempts + extraAttempts})`);
      } else if (ext.reason) {
        log(`attempt ${attempt}: not extending: ${ext.reason}`);
      }
    }
    // The gates feedback already carries the note when app tests failed again on a re-run
    const testsNote = String(failures).includes(appTestsNote()) ? "" : appTestsNote();
    prompt = render("fix.md", { failures, hints, specFile: ctx.target.file, checkNote: checkNote(app, "fix"), appTestsNote: testsNote });
  }
  return finish(ctx, false, failures, { attempts: attempt - 1 });
}

// Stage only tests/ and scenarios/ in the holdout clone and commit. Anything else the writer touched is discarded
function commitHoldout(dir, message) {
  const git = (...a) => sh("git", ["-C", dir, ...a]);
  git("reset", "-q", "--", ".");
  git("add", "-A", "--", "tests", "scenarios");
  git("checkout", "-q", "--", ".");
  const staged = spawnSync("git", ["-C", dir, "diff", "--cached", "--quiet"]).status !== 0;
  if (staged) git("commit", "-q", "-m", message);
  return staged;
}

// What the AI is told when the holdout's base branch conflicts with blindforge's own holdout PR (added to resolve-conflicts.md)
const HOLDOUT_CONFLICT_NOTE = [
  "**This merge is in the holdout repo (the acceptance tests and scenarios), not in the app.** The branch being merged into is a test change blindforge just made (new tests, or tests fixed against the spec); the base branch has other test changes, often a human's. Both sides are test corrections, so these rules replace the ones above where they differ:",
  "",
  "- Keep the intent of both sides.",
  "- Where both sides changed the same assertion, step or scenario row, read the current spec under `/app/specs/` (read-only) and keep the change that matches the spec's text as it is now.",
  "- If the spec doesn't settle it, keep the branch's change: it is the newer correction.",
  "- Don't rename tests or IDs: each test's title starts with its acceptance criteria ID.",
  "",
].join("\n");

// Merge the holdout's base branch into the holdout clone's PR branch. A conflict goes to the AI in the test writer's
// container (it sees the app's specs, not the source), then lint, as after any change of the writer's.
// Throws HoldoutConflict naming the files if it can't be resolved
function syncHoldout(ctx, wctx) {
  const base = ctx.app.baseBranch;
  const rctx = { ...wctx, reportDir: join(wctx.reportDir, "resolve-conflicts") };
  return syncHoldoutBranch(ctx.holdout, `origin/${base}`, {
    branch: wctx.branch,
    fetch: () => sh("git", ["-C", ctx.holdout, "fetch", "-q", "origin", base], { timeout: CLONE_TIMEOUT_MS }),
    log,
    resolve: ({ conflicted }) => {
      mkdirSync(rctx.reportDir, { recursive: true });
      runAgent(rctx, render("resolve-conflicts.md", {
        base: `origin/${base}`, branch: wctx.branch, files: conflicted.map((f) => `- \`${f}\``).join("\n"), note: HOLDOUT_CONFLICT_NOTE,
      }), "conflicts", "holdout-writer");
    },
    check: () => {
      const lctx = { ...rctx, reportDir: join(rctx.reportDir, "lint") };
      mkdirSync(lctx.reportDir, { recursive: true });
      lintWriterChange(ctx, lctx, "holdout conflicts");
    },
  });
}

// Merge the holdout PR at url. Before that the base branch is merged into it (syncHoldout, then push); if GitHub still
// says it conflicts (the base moved again), do that once more and retry
function landHoldoutPr(ctx, wctx, url) {
  mergeHoldoutPr({
    merge: () => mergePr(url, { stopOnConflict: true }),
    sync: () => {
      syncHoldout(ctx, wctx);
      sh("git", ["-C", ctx.holdout, "push", "-q", "--force", "origin", `HEAD:refs/heads/${wctx.branch}`]);
    },
    log,
  });
}

// Push the holdout clone's current branch as a PR to the holdout repo and merge it
// Tests another open issue changed are put back first (guardOwnedTests); if nothing is left, no PR (returns null).
// The IDs the merged change touched are recorded as this issue's (noteOwners)
// The holdout's static checks must pass first (checkHoldoutBeforeMerge); if they don't, nothing is merged (returns null)
// and the clone goes back to `start` (the commit before the change), so later runs don't use the unmerged tests
function mergeHoldoutBranch(ctx, wctx, title, body, { extraIds = [], start = null } = {}) {
  syncHoldout(ctx, wctx);
  const put = guardOwnedTests(ctx);
  const ref = `origin/${ctx.app.baseBranch}`;
  const unchanged = () => spawnSync("git", ["-C", ctx.holdout, "diff", "--quiet", ref, "HEAD", "--", "tests", "scenarios"]).status === 0;
  if (unchanged()) {
    log("holdout: nothing left to merge");
    return null;
  }
  if (!checkHoldoutBeforeMerge(ctx, wctx, put).ok) {
    if (start) sh("git", ["-C", ctx.holdout, "reset", "-q", "--hard", start]);
    return null;
  }
  if (unchanged()) {
    log("holdout: nothing left to merge");
    return null;
  }
  const changed = holdoutChangedIds(ctx, ref);
  const url = openPr(wctx, { draft: false, force: true, repo: ctx.app.holdoutRepo, title, body });
  landHoldoutPr(ctx, wctx, url);
  log(`Merged the holdout: ${url}`);
  setStatus({ pr: undefined });
  noteOwners(ctx, [...new Set([...changed, ...extraIds])]);
  return url;
}

// One judge call in its own fresh dir under the run's reports: copies the attempt's report (and the failures' attachments),
// writes history.md, runs the judge and reads verdict.json. Returns { dir, verdict } (verdict null if unreadable).
// Shared by a build's judge (adjudicate) and the regress triage
function askJudge(ctx, ids, { reportDir = ctx.reportDir, dirName, specFile, history = "", gatesLog, gatesNote = "", priorHints = "", escalation = "", regressNote = "" }) {
  const dir = join(ctx.reportRoot, dirName);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  copyFileSync(join(reportDir, "report.json"), join(dir, "report.json"));
  if (gatesLog && existsSync(gatesLog)) copyFileSync(gatesLog, join(dir, "gates.log"));
  const attachments = copyFailureAttachments(reportDir, dir, ids);
  writeFileSync(join(dir, "history.md"), history);
  const jctx = { ...ctx, reportDir: dir };
  runAgent(jctx, render("judge.md", { specFile, ids: ids.map((id) => `- ${id}`).join("\n"), gatesNote, priorHints,
    escalation, attachments: attachmentsNote(attachments), regressNote, protectedNote: ownedNote(ctx),
  }), "judge", "judge");
  let verdict = null;
  try { verdict = JSON.parse(readFileSync(join(dir, "verdict.json"), "utf8")); } catch { /* none, or unreadable */ }
  return { dir, verdict };
}

// The judge: the only role that sees both the implementation and the hidden tests.
// It decides test / implementation / spec / unsure per ID. blindforge passes on only spec-grounded messages:
// test findings to the test writer, implementation findings to the implementer, spec problems to a human (spec PR).
// n: the judge call's number in this run. Each call works in its own fresh dir (judgeCallNames)
function adjudicate(ctx, ids, history, { reportDir = ctx.reportDir, gatesLog, why = "failed", n = 1, judgeEscalateAfter } = {}) {
  const ledger = ctx.hintLedger ?? emptyLedger();
  // IDs it kept blaming on the implementation that still fail: make it re-examine the test's procedure first
  const escalated = escalatedIds(ids, implementationCounts(ledger), { judgeEscalateAfter });
  if (escalated.length) {
    log(`judge: ${escalated.map((e) => `${e.id} (${e.times}×)`).join(", ")} already judged as implementation and still failing. Asking it to re-examine the test's procedure first`);
  }
  log(`judge: ${ids.join(", ")} ${why}. Asking the judge whether the test, the implementation or the spec is wrong`);
  // Specs of other open issues are merged but not built into this branch. With builds side by side, the judge took
  // them as in effect and "fixed" this issue's tests to their behaviour, which this branch can't have (seen: four
  // tests rewritten to another open issue's delete rule, failing again on the next attempt). Same note as the regress triage
  const unimplemented = othersUnimplemented(ctx);
  const { dir, verdict } = askJudge(ctx, ids, {
    regressNote: unimplementedNote(unimplemented),
    reportDir, dirName: judgeCallNames(ctx.issue, n).dir, specFile: ctx.target.file,
    history: history.map((h) => `- attempt ${h.attempt}: ${h.gates ? `failed ${h.ids.join(", ") || "(none)"}` : "gates failed"}`).join("\n"),
    // When the gates broke after these tests failed, show the judge the latest gates log too
    gatesLog,
    gatesNote: gatesLog
      ? "These tests failed, and the implementation attempts after that failed the gates (lint / typecheck / unit / e2e) instead. `/out/gates.log` is the latest gates output. The implementer may have bent the code toward a wrong test or spec and broken an existing check, so weigh the spec against the existing specs and checks."
      : "",
    priorHints: priorHintsNote(ledger, ids),
    escalation: escalationNote(escalated),
  });
  if (!verdict) {
    log("judge: no readable verdict.json. Continuing without it");
    return {};
  }
  const pick = (v) => (verdict.ids ?? []).filter((x) => x.verdict === v && ids.includes(x.id));
  const tests = pick("test"), impls = pick("implementation"), specs = pick("spec");
  let unsure = pick("unsure");
  const names = (xs) => xs.map((x) => x.id).join(", ") || "-";
  log(`judge: test ${names(tests)} / implementation ${names(impls)} / spec ${names(specs)} / unsure ${names(unsure)}`);
  // An escalated ID judged implementation again: say why the test's procedure is right (or that it didn't say)
  for (const e of escalated) {
    const x = impls.find((i) => i.id === e.id);
    if (!x) continue;
    const why = typeof x.whyTestIsRight === "string" ? x.whyTestIsRight.trim() : "";
    log(`judge: ${e.id} implementation again (${e.times + 1}×). ${why ? `Why the test is right: ${why}` : "It didn't say why the test's procedure is right"}`);
  }

  // Test findings are spec-grounded on their own, so apply them even when the run stops for a spec problem
  if (specs.length > 0) {
    if (tests.length > 0) fixTestsFromJudge(ctx, tests, dir, n, { causes: testCauses(tests), extraNote: unimplementedWriterNote(othersUnimplemented(ctx)) });
    return { stop: true, code: proposeSpecChange(ctx, specs, dir) };
  }
  // Before stopping for a human: an unsure test that passes on the base branch was broken by this change
  if (unsure.length > 0 && ctx.app.unsureBaseCheck !== false) {
    const checked = checkUnsureOnBase(ctx, unsure, { reportDir, n });
    unsure = checked.unsure;
    impls.push(...checked.implementation);
  }
  if (unsure.length > 0) {
    const url = openPr(ctx, {
      force: true, draft: true,
      body: [
        "⚖️ The judge couldn't decide whether the test, the implementation or the spec is wrong. Needs a human.",
        "",
        ...unsure.map((x) => `- **${x.id}**: ${x.question}`),
        "",
        `Once it's settled, run \`blindforge resume ${ctx.app.name} ${ctx.issue}\` to continue from this PR.`,
        "",
        `Closes #${ctx.issue}`,
      ].join("\n"),
    });
    log(`judge: waiting for a human: ${url}`);
    return { stop: true, code: 1 };
  }
  const fix = tests.length > 0 ? fixTestsFromJudge(ctx, tests, dir, n, { causes: testCauses(tests), extraNote: unimplementedWriterNote(othersUnimplemented(ctx)) }) : { ok: false, swept: [] };
  const rescore = fix.ok;
  // The hints go to the implementer on every later attempt while their IDs fail, and across `resume`
  if (impls.length > 0 && ctx.hintLedger) {
    const recorded = recordHints(ctx.hintLedger, impls, { attempt: ctx.attempt, run: basename(ctx.reportRoot) });
    ctx.hintLedger = recorded.ledger;
    saveHintLedger(ctx);
    if (recorded.dropped.length) {
      const which = [...new Set(recorded.dropped.map((d) => d.id))].join(", ");
      log(`judge: dropped ${recorded.dropped.length} sentence${recorded.dropped.length === 1 ? "" : "s"} that looked like test details from the hints for ${which}`);
    }
  }
  return { rescore, implementation: impls.map((x) => x.id), tests: rescore ? [...new Set([...tests.map((x) => x.id), ...fix.swept])] : [] };
}

// The judge's unsure IDs, run against the base branch (this branch's merge base: the app without this change),
// BASE_RUNS times without retries, as the holdout writer's check runs against the unimplemented app
// (bin/unsure-base.mjs). Returns { implementation: [items], unsure: [items still unsure] }; IDs that are
// intermittent on base go to the flaky ledger and are dropped from both. Any error keeps them all unsure
function checkUnsureOnBase(ctx, unsure, { reportDir, n }) {
  const ids = unsure.map((x) => x.id);
  const names = judgeCallNames(ctx.issue, n);
  const baseDir = join(ROOT, "work", ctx.app.name, `issue-${ctx.issue}-base`);
  const bctx = { ...ctx, reportDir: join(ctx.reportRoot, `${names.dir}-base`) };
  try {
    const sha = sh("git", ["-C", ctx.workspace, "merge-base", "HEAD", `origin/${ctx.app.baseBranch}`]);
    rmSync(baseDir, { recursive: true, force: true });
    sh("git", ["clone", "-q", ctx.workspace, baseDir]);
    // The app container clones the checked-out branch, so put a branch on the base commit
    sh("git", ["-C", baseDir, "checkout", "-q", "-B", "blindforge-base", sha]);
    rmSync(bctx.reportDir, { recursive: true, force: true });
    mkdirSync(bctx.reportDir, { recursive: true });
    log(`judge: running the unsure ${ids.join(", ")} against the base branch (${sha.slice(0, 7)}), ${BASE_RUNS} times`);
    runHoldout({ ...bctx, workspace: baseDir, notFlaky: new Set(ids) }, {
      grep: idGrep(ids), args: `--retries=0 --repeat-each=${BASE_RUNS}`, label: `the judge's unsure tests against the base branch`,
    });
  } catch (e) {
    log(`judge: could not run the unsure tests against the base branch (${e.message.split("\n")[0]}). Keeping them unsure`);
    return { implementation: [], unsure };
  } finally {
    rmSync(baseDir, { recursive: true, force: true });
  }
  const baseTests = reportTests(join(bctx.reportDir, "report.json"));
  let branchReport = null;
  try { branchReport = JSON.parse(readFileSync(join(reportDir, "report.json"), "utf8")); } catch { /* no failure lines then */ }
  const failures = Object.fromEntries(ids.map((id) => [id, failureMessage(branchReport, id)]));
  const decision = decideUnsure(unsure, baseOutcomes(baseTests, ids), { specFile: ctx.target?.file, failures });
  for (const line of decision.lines) log(line);
  if (decision.flaky.length) {
    const flaky = new Set(decision.flaky);
    const items = [...new Map(baseTests.filter((t) => flaky.has(t.id)).map((t) => [t.id, t])).values()];
    noteFlaky(ctx, items, `the judge was unsure; passed once and failed once on the base branch (${BASE_RUNS} runs, no retries)`);
  }
  return { implementation: decision.implementation, unsure: decision.unsure };
}

// Test findings go to the test writer, who still can't see the implementation. It fixes the tests against the spec
// Copy Playwright's error context and screenshots of these IDs' failures (bin/judge-evidence.mjs) from the attempt's
// report dir into the judge's, at the same /out path. Returns the ones copied
function copyFailureAttachments(reportDir, dir, ids) {
  let report;
  try { report = JSON.parse(readFileSync(join(reportDir, "report.json"), "utf8")); } catch { return []; }
  const rel = OUTPUT_PREFIX.replace(/^\/out\//, "");
  const copied = [];
  for (const a of failureAttachments(report, ids)) {
    const from = join(reportDir, rel, a.path);
    try {
      if (!existsSync(from) || statSync(from).size > 5 * 1024 * 1024) continue;
      const to = join(dir, rel, a.path);
      mkdirSync(dirname(to), { recursive: true });
      copyFileSync(from, to);
      copied.push(a);
    } catch { /* not there: the judge goes without it */ }
  }
  return copied;
}

// The regress triage passes its own branch (from: the holdout's base branch, so each batch's PR has only its own fix),
// the IDs that must still have a test, and how to name the change.
// causes: the judge's causes of these test verdicts (testCauses). With any, the writer also sweeps the suite for other
// tests outdated by the same causes and lists them (UPDATED_TESTS_FILE; tests of other open issues are dropped).
// Returns { ok: the fix merged, swept: [the other IDs it updated] }; in a build those are recorded as the issue's
// (noteOwners), so the re-score runs them too
function fixTestsFromJudge(ctx, items, dir, n = 1, {
  branch = judgeCallNames(ctx.issue, n).branch, from, mustHave = ctx.target?.ids ?? [], about = ctx.target?.file,
  label = `issue #${ctx.issue}`, ref = `${ctx.app.repo}#${ctx.issue}`, causes = [], extraNote = "",
} = {}) {
  sh("git", ["-C", ctx.holdout, "checkout", "-q", "-B", branch, ...(from ? [from] : [])]);
  const start = sh("git", ["-C", ctx.holdout, "rev-parse", "HEAD"]).trim();
  const wctx = { ...ctx, workspace: ctx.holdout, appSrc: ctx.workspace, reportDir: join(dir, "writer"), branch };
  mkdirSync(wctx.reportDir, { recursive: true });
  const findings = items.map((x) => `- **${x.id}**: ${x.toWriter}`).join("\n");
  rmSync(join(ctx.holdout, UPDATED_TESTS_FILE), { force: true });
  runAgent(wctx, render("holdout-fix.md", {
    findings, protectedNote: [ownedNote(ctx), extraNote].filter(Boolean).join("\n\n"), sweepNote: sweepNote(causes, UPDATED_TESTS_FILE),
  }), "judge", "holdout-writer");
  const swept = causes.length ? takeUpdatedTests(ctx, { ownIds: [...new Set([...items.map((x) => x.id), ...mustHave])] }) : [];
  rmSync(join(ctx.holdout, UPDATED_TESTS_FILE), { force: true });
  if (!commitHoldout(ctx.holdout, `holdout: fix tests flagged by the judge (${label})`)) {
    log("judge: the test writer changed nothing");
    return { ok: false, swept: [] };
  }
  const listed = listHoldoutIds(ctx);
  const missing = mustHave.filter((id) => !listed.has(id));
  if (missing.length > 0) {
    log(`judge: after the test fix, these IDs have no test: ${missing.join(", ")}. Dropping the fix`);
    sh("git", ["-C", ctx.holdout, "reset", "-q", "--hard", "HEAD~1"]);
    return { ok: false, swept: [] };
  }
  lintWriterChange(ctx, wctx, "judge");
  const merged = mergeHoldoutBranch(ctx, wctx, `holdout: fix tests flagged by the judge (${ref})`, [
    `🤖 The judge found that these tests didn't check what ${about} says. The test writer fixed them against the spec (it never saw the implementation).`,
    "",
    findings,
    // The causes stay in the PR, so a cause that turns out to be an unimplemented spec can be traced (triageFixOwners)
    ...(causes.length ? ["", `Causes: ${causes.join("; ")}`] : []),
    ...(swept.length ? ["", `It also updated other tests outdated by the same cause: ${swept.join(", ")}.`] : []),
  ].join("\n"), { extraIds: swept, start }) !== null;
  return { ok: merged, swept: merged ? swept : [] };
}

// A test fix broke tests that used to pass. Show the writer their errors (its own tests, so it may see them) and let it repair them
// How many times the test writer may repair tests a judge fix broke before the run moves on (judgeRepairRounds, default 2)
const repairRounds = (app) => (Number.isInteger(app?.judgeRepairRounds) && app.judgeRepairRounds >= 1 ? app.judgeRepairRounds : 2);

function repairTestRegression(ctx, ids, n = 1, round = 1) {
  log(`judge: the test fix broke ${ids.join(", ")}, which passed before. Sending them back to the test writer${round > 1 ? ` (repair ${round}: still failing after the last one)` : ""}`);
  const review = baseRunReview(join(ctx.reportDir, "report.json"), ids);
  const names = judgeCallNames(ctx.issue, n);
  const dir = round > 1 ? `${names.dir}-repair-${round}` : names.dir;
  const branch = round > 1 ? `${names.repairBranch}-${round}` : names.repairBranch;
  sh("git", ["-C", ctx.holdout, "checkout", "-q", "-B", branch]);
  const start = sh("git", ["-C", ctx.holdout, "rev-parse", "HEAD"]).trim();
  const wctx = { ...ctx, workspace: ctx.holdout, appSrc: ctx.workspace, reportDir: join(ctx.reportRoot, dir, "repair"), branch };
  mkdirSync(wctx.reportDir, { recursive: true });
  const findings = [
    "Your last change made these tests fail. They passed before it, and the app didn't change in between, so the change itself broke them",
    "(e.g. a helper or variable used outside the test that defines it, or a shared helper whose behavior changed). Their results now:",
    "",
    review.text,
  ].join("\n");
  runAgent(wctx, render("holdout-fix.md", { findings, protectedNote: ownedNote(ctx) }), "judge", "holdout-writer");
  if (!commitHoldout(ctx.holdout, `holdout: repair tests broken by the judge fix (issue #${ctx.issue})`)) {
    log("judge: the test writer changed nothing in the repair");
    return false;
  }
  lintWriterChange(ctx, wctx, "judge");
  return mergeHoldoutBranch(ctx, wctx, `holdout: repair tests broken by the judge fix (${ctx.app.repo}#${ctx.issue})`,
    `🤖 The previous test fix broke ${ids.join(", ")}, which passed before it. The test writer repaired them.`, { start }) !== null;
}

// Spec findings: open a PR with the judge's corrected spec (a human merges it), and stop with the implementation as a draft
function proposeSpecChange(ctx, items, dir) {
  const problems = items.map((x) => `- **${x.id}**: ${x.specProblem}`).join("\n");
  let specUrl = "";
  const proposed = join(dir, "spec.md");
  if (existsSync(proposed)) {
    const branch = `spec/judge-issue-${ctx.issue}`;
    const sdir = join(ROOT, "work", ctx.app.name, `spec-judge-${ctx.issue}`);
    const sctx = { ...ctx, workspace: cloneFresh(ctx.app.repo, sdir, { branch }), branch };
    copyFileSync(proposed, join(sdir, ctx.target.file));
    sh("git", ["-C", sdir, "add", "--", ctx.target.file]);
    if (spawnSync("git", ["-C", sdir, "diff", "--cached", "--quiet"]).status !== 0) {
      sh("git", ["-C", sdir, "commit", "-q", "-m", `spec: correct ${ctx.target.file} (judge, issue #${ctx.issue})`]);
      specUrl = openPr(sctx, {
        force: true, draft: false,
        title: `spec: correct ${ctx.target.file} (#${ctx.issue})`,
        body: [
          `⚖️ While implementing #${ctx.issue}, acceptance tests failed, and the judge traced it to the spec:`,
          "",
          problems,
          "",
          `Review and merge this, then run \`blindforge resume ${ctx.app.name} ${ctx.issue}\`. It continues from the draft implementation, updates the tests for the changed rows, and re-scores.`,
        ].join("\n"),
      });
    }
    rmSync(sdir, { recursive: true, force: true });
  }
  const url = openPr(ctx, {
    force: true, draft: true,
    body: [
      "⚖️ Stopped: the judge found a problem in the spec, not in the code or the tests.",
      "",
      problems,
      "",
      specUrl ? `Spec fix: ${specUrl}` : "The judge didn't propose a spec file. Fix the spec by hand.",
      `After the spec is merged, run \`blindforge resume ${ctx.app.name} ${ctx.issue}\` to continue from this PR.`,
      "",
      `Closes #${ctx.issue}`,
    ].join("\n"),
  });
  log(`judge: spec problem. ${specUrl ? `Spec PR: ${specUrl}. ` : ""}Draft: ${url}`);
  return 1;
}

// After a spec fix: update the tests for what changed in the spec (the writer gets the diff only)
function updateTestsForSpecChange(ctx, diff) {
  const branch = `holdout/spec-update-issue-${ctx.issue}`;
  sh("git", ["-C", ctx.holdout, "checkout", "-q", "-B", branch]);
  const start = sh("git", ["-C", ctx.holdout, "rev-parse", "HEAD"]).trim();
  const wctx = { ...ctx, workspace: ctx.holdout, appSrc: ctx.workspace, reportDir: join(ctx.reportRoot, "spec-update"), branch };
  mkdirSync(wctx.reportDir, { recursive: true });
  log(`${ctx.target.file} changed since the implementation started. Updating its tests`);
  rmSync(join(ctx.holdout, UPDATED_TESTS_FILE), { force: true });
  runAgent(wctx, render("holdout-spec-update.md", {
    specFile: ctx.target.file, diff, protectedNote: ownedNote(ctx), updatedTestsFile: UPDATED_TESTS_FILE,
  }), 0, "holdout-writer");
  const updated = takeUpdatedTests(ctx, { ownIds: ctx.target.ids });
  if (!commitHoldout(ctx.holdout, `holdout: follow the corrected ${ctx.target.file} (issue #${ctx.issue})`)) {
    log("The test writer changed nothing for the spec update");
    return;
  }
  lintWriterChange(ctx, wctx, "spec update");
  mergeHoldoutBranch(ctx, wctx, `holdout: follow the corrected ${ctx.target.file} (${ctx.app.repo}#${ctx.issue})`,
    `🤖 ${ctx.target.file} was corrected after its tests were written. The test writer updated the tests for the changed rows.` +
    `${updated.length ? ` It also updated tests of other specs that depend on behaviour the change affects: ${updated.join(", ")}.` : ""}\n\n\`\`\`diff\n${diff}\n\`\`\``,
    { extraIds: updated, start });
}

// The base branch conflicts with the issue branch (on resume, or in a build whose base moved): the merge is in progress
// in the workspace, and the AI (the same agent container the attempts use) resolves it in the working tree.
// bin/conflicts.mjs puts back its changes outside the conflicted files, commits, and checks the result
// Conflicts in exception paths are resolved too: finish() still sees them in the diff and leaves the PR for a human
function resolveConflicts(ctx, conflicted, reportDir = join(ctx.reportRoot, "resolve-conflicts")) {
  ctx.reportDir = reportDir;
  mkdirSync(ctx.reportDir, { recursive: true });
  const base = ctx.app.baseBranch;
  runAgent(ctx, render("resolve-conflicts.md", {
    base, branch: ctx.branch, files: conflicted.map((f) => `- \`${f}\``).join("\n"),
  }), "conflicts");
  // Same rule as the attempts: the AI's changes under .github are never kept. The issue branch never changes them,
  // so the merge result there is the base branch's
  discardForbidden({ ...ctx, baseSha: sh("git", ["-C", ctx.workspace, "rev-parse", `origin/${base}`]) });
}

// Continue from the open draft PR of an issue: bring in the base branch (e.g. a corrected spec),
// update the tests if the spec changed, score the existing implementation, and keep fixing if needed
async function resume(appName, issue) {
  const app = loadApp(appName);
  if (!process.env.CLAUDE_CODE_OAUTH_TOKEN && !process.env.ANTHROPIC_API_KEY) throw new Error("CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY is not set");
  const issueJson = JSON.parse(sh("gh", ["issue", "view", String(issue), "-R", app.repo, "--json", "title,body"]));
  const ctx = {
    app, issue, title: issueJson.title,
    project: `blindforge-${app.name}-${issue}`,
    branch: `blindforge/issue-${issue}`,
    workspace: join(ROOT, "work", app.name, `issue-${issue}`),
    reportRoot: join(ROOT, "reports", app.name, `issue-${issue}`, runIdNow()),
  };
  const pr = JSON.parse(sh("gh", ["pr", "list", "-R", app.repo, "--head", ctx.branch, "--state", "open", "--json", "url"]))[0];
  if (!pr) throw new Error(`No open PR for ${ctx.branch}. Run blindforge build to start from scratch`);
  log(`issue #${issue}: resuming from ${pr.url}`);

  cloneFresh(app.repo, ctx.workspace);
  const git = (...a) => sh("git", ["-C", ctx.workspace, ...a]);
  git("checkout", "-q", "-b", ctx.branch, `origin/${ctx.branch}`);
  const base = `origin/${app.baseBranch}`;
  const oldBase = git("merge-base", "HEAD", base);
  const merge = await mergeBase(ctx.workspace, base, {
    enabled: app.resolveConflicts !== false,
    exceptions: app.exceptions,
    log,
    resolve: ({ conflicted }) => resolveConflicts(ctx, conflicted),
  });
  if (!merge.ok) {
    throw new Error(`Merging ${app.baseBranch} into ${ctx.branch} conflicts. Resolve it by hand, or run blindforge build to start over`);
  }
  ctx.baseSha = git("rev-parse", base);
  ctx.holdout = cloneFresh(app.holdoutRepo, join(ROOT, "work", app.name, `issue-${issue}-holdout`));

  const target = withSpec(app, issue, ctx.workspace, issueJson.body);
  ctx.target = target;
  ctx.reportDir = ctx.reportRoot;
  mkdirSync(ctx.reportDir, { recursive: true });

  const diff = git("diff", oldBase, base, "--", target.file);
  if (diff) updateTestsForSpecChange(ctx, diff);

  const listed = listHoldoutIds(ctx);
  const missing = target.ids.filter((id) => !listed.has(id));
  if (missing.length > 0) throw new Error(`Acceptance criteria in ${target.file} with no holdout test: ${missing.join(", ")}`);

  try {
    return await implementLoop(ctx, "", { scoreFirst: true });
  } catch (e) {
    if (e instanceof InfraError) log("Stopped on an infrastructure failure. Run blindforge resume again once things settle");
    throw e;
  }
}

async function finish(ctx, passed, failures, { holdoutEmpty = false, attempts = ctx.app.maxAttempts } = {}) {
  if (!passed) {
    const url = openPr(ctx, {
      force: true,
      draft: true,
      body: `🧯 Still failing after ${attempts} attempts. Needs a human.\n\n${failures}${appTestsBody(ctx)}\n\nCloses #${ctx.issue}`,
    });
    log(`Finished without passing. Draft PR: ${url}`);
    return 1;
  }

  const hits = exceptionHits(ctx);
  if (hits.length > 0) {
    const url = openPr(ctx, {
      force: true,
      draft: false,
      body: `🛑 Contains changes to exception paths, so no auto-merge. Needs human review and a manual merge.\n\n${hits.map((f) => `- \`${f}\``).join("\n")}\n\nAfter the review, merge with \`blindforge merge ${ctx.app.name} <this PR number>\`: it also deploys and runs the regression check, which a merge on GitHub skips.${appTestsBody(ctx)}\n\nCloses #${ctx.issue}`,
    });
    releaseMergeLock(ctx);
    log(`Hit exception paths; waiting for approval: ${url}`);
    return 0;
  }

  if (holdoutEmpty) {
    const url = openPr(ctx, {
      force: true,
      draft: false,
      body: `⚠️ The gates passed, but the holdout had 0 scenarios (no acceptance tests ran). No auto-merge. A human should check the behavior and merge (\`blindforge preview ${ctx.app.name} <this PR number>\`).${appTestsBody(ctx)}\n\nCloses #${ctx.issue}`,
    });
    releaseMergeLock(ctx);
    log(`The holdout had 0 scenarios; waiting for a human to check: ${url}`);
    return 0;
  }

  const url = openPr(ctx, {
      force: true, draft: false, body: `✅ Passed the gates and the holdout.${appTestsBody(ctx)}\n\nCloses #${ctx.issue}` });
  mergePr(url);
  log(`Merged: ${url}`);
  return afterMerge(ctx.app, ctx.issue, ctx.target, { releaseLock: () => releaseMergeLock(ctx) });
}

// What follows a merge, for blindforge's own merges and for a human's (blindforge merge): deploy, then the regression
// run of regressAfterMerge. target ({ file, ids } of the merged spec) scopes an "affected" run; without it the run is full
async function afterMerge(app, issue, target, { releaseLock = () => {} } = {}) {
  // Counted under the merge lock, so builds side by side don't lose a merge
  const planned = planRegressAfterMerge(app);
  const code = await deploy(app.name);
  // The next build may merge now. The regression run below doesn't need the lock (it has its own names)
  releaseLock();
  let regressPlan = planned === "affected" && !target ? "full" : planned;
  if (regressPlan === "full" && app.deferFullRegressWhenBusy !== false) {
    const { othersAtWork, readActivity } = await import("./queue.mjs");
    const { states, slotHolders } = readActivity(STATE_DIR);
    const busy = othersAtWork({ app: app.name, selfPid: process.pid, states, slotHolders });
    const now = regressPlanNow(regressPlan, busy);
    regressPlan = now.plan === "affected" && !target ? null : now.plan;
    if (now.putOff) {
      log(`regressAfterMerge: a full run is due, but other work on ${app.name} is running (${busy.filter((o) => o.command !== "queue").map((o) => `${o.command} ${o.target}`).join(", ")}); ${regressPlan ? "running the affected tests now and leaving" : "leaving"} the full run to an idle moment (the end of a queue, or blindforge regress)`);
    }
  }
  if (code === 0 && regressPlan) {
    // A build scores only this spec's tests and @golden. Check that the merge didn't break any other spec's tests
    // ("affected": only the tests this spec touches, with every fullRegressEvery-th merge running everything)
    log(`regressAfterMerge: running ${regressPlan === "full" ? "every hidden test" : "the affected tests"} against the merged base branch`);
    await regress(app.name, { merged: issue, ...(regressPlan === "affected" ? { affected: { file: target.file, ids: target.ids } } : {}) });
  }
  return code;
}

// blindforge merge: a human merges a PR that blindforge left for review (exception paths, an empty holdout) after
// reading it. Merging it on GitHub by hand skips the deploy and the regression run that blindforge's own merges do;
// this does the same steps as an auto-merge
async function mergeReviewed(appName, prNumber) {
  const app = loadApp(appName);
  const pr = JSON.parse(sh("gh", ["pr", "view", String(prNumber), "-R", app.repo, "--json", "number,url,state,isDraft,headRefName"]));
  const issue = reviewedPrIssue(pr);
  setStatus({ stage: "Merge" });
  mergePr(pr.url);
  log(`Merged: ${pr.url}`);
  // The merged spec scopes an "affected" regression run; read it from the merged base branch
  let target = null;
  const dir = join(ROOT, "work", app.name, `merge-${pr.number}`);
  try {
    cloneFresh(app.repo, dir);
    const issueBody = sh("gh", ["issue", "view", String(issue), "-R", app.repo, "--json", "body", "-q", ".body"]);
    target = findSpec(dir, issue, issueBody);
  } catch (e) {
    log(`Could not find the spec of #${issue} (${e.message}); the regression run after the merge runs every test`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return afterMerge(app, issue, target);
}

// Have the AI draft a spec from an issue and open a PR. No implementation.
// A spec is a decision about what to build, so its PR is never auto-merged.
// Marker on the comments the factory writes on PRs. Human comments after the latest one count as "unaddressed"
const FACTORY_MARK = "<!-- blindforge -->";

// blindforge spec: switch between drafting and revising based on the state of the issue's spec PR
async function spec(appName, issue) {
  const app = loadApp(appName);
  if (!process.env.CLAUDE_CODE_OAUTH_TOKEN && !process.env.ANTHROPIC_API_KEY) throw new Error("CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY is not set");
  const branch = specBranch(issue);
  const prs = JSON.parse(sh("gh", ["pr", "list", "-R", app.repo, "--head", branch, "--state", "all",
    "--json", "number,url,state"]));
  const open = prs.find((p) => p.state === "OPEN");
  if (open) return specRevise(app, issue, open);
  const merged = prs.find((p) => p.state === "MERGED");
  if (merged) {
    throw new Error(`The spec for issue #${issue} was already merged in ${merged.url}. To change it, open a PR that edits the spec, or file a new issue`);
  }
  return specDraft(app, issue);
}

// Collect the PR's unaddressed comments (human comments after the factory's latest comment)
function unaddressedComments(app, pr) {
  const api = (path) => JSON.parse(sh("gh", ["api", "--paginate", `repos/${app.repo}/${path}`]));
  const conversation = api(`issues/${pr}/comments`).map((c) => ({ at: c.created_at, body: c.body, where: "comment", url: c.html_url }));
  const reviews = api(`pulls/${pr}/reviews`).filter((r) => r.body?.trim())
    .map((r) => ({ at: r.submitted_at, body: r.body, where: "review", url: r.html_url }));
  const inline = api(`pulls/${pr}/comments`)
    .map((c) => ({ at: c.created_at, body: c.body, where: `${c.path}:${c.line ?? c.original_line ?? "?"}`, url: c.html_url }));
  const all = [...conversation, ...reviews, ...inline].sort((a, b) => a.at.localeCompare(b.at));
  const lastFactory = all.filter((c) => c.body.includes(FACTORY_MARK)).map((c) => c.at).pop() ?? "";
  return all.filter((c) => !c.body.includes(FACTORY_MARK) && c.at > lastFactory);
}

// Revise the open spec PR per its unaddressed comments. Does nothing if there are none
async function specRevise(app, issue, pr) {
  const comments = unaddressedComments(app, pr.number);
  if (comments.length === 0) {
    log(`Spec PR ${pr.url} has no unaddressed comments, so doing nothing. To revise it, leave review comments on the PR and run again`);
    return 0;
  }
  const issueJson = JSON.parse(sh("gh", ["issue", "view", String(issue), "-R", app.repo, "--json", "title"]));
  const files = JSON.parse(sh("gh", ["pr", "view", String(pr.number), "-R", app.repo, "--json", "files"]))
    .files.map((f) => f.path).filter((f) => f.startsWith("specs/"));
  if (files.length !== 1) throw new Error(`Spec PR ${pr.url} does not have exactly one file under specs/: ${files.join(", ")}`);
  const specFile = files[0];

  const ctx = {
    app, issue, title: issueJson.title,
    project: `blindforge-${app.name}-spec-${issue}`,
    branch: specBranch(issue),
    workspace: join(ROOT, "work", app.name, `spec-issue-${issue}`),
    reportDir: join(ROOT, "reports", app.name, `issue-${issue}`, `spec-revise-${runIdNow()}`),
  };
  mkdirSync(ctx.reportDir, { recursive: true });
  cloneFresh(app.repo, ctx.workspace);
  sh("git", ["-C", ctx.workspace, "checkout", "-q", ctx.branch]);
  log(`Revising ${specFile} per ${comments.length} unaddressed comment(s) on spec PR ${pr.url}`);

  const text = comments.map((c, i) => `${i + 1}. (${c.where})\n${c.body.trim().replace(/^/gm, "   ")}`).join("\n\n");
  const usedIds = usedIdsFor(app, issue, ctx.workspace, specFile, openSpecPrsTaken(app, issue).ids);
  runAgent(ctx, render("spec-revise.md", { issue, title: issueJson.title, specFile, comments: text, usedIds: usedIds.join(", ") || "(none)" }), 1);

  // Commit only that spec file. Discard any other changes
  const git = (...a) => sh("git", ["-C", ctx.workspace, ...a]);
  git("reset", "-q", "--", ".");
  git("add", "--", specFile);
  git("checkout", "-q", "--", ".");
  const changed = spawnSync("git", ["-C", ctx.workspace, "diff", "--cached", "--quiet"]).status !== 0;
  const summary = readFileSync(join(ctx.reportDir, "agent.log"), "utf8").split("\n--- stderr ---")[0].trim();
  if (changed) {
    git("commit", "-q", "-m", `spec: issue #${issue} address review comments`);
    git("push", "-q", "origin", ctx.branch);
  }
  const collisions = idCollisions(join(ctx.workspace, specFile), usedIds);
  sh("gh", ["pr", "comment", String(pr.number), "-R", app.repo, "--body", [
    FACTORY_MARK,
    collisionWarning(collisions).trim(),
    changed ? `🏭 blindforge: addressed ${comments.length} review comment(s).` : `🏭 blindforge: reviewed ${comments.length} review comment(s) but did not change the spec.`,
    "",
    summary,
    "",
    "If anything else needs changing, leave review comments and run `blindforge spec` again. Otherwise, merge.",
  ].join("\n")]);
  rmSync(ctx.workspace, { recursive: true, force: true });
  log(changed ? `Revised and pushed the spec: ${pr.url}` : `Did not change the spec (commented on the PR): ${pr.url}`);
  return 0;
}

// Have the AI draft a spec from an issue and open a PR
// The issue's body plus its human comments (blindforge's own comments are left out). Decisions and additions
// often land in comments after the issue was written, and the spec has to reflect them
function issueWithComments(app, issue) {
  const j = JSON.parse(sh("gh", ["issue", "view", String(issue), "-R", app.repo, "--json", "title,body,comments"]));
  const comments = (j.comments ?? []).filter((c) => !c.body.includes(FACTORY_MARK));
  const body = comments.length === 0 ? j.body : [
    j.body,
    "",
    "## Comments on the issue (oldest first; later comments take precedence)",
    ...comments.map((c) => `\n### ${c.createdAt?.slice(0, 10) ?? ""}\n\n${c.body}`),
  ].join("\n");
  return { title: j.title, body };
}

async function specDraft(app, issue) {
  const issueJson = issueWithComments(app, issue);
  const runId = new Date().toISOString().replace(/[:.]/g, "-");
  const ctx = {
    app, issue, title: issueJson.title,
    project: `blindforge-${app.name}-spec-${issue}`,
    branch: specBranch(issue),
    workspace: join(ROOT, "work", app.name, `spec-issue-${issue}`),
    reportDir: join(ROOT, "reports", app.name, `issue-${issue}`, `spec-${runId}`),
  };

  log(`issue #${issue}: drafting the spec for ${ctx.title}`);
  rmSync(ctx.workspace, { recursive: true, force: true });
  mkdirSync(dirname(ctx.workspace), { recursive: true });
  mkdirSync(ctx.reportDir, { recursive: true });
  sh("gh", ["repo", "clone", app.repo, ctx.workspace, "--", "-q"]);
  sh("git", ["-C", ctx.workspace, "checkout", "-q", "-b", ctx.branch]);
  sh("git", ["-C", ctx.workspace, "config", "user.name", "blindforge"]);
  sh("git", ["-C", ctx.workspace, "config", "user.email", "blindforge@localhost"]);

  const taken = openSpecPrsTaken(app, issue);
  const usedIds = usedIdsFor(app, issue, ctx.workspace, undefined, taken.ids);
  const specsDir = join(ctx.workspace, "specs");
  const specNumber = nextSpecNumber(existsSync(specsDir) ? readdirSync(specsDir) : [], taken.numbers);
  runAgent(ctx, render("spec.md", {
    issue, title: issueJson.title, body: issueJson.body, usedIds: usedIds.join(", ") || "(none)", specNumber,
  }), 1);

  // Commit only new files under specs/. Discard any other changes
  const git = (...a) => sh("git", ["-C", ctx.workspace, ...a]);
  const changed = git("status", "--porcelain", "--untracked-files=all").split("\n").filter(Boolean);
  const added = changed.filter((l) => l.startsWith("?? specs/")).map((l) => l.slice(3));
  const ignored = changed.filter((l) => !l.startsWith("?? specs/"));
  if (ignored.length > 0) log(`Discarded changes other than new files under specs/:\n${ignored.join("\n")}`);
  if (added.length === 0) {
    log(`No spec was written. Log: ${ctx.reportDir}/agent.log`);
    return 1;
  }
  git("add", "--", ...added);
  git("commit", "-q", "-m", `spec: issue #${issue} ${ctx.title}`);
  const collisions = added.flatMap((f) => idCollisions(join(ctx.workspace, f), usedIds));
  if (collisions.length) log(`Acceptance criteria IDs collide with existing specs, open spec PRs or holdout tests: ${collisions.join(", ")}`);
  const offNumber = added.filter((f) => !f.split("/").pop().startsWith(`${specNumber}-`));
  if (offNumber.length) log(`The spec file does not use the number ${specNumber} it was given: ${offNumber.join(", ")}`);

  const summary = readFileSync(join(ctx.reportDir, "agent.log"), "utf8").split("\n--- stderr ---")[0].trim();
  const check = ctx.app.specCheck === false ? null : checkSpecDraft(ctx, issue, issueJson.title, added);
  const url = openPr(ctx, {
    draft: false,
    force: true, // Overwrite the branch even if a previous spec PR that was closed (not merged) left it behind
    title: `spec: ${ctx.title}`,
    body: [
      collisionWarning(collisions) + "📝 Spec draft written by the AI from the issue. **Not auto-merged.**",
      "",
      "1. Review the content, the **acceptance criteria** (what counts as done), and the open questions. Leave comments on the PR for anything to change, then run `blindforge spec` again and blindforge will revise it",
      `2. Once merged, run \`blindforge build ${app.name} ${issue}\` (writes the holdout from the acceptance criteria, then implements)`,
      "",
      `Refs #${issue}`,
      ...(check ? ["", "### Consistency check against the existing specs", "", check] : []),
      "",
      "<details><summary>Agent summary</summary>",
      "",
      summary,
      "",
      "</details>",
    ].join("\n"),
  });
  rmSync(ctx.workspace, { recursive: true, force: true });
  log(`Opened the spec PR: ${url}`);
  return 0;
}

// A second agent reads the draft against every existing spec and the code, and fixes in place what contradicts a newer
// spec (or adds it to the open questions). A contradiction otherwise surfaces only when the build's tests fail and the
// judge traces them to the spec: a draft, a spec PR and a resume later (seen twice in one day: rules and links newer
// specs had removed). Returns its findings for the PR body, or null when it could not run. specCheck: false skips it
function checkSpecDraft(ctx, issue, title, added) {
  const specFile = added.find((f) => f.endsWith(".md")) ?? added[0];
  const findingsFile = join(ctx.workspace, ".blindforge-spec-check.md");
  rmSync(findingsFile, { force: true });
  const cctx = { ...ctx, reportDir: join(ctx.reportDir, "check") };
  mkdirSync(cctx.reportDir, { recursive: true });
  try {
    runAgent(cctx, render("spec-check.md", { issue, title, specFile }), "check");
  } catch (e) {
    log(`spec check: could not run (${e.message.split("\n")[0]}). Opening the draft as it is`);
    return null;
  }
  // Only the draft may change; anything else the checker touched is put back
  const git = (...a) => sh("git", ["-C", ctx.workspace, ...a]);
  // sh() trims its output, so the first line may have lost the leading space of its status (" M x" → "M x"):
  // read the status and the path with a pattern instead of fixed columns
  const status = git("status", "--porcelain", "--untracked-files=all").split("\n").filter(Boolean)
    .map((l) => l.match(/^\s*(\?\?|[MADRCU!]{1,2})\s+(.+)$/)).filter(Boolean)
    .map((m) => ({ untracked: m[1] === "??", file: m[2] }))
    .filter((x) => !added.includes(x.file) && x.file !== ".blindforge-spec-check.md");
  const tracked = status.filter((x) => !x.untracked).map((x) => x.file);
  const untracked = status.filter((x) => x.untracked).map((x) => x.file);
  if (tracked.length) git("checkout", "-q", "--", ...tracked);
  for (const f of untracked) rmSync(join(ctx.workspace, f), { recursive: true, force: true });
  if (status.length) log(`spec check: put back changes outside the draft: ${status.map((x) => x.file).join(", ")}`);
  let findings = "";
  try { findings = readFileSync(findingsFile, "utf8").trim(); } catch { /* none written */ }
  rmSync(findingsFile, { force: true });
  if (git("status", "--porcelain", "--", ...added).trim()) {
    git("add", "--", ...added);
    git("commit", "-q", "-m", `spec: issue #${issue} fix contradictions with existing specs`);
    log(`spec check: fixed the draft against the existing specs`);
  } else {
    log("spec check: no contradiction found");
  }
  return findings || "- none";
}

// Have the AI write the holdout from the spec's acceptance criteria. No human review; instead, mechanical checks:
//   1. Every acceptance criteria ID has a test
//   2. Running against the unimplemented app (main), the test harness itself works (a report comes out, no HARNESS error)
// If they pass, merge into the holdout repo.
async function holdout(appName, issue) {
  const app = loadApp(appName);
  if (!process.env.CLAUDE_CODE_OAUTH_TOKEN && !process.env.ANTHROPIC_API_KEY) throw new Error("CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY is not set");

  const issueJson = JSON.parse(sh("gh", ["issue", "view", String(issue), "-R", app.repo, "--json", "title,body"]));
  const base = join(ROOT, "work", app.name, `holdout-issue-${issue}`);
  const ctx = {
    app, issue, title: issueJson.title,
    project: `blindforge-${app.name}-holdout-${issue}`,
    branch: `holdout/issue-${issue}`,
    reportRoot: join(ROOT, "reports", app.name, `issue-${issue}`, `holdout-${runIdNow()}`),
  };
  ctx.appSrc = cloneFresh(app.repo, join(base, "app"));
  ctx.holdout = cloneFresh(app.holdoutRepo, join(base, "holdout"), { branch: ctx.branch });
  ctx.workspace = ctx.holdout;

  const target = withSpec(app, issue, ctx.appSrc, issueJson.body);
  ctx.reportDir = ctx.reportRoot;
  mkdirSync(ctx.reportDir, { recursive: true });
  const already = listHoldoutIds(ctx);
  if (target.ids.every((id) => already.has(id))) {
    log(`${target.file}: tests for all acceptance criteria already exist (${target.ids.length}). Nothing to do`);
    rmSync(base, { recursive: true, force: true });
    return 0;
  }
  log(`${target.file}: writing tests for acceptance criteria ${target.ids.join(", ")}`);

  // Tests of earlier specs this spec mentions: if it changes their criteria, the writer updates them in the same pass,
  // so the build (which scores them too, scoreReferenced) doesn't meet the old expectations
  const { referencedIds } = scoreReferenced(app)
    ? affectedIds({ ownIds: target.ids, specText: specTextIn(ctx.appSrc, target.file), knownIds: holdoutTestIds(ctx.holdout) })
    : { referencedIds: [] };
  if (referencedIds.length) log(`${target.file}: mentions tests of earlier specs (${referencedIds.join(", ")}); the writer updates any whose criteria it changes`);
  let prompt = render("holdout.md", {
    specFile: target.file, ids: target.ids.join(", "), referencedNote: referencedNote(referencedIds), protectedNote: ownedNote(ctx),
    updatedTestsFile: UPDATED_TESTS_FILE,
  });
  rmSync(join(ctx.holdout, UPDATED_TESTS_FILE), { force: true });
  let reviewed = false;
  let lastCheck = null; // { sha, summary } of the last check run that got past the harness
  for (let attempt = 1; attempt <= app.maxAttempts; attempt++) {
    ctx.reportDir = join(ctx.reportRoot, `attempt-${attempt}`);
    mkdirSync(ctx.reportDir, { recursive: true });
    runAgent(ctx, prompt, attempt, "holdout-writer");

    // Discard changes outside tests/ and scenarios/ (don't let it rewrite summarize.mjs or the config)
    const git = (...a) => sh("git", ["-C", ctx.holdout, ...a]);
    git("reset", "-q", "--", ".");                     // unstage whatever the AI put in the index
    git("add", "-A", "--", "tests", "scenarios");      // stage only tests/ and scenarios/
    git("checkout", "-q", "--", ".");                  // revert changes to any other tracked files
    const staged = spawnSync("git", ["-C", ctx.holdout, "diff", "--cached", "--quiet"]).status !== 0;
    if (staged) git("commit", "-q", "-m", `holdout: issue #${issue} attempt ${attempt}`);

    // 1. Does every ID have a test?
    const listed = listHoldoutIds(ctx);
    const missing = target.ids.filter((id) => !listed.has(id));
    if (missing.length > 0) {
      log(`attempt ${attempt}: IDs without tests: ${missing.join(", ")}`);
      prompt = `These acceptance criteria IDs still have no tests (the test names may not follow the "<ID> description" form): ${missing.join(", ")}\nAdd them, and check with \`npx playwright test --list\` before finishing.`;
      continue;
    }

    // Lint (if the holdout repo has it): rules that catch flaky patterns, such as fixed sleeps and reads that don't wait
    const lint = lintHoldout(ctx);
    if (!lint.ok) {
      log(`attempt ${attempt}: the tests fail lint`);
      writeFileSync(join(ctx.reportDir, "lint.log"), lint.output);
      prompt = lintPrompt(lint.output);
      continue;
    }

    // 2. Run against the unimplemented app: does the test harness work?
    // Against the unimplemented app, every new test fails. With production's timeout (30 s) and retries,
    // that takes (number of tests) × 60 s and blows the holdout time limit. We only want to see that the harness works, so keep it short.
    // The run mostly waits for locators to time out, so it also runs with more workers (unimplementedCheckWorkers).
    // After the review round, only the tests the revision changed run again; the rest keep the previous results
    const withApp = {
      ...ctx, workspace: ctx.appSrc,
      extraEnv: { ...ctx.extraEnv, HOLDOUT_ARGS: unimplementedCheckArgs(app) },
    };
    const head = git("rev-parse", "HEAD").trim();
    const plan = planUnimplementedCheck({
      ids: target.ids,
      previous: reviewed ? lastCheck : null,
      files: reviewed && lastCheck ? diffFiles(ctx.holdout, lastCheck.sha, head) : null,
    });
    log(`attempt ${attempt}: check against the unimplemented app: ${plan.log}`);
    let summary;
    if (plan.ids.length === 0 && plan.reuse) {
      summary = plan.reuse;
    } else {
      const run = runHoldout(withApp, { grep: idGrep(plan.ids), label: `${plan.ids.length} new tests against the unimplemented app` });
      summary = plan.reuse && !run.summary.some((x) => x.id === "HARNESS") ? mergeResults(plan.reuse, run.summary, plan.ids) : run.summary;
    }
    writeFileSync(join(ctx.reportDir, "base-run.json"), JSON.stringify(summary));
    const harness = summary.find((x) => x.id === "HARNESS");
    if (harness) {
      log(`attempt ${attempt}: the test run itself failed (HARNESS). Report: ${ctx.reportDir}`);
      prompt = "Running the tests failed at the harness level, before any individual scenario passed or failed (syntax error, bad import, bad config, etc.). Check `npx playwright test --list`, review the types and imports, and fix it.";
      continue;
    }
    lastCheck = { sha: head, summary };

    // 3. One review round: show the writer how each test behaved against the unimplemented app,
    // so it can tell "fails because the feature is missing" from "fails because the test is wrong".
    // (The writer never reaches the app itself; that stays the holdout's job.)
    if (!reviewed && attempt < app.maxAttempts) {
      reviewed = true;
      const review = baseRunReview(join(ctx.reportDir, "report.json"), target.ids);
      writeFileSync(join(ctx.reportDir, "review.md"), review.text);
      log(`attempt ${attempt}: reviewing results against the unimplemented app (${review.failed} failing, ${review.passed} passing already)`);
      prompt = render("holdout-review.md", { results: review.text });
      continue;
    }

    const rows = target.ids.map((id) => {
      const r = summary.find((x) => x.id === id);
      return `| ${id} | ${r ? r.status : "(@prod: runs only in production)"} |`;
    });
    // Other tests may have been merged into the holdout meanwhile; bring them in (a conflict goes to the AI)
    syncHoldout(ctx, ctx);
    const put = guardOwnedTests(ctx);
    // Tests of other specs the writer updated because this spec changes behaviour they depend on (also through
    // shared code the diff can't follow to its callers): recorded as this issue's, so the build scores them
    const updated = takeUpdatedTests(ctx, { ownIds: target.ids });
    // The holdout has no CI: its type-check and lint must pass on what is about to be merged (after the base and the put-back)
    if (!checkHoldoutBeforeMerge(ctx, ctx, put).ok) {
      log(`Not pushing the branch. Reports: ${ctx.reportRoot}`);
      return 1;
    }
    const changed = [...new Set([...holdoutChangedIds(ctx, `origin/${app.baseBranch}`), ...updated])];
    const url = openPr(ctx, {
      draft: false,
      force: true,
      repo: app.holdoutRepo,
      title: `holdout: ${issueJson.title}`,
      body: [
        `🤖 Tests written by blindforge from the acceptance criteria in ${target.file} (${app.repo}#${issue}). Not reviewed by a human.`,
        "",
        "## Mechanical checks",
        `- ✅ Every acceptance criteria ID has a test (${target.ids.length})`,
        "- ✅ The test harness works when run against the unimplemented app (main)",
        reviewed ? "- ✅ The writer reviewed why each test fails (or passes) against the unimplemented app" : "- ⚠️ No review round (out of attempts)",
        "",
        "## Results against the unimplemented app (for reference; failing is correct for now)",
        "",
        "| ID | Result |",
        "|---|---|",
        ...rows,
        ...(updated.length ? ["", `## Tests of other specs updated for this spec`, "", `${updated.join(", ")}: they depend on behaviour this spec changes. The build scores them too.`] : []),
      ].join("\n"),
    });
    landHoldoutPr(ctx, ctx, url);
    noteOwners(ctx, changed);
    rmSync(base, { recursive: true, force: true });
    log(`Merged the holdout: ${url}`);
    return 0;
  }
  log(`The holdout checks did not pass in ${app.maxAttempts} attempts. Not pushing the branch. Reports: ${ctx.reportRoot}`);
  return 1;
}

// When stopping because no spec was found, explain on the issue what's missing (keeps the rules visible on GitHub)
function withSpec(app, issue, appDir, issueBody) {
  try {
    return findSpec(appDir, issue, issueBody);
  } catch (e) {
    if (e instanceof SpecNotFound) {
      sh("gh", ["issue", "comment", String(issue), "-R", app.repo, "--body", [
        "🏭 blindforge: stopped because no spec was found for this issue.",
        "",
        `> ${e.message}`,
        "",
        "- For a **new feature**, draft a spec with `blindforge spec`, merge the spec PR, then run `blindforge build`",
        "- For a **bug fix or other change within an existing spec**, add a `spec: specs/<file>.md` line to the body (or fill in the \"Related spec\" field of the bug form). The fix is then accepted by that spec's acceptance tests",
        "- If the spec has no acceptance criteria table, add one in a spec PR",
      ].join("\n")]);
      log(`Commented on issue #${issue} that no spec was found`);
    }
    throw e;
  }
}

// ---- Deploy ----
// The factory only tags the head of main and creates a Release. The production deploy is done by the app's
// GitHub Actions, triggered by the Release, following a fixed procedure (only they hold production credentials).
// The Release is created with gh (a human's token), so it triggers the Actions workflows.
const TAG_PREFIX = "deploy-";

async function deploy(appName) {
  const app = loadApp(appName);
  const base = app.baseBranch ?? "main";
  setStatus({ stage: "Release" });
  const sha = ghRetry(["api", `repos/${app.repo}/commits/${base}`, "-q", ".sha"]);

  // If this commit already has a Release, don't create another (no double deploys)
  const tags = ghRetry(["api", "--paginate", `repos/${app.repo}/git/matching-refs/tags/${TAG_PREFIX}`,
    "--jq", '.[] | [(.ref | sub("^refs/tags/"; "")), .object.sha] | @tsv'])
    .split("\n").filter(Boolean).map((l) => { const [name, tagSha] = l.split("\t"); return { name, sha: tagSha }; });
  const existing = tags.find((t) => t.sha === sha);
  if (existing) {
    log(`${app.repo}@${sha.slice(0, 7)} is already released (${existing.name}). Nothing to do`);
    return 0;
  }

  // Tags are deploy-YYYYMMDD-N (a per-day sequence number)
  const d = new Date();
  const day = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}`;
  const n = tags.filter((t) => t.name.startsWith(`${TAG_PREFIX}${day}-`)).length + 1;
  const tag = `${TAG_PREFIX}${day}-${n}`;

  const url = sh("gh", ["release", "create", tag, "-R", app.repo, "--target", sha, "--title", tag, "--generate-notes"]);
  log(`Created Release: ${url} (${app.repo}@${sha.slice(0, 7)}). The app's GitHub Actions handle the deploy`);
  return 0;
}

// The working clones (about 700 MB each including node_modules) are recreated on the next run, so remove them when done.
// Leaving them fills the Mac's disk, Docker goes read-only, and builds stop. Used by build, run, holdout and resume
function cleanWork(appName, issue) {
  const app = loadApp(appName);
  for (const name of [`issue-${issue}`, `issue-${issue}-holdout`, `holdout-issue-${issue}`, `spec-judge-${issue}`]) {
    rmSync(join(ROOT, "work", app.name, name), { recursive: true, force: true });
  }
}
async function withCleanup(appName, issue, fn) {
  try {
    return await fn();
  } finally {
    cleanWork(appName, issue);
  }
}

async function build(appName, issue) {
  const code = await holdout(appName, issue);
  if (code !== 0) return code;
  return await run(appName, issue);
}

// Start a PR (by number) or branch in the same container as app and expose it at http://localhost:<port>.
// This avoids running AI-written code directly on the Mac. The DB goes away with the container.
async function preview(appName, ref) {
  const app = loadApp(appName);
  const isPr = /^\d+$/.test(ref);
  const id = isPr ? `pr-${ref}` : ref.replace(/[^A-Za-z0-9_.-]/g, "-");
  const port = process.env.PREVIEW_PORT ?? "8787";
  const ctx = {
    app,
    project: `blindforge-${app.name}-preview-${id}`.toLowerCase(),
    workspace: join(ROOT, "work", app.name, `preview-${id}`),
    reportDir: join(ROOT, "reports", app.name, `preview-${id}`),
  };

  rmSync(ctx.workspace, { recursive: true, force: true });
  mkdirSync(dirname(ctx.workspace), { recursive: true });
  mkdirSync(ctx.reportDir, { recursive: true });
  sh("gh", ["repo", "clone", app.repo, ctx.workspace, "--", "-q"]);
  if (isPr) {
    sh("git", ["-C", ctx.workspace, "fetch", "-q", "origin", `pull/${ref}/head:preview`]);
    sh("git", ["-C", ctx.workspace, "checkout", "-q", "preview"]);
  } else {
    sh("git", ["-C", ctx.workspace, "checkout", "-q", ref]);
  }
  const head = sh("git", ["-C", ctx.workspace, "log", "-1", "--format=%h %s"]);

  log(`Starting ${isPr ? `PR #${ref}` : ref} (${head})… (the first run takes a few minutes)`);
  // Ctrl+C, or a SIGTERM/SIGHUP from whatever started the preview (a closed terminal, a supervisor stopping it), only stops
  // following the container logs, then proceeds to cleanup. Without a handler, SIGTERM ends node before the finally
  // block and leaves the container and its network behind
  let interrupted = false;
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(sig, () => { interrupted = true; });
  try {
    const up = compose(ctx, ["--profile", "preview", "up", "-d", "--build", "--wait", "preview"]);
    if (up.status !== 0) throw new Error("Failed to start. Check `docker compose logs`");
    log(`Started: http://localhost:${port}  (Ctrl+C to stop)`);
    log("Get login codes from the TEST_MODE test endpoint (no email is sent)");
    // An older compose stops following the logs with "No such container" when another project's container goes away
    // (builds running alongside remove theirs all the time). That isn't a reason to stop the preview: follow the logs
    // again while the container is still running, and clean up only on Ctrl+C or when the container itself stopped
    // Logs are read in short windows rather than with `logs -f`: a blocking follow keeps the event loop from seeing a
    // signal sent to node alone (`kill <pid>`), so the preview would never clean up
    let since = new Date().toISOString();
    for (let tick = 0; !interrupted; tick++) {
      await new Promise((r) => setTimeout(r, 1000));
      const until = new Date().toISOString();
      compose(ctx, ["--profile", "preview", "logs", "--since", since, "--until", until, "--no-log-prefix", "preview"]);
      since = until;
      if (interrupted || tick % 5 !== 4) continue;
      const ps = compose(ctx, ["--profile", "preview", "ps", "-q", "--status", "running", "preview"], { capture: true });
      if (!(ps.stdout ?? "").trim()) {
        log("The preview container stopped");
        break;
      }
    }
  } finally {
    log("Stopping and cleaning up…");
    compose(ctx, ["--profile", "preview", "down"], { capture: true });
    rmSync(ctx.workspace, { recursive: true, force: true });
  }
  return 0;
}

// A machine-wide build slot (bin/slots.mjs), taken before anything starts, so the time spent waiting counts toward
// no phase's time limit or stall watchdog. The slot goes back when the process exits
async function takeBuildSlot(command, app, target) {
  if (slotsDisabled(app)) return;
  const n = slotCount(app);
  const inMin = (ms) => `${Math.round(ms / 60_000)}m`;
  const slot = await acquireSlot(join(STATE_DIR, "slots"), {
    n,
    info: { command, app: app.name, target: String(target) },
    onWait: ({ held, n: limit, waitedMs, first, position, waiters }) => {
      if (first) {
        log(`waiting for a free build slot (position ${position} of ${waiters}; ${held.length} in use: ${describeHolders(held)}; at most ${limit} at once)`);
        setStatus({ stage: "waiting-slot" });
      } else {
        log(`still waiting for a build slot (${inMin(waitedMs)}; position ${position} of ${waiters}; in use: ${describeHolders(held)})`);
      }
    },
  });
  setStatus({ slot: slot.k });
  if (current?.stage === "waiting-slot") {
    log(`got build slot ${slot.k + 1}/${slot.n} after waiting ${inMin(slot.waitedMs)}`);
    setStatus({ stage: "preparing", slotWaitMs: slot.waitedMs });
  }
}

const usage = `usage:
  blindforge status [--once]
  blindforge stats <app> [--since <time>|<N>d] [--until <time>|<N>d] [--compare <time>|<commit>] [--slo [--check]] [--json] [--gh] [--state-dir <dir>]
                                          speed and quality numbers from state/ (default: last 7 days); --compare: before / after
  blindforge spec <app> <issue>
  blindforge holdout <app> <issue>
  blindforge run <app> <issue>
  blindforge build <app> <issue>
  blindforge resume <app> <issue>        continue from the issue's open draft PR (e.g. after a spec fix)
  blindforge deploy <app>
  blindforge merge <app> <pr-number>      merge a PR blindforge left for review, then deploy and run the regression check
  blindforge regress <app>                run every hidden test against the base branch; failures go into one issue and the judge triages them
  blindforge queue <app> <issue>... [--parallel N] [--regress-at-end] [--dry-run]   build issues in order, N at once
  blindforge preview <app> <pr-number|branch>   (set the port with PREVIEW_PORT, default 8787)`;

const [cmd, ...rest] = process.argv.slice(2);
const commands = {
  spec: (a, issue) => spec(a, Number(issue)),
  holdout: (a, issue) => withCleanup(a, Number(issue), () => holdout(a, Number(issue))),
  run: (a, issue) => withCleanup(a, Number(issue), () => run(a, Number(issue))),
  build: (a, issue) => withCleanup(a, Number(issue), () => build(a, Number(issue))),
  resume: (a, issue) => withCleanup(a, Number(issue), () => resume(a, Number(issue))),
  deploy: (a) => deploy(a),
  regress: (a) => regress(a),
  preview: (a, ref) => preview(a, ref),
  merge: (a, pr) => mergeReviewed(a, pr),
};
if (cmd === "status") {
  const { statusTui } = await import("./status.mjs");
  await statusTui(ROOT, { once: rest.includes("--once") });
} else if (cmd === "stats") {
  const { statsMain } = await import("./stats.mjs");
  try {
    process.exit(statsMain(ROOT, rest, { loadApp }));
  } catch (e) {
    console.error(e.message);
    process.exit(2);
  }
} else if (cmd === "queue") {
  const { queueMain } = await import("./queue.mjs");
  // Keep the Mac awake between builds too (e.g. while waiting for a dependency)
  if (rest[0]) keepAwake(loadApp(rest[0]));
  queueMain(ROOT, rest, { loadApp }).then((code) => process.exit(code), (e) => {
    console.error(e.message);
    process.exit(1);
  });
} else if (commands[cmd] && rest.length === (cmd === "deploy" || cmd === "regress" ? 1 : 2)) {
  if (cmd !== "preview") startStatus(cmd, loadApp(rest[0]), rest[1] ?? "main");
  // Long commands keep a Mac awake (caffeinate) until they exit
  if (["build", "run", "holdout", "resume", "regress", "queue"].includes(cmd)) keepAwake(loadApp(rest[0]));
  (SLOT_COMMANDS.has(cmd) ? takeBuildSlot(cmd, loadApp(rest[0]), rest[1] ?? "main") : Promise.resolve())
    .then(() => commands[cmd](...rest)).then(
    (code) => {
      setStatus({ stage: "done", result: code === 0 ? "ok" : "failed", finishedAt: new Date().toISOString() });
      process.exit(code);
    },
    (e) => {
      console.error(e.message);
      log(`Error: ${e.message}`);
      setStatus({ stage: "done", result: "error", finishedAt: new Date().toISOString() });
      process.exit(1);
    },
  );
} else {
  console.error(usage);
  process.exit(2);
}
