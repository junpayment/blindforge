// blindforge stats: speed and quality numbers from the run history in state/
// (state/<app>-<command>-<target>-<runId>.json, the files blindforge status reads).
// Everything here is a pure function of the run files, except readRuns (the disk), ghIssueInfo (gh) and the git calls
// (blindforgeCommit, compareSplit), which take an injectable exec.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { isSameProcessAlive } from "./liveness.mjs";

const DAY = 24 * 3600_000;
// Commands that work on an issue's implementation. spec only drafts a spec, so it doesn't start the clock
const ISSUE_COMMANDS = new Set(["build", "resume", "run", "holdout"]);
export const PHASES = ["agent", "gates", "holdout", "holdout-writer", "judge"];
export const CAUSES = ["infra", "stall", "flaky", "gates", "holdout", "other"];

const ms = (iso) => {
  const t = Date.parse(iso ?? "");
  return Number.isFinite(t) ? t : null;
};
const firstLine = (s) => String(s ?? "").replace(/\x1b\[[0-9;]*m/g, "").split("\n")[0];
const idList = (s) => s.split(",").map((x) => x.trim()).filter((x) => x && x !== "-");

// A line that starts a phase: the phase runs from it to the next event that isn't a "keep going" line
export function phaseOf(m) {
  let x;
  if ((x = m.match(/^attempt \S+: (\S+) is working/))) return x[1];
  // The new tests' run against the unimplemented app is part of writing them
  if (/^holdout: acceptance tests \(\d+ new tests against the unimplemented app\)/.test(m)) return "holdout-writer";
  if (/^holdout: acceptance tests/.test(m)) return "holdout";
  if (/^gates: lint/.test(m) || /Running the gates once more/.test(m)) return "gates";
  return null;
}

// Lines about waiting for a machine-wide slot (bin/slots.mjs): a build slot before the run starts, a heavy slot before
// the gates / a holdout run / regress. They end whatever phase came before, and the phase they wait for starts with its
// own line once the slot is held, so the wait counts toward no phase
export const isWaitLine = (m) => /^(waiting for a (free build|heavy) slot|still waiting for a (build|heavy) slot|got (build|heavy) slot )/.test(m);

// Lines logged in the middle of a phase that is retried or carries on (they don't end it)
const CONTINUES = [/Retrying$/, /^Docker could not run the container/, /^flaky: /, /^gh .* failed \(\d+\/\d+\)/];

// Infrastructure trouble (the run retried or stopped because Docker / the app / the network didn't cooperate)
const INFRA = [
  /^Could not run the holdout/, /^Docker could not run the container/, /^gates: dependency install failed/,
  /^gates (did not finish|could not be run|produced no output)/, /could not be run by Docker/, /exit 125/,
  /^Could not clone/, /^Command failed: gh repo clone/, /^Could not build the factory image/, /^Could not prepare cache volume/, /^gates failed twice/,
];
// A phase cut off by the output watchdog or the time limit (bin/stall.mjs)
const STALL = [/^\S+ produced no output for \d+ minutes/, /^\S+ did not finish within \d+ minutes/];
const isInfra = (m) => INFRA.some((r) => r.test(m));
const isStall = (m) => STALL.some((r) => r.test(m));

// Lines after which the run waits for a person
export function humanStopOf(m) {
  if (/^Hit exception paths; waiting for approval/.test(m)) return "approval";
  if (/^judge: waiting for a human/.test(m)) return "judge";
  if (/^judge: spec problem/.test(m)) return "spec";
  if (/^Finished without passing/.test(m)) return "draft";
  if (/waiting for a human to check/.test(m)) return "empty-holdout";
  if (/^Conflicts with the new .*Draft PR/.test(m)) return "conflict";
  return null;
}

// The line a regression run starts with: "regress: affected: … against …" or "regress: every hidden test against …"
export function regressScopeOf(m) {
  if (/^regress: affected: .* against /.test(m)) return "affected";
  if (/^regress: every hidden test against /.test(m)) return "full";
  return null;
}

// Why an attempt failed, from "attempt N: failed — <why>"
export function failureCause(why) {
  if (/when repeated \(intermittent\)/.test(why)) return "flaky";
  if (/^Failed holdout scenarios/.test(why)) return "holdout";
  if (/gates/.test(why)) return "gates";
  return "other";
}

// Why a run stopped with an error: infra / stall / other
export function errorCause(m) {
  const body = m.replace(/^Error: /, "");
  if (/(produced no output for|did not finish within) \d+ minutes twice/.test(body)) return "stall";
  if (isInfra(body) || /Docker/.test(body)) return "infra";
  return "other";
}

const waitMs = (v) => (Number.isFinite(v) && v > 0 ? v : 0);
// The implementing AI's own e2e commands, added up in the run file (recordAgentE2e in bin/blindforge.mjs)
const agentE2eOf = (v) => ({ attempts: waitMs(v?.attempts), runs: waitMs(v?.runs), ms: waitMs(v?.ms) });

// One run file → a normalized run
//   attempts: implementation attempts ({ n, kind: agent|score, start, outcome: passed|failed|stopped|open, cause, incidents })
//   phases:   [{ phase, start, end }]   (end null while it's still going)
//   judges:   [{ at, test, implementation, spec, unsure }]
//   extensions: attempts granted beyond maxAttempts because the run was still improving
//   slotWaitMs / heavyWaitMs: time waited for a build slot / heavy slots, in total (from the run file; 0 if it never waited)
//   agentE2e: { attempts, runs, ms }: the implementing AI's attempts and the e2e commands it ran in them, with their time
//             (from the run file; zeros for runs from before it was recorded)
//   humanStops: [{ at, kind }], incidents: [{ at, kind: infra|stall|flaky }], mergedAt, stopped: infra|stall|other|null
//   regress:  [{ scope: affected|full, start, end, waitMs, cut }]: regression runs, standalone (`blindforge regress`) or after a
//             merge (in the build's run file). From the `regress: … against` line to the end of the run; waitMs is the
//             heavy-slot wait inside it (end null while it's still going); cut: "early" (stopped early because most
//             tests failed, bin/regress-stop.mjs), "time limit", or null when every test ran
export function parseRun(raw) {
  const events = Array.isArray(raw?.events) ? raw.events : [];
  const target = String(raw?.target ?? "");
  const finishedAt = ms(raw?.finishedAt);
  const run = {
    file: raw?.file, command: raw?.command, app: raw?.app,
    issue: ISSUE_COMMANDS.has(raw?.command) && /^\d+$/.test(target) ? target : null,
    startedAt: ms(raw?.startedAt) ?? ms(events[0]?.at),
    finishedAt, done: raw?.stage === "done" || finishedAt !== null, result: raw?.result ?? null,
    abandoned: false,
    attempts: [], phases: [], judges: [], humanStops: [], incidents: [], mergedAt: null, stopped: null, extensions: 0, regress: [],
    slotWaitMs: waitMs(raw?.slotWaitMs), heavyWaitMs: waitMs(raw?.heavyWaitMs), agentE2e: agentE2eOf(raw?.agentE2e),
    commit: typeof raw?.blindforgeCommit === "string" && raw.blindforgeCommit ? raw.blindforgeCommit : null,
  };
  // Killed hard: no result, and its process is gone (readRuns marks it; see bin/liveness.mjs)
  run.abandoned = !run.done && !run.result && raw?.abandoned === true;
  let phase = null;
  let attempt = null;
  let infraStop = false; // "Stopped on an infrastructure failure" came just before the error
  const close = (at) => {
    if (phase) phase.end = at;
    phase = null;
  };
  for (const e of events) {
    const at = ms(e?.at);
    if (at === null) continue;
    const m = firstLine(e.msg);
    let x;

    // A hidden-test run inside a regression run (after a merge, at the end of a queue) is regression, not the scoring of
    // an attempt: counting it as "holdout" put 20-90 minute full runs into the holdout phase and its SLO
    let p = phaseOf(m);
    if (p === "holdout" && run.regress.at(-1)?.end === null) p = "regress";
    if (p) {
      close(at);
      phase = { phase: p, start: at, end: null };
      run.phases.push(phase);
    } else if (isWaitLine(m) || !CONTINUES.some((r) => r.test(m))) {
      close(at);
    }

    if ((x = m.match(/^attempt (\d+): (agent is working|scoring the existing implementation|reusing the score)/))) {
      attempt = { n: +x[1], kind: x[2] === "agent is working" ? "agent" : "score", start: at, outcome: "open", cause: null, incidents: [] };
      run.attempts.push(attempt);
    } else if ((x = m.match(/^attempt (\d+): (passed|gates passed)/))) {
      if (attempt) Object.assign(attempt, { outcome: "passed", cause: null });
    } else if ((x = m.match(/^attempt (\d+): (failed|still failing) — (.*)$/)) || (x = m.match(/^()()Failing after merging the new \S+ — (.*)$/))) {
      if (attempt) Object.assign(attempt, { outcome: "failed", cause: failureCause(x[3]) });
    } else if ((x = m.match(/^judge: test (.+) \/ implementation (.+) \/ spec (.+) \/ unsure (.+)$/))) {
      run.judges.push({ at, test: idList(x[1]), implementation: idList(x[2]), spec: idList(x[3]), unsure: idList(x[4]) });
    } else if (/^attempt \d+: still improving/.test(m)) {
      run.extensions++;
    } else if (/^Merged: /.test(m)) {
      run.mergedAt = at;
    }

    const kind = isStall(m) ? "stall" : isInfra(m) ? "infra" : /^gates: passed on the re-run|^flaky: /.test(m) ? "flaky" : null;
    if (kind) {
      run.incidents.push({ at, kind });
      if (attempt?.outcome === "open") attempt.incidents.push(kind);
    }
    const rs = regressScopeOf(m);
    if (rs) {
      const prev = run.regress.at(-1);
      if (prev && prev.end === null) prev.end = at;
      run.regress.push({ scope: rs, start: at, end: null, waitMs: 0, cut: null });
    } else if ((x = m.match(/^got heavy slot \S+ for regress after waiting (\d+)m/)) && run.regress.at(-1)?.end === null) {
      run.regress.at(-1).waitMs += +x[1] * 60_000;
    } else if ((x = m.match(/^regress: (stopped early|hit its time limit) after \d+ failures/)) && run.regress.at(-1)) {
      run.regress.at(-1).cut = x[1] === "stopped early" ? "early" : "time limit";
    }
    const stop = humanStopOf(m);
    if (stop) run.humanStops.push({ at, kind: stop });
    if (/^Stopped on an infrastructure failure/.test(m)) infraStop = true;
    if (/^Error: /.test(m)) {
      run.stopped = errorCause(m);
      if (run.stopped === "other" && infraStop) run.stopped = "infra";
      if (attempt?.outcome === "open") Object.assign(attempt, { outcome: "stopped", cause: run.stopped });
      // A run that errors out waits for a person too (unless the infrastructure stopped it)
      if (run.stopped === "other") run.humanStops.push({ at, kind: "error" });
    }
  }
  // The last phase of a finished run ends when the run ended
  if (phase && run.done) phase.end = finishedAt ?? ms(raw?.updatedAt) ?? phase.start;
  const lastRegress = run.regress.at(-1);
  if (lastRegress && lastRegress.end === null && run.done) {
    lastRegress.end = finishedAt ?? ms(raw?.updatedAt) ?? lastRegress.start;
    // Killed, abandoned or ended by an error before the run finished: it says nothing about how long a regression run
    // takes (counted as a 0-minute run, it made the regress SLOs look better than they are)
    if (run.result === "abandoned" || run.stopped) lastRegress.unfinished = true;
  }
  return run;
}

// state dir → raw run files (unreadable ones skipped). A run without a result whose process is gone (its pid is free or
// now belongs to another process) gets abandoned: true; the file itself is left as it is. alive: injectable for tests
export function readRuns(dir, { alive = isSameProcessAlive } = {}) {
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
    .filter((r) => r && Array.isArray(r.events))
    .map((r) => (!r.result && !r.finishedAt && r.stage !== "done" && !alive(r) ? { ...r, abandoned: true } : r));
}

export const median = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};
// Nearest-rank percentile
export const percentile = (xs, p) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))];
};
const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const sum = (xs) => xs.reduce((a, b) => a + b, 0);
const share = (n, d) => (d ? n / d : null);

