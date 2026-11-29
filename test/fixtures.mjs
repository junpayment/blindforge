// Generic runs for the progress tests (an imaginary app "sample-app"; IDs A1, A2 …)
const T0 = Date.parse("2026-01-01T10:00:00Z");
export const iso = (min) => new Date(T0 + min * 60_000).toISOString();
const ev = (min, msg) => ({ at: iso(min), msg });

// A build that passes on the first attempt and runs regress after the merge
export function passingBuild({ offset = 0, ai = 10, file = `build-${offset}` } = {}) {
  const m = (x) => offset + x;
  return {
    file, command: "build", app: "sample-app", target: "1", pid: 1, startedAt: iso(m(0)), maxAttempts: 3,
    result: "ok", finishedAt: iso(m(ai + 30)),
    events: [
      ev(m(0.5), "issue #1: add a thing"),
      ev(m(1), "specs/001-thing.md: writing tests for acceptance criteria A1, A2"),
      ev(m(1), "attempt 1: holdout-writer is working…"),
      ev(m(3), "holdout: acceptance tests (2 new tests against the unimplemented app)"),
      ev(m(4), "attempt 1: reviewing results against the unimplemented app (2 failing, 0 passing already)"),
      ev(m(5), "Merged the holdout: https://example.com/holdout/pull/1"),
      ev(m(5), "specs/001-thing.md: found tests for all 2 acceptance criteria"),
      ev(m(5), "attempt 1: agent is working…"),
      ev(m(5 + ai), "gates: lint / types / unit / E2E"),
      ev(m(8 + ai), "holdout: acceptance tests (2 IDs of specs/001-thing.md + @golden)"),
      ev(m(10 + ai), "holdout: acceptance tests (this spec's tests 3 more times, no retries)"),
      ev(m(12 + ai), "attempt 1: passed"),
      ev(m(12.5 + ai), "Merged: https://example.com/app/pull/2"),
      ev(m(12.6 + ai), "Created Release: https://example.com/app/releases/tag/v1"),
      ev(m(12.6 + ai), "regressAfterMerge: running every hidden test against the merged base branch"),
      ev(m(12.7 + ai), "regress: every hidden test against example/app@abc1234"),
      ev(m(12.7 + ai), "holdout: acceptance tests (all tests)"),
      ev(m(30 + ai), "regress: all 120 passed"),
    ],
  };
}

// A build that fails twice, goes to the judge, which fixes a test, and then passes on re-scoring
export function judgedBuild() {
  return {
    file: "judged", command: "build", app: "sample-app", target: "2", pid: 1, startedAt: iso(0), maxAttempts: 3,
    result: "ok", finishedAt: iso(60),
    events: [
      ev(0.5, "issue #2: fix a thing"),
      ev(1, "specs/002-fix.md: found tests for all 3 acceptance criteria"),
      ev(1, "attempt 1: agent is working…"),
      ev(11, "gates: lint / types / unit / E2E"),
      ev(14, "holdout: acceptance tests (3 IDs of specs/002-fix.md + @golden)"),
      ev(16, "attempt 1: failed — Failed holdout scenarios: A1, A2"),
      ev(16, "attempt 2: agent is working…"),
      ev(26, "gates: lint / types / unit / E2E"),
      ev(28, "attempt 2: failed — Failed: gates (one of lint / typecheck / test / e2e)"),
      ev(28, "attempt 3: agent is working…"),
      ev(38, "gates: lint / types / unit / E2E"),
      ev(41, "holdout: acceptance tests (3 IDs of specs/002-fix.md + @golden)"),
      ev(43, "attempt 3: failed — Failed holdout scenarios: A1"),
      ev(43, "judge: A1 failed in two attempts in a row. Asking the judge whether the test, the implementation or the spec is wrong"),
      ev(43, "attempt judge: judge is working…"),
      ev(44, "judge: test A1 / implementation - / spec - / unsure -"),
      ev(44, "attempt judge: holdout-writer is working…"),
      ev(46, "Merged the holdout: https://example.com/holdout/pull/3"),
      ev(46, "attempt 3: re-scoring the same implementation with the corrected tests"),
      ev(46, "holdout: acceptance tests (3 IDs of specs/002-fix.md + @golden)"),
      ev(49, "attempt 3: passed with the corrected tests"),
      ev(49.5, "main moved while this build ran (abc1234 → def5678). Merging it in and scoring again"),
      ev(49.6, "gates: lint / types / unit / E2E"),
      ev(52, "holdout: acceptance tests (3 IDs of specs/002-fix.md + @golden)"),
      ev(55, "Merged: https://example.com/app/pull/4"),
      ev(55.1, "Created Release: https://example.com/app/releases/tag/v2"),
    ],
  };
}

// passingBuild cut off after `n` events, still running
export function runningBuild(n, { ai = 10 } = {}) {
  const r = passingBuild({ offset: 0, ai, file: "running" });
  return { ...r, events: r.events.slice(0, n), result: undefined, finishedAt: undefined, running: true };
}
