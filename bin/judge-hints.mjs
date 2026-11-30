// The judge's hints for the implementer: one behaviour-level hint per ID it judged "implementation" (what the user
// does, what happened with numbers, what the spec requires, where to look). The implementer never sees the tests, so
// before a hint is passed on, sentences that look like test code are dropped (scrubHint).
//
// The hints are kept per issue in a ledger (state/judge-hints/<app>-issue-<n>.json) so that:
// - every fix prompt carries the latest hint of each ID that is still failing, not only the one right after a judge call
// - `resume` starts with them too
// - a later judge call sees the earlier hints for the same ID and must be more specific
// Pure functions; blindforge.mjs reads and writes the file.

// Things that only come from test code: Playwright calls, assertions, locator strings, test file names
const LEAKS = [
  /\bgetBy[A-Z]\w*/,
  /\blocator\s*\(/,
  /\bpage\.[a-zA-Z]/,
  /\bexpect\s*\(/,
  /\.(?:spec|test)\.[cm]?[jt]sx?\b/,
  /\bto(?:Have|Be|Equal|Contain|Match)[A-Z]?\w*\s*\(/,
  /\bdata-testid\b/,
  /\/holdout\//,
  /\btests\/helpers\b/,
];

export const leaks = (sentence) => LEAKS.some((re) => re.test(sentence));

// Split into sentences (and lines), keeping the text of each as it was
const sentences = (text) => String(text ?? "").split(/(?<=[.!?。])\s+|\n+/).map((s) => s.trim()).filter(Boolean);

// Drop the sentences of a hint that look like test details. Returns { text, dropped: [sentence] }
export function scrubHint(text) {
  const kept = [], dropped = [];
  for (const s of sentences(text)) (leaks(s) ? dropped : kept).push(s);
  return { text: kept.join(" "), dropped };
}

// The ledger: { version: 1, ids: { <id>: [{ hint, attempt, run }] } }, oldest first
export const emptyLedger = () => ({ version: 1, ids: {} });

export function parseHintLedger(text) {
  try {
    const data = JSON.parse(text);
    if (data?.version !== 1 || !data.ids || typeof data.ids !== "object") return emptyLedger();
    const ids = {};
    for (const [id, entries] of Object.entries(data.ids)) {
      if (!Array.isArray(entries)) continue;
      const ok = entries.filter((e) => typeof e?.hint === "string" && e.hint.trim());
      if (ok.length) ids[id] = ok;
    }
    return { version: 1, ids };
  } catch {
    return emptyLedger(); // none yet, or unreadable
  }
}

export const serializeHintLedger = (ledger) => JSON.stringify(ledger, null, 2);

// Add the judge's implementation findings ([{ id, toImplementer }]) to the ledger, scrubbed.
// Returns { ledger, dropped: [{ id, sentence }] }; a hint left empty by scrubbing isn't recorded
export function recordHints(ledger, impls, { attempt, run } = {}) {
  const ids = { ...ledger.ids };
  const dropped = [];
  for (const x of impls) {
    const { text, dropped: d } = scrubHint(x.toImplementer);
    for (const sentence of d) dropped.push({ id: x.id, sentence });
    if (!text) continue;
    ids[x.id] = [...(ids[x.id] ?? []), { hint: text, attempt, run }];
  }
  return { ledger: { version: 1, ids }, dropped };
}

// The latest hint of each of these IDs that has one: [{ id, hint }], in the order of ids
export function latestHints(ledger, ids) {
  return [...new Set(ids)]
    .filter((id) => ledger.ids[id]?.length)
    .map((id) => ({ id, hint: ledger.ids[id].at(-1).hint }));
}

// The IDs still failing the holdout: those of the latest attempt that ran it (an attempt that failed the gates didn't)
export function stillFailing(history) {
  const last = [...history].reverse().find((h) => h.gates);
  return (last?.ids ?? []).filter((id) => id !== "HARNESS");
}

// The {{hints}} block of fix.md
export function renderHints(hints) {
  if (hints.length === 0) return "";
  return [
    "",
    "A review against the spec found these requirements still unmet. Each one says what a user does, what happens now, what the spec requires, and where to look:",
    "",
    ...hints.map((h) => `- **${h.id}**: ${h.hint}`),
    "",
  ].join("\n");
}

// The {{priorHints}} block of judge.md: the hints already given for these IDs (in this run or an earlier one).
// Up to the last `max` per ID
export function priorHintsNote(ledger, ids, { max = 3 } = {}) {
  const lines = [];
  for (const id of [...new Set(ids)]) {
    const entries = (ledger.ids[id] ?? []).slice(-max);
    if (entries.length === 0) continue;
    lines.push(`- **${id}**`);
    for (const e of entries) {
      const when = [Number.isInteger(e.attempt) ? `attempt ${e.attempt}` : null, e.run ? `run ${e.run}` : null].filter(Boolean).join(", ");
      lines.push(`  - ${when ? `(${when}) ` : ""}${e.hint}`);
    }
  }
  if (lines.length === 0) return "";
  return [
    "## Hints already given for these IDs",
    "",
    "These IDs were judged `implementation` before, and the implementer got these hints, but the tests still fail:",
    "",
    ...lines,
    "",
    "If you judge one of them `implementation` again, your hint must be **more specific** than the earlier ones: narrower steps, the exact observed numbers of this failure, a narrower place to look. Say in one sentence what the earlier attempts apparently didn't address (e.g. \"the previous fix changed the button's style, but the page still jumps when the field gets focus\").",
  ].join("\n");
}

// How many times each ID was judged "implementation", from the ledger (every such verdict whose hint survived
// scrubbing is one entry, in this run or an earlier run of the issue that `resume` carried over): { <id>: n }
export function implementationCounts(ledger) {
  return Object.fromEntries(Object.entries(ledger?.ids ?? {}).map(([id, entries]) => [id, entries.length]));
}

// The {{escalation}} block of judge.md, for the IDs escalatedIds (bin/judge-trigger.mjs) returned: [{ id, times }]
export function escalationNote(escalated) {
  if (escalated.length === 0) return "";
  return [
    "## Escalation: suspect the test procedure first",
    "",
    "These IDs were already judged `implementation`, the implementer got a hint each time and could not fix them, and they still fail:",
    "",
    ...escalated.map((e) => `- **${e.id}**: judged \`implementation\` ${e.times} time${e.times === 1 ? "" : "s"} already`),
    "",
    "More detailed hints have not helped. Before you blame the implementation again, seriously consider that the **test's procedure** is what's wrong:",
    "",
    "1. Re-derive the test's procedure step by step against the spec text. For every action and every assertion, write down what the spec says the user does, what the test actually does, and where the page and the target element are at that moment (inside or outside the viewport, visible or hidden).",
    "2. Check it for these common UI-test faults:",
    "   - **Acting on an element that is outside the viewport or hidden.** Playwright scrolls an element into view before acting on it (click, fill, check, hover, …), so a position or scroll value measured across such an action includes that auto-scroll. A failure like \"the page jumps by about N px\" is often this, not the app.",
    "   - **Scroll steps that only handle one direction**, e.g. scrolling back only when the target is below a sticky bar, never when it is above the viewport.",
    "   - **Measuring before layout or scrolling has settled** (smooth scrolling, transitions, fonts, images, content that loads or re-renders later).",
    "   - **Frozen or fake clocks** that stop the timers, debounces or animations the behaviour depends on.",
    "   - **Viewport or size assumptions**: the test's viewport, device or content length is not what its steps assume.",
    "   - **Reading the spec's steps more strictly or more loosely than written**, or adding steps the spec doesn't state.",
    "   - **Relying on incidental DOM structure or exact text nodes** that the spec doesn't define.",
    "   - **Asserting an intermediate state** instead of the state the spec describes.",
    "3. Then decide. If the procedure is at fault, the verdict is `test`, with `toWriter` as usual. If you still judge `implementation`, add `\"whyTestIsRight\"` to that ID in verdict.json: one sentence on why the test's procedure is correct (e.g. \"the field is inside the viewport before the tap, so none of the test's own actions scroll the page\").",
  ].join("\n");
}
