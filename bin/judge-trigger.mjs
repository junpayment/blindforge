// When to ask the judge, and about which acceptance tests.
//
// An attempt costs far more than a judge call, and a wrong hidden test can never be fixed by the implementer,
// so by default the judge looks at the holdout failures right after the first attempt that fails them
// (`judgeAfter: 1`). `judgeAfter: 2` waits until the same tests fail in two attempts in a row (the old behaviour).
//
// Not judged early: attempts that failed the gates (no holdout ran), a run without a usable report (HARNESS),
// failures seen only when the tests were repeated (intermittent), and more than `judgeMaxIds` failures at once
// (the implementation is usually just incomplete). The two-in-a-row rule still applies to those.
//
// The judge can be asked up to `judgeMaxCalls` times per run (allowJudgeCall). It isn't asked again about failures
// it already answered "implementation" for until they failed in `max(2, judgeAfter)` more attempts (the old
// two-in-a-row rule), nor twice about the same failures after the gates broke. After the last attempt it is still
// asked: a test verdict fixes the tests and re-scores (which can pass), a spec verdict opens a spec PR. Only an
// implementation-only verdict there is wasted, and that can't be known before asking.

export const DEFAULT_JUDGE_AFTER = 1;
export const DEFAULT_JUDGE_MAX_IDS = 12;
export const DEFAULT_JUDGE_MAX_CALLS = 3;
export const DEFAULT_JUDGE_ESCALATE_AFTER = 2;

const wholeAtLeast = (v, min) => Number.isInteger(v) && v >= min;

// The app's settings. judgeMaxIds 0 = no limit. judgeMaxCalls 1 = once per run (the old behaviour).
// judgeEscalateAfter 0 = never escalate
export function judgeSettings(app) {
  return {
    judgeAfter: wholeAtLeast(app?.judgeAfter, 1) ? app.judgeAfter : DEFAULT_JUDGE_AFTER,
    judgeMaxIds: wholeAtLeast(app?.judgeMaxIds, 0) ? app.judgeMaxIds : DEFAULT_JUDGE_MAX_IDS,
    judgeMaxCalls: wholeAtLeast(app?.judgeMaxCalls, 1) ? app.judgeMaxCalls : DEFAULT_JUDGE_MAX_CALLS,
    judgeEscalateAfter: wholeAtLeast(app?.judgeEscalateAfter, 0) ? app.judgeEscalateAfter : DEFAULT_JUDGE_ESCALATE_AFTER,
  };
}

// Escalation: an ID the judge already blamed on the implementation `judgeEscalateAfter` times (counted across runs
// through the hints ledger, see implementationCounts in bin/judge-hints.mjs) and that still fails. Repeated
// "implementation" answers with ever more detailed hints that the implementer can't act on are a sign the test's
// procedure itself may be wrong (e.g. it acts on an element outside the viewport and Playwright's auto-scroll makes
// the "jump" it then measures), so the judge is told to re-derive the test's steps from the spec before blaming the
// implementation again.
// ids: the failing IDs being judged now. counts: { <id>: times judged "implementation" so far }.
// Returns [{ id, times }] in the order of ids
export function escalatedIds(ids, counts = {}, { judgeEscalateAfter = DEFAULT_JUDGE_ESCALATE_AFTER } = {}) {
  if (!wholeAtLeast(judgeEscalateAfter, 1)) return [];
  return [...new Set(ids)]
    .filter((id) => id !== "HARNESS" && (counts[id] ?? 0) >= judgeEscalateAfter)
    .map((id) => ({ id, times: counts[id] }));
}

// Where the n-th judge call of a run works: its own report dir and holdout branches, so nothing a previous call
// left (spec.md, verdict.json, the writer's branch) is picked up again. The first call keeps the old names
export function judgeCallNames(issue, n) {
  const suffix = n > 1 ? `-${n}` : "";
  return {
    dir: `judge${suffix}`,
    branch: `holdout/judge-issue-${issue}${suffix}`,
    repairBranch: `holdout/judge-issue-${issue}${suffix}-repair`,
  };
}

