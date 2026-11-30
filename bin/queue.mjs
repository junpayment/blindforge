// blindforge queue: build several issues of one app in order, up to N at once, without a human starting each one
//
//   blindforge queue <app> <issue>... [--parallel N] [--regress-at-end] [--dry-run]
//
// - Each issue runs as its own `blindforge build <app> <issue>` child process (detached from the terminal,
//   output in reports/<app>/queue-<runId>/<issue>.log). Merges still go one at a time through the per-app merge lock.
// - N is capped by Docker's memory: floor(docker MemTotal GB / memoryPerBuildGB) (app config, default 4).
// - Dependencies come from the issue body (lines starting with "依存", "Depends on" or "Blocked by" — every #N on
//   such a line) and from GitHub's "blocked by" relationships. An open dependency outside the queue is polled until
//   it closes. A dependency inside the queue makes the issue wait for it.
// - One failure doesn't stop the others. A summary is printed at the end.
// - When it drains, a full regression run that "affected" mode put off runs (regress-scope.mjs);
//   --regress-at-end runs one even when none is due.
// - Ctrl+C / SIGTERM: stop launching. Running builds keep going (they are detached and finish, merge or open their
//   draft PR as usual); the queue waits for them and records their results. A second Ctrl+C leaves at once
//   (the builds still keep running; `blindforge status` shows them).
//
// The queue's own status: state/<app>-queue-<runId>.json (read by blindforge status)

import { spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnLimited } from "./stall.mjs";
import { regressMode, runFullRegressIfDue } from "./regress-scope.mjs";

const DEFAULT_MEMORY_PER_BUILD_GB = 4;
const DOCKER_INFO_TIMEOUT_MS = 20_000;
const GH_TIMEOUT_MS = 60_000;
const POLL_DEPS_MS = 3 * 60_000; // how often an open dependency outside the queue is checked again
const TICK_MS = 5_000;

// ---- Pure helpers (tested in test/queue.test.mjs) ----

const DEP_LINE = /^\s*(?:[-*>]\s*)*(?:\*\*|__)?\s*(?:依存|depends\s+on|blocked\s+by)/i;

