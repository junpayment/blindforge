import { test } from "node:test";
import assert from "node:assert/strict";
import { isSameProcessAlive, ownStartedAt, parsePsLine, pidAlive, processStartedAt, psInfo, START_TOLERANCE_MS } from "../bin/liveness.mjs";

const T = Date.parse("2026-03-01T10:00:00Z");
const exists = () => {}; // kill(pid, 0) succeeds: the pid is taken
const gone = () => { const e = new Error("no such process"); e.code = "ESRCH"; throw e; };
const otherUser = () => { const e = new Error("not permitted"); e.code = "EPERM"; throw e; };
const ps = (startedAt, command) => () => ({ startedAt, command });

test("isSameProcessAlive: a pid reused by an unrelated process (started at another time) is dead", () => {
  const rec = { pid: 4242, pidStartedAt: T };
  assert.equal(isSameProcessAlive(rec, { kill: exists, ps: ps(T + 86_400_000, "/usr/libexec/somed") }), false);
  // A system daemon (another user's process: EPERM) counts the same way
  assert.equal(isSameProcessAlive(rec, { kill: otherUser, ps: ps(T + 3_600_000, "/usr/sbin/otherd") }), false);
});

test("isSameProcessAlive: the same pid with the same start time is alive (within the tolerance)", () => {
  const rec = { pid: 4242, pidStartedAt: T };
  assert.equal(isSameProcessAlive(rec, { kill: exists, ps: ps(T, "node bin/blindforge.mjs build x 1") }), true);
  assert.equal(isSameProcessAlive(rec, { kill: exists, ps: ps(T + START_TOLERANCE_MS - 1, "whatever") }), true);
  assert.equal(isSameProcessAlive(rec, { kill: exists, ps: ps(T + START_TOLERANCE_MS + 1000, "node bin/blindforge.mjs") }), false);
});

test("isSameProcessAlive: a free pid is dead without asking ps", () => {
  const never = () => { throw new Error("ps should not run"); };
  assert.equal(isSameProcessAlive({ pid: 4242, pidStartedAt: T }, { kill: gone, ps: never }), false);
  assert.equal(isSameProcessAlive({ pid: 0 }, { kill: exists, ps: never }), false);
  assert.equal(isSameProcessAlive({}, { kill: exists, ps: never }), false);
});

test("isSameProcessAlive: a legacy record without pidStartedAt falls back to the command line", () => {
  const rec = { pid: 4242 };
  assert.equal(isSameProcessAlive(rec, { kill: exists, ps: ps(T, "/usr/local/bin/node /home/u/blindforge/bin/blindforge.mjs build x 3") }), true);
  assert.equal(isSameProcessAlive(rec, { kill: exists, ps: ps(T, "/usr/libexec/somed --daemon") }), false);
  assert.equal(isSameProcessAlive(rec, { kill: exists, ps: ps(T, "node my-tool.mjs"), cmdHint: "my-tool" }), true);
});

test("isSameProcessAlive: without ps the pid decides; a process gone by the time ps runs is dead", () => {
  assert.equal(isSameProcessAlive({ pid: 4242, pidStartedAt: T }, { kill: exists, ps: () => undefined }), true);
  assert.equal(isSameProcessAlive({ pid: 4242, pidStartedAt: T }, { kill: exists, ps: () => null }), false);
});

test("isSameProcessAlive: this very process is alive, by ps and its recorded start", () => {
  assert.equal(pidAlive(process.pid), true);
  assert.equal(isSameProcessAlive({ pid: process.pid, pidStartedAt: ownStartedAt() }), true);
  assert.ok(Math.abs(ownStartedAt() - (Date.now() - process.uptime() * 1000)) < 10_000);
});

test("parsePsLine / psInfo read ps -o lstart= -o command=", () => {
  const p = parsePsLine("Sun Mar  1 10:00:00 2026     /usr/bin/node bin/blindforge.mjs build x 1\n");
  assert.equal(p.startedAt, new Date(2026, 2, 1, 10, 0, 0).getTime()); // lstart is local time
  assert.equal(p.command, "/usr/bin/node bin/blindforge.mjs build x 1");
  assert.deepEqual(parsePsLine("garbage"), { startedAt: null, command: "garbage" });

  const run = (out) => () => out;
  assert.equal(psInfo(42, { run: run({ status: 0, stdout: "Sun Mar  1 10:00:00 2026 /sbin/x\n", stderr: "" }) }).command, "/sbin/x");
  assert.equal(psInfo(42, { run: run({ status: 1, stdout: "", stderr: "" }) }), null); // no such process
  assert.equal(psInfo(42, { run: run({ status: 1, stdout: "", stderr: "ps: bogus: keyword not found" }) }), undefined);
  assert.equal(psInfo(42, { run: run({ error: new Error("ENOENT") }) }), undefined);
  assert.equal(processStartedAt(42, { ps: () => ({ startedAt: T, command: "x" }) }), T);
  assert.equal(processStartedAt(42, { ps: () => null }), null);
});
