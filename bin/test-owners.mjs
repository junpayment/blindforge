// Which open issue last changed a hidden test, so builds running side by side don't fight over it.
//
// A build for issue X merges its holdout changes (new tests, tests of older specs its spec changes, the judge's
// fixes, repairs, spec updates) into the holdout's base branch at once, but X's implementation reaches the app's base
// branch only when X merges. Until then a test X changed expects X's behavior, so every other build that scores it
// (referenced IDs, @golden) and every regression run fails it, and another build's judge may "fix" it back.
//
// So each time blindforge merges a holdout change for issue X, it records the IDs whose test code changed in
// state/<app>.test-owners.json ({ "<ID>": { issue, at } }). While X's issue is open:
//   - other builds and regression runs still run those tests but leave them out of the verdict (and the judge)
//   - the test writer working for another issue is told not to touch them, and any change it makes to them anyway is
//     put back to the base branch's version before the holdout PR is opened
// Once X's issue is closed (merged), its entries no longer exclude anything and are pruned.
//
// IDs come from the test titles ("<ID> description"): a test runs from its `test(` call to the next top-level statement
// (another test, a hook, a helper declared between two tests). A change to a named helper (a top-level function or
// arrow function in a spec file, or in a shared file under tests/ such as tests/helpers/) is attributed to every test
// that calls it, directly or through other helpers (helperCallerIds). Other changes outside every test (imports,
// constants, hooks) are attributed to no ID.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_STATE_DIR = join(resolve(dirname(fileURLToPath(import.meta.url)), ".."), "state");

