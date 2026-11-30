// blindforge stats: speed and quality numbers from the run history in state/
// (state/<app>-<command>-<target>-<runId>.json, the files blindforge status reads).
// Everything here is a pure function of the run files, except readRuns (the disk) and ghIssueInfo (gh).
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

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
  if (/^gates: lint/.test(m) || /Running the gates once more$/.test(m)) return "gates";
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

// One run file → a normalized run
//   attempts: implementation attempts ({ n, kind: agent|score, start, outcome: passed|failed|stopped|open, cause, incidents })
//   phases:   [{ phase, start, end }]   (end null while it's still going)
//   judges:   [{ at, test, implementation, spec, unsure }]
//   extensions: attempts granted beyond maxAttempts because the run was still improving
//   slotWaitMs / heavyWaitMs: time waited for a build slot / heavy slots, in total (from the run file; 0 if it never waited)
//   humanStops: [{ at, kind }], incidents: [{ at, kind: infra|stall|flaky }], mergedAt, stopped: infra|stall|other|null
export function parseRun(raw) {
  const events = Array.isArray(raw?.events) ? raw.events : [];
  const target = String(raw?.target ?? "");
  const finishedAt = ms(raw?.finishedAt);
  const run = {
    file: raw?.file, command: raw?.command, app: raw?.app,
    issue: ISSUE_COMMANDS.has(raw?.command) && /^\d+$/.test(target) ? target : null,
    startedAt: ms(raw?.startedAt) ?? ms(events[0]?.at),
    finishedAt, done: raw?.stage === "done" || finishedAt !== null, result: raw?.result ?? null,
    attempts: [], phases: [], judges: [], humanStops: [], incidents: [], mergedAt: null, stopped: null, extensions: 0,
    slotWaitMs: waitMs(raw?.slotWaitMs), heavyWaitMs: waitMs(raw?.heavyWaitMs),
  };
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

    const p = phaseOf(m);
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
  return run;
}

// state dir → raw run files (unreadable ones skipped)
export function readRuns(dir) {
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
    .filter((r) => r && Array.isArray(r.events));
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
      waits.push({ issue, kind: s.kind, start: s.at, end, ms: (end ?? now) - s.at, open: end === null });
    }
  }
  return { issue, firstStart, mergedAt, leadMs: mergedAt !== null ? mergedAt - firstStart : null, runs: runs.length, agentAttempts, firstPass, waits };
}

