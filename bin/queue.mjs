// blindforge queue: build several issues of one app in order, up to N at once, without a human starting each one
//
//   blindforge queue <app> <issue>... [--parallel N] [--regress-at-end] [--dry-run]
//   blindforge queue <app> --regress-at-end   (no issues: just the full regression, once nothing else of the app is at work)
//
// - Each issue runs as its own `blindforge build <app> <issue>` child process (detached from the terminal,
//   output in reports/<app>/queue-<runId>/<issue>.log). Merges still go one at a time through the per-app merge lock.
// - N is capped by Docker's memory: floor(docker MemTotal GB / memoryPerBuildGB) (app config, default 4), and by
//   maxParallelBuilds. The queue holds no build slot itself (bin/slots.mjs); each child build takes one, so builds
//   started outside the queue count against the same limit. Slots go first come, first served: before it starts a
//   build, the queue subtracts the held slots and the processes already waiting in line (machineFreeSlots), so a
//   build started by hand while the queue runs gets the next freed slot instead of losing it to the queue's next child.
// - Dependencies come from the issue body (lines starting with "依存", "Depends on" or "Blocked by" — every #N on
//   such a line) and from GitHub's "blocked by" relationships. An open dependency outside the queue is polled until
//   it closes. A dependency inside the queue makes the issue wait for it.
// - One failure doesn't stop the others. A summary is printed at the end.
// - When it drains, a full regression run that "affected" mode put off runs (regress-scope.mjs);
//   --regress-at-end runs one even when none is due. Only when no other build, queue, resume or regress of the app
//   is at work (endRegressAction): a due run is skipped and left to the last one to finish; --regress-at-end waits.
// - Ctrl+C / SIGTERM: stop launching. Running builds keep going (they are detached and finish, merge or open their
//   draft PR as usual); the queue waits for them and records their results. A second Ctrl+C leaves at once
//   (the builds still keep running; `blindforge status` shows them).
//
// The queue's own status: state/<app>-queue-<runId>.json (read by blindforge status)

import { spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  BUILD_PREFIX, DEFAULT_MEMORY_PER_BUILD_GB, describeHolders, dockerMemTotal, HEAVY_PREFIX, listSlots, listTickets, machineFreeSlots,
  memoryPerBuildGB, recordAlive, SLOT_COMMANDS, slotCount, slotsDisabled,
} from "./slots.mjs";
import { ownStartedAt } from "./liveness.mjs";
import { fullRegressDue, fullRunPassedOn, regressMode, runFullRegressIfDue } from "./regress-scope.mjs";

const GH_TIMEOUT_MS = 60_000;
const POLL_DEPS_MS = 3 * 60_000; // how often an open dependency outside the queue is checked again
const TICK_MS = 5_000;
const BUSY_POLL_MS = 60_000; // --regress-at-end: how often to look again while other builds of the app are at work
const BUSY_REMIND_MS = 10 * 60_000; // ... and how often to say so when nothing changed
const SETTLE_MS = 1_000; // between marking this queue as finishing and looking at the others (see othersAtWork)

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
  // No issues with --regress-at-end: only wait until nothing else of the app is at work, then run the full regression
  if (!out.app || (out.issues.length === 0 && !out.regressAtEnd)) throw new Error("give an app and at least one issue (or none with --regress-at-end)");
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
// slotsBusy: the machine's build slots (held or claimed by waiters in line) are what limits it, not --parallel.
// Returns { launch: [issue], waitingFor: {issue: "#N" | "memory" | "slot" | null}, fail: [{issue, reason}] }
export function plan(items, deps, depStates, slots, { cappedByMemory = false, slotsBusy = false } = {}) {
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
    waitingFor[it.issue] = slotsBusy ? "slot" : cappedByMemory ? "memory" : null;
  }
  return { launch, waitingFor, fail };
}

