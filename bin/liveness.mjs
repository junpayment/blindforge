// Is the process that wrote a record (a run file, a slot, a ticket, a lock) still running?
//
// A pid alone can't tell: a build killed hard leaves its run file (no result) or its slot behind, and the OS later hands
// its pid to an unrelated process (macOS reuses pids quickly, often for system daemons). Checked by pid only, that dead
// build looks alive forever: it holds a slot, or keeps a queue's full regression waiting for "other builds".
//
// So every record also stores its process's start time, `pidStartedAt` (ms since the epoch, from `ps -o lstart=`), and a
// record counts as alive only when its pid exists AND that process started at the recorded time (within
// START_TOLERANCE_MS: lstart has whole seconds). Records written before this field existed fall back to the command
// line: the process must look like blindforge (`ps -o command=` contains "blindforge").
// Where ps can't be run at all, the pid alone decides (the old behaviour).
import { spawnSync } from "node:child_process";

export const START_TOLERANCE_MS = 5_000;
const PS_TIMEOUT_MS = 5_000;

// The pid exists (EPERM: it exists but belongs to another user)
export function pidAlive(pid, { kill = process.kill.bind(process) } = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

// "Wed Dec  2 10:00:00 2026 /usr/bin/node …" → { startedAt (ms, or null when unparsable), command }
export function parsePsLine(line) {
  const text = String(line ?? "").replace(/\n+$/, "");
  const m = text.match(/^\s*([A-Za-z]{3}\s+[A-Za-z]{3}\s+\d{1,2}\s+\d{1,2}:\d{2}:\d{2}\s+\d{4})\s?(.*)$/);
  if (!m) return { startedAt: null, command: text.trim() };
  const t = Date.parse(m[1].replace(/\s+/g, " "));
  return { startedAt: Number.isFinite(t) ? t : null, command: m[2].trim() };
}

// What ps says about a pid: { startedAt, command }, null when there is no such process, undefined when ps can't be run
export function psInfo(pid, { run = spawnSync } = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const res = run("ps", ["-o", "lstart=", "-o", "command=", "-p", String(pid)], {
    encoding: "utf8", timeout: PS_TIMEOUT_MS, env: { ...process.env, LC_ALL: "C", LANG: "C" },
  });
  if (res.error) return undefined;
  const line = String(res.stdout ?? "").split("\n").find((l) => l.trim());
  if (res.status === 0 && line) return parsePsLine(line);
  // Nothing listed and no complaint: the process is gone (it exited after the caller's kill check). Anything else
  // (an unknown keyword, a ps that differs): unknown
  return !line && !String(res.stderr ?? "").trim() ? null : undefined;
}

// When a pid's process started (ms), or null when unknown
export function processStartedAt(pid, { ps = psInfo } = {}) {
  const info = ps(pid);
  return info && Number.isFinite(info.startedAt) ? info.startedAt : null;
}

// This process's start time, read once. Taken from ps like the readers do, so both sides round the same way; without ps,
// from the process's uptime
let own;
export function ownStartedAt() {
  if (own === undefined) own = processStartedAt(process.pid) ?? Math.round(Date.now() - process.uptime() * 1000);
  return own;
}

// Is the process behind a record alive? record: { pid, pidStartedAt? }. cmdHint: what a legacy record's command line
// must contain. kill / ps: injectable for tests
export function isSameProcessAlive(record, { cmdHint = "blindforge", kill, ps = psInfo, self = process.pid } = {}) {
  const pid = record?.pid;
  if (!pidAlive(pid, kill ? { kill } : undefined)) return false;
  if (pid === self && !kill) return true;
  const info = ps(pid);
  if (info === undefined) return true; // no ps: the pid is all we have
  if (info === null) return false;
  const want = Number(record?.pidStartedAt);
  if (Number.isFinite(want) && want > 0 && Number.isFinite(info.startedAt)) {
    return Math.abs(info.startedAt - want) <= START_TOLERANCE_MS;
  }
  return String(info.command ?? "").includes(cmdHint);
}