// Runs of one issue, oldest first
export function groupByIssue(runs) {
  const by = new Map();
  for (const r of runs) {
    if (!r.issue || r.startedAt === null) continue;
    if (!by.has(r.issue)) by.set(r.issue, []);
    by.get(r.issue).push(r);
  }
  for (const list of by.values()) list.sort((a, b) => a.startedAt - b.startedAt);
  return by;
}

// One issue → { issue, firstStart, mergedAt, runs, agentAttempts, firstPass, waits }
//   closedAt (from gh) replaces the merge time from the events when given
export function issueSummary(issue, runs, { closedAt = null, now = Date.now() } = {}) {
  const eventMerge = runs.map((r) => r.mergedAt).filter((t) => t !== null).sort((a, b) => a - b)[0] ?? null;
  const firstStart = runs[0].startedAt;
  // An issue closed before its first run (closed and reopened, say) falls back to the events
  const mergedAt = closedAt !== null && closedAt >= firstStart ? closedAt : eventMerge;
  const agentAttempts = sum(runs.map((r) => r.attempts.filter((a) => a.kind === "agent").length));
  const firstPass = mergedAt !== null && runs.length === 1 && runs[0].mergedAt !== null && runs[0].humanStops.length === 0;
  // A person's turn: from the stop to the next run of the issue (or the merge). Still waiting: open
  const waits = [];
  for (const r of runs) {
    for (const s of r.humanStops) {
      const next = runs.find((o) => o.startedAt > s.at)?.startedAt ?? null;
      const ends = [next, mergedAt !== null && mergedAt > s.at ? mergedAt : null].filter((t) => t !== null);
      const end = ends.length ? Math.min(...ends) : null;
      waits.push({ issue, kind: s.kind, start: s.at, end, ms: (end ?? now) - s.at, open: end === null, run: r });
    }
  }
  return { issue, firstStart, mergedAt, leadMs: mergedAt !== null ? mergedAt - firstStart : null, runs: runs.length, agentAttempts, firstPass, waits };
}

