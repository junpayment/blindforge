// Catching builds that have stopped making progress, early:
//   - per-phase time limits (`timeouts` in the app config)
//   - an output watchdog: a phase whose output (and progress files) stop growing for `stallMinutes` is cut off
//   - a quick check that Docker still answers before each phase
//   - on macOS, keeping the machine awake while a long command runs (`caffeinate`)
//
// Run as a script (`node stall.mjs <cmd> [args…]`), this file is the watchdog itself: it runs <cmd> as its child,
// passes its output through, and kills it when nothing has moved for a while. Settings come from BLINDFORGE_WATCH.

import { spawn, spawnSync } from "node:child_process";
import { existsSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { constants } from "node:os";
import { fileURLToPath } from "node:url";

export const STALL_SCRIPT = fileURLToPath(import.meta.url);

// Minutes per phase. holdoutWriter is the test-writing AI; regress is the full regression run
export const DEFAULT_TIMEOUTS = { agent: 30, gates: 15, holdout: 20, holdoutWriter: 20, regress: 45 };

const positive = (v) => (typeof v === "number" && v > 0 ? v : undefined);

// The time limits of an app: `timeouts` over the older `timeoutsMinutes` over the defaults.
// As before, a config that sets only `holdout` gets 3x that for `regress`
export function timeouts(app) {
  const user = {};
  for (const src of [app?.timeoutsMinutes, app?.timeouts]) {
    for (const [k, v] of Object.entries(src ?? {})) if (positive(v)) user[k] = v;
  }
  const out = { ...DEFAULT_TIMEOUTS, ...user };
  if (!user.regress && user.holdout) out.regress = user.holdout * 3;
  return out;
}

// Minutes without output before a phase counts as stalled. 0 or false turns the watchdog off
export function stallMinutes(app) {
  const v = app?.stallMinutes;
  if (v === 0 || v === false) return 0;
  return positive(v) ?? 10;
}

// The latest modification time (ms) among the files that exist, or 0 if none do
export function lastActivity(paths) {
  let latest = 0;
  for (const p of paths ?? []) {
    try {
      if (p && existsSync(p)) latest = Math.max(latest, statSync(p).mtimeMs);
    } catch {
      // a file removed between the two calls doesn't count
    }
  }
  return latest;
}

// Does Docker still answer? A Docker Desktop that has frozen accepts `docker info` but leaves new containers in Created,
// so when the image is known, start a throwaway container too. Returns null when fine, or what went wrong
export function checkDocker({ image, timeoutMs = 30_000 } = {}) {
  const sec = Math.round(timeoutMs / 1000);
  const probes = [["info", "--format", "{{.ServerVersion}}"], ...(image ? [["run", "--rm", "--network", "none", image, "true"]] : [])];
  for (const args of probes) {
    const res = spawnLimited("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: timeoutMs });
    if (res.error?.code === "ETIMEDOUT") return `Docker is not responding (\`docker ${args[0]}\` did not return within ${sec} seconds). Restart Docker and try again`;
    if (res.status !== 0) return `Docker is not responding (\`docker ${args[0]}\` failed: ${(res.stderr || res.error?.message || "").trim()})`;
  }
  return null;
}

// Exit code docker itself uses when it could not run the container (e.g. Docker Desktop restarted mid-run).
// Not the command's own failure, so it never counts against the AI's attempts
export const DOCKER_ERROR_EXIT = 125;
export const timedOut = (res) => res?.error?.code === "ETIMEDOUT";
export const dockerFailed = (res) => res?.status === DOCKER_ERROR_EXIT;

// Was a phase's run cut off by something other than the command itself: its time limit, the output watchdog
// (compose's `watch`), or docker's own error. Such a run is retried once, and then stops as an infrastructure failure
export const stopped = (res) => timedOut(res) || Boolean(res?.stalled) || dockerFailed(res);
export function stopReason(res, limit) {
  if (res?.stalled) return `produced no output for ${res.stalled} minutes`;
  if (dockerFailed(res)) return `could not be run by Docker (exit ${DOCKER_ERROR_EXIT}; Docker may have restarted)`;
  return `did not finish within ${limit} minutes`;
}

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// After docker's own error, give Docker a little time to come back (a Docker Desktop restart takes a minute or two):
// call checkDocker until it answers or waitMs runs out. Returns null when Docker answers, or the last error
export function waitForDocker({ image, waitMs = 3 * 60_000, intervalMs = 15_000, check = checkDocker, sleep = sleepSync, now = Date.now } = {}) {
  const until = now() + waitMs;
  for (;;) {
    const down = check({ image });
    if (!down) return null;
    if (now() + intervalMs > until) return `${down}. Waited ${Math.round(waitMs / 6_000) / 10} minutes for it to come back`;
    sleep(intervalMs);
  }
}

// On macOS, keep the machine (and its disk) awake until this process exits. `caffeinate: false` in the app config turns it off
export function keepAwake(app) {
  if (process.platform !== "darwin" || app?.caffeinate === false) return false;
  try {
    const child = spawn("caffeinate", ["-is", "-w", String(process.pid)], { detached: true, stdio: "ignore" });
    child.on("error", () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

// Environment for running a command under the watchdog (see watch() below)
// killMs: how long after SIGTERM the command gets SIGKILL
export function watchEnv({ stallMs, files = [], marker, killMs }) {
  return { BLINDFORGE_WATCH: JSON.stringify({ stallMs, files, marker, killMs }) };
}

// spawnSync with a time limit that actually stops the command. spawnSync's own `timeout` sends one SIGTERM to its direct
// child and then waits for it to exit. On macOS `docker` is a wrapper that runs `com.docker.cli` as its child, and when
// Docker Desktop freezes neither of them exits on SIGTERM, so spawnSync never returns. Here the command runs under the
// watchdog (no stall check), which on the time limit signals the command's whole process group and follows up with SIGKILL.
// The result is spawnSync's: `error.code === "ETIMEDOUT"` (timedOut) on a timeout, otherwise the command's exit code
export function spawnLimited(cmd, args, { env = process.env, killMs, ...opts } = {}) {
  return spawnSync(process.execPath, [STALL_SCRIPT, cmd, ...args], { ...opts, env: { ...env, ...watchEnv({ stallMs: 0, killMs }) } });
}

// The watchdog: runs the command, passes stdin/stdout/stderr through, and exits with its exit code.
// When neither its output nor any of `files` has changed for stallMs, it writes `marker` and stops the command
// (SIGTERM, then SIGKILL). A SIGTERM from outside (spawnSync's timeout) is passed on the same way.
// The command runs in its own process group and the signal goes to the whole group: `docker compose` runs as a child of
// `docker`, and a child left behind would hold the output open.
// With stallMs 0 there is nothing to watch, so the command writes to this process's stdout/stderr directly
function watch([cmd, ...args]) {
  const { stallMs, files = [], marker, killMs = 15_000 } = JSON.parse(process.env.BLINDFORGE_WATCH ?? "{}");
  delete process.env.BLINDFORGE_WATCH;
  const child = spawn(cmd, args, { stdio: stallMs ? ["inherit", "pipe", "pipe"] : "inherit", detached: true });
  const signal = (sig) => {
    try { process.kill(-child.pid, sig); } catch { try { child.kill(sig); } catch {} }
  };
  let lastOutput = Date.now();
  const seen = () => { lastOutput = Date.now(); };
  child.stdout?.on("data", seen).pipe(process.stdout);
  child.stderr?.on("data", seen).pipe(process.stderr);

  let killer;
  const stop = () => {
    if (killer) return;
    signal("SIGTERM");
    killer = setTimeout(() => {
      signal("SIGKILL");
      // Should something outside the group still hold the output open, don't wait for it forever
      setTimeout(() => process.exit(128 + constants.signals.SIGKILL), 5_000).unref();
    }, killMs);
    killer.unref();
  };
  process.on("SIGTERM", stop);
  process.on("SIGHUP", stop);
  // The command is in its own group, so pass Ctrl+C on and wait for it to exit instead of leaving it behind
  process.on("SIGINT", () => signal("SIGINT"));

  const poll = stallMs && setInterval(() => {
    const last = Math.max(lastOutput, lastActivity(files));
    if (Date.now() - last < stallMs) return;
    if (marker) {
      try { writeFileSync(marker, String(Math.round((Date.now() - last) / 1000))); } catch {}
    }
    process.stderr.write(`\n[blindforge] no output for ${Math.round(stallMs / 60_000 * 10) / 10} minutes, stopping\n`);
    clearInterval(poll);
    stop();
  }, Math.min(15_000, Math.max(200, stallMs / 4)));

  child.on("error", (e) => {
    process.stderr.write(`${e.message}\n`);
    process.exitCode = 127;
    clearInterval(poll);
  });
  child.on("close", (code, signal) => {
    clearInterval(poll);
    if (killer) clearTimeout(killer);
    process.exitCode = code ?? 128 + (constants.signals[signal] ?? 15);
    process.removeAllListeners("SIGTERM");
    process.removeAllListeners("SIGHUP");
    process.removeAllListeners("SIGINT");
  });
}

const isMain = () => {
  try { return realpathSync(process.argv[1]) === realpathSync(STALL_SCRIPT); } catch { return false; }
};
if (process.argv[1] && isMain()) watch(process.argv.slice(2));
