// When a regression run should stop early because most of its tests fail (regressMaxFailureRatio).
// Used by progress-reporter.cjs inside the holdout container, and by blindforge's tests. Pure; CommonJS so the
// reporter can require it from the read-only /reporter mount.

// Settings from the environment blindforge passes to the holdout container (empty = off)
function ratioSettings(env) {
  const ratio = Number(env.BLINDFORGE_STOP_RATIO);
  const minTests = Number(env.BLINDFORGE_STOP_MIN_TESTS);
  if (!(ratio > 0 && ratio < 1)) return null;
  return { ratio, minTests: Number.isInteger(minTests) && minTests > 0 ? minTests : 1 };
}

// finished: settled tests that ran (passed, flaky or failed after their last retry; skipped ones don't count).
// failed: those of them that failed or timed out. Stop once at least minTests finished and more than ratio of them failed
function shouldStopOnRatio({ finished, failed }, settings) {
  if (!settings) return false;
  return finished >= settings.minTests && finished > 0 && failed / finished > settings.ratio;
}

module.exports = { ratioSettings, shouldStopOnRatio };
