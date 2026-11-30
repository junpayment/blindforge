import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  acquireSlot, describeHolders, listSlots, releaseSlot, slotCount, slotsDisabled, tryAcquire,
} from "../bin/slots.mjs";

const GB = 1024 ** 3;
const SLOTS_URL = pathToFileURL(join(import.meta.dirname, "..", "bin", "slots.mjs")).href;
const tmp = (t) => {
  const dir = mkdtempSync(join(tmpdir(), "blindforge-slots-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test("slotCount: maxParallelBuilds, else Docker memory / memoryPerBuildGB, at least 1", () => {
  const noDocker = () => { throw new Error("docker should not be asked"); };
  assert.equal(slotCount({ maxParallelBuilds: 2 }, noDocker), 2);
  assert.equal(slotCount({}, () => 12 * GB), 3);
  assert.equal(slotCount({ memoryPerBuildGB: 3 }, () => 12 * GB), 4);
  assert.equal(slotCount({}, () => 3 * GB), 1);
  assert.equal(slotCount({ maxParallelBuilds: 0 }, () => 8 * GB), 2); // 0 means off; slotsDisabled says so
  assert.throws(() => slotCount({ maxParallelBuilds: -1 }, noDocker), /maxParallelBuilds/);
  assert.throws(() => slotCount({ memoryPerBuildGB: 0 }, () => 8 * GB), /memoryPerBuildGB/);
});

test("slotsDisabled: BLINDFORGE_NO_SLOTS=1 or maxParallelBuilds: 0", () => {
  assert.equal(slotsDisabled({}, {}), false);
  assert.equal(slotsDisabled({}, { BLINDFORGE_NO_SLOTS: "1" }), true);
  assert.equal(slotsDisabled({}, { BLINDFORGE_NO_SLOTS: "0" }), false);
  assert.equal(slotsDisabled({ maxParallelBuilds: 0 }, {}), true);
  assert.equal(slotsDisabled({ maxParallelBuilds: 2 }, {}), false);
});

test("tryAcquire / releaseSlot: N slots, then full, then free again", (t) => {
  const dir = tmp(t);
  const alive = () => true;
  const a = tryAcquire(dir, { n: 2, pid: 101, alive, info: { command: "build", app: "x", target: "12" } });
  const b = tryAcquire(dir, { n: 2, pid: 102, alive, info: { command: "resume", app: "x", target: "34" } });
  assert.equal(a.slot.k, 0);
  assert.equal(b.slot.k, 1);
  const c = tryAcquire(dir, { n: 2, pid: 103, alive, info: { command: "build", app: "x", target: "56" } });
  assert.equal(c.slot, null);
  assert.equal(describeHolders(c.held), "#12 build, #34 resume");
  const rec = JSON.parse(readFileSync(a.slot.file, "utf8"));
  assert.deepEqual([rec.pid, rec.command, rec.app, rec.target, rec.n], [101, "build", "x", "12", 2]);
  assert.ok(rec.startedAt);

  // Only the holder's own release removes the file
  releaseSlot(a.slot, { pid: 999 });
  assert.ok(existsSync(a.slot.file));
  releaseSlot(a.slot, { pid: 101 });
  assert.ok(!existsSync(a.slot.file));
  const d = tryAcquire(dir, { n: 2, pid: 103, alive });
  assert.equal(d.slot.k, 0);
  assert.deepEqual(readdirSync(dir).sort(), ["slot-0", "slot-1"]); // the lock is let go
});

test("tryAcquire reaps slots whose process is gone", (t) => {
  const dir = tmp(t);
  const live = new Set([201]);
  const alive = (pid) => live.has(pid);
  tryAcquire(dir, { n: 2, pid: 201, alive: () => true });
  tryAcquire(dir, { n: 2, pid: 202, alive: () => true });
  assert.equal(tryAcquire(dir, { n: 2, pid: 203, alive: () => true }).slot, null);
  // 202 died without giving its slot back
  const r = tryAcquire(dir, { n: 2, pid: 203, alive });
  assert.equal(r.slot.k, 1);
  assert.deepEqual(r.reaped.map((s) => s.holder.pid), [202]);
  assert.deepEqual(listSlots(dir).map((s) => s.holder.pid), [201, 203]);
});

test("tryAcquire: the smallest N among this process and the holders", (t) => {
  const dir = tmp(t);
  const alive = () => true;
  tryAcquire(dir, { n: 1, pid: 301, alive }); // an app that allows one at a time
  const r = tryAcquire(dir, { n: 3, pid: 302, alive });
  assert.equal(r.slot, null);
  assert.equal(r.n, 1);
});

test("tryAcquire: a lock left by a dead process is removed", (t) => {
  const dir = tmp(t);
  writeFileSync(join(dir, ".lock"), "401");
  const alive = (pid) => pid !== 401;
  assert.equal(tryAcquire(dir, { n: 1, pid: 402, alive }).busy, true);
  assert.equal(tryAcquire(dir, { n: 1, pid: 402, alive }).slot.k, 0);
});

test("acquireSlot waits, says so once and then every remindMs, and takes the slot when it frees", async (t) => {
  const dir = tmp(t);
  const first = tryAcquire(dir, { n: 1, pid: 501, alive: () => true, info: { command: "build", target: "7" } });
  const waits = [];
  setTimeout(() => releaseSlot(first.slot, { pid: 501 }), 120);
  const slot = await acquireSlot(dir, {
    n: 1, pid: 502, pollMs: 10, remindMs: 50, signals: false, alive: () => true, info: { command: "resume", target: "8" },
    onWait: (w) => waits.push(w),
  });
  assert.equal(slot.k, 0);
  assert.ok(slot.waitedMs >= 100);
  assert.ok(waits.length >= 2);
  assert.equal(waits[0].first, true);
  assert.equal(describeHolders(waits[0].held), "#7 build");
  assert.ok(waits.slice(1).every((w) => !w.first));
  assert.equal(JSON.parse(readFileSync(slot.file, "utf8")).target, "8");
  releaseSlot(slot, { pid: 502 });
});

// A child process that takes a slot (n from argv), notes when it holds it, and gives it back on exit
const CHILD = `
import { appendFileSync } from "node:fs";
import { acquireSlot } from ${JSON.stringify(SLOTS_URL)};
const [dir, n, holdMs, logFile] = process.argv.slice(2);
const slot = await acquireSlot(dir, { n: Number(n), pollMs: 5, info: { command: "build", target: String(process.pid) }, onWait: () => console.log("waiting") });
appendFileSync(logFile, JSON.stringify({ pid: process.pid, start: performance.timeOrigin + performance.now() }) + "\\n");
console.log("acquired " + slot.k);
if (holdMs === "forever") setInterval(() => {}, 1000);
else setTimeout(() => {
  appendFileSync(logFile, JSON.stringify({ pid: process.pid, end: performance.timeOrigin + performance.now() }) + "\\n");
  process.exit(0);
}, Number(holdMs));
`;

function startChild(dir, script, args) {
  const child = spawn(process.execPath, [script, ...args], { stdio: ["ignore", "pipe", "inherit"] });
  child.out = "";
  child.stdout.on("data", (d) => { child.out += d; });
  child.done = new Promise((r) => child.on("exit", (code, signal) => r({ code, signal })));
  return child;
}
const until = async (cond, ms = 10_000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
};

test("processes on one machine: at most N hold a slot at once", async (t) => {
  const dir = tmp(t);
  const script = join(dir, "child.mjs");
  writeFileSync(script, CHILD);
  const logFile = join(dir, "log.jsonl");
  writeFileSync(logFile, "");
  const slots = join(dir, "slots");
  const children = Array.from({ length: 6 }, () => startChild(dir, script, [slots, "2", "150", logFile]));
  const results = await Promise.all(children.map((c) => c.done));
  assert.ok(results.every((r) => r.code === 0), JSON.stringify(results));
  const events = readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(events.filter((e) => e.start).length, 6);
  // Ends before starts at the same instant: a slot is given back after its end is noted
  const points = events.map((e) => (e.start ? [e.start, 1] : [e.end, -1])).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let holding = 0, most = 0;
  for (const [, d] of points) most = Math.max(most, (holding += d));
  assert.equal(most, 2);
  assert.deepEqual(listSlots(slots), []); // every slot was given back on exit
});

for (const sig of ["SIGTERM", "SIGINT"]) {
  test(`a holder stopped by ${sig} frees its slot (reaped by the next process)`, async (t) => {
    const dir = tmp(t);
    const script = join(dir, "child.mjs");
    writeFileSync(script, CHILD);
    const slots = join(dir, "slots");
    const holder = startChild(dir, script, [slots, "1", "forever", join(dir, "log.jsonl")]);
    await until(() => holder.out.includes("acquired"));
    assert.equal(tryAcquire(slots, { n: 1, pid: 999_999 }).slot, null);
    holder.kill(sig);
    assert.equal((await holder.done).signal, sig);
    const r = tryAcquire(slots, { n: 1, pid: process.pid });
    assert.equal(r.slot?.k, 0);
    assert.deepEqual(r.reaped.map((s) => s.holder.pid), [holder.pid]);
    releaseSlot(r.slot);
  });

  test(`a process waiting for a slot exits on ${sig} and takes none`, async (t) => {
    const dir = tmp(t);
    const script = join(dir, "child.mjs");
    writeFileSync(script, CHILD);
    const slots = join(dir, "slots");
    const mine = tryAcquire(slots, { n: 1, pid: process.pid });
    const waiter = startChild(dir, script, [slots, "1", "forever", join(dir, "log.jsonl")]);
    await until(() => waiter.out.includes("waiting"));
    waiter.kill(sig);
    const { code } = await waiter.done;
    assert.equal(code, sig === "SIGINT" ? 130 : 143);
    assert.ok(!waiter.out.includes("acquired"));
    assert.deepEqual(listSlots(slots).map((s) => s.holder.pid), [process.pid]);
    releaseSlot(mine.slot);
  });
}
