// What the regression run after a merge covers, and when the full run is due.
//
// regressAfterMerge:
//   "affected"  after a merge, run only the merged spec's tests, tests of other specs whose IDs the merged spec
//               mentions (e.g. rows it replaces), and @golden. Every fullRegressEvery-th merge runs everything instead
//   "full"/true every hidden test after every merge (the old behavior)
//   false       no regression run after a merge
// The merges since the last full run are counted in state/<app>.regress-count.json. Any full run
// (after a merge, at the end of a queue, or `blindforge regress`) resets the count.

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_STATE_DIR = join(resolve(dirname(fileURLToPath(import.meta.url)), ".."), "state");
export const DEFAULT_FULL_REGRESS_EVERY = 5;

// "affected" | "full" | null (off). true and any other unknown truthy value mean "full", the safe side
export function regressMode(app) {
  const v = app?.regressAfterMerge;
  if (v === undefined || v === null || v === false) return null;
  if (v === "affected") return "affected";
  return "full";
}

// Every how many merges the full run happens in "affected" mode. 0 = only at the end of a queue or by hand
export function fullRegressEvery(app) {
  const n = app?.fullRegressEvery;
  return Number.isInteger(n) && n >= 0 ? n : DEFAULT_FULL_REGRESS_EVERY;
}

// Extra Playwright arguments for regression runs ("--workers=N"), or "" to keep the holdout's own setting
export function regressWorkersArg(app) {
  return workersArg(app?.regressWorkers);
}

// The same for the hidden-test runs of a build (scoring, the check against the unimplemented app, the judge's base
// runs): scoreWorkers. Unset keeps the holdout's own setting (Playwright's default is half the CPUs)
export function scoreWorkersArg(app) {
  return workersArg(app?.scoreWorkers);
}

function workersArg(w) {
  if (Number.isInteger(w) && w > 0) return `--workers=${w}`;
  if (typeof w === "string" && /^(\d+|\d+%)$/.test(w.trim()) && !/^0+%?$/.test(w.trim())) return `--workers=${w.trim()}`;
  return "";
}

const counterFile = (appName, stateDir) => join(stateDir, `${appName}.regress-count.json`);

export function readRegressCount(appName, { stateDir = DEFAULT_STATE_DIR } = {}) {
  try {
    const data = JSON.parse(readFileSync(counterFile(appName, stateDir), "utf8"));
    return {
      mergesSinceFull: Number.isInteger(data.mergesSinceFull) ? data.mergesSinceFull : 0,
      lastFullAt: data.lastFullAt ?? null,
      lastPassAt: data.lastPassAt ?? null,
      lastPassShas: data.lastPassShas && typeof data.lastPassShas === "object" ? data.lastPassShas : null,
    };
  } catch {
    return { mergesSinceFull: 0, lastFullAt: null, lastPassAt: null, lastPassShas: null };
  }
}

