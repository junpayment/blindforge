// Decide whether a build has to be scored again after the base branch moved under it.
// Changes that can't affect the app (specs, docs, designs, Markdown) are merged in but not scored again.

export const DEFAULT_SYNC_IGNORE_PATHS = ["specs/**", "docs/**", "design/**", "**/*.md"];

// A small glob → RegExp, for repo-relative paths with `/` separators.
//   `**` any number of directories (also none), `*` anything but `/`, `?` one character but `/`.
//   A pattern without `/` matches the file name at any depth (like .gitignore): `*.md` = `**/*.md`
//   A trailing `/` means a directory: `docs/` = `docs/**`
export function globToRegExp(glob) {
  let g = String(glob).trim().replace(/^\.?\//, "");
  if (g.endsWith("/")) g += "**";
  if (!g.includes("/")) g = `**/${g}`;
  let re = "";
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === "*" && g[i + 1] === "*") {
      i++;
      if (g[i + 1] === "/") {
        i++;
        re += "(?:.*/)?"; // `**/`: zero or more directories
      } else {
        re += ".*"; // `**` at the end (or glued to a name): anything, across `/`
      }
    } else if (c === "*") {
      re += "[^/]*";
    } else if (c === "?") {
      re += "[^/]";
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${re}$`);
}

export function matchesAny(path, globs) {
  return globs.some((g) => globToRegExp(g).test(path));
}

// changed: paths that differ between the base this build was scored on and the new base.
// holdoutMoved: the hidden tests changed too (then the build is always scored again).
// Returns { rescore, reason, ignored, relevant }
export function decideRescore({ changed, ignorePaths = DEFAULT_SYNC_IGNORE_PATHS, holdoutMoved = false }) {
  const globs = ignorePaths ?? DEFAULT_SYNC_IGNORE_PATHS;
  const ignored = [];
  const relevant = [];
  for (const p of changed) (matchesAny(p, globs) ? ignored : relevant).push(p);
  if (holdoutMoved) return { rescore: true, reason: "the hidden tests changed", ignored, relevant };
  if (relevant.length > 0) return { rescore: true, reason: "app files changed", ignored, relevant };
  return { rescore: false, reason: "only ignored paths changed", ignored, relevant };
}