const TEST_TITLE = /\btest(?:\.\w+)?\(\s*["'`]([A-Z]+\d+)\s/g;
const byId = (a, b) => a.localeCompare(b, "en", { numeric: true });

// A test file split into its tests: { prefix, blocks: [{ id, text }] }. prefix is everything before the first test;
// each block runs from its `test(` to the next test's (or the end of the file). prefix + blocks' text = source
export function testBlocks(source) {
  const src = String(source ?? "");
  const starts = [...src.matchAll(TEST_TITLE)].map((m) => ({ id: m[1], at: m.index }));
  const prefix = starts.length ? src.slice(0, starts[0].at) : src;
  const blocks = starts.map((s, i) => ({ id: s.id, text: src.slice(s.at, i + 1 < starts.length ? starts[i + 1].at : src.length) }));
  return { prefix, blocks };
}

// ---- Top-level statements: tests, helpers and the rest ----
// Heuristic, line based: a top-level statement starts at a line with no indentation that begins with one of these words.
// Anything else at column 0 (closing braces, comments, template-literal lines) continues the statement before it
const TOP_START = /^(?:export|import|test|describe|const|let|var|function|async|class|type|interface|enum|declare)\b/;
// A named helper: `function name(`, `async function name(`, `const name = (…) =>`, `const name = async (`,
// `const name = function`, `const name = x =>`, each optionally exported
const HELPER_DECL = new RegExp([
  "^(?:export\\s+(?:default\\s+)?)?(?:async\\s+)?function\\s*\\*?\\s*([A-Za-z_$][\\w$]*)\\s*[(<]",
  "^(?:export\\s+)?(?:const|let|var)\\s+([A-Za-z_$][\\w$]*)\\s*(?::[^=]+)?=\\s*(?:async\\b\\s*)?(?:function\\b|\\(|<|[A-Za-z_$][\\w$]*\\s*=>)",
].join("|"));

// text split at the top-level statement starts (lossless; the first piece starts at 0 whatever it is)
function splitTop(text) {
  const out = [];
  let start = 0;
  let at = 0;
  for (const line of text.split(/(?<=\n)/)) {
    if (at > 0 && TOP_START.test(line)) {
      out.push(text.slice(start, at));
      start = at;
    }
    at += line.length;
  }
  if (at > start || !out.length) out.push(text.slice(start));
  return out;
}

const helperOf = (segment) => {
  const m = segment.match(HELPER_DECL);
  return m ? { name: m[1] ?? m[2], exported: /^export\b/.test(segment), text: segment } : null;
};

// A test file split into its parts: tests [{ id, body, tail }] (body: the test itself; tail: the top-level statements
// after it, up to the next test), helpers [{ name, exported, text }] (named top-level functions, above the first test
// or between tests) and other (top-level statements that are neither: imports, constants, hooks, describe blocks)
export function fileParts(source) {
  const { prefix, blocks } = testBlocks(source);
  const tests = [];
  const helpers = [];
  const other = [];
  const take = (segments) => {
    for (const seg of segments) {
      const h = helperOf(seg);
      if (h) helpers.push(h);
      else if (seg) other.push(seg);
    }
  };
  take(splitTop(prefix));
  for (const b of blocks) {
    const [body, ...rest] = splitTop(b.text);
    tests.push({ id: b.id, body, tail: rest.join("") });
    take(rest);
  }
  return { tests, helpers, other };
}

const textsById = (blocks) => {
  const m = new Map();
  for (const b of blocks) m.set(b.id, [...(m.get(b.id) ?? []), b.text]);
  return m;
};

const bodiesById = (source) => textsById(fileParts(source).tests.map((t) => ({ id: t.id, text: t.body })));

// IDs whose test code differs between two versions of a file (added, removed or edited), sorted.
// Changes outside every test (imports, hooks, helpers above the first test or between tests) count for no ID here:
// changed helpers are attributed to their callers by helperCallerIds
export function changedTestIds(oldSource, newSource) {
  const before = bodiesById(oldSource);
  const after = bodiesById(newSource);
  const out = new Set();
  for (const id of new Set([...before.keys(), ...after.keys()])) {
    const a = before.get(id) ?? [];
    const b = after.get(id) ?? [];
    if (a.length !== b.length || a.some((t, i) => t !== b[i])) out.add(id);
  }
  return [...out].sort(byId);
}

// Put the blocks of these IDs in newSource back to how they are in oldSource. An ID whose test was added or removed,
// or that has a different number of blocks, can't be put back block by block and is listed in unrestorable.
// Returns { text, restored, unrestorable }
// Only the tests themselves are put back: helpers and hooks between tests keep the new version
export function restoreTests(oldSource, newSource, ids) {
  const want = new Set(ids);
  const before = bodiesById(oldSource);
  const { prefix } = testBlocks(newSource);
  const blocks = fileParts(newSource).tests;
  const after = textsById(blocks.map((t) => ({ id: t.id, text: t.body })));
  const restored = new Set();
  const unrestorable = new Set();
  for (const id of changedTestIds(oldSource, newSource)) {
    if (!want.has(id)) continue;
    const a = before.get(id) ?? [];
    const b = after.get(id) ?? [];
    if (a.length && a.length === b.length) restored.add(id);
    else unrestorable.add(id);
  }
  const used = new Map();
  const text = prefix + blocks.map((blk) => {
    if (!restored.has(blk.id)) return blk.body + blk.tail;
    const i = used.get(blk.id) ?? 0;
    used.set(blk.id, i + 1);
    return before.get(blk.id)[i] + blk.tail;
  }).join("");
  return { text, restored: [...restored].sort(byId), unrestorable: [...unrestorable].sort(byId) };
}

// ---- Tests that call a changed helper ----

// Above this many calling tests, blindforge logs a warning (it still attributes them all)
export const HELPER_CALLERS_WARN = 300;

const helperTexts = (source) => {
  const m = new Map();
  for (const h of fileParts(source).helpers) m.set(h.name, { exported: m.get(h.name)?.exported || h.exported, texts: [...(m.get(h.name)?.texts ?? []), h.text] });
  return m;
};

// Named helpers whose code differs between two versions of a file (added, removed or edited):
// [{ name, exported }], sorted by name
export function changedHelpers(oldSource, newSource) {
  const before = helperTexts(oldSource);
  const after = helperTexts(newSource);
  const out = [];
  for (const name of new Set([...before.keys(), ...after.keys()])) {
    const a = before.get(name)?.texts ?? [];
    const b = after.get(name)?.texts ?? [];
    if (a.length !== b.length || a.some((t, i) => t !== b[i])) {
      out.push({ name, exported: Boolean(before.get(name)?.exported || after.get(name)?.exported) });
    }
  }
  return out.sort((x, y) => x.name.localeCompare(y.name));
}

const escapeRe = (s) => s.replace(/[$]/g, "\\$");
// A call of one of these names: `name(` or `name<T>(`, not a method (`x.name(`) or the declaration (`function name(`)
const callsRe = (names) => new RegExp(`(?<![\\w$.])(?<!function\\s*\\*?\\s*)(?:${[...names].map(escapeRe).join("|")})\\s*(?:<[^()]*>)?\\(`);

// The IDs of the tests that call a helper the change touched, directly or through other helpers.
// changes: [{ file, before, after }] (the files under tests/ the change touched; "" for a missing side).
// files: [{ file, source }] (every test and helper file under tests/ after the change).
// A helper declared in a file with tests and not exported is that file's own: only that file's tests are searched.
// Any other (exported, or in a file without tests such as tests/helpers/*) is searched for in every file, by name.
// A hook or other top-level statement that calls one (a beforeEach) attributes every test of its file.
// Returns { helpers: [names changed], ids: [sorted IDs] }
export function helperCallerIds(changes, files) {
  const parts = new Map((files ?? []).map((f) => [f.file, fileParts(f.source)]));
  const hasTests = (file, p) => (p ?? parts.get(file))?.tests.length > 0;
  // name -> null (visible everywhere) or Set of files it's visible in
  const affected = new Map();
  const add = (name, file, local) => {
    if (!local) { affected.set(name, null); return true; }
    const cur = affected.get(name);
    if (cur === null || cur?.has(file)) return false;
    affected.set(name, new Set([...(cur ?? []), file]));
    return true;
  };
  const names = new Set();
  for (const { file, before, after } of changes ?? []) {
    const local = fileParts(after || before).tests.length > 0 || fileParts(before).tests.length > 0;
    for (const h of changedHelpers(before ?? "", after ?? "")) {
      names.add(h.name);
      add(h.name, file, local && !h.exported);
    }
  }
  if (!names.size) return { helpers: [], ids: [] };
  const visibleIn = (file) => [...affected].filter(([, where]) => where === null || where.has(file)).map(([n]) => n);
  // Helpers that call an affected helper are affected too (until nothing changes; bounded for safety)
  for (let round = 0; round < 10; round++) {
    let grew = false;
    for (const [file, p] of parts) {
      const visible = visibleIn(file);
      if (!visible.length) continue;
      const re = callsRe(visible);
      for (const h of p.helpers) {
        if (!re.test(h.text)) continue;
        if (add(h.name, file, hasTests(file, p) && !h.exported)) grew = true;
      }
    }
    if (!grew) break;
  }
  const ids = new Set();
  for (const [file, p] of parts) {
    const visible = visibleIn(file);
    if (!visible.length) continue;
    const re = callsRe(visible);
    const all = p.other.some((o) => re.test(o));
    for (const t of p.tests) if (all || re.test(t.body)) ids.add(t.id);
  }
  return { helpers: [...names].sort(), ids: [...ids].sort(byId) };
}

// ---- The ledger: state/<app>.test-owners.json ----

const ownersFile = (appName, stateDir) => join(stateDir, `${appName}.test-owners.json`);

// { "<ID>": { issue, at, others? } }; {} when there is none or it can't be read. issue: the latest issue that changed the
// test; others: earlier issues that changed it too (kept while they're open, see recordOwners)
export function readOwners(appName, { stateDir = DEFAULT_STATE_DIR } = {}) {
  try {
    const data = JSON.parse(readFileSync(ownersFile(appName, stateDir), "utf8"));
    const out = {};
    for (const [id, v] of Object.entries(data ?? {})) {
      const issue = Number(v?.issue);
      if (!/^[A-Z]+\d+$/.test(id) || !Number.isInteger(issue) || issue <= 0) continue;
      out[id] = { issue, at: v.at ?? null };
      const others = otherOwners(v?.others, issue);
      if (others.length) out[id].others = others;
    }
    return out;
  } catch {
    return {};
  }
}

const otherOwners = (list, issue) => [...new Set((Array.isArray(list) ? list : []).map(Number))]
  .filter((n) => Number.isInteger(n) && n > 0 && n !== Number(issue)).sort((a, b) => a - b);

// Every issue an entry names: the latest one first, then the earlier ones
const ownersOf = (v) => [Number(v?.issue), ...otherOwners(v?.others, v?.issue)].filter((n) => Number.isInteger(n) && n > 0);

function writeOwners(appName, owners, stateDir) {
  mkdirSync(stateDir, { recursive: true });
  const file = ownersFile(appName, stateDir);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(owners, null, 2)}\n`);
  renameSync(tmp, file);
}

// Record that issue changed these IDs (the latest change wins). Returns the IDs recorded
export function recordOwners(appName, issue, ids, { stateDir = DEFAULT_STATE_DIR, at = new Date().toISOString() } = {}) {
  const n = Number(issue);
  const list = [...new Set(ids)].filter((id) => /^[A-Z]+\d+$/.test(id));
  if (!Number.isInteger(n) || n <= 0 || list.length === 0) return [];
  const owners = readOwners(appName, { stateDir });
  // Two open issues can change the same test (or a helper it calls): the test then has to wait for both, so the earlier
  // owner is kept in others instead of being overwritten. Otherwise a build scored a test already rewritten to another
  // open issue's behaviour, which its branch can't have (pruneOwners drops the closed ones)
  for (const id of list) {
    const before = owners[id] ? ownersOf(owners[id]) : [];
    const others = otherOwners(before, n);
    owners[id] = { issue: n, at, ...(others.length ? { others } : {}) };
  }
  writeOwners(appName, owners, stateDir);
  return list.sort(byId);
}

// Drop the entries of issues that aren't open any more. openIssues must be the full list of open issues
// (don't call this when it couldn't be read). Returns the number of entries dropped
export function pruneOwners(appName, openIssues, { stateDir = DEFAULT_STATE_DIR } = {}) {
  const open = new Set([...openIssues].map(Number));
  const owners = readOwners(appName, { stateDir });
  const kept = {};
  let changed = false;
  for (const [id, v] of Object.entries(owners)) {
    const still = ownersOf(v).filter((n) => open.has(n));
    if (!still.length) { changed = true; continue; }
    // The latest open owner stays the owner; a closed latest owner hands the entry to the next open one
    const issue = open.has(v.issue) ? v.issue : still[0];
    const others = otherOwners(still, issue);
    kept[id] = { issue, at: v.at, ...(others.length ? { others } : {}) };
    if (issue !== v.issue || others.length !== otherOwners(v.others, v.issue).length) changed = true;
  }
  const dropped = Object.keys(owners).length - Object.keys(kept).length;
  if (changed) writeOwners(appName, kept, stateDir);
  return dropped;
}

// ---- Pure selection ----

// Map<id, issue> of the tests changed for an open issue other than self (null: no issue of our own, e.g. regress).
// openIssues: the open issue numbers. merged: an issue that just merged (GitHub may not have closed it yet)
export function excludedByOwners(owners, { self = null, openIssues = [], merged = null } = {}) {
  const open = new Set([...openIssues].map(Number));
  if (merged !== null && merged !== undefined) open.delete(Number(merged));
  const out = new Map();
  const me = self !== null && self !== undefined ? Number(self) : null;
  for (const id of Object.keys(owners ?? {}).sort(byId)) {
    // Left out when any other open issue changed it, even if this issue changed it last
    const other = ownersOf(owners[id]).find((n) => open.has(n) && n !== me);
    if (other !== undefined) out.set(id, other);
  }
  return out;
}

// One log line per issue: "skipping 2 test(s) owned by open #7: A1, A2", or for an open regression issue (regressions:
// its number is in that set) "skipping 2 test(s) of known regression #12: A1, A2"
export function skipLines(excluded, { regressions = new Set() } = {}) {
  const known = new Set([...regressions].map(Number));
  const per = new Map();
  for (const [id, issue] of excluded) per.set(issue, [...(per.get(issue) ?? []), id]);
  return [...per.entries()].sort((a, b) => a[0] - b[0])
    .map(([issue, ids]) => `skipping ${ids.length} test(s) ${known.has(Number(issue)) ? "of known regression" : "owned by open"} #${issue}: ${ids.sort(byId).join(", ")}`);
}

// summary: [{ id, status }] of a holdout run. Returns { counted, skipped }: skipped are the excluded tests (passing or not)
export function splitExcluded(summary, excluded) {
  const counted = [];
  const skipped = [];
  for (const x of summary) (excluded.has(x.id) ? skipped : counted).push(x);
  return { counted, skipped };
}

// For the test writer: the tests it must leave alone. "" when there are none
export function protectedNote(excluded) {
  if (!excluded.size) return "";
  const per = new Map();
  for (const [id, issue] of excluded) per.set(issue, [...(per.get(issue) ?? []), id]);
  const list = [...per.entries()].sort((a, b) => a[0] - b[0]).map(([issue, ids]) => `${ids.sort(byId).join(", ")} (#${issue})`).join("; ");
  return [
    `**Do not modify these tests: they are being changed for another open issue** whose implementation isn't merged yet: ${list}.`,
    "They may expect behavior that isn't on the base branch yet; that is expected and not yours to fix. Any change you make to them is discarded.",
  ].join(" ");
}

// ---- The writer's list of tests of other specs it updated ----
// The test writer can't always tell blindforge through the diff which tests it changed: a changed helper is followed to
// the tests that call it (helperCallerIds), but a changed constant, fixture or page object is attributed to no ID, and
// a test can depend on old behaviour without sharing any code. So it lists every test of another spec it updated (its sweep for tests that depend on behaviour
// the spec removes, hides, renames, moves or recounts) in this file at the root of the holdout clone. The file is never
// committed (only tests/ and scenarios/ are). Its IDs are recorded as the issue's, so the build scores them

export const UPDATED_TESTS_FILE = ".blindforge-updated-tests";

// IDs in the writer's file (any whitespace, comma or line separated list; anything else on a line is ignored),
// minus this spec's own IDs, and minus IDs that have no test when knownIds is given. Sorted
export function parseUpdatedTests(text, { ownIds = [], knownIds = null } = {}) {
  const own = new Set(ownIds);
  const out = new Set();
  for (const m of String(text ?? "").matchAll(/\b([A-Z]+\d+)\b/g)) {
    const id = m[1];
    if (own.has(id)) continue;
    if (knownIds && knownIds.size && !knownIds.has(id)) continue;
    out.add(id);
  }
  return [...out].sort(byId);
}

// The IDs the ledger records for this issue, sorted
export function ownedBy(owners, issue) {
  const n = Number(issue);
  if (!Number.isInteger(n)) return [];
  return Object.keys(owners ?? {}).filter((id) => ownersOf(owners[id]).includes(n)).sort(byId);
}

// ---- Known regressions ----
// A regression the triage filed ("regression on <base>: …" issue on the app repo) keeps failing in every regression run
// until it's fixed, eating the early-stop failure budget and sending the judge the same known bugs again. So the IDs
// of each open regression issue are recorded in the ledger as that issue's: regression runs skip them, and the build
// for that issue scores them. When it closes they're pruned like any other entry

export const REGRESSION_TITLE_PREFIX = "regression on ";

// IDs listed in a regression issue's text: on every line with "ID" or "IDs" followed by a colon ("IDs: A1, A2",
// "追加の対象 ID: X1, X2", "IDs：A3"), the IDs after the colon. Sorted, without duplicates
export function regressionIds(text) {
  const out = new Set();
  for (const line of String(text ?? "").split("\n")) {
    const m = line.match(/\bIDs?\s*[:：]\s*(.*)$/);
    if (!m) continue;
    for (const t of m[1].matchAll(/\b([A-Z]+\d+)\b/g)) out.add(t[1]);
  }
  return [...out].sort(byId);
}

// The open regression issues among gh's issue list ([{ number, title, body, comments: [{ body }] }]) and their IDs,
// read from the body and every comment (a later triage comments on an open issue, and people may add IDs).
// Only issues with the regression title and blindforge's marker. [{ issue, ids }], lowest number first
export function knownRegressions(issues, { mark = "" } = {}) {
  return (issues ?? [])
    .filter((i) => String(i?.title ?? "").startsWith(REGRESSION_TITLE_PREFIX) && (!mark || String(i?.body ?? "").includes(mark)))
    .map((i) => ({
      issue: Number(i.number),
      ids: regressionIds([i.body, ...(i.comments ?? []).map((c) => c?.body)].filter(Boolean).join("\n")),
    }))
    .filter((r) => Number.isInteger(r.issue) && r.issue > 0 && r.ids.length)
    .sort((a, b) => a.issue - b.issue);
}

// The ledger with the regressions' IDs added as their issue's. An ID another open issue already owns keeps its owner
// (its build changed the test, or an earlier regression issue lists it); one owned by a closed issue, or by none, is
// taken. openIssues: the open issue numbers (null: unknown, then only unowned IDs are taken).
// Returns { owners, added: Map<id, issue> }; owners is a new object
export function mergeRegressionOwners(owners, regressions, { openIssues = null, at = new Date().toISOString() } = {}) {
  const open = openIssues ? new Set([...openIssues].map(Number)) : null;
  const out = { ...(owners ?? {}) };
  const added = new Map();
  for (const { issue, ids } of regressions ?? []) {
    const n = Number(issue);
    if (!Number.isInteger(n) || n <= 0) continue;
    for (const id of ids ?? []) {
      if (!/^[A-Z]+\d+$/.test(id)) continue;
      const cur = out[id];
      if (cur) {
        const owner = Number(cur.issue);
        if (owner === n) continue;
        if (!open || open.has(owner)) continue;
      }
      out[id] = { issue: n, at };
      added.set(id, n);
    }
  }
  return { owners: out, added };
}

// mergeRegressionOwners on the ledger file; writes only when something was added. Returns the added Map<id, issue>
export function recordRegressionOwners(appName, regressions, { stateDir = DEFAULT_STATE_DIR, openIssues = null, at } = {}) {
  const { owners, added } = mergeRegressionOwners(readOwners(appName, { stateDir }), regressions, { openIssues, ...(at ? { at } : {}) });
  if (added.size) writeOwners(appName, owners, stateDir);
  return added;
}
