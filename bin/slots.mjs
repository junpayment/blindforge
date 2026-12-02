// Build slots: a limit on how many builds run at once on this machine, shared by every blindforge process.
//
// The containers of every build share one Docker VM, so a build (or run / resume / holdout / regress) takes a slot
// before it starts and gives it back when it exits. It doesn't matter who started it: `blindforge queue`, a script or
// a person. With every slot taken, the command waits (stage "waiting-slot" in `blindforge status`).
//
//   state/slots/slot-<k>   one file per held slot (k = 0..N-1): { pid, pidStartedAt, command, app, target, startedAt, n }
//
// - A slot is taken by creating its file with O_EXCL, under a short lock (state/slots/.lock), so two processes never
//   take the same one, and a slot left by a dead process is removed (reaped) without racing a new holder.
// - A slot whose process is gone (killed, crashed) is reaped by the next process that looks, so a build stopped by a
//   signal frees its slot too. "Gone" means its pid is free or now belongs to another process (one started at another
//   time than the slot's pidStartedAt; see bin/liveness.mjs). A normal exit or an error removes the file right away
//   (process "exit").
// - N: the app's `maxParallelBuilds`, otherwise floor(Docker MemTotal / memoryPerBuildGB) as the queue computes it,
//   and at least 1. The slots are shared by every app (there is one Docker VM); when apps disagree, a process uses the
//   smallest N among its own and the ones recorded by the current holders.
// - Off with BLINDFORGE_NO_SLOTS=1 or `maxParallelBuilds: 0`.
//
// Heavy slots: a second, independent limit on how many CPU-heavy phases (the gates, each holdout run, regress) run at
// once on the machine, however many builds are in flight. The AI's own phases (agent, test writer, judge) mostly wait
// on the model and are light on CPU, so they take none: builds overlap freely there and queue only for the heavy part.
//
//   state/slots/heavy-<k>  one file per held heavy slot, with the same record, lock, reaping and release as above
//
// - Taken right before the phase starts its time limit and stall watchdog, and given back as soon as it ends, so the
//   wait counts toward neither. The wait blocks the process (the phases themselves are synchronous: spawnSync).
// - N: the app's `maxHeavyPhases`; unset: maxParallelBuilds - 1 (at least 1) when maxParallelBuilds is set, else 2.
//   One fewer than the builds lets one build's agent work while the others test, instead of every build loading the
//   machine with browsers, app servers and compilers at once. Off with BLINDFORGE_NO_HEAVY_SLOTS=1 or `maxHeavyPhases: 0`.
// - No deadlock: a process holds a heavy slot only while one phase runs, and that phase never waits for anything
//   (no build slot, no merge lock, no second heavy slot), so every heavy slot comes back. A process waiting for a heavy
//   slot may hold a build slot or the merge lock; nobody holding a heavy slot waits for those.
//
// First come, first served: a process that waits registers a ticket, and a freed slot goes to the oldest waiter, not to
// whoever polls first (a queue that starts a new build the moment one ends would otherwise win every freed slot).
//
//   state/slots/waiting/<ms>-<pid>-<kind>.json   one per waiting process (kind: build | heavy): { pid, kind, since, ... }
//
// - acquireSlot / acquireSlotSync register the ticket before their first try and remove it once they hold the slot,
//   on an error, and on exit (Ctrl+C / SIGTERM while waiting end the process through process.exit, so the exit hook
//   runs). A ticket whose pid is gone (a process killed while it waited) is pruned under the lock, like a dead slot.
// - A process may take a slot only while the live tickets of the same kind older than its own are fewer than the free
//   slots (with one slot free: only when nobody older waits). A call without a ticket counts every ticket as older.
// - The queue (bin/queue.mjs) subtracts the waiters from the free slots before it starts a build (machineFreeSlots).

import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { isSameProcessAlive, ownStartedAt, pidAlive } from "./liveness.mjs";
import { spawnLimited } from "./stall.mjs";

export const DEFAULT_MEMORY_PER_BUILD_GB = 4;
const DOCKER_INFO_TIMEOUT_MS = 20_000;
// The commands that start containers for a build, and so take a slot
export const SLOT_COMMANDS = new Set(["build", "run", "resume", "regress", "holdout"]);
const LOCK = ".lock";
const STALE_LOCK_MS = 30_000; // a lock file nobody could read for this long is left over from a crash

