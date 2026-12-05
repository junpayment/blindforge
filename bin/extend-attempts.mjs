// Whether a run that is out of attempts gets one more, because it is still clearly improving.
//
// maxAttempts used to be a hard stop: the run opened a draft PR and waited for a person, who very often just ran
// `blindforge resume` because the attempts were still getting better. Now, when an attempt numbered maxAttempts or
// later fails, one more attempt is allowed (up to maxAttempts + extraAttempts in all) only when:
//   - the gates passed and fewer holdout tests fail than in the best earlier attempt that reached the holdout, or
//   - the only failures left are tests the judge just fixed as test problems (the re-score still failed them, so
//     the implementation hasn't had a go at the corrected tests yet), or
//   - the previous attempt failed the gates, and this one passed them and reached the holdout (no worse than the
//     best earlier holdout result).
//   - the attempt passed, then failed only once the base branch that moved meanwhile was merged in (brokenByBaseMerge;
//     not twice in a row).
// Never when the last two attempts failed the same way, the holdout run gave no usable report (HARNESS), or the run
// is waiting for a person for any reason. (A spec or unsure verdict and infrastructure errors stop the run before
// it gets here, but `waiting` covers them anyway.)
//
// Tests the judge fixed as test problems don't count as progress: their IDs are left out of every count, so a
// re-score that drops them is not also counted as "fewer failures".

export const DEFAULT_EXTRA_ATTEMPTS = 3;

// The app's setting: a whole number >= 0 (0 = stop at maxAttempts, the old behaviour)
export function extraAttemptsSetting(app) {
  const v = app?.extraAttempts;
  return Number.isInteger(v) && v >= 0 ? v : DEFAULT_EXTRA_ATTEMPTS;
}

const sameSet = (a, b) => a.length === b.length && a.every((x) => b.includes(x));

// history: [{ gates, ids, intermittent?, testFixed? }] per attempt of this run, the latest last.
//   testFixed: the IDs the judge fixed as test problems after that attempt (its ids are then the re-score's)
// attempt: the attempt that just failed. waiting: why the run waits for a person (null when it doesn't)
// Returns { extend, reason }: reason is for one log line; null when there is nothing to say (not at the end yet,
// or extraAttempts is 0)
export function decideExtension(history, { attempt, maxAttempts, extraAttempts = DEFAULT_EXTRA_ATTEMPTS, waiting = null }) {
  const no = (reason) => ({ extend: false, reason });
  const yes = (reason) => ({ extend: true, reason });
  if (attempt < maxAttempts || extraAttempts <= 0) return no(null);
  const cap = maxAttempts + extraAttempts;
  if (attempt >= cap) return no(`reached the cap of ${cap} attempts (maxAttempts ${maxAttempts} + extraAttempts ${extraAttempts})`);
  if (waiting) return no(`waiting for a human (${waiting})`);

  const cur = history.at(-1);
  if (!cur) return no("no attempt to compare");
  const prev = history.at(-2);
  if (cur.ids.includes("HARNESS")) return no("the test run produced no usable report (HARNESS)");

  // It passed and only merging the base branch that moved meanwhile broke it: one more attempt to repair the merge, as a
  // person would, unless the previous attempt already ended that way
  if (cur.brokenByBaseMerge && !prev?.brokenByBaseMerge) {
    return yes("it passed, then failed only after merging the new base branch");
  }

  const fixedNow = cur.testFixed ?? [];
  // Tests the judge just corrected: the implementation hasn't been run against them yet
  if (cur.gates && fixedNow.length > 0 && cur.ids.length > 0 && cur.ids.every((id) => fixedNow.includes(id))) {
    return yes(`only ${cur.ids.join(", ")} left, which the judge just fixed as test problems`);
  }
  // With corrected tests the two attempts aren't failing "the same way", even with the same IDs
  if (prev && fixedNow.length === 0 && prev.gates === cur.gates && sameSet(prev.ids, cur.ids)) {
    return no(cur.gates ? `the last two attempts failed the same tests (${cur.ids.join(", ") || "none"})` : "the last two attempts both failed the gates");
  }
  if (!cur.gates) return no("the gates failed");

  const fixed = new Set(history.flatMap((h) => h.testFixed ?? []));
  const count = (h) => h.ids.filter((id) => !fixed.has(id)).length;
  const earlier = history.slice(0, -1).filter((h) => h.gates && !h.ids.includes("HARNESS"));
  const best = earlier.length > 0 ? Math.min(...earlier.map(count)) : null;
  const now = count(cur);
  if (best !== null && now < best) return yes(`failing ${best} → ${now}`);
  if (prev && !prev.gates && (best === null || now <= best)) {
    return yes(`the gates pass again and the holdout ran: failing ${now}${best === null ? "" : `, best before ${best}`}`);
  }
  if (best === null) return no("no earlier holdout result to compare with");
  return no(`failing ${now}, not fewer than the best earlier attempt (${best})`);
}
