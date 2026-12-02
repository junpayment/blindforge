// blindforge status: a TUI showing what the factory is doing (no dependencies)
//
// Every second it reads
// - state/*.json (the status of each run, written by blindforge.mjs)
// - docker's blindforge-* projects (the containers running now) and docker stats traffic (bin/network.mjs)
// - the tail of the running AI's stream-json log (agent.jsonl)
// and redraws every 0.125 seconds to animate the traffic arrows.
//
//   ↑↓ / j k : select   enter : show / hide details   q / Ctrl+C : quit

import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { isSameProcessAlive } from "./liveness.mjs";
import { listApps, NetMonitor, renderNetwork } from "./network.mjs";
import { progressLabel, readProgress, renderProgress } from "./holdout-progress.mjs";
import {
  appSettings, attemptHistory, attemptLabel, estimate, isQueue, lastRunActivity, NO_COLORS, pipeline, renderActivity, renderEstimate,
  renderHistory, renderPipeline, renderQueue, stageLabel, timeline,
} from "./progress.mjs";

// NO_COLOR (https://no-color.org): no escape codes; the symbols (✓ ▶ ○ ✗ !) still carry the meaning
const c = process.env.NO_COLOR ? NO_COLORS : {
  reset: "\x1b[0m", bold: "\x1b[1m", dim: "\x1b[2m", inverse: "\x1b[7m",
  red: "\x1b[31m", green: "\x1b[32m", yellow: "\x1b[33m", blue: "\x1b[34m", cyan: "\x1b[36m",
};
// Count wide (CJK, full-width, emoji) characters as 2 columns. Symbols like ✓ ▶ › take 1
const WIDE = /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6\u{1f300}-\u{1faff}\u{20000}-\u{3fffd}]/u;
const width = (s) => [...s.replace(/\x1b\[[0-9;]*m/g, "")].reduce((n, ch) => n + (WIDE.test(ch) ? 2 : 1), 0);
const pad = (s, n) => s + " ".repeat(Math.max(0, n - width(s)));
const truncate = (s, n) => {
  let out = "";
  for (const ch of s) {
    if (width(out + ch) > n - 1) return `${out}…`;
    out += ch;
  }
  return out;
};

const duration = (from, to = Date.now()) => {
  const sec = Math.max(0, Math.floor((to - new Date(from).getTime()) / 1000));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return h ? `${h}h${String(m).padStart(2, "0")}m` : `${m}m${String(s).padStart(2, "0")}s`;
};
const clock = (iso) => new Date(iso).toLocaleTimeString("en-US", { hour12: false });

// Is the process that wrote a run / queue file still running? Not just its pid: a pid reused by another process (a
// build killed hard, then the OS handed its pid on) counts as gone, so the run shows as interrupted (bin/liveness.mjs)
const alive = (record) => isSameProcessAlive(record);

function readStates(root) {
  const dir = join(root, "state");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .map((f) => {
      try {
        return JSON.parse(readFileSync(join(dir, f), "utf8"));
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

function readRuns(states) {
  return states
    .filter((s) => !isQueue(s) && s.startedAt)
    .map((s) => {
      try {
        s.running = !s.result && alive(s);
        if (!s.result && !s.running) s.result = "interrupted";
        return s;
      } catch {
        return null;
      }
    })
    .filter(Boolean)
    .sort((a, b) => (a.running === b.running ? b.startedAt.localeCompare(a.startedAt) : a.running ? -1 : 1));
}

function readContainers() {
  const res = spawnSync(
    "docker",
    ["ps", "--filter", "label=com.docker.compose.project", "--format",
      '{{.Label "com.docker.compose.project"}}\t{{.Label "com.docker.compose.service"}}\t{{.Status}}\t{{.Names}}'],
    { encoding: "utf8" },
  );
  if (res.status !== 0) return null;
  return res.stdout.split("\n").filter(Boolean)
    .map((l) => { const [project, service, status, name] = l.split("\t"); return { project, service, status, name }; })
    .filter((x) => x.project.startsWith("blindforge-"));
}

// Pull what the AI did recently from the tail of agent.jsonl
function agentActivity(reportDir, limit) {
  const file = reportDir && join(reportDir, "agent.jsonl");
  if (!file || !existsSync(file)) return [];
  const size = statSync(file).size;
  const text = readFileSync(file, "utf8").slice(Math.max(0, size - 200_000));
  const items = [];
  for (const line of text.split("\n")) {
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (e.type !== "assistant") continue;
    for (const part of e.message?.content ?? []) {
      if (part.type === "tool_use") {
        const i = part.input ?? {};
        const arg = i.file_path ?? i.command ?? i.pattern ?? i.path ?? i.url ?? "";
        items.push(`${c.cyan}${part.name}${c.reset} ${String(arg).replace(/\s+/g, " ")}`);
      } else if (part.type === "text" && part.text.trim()) {
        items.push(`${c.dim}${part.text.trim().replace(/\s+/g, " ")}${c.reset}`);
      }
    }
  }
  return items.slice(-limit);
}

const resultLabel = (r) =>
  r.running ? `${c.yellow}● running${c.reset}`
  : r.result === "ok" ? `${c.green}✓ done${c.reset}`
  : r.result === "failed" ? `${c.red}✗ failed${c.reset}`
  : r.result === "error" ? `${c.red}✗ error${c.reset}`
  : `${c.dim}– interrupted${c.reset}`;

// The flaky ledger written by blindforge (state/flaky.jsonl): tests that passed only on retry or failed when repeated.
// Counts per app and ID over the last 30 days, most frequent first
function readFlaky(root) {
  const file = join(root, "state", "flaky.jsonl");
  if (!existsSync(file)) return [];
  const since = Date.now() - 30 * 24 * 3600 * 1000;
  const byId = new Map();
  for (const line of readFileSync(file, "utf8").split("\n")) {
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (new Date(e.at).getTime() < since) continue;
    const key = `${e.app} ${e.id}`;
    const x = byId.get(key) ?? { app: e.app, id: e.id, title: e.title, count: 0, last: e.at };
    x.count += 1;
    if (e.at > x.last) x.last = e.at;
    byId.set(key, x);
  }
  return [...byId.values()].sort((a, b) => b.count - a.count || b.last.localeCompare(a.last));
}

// Load the state (files and docker ps). Called less often than the redraw (animation)
// Queues (blindforge queue) that still have work, or ran in the last hour
function readQueues(states) {
  return states.filter(isQueue)
    .map((q) => ({ ...q, alive: alive(q) }))
    .filter((q) => q.alive || q.items.some((x) => x.status === "waiting" || x.status === "running") ||
      Date.now() - new Date(q.startedAt).getTime() < 3600_000)
    .sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)));
}

function collect(root) {
  const states = readStates(root);
  const runs = readRuns(states);
  const settings = Object.fromEntries([...new Set(runs.map((r) => r.app))].map((app) => [app, appSettings(root, app)]));
  return { runs, queues: readQueues(states), settings, containers: readContainers(), apps: listApps(root), flaky: readFlaky(root) };
}

// The pipeline strip of a run (✓ done ▶ now ○ not yet ✗ failed ■ stopped)
const strip = (r, settings, max) => {
  const now = Date.now();
  return renderPipeline(pipeline(r, { now, regressAfterMerge: settings[r.app]?.regressAfterMerge }), { c, max, width });
};

function render(root, state, data, { monitor, frame = 0, animate = true } = {}) {
  const cols = process.stdout.columns || 100;
  const rows = process.stdout.rows || 30;
  const { runs, containers, apps, flaky = [], queues = [], settings = {} } = data;
  state.selected = Math.min(state.selected, Math.max(0, runs.length - 1));
  const out = [];
  const line = (s = "") => out.push(truncate(s, cols + 20));

  line(`${c.bold}blindforge${c.reset}  ${c.dim}${new Date().toLocaleString("en-US", { hour12: false })}${c.reset}` +
    `${" ".repeat(Math.max(1, cols - 68))}${c.dim}↑↓ select  enter details  q quit${c.reset}`);
  line();

  // The list of runs
  line(`${c.bold}Runs${c.reset}`);
  if (runs.length === 0) line(`  ${c.dim}(no runs yet)${c.reset}`);
  const listRows = Math.max(3, Math.min(runs.length, state.detail ? 8 : rows - 12));
  const start = Math.max(0, Math.min(state.selected - Math.floor(listRows / 2), runs.length - listRows));
  for (const [i, r] of runs.slice(start, start + listRows).entries()) {
    const idx = start + i;
    const attempt = r.attempt ? attemptLabel(r.attempt, r) : "";
    const row = [
      pad(resultLabel(r), 14),
      pad(`${r.app} #${r.target}`, 14),
      pad(r.command, 8),
      pad(r.running ? (r.stage === "holdout" ? progressLabel(readProgress(r.reportDir)) : stageLabel(r.stage)) : (r.pr ? r.pr.replace(/.*\/pull\//, "PR #") : stageLabel(r.stage)), 18),
      pad(attempt, 6),
      pad(duration(r.startedAt, r.finishedAt ? new Date(r.finishedAt).getTime() : r.running ? Date.now() : new Date(r.updatedAt).getTime()), 8),
      `${c.dim}${clock(r.startedAt)}${c.reset}`,
    ].join(" ");
    line(idx === state.selected ? `${c.inverse}▶ ${row}${c.reset}` : `  ${row}`);
    if (r.running) line(`    ${strip(r, settings, cols - 6)}`);
  }
  line();

  // Queues (blindforge queue): what's waiting, and for what
  if (queues.length > 0) {
    line(`${c.bold}Queue${c.reset}`);
    for (const q of queues.slice(0, 3)) for (const l of renderQueue(q, { c, alive: q.alive })) line(l);
    line();
  }

  // Containers and traffic (per issue; arrows point from the side that connects to the side that answers, » moves while data flows)
  line(`${c.bold}Containers and traffic${c.reset}`);
  if (containers === null) line(`  ${c.red}can't connect to docker${c.reset}`);
  else if (containers.length === 0) line(`  ${c.dim}(nothing running)${c.reset}`);
  else for (const l of renderNetwork(containers, { apps, monitor, frame, animate, width, pad })) line(l);

  // Flaky tests (last 30 days). Two or more and blindforge opens an issue in the holdout repo
  if (flaky.length > 0) {
    line();
    line(`${c.bold}Flaky tests${c.reset} ${c.dim}(last 30 days)${c.reset}`);
    for (const f of flaky.slice(0, 5)) {
      const mark = f.count >= 2 ? `${c.red}×${f.count}${c.reset}` : `${c.yellow}×${f.count}${c.reset}`;
      line(`  ${mark} ${f.app} ${truncate(f.title ?? f.id, cols - 30)} ${c.dim}${clock(f.last)}${c.reset}`);
    }
    if (flaky.length > 5) line(`  ${c.dim}…and ${flaky.length - 5} more${c.reset}`);
  }

  // Details
  const r = runs[state.selected];
  if (state.detail && r) {
    line();
    line(`${c.bold}Details${c.reset}  ${r.app} #${r.target} ${r.command}  ${c.dim}${r.file ?? ""}${c.reset}`);
    if (r.pr) line(`  PR: ${c.blue}${r.pr}${c.reset}`);
    if (r.reportDir) line(`  Report: ${c.dim}${r.reportDir}${c.reset}`);
    line(`  ${strip(r, settings, cols - 4)}`);
    if (r.running) {
      const est = renderEstimate(estimate(r, runs, { regressAfterMerge: settings[r.app]?.regressAfterMerge }), { c });
      if (est) line(`  ${est}`);
      line(`  ${renderActivity(Date.now() - lastRunActivity(r), settings[r.app]?.stallMinutes ?? 10, { c })}`);
    }
    const history = attemptHistory(timeline(r));
    if (history.length) {
      line(`  ${c.bold}Attempts${c.reset}`);
      for (const l of renderHistory(history.slice(-6), { c })) line(l);
    }
    if (r.running && r.stage === "holdout") {
      // The app container of this run (project blindforge-<app>-[holdout-]<target>)
      const app = (containers ?? []).find((x) => x.service === "app" &&
        x.project.startsWith(`blindforge-${r.app}-`) && x.project.endsWith(`-${r.target}`));
      for (const l of renderProgress(readProgress(r.reportDir), { appStatus: app?.status, maxLines: Math.max(4, Math.floor((rows - out.length) / 2)) })) line(l);
    }
    const remaining = rows - out.length - 2;
    const activity = r.running && r.stage === "AI working" ? agentActivity(r.reportDir, Math.floor(remaining / 2)) : [];
    const events = r.events.slice(-Math.max(1, remaining - activity.length - (activity.length ? 2 : 1)));
    line(`  ${c.bold}Events${c.reset}`);
    for (const e of events) line(`  ${c.dim}${clock(e.at)}${c.reset} ${e.msg.replace(/\x1b\[[0-9;]*m/g, "").split("\n")[0]}`);
    if (activity.length) {
      line(`  ${c.bold}Recent AI activity${c.reset}`);
      for (const a of activity) line(`    ${a}`);
    }
  }
  return out;
}

export async function statusTui(root, { once = false } = {}) {
  const state = { selected: 0, detail: true };

  if (once || !process.stdout.isTTY) {
    const monitor = new NetMonitor().snapshot();
    console.log(render(root, state, collect(root), { monitor, animate: false }).join("\n"));
    return;
  }

  const monitor = new NetMonitor().start();
  let data = collect(root);
  let frame = 0;
  const draw = () => {
    const lines = render(root, state, data, { monitor, frame });
    // Clearing the whole screen flickers, so move the cursor to the top left, overwrite, and clear the rest of each line and below
    process.stdout.write(`\x1b[H${lines.map((l) => `${l}${c.reset}\x1b[K`).join("\n")}\x1b[J`);
  };
  const quit = () => {
    clearInterval(timer);
    clearInterval(refresh);
    monitor.stop();
    process.stdin.setRawMode(false);
    process.stdout.write("\x1b[?25h\x1b[?1049l");
    process.exit(0);
  };

  process.stdout.write("\x1b[?1049h\x1b[?25l"); // alternate screen, hide cursor
  process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (key) => {
    if (key === "q" || key === "\x03") return quit();
    if (key === "\x1b[A" || key === "k") state.selected = Math.max(0, state.selected - 1);
    if (key === "\x1b[B" || key === "j") state.selected += 1;
    if (key === "\r") state.detail = !state.detail;
    draw();
  });
  process.stdout.on("resize", draw);
  const refresh = setInterval(() => { data = collect(root); }, 1000);
  const timer = setInterval(() => { frame += 1; draw(); }, 125);
  draw();
  await new Promise(() => {});
}