// Whether to actually ask the judge about a decideJudge decision, given the calls already made in this run.
// calls: [{ attempt, ids, from, gatesBroke, implementation }] (implementation: the IDs it answered "implementation" for)
// Returns { ask, skipped }: skipped is the reason for one log line when there were IDs to judge but it isn't asked
export function allowJudgeCall(decision, { calls = [], attempt, judgeAfter = DEFAULT_JUDGE_AFTER, judgeMaxCalls = DEFAULT_JUDGE_MAX_CALLS } = {}) {
  if (!decision || decision.ids.length === 0) return { ask: false, skipped: null };
  const no = (skipped) => ({ ask: false, skipped });
  if (calls.length >= judgeMaxCalls) {
    return no(`already asked ${calls.length} time${calls.length === 1 ? "" : "s"} in this run (judgeMaxCalls ${judgeMaxCalls})`);
  }
  if (decision.gatesBroke && calls.some((c) => c.gatesBroke && c.from === decision.from)) {
    return no("already asked about these failures after the gates broke");
  }
  // The same failures it already blamed on the implementation: the answer would be the same, until the hints had
  // their chance in as many attempts as the old two-in-a-row rule
  const needed = Math.max(2, judgeAfter);
  const lastImpl = (id) => Math.max(-Infinity, ...calls.filter((c) => c.implementation?.includes(id)).map((c) => c.attempt));
  // Asked again as soon as one of them is new to it (or its verdict is old enough)
  if (decision.ids.every((id) => attempt - lastImpl(id) < needed)) {
    const at = Math.max(...decision.ids.map(lastImpl));
    return no(`${decision.ids.join(", ")} already judged as implementation after attempt ${at}; asking again once they fail ${needed} attempts after that`);
  }
  return { ask: true, skipped: null };
}

// history: [{ gates, ids, intermittent? }] per attempt so far, the latest last.
// resumedRepeat: a resumed draft's first score (it already failed before), counts as a repeat of every ID.
// Returns { ids, from, gatesBroke, why, skipped }:
//   ids: the IDs to judge ([] = don't ask)
//   from: the index in history whose report the judge reads
//   gatesBroke: acceptance tests failed and then the gates failed twice in a row
//   why: for the log line ("failed in attempt 1", "failed in 2 attempts in a row", ...)
//   skipped: why the judge isn't asked after this attempt although tests failed, for one log line (null otherwise).
//            When the early judge is skipped but some IDs failed in a row anyway, those are judged as before
export function decideJudge(history, { judgeAfter = DEFAULT_JUDGE_AFTER, judgeMaxIds = DEFAULT_JUDGE_MAX_IDS, resumedRepeat = false } = {}) {
  const none = { ids: [], from: history.length - 1, gatesBroke: false, why: "", skipped: null };
  const cur = history.at(-1);
  if (!cur) return none;
  const prev = history.at(-2);

  if (cur.gates) {
    const ids = cur.ids.filter((id) => id !== "HARNESS");
    if (ids.length === 0) return none;
    // How many attempts in a row, ending with this one, failed this ID
    const streak = (id) => {
      let n = resumedRepeat ? 1 : 0;
      for (let i = history.length - 1; i >= 0 && history[i].gates && history[i].ids.includes(id); i--) n++;
      return n;
    };
    const needed = Math.max(2, judgeAfter);
    const repeated = ids.filter((id) => streak(id) >= needed);
    const asRepeat = (skipped = null) => repeated.length > 0
      ? { ...none, ids: repeated, why: `failed in ${Math.min(...repeated.map(streak))} attempts in a row` }
      : { ...none, skipped };
    if (judgeAfter >= 2) return asRepeat();

    if (cur.ids.includes("HARNESS")) return asRepeat("the test run produced no usable report (HARNESS)");
    if (cur.intermittent) return asRepeat("they failed only when repeated (intermittent)");
    if (judgeMaxIds > 0 && ids.length > judgeMaxIds) {
      return asRepeat(`${ids.length} tests failed, more than judgeMaxIds (${judgeMaxIds}): the implementation is probably still incomplete`);
    }
    const all = ids.map(streak);
    const why = Math.min(...all) >= 2 ? `failed in ${Math.min(...all)} attempts in a row` : `failed in attempt ${history.length}`;
    return { ...none, ids, why };
  }

  // Acceptance tests failed, then the gates failed twice in a row: the implementer may be bending the code to a
  // wrong test or spec and breaking the gates. Judge the tests that failed before the gates broke
  if (prev && !prev.gates) {
    for (let i = history.length - 1; i >= 0; i--) {
      const h = history[i];
      if (!h.gates || h.ids.length === 0) continue;
      const ids = h.ids.filter((id) => id !== "HARNESS");
      return ids.length > 0 ? { ...none, ids, from: i, gatesBroke: true, why: "failed, and the gates then failed in two attempts in a row" } : none;
    }
  }
  return none;
}