// Every KPI for one app. runs: raw run files (all history; the window is applied here)
//   since / until: the window (until defaults to now; now is still what open waits are measured to)
//   issueInfo: Map issue → { closedAt } from gh (optional)
//   side: (parsed run) → boolean, for one side of a before/after comparison. Run-level numbers count the runs on the side;
//         an issue counts (lead time, first pass, attempts per merge) only if every run of it is on the side, and the
//         issues with runs on both sides are counted in `straddling`
export function computeStats(rawRuns, { app, since, until = null, now = Date.now(), issueInfo = new Map(), side = null } = {}) {
  const allRuns = rawRuns.filter((r) => r?.app === app).map(parseRun);
  const end = until ?? now;
  const inWindow = (t) => t !== null && t >= since && t <= end;
  const runs = side ? allRuns.filter(side) : allRuns;

  // Issues: merged in the window, or still open with a run in the window
  const byIssue = groupByIssue(allRuns);
  const touched = (n) => byIssue.get(n).some((r) => inWindow(r.startedAt) || inWindow(r.mergedAt));
  const straddling = side ? [...byIssue].filter(([n, list]) => touched(n) && list.some(side) && !list.every(side)).length : 0;
  const issues = [...byIssue].filter(([, list]) => !side || list.every(side))
    .map(([n, list]) => issueSummary(n, list, { closedAt: ms(issueInfo.get(n)?.closedAt), now }));
  const merged = issues.filter((i) => inWindow(i.mergedAt));
  const open = issues.filter((i) => i.mergedAt === null && byIssue.get(i.issue).some((r) => inWindow(r.startedAt)));
  const leads = merged.map((i) => i.leadMs);
  const attemptsPer = merged.map((i) => i.agentAttempts);

  // Run-level numbers: runs that started in the window
  const windowRuns = runs.filter((r) => r.issue && inWindow(r.startedAt));
  const attempts = windowRuns.flatMap((r) => r.attempts.filter((a) => a.kind === "agent"));
  const wasted = attempts.filter((a) => a.outcome === "failed" || a.outcome === "stopped");
  const byCause = Object.fromEntries(CAUSES.map((c) => [c, wasted.filter((a) => (CAUSES.includes(a.cause) ? a.cause : "other") === c).length]));
  const incidents = Object.fromEntries(["infra", "stall", "flaky"].map((k) => [k, sum(windowRuns.map((r) => r.incidents.filter((i) => i.kind === k).length))]));
  const judges = windowRuns.flatMap((r) => r.judges);
  const verdicts = Object.fromEntries(["test", "implementation", "spec", "unsure"].map((k) => [k, judges.filter((j) => j[k].length > 0).length]));

  const phaseList = windowRuns.flatMap((r) => r.phases).filter((p) => p.end !== null);
  const phases = {};
  for (const name of new Set([...PHASES, ...phaseList.map((p) => p.phase)])) {
    const ds = phaseList.filter((p) => p.phase === name).map((p) => p.end - p.start);
    phases[name] = { count: ds.length, totalMs: sum(ds), medianMs: median(ds) };
  }
  // The implementing AI's own e2e commands (only runs that recorded them count toward attempts)
  const e2eRuns = windowRuns.map((r) => r.agentE2e).filter((x) => x.attempts > 0);
  const e2eAttempts = sum(e2eRuns.map((x) => x.attempts));
  const e2eCount = sum(e2eRuns.map((x) => x.runs));
  const agentE2e = { attempts: e2eAttempts, runs: e2eCount, totalMs: sum(e2eRuns.map((x) => x.ms)), perAttempt: e2eAttempts ? e2eCount / e2eAttempts : null };

  // Waits belong to the side of the run that stopped (an issue on both sides still has its waits counted)
  const allIssues = side ? [...byIssue].map(([n, list]) => issueSummary(n, list, { closedAt: ms(issueInfo.get(n)?.closedAt), now })) : issues;
  const waits = allIssues.flatMap((i) => i.waits).filter((w) => inWindow(w.start) && (!side || side(w.run)));
  const closedWaits = waits.filter((w) => !w.open).map((w) => w.ms);
  const openWaits = waits.filter((w) => w.open);
  const waitKinds = {};
  for (const w of waits) waitKinds[w.kind] = (waitKinds[w.kind] ?? 0) + 1;

  // Slot waits: every run of the app that started in the window (regress waits too)
  const appRuns = runs.filter((r) => inWindow(r.startedAt));
  const slotWaits = (key) => {
    const ds = appRuns.map((r) => r[key]).filter((d) => d > 0);
    return { runs: ds.length, totalMs: sum(ds), medianMs: median(ds) };
  };

  const stopped = { infra: windowRuns.filter((r) => r.stopped === "infra").length, stall: windowRuns.filter((r) => r.stopped === "stall").length };
  // Regression runs (standalone or after a merge) that started in the window, and how many of them were cut short
  const regressRuns = appRuns.flatMap((r) => r.regress).filter((x) => inWindow(x.start));

  return {
    app, since: new Date(since).toISOString(), until: new Date(end).toISOString(), now: new Date(now).toISOString(),
    runs: {
      total: windowRuns.length,
      unfinished: windowRuns.filter((r) => !r.done && !r.abandoned).length,
      abandoned: windowRuns.filter((r) => r.abandoned).length,
    },
    ...(side ? { straddling } : {}),
    leadTime: { merged: merged.length, open: open.length, medianMs: median(leads), p90Ms: percentile(leads, 90) },
    firstPass: { merged: merged.length, firstPass: merged.filter((i) => i.firstPass).length, rate: share(merged.filter((i) => i.firstPass).length, merged.length) },
    attemptsPerMerged: { median: median(attemptsPer), mean: mean(attemptsPer) },
    extraAttempts: { granted: sum(windowRuns.map((r) => r.extensions)), runs: windowRuns.filter((r) => r.extensions > 0).length },
    wastedAttempts: {
      attempts: attempts.length, wasted: wasted.length, byCause, rate: share(wasted.length, attempts.length),
      share: Object.fromEntries(CAUSES.map((c) => [c, share(byCause[c], wasted.length)])),
      incidents, judgeVerdicts: { runs: judges.length, ...verdicts },
    },
    phases,
    agentE2e,
    humanWait: { count: waits.length, closed: closedWaits.length, totalMs: sum(closedWaits), medianMs: median(closedWaits), open: openWaits.length, openMs: sum(openWaits.map((w) => w.ms)), byKind: waitKinds },
    stoppedByInfra: { runs: stopped.infra + stopped.stall, ...stopped },
    slotWait: { build: slotWaits("slotWaitMs"), heavy: slotWaits("heavyWaitMs") },
    regressRuns: {
      runs: regressRuns.length,
      stoppedEarly: regressRuns.filter((x) => x.cut === "early").length,
      timeLimit: regressRuns.filter((x) => x.cut === "time limit").length,
    },
    issues: [...merged, ...open].map(({ waits: _w, ...i }) => ({ ...i, firstStart: new Date(i.firstStart).toISOString(), mergedAt: i.mergedAt !== null ? new Date(i.mergedAt).toISOString() : null })),
  };
}