// Other blindforge processes of this app that are still at work, so the full regression at the end of a queue
// should not start now. From the run and queue files in state/ and the slot files in state/slots/:
// "Alive" is alive(pid, record): the pid exists and is still the process that wrote the record (its pidStartedAt, see
// bin/liveness.mjs). A run killed hard keeps no result; once its pid is reused by another process it counts as
// abandoned, not at work.
//   - a run (build, run, resume, holdout, regress) of the app whose file has no result and whose process is alive
//     (this also covers a build still waiting for a build slot)
//   - a queue of the app that has not finished and whose pid is alive. Queues that drain together decide by pid:
//     another queue at its end (endRegress "checking" or "waiting") counts only when its pid is lower than ours, so
//     exactly one of them runs the regression; one that skipped it ("skipped") no longer counts
//   - a held build or heavy slot of the app
// states: parsed state/*.json files. slotHolders: the records of state/slots/*. Returns [{ pid, command, target }]
export function othersAtWork({ app, selfPid, states = [], slotHolders = [], alive = recordAlive }) {
  const out = new Map();
  const add = (pid, command, target) => { if (!out.has(pid)) out.set(pid, { pid, command, target: target ?? "?" }); };
  for (const s of states) {
    if (!s || s.app !== app || s.pid === selfPid || !Number.isInteger(s.pid)) continue;
    if (s.command === "queue") {
      if (s.finishedAt || !alive(s.pid, s)) continue;
      if (s.endRegress === "skipped") continue;
      if ((s.endRegress === "checking" || s.endRegress === "waiting") && s.pid > selfPid) continue;
      add(s.pid, "queue", `pid ${s.pid}`);
    } else if (SLOT_COMMANDS.has(s.command)) {
      if (s.result || !alive(s.pid, s)) continue;
      add(s.pid, s.command, s.target);
    }
  }
  for (const h of slotHolders) {
    if (!h || h.app !== app || h.pid === selfPid || !alive(h.pid, h)) continue;
    add(h.pid, h.command, h.target);
  }
  return [...out.values()];
}

