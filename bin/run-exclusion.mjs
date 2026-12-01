// Tests left out of a holdout run itself, not only out of its verdict.
//
// Tests another open issue changed, tests of known regressions and tests of specs whose issue is still open don't
// count (bin/test-owners.mjs, bin/unmerged-specs.mjs). Running them anyway costs their timeouts and, in a regression
// run, used up the --max-failures budget on failures that were dropped afterwards. So their IDs go into Playwright's
// --grep-invert (HOLDOUT_GREP_INVERT in compose.yaml), next to the @prod tag that was always left out. Playwright takes
// a single --grep-invert, so it is one pattern. The post-filter after the run stays as a safety net.

// The pattern compose.yaml uses when nothing else is left out
export const BASE_GREP_INVERT = "@prod";

// More IDs than this and the run doesn't exclude them (they still run and are dropped from the verdict afterwards)
export const MAX_EXCLUDED_IDS = 2000;

const byId = (a, b) => a.localeCompare(b, "en", { numeric: true });
const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// A Playwright --grep-invert pattern leaving out these IDs (test titles start with "<ID> ") and the base pattern.
// Playwright matches it against "<project> <file> <describe> <title> <tags>", so the ID follows the start or a space,
// like idGrep. No IDs: the base pattern as it is
export function excludeGrep(ids, { base = BASE_GREP_INVERT } = {}) {
  const list = [...new Set([...(ids ?? [])].map(String).map((id) => id.trim()).filter(Boolean))].sort(byId);
  if (!list.length) return base;
  const idPart = `(^| )(${list.map(escapeRegex).join("|")}) `;
  return base ? `${base}|${idPart}` : idPart;
}

// What a run leaves out. excluded: Map/Set/array of IDs. Returns
//   env:      { HOLDOUT_GREP_INVERT } for the holdout container, or {} when nothing is left out
//   ids:      the IDs left out of the run (sorted); [] when none, or when there were too many (overflow)
//   overflow: true when there were more than max IDs; they then run and only the post-filter drops them
export function runExclusion(excluded, { max = MAX_EXCLUDED_IDS, base = BASE_GREP_INVERT } = {}) {
  const raw = excluded instanceof Map ? [...excluded.keys()] : [...(excluded ?? [])];
  const ids = [...new Set(raw.map(String).filter(Boolean))].sort(byId);
  if (!ids.length) return { env: {}, ids: [], overflow: false };
  if (ids.length > max) return { env: {}, ids: [], overflow: true, count: ids.length };
  return { env: { HOLDOUT_GREP_INVERT: excludeGrep(ids, { base }) }, ids, overflow: false };
}

// The log line for a run's exclusion, or "" when nothing was left out
export function exclusionLine(exclusion) {
  if (exclusion.overflow) {
    return `${exclusion.count} test(s) to leave out is more than ${MAX_EXCLUDED_IDS}: they run, and are dropped from the results afterwards`;
  }
  if (!exclusion.ids.length) return "";
  return `excluded ${exclusion.ids.length} test(s) from the run (owned by open issues / known regressions / unimplemented specs)`;
}
