// Static checks on the holdout repo before blindforge merges one of its own holdout PRs (new tests, judge fixes, repairs,
// spec updates, regress triage fixes). The holdout repo usually has no CI, so a type error merged there breaks the whole
// spec file for every later run. The checks are the holdout's own: `npx tsc --noEmit -p .` when it has a tsconfig.json
// (and TypeScript installed), and its `lint` npm script when it has one (`holdoutChecks` in the app config overrides).
//
// One way this happens: the put-back step (restoreTests) puts another open issue's test back to the base branch's
// version, but the branch changed the file's imports, so the restored test uses a name that's no longer imported.
// unionImports fixes that case without the writer: the base's imports (and one-line top-level declarations) that the
// file still uses come back, merged with the branch's.
//
// Everything that runs a command or the AI is passed in, so the decision flow is tested with stubs.

// ---- Which checks ----

// The checks to run in the holdout clone: the app's `holdoutChecks` setting, else what the holdout has.
// setting: undefined / null / "auto" = detect; an array of shell commands (`[]` = none).
// holdout: { hasTsconfig, pkg } (pkg: the parsed package.json, or null)
export function holdoutCheckCommands(setting, { hasTsconfig = false, pkg = null } = {}) {
  if (Array.isArray(setting)) return setting.map((c) => String(c).trim()).filter(Boolean);
  if (setting !== undefined && setting !== null && setting !== "auto") {
    throw new Error(`holdoutChecks must be a list of commands or "auto" (got ${JSON.stringify(setting)})`);
  }
  // Without a package.json nothing is installed, so there is nothing to run the checks with
  if (!pkg || typeof pkg !== "object") return [];
  const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
  const lint = typeof pkg.scripts?.lint === "string" ? pkg.scripts.lint : null;
  const out = [];
  // A lint script that already runs tsc covers the type-check; don't run it twice
  if (hasTsconfig && deps.typescript && !(lint && /\btsc\b/.test(lint))) out.push("npx tsc --noEmit -p .");
  if (lint) out.push("npm run lint");
  return out;
}

const shQuote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

// One shell script: install, then every check (all of them run, so the output shows every problem), failing if any did
export function checkScript(commands, { install = "npm ci --silent" } = {}) {
  const lines = [`${install} || exit 1`, "fail=0"];
  for (const c of commands) lines.push(`echo ${shQuote(`$ ${c}`)}`, `${c} || fail=1`);
  lines.push('exit "$fail"');
  return lines.join("\n");
}

// Whether a check's output has errors about names (undeclared, not exported, not found): what a put-back leaves behind
export const identifierErrors = (output) =>
  /error TS(?:2304|2305|2552|2724|2614|2307|18004)\b|Cannot find name '|has no exported member|is not defined\b.*no-undef/i.test(String(output ?? ""));

