// Which spec a flaky test belongs to, so the issue blindforge opens for it in the app repo can be built right away
// (`blindforge build` needs a `spec: specs/<file>.md` line in an issue that no spec names with `issue: #<n>`).

// Pull the IDs out of the acceptance criteria table.
// IDs in a section whose ### heading says "gates" (or ゲート) are checked by the gates (lint / tests), not by the acceptance tests (holdout).
// The holdout only checks from the outside via a browser and HTTP, so it can't check things like code conventions
export function acceptanceIds(specText) {
  const section = specText.split(/^## /m).find((sec) => sec.startsWith("受け入れ条件") || /^acceptance criteria/i.test(sec)) ?? "";
  const holdoutIds = [];
  const gateIds = [];
  for (const part of section.split(/^### /m)) {
    const isGate = /ゲート|\bgates?\b/i.test(part.split("\n")[0]);
    for (const m of part.matchAll(/^\|\s*([A-Z]+\d+)\s*\|/gm)) (isGate ? gateIds : holdoutIds).push(m[1]);
  }
  return { holdoutIds, gateIds };
}

// Acceptance criterion IDs in a test title (`X3〜X5/X1: …`, `X12: …`, `X1000 …`), the same shape as the spec table's
// ID column. The file path in front of the title (`e2e/a.spec.ts › …`) is left out
export function titleIds(title, file) {
  const text = file && title.startsWith(file) ? title.slice(file.length) : title;
  return [...new Set([...text.matchAll(/(?<![A-Za-z0-9])([A-Z]+\d+)(?![A-Za-z0-9])/g)].map((m) => m[1]))];
}

// The bare name of a test file: e2e/countdown.spec.ts → countdown
const testBase = (file) => (file ?? "").split("/").pop().replace(/\.(spec|test|e2e)\.[cm]?[jt]sx?$/, "").replace(/\.[cm]?[jt]sx?$/, "");
// The name part of a spec file: 012-countdown.md → countdown
const specBase = (file) => file.replace(/^\d+-/, "").replace(/\.md$/, "");

// The issue a commit message names: blindforge's "issue #<n>" (in the subject, or in the list of squashed commits in
// the body), or a "Closes #<n>" line. null when there is none
export function issueFromCommit(message) {
  const m = String(message ?? "").match(/\bissue #(\d+)\b/) ?? String(message ?? "").match(/\b(?:closes|fixes|resolves) #(\d+)\b/i);
  return m ? Number(m[1]) : null;
}

// specs: [{ file: "012-x.md", text }]. addedBy: the issue whose build added the test file (from the commit that added
// it), if known. Returns { file: "specs/012-x.md" | null, why }
//   1. The IDs in the title that some spec defines, when they all point to one spec
//   2. Otherwise, the one spec whose name matches the test file's name
//   3. Otherwise, the spec of the issue that added the test file (its `issue: #<n>` line): what a person looking at the
//      file's history would find. An app test without IDs and with a name of its own had no spec before
export function guessSpec({ title = "", file, addedBy = null }, specs) {
  const owners = new Map();
  for (const s of specs) {
    const { holdoutIds, gateIds } = acceptanceIds(s.text);
    for (const id of [...holdoutIds, ...gateIds]) owners.set(id, [...(owners.get(id) ?? []), s.file]);
  }
  const ids = titleIds(title, file).filter((id) => owners.has(id));
  const byId = [...new Set(ids.flatMap((id) => owners.get(id)))];
  if (byId.length === 1) return { file: `specs/${byId[0]}`, why: `defines ${ids.join(", ")}` };
  const base = testBase(file);
  const byName = base ? specs.filter((s) => specBase(s.file) === base).map((s) => s.file) : [];
  if (byName.length === 1) return { file: `specs/${byName[0]}`, why: `named like ${file}` };
  if (byId.length === 0 && Number.isInteger(addedBy)) {
    const byIssue = specs.filter((sp) => new RegExp(`^\\s*issue:\\s*#${addedBy}\\b`, "m").test(sp.text)).map((sp) => sp.file);
    if (byIssue.length === 1) return { file: `specs/${byIssue[0]}`, why: `the spec of #${addedBy}, whose build added ${file}` };
  }
  const why = byId.length > 1 ? `${ids.join(", ")} are in more than one spec (${byId.join(", ")})` : "no spec defines an ID in the title or matches the file name";
  return { file: null, why };
}

// The issue body with the spec line on top, or a note asking a human to add one
export function withSpecLine(body, guess) {
  if (/^spec:\s*`?specs\//m.test(body)) return body;
  if (guess.file) return `spec: ${guess.file}\n\n${body}`;
  return `${body}\n\nblindforge could not tell which spec this test belongs to (${guess.why}). Add a \`spec: specs/<file>.md\` line at the top so \`blindforge build\` can take this issue.`;
}

// The first failure of a test in a Playwright JSON report entry (its results), for the flaky issue: the error message's
// first lines, without colour codes, at most maxLines lines and maxChars characters. "" when no result failed
export function failureExcerpt(results, { maxLines = 12, maxChars = 1500 } = {}) {
  const failed = (results ?? []).find((r) => r && r.status !== "passed" && r.status !== "skipped" && (r.error || r.errors?.length));
  if (!failed) return "";
  const err = failed.error ?? failed.errors[0];
  const text = String(err?.message ?? err?.value ?? "").replace(/\x1b\[[0-9;]*m/g, "").trim();
  if (!text) return "";
  const lines = text.split("\n").slice(0, maxLines).join("\n");
  return lines.length > maxChars ? `${lines.slice(0, maxChars)}…` : lines;
}
