import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DEFAULT_TIMEOUTS, dockerFailed, lastActivity, spawnLimited, STALL_SCRIPT, stallMinutes, stopped, stopReason, timedOut, timeouts, waitForDocker, watchEnv } from "../bin/stall.mjs";

test("timeouts: defaults, the old timeoutsMinutes key, and timeouts over it", () => {
  assert.deepEqual(timeouts({}), DEFAULT_TIMEOUTS);
  assert.deepEqual(timeouts({ timeoutsMinutes: { agent: 90 } }), { ...DEFAULT_TIMEOUTS, agent: 90 });
  assert.equal(timeouts({ timeoutsMinutes: { agent: 90 }, timeouts: { agent: 40 } }).agent, 40);
  assert.equal(timeouts({ timeouts: { gates: "x", holdout: -1 } }).gates, DEFAULT_TIMEOUTS.gates);
  // As before, only holdout set: regress is 3x holdout
  assert.equal(timeouts({ timeoutsMinutes: { holdout: 30 } }).regress, 90);
  assert.equal(timeouts({ timeouts: { holdout: 30, regress: 50 } }).regress, 50);
});

test("stallMinutes: default 10, 0 or false turns it off", () => {
  assert.equal(stallMinutes({}), 10);
  assert.equal(stallMinutes({ stallMinutes: 5 }), 5);
  assert.equal(stallMinutes({ stallMinutes: 0 }), 0);
  assert.equal(stallMinutes({ stallMinutes: false }), 0);
});