// The first error-looking lines of a check's output, for the log
export function firstLines(output, n = 3) {
  const lines = String(output ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
  const errors = lines.filter((l) => /error|✖|cannot|not /i.test(l) && !/^\$ /.test(l));
  return (errors.length ? errors : lines).slice(0, n).join(" | ").slice(0, 600) || "(no output)";
}

// ---- The decision flow ----

// run(): { ok, output } of the checks. fixImports(): the automatic import fix after a put-back (true if it changed a file),
// or null when there was no put-back. repair(output): one round of the test writer (false if it changed nothing).
// Returns { ok, via: "clean" | "imports" | "writer", output }. When still failing, logs
// `holdout: static checks failed, not merging: <first lines>`: the caller doesn't merge
export function ensureHoldoutChecks({ run, fixImports = null, repair = null, log = () => {} }) {
  let res = run();
  if (res.ok) return { ok: true, via: "clean", output: res.output };
  if (fixImports && identifierErrors(res.output)) {
    if (fixImports()) {
      log("holdout: static checks fail on names after the put-back. Restored the base's imports the file still uses; checking again");
      res = run();
      if (res.ok) return { ok: true, via: "imports", output: res.output };
    }
  }
  if (repair) {
    log(`holdout: static checks failed (${firstLines(res.output, 1)}). Asking the test writer to fix that`);
    if (repair(res.output) !== false) {
      res = run();
      if (res.ok) return { ok: true, via: "writer", output: res.output };
    }
  }
  log(`holdout: static checks failed, not merging: ${firstLines(res.output)}`);
  return { ok: false, via: null, output: res.output };
}

// What the test writer is told (as the findings of the repair prompt) when the checks fail
export const staticChecksFindings = (output) => [
  "The holdout repo's static checks (type-check and lint) fail on your change, so it can't be merged. Fix every error below",
  "without disabling rules. A name that isn't found usually means an import was removed or changed while a test still uses it:",
  "import it again (or use what replaced it) rather than editing tests you were told not to touch. Then run the checks again.",
  "",
  "```",
  String(output ?? "").slice(-6000),
  "```",
].join("\n");

// ---- Import union ----

const IMPORT_RE = /^import[ \t]+(type[ \t]+)?([^;'"]*?)[ \t\n]*from[ \t]*(['"])([^'"\n]+)\3[ \t]*;?/gm;
const DECL_RE = /^(?:export[ \t]+)?(?:const|let|var)[ \t]+([A-Za-z_$][\w$]*)\b[^\n]*;[ \t]*$/gm;
// Where the tests start: top-level declarations after this aren't the file's header
const FIRST_TEST_RE = /^(?:test|it|describe)(?:\.\w+)*[ \t]*\(/m;

// The named imports of a clause: [{ imported, local, type }]; the default and namespace names
function parseClause(clause) {
  const out = { default: null, namespace: null, named: [], braces: false };
  const brace = clause.match(/\{([\s\S]*)\}/);
  if (brace) {
    out.braces = true;
    for (const part of brace[1].split(",").map((s) => s.trim()).filter(Boolean)) {
      const m = part.match(/^(type\s+)?([\w$]+)(?:\s+as\s+([\w$]+))?$/);
      if (m) out.named.push({ type: !!m[1], imported: m[2], local: m[3] ?? m[2], text: part });
    }
  }
  const rest = clause.replace(/\{[\s\S]*\}/, "").split(",").map((s) => s.trim()).filter(Boolean);
  for (const r of rest) {
    const ns = r.match(/^\*\s+as\s+([\w$]+)$/);
    if (ns) out.namespace = ns[1];
    else if (/^[\w$]+$/.test(r)) out.default = r;
  }
  return out;
}

// Every import statement with a `from` (side-effect imports change no names): { start, end, typeOnly, module, clause }
export function parseImports(text) {
  const out = [];
  for (const m of String(text).matchAll(IMPORT_RE)) {
    out.push({ start: m.index, end: m.index + m[0].length, typeOnly: !!m[1], module: m[4], quote: m[3], clause: parseClause(m[2]) });
  }
  return out;
}

const escapeRe = (s) => s.replace(/[$]/g, "\\$");

// The file without its import statements and comments, to see which names it uses
function codeWithoutImports(text, imports) {
  let code = "";
  let at = 0;
  for (const imp of imports) {
    code += text.slice(at, imp.start);
    at = imp.end;
  }
  code += text.slice(at);
  return code.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:])\/\/[^\n]*/g, "$1");
}

const uses = (code, name) => new RegExp(`(^|[^\\w$.])${escapeRe(name)}(?![\\w$])`).test(code);

// Names the file declares at the top level or imports (so adding them back would clash)
function declaredNames(text, imports) {
  const names = new Set();
  for (const imp of imports) {
    if (imp.clause.default) names.add(imp.clause.default);
    if (imp.clause.namespace) names.add(imp.clause.namespace);
    for (const n of imp.clause.named) names.add(n.local);
  }
  for (const m of String(text).matchAll(/^(?:export[ \t]+)?(?:async[ \t]+)?(?:const|let|var|function\*?|class|type|interface|enum)[ \t]+([\w$]+)/gm)) names.add(m[1]);
  return names;
}

