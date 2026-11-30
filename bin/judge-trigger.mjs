// When to ask the judge, and about which acceptance tests.
//
// An attempt costs far more than a judge call, and a wrong hidden test can never be fixed by the implementer,
// so by default the judge looks at the holdout failures right after the first attempt that fails them
// (`judgeAfter: 1`). `judgeAfter: 2` waits until the same tests fail in two attempts in a row (the old behaviour).
//
// Not judged early: attempts that failed the gates (no holdout ran), a run without a usable report (HARNESS),
// failures seen only when the tests were repeated (intermittent), and more than `judgeMaxIds` failures at once
// (the implementation is usually just incomplete). The two-in-a-row rule still applies to those.

export const DEFAULT_JUDGE_AFTER = 1;
export const DEFAULT_JUDGE_MAX_IDS = 12;

const wholeAtLeast = (v, min) => Number.isInteger(v) && v >= min;

// The app's settings. judgeMaxIds 0 = no limit
export function judgeSettings(app) {
  return {
    judgeAfter: wholeAtLeast(app?.judgeAfter, 1) ? app.judgeAfter : DEFAULT_JUDGE_AFTER,
    judgeMaxIds: wholeAtLeast(app?.judgeMaxIds, 0) ? app.judgeMaxIds : DEFAULT_JUDGE_MAX_IDS,
  };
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