test("lastActivity: latest mtime among existing files, 0 if none", () => {
  const dir = mkdtempSync(join(tmpdir(), "stall-test-"));
  try {
    const a = join(dir, "a"), b = join(dir, "b");
    writeFileSync(a, "");
    writeFileSync(b, "");
    utimesSync(a, 1000, 1000);
    utimesSync(b, 2000, 2000);
    assert.equal(lastActivity([a, b, join(dir, "missing")]), 2_000_000);
    assert.equal(lastActivity([join(dir, "missing")]), 0);
    assert.equal(lastActivity(undefined), 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const runWatched = (script, { stallMs, files = [] }) => {
  const dir = mkdtempSync(join(tmpdir(), "stall-test-"));
  const marker = join(dir, "marker");
  const res = spawnSync(process.execPath, [STALL_SCRIPT, "sh", "-c", script], {
    encoding: "utf8", env: { ...process.env, ...watchEnv({ stallMs, files, marker }) }, timeout: 30_000,
  });
  const stalled = existsSync(marker);
  rmSync(dir, { recursive: true, force: true });
  return { res, stalled };
};

test("watchdog: passes output and exit code through", () => {
  const { res, stalled } = runWatched("echo out; echo err >&2; exit 97", { stallMs: 5_000 });
  assert.equal(res.status, 97);
  assert.equal(res.stdout, "out\n");
  assert.equal(res.stderr, "err\n");
  assert.equal(stalled, false);
});

test("watchdog: stops a command whose output stops", () => {
  const started = Date.now();
  const { res, stalled } = runWatched("echo start; sleep 20; echo never", { stallMs: 1_000 });
  assert.equal(stalled, true);
  assert.notEqual(res.status, 0);
  assert.ok(!res.stdout.includes("never"));
  assert.ok(Date.now() - started < 10_000);
});

test("watchdog: steady output keeps it alive", () => {
  const { res, stalled } = runWatched("for i in 1 2 3 4 5 6; do echo $i; sleep 0.3; done", { stallMs: 1_000 });
  assert.equal(stalled, false);
  assert.equal(res.status, 0);
});

test("watchdog: a growing file counts as output", () => {
  const dir = mkdtempSync(join(tmpdir(), "stall-test-"));
  const f = join(dir, "progress");
  try {
    const { res, stalled } = runWatched(`for i in 1 2 3 4 5 6; do echo $i >> ${f}; sleep 0.3; done`, { stallMs: 1_000, files: [f] });
    assert.equal(stalled, false);
    assert.equal(res.status, 0);
    assert.equal(readFileSync(f, "utf8").split("\n").filter(Boolean).length, 6);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("watchdog: a timeout from spawnSync stops the command too", () => {
  const started = Date.now();
  const res = spawnSync(process.execPath, [STALL_SCRIPT, "sh", "-c", "sleep 20"], {
    encoding: "utf8", env: { ...process.env, ...watchEnv({ stallMs: 60_000, files: [] }) }, timeout: 1_000,
  });
  assert.equal(res.error?.code, "ETIMEDOUT");
  assert.ok(Date.now() - started < 10_000);
});

test("spawnLimited: passes output and exit code through", () => {
  const res = spawnLimited("sh", ["-c", "echo out; echo err >&2; exit 97"], { encoding: "utf8", timeout: 30_000 });
  assert.equal(res.status, 97);
  assert.equal(res.stdout, "out\n");
  assert.equal(res.stderr, "err\n");
  assert.equal(timedOut(res), false);
});

test("spawnLimited: a timeout returns even when the command and its child ignore SIGTERM, and stops both", () => {
  // Like a frozen Docker Desktop on macOS: `docker` waits on the `com.docker.cli` it runs, and neither exits on SIGTERM.
  // Plain spawnSync with a timeout would wait the full 300 seconds here
  const dir = mkdtempSync(join(tmpdir(), "stall-test-"));
  const pidFile = join(dir, "pid");
  try {
    const started = Date.now();
    const res = spawnLimited("sh", ["-c", `trap "" TERM; sleep 300 & echo $! > ${pidFile}; wait`], {
      encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 1_500, killMs: 500,
    });
    assert.equal(timedOut(res), true);
    assert.ok(Date.now() - started < 10_000, `took ${Date.now() - started}ms`);
    const pid = Number(readFileSync(pidFile, "utf8"));
    assert.throws(() => process.kill(pid, 0), "the grandchild is gone too");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stopped: time limit, watchdog and docker's own error (exit 125) are infrastructure; the command's own exit codes are not", () => {
  assert.equal(stopped({ status: 125 }), true);
  assert.equal(dockerFailed({ status: 125 }), true);
  assert.equal(stopped({ status: null, error: { code: "ETIMEDOUT" } }), true);
  assert.equal(stopped({ status: 1, stalled: 10 }), true);
  for (const status of [0, 1, 2, 97, 124, 126, 127, 137]) assert.equal(stopped({ status }), false, `exit ${status}`);
  assert.equal(stopped(undefined), false);
  assert.match(stopReason({ status: 125 }, 30), /exit 125/);
  assert.match(stopReason({ status: 1, stalled: 10 }, 30), /no output for 10 minutes/);
  assert.match(stopReason({ error: { code: "ETIMEDOUT" } }, 30), /within 30 minutes/);
});

test("waitForDocker: returns as soon as Docker answers, or gives up with the error after waitMs", () => {
  let t = 0;
  const clock = { now: () => t, sleep: (ms) => { t += ms; } };
  // Answers on the third check
  let calls = 0;
  const comesBack = () => (++calls < 3 ? "Docker is not responding" : null);
  assert.equal(waitForDocker({ waitMs: 60_000, intervalMs: 10_000, check: comesBack, ...clock }), null);
  assert.equal(calls, 3);
  // Never answers: stops after waitMs with the error
  t = 0; calls = 0;
  const neverBack = () => { calls++; return "Docker is not responding (`docker info` failed: x)"; };
  const down = waitForDocker({ waitMs: 60_000, intervalMs: 10_000, check: neverBack, ...clock });
  assert.match(down, /^Docker is not responding .*Waited 1 minutes/);
  assert.equal(calls, 7);
  assert.ok(t <= 60_000);
  // Passes the image on to the check
  let seen;
  waitForDocker({ image: "img", check: (o) => { seen = o.image; return null; }, ...clock });
  assert.equal(seen, "img");
});
