// Progress of a run for `blindforge status`: where it is in the pipeline, how each attempt went,
// roughly how long is left, and whether it has gone quiet.
//
// Everything here is worked out from the events in state/*.json (written by blindforge.mjs) and a few file times.
// The functions take the run (and the clock) as arguments so they can be tested without a real build.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { lastActivity, stallMinutes } from "./stall.mjs";

// The stages in pipeline order. "attempt" loops (AI → gates → holdout) and "judge" sits between attempts
export const STAGES = ["spec", "holdout", "attempt", "judge", "merge", "deploy", "regress"];
const ORDER = Object.fromEntries(STAGES.map((s, i) => [s, i]));
// Which stages each command goes through, and where it starts
const STAGES_BY_COMMAND = {
  build: ["spec", "holdout", "attempt", "judge", "merge", "deploy", "regress"],
  resume: ["attempt", "judge", "merge", "deploy", "regress"],
  deploy: ["deploy"],
  regress: ["regress"],
  spec: ["spec"],
};
// Stages that show only when they happened (or, for regress, when the app turns it on)
const OPTIONAL = new Set(["judge", "regress"]);

// Readable names for stages stored as short keys in the state file (others are shown as they are).
// waiting-slot: for a build slot before the run starts; waiting-heavy: for a heavy slot before gates / holdout / regress
const STAGE_LABELS = { "waiting-slot": "waiting for slot", "waiting-heavy": "waiting (heavy)" };
export const stageLabel = (stage) => STAGE_LABELS[stage] ?? stage ?? "";