// Every KPI for one app. runs: raw run files (all history; the window is applied here)
//   issueInfo: Map issue → { closedAt } from gh (optional)
export function computeStats(rawRuns, { app, since, now = Date.now(), issueInfo = new Map() } = {}) {
  const runs = rawRuns.filter((r) => r?.app === app).map(parseRun);
  const inWindow = (t) => t !== null && t >= since && t <= now;

  // Issues: merged in the window, or still open with a run in the window
  const byIssue = groupByIssue(runs);
  const issues = [...byIssue].map(([n, list]) => issueSummary(n, list, { closedAt: ms(issueInfo.get(n)?.closedAt), now }));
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

  const waits = issues.flatMap((i) => i.waits).filter((w) => inWindow(w.start));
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

  return {
    app, since: new Date(since).toISOString(), now: new Date(now).toISOString(),
    runs: { total: windowRuns.length, unfinished: windowRuns.filter((r) => !r.done).length },
    leadTime: { merged: merged.length, open: open.length, medianMs: median(leads), p90Ms: percentile(leads, 90) },
    firstPass: { merged: merged.length, firstPass: merged.filter((i) => i.firstPass).length, rate: share(merged.filter((i) => i.firstPass).length, merged.length) },
    attemptsPerMerged: { median: median(attemptsPer), mean: mean(attemptsPer) },
    extraAttempts: { granted: sum(windowRuns.map((r) => r.extensions)), runs: windowRuns.filter((r) => r.extensions > 0).length },
    wastedAttempts: {
      attempts: attempts.length, wasted: wasted.length, byCause,
      share: Object.fromEntries(CAUSES.map((c) => [c, share(byCause[c], wasted.length)])),
      incidents, judgeVerdicts: { runs: judges.length, ...verdicts },
    },
    phases,
    humanWait: { count: waits.length, closed: closedWaits.length, totalMs: sum(closedWaits), medianMs: median(closedWaits), open: openWaits.length, openMs: sum(openWaits.map((w) => w.ms)), byKind: waitKinds },
    stoppedByInfra: { runs: stopped.infra + stopped.stall, ...stopped },
    slotWait: { build: slotWaits("slotWaitMs"), heavy: slotWaits("heavyWaitMs") },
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

// The human-readable table (narrow: fits in ~70 columns)
export function renderStats(s) {
  const rows = [];
  const row = (label, value) => rows.push(`  ${pad(label, 24)} ${value}`);
  const head = (t) => rows.push(`\n${t}`);
  rows.push(`blindforge stats ${s.app}  ${s.since.slice(0, 10)} 〜 ${s.now.slice(0, 10)}  (runs ${s.runs.total}${s.runs.unfinished ? `, 途中 ${s.runs.unfinished}` : ""})`);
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
  head("6. 人待ち（止まってから次の run かマージまで）");
  row("合計 / 中央値 / 件数", `${dur(s.humanWait.totalMs)} / ${dur(s.humanWait.medianMs)} / ${s.humanWait.closed}`);
  if (s.humanWait.open) row("まだ待っている", `${s.humanWait.open} 件（${dur(s.humanWait.openMs)}）`);
  const kinds = Object.entries(s.humanWait.byKind).map(([k, n]) => `${k} ${n}`).join(" / ");
  if (kinds) row("止まった理由", kinds);
  head("7. インフラで止まった run");
  row("件数", `${s.stoppedByInfra.runs}  (インフラ ${s.stoppedByInfra.infra} / 無応答 ${s.stoppedByInfra.stall})`);
  head("8. スロット待ち（合計 / 中央値 / 待った run 数。フェーズの時間には入らない）");
  for (const [k, name] of [["build", "build スロット"], ["heavy", "heavy スロット"]]) {
    const x = s.slotWait?.[k] ?? { runs: 0, totalMs: 0, medianMs: null };
    row(name, `${dur(x.totalMs)} / ${dur(x.medianMs)} / ${x.runs}`);
  }
  return rows.join("\n");
}

// gh: when each issue was closed (null while open). Missing gh or a failed lookup leaves the issue out
export function ghIssueInfo(repo, issues, { exec = execFileSync } = {}) {
  const info = new Map();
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

export function parseArgs(args, now = Date.now()) {
  const opts = { app: null, since: now - 7 * DAY, json: false, gh: false, stateDir: null };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--json") opts.json = true;
    else if (a === "--gh") opts.gh = true;
    else if (a === "--since" || a === "--state-dir") {
      const v = args[++i];
      if (v === undefined) throw new Error(`${a} needs a value`);
      if (a === "--state-dir") opts.stateDir = v;
      else {
        const t = /^\d+d$/.test(v) ? now - parseInt(v, 10) * DAY : Date.parse(v);
        if (!Number.isFinite(t)) throw new Error(`--since: not a date: ${v}`);
        opts.since = t;
      }
    } else if (a.startsWith("--")) throw new Error(`unknown option: ${a}`);
    else if (!opts.app) opts.app = a;
    else throw new Error(`unexpected argument: ${a}`);
  }
  if (!opts.app) throw new Error("usage: blindforge stats <app> [--since <date>|<N>d] [--json] [--gh] [--state-dir <dir>]");
  return opts;
}

// CLI: blindforge stats <app> [--since <date>] [--json] [--gh] [--state-dir <dir>]
export function statsMain(root, args, { loadApp, now = Date.now(), out = console.log } = {}) {
  const opts = parseArgs(args, now);
  const raw = readRuns(opts.stateDir ?? join(root, "state"));
  let issueInfo = new Map();
  if (opts.gh) {
    const issues = [...new Set(raw.filter((r) => r.app === opts.app && ISSUE_COMMANDS.has(r.command) && /^\d+$/.test(String(r.target))).map((r) => String(r.target)))];
    issueInfo = ghIssueInfo(loadApp(opts.app).repo, issues);
  }
  const stats = computeStats(raw, { app: opts.app, since: opts.since, now, issueInfo });
  out(opts.json ? JSON.stringify(stats, null, 2) : renderStats(stats));
  return 0;
}