// Docker's memory in bytes (`docker info`); throws when Docker doesn't answer
export function dockerMemTotal() {
  const res = spawnLimited("docker", ["info", "--format", "{{.MemTotal}}"], { encoding: "utf8", timeout: DOCKER_INFO_TIMEOUT_MS });
  if (res.error?.code === "ETIMEDOUT") throw new Error(`docker info did not answer within ${DOCKER_INFO_TIMEOUT_MS / 1000}s. Is Docker running?`);
  if (res.error) throw new Error(`could not run docker: ${res.error.message}`);
  const bytes = Number(String(res.stdout).trim());
  if (res.status !== 0 || !Number.isFinite(bytes) || bytes <= 0) {
    throw new Error(`docker info failed: ${(res.stderr || res.stdout || "").trim() || `exit ${res.status}`}. Is Docker running?`);
  }
  return bytes;
}

// The app's memoryPerBuildGB (default 4)
export function memoryPerBuildGB(app) {
  const v = Number(app?.memoryPerBuildGB ?? DEFAULT_MEMORY_PER_BUILD_GB);
  if (!(v > 0)) throw new Error(`memoryPerBuildGB must be a positive number (got ${app?.memoryPerBuildGB})`);
  return v;
}

// Are slots off for this app? (BLINDFORGE_NO_SLOTS=1 or maxParallelBuilds: 0)
export function slotsDisabled(app, env = process.env) {
  if (env.BLINDFORGE_NO_SLOTS && env.BLINDFORGE_NO_SLOTS !== "0") return true;
  return app?.maxParallelBuilds === 0 || app?.maxParallelBuilds === false;
}

// How many slots this app sees: maxParallelBuilds, else floor(MemTotal / memoryPerBuildGB), at least 1.
// memTotal is called only when it's needed (it asks Docker)
export function slotCount(app, memTotal = dockerMemTotal) {
  const set = app?.maxParallelBuilds;
  if (set !== undefined && set !== null) {
    if (!Number.isInteger(set) || set < 0) throw new Error(`maxParallelBuilds must be a whole number of 0 or more (got ${set})`);
    if (set > 0) return set;
  }
  return Math.max(1, Math.floor(memTotal() / 1024 ** 3 / memoryPerBuildGB(app)));
}

export { pidAlive };

// The default liveness check of a record: alive(pid, record). The pid alone isn't enough (pids get reused, see
// bin/liveness.mjs), so it checks the record's pidStartedAt too. Injected `alive` functions get the same two arguments
export const recordAlive = (pid, record) => isSameProcessAlive({ ...(record ?? {}), pid });
// The start time to record for a pid: known only for this process
const startOf = (pid) => (pid === process.pid ? ownStartedAt() : undefined);

// Which semaphore a file belongs to: build slots are slot-<k>, heavy slots heavy-<k>
export const BUILD_PREFIX = "slot";
export const HEAVY_PREFIX = "heavy";
const slotFile = (dir, k, prefix = BUILD_PREFIX) => join(dir, `${prefix}-${k}`);

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

// The held slots: [{ k, file, holder }] (holder is null for a file that can't be read)
export function listSlots(dir, { prefix = BUILD_PREFIX } = {}) {
  let names = [];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .map((f) => { const m = f.match(/^([a-z]+)-(\d+)$/); return m && m[1] === prefix ? [f, m[2]] : null; })
    .filter(Boolean)
    .map((m) => ({ k: Number(m[1]), file: join(dir, m[0]), holder: readJson(join(dir, m[0])) }))
    .sort((a, b) => a.k - b.k);
}

// ---- Tickets: the line of waiting processes (see the top of this file) ----

export const WAITING_DIR = "waiting";
const kindOf = (prefix) => (prefix === HEAVY_PREFIX ? "heavy" : "build");
const TICKET_RE = /^(\d+)-(\d+)-([a-z]+)\.json$/;

// Join the line: a ticket file named so that names sort oldest first. Returns { file, pid, kind, since }
export function registerTicket(dir, { prefix = BUILD_PREFIX, info = {}, pid = process.pid, pidStartedAt = startOf(pid), now = Date.now } = {}) {
  const wdir = join(dir, WAITING_DIR);
  mkdirSync(wdir, { recursive: true });
  const kind = kindOf(prefix);
  const at = now();
  const file = join(wdir, `${String(at).padStart(15, "0")}-${String(pid).padStart(10, "0")}-${kind}.json`);
  const record = { ...info, pid, ...(pidStartedAt ? { pidStartedAt } : {}), kind, since: new Date(at).toISOString() };
  writeFileSync(file, JSON.stringify(record, null, 2));
  return { file, pid, kind, since: record.since };
}