// 45s / 12m / 3h05m / 2d04h
export function dur(msv) {
  if (msv === null || msv === undefined) return "-";
  const min = Math.round(msv / 60_000);
  if (msv < 60_000) return `${Math.round(msv / 1000)}s`;
  if (min < 60) return `${min}m`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h}h${String(min % 60).padStart(2, "0")}m`;
  return `${Math.floor(h / 24)}d${String(h % 24).padStart(2, "0")}h`;
}
const pct = (x) => (x === null ? "-" : `${Math.round(x * 100)}%`);
const num = (x) => (x === null ? "-" : Number.isInteger(x) ? String(x) : x.toFixed(1));

// Terminal columns (CJK and full-width characters take two)
export const width = (str) => [...str].reduce((n, ch) => n + (/[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/.test(ch) ? 2 : 1), 0);
const pad = (str, n) => str + " ".repeat(Math.max(0, n - width(str)));

// 2026-03-02 (local midnight) or 2026-03-02 13:40, in local time like the times --since / --until take
export function localTime(isoStr) {
  const d = new Date(isoStr);
  const p = (n) => String(n).padStart(2, "0");
  const day = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  return d.getHours() || d.getMinutes() ? `${day} ${p(d.getHours())}:${p(d.getMinutes())}` : day;
}

// One row per local day (or week, from Monday): how the issue runs went over time, to see a change take effect.
//   runs: build / resume runs that started that day; ok: of the finished ones, how many ended ok (failed, error and
//   abandoned are the rest); runMs: a finished run's time minus its slot waits; fullRegressMs: full regression runs
//   that weren't cut short. merged / leadMs: issues merged that day (as in KPI 1)
export function bucketStarts(since, until, step) {
  const d = new Date(since);
  d.setHours(0, 0, 0, 0);
  if (step === "week") d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  const starts = [];
  while (d.getTime() <= until) {
    starts.push(d.getTime());
    d.setDate(d.getDate() + (step === "week" ? 7 : 1));
  }
  return starts;
}

export function computeSeries(rawRuns, { app, since, until = null, now = Date.now(), issueInfo = new Map(), step = "day" } = {}) {
  const end = until ?? now;
  const runs = rawRuns.filter((r) => r?.app === app).map((raw) => ({ ...parseRun(raw), result: raw.result ?? null }));
  const starts = bucketStarts(since, end, step);
  const rows = starts.map((start, i) => {
    const stop = Math.min((starts[i + 1] ?? Infinity) - 1, end);
    const lo = Math.max(start, since);
    const inB = (t) => t !== null && t >= lo && t <= stop;
    const issueRuns = runs.filter((r) => r.issue && inB(r.startedAt));
    const finished = issueRuns.filter((r) => r.done || r.abandoned);
    const ok = finished.filter((r) => r.result === "ok").length;
    const runMs = finished.filter((r) => r.done && r.finishedAt !== null).map((r) => r.finishedAt - r.startedAt - r.slotWaitMs - r.heavyWaitMs);
    const full = runs.flatMap((r) => r.regress).filter((x) => x.scope === "full" && x.end !== null && !x.cut && inB(x.start)).map((x) => x.end - x.start - x.waitMs);
    const k = computeStats(rawRuns, { app, since: lo, until: stop, now, issueInfo });
    return {
      start: new Date(start).toISOString(),
      runs: issueRuns.length, finished: finished.length, ok, okRate: share(ok, finished.length),
      runMedianMs: median(runMs), runP90Ms: percentile(runMs, 90),
      wastedRate: k.wastedAttempts.rate, stoppedByInfra: k.stoppedByInfra.runs,
      merged: k.leadTime.merged, leadMedianMs: k.leadTime.medianMs,
      fullRegress: full.length, fullRegressMedianMs: median(full),
    };
  });
  return { app, step, since: new Date(since).toISOString(), until: new Date(end).toISOString(), rows };
}

export function renderSeries(s) {
  const head = ["", "runs", "ok", "run p50", "run p90", "無駄な試行", "インフラ", "マージ", "リード p50", "全件 regress"];
  const cells = s.rows.map((r) => [
    localTime(r.start).slice(5), String(r.runs), r.finished ? `${pct(r.okRate)} (${r.ok}/${r.finished})` : "-",
    dur(r.runMedianMs), dur(r.runP90Ms), pct(r.wastedRate), String(r.stoppedByInfra), String(r.merged), dur(r.leadMedianMs),
    r.fullRegress ? `${dur(r.fullRegressMedianMs)} (${r.fullRegress})` : "-",
  ]);
  const w = head.map((h, i) => Math.max(width(h), ...cells.map((c) => width(c[i]))));
  const line = (c) => "  " + c.map((x, i) => pad(x, w[i])).join("  ").trimEnd();
  return [`blindforge stats ${s.app} --by ${s.step}（${localTime(s.since)} 〜 ${localTime(s.until)}、${s.step === "week" ? "月曜はじまりの週" : "日"}ごと）`, line(head), ...cells.map(line)].join("\n");
}

// The human-readable table (narrow: fits in ~70 columns)
export function renderStats(s) {
  const rows = [];
  const row = (label, value) => rows.push(`  ${pad(label, 24)} ${value}`);
  const head = (t) => rows.push(`\n${t}`);
  rows.push(`blindforge stats ${s.app}  ${localTime(s.since)} 〜 ${localTime(s.until ?? s.now)}  (runs ${s.runs.total}${s.runs.unfinished ? `, 途中 ${s.runs.unfinished}` : ""}${s.runs.abandoned ? `, 放棄 ${s.runs.abandoned}` : ""})`);
  head("1. リードタイム（最初の run → マージ）");
  row("マージ / 未マージ", `${s.leadTime.merged} / ${s.leadTime.open}`);
  row("中央値 / p90", `${dur(s.leadTime.medianMs)} / ${dur(s.leadTime.p90Ms)}`);
  head("2. 一発マージ率");
  row("最初の run でマージ", `${s.firstPass.firstPass}/${s.firstPass.merged}  (${pct(s.firstPass.rate)})`);
  head("3. マージ 1 件あたりの試行（AI の実装）");
  row("中央値 / 平均", `${num(s.attemptsPerMerged.median)} / ${num(s.attemptsPerMerged.mean)}`);
  if (s.extraAttempts?.granted) row("maxAttempts 超えの追加", `${s.extraAttempts.granted} 回（${s.extraAttempts.runs} run）`);
  const w = s.wastedAttempts;
  head(`4. 無駄になった試行  ${w.wasted}/${w.attempts}`);
  const label = { infra: "インフラ", stall: "無応答で停止", flaky: "flaky", gates: "gates 失敗", holdout: "holdout 失敗", other: "その他" };
  for (const c of CAUSES) if (w.byCause[c] || ["gates", "holdout"].includes(c)) row(label[c], `${w.byCause[c]}  (${pct(w.share[c])})`);
  row("途中のリトライ", `インフラ ${w.incidents.infra} / 無応答 ${w.incidents.stall} / flaky ${w.incidents.flaky}`);
  row(`judge の判定（${w.judgeVerdicts.runs} 回）`, `test ${w.judgeVerdicts.test} / 実装 ${w.judgeVerdicts.implementation} / spec ${w.judgeVerdicts.spec} / 不明 ${w.judgeVerdicts.unsure}`);
  head("5. フェーズごとの時間（合計 / 1 回の中央値 / 回数）");
  for (const p of PHASES) {
    const x = s.phases[p] ?? { count: 0, totalMs: 0, medianMs: null };
    row(p, `${dur(x.totalMs)} / ${dur(x.medianMs)} / ${x.count}`);
  }
  if (s.agentE2e?.attempts) row("agent の e2e", `${s.agentE2e.runs} 回 / ${dur(s.agentE2e.totalMs)}（試行あたり ${s.agentE2e.perAttempt.toFixed(1)} 回）`);
  head("6. 人待ち（止まってから次の run かマージまで）");
  row("合計 / 中央値 / 件数", `${dur(s.humanWait.totalMs)} / ${dur(s.humanWait.medianMs)} / ${s.humanWait.closed}`);
  if (s.humanWait.open) row("まだ待っている", `${s.humanWait.open} 件（${dur(s.humanWait.openMs)}）`);
  const kinds = Object.entries(s.humanWait.byKind).map(([k, n]) => `${k} ${n}`).join(" / ");
  if (kinds) row("止まった理由", kinds);
  head("7. インフラで止まった run");
  row("件数", `${s.stoppedByInfra.runs}  (インフラ ${s.stoppedByInfra.infra} / 無応答 ${s.stoppedByInfra.stall})`);
  const rr = s.regressRuns;
  if (rr?.stoppedEarly || rr?.timeLimit) row("regress を途中で止めた", `${rr.stoppedEarly + rr.timeLimit}/${rr.runs}  (失敗が多くて早めに ${rr.stoppedEarly} / 時間切れ ${rr.timeLimit})`);
  head("8. スロット待ち（合計 / 中央値 / 待った run 数。フェーズの時間には入らない）");
  for (const [k, name] of [["build", "build スロット"], ["heavy", "heavy スロット"]]) {
    const x = s.slotWait?.[k] ?? { runs: 0, totalMs: 0, medianMs: null };
    row(name, `${dur(x.totalMs)} / ${dur(x.medianMs)} / ${x.runs}`);
  }
  if (s.slo) rows.push(`\n${renderSlo(s.slo, { title: "9. SLO" })}`);
  return rows.join("\n");
}

// ---- SLOs (the `slo` key of apps/<app>.yaml) ----
// Each SLO is a share of events that must be good: { within: "30m", target: 0.9 } = at least 90% take 30 minutes or less.
// infraFree has only a target. Every SLI is optional; window (default 7d) is how far back they look

// 45s / 30m / 3h / 2d / 1h30m → ms
export function parseDuration(v) {
  const str = String(v ?? "").trim();
  const parts = [...str.matchAll(/(\d+(?:\.\d+)?)([dhms])/g)];
  if (!parts.length || parts.map((p) => p[0]).join("") !== str) return null;
  const unit = { d: DAY, h: 3600_000, m: 60_000, s: 1000 };
  return sum(parts.map(([, n, u]) => Number(n) * unit[u]));
}

// SLI keys in display order, with their label. phase.<name> for each phase
export const SLI_LABELS = {
  slotWait: "スロット待ち", humanWait: "人待ち", leadTime: "リードタイム",
  regressAffected: "regress（affected）", regressFull: "regress（full）", infraFree: "インフラで止まらない run",
};
const DURATION_SLIS = ["slotWait", "humanWait", "leadTime", "regressAffected", "regressFull"];

// apps/<app>.yaml's slo → { window, windowMs, slis: [{ key, label, within, withinMs, target }] }. Throws on a bad config
export function parseSlo(cfg, where = "slo") {
  if (cfg === null || cfg === undefined) return null;
  if (typeof cfg !== "object" || Array.isArray(cfg)) throw new Error(`${where}: must be a map`);
  const known = ["window", "phases", ...DURATION_SLIS, "infraFree"];
  for (const k of Object.keys(cfg)) if (!known.includes(k)) throw new Error(`${where}.${k}: unknown SLO (known: ${known.join(", ")})`);
  const window = cfg.window === undefined ? "7d" : String(cfg.window);
  const windowMs = parseDuration(window);
  if (!windowMs) throw new Error(`${where}.window: not a duration (e.g. 7d, 24h): ${cfg.window}`);
  const one = (key, label, v, withWithin) => {
    if (typeof v !== "object" || v === null || Array.isArray(v)) throw new Error(`${where}.${key}: must be { ${withWithin ? "within, " : ""}target }`);
    for (const k of Object.keys(v)) if (!["within", "target"].includes(k)) throw new Error(`${where}.${key}.${k}: unknown key`);
    const target = v.target;
    if (typeof target !== "number" || !(target > 0 && target <= 1)) throw new Error(`${where}.${key}.target: a fraction in (0, 1], e.g. 0.9: ${target}`);
    if (!withWithin) {
      if (v.within !== undefined) throw new Error(`${where}.${key}: takes only target`);
      return { key, label, within: null, withinMs: null, target };
    }
    const withinMs = parseDuration(v.within);
    if (!withinMs) throw new Error(`${where}.${key}.within: not a duration (e.g. 30m, 3h): ${v.within}`);
    return { key, label, within: String(v.within), withinMs, target };
  };
  const slis = [];
  if (cfg.phases !== undefined) {
    if (typeof cfg.phases !== "object" || cfg.phases === null || Array.isArray(cfg.phases)) throw new Error(`${where}.phases: must be a map of phase → { within, target }`);
    for (const p of Object.keys(cfg.phases)) if (!PHASES.includes(p)) throw new Error(`${where}.phases.${p}: unknown phase (known: ${PHASES.join(", ")})`);
    for (const p of PHASES) if (cfg.phases[p] !== undefined) slis.push(one(`phases.${p}`, p, cfg.phases[p], true));
  }
  for (const k of DURATION_SLIS) if (cfg[k] !== undefined) slis.push(one(k, SLI_LABELS[k], cfg[k], true));
  if (cfg.infraFree !== undefined) slis.push(one("infraFree", SLI_LABELS.infraFree, cfg.infraFree, false));
  return { window, windowMs, slis };
}

// The events each SLI is measured on, in [since, until] (the same rules as computeStats):
//   phases.<p>:  finished phases of issue runs that started in the window (ms)
//   slotWait:    finished runs of the app (regress too) that started in the window: build + heavy slot wait (ms)
//   humanWait:   stops for a person in the window: { ms, open } (open: still waiting, measured to now)
//   leadTime:    issues merged in the window: first run → merge (ms)
//   regressAffected / regressFull: finished regression runs in runs that started in the window, minus their heavy-slot wait (ms).
//                A run killed, abandoned or ended by an error mid-regression (unfinished) is left out
//   infraFree:   finished issue runs that started in the window: true unless stopped by infra or a stall
export function sloEvents(rawRuns, { app, since, until = null, now = Date.now(), issueInfo = new Map() } = {}) {
  const allRuns = rawRuns.filter((r) => r?.app === app).map(parseRun);
  const end = until ?? now;
  const inWindow = (t) => t !== null && t >= since && t <= end;
  const appRuns = allRuns.filter((r) => inWindow(r.startedAt));
  const issueRuns = appRuns.filter((r) => r.issue);
  const issues = [...groupByIssue(allRuns)].map(([n, list]) => issueSummary(n, list, { closedAt: ms(issueInfo.get(n)?.closedAt), now }));
  const phases = Object.fromEntries(PHASES.map((p) => [p, []]));
  for (const ph of issueRuns.flatMap((r) => r.phases)) if (ph.end !== null && phases[ph.phase]) phases[ph.phase].push(ph.end - ph.start);
  const regress = appRuns.flatMap((r) => r.regress).filter((x) => x.end !== null);
  const regressMs = (scope) => regress.filter((x) => x.scope === scope && !x.unfinished).map((x) => Math.max(0, x.end - x.start - x.waitMs));
  return {
    phases,
    slotWait: appRuns.filter((r) => r.done).map((r) => r.slotWaitMs + r.heavyWaitMs),
    humanWait: issues.flatMap((i) => i.waits).filter((w) => inWindow(w.start)).map((w) => ({ ms: w.ms, open: w.open })),
    leadTime: issues.filter((i) => inWindow(i.mergedAt)).map((i) => i.leadMs),
    regressAffected: regressMs("affected"),
    regressFull: regressMs("full"),
    infraFree: issueRuns.filter((r) => r.done).map((r) => r.stopped !== "infra" && r.stopped !== "stall"),
  };
}

// Good / bad events of one SLI. A wait still going counts as bad once it is past `within`; until then it isn't counted
function goodBad(sli, ev) {
  if (sli.key === "infraFree") return { good: ev.infraFree.filter(Boolean).length, bad: ev.infraFree.filter((x) => !x).length };
  if (sli.key === "humanWait") {
    const done = ev.humanWait.filter((w) => !w.open || w.ms > sli.withinMs);
    return { good: done.filter((w) => !w.open && w.ms <= sli.withinMs).length, bad: done.filter((w) => w.open || w.ms > sli.withinMs).length };
  }
  const xs = sli.key.startsWith("phases.") ? ev.phases[sli.key.slice("phases.".length)] : ev[sli.key];
  return { good: xs.filter((d) => d <= sli.withinMs).length, bad: xs.filter((d) => d > sli.withinMs).length };
}

// One SLI → { key, label, target, within, n, good, bad, actual, ok, allowedBad, budgetLeft, budgetLeftShare }
//   allowedBad = floor((1 − target) × n), the error budget; budgetLeft = allowedBad − bad (negative: overspent).
//   ok: actual ≥ target (null with no events)
export function evaluateSli(sli, ev) {
  const { good, bad } = goodBad(sli, ev);
  const n = good + bad;
  const allowedBad = Math.floor((1 - sli.target) * n + 1e-9);
  const actual = share(good, n);
  return {
    key: sli.key, label: sli.label, target: sli.target, within: sli.within, n, good, bad, actual,
    ok: n ? actual + 1e-9 >= sli.target : null,
    allowedBad: n ? allowedBad : null, budgetLeft: n ? allowedBad - bad : null, budgetLeftShare: n && allowedBad ? (allowedBad - bad) / allowedBad : null,
  };
}

// Every SLO of the app over [since, until]. label: how the window was chosen ("7d" from the config, null for --since / --until)
export function computeSlo(rawRuns, slo, { app, since, until, now = Date.now(), issueInfo = new Map(), label = null } = {}) {
  const ev = sloEvents(rawRuns, { app, since, until, now, issueInfo });
  const slis = slo.slis.map((s) => evaluateSli(s, ev));
  return {
    app, window: { since: new Date(since).toISOString(), until: new Date(until ?? now).toISOString(), label },
    slis, violated: slis.filter((s) => s.ok === false).map((s) => s.key),
  };
}

// The SLO rows: target, actual (good/n), ✅/❌, error budget left
export function renderSlo(r, { title = "SLO" } = {}) {
  const range = `${localTime(r.window.since)} 〜 ${localTime(r.window.until)}`;
  const rows = [`${title}（${r.window.label ? `直近 ${r.window.label}: ` : ""}${range}）`];
  if (!r.slis.length) return [...rows, "  （SLO なし）"].join("\n");
  rows.push(`  ${pad("", 24)} ${pad("目標", 12)} ${pad("実績", 14)}    エラーバジェットの残り`);
  for (const s of r.slis) {
    const target = `${pct(s.target)}${s.within ? ` ≤ ${s.within}` : ""}`;
    const actual = s.n ? `${pct(s.actual)} (${s.good}/${s.n})` : "-";
    const mark = s.ok === null ? "- " : s.ok ? "✅" : "❌";
    const budget = s.n ? `${s.budgetLeft}/${s.allowedBad}${s.budgetLeftShare === null ? "" : ` (${pct(s.budgetLeftShare)})`}` : "-";
    rows.push(`  ${pad(s.label, 24)} ${pad(target, 12)} ${pad(actual, 14)} ${mark} ${budget}`);
  }
  return rows.join("\n");
}

// gh: when each issue was closed (null while open). Missing gh or a failed lookup leaves the issue out
export function ghIssueInfo(repo, issues, { exec = execFileSync, limit = 1000 } = {}) {
  const info = new Map();
  const opts = { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] };
  // One call for every closed issue (one call per issue took minutes once an app had a few hundred). If it fails, the
  // issues are looked up one by one as before
  try {
    const closed = JSON.parse(exec("gh", ["issue", "list", "-R", repo, "--state", "closed", "--limit", String(limit), "--json", "number,closedAt"], opts));
    const want = new Set([...issues].map(String));
    for (const j of closed) if (want.has(String(j.number)) && j.closedAt) info.set(String(j.number), { closedAt: j.closedAt });
    return info;
  } catch {
    // fall through
  }
  for (const n of issues) {
    try {
      const j = JSON.parse(exec("gh", ["issue", "view", String(n), "-R", repo, "--json", "state,closedAt"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }));
      if (j.state === "CLOSED" && j.closedAt) info.set(String(n), { closedAt: j.closedAt });
    } catch {
      // offline, or no such issue: fall back to the events
    }
  }
  return info;
}

// An ISO date or date-time: 2026-03-01, 2026-03-01T13:40, 2026-03-01T13:40:00Z, 2026-03-01T13:40+09:00.
// A date-time without a zone is local time (as Date.parse reads it); a bare date is UTC midnight (likewise)
const ISO_TIME = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/;
export const isIsoTime = (v) => ISO_TIME.test(v) && Number.isFinite(Date.parse(v));

// --since / --until: <N>d (N days before now), an ISO date or date-time, or anything else Date.parse reads
export function parseTime(v, now, flag) {
  const t = /^\d+d$/.test(v) ? now - parseInt(v, 10) * DAY : Date.parse(v);
  if (!Number.isFinite(t)) throw new Error(`${flag}: not a date: ${v}`);
  return t;
}

export function parseArgs(args, now = Date.now()) {
  // windowGiven: --since or --until was given (the SLOs then use the same window instead of their own)
  // gh: null until decided. --slo turns it on unless --no-gh: without the close times, issues merged by hand look like
  // people still waiting, and the human-wait and lead-time SLOs come out far worse than they are
  const opts = { app: null, since: now - 7 * DAY, until: null, compare: null, json: false, gh: null, stateDir: null, slo: false, check: false, windowGiven: false, by: null };
  const valued = ["--since", "--until", "--compare", "--state-dir", "--by"];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--json") opts.json = true;
    else if (a === "--gh") opts.gh = true;
    else if (a === "--no-gh") opts.gh = false;
    else if (a === "--slo") opts.slo = true;
    else if (a === "--check") opts.check = true;
    else if (valued.includes(a)) {
      const v = args[++i];
      if (v === undefined) throw new Error(`${a} needs a value`);
      if (a === "--state-dir") opts.stateDir = v;
      else if (a === "--by") {
        if (!["day", "week"].includes(v)) throw new Error("--by takes day or week");
        opts.by = v;
      }
      else if (a === "--compare") opts.compare = v;
      else {
        opts[a.slice(2)] = parseTime(v, now, a);
        opts.windowGiven = true;
      }
    } else if (a.startsWith("--")) throw new Error(`unknown option: ${a}`);
    else if (!opts.app) opts.app = a;
    else throw new Error(`unexpected argument: ${a}`);
  }
  if (!opts.app) throw new Error("usage: blindforge stats <app> [--since <time>|<N>d] [--until <time>|<N>d] [--compare <time>|<commit>] [--slo [--check]] [--by day|week] [--json] [--gh|--no-gh] [--state-dir <dir>]");
  if (opts.until !== null && opts.until < opts.since) throw new Error("--until is before --since");
  if (opts.check && !opts.slo) throw new Error("--check works only with --slo");
  if (opts.slo && opts.compare !== null) throw new Error("--slo doesn't work with --compare");
  if (opts.by && (opts.slo || opts.compare !== null)) throw new Error("--by doesn't work with --slo or --compare");
  opts.gh ??= opts.slo;
  return opts;
}

// git in the blindforge checkout. Throws like execFileSync (err.status is git's exit code)
const gitIn = (root) => (args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });

// The commit the blindforge checkout at root is on (short hash), for the run file. null when root isn't the top of a
// git checkout (installed from a tarball, or inside another repository)
export function blindforgeCommit(root, { git = gitIn(root) } = {}) {
  try {
    const [top, head] = git(["rev-parse", "--show-toplevel", "--short", "HEAD"]).trim().split("\n");
    if (!head || realpathSync(top) !== realpathSync(root)) return null;
    return head.trim();
  } catch {
    return null;
  }
}

// --compare <time | commit-ish> → { by: "time"|"commit", ref, at, after(run) }
//   A time splits by the run's start. A commit-ish of the blindforge repository splits at its committer time, except that
//   a run that recorded its blindforgeCommit is "after" exactly when that commit includes the ref
//   (git merge-base --is-ancestor). Each distinct run commit is checked once; one git can't place (not in this clone)
//   falls back to the time
export function compareSplit(value, { git }) {
  if (isIsoTime(value)) {
    const at = Date.parse(value);
    return { by: "time", ref: value, at, after: (r) => r.startedAt !== null && r.startedAt >= at };
  }
  let at;
  try {
    at = Date.parse(git(["log", "-1", "--format=%cI", value]).trim());
  } catch {
    at = NaN;
  }
  if (!Number.isFinite(at)) throw new Error(`--compare: not an ISO time or a commit of the blindforge repository: ${value}`);
  const cache = new Map();
  const includes = (commit) => {
    if (!cache.has(commit)) {
      let v;
      try {
        git(["merge-base", "--is-ancestor", value, commit]);
        v = true;
      } catch (e) {
        v = e?.status === 1 ? false : null; // 1: not an ancestor; anything else: git doesn't know the commit
      }
      cache.set(commit, v);
    }
    return cache.get(commit);
  };
  const after = (r) => {
    const v = r.commit ? includes(r.commit) : null;
    return v ?? (r.startedAt !== null && r.startedAt >= at);
  };
  return { by: "commit", ref: value, at, after };
}

// Both sides of --compare: { split: { by, ref, at }, before, after }
export function computeCompare(rawRuns, split, opts) {
  return {
    split: { by: split.by, ref: split.ref, at: new Date(split.at).toISOString() },
    before: computeStats(rawRuns, { ...opts, side: (r) => !split.after(r) }),
    after: computeStats(rawRuns, { ...opts, side: (r) => split.after(r) }),
  };
}

// Fewer merged issues than this on a side: lead time and first pass are marked "(n small)"
export const SMALL_N = 5;

// One comparison row's change: "-3m ↓", "+12pt ↑", "0 →"
function delta(b, a, kind) {
  if (b === null || b === undefined || a === null || a === undefined) return "-";
  const d = a - b;
  const arrow = d > 0 ? "↑" : d < 0 ? "↓" : "→";
  const sign = d > 0 ? "+" : d < 0 ? "-" : "";
  const abs = Math.abs(d);
  const v = kind === "dur" ? (abs ? dur(abs) : "0") : kind === "pct" ? `${Math.round(abs * 100)}pt` : Number.isInteger(abs) ? String(abs) : abs.toFixed(1);
  return `${sign}${v} ${arrow}`;
}

// The before / after table (narrow: label, before, after, change in ~60 columns).
// Per-attempt numbers come first: they need no merges. Lead time and first pass need merged issues, so they say
// "(n small)" when a side has fewer than SMALL_N
export function renderCompare(c) {
  const { before: b, after: a, split } = c;
  const rows = [];
  const fmt = { dur, pct, num };
  const row = (label, bv, av, kind, note = "") =>
    rows.push(`  ${pad(label, 24)} ${pad(fmt[kind](bv ?? null), 8)} ${pad(fmt[kind](av ?? null), 8)} ${delta(bv, av, kind)}${note}`);
  const head = (t) => rows.push(`\n${t}`);
  const splitLabel = split.by === "commit" ? `commit ${split.ref}（${localTime(split.at)}）` : localTime(split.at);
  rows.push(`blindforge stats ${b.app}  ${localTime(b.since)} 〜 ${localTime(b.until)}`);
  rows.push(`前後の境目: ${splitLabel}`);
  rows.push(`runs: 前 ${b.runs.total} / 後 ${a.runs.total}`);
  if (b.straddling) rows.push(`前後にまたがる issue: ${b.straddling}（マージした issue の数字に入れない）`);
  rows.push(`\n  ${pad("", 24)} ${pad("前", 8)} ${pad("後", 8)} 差`);

  head("試行（マージがなくても比べられる）");
  row("マージ 1 件あたり 中央値", b.attemptsPerMerged.median, a.attemptsPerMerged.median, "num");
  row("試行の数", b.wastedAttempts.attempts, a.wastedAttempts.attempts, "num");
  row("無駄になった試行", b.wastedAttempts.rate, a.wastedAttempts.rate, "pct");
  const label = { infra: "インフラ", stall: "無応答で停止", flaky: "flaky", gates: "gates 失敗", holdout: "holdout 失敗", other: "その他" };
  for (const k of CAUSES) {
    if (!b.wastedAttempts.byCause[k] && !a.wastedAttempts.byCause[k] && !["gates", "holdout"].includes(k)) continue;
    row(`  うち ${label[k]}`, b.wastedAttempts.share[k], a.wastedAttempts.share[k], "pct");
  }
  head("フェーズ 1 回の中央値");
  for (const p of PHASES) row(p, b.phases[p]?.medianMs, a.phases[p]?.medianMs, "dur");

  const small = b.leadTime.merged < SMALL_N || a.leadTime.merged < SMALL_N ? "  (n small)" : "";
  head("マージした issue");
  row("マージ", b.leadTime.merged, a.leadTime.merged, "num", small);
  row("リードタイム 中央値", b.leadTime.medianMs, a.leadTime.medianMs, "dur", small);
  row("一発マージ率", b.firstPass.rate, a.firstPass.rate, "pct", small);

  head("待ち・止まった run");
  row("人待ち 中央値", b.humanWait.medianMs, a.humanWait.medianMs, "dur");
  row("インフラで止まった run", b.stoppedByInfra.runs, a.stoppedByInfra.runs, "num");
  row("heavy スロット待ち 合計", b.slotWait.heavy.totalMs, a.slotWait.heavy.totalMs, "dur");
  return rows.join("\n");
}

// Issue numbers of the app's runs (for --gh)
const issueNumbers = (raw, app) =>
  [...new Set(raw.filter((r) => r.app === app && ISSUE_COMMANDS.has(r.command) && /^\d+$/.test(String(r.target))).map((r) => String(r.target)))];

// CLI: blindforge stats <app> [--since <time>] [--until <time>] [--compare <time|commit>] [--slo [--check]] [--json] [--gh|--no-gh] [--state-dir <dir>]
//   git: runs git in the blindforge checkout (for --compare <commit>); injectable for tests
//   The SLOs (the app config's slo) are measured over their own window (slo.window back from now) unless --since or
//   --until is given. --slo prints only them; --slo --check returns 1 when one is violated
export function statsMain(root, args, { loadApp, now = Date.now(), out = console.log, git = gitIn(root), ghInfo = ghIssueInfo } = {}) {
  const opts = parseArgs(args, now);
  const raw = readRuns(opts.stateDir ?? join(root, "state"));
  // Without an app config (stats of a state dir only) there are no SLOs; --gh needs the config's repo
  let cfg = null;
  if (loadApp) {
    try {
      cfg = loadApp(opts.app);
    } catch (e) {
      if (opts.gh || opts.slo) throw e;
    }
  }
  const slo = parseSlo(cfg?.slo, `apps/${opts.app}.yaml slo`);
  if (opts.slo && !slo) throw new Error(`no slo in apps/${opts.app}.yaml (see "SLOs" in the README)`);
  const issueInfo = opts.gh ? ghInfo(cfg.repo, issueNumbers(raw, opts.app)) : new Map();
  const sloResult = slo && opts.compare === null
    ? computeSlo(raw, slo, opts.windowGiven
      ? { app: opts.app, since: opts.since, until: opts.until ?? now, now, issueInfo }
      : { app: opts.app, since: now - slo.windowMs, until: now, now, issueInfo, label: slo.window })
    : null;
  if (opts.slo) {
    out(opts.json ? JSON.stringify(sloResult, null, 2) : renderSlo(sloResult, { title: `blindforge stats ${opts.app} --slo\nSLO` }));
    return opts.check && sloResult.violated.length ? 1 : 0;
  }
  const base = { app: opts.app, since: opts.since, until: opts.until, now, issueInfo };
  if (opts.by) {
    const series = computeSeries(raw, { ...base, step: opts.by });
    out(opts.json ? JSON.stringify(series, null, 2) : renderSeries(series));
    return 0;
  }
  if (opts.compare !== null) {
    const c = computeCompare(raw, compareSplit(opts.compare, { git }), base);
    out(opts.json ? JSON.stringify(c, null, 2) : renderCompare(c));
    return 0;
  }
  const stats = computeStats(raw, base);
  if (sloResult) stats.slo = sloResult;
  out(opts.json ? JSON.stringify(stats, null, 2) : renderStats(stats));
  return 0;
}