const at = (iso) => new Date(iso).getTime();
const firstLine = (s) => String(s ?? "").replace(/\x1b\[[0-9;]*m/g, "").split("\n")[0];
const idList = (s) => s.split(",").map((x) => x.trim()).filter((x) => x && x !== "-");

// One event message → what it says about progress.
//   stage: the stage it belongs to (or undefined: keep the current one)
//   sub: the step inside an attempt (ai / gates / holdout)
//   attempt: the attempt number, result: "passed" | "failed", ids: failing IDs, verdict: the judge's answer
export function classify(message) {
  const m = firstLine(message);
  let x;
  // Waiting for a machine-wide build slot (bin/slots.mjs), before the run starts its first stage
  if (/^waiting for a free build slot/.test(m)) return { slot: "waiting" };
  if (/^got build slot /.test(m)) return { slot: "got" };
  if (/^issue #\d+: resuming/.test(m)) return { stage: "attempt" };
  if (/^issue #\d+:/.test(m)) return { stage: "spec" };
  if (/^specs\/\S+: (writing tests|found tests|tests for all .* already exist)/.test(m)) return { stage: "holdout" };
  if (/^attempt \d+: (holdout-writer is working|reviewing results against the unimplemented app)/.test(m)) return { stage: "holdout" };
  if (/^holdout: acceptance tests \(\d+ new tests against the unimplemented app\)/.test(m)) return { stage: "holdout" };
  if ((x = m.match(/^attempt (\d+): agent is working/))) return { stage: "attempt", attempt: +x[1], sub: "ai", start: true };
  if ((x = m.match(/^attempt (\d+): scoring the existing implementation/))) return { stage: "attempt", attempt: +x[1], sub: "gates", start: true };
  if ((x = m.match(/^attempt (\d+): re-scoring/))) return { stage: "attempt", attempt: +x[1], sub: "holdout", start: true, rescore: "corrected tests" };
  if (/^\S+ moved \(\S+ → \S+\): merging it in before /.test(m)) return { stage: "attempt" };
  if (/^main moved while this build ran/.test(m)) return { stage: "attempt", sub: "gates", start: true, rescore: "new main" };
  if (/^gates:/.test(m)) return { sub: "gates" };
  if (/^holdout: acceptance tests/.test(m)) return { sub: "holdout" };
  if ((x = m.match(/^attempt (\d+): passed/))) return { stage: "attempt", attempt: +x[1], result: "passed" };
  if ((x = m.match(/^attempt (\d+): (failed|still failing) — (.*)$/))) return { stage: "attempt", attempt: +x[1], ...failure(x[3]) };
  if ((x = m.match(/^Failing after merging the new main — (.*)$/))) return { stage: "attempt", ...failure(x[1]) };
  if (/^judge: .* Asking the judge/.test(m) || /^attempt judge:/.test(m)) return { stage: "judge" };
  if ((x = m.match(/^judge: test (.+) \/ implementation (.+) \/ spec (.+) \/ unsure (.+)$/))) {
    return { stage: "judge", verdict: { test: idList(x[1]), implementation: idList(x[2]), spec: idList(x[3]), unsure: idList(x[4]) } };
  }
  if (/^judge: spec problem/.test(m)) return { stage: "judge", verdict: { specProblem: true } };
  if (/^Merged the holdout:/.test(m)) return { holdoutMerged: true };
  if (/^Hit exception paths; waiting for approval/.test(m)) return { stage: "merge", waiting: "approval" };
  if (/^Merged: /.test(m)) return { stage: "deploy" };
  if (/^Created Release:/.test(m)) return { stage: "deploy" };
  if (/^regressAfterMerge:|^regress: every hidden test/.test(m)) return { stage: "regress" };
  // "(540 not run)": a run stopped early (bin/regress-stop.mjs); the tests that didn't run aren't failing
  if ((x = m.match(/^regress: (\d+) failing(?: \(\d+ not run\))?: (.*)$/))) return { stage: "regress", result: "failed", ids: idList(x[2]) };
  if (/^regress: all \d+ passed/.test(m)) return { stage: "regress", result: "passed" };
  if (/^Finished without passing/.test(m)) return { end: "failed" };
  // A phase cut off by the time limit or the output watchdog (bin/stall.mjs)
  if ((x = m.match(/^(\S+) produced no output for (\d+) minutes/))) return { cutOff: `${x[1]}: no output for ${x[2]} min` };
  if ((x = m.match(/^(\S+) did not finish within (\d+) minutes/))) return { cutOff: `${x[1]}: over its ${x[2]} min limit` };
  return {};
}

// "2/3", or "4/3+1" once a still-improving run got attempts beyond maxAttempts (one "still improving" line each)
export function attemptLabel(n, run) {
  const max = run?.maxAttempts ?? "?";
  const extra = (run?.events ?? []).filter((e) => /^attempt \d+: still improving/.test(firstLine(e?.msg))).length;
  if (extra > 0) return `${n}/${max}+${extra}`;
  return typeof max === "number" && n > max ? `${n}/${max}+` : `${n}/${max}`;
}

function failure(why) {
  const ids = why.match(/Failed holdout scenarios: (.*)$/);
  if (ids) return { result: "failed", ids: idList(ids[1]) };
  if (/gates/.test(why)) return { result: "failed", gatesFailed: true };
  return { result: "failed" };
}

// Walk the events once and cut the run into stage segments and attempt passes.
//   segments: [{ stage, start, end }]   (end is null while it's still going)
//   passes:   [{ attempt, rescore, start, end, subs: { ai, gates, holdout: { start, end } }, result, ids, gatesFailed }]
//   judges:   [{ start, verdict, testsFixed }]
//   slotWait: { start, end } when the run waited for a build slot (the first stage starts after it), else null
export function timeline(run, now = Date.now()) {
  const allowed = STAGES_BY_COMMAND[run.command] ?? STAGES;
  const segments = [];
  const passes = [];
  const judges = [];
  let end = null;
  let slotWait = null; // { start, end } while/after waiting for a build slot
  let seg = { stage: allowed[0], start: at(run.startedAt), end: null };
  segments.push(seg);
  let pass = null;

  const closeSub = (t) => {
    if (!pass) return;
    for (const s of Object.values(pass.subs)) if (s.end === null) s.end = t;
  };
  const closePass = (t) => {
    if (!pass) return;
    closeSub(t);
    if (pass.end === null) pass.end = t;
    pass = null;
  };
  const enter = (stage, t, { rescore = false } = {}) => {
    if (stage === seg.stage || !allowed.includes(stage)) return;
    // Never go backwards, except between the attempts and the judge (they take turns),
    // and back from the merge when main moved and the attempt is scored again
    const loop = (stage === "attempt" && seg.stage === "judge") || (stage === "judge" && seg.stage === "attempt") ||
      (stage === "attempt" && seg.stage === "merge" && rescore);
    if (ORDER[stage] < ORDER[seg.stage] && !loop) return;
    if (seg.stage === "attempt") {
      // Scoring again after main moved ends without its own "passed" when it goes straight to the merge
      if (pass && !pass.result && ORDER[stage] >= ORDER.merge) pass.result = "passed";
      closePass(t);
    }
    seg.end = t;
    seg = { stage, start: t, end: null };
    segments.push(seg);
  };

  for (const e of run.events ?? []) {
    const t = at(e.at);
    const x = classify(e.msg);
    if (x.end) end = x.end;
    // The wait for a build slot belongs to no stage: the first stage starts once the slot is held
    if (x.slot === "waiting" && !slotWait) slotWait = { start: t, end: null };
    if (x.slot === "got" && slotWait && slotWait.end === null) {
      slotWait.end = t;
      if (segments.length === 1) seg.start = t;
    }
    if (x.stage) enter(x.stage, t, { rescore: !!x.rescore });
    if (seg.stage === "attempt") {
      if (x.start || (!pass && x.sub)) {
        closePass(t);
        const last = passes.at(-1);
        pass = { attempt: x.attempt ?? last?.attempt ?? 1, rescore: x.rescore ?? false, start: t, end: null, subs: {}, result: null };
        passes.push(pass);
      }
      if (pass && x.sub && !pass.subs[x.sub]) {
        closeSub(t);
        pass.subs[x.sub] = { start: t, end: null };
      }
      if (pass && x.cutOff) (pass.cutOffs ??= []).push(x.cutOff);
      if (pass && x.result) {
        Object.assign(pass, { result: x.result, ids: x.ids ?? [], gatesFailed: !!x.gatesFailed });
        closePass(t);
        // A pass that succeeded hands over to the merge (blindforge says nothing until the PR is merged)
        if (x.result === "passed" && allowed.includes("merge")) enter("merge", t);
      }
    } else if (seg.stage === "judge") {
      if (x.verdict) {
        const open = judges.at(-1);
        if (open && !open.verdict) open.verdict = x.verdict;
        else judges.push({ start: t, verdict: x.verdict, testsFixed: false });
      }
      else if (x.holdoutMerged && judges.length) judges.at(-1).testsFixed = true;
      // Every start line is a new call (a run can ask several times, and a call may end without a verdict)
      else if (/^judge: .* Asking the judge/.test(firstLine(e.msg))) judges.push({ start: t, verdict: null, testsFixed: false });
    } else if (seg.stage === "regress" && x.result) {
      seg.result = x.result;
      seg.ids = x.ids ?? [];
    }
  }

  const finished = run.finishedAt ? at(run.finishedAt) : run.running ? null : at(run.updatedAt ?? run.startedAt);
  if (finished !== null) {
    closePass(finished);
    if (seg.end === null) seg.end = finished;
    if (slotWait && slotWait.end === null) slotWait.end = finished;
  }
  return { segments, passes, judges, end, now, slotWait };
}

const segMs = (s, now) => Math.max(0, (s.end ?? now) - s.start);
const subMs = (s, now) => (s ? (s.end ?? now) - s.start : 0);

// The pipeline strip as data: [{ stage, label, status: done|current|pending|failed|stopped|skipped, ms, subs? }]
export function pipeline(run, { now = Date.now(), regressAfterMerge = false, tl = timeline(run, now) } = {}) {
  const allowed = STAGES_BY_COMMAND[run.command] ?? STAGES;
  const seen = new Set(tl.segments.map((s) => s.stage));
  const last = tl.segments.at(-1);
  const failed = run.result === "failed" || run.result === "error" || tl.end === "failed";
  const stopped = !run.running && !run.result ? true : run.result === "interrupted";
  const out = [];
  // Waiting for a build slot: its own item in front, current while it waits (nothing else has started then)
  if (tl.slotWait) {
    const waiting = tl.slotWait.end === null && run.running;
    out.push({ stage: "slot", label: waiting ? "waiting for slot" : "slot", status: waiting ? "current" : "done", ms: segMs(tl.slotWait, now) });
    if (waiting) return out;
  }
  for (const stage of allowed) {
    if (OPTIONAL.has(stage) && !seen.has(stage) && !(stage === "regress" && regressAfterMerge && run.running)) continue;
    const segs = tl.segments.filter((s) => s.stage === stage);
    const ms = segs.reduce((n, s) => n + segMs(s, now), 0);
    let status;
    if (!segs.length) status = ORDER[stage] < ORDER[last.stage] ? "skipped" : "pending";
    else if (last.stage !== stage) status = "done";
    else if (run.running) status = "current";
    else if (failed || (stage === "regress" && last.result === "failed")) status = "failed";
    else if (stopped) status = "stopped";
    else status = "done";
    const item = { stage, label: stage, status, ms };
    if (stage === "attempt" && tl.passes.length) {
      const n = Math.max(...tl.passes.map((p) => p.attempt));
      item.label = `attempt ${attemptLabel(n, run)}`;
      if (status === "current") {
        const p = tl.passes.at(-1);
        item.subs = ["ai", "gates", "holdout"].filter((k) => p.subs[k]).map((k) => ({
          label: k === "ai" ? "AI" : k,
          status: p.subs[k].end === null && p.end === null ? "current" : "done",
          ms: subMs(p.subs[k], now),
        }));
      }
    }
    out.push(item);
  }
  // Waiting for a human to approve the exception paths
  if (run.running && (run.events ?? []).some((e) => classify(e.msg).waiting === "approval")) {
    const m = out.find((x) => x.stage === "merge" && x.status === "current");
    if (m) m.label = "merge (approval)";
  }
  return out;
}

// 45s / 12m / 1h05m (for things that are done), 3m20s for the one that's running
export function fmt(ms, { seconds = false } = {}) {
  const sec = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  if (h) return `${h}h${String(m).padStart(2, "0")}m`;
  if (!m) return `${s}s`;
  return seconds ? `${m}m${String(s).padStart(2, "0")}s` : `${m}m`;
}

export const MARK = { done: "✓", current: "▶", pending: "○", failed: "✗", stopped: "■", skipped: "–" };

// One line: ✓spec 1m › ✓holdout 4m › ▶attempt 2/3 (✓AI 11m ✓gates 2m ▶holdout 1m20s) › ○merge › ○deploy
// Squeezed until it fits in `max` columns: sub-step times go first, then the finished sub-steps, then the finished stages' times
export function renderPipeline(items, { c, max = 96, width = (s) => s.length } = {}) {
  const paint = (status, text) =>
    status === "done" ? `${c.green}${text}${c.reset}`
    : status === "current" ? `${c.bold}${c.cyan}${text}${c.reset}`
    : status === "failed" ? `${c.red}${text}${c.reset}`
    : status === "stopped" ? `${c.yellow}${text}${c.reset}`
    : `${c.dim}${text}${c.reset}`;
  const one = (x, level) => {
    const time = x.status === "current" ? fmt(x.ms, { seconds: true })
      : x.status === "pending" || x.status === "skipped" ? ""
      : level >= 3 ? "" : fmt(x.ms);
    let s = paint(x.status, `${MARK[x.status]}${x.label}${time ? ` ${time}` : ""}`);
    if (x.subs?.length && level < 4) {
      const subs = x.subs.filter((y) => level < 2 || y.status === "current")
        .map((y) => paint(y.status, `${MARK[y.status]}${y.label}${level >= 1 && y.status !== "current" ? "" : ` ${fmt(y.ms, { seconds: y.status === "current" })}`}`));
      s += ` (${subs.join(" ")})`;
    }
    return s;
  };
  let line = "";
  for (let level = 0; level <= 4; level++) {
    line = items.map((x) => one(x, level)).join(`${c.dim} › ${c.reset}`);
    if (width(line) <= max) break;
  }
  return line;
}

// The attempt history for the details: one line per attempt pass and per judge call
export function attemptHistory(tl, { now = Date.now() } = {}) {
  const rows = [];
  const items = [
    ...tl.passes.map((p) => ({ t: p.start, p })),
    ...tl.judges.map((j) => ({ t: j.start, j })),
  ].sort((a, b) => a.t - b.t);
  for (const { p, j } of items) {
    if (p) {
      const steps = ["ai", "gates", "holdout"].filter((k) => p.subs[k])
        .map((k) => `${k === "ai" ? "AI" : k} ${fmt(subMs(p.subs[k], now), { seconds: p.subs[k].end === null })}`);
      const outcome = p.result === "passed" ? { mark: "✓", text: "passed" }
        : p.result === "failed" ? { mark: "✗", text: p.gatesFailed ? "gates failed" : p.ids?.length ? `failing: ${p.ids.join(", ")}` : "failed" }
        : p.end === null ? { mark: "▶", text: "running" }
        : { mark: "■", text: "stopped" };
      if (p.cutOffs?.length) outcome.text += ` (stopped: ${p.cutOffs.join(", ")})`;
      rows.push({ label: `attempt ${p.attempt}`, note: p.rescore ? `re-scored (${p.rescore})` : "", steps, ...outcome });
    } else {
      const v = j.verdict;
      let text = "asking the judge…";
      if (v?.specProblem) text = "spec problem (spec PR opened)";
      else if (v) {
        text = ["test", "implementation", "spec", "unsure"].filter((k) => v[k].length).map((k) => `${k}: ${v[k].join(", ")}`).join(" / ") || "no verdict";
        if (j.testsFixed) text += " → tests fixed";
      }
      rows.push({ label: "judge", steps: [], mark: "◆", text });
    }
  }
  return rows;
}

const median = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};

// Median time of each stage (and of each step inside an attempt) over finished, successful runs
export function stageMedians(pastRuns) {
  const by = {};
  const add = (k, ms) => (by[k] ??= []).push(ms);
  for (const r of pastRuns) {
    const tl = timeline(r);
    const totals = {};
    for (const s of tl.segments) if (s.stage !== "attempt" && s.stage !== "judge") totals[s.stage] = (totals[s.stage] ?? 0) + segMs(s, 0);
    for (const [k, ms] of Object.entries(totals)) add(k, ms);
    for (const p of tl.passes) {
      if (p.rescore) continue;
      for (const [k, s] of Object.entries(p.subs)) if (s.end !== null) add(`attempt.${k}`, s.end - s.start);
    }
    const judge = tl.segments.filter((s) => s.stage === "judge").reduce((n, s) => n + segMs(s, 0), 0);
    if (judge) add("judge", judge);
  }
  return Object.fromEntries(Object.entries(by).map(([k, xs]) => [k, median(xs)]));
}

export const MIN_HISTORY = 3;

// How long is left: { stage, stageMs, totalMs, samples } or null without enough history.
// It assumes the attempt that's running now passes (that's the usual case); it's an estimate, not a promise
export function estimate(run, allRuns, { now = Date.now(), minHistory = MIN_HISTORY, regressAfterMerge = false, items } = {}) {
  if (!run.running) return null;
  const past = allRuns.filter((r) => r !== run && r.app === run.app && (r.command === "build" || r.command === "resume") &&
    r.result === "ok" && r.finishedAt && r.file !== run.file);
  if (past.length < minHistory) return null;
  const med = stageMedians(past);
  const tl = timeline(run, now);
  const strip = items ?? pipeline(run, { now, tl, regressAfterMerge });
  const cur = strip.find((x) => x.status === "current");
  if (!cur || cur.stage === "slot") return null; // how long a slot wait lasts depends on other runs
  let stageMs = 0;
  let step = cur.label, usualMs = med[cur.stage], elapsedMs = cur.ms;
  if (cur.stage === "attempt") {
    const p = tl.passes.at(-1);
    const steps = ["ai", "gates", "holdout"];
    const running = p && p.end === null ? steps.filter((k) => p.subs[k] && p.subs[k].end === null).at(-1) : null;
    const from = running ? steps.indexOf(running) : 0;
    if (running) [step, usualMs, elapsedMs] = [running === "ai" ? "AI" : running, med[`attempt.${running}`], subMs(p.subs[running], now)];
    for (const k of steps.slice(from)) {
      const m = med[`attempt.${k}`] ?? 0;
      if (p?.rescore && k === "ai") continue;
      stageMs += k === running ? Math.max(0, m - subMs(p.subs[k], now)) : m;
    }
  } else {
    stageMs = Math.max(0, (med[cur.stage] ?? 0) - cur.ms);
  }
  let totalMs = stageMs;
  for (const x of strip.slice(strip.indexOf(cur) + 1)) {
    if (x.status !== "pending" || x.stage === "judge") continue;
    totalMs += x.stage === "attempt"
      ? ["ai", "gates", "holdout"].reduce((n, k) => n + (med[`attempt.${k}`] ?? 0), 0)
      : med[x.stage] ?? 0;
  }
  const overdue = usualMs != null && elapsedMs > usualMs;
  return { stage: cur.label, step, usualMs, stageMs, totalMs, samples: past.length, overdue };
}

export function renderEstimate(est, { c }) {
  if (!est) return null;
  const stage = est.overdue ? `${est.step} over its usual ~${fmt(est.usualMs)}` : `~${fmt(est.stageMs)} left in ${est.stage}`;
  return `${c.cyan}est.${c.reset} ${stage} · ~${fmt(est.totalMs)} left overall ${c.dim}(median of ${est.samples} past runs)${c.reset}`;
}

// The newest of the last event and the files that move while a run works
export const ACTIVITY_FILES = ["agent.jsonl", "agent.log", "gates.log", "progress.jsonl", "app.log"];
export function lastRunActivity(run) {
  const event = run.events?.length ? at(run.events.at(-1).at) : at(run.startedAt);
  return Math.max(event, run.reportDir ? lastActivity(ACTIVITY_FILES.map((f) => join(run.reportDir, f))) : 0);
}

// ok under half the stall limit, warn past half, danger past 90%
export function stallLevel(idleMs, stallMinutes = 10) {
  if (!stallMinutes) return "ok"; // the watchdog is off
  const ratio = idleMs / (stallMinutes * 60_000);
  return ratio >= 0.9 ? "danger" : ratio >= 0.5 ? "warn" : "ok";
}

export function renderActivity(idleMs, stallMinutes, { c }) {
  const level = stallLevel(idleMs, stallMinutes);
  const ago = idleMs < 60_000 ? "just now" : `${Math.floor(idleMs / 60_000)} min ago`;
  if (level === "ok") return `${c.green}◦${c.reset} last activity ${ago}`;
  const [color, mark] = level === "danger" ? [c.red, "!!"] : [c.yellow, "!"];
  return `${color}${mark} last activity ${ago}${c.reset} ${c.dim}(counts as stalled at ${stallMinutes} min)${c.reset}`;
}

// apps/<app>.yaml settings status needs (stallMinutes, regressAfterMerge)
export function appSettings(root, app) {
  let cfg = {};
  for (const ext of [".yaml", ".yml"]) {
    const file = join(root, "apps", `${app}${ext}`);
    if (!existsSync(file)) continue;
    try { cfg = parseYaml(readFileSync(file, "utf8")) ?? {}; } catch { /* a broken config: defaults */ }
    break;
  }
  return { stallMinutes: stallMinutes(cfg), regressAfterMerge: Boolean(cfg.regressAfterMerge) && cfg.regressAfterMerge !== "false" };
}

// Queue files (state/<app>-queue-<ts>.json) written by `blindforge queue`, if any
export function isQueue(s) {
  return s?.command === "queue" && Array.isArray(s.items);
}

export function renderQueue(q, { c, now = Date.now(), alive = true } = {}) {
  const items = q.items ?? [];
  const count = (st) => items.filter((x) => x.status === st).length;
  const lines = [`  ${c.bold}${q.app}${c.reset} ${c.dim}parallel ${q.parallel ?? 1} · ${count("running")} running · ${count("waiting")} waiting · ` +
    `${count("done")} done · ${count("failed")} failed${alive ? "" : q.result ? ` · finished (${q.result})` : " · stopped"}${c.reset}`];
  for (const x of items.filter((i) => i.status === "running" || i.status === "waiting")) {
    if (x.status === "running") {
      lines.push(`    ${c.cyan}▶${c.reset} #${x.issue} running${x.startedAt ? ` ${fmt(now - at(x.startedAt), { seconds: true })}` : ""}`);
    } else {
      const why = x.waitingFor === "memory" ? "free memory" : x.waitingFor === "slot" ? "a free build slot (others are in line)" : x.waitingFor ? x.waitingFor : "a free slot";
      lines.push(`    ${c.dim}… #${x.issue} waiting for ${why}${c.reset}`);
    }
  }
  const finished = items.filter((i) => i.status === "done" || i.status === "failed");
  if (finished.length) {
    lines.push(`    ${finished.map((x) => (x.status === "done" ? `${c.green}✓${c.reset}` : `${c.red}✗${c.reset}`) + ` #${x.issue}`).join("  ")}`);
  }
  return lines;
}

// Placeholders so callers can render without color (NO_COLOR, tests)
export const NO_COLORS = new Proxy({}, { get: () => "" });

// The attempt history rows as lines (indent included)
export function renderHistory(rows, { c }) {
  const color = { "✓": c.green, "✗": c.red, "▶": c.cyan, "■": c.yellow, "◆": c.yellow };
  return rows.map((r) => {
    const steps = r.steps.join("  ");
    const head = `${r.label.padEnd(10)} ${r.note ? `${c.dim}${r.note}${c.reset} ` : ""}${steps}`;
    return `    ${head}${steps || r.note ? "  " : ""}${color[r.mark] ?? ""}${r.mark} ${r.text}${c.reset}`;
  });
}