export function removeTicket(ticket) {
  if (ticket?.file) rmSync(ticket.file, { force: true });
}

// The tickets of one kind, oldest first: [{ file, name, pid, kind, at, alive }]. The order comes from the file names;
// alive from the ticket's record (its pidStartedAt), so a ticket whose pid was reused by another process counts as gone
export function listTickets(dir, { prefix = BUILD_PREFIX, alive = recordAlive } = {}) {
  let names = [];
  try {
    names = readdirSync(join(dir, WAITING_DIR));
  } catch {
    return [];
  }
  const kind = kindOf(prefix);
  return names
    .map((name) => { const m = name.match(TICKET_RE); return m && m[3] === kind ? { name, at: Number(m[1]), pid: Number(m[2]), kind } : null; })
    .filter(Boolean)
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map((t) => {
      const file = join(dir, WAITING_DIR, t.name);
      return { ...t, file, alive: alive(t.pid, readJson(file) ?? { pid: t.pid }) };
    });
}

// Remove the tickets whose process is gone; returns the live ones, oldest first
export function pruneTickets(dir, { prefix = BUILD_PREFIX, alive = recordAlive } = {}) {
  const live = [];
  for (const t of listTickets(dir, { prefix, alive })) {
    if (t.alive) live.push(t);
    else rmSync(t.file, { force: true });
  }
  return live;
}

// Where a ticket stands among the live tickets: { ahead, position (1-based), waiters }. Without a ticket, every
// ticket is ahead
export function ticketPosition(live, ticket) {
  const mine = ticket?.file ? basename(ticket.file) : null;
  const i = mine ? live.findIndex((t) => t.name === mine) : -1;
  const ahead = i >= 0 ? i : mine ? live.filter((t) => t.name < mine).length : live.length;
  const waiters = i >= 0 ? live.length : live.length + 1;
  return { ahead, position: ahead + 1, waiters };
}

// "#12 resume, #34 build, main regress"
export function describeHolders(holders) {
  return holders.map((h) => {
    const t = h?.target ?? "?";
    return `${/^\d+$/.test(String(t)) ? `#${t}` : t} ${h?.command ?? "?"}`;
  }).join(", ");
}

// Hold the lock for a moment (a file created with O_EXCL). Returns false when someone else has it
function lock(dir, { pid, alive, now }) {
  const file = join(dir, LOCK);
  try {
    writeFileSync(file, JSON.stringify({ pid, ...(startOf(pid) ? { pidStartedAt: startOf(pid) } : {}) }), { flag: "wx" });
    return true;
  } catch (e) {
    if (e.code !== "EEXIST") throw e;
  }
  // Left over from a process that died holding it?
  const raw = readJson(file); // { pid, pidStartedAt }, or a bare pid from older versions
  const rec = typeof raw === "number" ? { pid: raw } : raw;
  const owner = Number(rec?.pid);
  let stale = false;
  if (owner > 0) stale = !alive(owner, rec);
  else {
    try {
      stale = now() - statSync(file).mtimeMs > STALE_LOCK_MS;
    } catch {
      stale = true; // gone already
    }
  }
  if (stale) rmSync(file, { force: true });
  return false;
}
const unlock = (dir) => rmSync(join(dir, LOCK), { force: true });

// Remove the slots whose process is gone (and files nobody could read for a while). Call under the lock
function reapLocked(dir, { alive, now, prefix }) {
  const reaped = [];
  for (const s of listSlots(dir, { prefix })) {
    let dead;
    if (s.holder) dead = !alive(s.holder.pid, s.holder);
    else {
      try {
        dead = now() - statSync(s.file).mtimeMs > STALE_LOCK_MS;
      } catch {
        dead = false;
      }
    }
    if (dead) {
      rmSync(s.file, { force: true });
      reaped.push(s);
    }
  }
  return reaped;
}