function writeRegressCount(appName, data, stateDir) {
  mkdirSync(stateDir, { recursive: true });
  const file = counterFile(appName, stateDir);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`);
  renameSync(tmp, file);
}

// Call once per auto-merge. Counts the merge and returns what the regression run after it should be:
// "full", "affected", or null (regressAfterMerge is off)
export function planRegressAfterMerge(app, { stateDir = DEFAULT_STATE_DIR } = {}) {
  const mode = regressMode(app);
  if (!mode) return null;
  const count = readRegressCount(app.name, { stateDir });
  const mergesSinceFull = count.mergesSinceFull + 1;
  writeRegressCount(app.name, { ...count, mergesSinceFull }, stateDir);
  if (mode === "full") return "full";
  const every = fullRegressEvery(app);
  return every > 0 && mergesSinceFull >= every ? "full" : "affected";
}

// Record that a full regression run finished (pass or fail; its failures went into the issue).
// passed: everything passed, so lastPassAt moves too (the regress triage lists the changes since then for the judge)
// shas: { app, holdout } commits the run tested (both full shas); kept with a pass, so a later --regress-at-end can see
// that nothing changed since (fullRunPassedOn)
export function noteFullRegress(appName, { stateDir = DEFAULT_STATE_DIR, at = new Date().toISOString(), passed = false, shas = null } = {}) {
  const { lastPassAt, lastPassShas } = readRegressCount(appName, { stateDir });
  writeRegressCount(appName, {
    mergesSinceFull: 0, lastFullAt: at,
    lastPassAt: passed ? at : lastPassAt,
    lastPassShas: passed ? (shas?.app && shas?.holdout ? shas : null) : lastPassShas,
  }, stateDir);
}

// True when the last full run that passed tested exactly these commits of the app and the holdout: running it again
// would only repeat it
export function fullRunPassedOn(appName, shas, { stateDir = DEFAULT_STATE_DIR } = {}) {
  const last = readRegressCount(appName, { stateDir }).lastPassShas;
  return !!(last && shas?.app && shas?.holdout && last.app === shas.app && last.holdout === shas.holdout);
}

// True when regressAfterMerge is on and some merges have not been covered by a full run yet
export function fullRegressDue(app, { stateDir = DEFAULT_STATE_DIR } = {}) {
  if (!regressMode(app)) return false;
  return readRegressCount(app.name, { stateDir }).mergesSinceFull > 0;
}

// The plan for the regression run after a merge, given what else is at work: a full run that is due while other builds
// or runs of the app are working is put off (the affected tests run now). It loads the machine for half an hour and is
// slowed down by them in turn (seen: 46 minutes beside one build, 26-31 alone). The merge stays counted, so the end of
// a queue, the next merge on an idle machine or `blindforge regress` runs it. busy: what is at work (queues don't count:
// a queue only starts builds, which count themselves). Returns { plan, putOff }
export function regressPlanNow(plan, busy = []) {
  const working = busy.filter((o) => o.command !== "queue");
  if (plan !== "full" || !working.length) return { plan, putOff: false };
  return { plan: "affected", putOff: true };
}

// For the end of a queue: run the full regression if it is due. runRegress(appName) runs the full `regress`
// (which resets the count) and resolves to its exit code. Resolves to null when nothing was due
export async function runFullRegressIfDue(app, runRegress, { stateDir = DEFAULT_STATE_DIR, log = () => {} } = {}) {
  if (!fullRegressDue(app, { stateDir })) return null;
  const { mergesSinceFull } = readRegressCount(app.name, { stateDir });
  log(`regress: ${mergesSinceFull} merge(s) since the last full run; running every hidden test`);
  return runRegress(app.name);
}

// IDs of the tests in a holdout clone (the start of the test name). Only reads the files; never runs them
export function holdoutTestIds(holdoutDir) {
  const ids = new Set();
  const walk = (d) => {
    for (const ent of readdirSync(d, { withFileTypes: true })) {
      if (ent.name === "node_modules" || ent.name.startsWith(".")) continue;
      const p = join(d, ent.name);
      if (ent.isDirectory()) walk(p);
      else if (/\.(ts|js|mjs)$/.test(ent.name)) {
        for (const m of readFileSync(p, "utf8").matchAll(/\btest(?:\.\w+)?\(\s*["'`]([A-Z]+\d+)\s/g)) ids.add(m[1]);
      }
    }
  };
  const tests = join(holdoutDir, "tests");
  if (existsSync(tests)) walk(tests);
  return ids;
}

// What an "affected" run covers: the merged spec's own IDs, plus IDs the spec's text mentions that are tests of
// other specs (rows it replaces or builds on). Mentions that aren't holdout tests are ignored.
// Returns { ownIds, referencedIds, ids }; the caller adds @golden to the grep
export function affectedIds({ ownIds = [], specText = "", knownIds = new Set() }) {
  const own = [...new Set(ownIds)];
  const ownSet = new Set(own);
  const referenced = new Set();
  for (const m of specText.matchAll(/\b([A-Z]+\d+)\b/g)) {
    if (!ownSet.has(m[1]) && knownIds.has(m[1])) referenced.add(m[1]);
  }
  const referencedIds = [...referenced].sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
  return { ownIds: own, referencedIds, ids: [...own, ...referencedIds] };
}