// What the end of a queue does about the full regression run.
//   due: "affected" mode has merges not covered by a full run yet. force: --regress-at-end. others: othersAtWork(...)
// Returns "none" (nothing due, not asked), "run", "skip" (due but others are at work: the last one to finish runs it,
// the count of merges stays in state/<app>.regress-count.json) or "wait" (asked for with --regress-at-end: look again later)
export function endRegressAction({ due, force, others = [] }) {
  if (!due && !force) return "none";
  if (others.length === 0) return "run";
  return force ? "wait" : "skip";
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

// The parsed state/*.json files and the slot records, for othersAtWork
export function readActivity(stateDir) {
  const read = (f) => { try { return JSON.parse(readFileSync(f, "utf8")); } catch { return null; } };
  let names = [];
  try { names = readdirSync(stateDir).filter((f) => f.endsWith(".json")); } catch { /* no state yet */ }
  const states = names.map((f) => read(join(stateDir, f))).filter(Boolean);
  const slotsDir = join(stateDir, "slots");
  const slotHolders = [BUILD_PREFIX, HEAVY_PREFIX].flatMap((prefix) => listSlots(slotsDir, { prefix }).map((x) => x.holder));
  return { states, slotHolders };
}

// The commits at the tip of the base branch of the app and the holdout now ({ app, holdout } full shas), or null
function remoteShas(app) {
  try {
    const tip = (repo) => gh(["api", `repos/${repo}/commits/${app.baseBranch}`, "--jq", ".sha"]).trim();
    return { app: tip(app.repo), holdout: tip(app.holdoutRepo) };
  } catch {
    return null;
  }
}

// Once the queue drains: with regressAfterMerge "affected", the full regression run that was put off
// (runFullRegressIfDue decides whether merges since the last full run need one). --regress-at-end runs it
// even when nothing is due. The run is a `blindforge regress <app>` child process. Returns its exit code or null.
// While other builds of the app are at work (othersAtWork) a due run is skipped, and --regress-at-end waits for them
// (endRegressAction). mark(stage) records the stage in the queue file, for the other queues
async function regressAtEnd(root, app, { force, log, mark, isStopping, sleep }) {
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
  const affected = regressMode(app) === "affected";
  const isDue = () => affected && fullRegressDue(app, { stateDir });
  if (!isDue() && !force) return null;
  mark("checking");
  await sleep(SETTLE_MS); // let a queue draining at the same moment mark itself too, so the pid order decides
  let lastNote = null;
  let lastSaid = "";
  for (;;) {
    const due = isDue();
    const { states, slotHolders } = readActivity(stateDir);
    const others = othersAtWork({ app: app.name, selfPid: process.pid, states, slotHolders });
    const action = endRegressAction({ due, force, others });
    const busy = others.map((o) => (o.command === "queue" ? `queue (pid ${o.pid})` : describeHolders([o]))).join(", ");
    if (action === "none") return null;
    if (action === "skip") {
      mark("skipped");
      log(`regress: full run skipped: other builds of ${app.name} are still at work (${busy}). The last one to finish runs it, or run blindforge regress ${app.name}`);
      return null;
    }
    if (action === "run") {
      // Asked for (--regress-at-end) but not due, and the last full run passed on the very commits of the app and the
      // holdout that are there now (another queue ran it): a second run would only repeat it
      if (!due && force && fullRunPassedOn(app.name, remoteShas(app), { stateDir })) {
        mark("skipped");
        log(`regress: full run skipped: the last full run already passed on the current ${app.baseBranch} of the app and the holdout`);
        return null;
      }
      mark("running");
      const code = due ? await runFullRegressIfDue(app, runRegress, { stateDir, log }) : null;
      return code === null && force ? runRegress(app.name) : code;
    }
    // "wait" (--regress-at-end)
    if (isStopping()) {
      log("regress: stopped while waiting for the other builds; not running it");
      return null;
    }
    if (lastNote === null || busy !== lastSaid || Date.now() - lastNote >= BUSY_REMIND_MS) {
      if (lastNote === null) mark("waiting");
      log(`regress: waiting for other builds of ${app.name} to finish before the full run (${busy}); checking every ${BUSY_POLL_MS / 1000}s`);
      lastNote = Date.now();
      lastSaid = busy;
    }
    await sleep(BUSY_POLL_MS);
  }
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
  const perBuildGB = memoryPerBuildGB(app);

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
  // maxParallelBuilds caps it too. Each build still takes a machine-wide build slot (bin/slots.mjs), so builds started
  // outside this queue count as well: a build launched here waits for a slot when they hold them all
  if (app.maxParallelBuilds > 0 && cap.effective > app.maxParallelBuilds) {
    say(`--parallel ${cap.effective} capped to ${app.maxParallelBuilds} (maxParallelBuilds)`);
    cap = { ...cap, effective: app.maxParallelBuilds };
  }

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
    command: "queue", app: app.name, pid: process.pid, pidStartedAt: ownStartedAt(), startedAt, parallel: cap.effective,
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

  if (opts.issues.length) log(`queue: ${opts.issues.map((n) => `#${n}`).join(" ")} (${cap.effective} at a time${cap.cappedByMemory ? `, capped by Docker memory ${cap.memGB.toFixed(1)} GB` : ""})`);
  else log("queue: no issues; waiting for the other work on the app to finish, then running the full regression");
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

  // The machine's free build slots (bin/slots.mjs), minus the processes waiting in line for one
  const slotsOn = !slotsDisabled(app);
  const slotN = slotsOn ? slotCount(app, () => (Number.isFinite(cap.memGB) ? cap.memGB * 1024 ** 3 : dockerMemTotal())) : 0;
  const machineSlots = () => {
    const slotsDir = join(stateDir, "slots");
    return machineFreeSlots({
      n: slotN,
      holders: listSlots(slotsDir, { prefix: BUILD_PREFIX }).map((x) => x.holder).filter((h) => h && recordAlive(h.pid, h)),
      tickets: listTickets(slotsDir, { prefix: BUILD_PREFIX }).filter((t) => t.alive),
      ownPids: [...children.values()].filter((ch) => ch.code === undefined).map((ch) => ch.pid),
    });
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
      // First come, first served: don't start a build that would take a freed slot ahead of a process already waiting
      const byQueue = cap.effective - children.size;
      const byMachine = slotsOn ? machineSlots() : Infinity;
      const p = plan(q.items, deps, depStates, Math.min(byQueue, byMachine), { cappedByMemory: cap.cappedByMemory, slotsBusy: byMachine < byQueue });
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
  if (!stopping) {
    regressCode = (await regressAtEnd(root, app, {
      force: opts.regressAtEnd,
      log,
      mark: (stage) => { q.endRegress = stage; save(); },
      isStopping: () => stopping,
      sleep: (ms) => new Promise((r) => { wake = r; setTimeout(r, ms); }),
    })) ?? 0;
  }

  q.result = stopping ? "interrupted" : failed.length || left.length || regressCode ? "failed" : "ok";
  q.finishedAt = new Date().toISOString();
  save();
  return q.result === "ok" ? 0 : 1;
}
