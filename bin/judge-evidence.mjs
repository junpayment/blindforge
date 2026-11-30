// What Playwright saved about each failing test, for the judge: the error context (the page snapshot at the failure)
// and screenshots. The holdout writes them under /out/test-results (--output in compose.yaml), and blindforge copies
// those of the IDs being judged into the judge's own /out, at the same path. They show, for example, whether the
// element a test acted on was in view. Pure functions; blindforge.mjs copies the files.

export const OUTPUT_PREFIX = "/out/test-results/";

// Only small, readable things: traces and videos are left out
const useful = (a) => a.name === "error-context" || /^image\//.test(a.contentType ?? "");

// report: the parsed Playwright JSON report. Returns [{ id, name, path }] for the failed results of these IDs whose
// files are under OUTPUT_PREFIX (path relative to it), at most `max` per ID
export function failureAttachments(report, ids, { max = 4 } = {}) {
  const want = new Set(ids);
  const out = [];
  const perId = new Map();
  const walk = (suite) => {
    for (const spec of suite.specs ?? []) {
      const id = String(spec.title ?? "").split(/\s+/)[0];
      if (!want.has(id)) continue;
      for (const t of spec.tests ?? []) {
        for (const r of t.results ?? []) {
          if (r.status === "passed" || r.status === "skipped") continue;
          for (const a of r.attachments ?? []) {
            if (typeof a.path !== "string" || !a.path.startsWith(OUTPUT_PREFIX) || !useful(a)) continue;
            const rel = a.path.slice(OUTPUT_PREFIX.length);
            if (!rel || rel.split("/").includes("..")) continue;
            const n = perId.get(id) ?? 0;
            if (n >= max) continue;
            perId.set(id, n + 1);
            out.push({ id, name: a.name, path: rel });
          }
        }
      }
    }
    for (const child of suite.suites ?? []) walk(child);
  };
  for (const suite of report?.suites ?? []) walk(suite);
  return out;
}

// The {{attachments}} block of judge.md, for the attachments that were copied
export function attachmentsNote(attachments) {
  if (attachments.length === 0) return "";
  return [
    "## What Playwright saved at the failure",
    "",
    "Read these too (read-only). An error context holds the page snapshot at the moment the test failed: use it to check where the page was and whether the element the test acted on was in view.",
    "",
    ...attachments.map((a) => `- ${a.id} (${a.name}): \`${OUTPUT_PREFIX}${a.path}\``),
  ].join("\n");
}
