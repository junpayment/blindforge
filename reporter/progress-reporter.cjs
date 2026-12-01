// Playwright reporter that streams holdout progress for `blindforge status`.
//
// Mounted read-only into the holdout container and added next to the json reporter:
//   npx playwright test --reporter=json,/reporter/progress-reporter.cjs
// Each event is one JSON line appended to $BLINDFORGE_PROGRESS (default /out/progress.jsonl).
// It reports only acceptance-criteria IDs, titles and outcomes. Never test source or errors.
//
// CommonJS on purpose: Playwright loads it no matter how the holdout project is configured.
//
// In a regression run, blindforge also sets BLINDFORGE_STOP_RATIO / BLINDFORGE_STOP_MIN_TESTS
// (regressMaxFailureRatio / regressMinTestsBeforeRatio). Once enough tests have finished and more than that share of
// them failed, the reporter writes a "stop" event and sends Playwright's runner SIGINT: Playwright then stops the
// way it does on Ctrl+C, marks the running tests interrupted and still writes the JSON report.

const { appendFileSync } = require("node:fs");
const { ratioSettings, shouldStopOnRatio } = require("./fail-fast.cjs");

const FILE = process.env.BLINDFORGE_PROGRESS || "/out/progress.jsonl";

function write(event) {
  try {
    appendFileSync(FILE, `${JSON.stringify({ ...event, at: Date.now() })}\n`);
  } catch {
    // Progress is best effort; never fail the test run because of it
  }
}

class ProgressReporter {
  constructor() {
    this.stop = ratioSettings(process.env);
    this.finished = 0;
    this.failed = 0;
    this.stopped = false;
  }

  onBegin(config, suite) {
    this.total = suite.allTests().length;
    write({ e: "begin", total: this.total, workers: config.workers });
  }

  onTestBegin(test, result) {
    write({ e: "testBegin", title: test.title, retry: result.retry });
  }

  onTestEnd(test, result) {
    // A test is settled once it passes or is skipped, or when its last retry ends
    const settled = result.status === "passed" || result.status === "skipped" || result.retry >= test.retries;
    write({
      e: "testEnd",
      title: test.title,
      status: result.status,
      retry: result.retry,
      retries: test.retries,
      settled,
      duration: result.duration,
    });
    if (!settled || result.status === "skipped" || result.status === "interrupted") return;
    this.finished += 1;
    if (result.status === "failed" || result.status === "timedOut") this.failed += 1;
    if (!this.stopped && shouldStopOnRatio(this, this.stop)) {
      this.stopped = true;
      write({ e: "stop", reason: "ratio", failed: this.failed, finished: this.finished, total: this.total, ratio: this.stop.ratio });
      try { process.kill(process.pid, "SIGINT"); } catch { /* best effort */ }
    }
  }

  onEnd(result) {
    write({ e: "end", status: result.status });
  }

  printsToStdio() {
    return false;
  }
}

module.exports = ProgressReporter;