// One-line top-level declarations above the first test (e.g. `const editButton = (page) => page.getByRole(…);`)
function headerDeclarations(text) {
  const t = String(text);
  const first = t.search(FIRST_TEST_RE);
  const header = first === -1 ? t : t.slice(0, first);
  return [...header.matchAll(DECL_RE)].map((m) => ({ name: m[1], line: m[0] }));
}

// branchText with the base's imports (and one-line header declarations) that it still uses but no longer has, merged in:
// a missing named import goes into the branch's `{ … }` import from the same module (same `import type` or not), else
// into a new import line after the branch's last import. Names the branch doesn't use aren't brought back (they'd
// trip unused-import rules). Returns { text, changed, added: [names] }
export function unionImports(baseText, branchText) {
  const base = String(baseText ?? "");
  let text = String(branchText ?? "");
  const baseImports = parseImports(base);
  const branchImports = parseImports(text);
  const code = codeWithoutImports(text, branchImports);
  const declared = declaredNames(text, branchImports);
  const wanted = (name) => !declared.has(name) && uses(code, name);

  // Per branch import statement: named specifiers to add. And new statements for what has nowhere to go
  const additions = new Map(); // branch import index -> [spec text]
  const newLines = [];
  const added = [];
  for (const imp of baseImports) {
    const missingNamed = imp.clause.named.filter((n) => wanted(n.local));
    const missingDefault = imp.clause.default && wanted(imp.clause.default) ? imp.clause.default : null;
    const missingNs = imp.clause.namespace && wanted(imp.clause.namespace) ? imp.clause.namespace : null;
    for (const n of [...missingNamed.map((x) => x.local), missingDefault, missingNs].filter(Boolean)) declared.add(n);
    const kw = `import ${imp.typeOnly ? "type " : ""}`;
    const from = `from ${imp.quote}${imp.module}${imp.quote};`;
    if (missingNamed.length) {
      const target = branchImports.findIndex((b) => b.module === imp.module && b.typeOnly === imp.typeOnly && b.clause.braces);
      if (target !== -1) additions.set(target, [...(additions.get(target) ?? []), ...missingNamed.map((n) => n.text)]);
      else newLines.push(`${kw}{ ${missingNamed.map((n) => n.text).join(", ")} } ${from}`);
      added.push(...missingNamed.map((n) => n.local));
    }
    if (missingDefault) { newLines.push(`${kw}${missingDefault} ${from}`); added.push(missingDefault); }
    if (missingNs) { newLines.push(`${kw}* as ${missingNs} ${from}`); added.push(missingNs); }
  }
  const decls = headerDeclarations(base).filter((d) => wanted(d.name));
  for (const d of decls) { declared.add(d.name); added.push(d.name); }
  if (!added.length) return { text, changed: false, added: [] };

  // Edit from the end so earlier offsets stay valid
  const byStart = [...additions.entries()].sort((a, b) => branchImports[b[0]].start - branchImports[a[0]].start);
  for (const [i, specs] of byStart) {
    const imp = branchImports[i];
    const stmt = text.slice(imp.start, imp.end);
    const close = stmt.lastIndexOf("}");
    const inside = stmt.slice(stmt.indexOf("{") + 1, close);
    const sep = inside.trim() === "" ? " " : /,\s*$/.test(inside) ? " " : ", ";
    const next = `${stmt.slice(0, close).replace(/\s*$/, "")}${sep}${specs.join(", ")} ${stmt.slice(close)}`;
    text = text.slice(0, imp.start) + next + text.slice(imp.end);
  }
  const insert = [...newLines, ...decls.map((d) => d.line)];
  if (insert.length) {
    const after = parseImports(text).pop();
    if (after) {
      text = `${text.slice(0, after.end)}\n${insert.join("\n")}${text.slice(after.end)}`;
    } else {
      text = `${insert.join("\n")}\n${text}`;
    }
  }
  return { text, changed: true, added };
}