// Issue numbers this issue depends on, from its body. Any #N on a line that starts with
// "依存" / "Depends on" / "Blocked by" (list markers and bold are allowed in front)
export function parseDependencies(body, self) {
  const deps = new Set();
  for (const line of String(body ?? "").split(/\r?\n/)) {
    if (!DEP_LINE.test(line)) continue;
    for (const m of line.matchAll(/(?<![\w/])#(\d+)\b/g)) deps.add(m[1]);
  }
  if (self != null) deps.delete(String(self));
  return [...deps].sort((a, b) => Number(a) - Number(b));
}

export function parseArgs(argv) {
  const out = { app: undefined, issues: [], parallel: 1, regressAtEnd: false, dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--parallel") out.parallel = Number(argv[++i]);
    else if (a.startsWith("--parallel=")) out.parallel = Number(a.slice("--parallel=".length));
    else if (a === "--regress-at-end") out.regressAtEnd = true;
    else if (a === "--dry-run") out.dryRun = true;
    else if (a.startsWith("--")) throw new Error(`unknown option: ${a}`);
    else if (out.app === undefined) out.app = a;
    else out.issues.push(a.replace(/^#/, ""));
  }
  if (!out.app || out.issues.length === 0) throw new Error("give an app and at least one issue");
  if (!Number.isInteger(out.parallel) || out.parallel < 1) throw new Error("--parallel takes a whole number of 1 or more");
  for (const n of out.issues) if (!/^\d+$/.test(n)) throw new Error(`not an issue number: ${n}`);
  const seen = new Set();
  out.issues = out.issues.filter((n) => (seen.has(n) ? false : seen.add(n)));
  return out;
}

// How many builds may run at once: the requested N, capped by Docker's memory
export function capacity(requested, memTotalBytes, perBuildGB = DEFAULT_MEMORY_PER_BUILD_GB) {
  const memGB = memTotalBytes / 1024 ** 3;
  const byMemory = Math.floor(memGB / perBuildGB);
  return { effective: Math.min(requested, byMemory), byMemory, memGB, cappedByMemory: byMemory < requested };
}

// A cycle among issues inside the queue (they would wait for each other forever), or null
export function findCycle(deps) {
  const state = new Map(); // issue -> "visiting" | "done"
  const stack = [];
  const visit = (n) => {
    if (state.get(n) === "done") return null;
    if (state.get(n) === "visiting") return [...stack.slice(stack.indexOf(n)), n];
    state.set(n, "visiting");
    stack.push(n);
    for (const d of deps[n] ?? []) {
      if (!(d in deps)) continue;
      const c = visit(d);
      if (c) return c;
    }
    stack.pop();
    state.set(n, "done");
    return null;
  };
  for (const n of Object.keys(deps)) {
    const c = visit(n);
    if (c) return c;
  }
  return null;
}

// Decide what to do now. items: the queue's items (in the order given). deps: issue -> [dep issue].
// depStates: dep issue -> "open" | "closed" | "unknown" (from GitHub). slots: builds that may start now.
// Returns { launch: [issue], waitingFor: {issue: "#N" | "memory" | null}, fail: [{issue, reason}] }
export function plan(items, deps, depStates, slots, { cappedByMemory = false } = {}) {
  const byIssue = Object.fromEntries(items.map((it) => [it.issue, it]));
  const launch = [];
  const waitingFor = {};
  const fail = [];
  let free = slots;
  for (const it of items) {
    if (it.status !== "waiting") continue;
    let blocker = null;
    let broken = null;
    for (const d of deps[it.issue] ?? []) {
      const q = byIssue[d];
      if (q) {
        // In the queue: wait for it. Merged counts as done. A PR left for a human (exception) counts once the issue closes.
        // A draft or a failure won't close it by itself, so this issue can't go on
        if (q.status === "waiting" || q.status === "running") { blocker = `#${d}`; break; }
        if (q.result === "merged") continue;
        if (q.result === "exception" && depStates[d] === "closed") continue;
        if (q.result === "exception") { blocker = `#${d}`; break; }
        broken = `dependency #${d} ended ${q.result ?? q.status}`;
        break;
      }
      if (depStates[d] !== "closed") { blocker = `#${d}`; break; }
    }
    if (broken) { fail.push({ issue: it.issue, reason: broken }); continue; }
    if (blocker) { waitingFor[it.issue] = blocker; continue; }
    if (free > 0) { launch.push(it.issue); free--; continue; }
    waitingFor[it.issue] = cappedByMemory ? "memory" : null;
  }
  return { launch, waitingFor, fail };
}

// What a finished build came to, from its exit code and its state file (state/<app>-build-<issue>-*.json)
export function classify(code, childState) {
  const msgs = (childState?.events ?? []).map((e) => e.msg);
  const has = (re) => msgs.some((m) => re.test(m));
  if (code === 0) {
    if (has(/waiting for (approval|a human)/)) return "exception";
    if (has(/^Merged: /)) return "merged";
    return childState ? "merged" : "exception";
  }
  if (has(/Draft( PR)?: /)) return "draft";
  return "failed";
}

// ---- Side effects ----

function dockerMemTotal() {
  const res = spawnLimited("docker", ["info", "--format", "{{.MemTotal}}"], { encoding: "utf8", timeout: DOCKER_INFO_TIMEOUT_MS });
  if (res.error?.code === "ETIMEDOUT") throw new Error(`docker info did not answer within ${DOCKER_INFO_TIMEOUT_MS / 1000}s. Is Docker running?`);
  if (res.error) throw new Error(`could not run docker: ${res.error.message}`);
  const bytes = Number(String(res.stdout).trim());
  if (res.status !== 0 || !Number.isFinite(bytes) || bytes <= 0) {
    throw new Error(`docker info failed: ${(res.stderr || res.stdout || "").trim() || `exit ${res.status}`}. Is Docker running?`);
  }
  return bytes;
}

function gh(args) {
  const res = spawnSync("gh", args, { encoding: "utf8", timeout: GH_TIMEOUT_MS });
  if (res.status !== 0 || res.error) throw new Error((res.stderr || res.error?.message || `gh exited ${res.status}`).trim());
  return res.stdout;
}

// Body, state and GitHub "blocked by" issues of one issue
function fetchIssue(repo, n) {
  const { body, state } = JSON.parse(gh(["issue", "view", n, "-R", repo, "--json", "body,state"]));
  const deps = new Set(parseDependencies(body, n));
  try {
    const blockedBy = JSON.parse(gh(["api", `repos/${repo}/issues/${n}/dependencies/blocked_by`, "--jq", "[.[] | {number, state}]"]));
    for (const b of blockedBy) if (String(b.number) !== n) deps.add(String(b.number));
  } catch {
    // Older GitHub or no access to the relationships: the body is enough
  }
  return { state, deps: [...deps].sort((a, b) => Number(a) - Number(b)) };
}

function issueState(repo, n) {
  try {
    return JSON.parse(gh(["issue", "view", n, "-R", repo, "--json", "state"])).state === "CLOSED" ? "closed" : "open";
  } catch {
    return "unknown";
  }
}

// The build's state file: the newest state/<app>-build-<issue>-*.json written by that pid
function findChildState(stateDir, app, issue, pid) {
  if (!existsSync(stateDir)) return null;
  const prefix = `${app}-build-${issue}-`;
  for (const f of readdirSync(stateDir).filter((x) => x.startsWith(prefix) && x.endsWith(".json")).sort().reverse()) {
    try {
      const s = JSON.parse(readFileSync(join(stateDir, f), "utf8"));
      if (s.pid === pid) return { file: join(stateDir, f), state: s };
    } catch {
      // being written; try again next tick
    }
  }
  return null;
}

// Once the queue drains: with regressAfterMerge "affected", the full regression run that was put off
// (runFullRegressIfDue decides whether merges since the last full run need one). --regress-at-end runs it
// even when nothing is due. The run is a `blindforge regress <app>` child process. Returns its exit code or null
async function regressAtEnd(root, app, { force, log }) {
  const runRegress = (appName) => new Promise((done) => {
    log(`running blindforge regress ${appName}`);
    const child = spawn(process.execPath, [join(root, "bin", "blindforge.mjs"), "regress", appName], { cwd: root, stdio: "inherit" });
    child.on("exit", (code, signal) => {
      log(`regress exited ${code ?? signal}`);
      done(code ?? 1);
    });
    child.on("error", (e) => {
      log(`could not start regress: ${e.message}`);
      done(1);
    });
  });
  const stateDir = join(root, "state");
  const code = regressMode(app) === "affected" ? await runFullRegressIfDue(app, runRegress, { stateDir, log }) : null;
  if (code === null && force) return runRegress(app.name);
  return code;
}

export async function queueMain(root, argv, { loadApp }) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    console.error(`${e.message}\nusage: blindforge queue <app> <issue>... [--parallel N] [--regress-at-end] [--dry-run]`);
    return 2;
  }
  const app = loadApp(opts.app);
  const perBuildGB = Number(app.memoryPerBuildGB ?? DEFAULT_MEMORY_PER_BUILD_GB);
  if (!(perBuildGB > 0)) throw new Error(`memoryPerBuildGB must be a positive number (got ${app.memoryPerBuildGB})`);

  const stateDir = join(root, "state");
  const startedAt = new Date().toISOString();
  const runId = startedAt.replace(/[:.]/g, "-");
  const say = (msg) => console.log(`\x1b[36m[blindforge queue]\x1b[0m ${msg}`);

  // Capacity from Docker's memory
  let cap;
  try {
    cap = capacity(opts.parallel, dockerMemTotal(), perBuildGB);
  } catch (e) {
    if (!opts.dryRun) throw e;
    say(`(dry run) ${e.message}; assuming --parallel ${opts.parallel}`);
    cap = { effective: opts.parallel, byMemory: Infinity, memGB: NaN, cappedByMemory: false };
  }
  if (cap.effective < 1) {
    throw new Error(`Docker has ${cap.memGB.toFixed(1)} GB of memory, less than one build needs (memoryPerBuildGB: ${perBuildGB}). Give Docker more memory or lower memoryPerBuildGB`);
  }
  if (cap.cappedByMemory) say(`--parallel ${opts.parallel} capped to ${cap.effective} (Docker ${cap.memGB.toFixed(1)} GB / ${perBuildGB} GB per build)`);

  // Dependencies
  const deps = {};
  for (const n of opts.issues) {
    const info = fetchIssue(app.repo, n);
    deps[n] = info.deps;
    if (info.state === "CLOSED") say(`#${n} is already closed; building it anyway`);
  }
  const cycle = findCycle(deps);
  if (cycle) throw new Error(`dependency cycle inside the queue: ${cycle.map((n) => `#${n}`).join(" → ")}`);
  const outside = [...new Set(Object.values(deps).flat().filter((d) => !(d in deps)))];
  const depStates = {};
  const refreshDeps = () => {
    for (const d of outside) if (depStates[d] !== "closed") depStates[d] = issueState(app.repo, d);
    // Queue items that ended as an exception PR count once a human merges it and the issue closes
    for (const it of q.items) if (it.result === "exception") depStates[it.issue] = issueState(app.repo, it.issue);
  };

  const q = {
    file: join(stateDir, `${app.name}-queue-${runId}.json`),
    command: "queue", app: app.name, pid: process.pid, startedAt, parallel: cap.effective,
    items: opts.issues.map((issue) => ({
      issue, status: "waiting", waitingFor: null, startedAt: null, finishedAt: null, result: null, stateFile: null,
    })),
    events: [],
  };

  if (opts.dryRun) {
    refreshDeps();
    say(`(dry run) ${app.name}: ${opts.issues.length} issues, ${cap.effective} at a time`);
    for (const n of opts.issues) {
      const ds = deps[n].map((d) => (d in deps ? `#${d} (in queue)` : `#${d} (${depStates[d]})`));
      say(`  #${n}${ds.length ? `  depends on ${ds.join(", ")}` : ""}`);
    }
    // Simulate: every build merges, open outside dependencies stay open
    const sim = q.items.map((it) => ({ ...it }));
    for (let wave = 1; sim.some((it) => it.status === "waiting"); wave++) {
      const p = plan(sim, deps, depStates, cap.effective);
      if (p.launch.length === 0) {
        for (const it of sim.filter((x) => x.status === "waiting")) say(`  waits for ${p.waitingFor[it.issue] ?? "?"}: #${it.issue}`);
        break;
      }
      say(`  wave ${wave}: ${p.launch.map((n) => `#${n}`).join(", ")}`);
      for (const n of p.launch) Object.assign(sim.find((x) => x.issue === n), { status: "done", result: "merged" });
    }
    return 0;
  }

  mkdirSync(stateDir, { recursive: true });
  const logDir = join(root, "reports", app.name, `queue-${runId}`);
  mkdirSync(logDir, { recursive: true });
  const save = () => {
    q.updatedAt = new Date().toISOString();
    writeFileSync(q.file, JSON.stringify(q, null, 2));
  };
  const log = (msg) => {
    say(msg);
    q.events.push({ at: new Date().toISOString(), msg: String(msg) });
    save();
  };
  const item = (n) => q.items.find((it) => it.issue === n);

  log(`queue: ${opts.issues.map((n) => `#${n}`).join(" ")} (${cap.effective} at a time${cap.cappedByMemory ? `, capped by Docker memory ${cap.memGB.toFixed(1)} GB` : ""})`);
  for (const n of opts.issues) if (deps[n].length) log(`#${n} depends on ${deps[n].map((d) => `#${d}`).join(", ")}`);

  // Ctrl+C / SIGTERM: stop launching; the running builds carry on (they are in their own process group)
  let stopping = false;
  let wake = () => {};
  const onSignal = (sig) => {
    if (stopping) {
      log(`${sig} again: leaving now. Running builds keep going on their own`);
      q.result = "interrupted";
      q.finishedAt = new Date().toISOString();
      save();
      process.exit(130);
    }
    stopping = true;
    log(`${sig}: launching no more builds. Waiting for the running ones to finish (${sig} again to leave them running and exit)`);
    wake();
  };
  process.on("SIGINT", () => onSignal("SIGINT"));
  process.on("SIGTERM", () => onSignal("SIGTERM"));

  const children = new Map(); // issue -> { pid, code? }
  const launch = (n) => {
    const it = item(n);
    const logFile = join(logDir, `${n}.log`);
    const fd = openSync(logFile, "a");
    // BLINDFORGE_QUEUE_BUILD swaps in another script for the build (for testing the queue without real builds)
    const script = process.env.BLINDFORGE_QUEUE_BUILD || join(root, "bin", "blindforge.mjs");
    const child = spawn(process.execPath, [script, "build", app.name, n], {
      cwd: root, detached: true, stdio: ["ignore", fd, fd],
    });
    closeSync(fd);
    const ch = { pid: child.pid, code: undefined };
    children.set(n, ch);
    child.on("exit", (code, signal) => {
      ch.code = code ?? (signal ? 128 : 1);
      wake();
    });
    child.on("error", (e) => {
      ch.code = 1;
      log(`#${n}: could not start the build: ${e.message}`);
      wake();
    });
    Object.assign(it, { status: "running", waitingFor: null, startedAt: new Date().toISOString() });
    log(`#${n}: build started (pid ${child.pid}, log ${logFile})`);
  };

  let lastDepPoll = 0;
  for (;;) {
    // Builds that ended
    for (const [n, ch] of children) {
      const it = item(n);
      const found = findChildState(stateDir, app.name, n, ch.pid);
      if (found && it.stateFile !== found.file) { it.stateFile = found.file; save(); }
      if (ch.code === undefined) continue;
      children.delete(n);
      const result = classify(ch.code, found?.state);
      Object.assign(it, { status: result === "failed" ? "failed" : "done", result, finishedAt: new Date().toISOString() });
      log(`#${n}: ${result} (exit ${ch.code})${found?.state?.pr ? ` ${found.state.pr}` : ""}`);
    }

    const waiting = q.items.filter((it) => it.status === "waiting");
    if (children.size === 0 && (waiting.length === 0 || stopping)) break;

    if (!stopping && waiting.length > 0) {
      if (Date.now() - lastDepPoll >= POLL_DEPS_MS) {
        refreshDeps();
        lastDepPoll = Date.now();
      }
      const p = plan(q.items, deps, depStates, cap.effective - children.size, { cappedByMemory: cap.cappedByMemory });
      for (const f of p.fail) {
        Object.assign(item(f.issue), { status: "failed", result: "failed", waitingFor: null, finishedAt: new Date().toISOString() });
        log(`#${f.issue}: not built: ${f.reason}`);
      }
      let changed = false;
      for (const [n, w] of Object.entries(p.waitingFor)) {
        if (item(n).waitingFor !== w) {
          item(n).waitingFor = w;
          changed = true;
          if (w?.startsWith("#")) log(`#${n}: waiting for ${w}`);
        }
      }
      if (changed) save();
      for (const n of p.launch) launch(n);
      // Nothing running, nothing to start, only outside dependencies left: poll GitHub without spinning
      if (children.size === 0 && p.launch.length === 0 && p.fail.length === 0) {
        await new Promise((r) => { wake = r; setTimeout(r, Math.max(TICK_MS, POLL_DEPS_MS - (Date.now() - lastDepPoll))); });
        continue;
      }
    }
    await new Promise((r) => { wake = r; setTimeout(r, TICK_MS); });
  }

  // Summary
  const left = q.items.filter((it) => it.status === "waiting");
  const failed = q.items.filter((it) => it.result === "draft" || it.result === "failed");
  console.log("\nqueue summary:");
  for (const it of q.items) {
    console.log(`  #${it.issue.padEnd(6)} ${(it.result ?? (it.status === "waiting" ? "not started" : it.status)).padEnd(11)} ${it.stateFile ?? ""}`);
  }
  log(`queue finished: ${q.items.filter((it) => it.result === "merged").length} merged, ${q.items.filter((it) => it.result === "exception").length} waiting for a human, ${failed.length} failed${left.length ? `, ${left.length} not started` : ""}`);

  let regressCode = 0;
  if (!stopping) regressCode = (await regressAtEnd(root, app, { force: opts.regressAtEnd, log })) ?? 0;

  q.result = stopping ? "interrupted" : failed.length || left.length || regressCode ? "failed" : "ok";
  q.finishedAt = new Date().toISOString();
  save();
  return q.result === "ok" ? 0 : 1;
}