// Try once to take a slot. n: this process's slot count.
// Returns { slot: { k, file, n, info }, reaped } when it got one, or { slot: null, held: [holder], n, reaped } when all are taken
// (or { slot: null, busy: true } when another process held the lock)
// prefix: which semaphore (BUILD_PREFIX or HEAVY_PREFIX); they share the lock but count separately
// ticket: this process's place in line (registerTicket). It takes a slot only while fewer live tickets are older than
// its own than there are free slots; without one, every ticket counts as older. A result without a slot carries
// { position, waiters }: where it stands in line
export function tryAcquire(dir, { n, info = {}, pid = process.pid, alive = recordAlive, now = Date.now, prefix = BUILD_PREFIX, ticket = null } = {}) {
  if (!(Number.isInteger(n) && n >= 1)) throw new Error(`slot count must be a whole number of 1 or more (got ${n})`);
  mkdirSync(dir, { recursive: true });
  if (!lock(dir, { pid, alive, now })) return { slot: null, busy: true, held: listSlots(dir, { prefix }).map((s) => s.holder).filter(Boolean), n, reaped: [] };
  try {
    const reaped = reapLocked(dir, { alive, now, prefix });
    const held = listSlots(dir, { prefix });
    // The smallest N among this process and the current holders (apps may disagree)
    const limit = Math.min(n, ...held.map((s) => s.holder?.n).filter((x) => Number.isInteger(x) && x >= 1));
    const holders = held.map((s) => s.holder).filter(Boolean);
    const line = ticketPosition(pruneTickets(dir, { prefix, alive: (p, rec) => p === pid || alive(p, rec) }), ticket);
    const wait = { slot: null, held: holders, n: limit, reaped, position: line.position, waiters: line.waiters };
    if (held.length >= limit) return wait;
    if (line.ahead >= limit - held.length) return wait; // older waiters get the free slots first
    const taken = new Set(held.map((s) => s.k));
    for (let k = 0; ; k++) {
      if (taken.has(k)) continue;
      const pidStartedAt = startOf(pid);
      const record = { ...info, pid, ...(pidStartedAt ? { pidStartedAt } : {}), n, startedAt: new Date(now()).toISOString() };
      try {
        writeFileSync(slotFile(dir, k, prefix), JSON.stringify(record, null, 2), { flag: "wx" });
      } catch (e) {
        if (e.code === "EEXIST") continue;
        throw e;
      }
      return { slot: { k, file: slotFile(dir, k, prefix), n: limit, info: record }, reaped, held: holders };
    }
  } finally {
    unlock(dir);
  }
}

// Give a slot back (only if the file is still ours)
export function releaseSlot(slot, { pid = process.pid } = {}) {
  if (!slot?.file) return;
  const holder = readJson(slot.file);
  if (holder && holder.pid !== pid) return;
  rmSync(slot.file, { force: true });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Blocks the whole process (no timers or I/O run meanwhile); for callers that are synchronous anyway
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// A slot just taken: given back when the process exits, or earlier with slot.release() (which also drops the exit hook)
function keep(slot, pid) {
  const onExit = () => releaseSlot(slot, { pid });
  process.on("exit", onExit);
  slot.release = () => {
    process.removeListener("exit", onExit);
    releaseSlot(slot, { pid });
  };
  return slot;
}

// Wait until a slot is free and take it. Gives it back when the process exits.
//   onWait({ held, n, waitedMs, first, position, waiters }): called on the first wait and then every remindMs
//     (position: this process's place among the waiters of the same kind, 1 = next)
//   signals: while waiting, SIGINT / SIGTERM / SIGHUP end the process (exit 130 / 143 / 129), holding no slot.
//            Once the slot is held nothing is installed: a handler would hold a signal back until a long synchronous
//            step (spawnSync) returns. A process killed by a signal leaves its file, and the next process reaps it
export async function acquireSlot(dir, {
  n, info, pollMs = 10_000, remindMs = 5 * 60_000, onWait = () => {}, signals = true,
  pid = process.pid, alive = recordAlive, now = Date.now, prefix = BUILD_PREFIX,
} = {}) {
  const started = now();
  let lastNote = null;
  const exitOn = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 };
  const handlers = {};
  const ticket = registerTicket(dir, { prefix, info, pid, now });
  const dropTicket = () => removeTicket(ticket);
  process.on("exit", dropTicket);
  try {
    for (;;) {
      const r = tryAcquire(dir, { n, info, pid, alive, now, prefix, ticket });
      if (r.slot) return keep({ ...r.slot, waitedMs: now() - started }, pid);
      if (!r.busy && (lastNote === null || now() - lastNote >= remindMs)) {
        if (signals && lastNote === null) {
          for (const [sig, code] of Object.entries(exitOn)) {
            handlers[sig] = () => process.exit(code);
            process.on(sig, handlers[sig]);
          }
        }
        onWait({ held: r.held, n: r.n, waitedMs: now() - started, first: lastNote === null, position: r.position, waiters: r.waiters });
        lastNote = now();
      }
      await sleep(r.busy ? Math.min(pollMs, 50) : pollMs);
    }
  } finally {
    for (const [sig, h] of Object.entries(handlers)) process.removeListener(sig, h);
    process.removeListener("exit", dropTicket);
    dropTicket();
  }
}