// scoreReferenced (default true): a build also scores the tests of other specs its spec mentions, the same IDs an
// "affected" regress run adds. A spec that changes rows of earlier specs then meets their old tests before the merge
export const scoreReferenced = (app) => app?.scoreReferenced !== false;

// What a build scores by default (holdoutScope other than "all"): the spec's own IDs, plus the referenced ones when
// scoreReferenced is on, plus updatedIds: tests of other specs changed for this issue (the test owners ledger: the
// writer's sweep for tests that depend on behaviour the spec changes, judge fixes). Those expect this issue's behaviour,
// so they are scored before the merge too. Returns { ownIds, referencedIds, updatedIds, ids }; the caller adds @golden
export function buildScopeIds({ app, ownIds = [], specText = "", knownIds = new Set(), updatedIds = [] }) {
  const base = scoreReferenced(app)
    ? affectedIds({ ownIds, specText, knownIds })
    : { ownIds: [...new Set(ownIds)], referencedIds: [] };
  const seen = new Set([...base.ownIds, ...base.referencedIds]);
  const updated = [...new Set(updatedIds)].filter((id) => !seen.has(id)).sort(byId);
  return { ...base, updatedIds: updated, ids: [...base.ownIds, ...base.referencedIds, ...updated] };
}

const byId = (a, b) => a.localeCompare(b, "en", { numeric: true });

// "N IDs of <file> + M referenced (…) + K updated for this issue (…) + @golden", for the log and the regress issue
export function scopeLabel({ file, ownIds, referencedIds, updatedIds = [] }) {
  return `${ownIds.length} IDs of ${file}` +
    `${referencedIds.length ? ` + ${referencedIds.length} referenced (${referencedIds.join(", ")})` : ""}` +
    `${updatedIds.length ? ` + ${updatedIds.length} updated for this issue (${updatedIds.join(", ")})` : ""} + @golden`;
}

// preMergeFullRegress (default false): after a build passes its scored set, run every hidden test against the build's
// branch once before merging. Failures go back into the build like any failing test (judge: outdated test, or the
// implementation broke another spec), instead of turning up in the regression after the merge
export const preMergeFullRegress = (app) => app?.preMergeFullRegress === true && app?.holdoutScope !== "all";

// summary: [{ id, status }] of the pre-merge full run; excluded: Map/Set of IDs that don't count (tests other open
// issues changed, tests of specs whose issue is open). Returns { failing, outside }: every failing ID that counts,
// and those of them outside the build's scored set (scopeIds), each sorted
export function preMergeFailures({ summary = [], scopeIds = [], excluded = new Set() }) {
  const scope = new Set(scopeIds);
  const failing = [...new Set(summary.filter((x) => x.status !== "passed" && !excluded.has(x.id)).map((x) => x.id))].sort(byId);
  return { failing, outside: failing.filter((id) => !scope.has(id)) };
}

// For the holdout writer of a new spec: what to say about tests of earlier specs that this spec mentions.
// The writer updates only the ones whose criteria the spec explicitly changes. "" when there are none
export function referencedNote(referencedIds) {
  if (!referencedIds.length) return "";
  return [
    `This spec mentions acceptance-criteria IDs of earlier specs that already have tests: ${referencedIds.join(", ")}.`,
    "If the spec explicitly changes any of those criteria (e.g. a table of changes to earlier specs), also update those tests in this pass so they check the criterion as this spec now states it.",
    "Change only the assertions the change affects, keep their names (`<ID> description`), and add a short note to the ID's row in `scenarios/`. Leave the tests of criteria the spec only refers to or builds on as they are.",
  ].join(" ");
}