// acquireSlot for synchronous callers: blocks the process while it waits (polling with a blocking sleep).
// It installs no signal handlers (none could run while the process is blocked), so Ctrl+C / SIGTERM end the process
// as usual; a slot left behind by a killed process is reaped by the next process that looks
export function acquireSlotSync(dir, {
  n, info, pollMs = 10_000, remindMs = 5 * 60_000, onWait = () => {},
  pid = process.pid, alive = recordAlive, now = Date.now, prefix = BUILD_PREFIX,
} = {}) {
  const started = now();
  let lastNote = null;
  const ticket = registerTicket(dir, { prefix, info, pid, now });
  const dropTicket = () => removeTicket(ticket);
  process.on("exit", dropTicket);
  try {
    for (;;) {
      const r = tryAcquire(dir, { n, info, pid, alive, now, prefix, ticket });
      if (r.slot) return keep({ ...r.slot, waitedMs: now() - started }, pid);
      if (!r.busy && (lastNote === null || now() - lastNote >= remindMs)) {
        onWait({ held: r.held, n: r.n, waitedMs: now() - started, first: lastNote === null, position: r.position, waiters: r.waiters });
        lastNote = now();
      }
      sleepSync(r.busy ? Math.min(pollMs, 50) : pollMs);
    }
  } finally {
    process.removeListener("exit", dropTicket);
    dropTicket();
  }
}

// ---- The queue's view (bin/queue.mjs) ----

// How many builds may start now on the machine, as the queue sees it: the slot limit (the smallest N among this app and
// the holders, as tryAcquire computes it) minus the held slots, the processes waiting in line (their tickets, the
// queue's own children included) and the queue's children that have started but hold neither a slot nor a ticket yet.
// holders: slot records ({ pid, n }); tickets: live build tickets ({ pid }); ownPids: the queue's running children
export function machineFreeSlots({ n, holders = [], tickets = [], ownPids = [] }) {
  const limit = Math.min(n, ...holders.map((h) => h?.n).filter((x) => Number.isInteger(x) && x >= 1));
  const seen = new Set([...holders.map((h) => h?.pid), ...tickets.map((t) => t.pid)]);
  const starting = ownPids.filter((p) => !seen.has(p)).length;
  return Math.max(0, limit - holders.length - tickets.length - starting);
}

// ---- Heavy slots (see the top of this file) ----

export const DEFAULT_HEAVY_PHASES = 2;

// Are heavy slots off for this app? (BLINDFORGE_NO_HEAVY_SLOTS=1 or maxHeavyPhases: 0)
export function heavyDisabled(app, env = process.env) {
  if (env.BLINDFORGE_NO_HEAVY_SLOTS && env.BLINDFORGE_NO_HEAVY_SLOTS !== "0") return true;
  return app?.maxHeavyPhases === 0 || app?.maxHeavyPhases === false;
}

// How many heavy phases may run at once: maxHeavyPhases, else maxParallelBuilds - 1 (at least 1) when that is set
// (and not 0), else DEFAULT_HEAVY_PHASES. Never asks Docker
export function heavyCount(app) {
  const set = app?.maxHeavyPhases;
  if (set !== undefined && set !== null && set !== false) {
    if (!Number.isInteger(set) || set < 0) throw new Error(`maxHeavyPhases must be a whole number of 0 or more (got ${set})`);
    if (set > 0) return set;
  }
  const builds = app?.maxParallelBuilds;
  if (Number.isInteger(builds) && builds > 0) return Math.max(1, builds - 1);
  return DEFAULT_HEAVY_PHASES;
}
