# blindforge

A software factory that runs on your own machine. **The AI implements features against acceptance tests it never gets to see.**

You write an issue and review a spec. blindforge has Claude draft the spec, write hidden acceptance tests (the *holdout*), and implement the feature in isolated Docker containers. The tests decide pass or fail, and on a pass blindforge merges the PR and cuts a release.

```mermaid
flowchart TD
  issue["Issue<br/>(you write it)"] -->|blindforge spec| spec["Spec PR<br/>drafted by AI"]
  spec -->|you review and merge| holdout

  subgraph build ["blindforge build"]
    holdout["holdout: AI writes acceptance tests from the spec<br/>(separate repo, never visible to the implementing AI)"]
    holdout --> impl["run: AI implements"]
    impl --> gates["gates<br/>lint / types / unit / E2E"]
    gates -->|fail| impl
    gates -->|pass| tests["app + hidden acceptance tests"]
    tests -->|"fail: only the failing IDs"| impl
  end

  tests -->|pass| pr["PR → auto-merge"]
  pr --> release["GitHub Release"]
  release --> deploy["your deploy workflow"]
```

## Why "blind"?

If the AI that writes the code can read the tests that grade it, it can make those tests pass without doing the real work. blindforge keeps them apart:

- The acceptance tests live in a **separate repository** (`holdoutRepo`). They are mounted only into the `holdout` container, never into the container where the AI works.
- The tests drive the running app **from outside**, through a browser and HTTP only (Playwright).
- When tests fail, the AI gets back **only the IDs of the failing acceptance criteria**, never the test code.

## Requirements

- macOS or Linux with Docker (Docker Desktop on macOS)
- Node.js 22+
- [`gh`](https://cli.github.com/), logged in with access to your app repo and your holdout repo
- A Claude credential: `CLAUDE_CODE_OAUTH_TOKEN` (from `claude setup-token`) or `ANTHROPIC_API_KEY`
- Optional: [`sops`](https://github.com/getsops/sops) + [`age`](https://github.com/FiloSottile/age) + [`direnv`](https://direnv.net/) to keep the credential encrypted on disk

## What your app needs

blindforge expects a **Node.js web app on GitHub** that follows a few conventions:

| Convention | Why |
|---|---|
| Specs live in `specs/NNN-*.md` (other files in `specs/` are ignored), each with a `## Acceptance criteria` (or `## 受け入れ条件`) section holding tables of `\| ID \| what to check \|` rows (IDs look like `A12`) | Each ID becomes one hidden test |
| The app listens on `0.0.0.0:8787` when started with `appCommand` | Hidden tests reach it at `http://localhost:8787` |
| A health endpoint (`healthPath`) returns 2xx once the app is up | blindforge waits for it before testing |
| Production deploys run from a GitHub Actions workflow triggered by a `deploy-*` release | blindforge never holds production credentials |
| A separate, private repo for the hidden tests, created from [`templates/holdout`](templates/holdout) (a Playwright project with `tests/`, `scenarios/` and `scripts/summarize.mjs`) | Keeps the tests out of the implementing AI's view. `summarize.mjs` reduces results to IDs and pass/fail |

The containers come with Node, pnpm and Playwright. Apps that need other runtimes or services (Python, Go, a separate database, and so on) need changes to `agent.Dockerfile` and `compose.yaml`.

## Setup

### With Claude Code (recommended)

Open Claude Code in this directory and run the setup skill:

```sh
git clone https://github.com/junpayment/blindforge
cd blindforge
claude
> /blindforge-setup
```

It checks your machine, inspects your app repository, writes `apps/<app>.yaml`, creates the hidden-test repository from [`templates/holdout`](templates/holdout), and opens a PR on your app with what it needs (`specs/`, port 8787, a health endpoint, a deploy workflow, a bug form). It asks before creating or pushing anything.

### By hand

```sh
git clone https://github.com/junpayment/blindforge
cd blindforge
npm install

# 1. Configure your app (copy the sample and edit it; apps/* except the sample is gitignored)
cp apps/sample-app.yaml apps/my-app.yaml

# 2. Create a private repo for the hidden tests from templates/holdout,
#    and add what your app repo needs (see templates/app and "What your app needs")

# 3. Provide a Claude credential, either directly…
export CLAUDE_CODE_OAUTH_TOKEN=...      # or ANTHROPIC_API_KEY=...

#    …or encrypted with sops + age, loaded by direnv (.envrc is included)
sops --age "$(age-keygen -y ~/.config/sops/age/keys.txt)" secrets.enc.env   # CLAUDE_CODE_OAUTH_TOKEN=...
direnv allow                            # also puts bin/ on your PATH
```

Start Docker before running any command.

## Usage

```sh
# A new feature
blindforge spec  my-app <issue>   # AI drafts a spec PR. Review it and merge it.
blindforge build my-app <issue>   # hidden tests → implementation → auto-merge → release

# A bug inside an existing spec (put "spec: specs/002-auth-login.md" in the issue body)
blindforge build my-app <issue>   # skips the spec step and reuses that spec's tests

# A PR left for review (it touched an exception path): read it, then
blindforge merge my-app <pr>      # merges, deploys and runs the regression check, like an auto-merge
# If you merged it on GitHub instead
blindforge deploy my-app          # creates a deploy-YYYYMMDD-N release

# Watch
blindforge status                 # live TUI (--once to print once)
blindforge stats my-app           # speed and quality numbers over the last 7 days
blindforge stats my-app --compare <commit>   # before / after a change to blindforge
blindforge stats my-app --slo --check        # check the SLOs in apps/my-app.yaml (exit 1 when one is violated)
blindforge preview my-app <PR>    # run a PR in a container at http://127.0.0.1:8787
```

| Command | What it does | Who merges |
|---|---|---|
| `spec` | Drafts a spec from the issue. If the spec PR is already open, it applies your unaddressed review comments. | You |
| `holdout` | Writes a hidden test for every acceptance-criteria ID. Then checks that every ID has a test and that the tests run against the unimplemented app. The writer reviews why each test fails (or already passes) there, and fixes the tests that fail for the wrong reason. The run against the unimplemented app uses more Playwright workers (`unimplementedCheckWorkers`), and after the review only the tests whose IDs the revision added or changed run again, keeping the earlier results for the rest (all of them run again when a shared helper, a hook or a non-test file changed). | Automatic |
| `run` | Implements the issue. It refuses to start unless every ID already has a hidden test. | Automatic. It stops for you on exception paths, zero tests, or after `maxAttempts` failures. A run that is still improving at `maxAttempts` (fewer failing hidden tests than its best earlier attempt, only tests the judge just fixed left, or the gates passing again) gets one more attempt at a time, up to `extraAttempts` more. |
| `build` | `holdout`, then `run` | |
| `regress` | Runs every hidden test against the base branch, outside of any build. Failures go into one issue on the app repo (IDs and spec numbers only), and the judge triages them (`regressTriage`): outdated tests are fixed in the holdout, regressions become app issues, spec problems become spec PRs | Holdout fixes: automatic. Regression issues and spec PRs: you |
| `resume` | Continues from the issue's open draft PR: brings in the base branch (e.g. a corrected spec), updates the tests if the spec changed, re-scores the existing implementation, and keeps fixing. If the code, the hidden tests, the test selection and the spec are all exactly as they were at the issue's last score (e.g. resuming right after "Finished without passing"), that score is reused instead of running the gates and the holdout again (`reuseScores`) | Same as `run` |
| `deploy` | Tags `main` and creates a GitHub Release | |

### Reviewing a spec

Before the PR opens, a second agent checks the draft against every existing spec and the code (`prompts/spec-check.md`): anything it names or relies on that a newer spec renamed, moved, removed or changed is fixed in the draft and cited, or added to its open questions. What it found is listed in the PR under "Consistency check against the existing specs". A contradiction that slips through is found only when the build's tests fail and the judge traces them to the spec, which stops the build as a draft until a corrected spec is merged and the build resumed. `specCheck: false` skips the check.

Leave comments on the spec PR (inline comments, review comments or plain comments) and run `blindforge spec` again. blindforge applies the comments, pushes to the same PR, and replies with what it changed.

### Acceptance criteria checked by gates

The hidden tests can only see the running app, so they can't check code-level rules such as "a unit test exists" or "lint passes". Put those criteria under a `###` heading containing the word `gate` (or ゲート), for example `### Code rules (checked by gates)`. Those IDs are left out of the hidden tests and handed to the implementing AI as things its gates (lint, typecheck, test, e2e) must satisfy.

### Acceptance-criteria IDs

Each ID names a hidden test, so IDs must be unique across the holdout repo. `spec` passes the AI the IDs already in use and warns on the PR when a draft reuses one.

## How it works

```mermaid
sequenceDiagram
  participant H as host (blindforge)
  participant A as agent container
  participant G as gates container
  participant P as app container
  participant T as holdout container

  H->>H: clone the app repo into a fresh workspace
  loop up to maxAttempts (+ extraAttempts while still improving)
    H->>A: the issue and spec (or what failed last time)
    Note over A: Claude implements.<br/>Sees only the workspace.
    A-->>H: changes in the workspace
    H->>H: commit
    H->>G: lint / types / unit / E2E on the committed code (read-only)
    alt gates fail
      G-->>H: failed
      Note over H: next attempt: "gates failed"
    else gates pass
      H->>P: start the committed code (cannot see the hidden tests)
      T->>P: run the hidden tests from outside (browser and HTTP only)
      T-->>H: report
      Note over H: next attempt: only the failing IDs
    end
  end
  Note over H: on pass: push → PR → auto-merge<br/>(unless an exception path was touched) → release
```

The AI never sees the hidden tests, their code, or their error messages. All it gets back is "gates failed" or the IDs of the acceptance criteria that failed.

### Isolation

| Container | Can see | Cannot see |
|---|---|---|
| `agent` | the workspace (read-write) and the Claude credential | hidden tests, GitHub credentials, your home directory |
| `gates` | the workspace (read-only) | hidden tests |
| `app` | the workspace (read-only) | hidden tests |
| `holdout` | hidden tests (read-only) and the report directory | the workspace |
| `holdout-writer` | the holdout clone and the app's `specs/` (read-only) | the app's source code |
| `judge` | the implementation, the hidden tests and the failing report, all read-only | nothing; but it only speaks in spec terms (below) |

- Only the host script pushes, opens PRs, merges and creates releases. The AI never touches GitHub.
- `gates` and `app` `git clone` the workspace, so only committed code gets tested. Nothing the AI leaves behind in its environment is carried over.
- After every AI commit, `.github/` is reset to its original state, so AI-written workflows can never read your deploy secrets.
- Changes to `exceptions` paths, and line deletions in `contractDeletionPaths`, wait for a human merge.
- This repository itself (compose file, orchestrator, exception lists) is never visible to the AI.

### The judge

A hidden test can be wrong too, and the implementing AI can't tell, because it only sees failing IDs. So **right after the first attempt that fails hidden tests**, blindforge asks a judge before the next attempt: an attempt costs far more than a judge call, and a wrong test would otherwise burn at least one more attempt. It doesn't ask early when the gates failed (no hidden test ran), when the run produced no usable report, when the tests failed only when repeated (intermittent), or when more than `judgeMaxIds` (12) tests failed at once (the implementation is usually just incomplete; a `judge: not asking …` line says so). It still asks when the same IDs fail in two attempts in a row, as it always did. `judgeAfter: 2` waits for that every time. It also asks when acceptance tests failed and the next two attempts then failed the gates: the implementer may be bending the code toward a wrong test or spec and breaking an existing check.

It asks up to `judgeMaxCalls` (3) times per run, each time about the failures of that attempt, so a wrong test found later in the run doesn't cost the rest of the attempts. Each call works in its own report directory (`judge`, `judge-2`, …) and pushes its test fix on its own holdout branch, so nothing from an earlier call is picked up again. It doesn't ask again about failures it already blamed on the implementation until they still fail `max(2, judgeAfter)` attempts after that answer (the hints get their chance first), nor twice about the same failures after the gates broke. It also asks after the last attempt: a test verdict there fixes the tests and re-scores (which can still pass), and a spec verdict opens the spec PR; only an implementation-only answer there is unused, and that can't be known before asking. `judgeMaxCalls: 1` is the old once per run.

It's the only role that sees both the implementation and the tests, and it decides per ID against the spec:

| Verdict | What happens next |
|---|---|
| **test**: the spec is clear and the test doesn't check what it says | The test writer gets only how the test differs from the spec (never how the implementation behaves), fixes the tests, and the fix is merged into the holdout repo. The same implementation is re-scored without spending an attempt |
| **implementation**: the spec is clear and the code doesn't do it | The judge writes a behaviour-level hint per ID: what the user does, what happened (with the numbers from the failure, e.g. "the page jumps by about 900 px"), the spec's criterion quoted, and 1–3 areas of the app to check. Never test code, selectors, helper names or thresholds that are only in the test; sentences that look like test code (`getBy…`, `locator(`, `page.…`, `expect(`, `*.spec.ts`, …) are dropped before it's passed on, with one log line. Every later fix prompt carries the latest hint of each ID still failing. The hints are kept in `state/judge-hints/<app>-issue-<n>.json`, so `resume` passes them on too (a new `build` starts without them), and a later judge call about the same ID sees the earlier hints and has to be more specific |
| **spec**: ambiguous, wrong, or contradicting another spec | The judge proposes a corrected spec as a PR for a human, and the implementation stops as a draft. After the spec PR is merged, `blindforge resume` brings it in, updates the tests for the changed rows, and continues |
| **unsure** | First, those IDs run against the base branch (this branch's merge base: the app without this change), twice without retries, like the holdout writer's check against the unimplemented app. One that **passes on base both times** was broken by this change, which a human would see at once: it becomes `implementation`, with a hint that says so ("This passes on the base branch and fails with this change, so the change broke it"), the spec's ID and the first line of the failure (through the same scrubber, so a raw assertion message is dropped); it goes into the hints file and the build carries on (`judge: unsure → implementation for A1 (passes on base, fails with this change)`). One that **passes once and fails once** on base is intermittent on its own: it goes into the flaky ledger, and the build doesn't stop for it. One that **also fails on base** (or has no result there) stays unsure (`judge: A1 also fails on base: still unsure`). If any are still unsure, it stops as a draft with the judge's question for a human. `unsureBaseCheck: false` skips the base run |

If a test fix breaks tests that passed before it, those go straight back to the test writer with their errors, since the implementer could never fix them. If they still fail after the repair, the writer gets another round with the new results, up to `judgeRepairRounds` (2) repairs, before the run moves on to the next attempt.

When an ID it already judged `implementation` `judgeEscalateAfter` (2) times (counted in the hints file, so across `resume`) still fails, the judge is told so and must first re-derive the test's procedure step by step against the spec, against a checklist of common UI-test faults (acting on an element outside the viewport, where Playwright's auto-scroll pollutes position and scroll measurements; one-directional scroll steps; measuring before things settle; fake clocks; viewport assumptions; incidental DOM; intermediate states); answering `implementation` again then needs a one-sentence `whyTestIsRight`, which is logged. The judge also gets Playwright's error context (the page snapshot at the failure) and screenshots of the failing tests, which the holdout now keeps in the attempt's `test-results/`.

Before blindforge merges its own PR into the holdout repo (new tests, a test fix, a spec update), it merges the holdout's base branch into the PR branch; if someone changed the same tests meanwhile, the AI resolves the conflict in the test writer's container (keeping both sides, and where both changed the same row, the side that matches the current spec, else the PR's newer fix), lint runs again, and the PR is merged — or, if it can't be resolved, the run stops with an error naming the conflicted files.

The holdout repo has no CI, so blindforge checks every holdout PR it is about to merge (new tests, judge fixes, repairs, spec updates, regress triage fixes) itself, after the base branch is merged in and other issues' tests are put back: the holdout's own static checks run in the test writer's container (same npm cache as its lint): `npx tsc --noEmit -p .` when it has a `tsconfig.json` and TypeScript installed (skipped when its `lint` script already runs `tsc`), and `npm run lint` when it has that script (`holdoutChecks` overrides). If they fail with undefined names right after a put-back (a restored test still uses an import the change removed), the base branch's imports and one-line declarations above the first test that the file still uses are merged back into its imports first (named imports from the same module are united), and the checks run again. Still failing: the test writer gets one round with the output (the repair prompt), and the checks run again. If they still fail, nothing is merged (`holdout: static checks failed, not merging: <first lines>`): a fix is treated as one that didn't merge, the holdout clone goes back to where it was before it, and `blindforge holdout` stops without pushing.

The writer still never sees the implementation, and the implementer still never sees the tests.

### What a build runs

A build doesn't run all the hidden tests. It runs **this spec's tests plus the golden path**: tests tagged `@golden` (put `@golden` in the test title), a handful of core journeys such as signing in and the main flow. That keeps scoring fast, and an unrelated flaky test can't block the build. Set `holdoutScope: all` to run everything instead.

It also runs the tests of other specs whose IDs the spec mentions (`scoreReferenced`, on by default; the same tests `regressAfterMerge: "affected"` adds), so when a spec changes a criterion of an earlier spec, the earlier test meets it before the merge: the holdout writer updates such tests when it writes the new spec's tests, and the judge marks one it missed as an outdated test (`test`) instead of leaving it to fail in the regression after the merge.

A spec can also make earlier tests outdated without naming them: cards that now start collapsed, a region that is removed, a list with two more items. So the holdout writer (on the first write and on a spec update) lists every element, text, role/name, count, URL or default state the spec removes, renames, moves, hides by default or recounts, searches the whole suite (tests and helpers) for tests that depend on the old behaviour, updates them to the new behaviour, and lists their IDs in `.blindforge-updated-tests` at the root of the holdout clone (never committed). Those IDs, and every test whose code the issue's holdout changes, are recorded as the issue's in the test owners ledger (below), and a build scores the tests recorded for its own issue along with its spec's tests, so an outdated test meets the new behaviour before the merge instead of in the next full regression. After the merge, an `"affected"` regression run includes them too.

As a safety net, `preMergeFullRegress: true` runs every hidden test against the build's branch once the scored tests pass, before the merge (tests other open issues changed and tests of specs whose issue is open don't count). A failure goes back into the build like any failing test: the judge marks a test the spec made outdated as `test` (fixed for this issue, then scored with it) and a real breakage as `implementation` (a hint for the next attempt). It costs one full run per passing score, so it is off by default.

Breakage elsewhere is caught by `blindforge regress <app>`, which runs every test against the base branch. Run it after merges or on a schedule (cron, launchd, a CI job), or set `regressAfterMerge: true` to run it automatically after every auto-merge. A failing regression doesn't change the build's result; it opens (or comments on) one issue on the app repo. Tests of a spec whose issue (`issue: #<n>`) is still open, such as a build in progress whose tests are already in the holdout, are left out of the run, the verdict, the issue and the flaky ledger, and the run says how many it left out (`regressSkipUnmerged: false` runs and counts them).

#### Tests another open issue changed

A build merges its holdout changes at once (new tests, older tests its spec changes, the judge's fixes, repairs, spec updates), long before its implementation merges. So with builds running side by side, a test that issue #7 just changed already expects #7's behavior while #9 is being scored on it (a referenced ID or `@golden`). Each time blindforge merges a holdout change for an issue, it records the IDs whose test code changed in `state/<app>.test-owners.json` (`{ "A12": { "issue": 7, "at": "…" } }`). When a second open issue changes the same test (or a helper it calls), it becomes the owner and the first stays in `others` (`{ "issue": 9, "others": [7] }`): the test then expects both changes, so it waits for both, and every build but neither of the two can count it until one of them closes (an issue's own spec's tests are always counted in its own build). While #7 is open:

- other builds and every regression run leave those tests out of the run, the verdict, the judge and the flaky ledger, and log `skipping 2 test(s) owned by open #7: A1, A2`. #7's own build counts them as usual
- the test writer and the judge working for another issue are told not to modify them, and if the writer changes one anyway, its test is put back to the base branch's version (with a warning in the log) before the holdout PR is opened, so builds can't ping-pong a shared test

Once #7 is closed (its build merged), its entries stop excluding anything and are pruned. Open issues are read with one `gh issue list` per few minutes; if that fails, nothing is skipped. IDs come from the test titles: a test's code runs from its `test("<ID> …"` to the next top-level statement (another test, a hook, or a helper declared between two tests). A change to a named helper (a top-level `function name(` or `const name = (…) =>`, above the first test, between tests, or in a shared file under `tests/` such as `tests/helpers/`) is attributed to every test that calls it, directly, through other helpers, or from a hook such as `beforeEach` (then every test in that file), and logged as `test owners: helper(s) changed: openList, expandCard → 12 calling test(s) attributed to #7` (with a warning above 300). A helper declared in a spec file and not exported is looked for only in that file; an exported one, or one in a file without tests, in every file under `tests/`, by name. Callers another open issue owns keep their owner. It is a text heuristic: a method call (`page.name(`), a helper passed by reference, and other shared code (constants, fixtures, page-object classes, imports) are attributed to no ID, so they are neither recorded nor protected unless the writer lists the IDs they affect in `.blindforge-updated-tests`. `testOwners: false` turns all of this off.

**Known regressions.** A regression the triage filed keeps failing in every later regression run until it's fixed, so it would eat the early-stop budget (`regressMaxFailures`) and send the judge the same known bug again. So the open `regression on <base>: …` issues with blindforge's marker are read too (one `gh issue list` per few minutes), and their IDs are recorded in the ledger as each issue's: every line of the body or a comment with `ID`/`IDs` and a colon counts (`IDs: A1, A2`, or one a person adds such as `追加の対象 ID: X1, X2`). An ID another open issue already owns keeps its owner. Regression runs then skip them (`skipping 2 test(s) of known regression #12: A1, A2`), `blindforge build 12` scores them, and once #12 closes they're pruned like any other entry. A regression issue the triage files (or comments on) is recorded at once.

**Left out of the run, not only the verdict.** Every test above that doesn't count (another open issue's, a known regression's, a spec whose issue is still open) is excluded from the Playwright run itself, in regression runs (full and affected), a build's scoring and the pre-merge full run. Running them would only spend their timeouts and, in a regression run, use up `regressMaxFailures` on failures that are dropped anyway. Their IDs go into the run's single `--grep-invert` together with `@prod` (`@prod|(^| )(A1|A2|B12) `, matching titles that start with `<ID> `), and the run logs `regress: excluded 75 test(s) from the run (owned by open issues / known regressions / unimplemented specs)`. They count neither as failing nor as not run. The results are still filtered afterwards as a safety net, and with more than 2000 IDs to leave out the run keeps them (they run and are dropped afterwards, as before) and says so in the log.

#### Narrowing the regression after a merge

Running every test after every merge gets slow as the tests grow, and the next build waits for it. With `regressAfterMerge: "affected"` the run after a merge covers only:

- the merged spec's acceptance tests,
- tests of other specs whose IDs the merged spec mentions (for example rows it replaces or builds on; IDs that aren't holdout tests are ignored),
- tests tagged `@golden`.

Every `fullRegressEvery`-th merge (default 5) runs every test instead, unless other builds or runs of the app are at work right then: a full run loads the machine for half an hour and is slowed down by them in turn (46 minutes beside one build against 26-31 alone, on a real app), so the merge runs the affected tests and the full run stays due for an idle moment (the end of a queue, or `blindforge regress`), with a `regressAfterMerge: a full run is due, but other work … is running` line. `deferFullRegressWhenBusy: false` runs it at once as before. The merges since the last full run are counted in `state/<app>.regress-count.json`; any full run, including `blindforge regress` by hand, resets the count. Failures go into the same issue either way; an affected run says so in the issue and in the log, and a passing affected run doesn't close the issue (only a full run can show that everything passes). Set `regressWorkers` to run regression runs with more Playwright workers, and `scoreWorkers` for a build's scoring runs (the new tests' check against the unimplemented app keeps its own arguments); unset, both keep the holdout's own setting.

#### Triaging a failing regression

After a series of specs that redesign earlier ones, most failures in a full regression are tests that a later spec made outdated (its table of changes to earlier criteria), a few are test-procedure bugs, and a few are real regressions. Sorting them is the judge's job, so a failing regression run (full or affected, also the one after a merge) asks it (`regressTriage`, on by default):

1. The failing IDs, without HARNESS and the tests of unmerged issues, go to the judge in batches of at most 15, grouped by spec, against the base branch and every spec. The judge prompt gets a regress-mode section: there is no implementation in flight, `implementation` means a regression on the base branch, and it is given the changes on the base branch since the last full run that passed (`lastPassAt` in `state/<app>.regress-count.json`; the latest 15 commits when there is none) to name the change it suspects.
2. What happens per verdict:
   - `test`: the test writer fixes the tests in the holdout repo (the same path as a build's judge fix: lint, the holdout PR merged, with conflicts resolved against the holdout's base branch), one PR per batch. Then the fixed IDs run once more against the same base branch.
     The judge also names the `cause` of an outdated test (e.g. "spec 014: cards other than the current one are collapsed by default"). Since a stopped run, or one batch, shows only some of the tests a change made outdated, the writer then sweeps the whole suite (`tests/`, including `tests/helpers/`) for other tests that depend on the old behaviour, fixes them too (a shared helper once), and lists them in `.blindforge-updated-tests`. Those run in the re-run as well (`regress triage: swept N more test(s) for the same causes: …`) and get a `swept` row in the triage table; tests owned by another open issue are left alone. A build's judge fix sweeps the same way, and the swept tests are scored with the build.
   - `implementation`: first, those tests run once more with the fixed and unsure ones; one that passes there files nothing (the failure didn't repeat: a timing-sensitive test on an overloaded machine), since a real regression fails again. Then one issue per **cause** on the app repo. One app bug often breaks tests of many older specs, and one issue per spec would mean one build per spec for the same fix. So in regress mode the judge also names the bug of each `implementation` verdict (`cause`: one user-visible sentence such as "the preset list hides 2 of the presets", the same words for every ID with the same bug), and the IDs are grouped by it (compared ignoring case, quotes, spacing and a trailing period). The issue is titled `regression on main: <cause>` (cut at 90 characters), with `spec: specs/<file>.md` on its first line for the most relevant spec (the one the judge's hints and cause cite most, the newest on a tie; otherwise the one most of the IDs belong to), then `Cause:`, the IDs, the specs of the tests, the judge's behaviour-level hints (scrubbed of test details, as for the implementer) and the suspected cause. Before filing, the open regression issues (the list read for known regressions, below) are checked: the judge's prompt lists their causes (and the causes earlier batches of the same run gave) so it reuses their words, and when a cause matches an open issue's `Cause:` line (or its title, for an issue without one), or the judge names the issue in `existingIssue`, the IDs are added to it in a comment with an `IDs: …` line instead of a new issue. The log says `regress triage: regression #41 (cause: …): A1, C1, P1` or `regress triage: added IDs to existing #18 (cause: …): A2`. A verdict without a cause is filed per spec, as before (`regression on main: specs/<file>.md`). Not built automatically: build it with `blindforge build <app> <issue>` when you agree.
   - `spec`: a spec PR with the judge's corrected spec, left for you to merge.
   - `unsure`: runs once more, together with the fixed tests. One that passes is resolved: the failure didn't repeat (timeouts while the machine was overloaded, a flaky test), which a person would rule out first (`regress triage: the unsure tests on a re-run: 1 of 2 pass (the failure didn't repeat: A1)`). One that fails again, an `unsure` made by the guard below, or no verdict at all is left in the regress issue with the judge's question.
   - **Specs merged but not implemented yet.** A spec PR merges before its build, so the base branch can hold specs whose issue (`issue: #<n>`) is still open. Their own tests are already skipped, and the judge's prompt lists them as not in effect yet: it judges the app against the behaviour before them, and their tables of changes to earlier criteria don't apply. As a guard, a `test` verdict whose `cause` cites such a spec (`spec 014`, `specs/014-….md`), or an `implementation` verdict whose suspect or hint cites one, is dropped before anything acts on it: it becomes `unsure` (`regress triage: ignored verdict(s) based on unimplemented spec 014 (issue #45 open): A1, C2`), so no older test is rewritten or swept to behaviour the app doesn't have, and no "regression" issue is filed for it. The test writer is told the same. Tests an earlier triage fix already changed to such a spec's behaviour (its merged holdout PR's findings or `Causes:` line cite the spec) are recorded in the test-owners ledger as that issue's, so regression runs skip them until it merges and its build scores them.
3. The regress issue's body gets a triage table (ID, spec, verdict, outcome: the regression issue, the spec PR, whether the fixed test passes now). Test details never go into the app repo. When every failure was an outdated test that passes after the fix, or didn't repeat on the re-run, a full run closes the issue and exits 0.

More than `regressTriageMaxIds` failures (default 60) are not triaged: something bigger broke, and the issue says so. A run that was stopped early on purpose (by `regressMaxFailures` or `regressMaxFailureRatio`, below) is the exception: it is triaged whatever its count, because the stop already bounds what it saw (tests already running when it stops still finish, so it can end a few failures over the limit) and the point of stopping is to triage those failures. A run that ran to the end, or hit its time limit, keeps the cap. The judge and the test writer take no heavy slot; the re-run of the fixed tests takes one, like any holdout run. `regressTriage: false` keeps only the regress issue.

#### Stopping a regression run early

When a change breaks most of the app, most tests fail, many of them only after waiting for their timeouts, so a full run could take hours, hit its time limit, and then be too big to triage anyway. So a regression run (`blindforge regress`, the run at the end of a queue, the full or affected run after a merge) stops early:

- **After `regressMaxFailures` failed tests.** Passed to Playwright as `--max-failures`. A test counts once its last retry has failed; a test that timed out counts as failed. Unset, it is `regressTriageMaxIds` (60 by default) minus the number of workers, at least 1: the workers are `regressWorkers` when it is a plain number, otherwise 5 (a percentage or the holdout's own setting can't be known up front). Tests already running when the limit is hit still finish, so a run usually ends a few failures over the limit; this keeps it under the triage's cap (and a stopped run is triaged even if it ends over it). With `regressTriageMaxIds: 0` (no limit) it is unset too. `regressMaxFailures: 0` turns it off.
- **When most of the finished tests fail.** Once at least `regressMinTestsBeforeRatio` tests (default 50) have finished and more than `regressMaxFailureRatio` of them (default 0.5) failed, the progress reporter (the one `blindforge status` reads) stops Playwright the way Ctrl+C does. On a large suite this comes well before the absolute count. `regressMaxFailureRatio: 0` turns it off.

Either way Playwright still writes its report, and blindforge logs `regress: stopped early after N failures (M of T tests not run): something big broke`. The run counts as failed (never as a pass, even with no failures), the regress issue says it was stopped early and how many tests did not run, and the failures it did see are triaged as usual. Tests that did not run (never started, or interrupted by the stop) are not failures: they are left out of the failing list, the issue's list and the triage, and only counted. The same goes for a run that hit its time limit (`regress: hit its time limit after N failures (M of T tests not run)`). While tests did not run, a triage that fixes every failure doesn't close the issue: run `blindforge regress` again. Builds (scoring, the pre-merge full run) and the triage's re-run never stop early.

### Flaky tests

- **Lint and type-check**: the holdout repo's `npm run lint` (in [`templates/holdout`](templates/holdout)) runs ESLint rules that reject patterns that make tests flaky (fixed sleeps, reads that don't wait, `networkidle`, `force: true`), then `tsc --noEmit`, which catches mistakes such as calling a helper that only exists inside another test. The holdout agent has to pass it.
- **Repeat check**: after a build passes, this spec's tests run `repeatCheck` (3) more times without retries. A test that fails even once counts as failing, so the judge looks at it if it keeps happening. Racy code gets caught here too.
- **Gates**: when the gates fail only on existing tests in files the attempt didn't change (e2e tests, and unit tests that timed out in vitest or jest, e.g. while other builds load the machine), they run once more (`gatesRetryUnrelated`); with `gatesRerunCommand`, only the failed e2e tests run again. A unit test that failed any other way, a lint or typecheck error, or a log that can't be read counts against the attempt as before. In a pnpm workspace, a unit test's file is taken relative to the package directory in the line prefix. If the re-run passes, the attempt goes on and the tests are noted as flaky; if not, the failed tests (e2e and unit) are listed in the feedback for the next attempt. A test that failed in both runs isn't flaky (usually the attempt broke it through shared code): the feedback says so, and later attempts of the issue don't re-run the gates while it is among the failures. These tests are kept in `state/gates-real/<app>-issue-<n>.json`, so `resume` remembers them; a new `build` of the issue starts without them.
- **App tests a spec made outdated**: when a spec deliberately changes behaviour (this issue's, or one merged earlier), the app's own tests written for the old behaviour fail in the gates however right the code is. So the implementing AI is told not to change a test to make a wrong implementation pass, but to update a failing app test that contradicts the issue's spec (or a newer spec on the base branch) to the spec's behaviour, keeping its intent, never deleting or skipping one, and to cite the spec sentence that makes the old assertion wrong: one line per test in `.blindforge-updated-app-tests` at the root of the workspace (`<test file>:<title> — <spec file>: "<quoted spec sentence>"`; never committed). blindforge logs `agent updated N app test(s) to the spec: …` and lists the tests and the sentences in the PR body under "App tests updated to the spec" (kept in `state/app-tests/<app>-issue-<n>.json`, so `resume` remembers them). An existing test file the AI modified or deleted without such a line is not blocked, but logged as a warning and listed in the PR body for a human to check. This doesn't weaken the guarantee: the app's tests are the AI's own tooling, and whether the behaviour is right is still decided by the hidden holdout, which the AI can neither see nor change.
- **Ledger**: every test that passes only on retry, fails when repeated, or fails in the gates and passes on the re-run goes into `state/flaky.jsonl`. `blindforge status` lists the most frequent ones, and a test that's been flaky twice gets an issue in the holdout repo (in the app repo for the app's own e2e tests). An issue in the app repo starts with a `spec: specs/<file>.md` line, so `blindforge build` can take it as it is: the spec that defines the acceptance-criteria IDs in the test title, or else the spec named like the test file; when neither settles it, the issue asks a human to add the line.

### Infrastructure failures

blindforge doesn't count network or Docker problems against the AI.

- Dependency installs run separately and exit with code `97` on failure.
- If an install fails, or the app never becomes healthy, blindforge retries once. If it fails again, it stops without using up an AI attempt and comments on the issue.
- Dependency caches live in named volumes and are reused between runs. The AI gets its own cache volume, separate from everyone else's.

### Stalled builds

A frozen Docker, a Mac that went to sleep, or an AI that stopped producing output would otherwise keep a build waiting for hours. blindforge stops such a build within minutes instead:

- **Time limits per phase.** Each phase (the AI, the gates, the holdout, the test writer, the full regression run) has its own limit (`timeouts`). A phase that runs over is stopped and tried once more; if it runs over again, the build stops as an infrastructure failure. A time limit stops the whole process tree (SIGTERM, then SIGKILL), so a call to a Docker that has frozen and ignores signals still returns.
- **Output watchdog.** While a phase runs, blindforge watches its output (and, for the holdout, `progress.jsonl` and the report). If nothing grows for `stallMinutes` (10), the phase is stopped and handled the same way as running over its limit.
- **Docker check.** Before each phase, blindforge checks that Docker answers (`docker info`, then a throwaway container). If either takes more than 30 seconds, the build stops right away with "Docker is not responding".
- **Docker's own errors.** When the AI, gates or holdout container exits with `125` (docker itself could not run it, e.g. Docker Desktop restarted mid-build), it is not counted as the AI's attempt. blindforge waits up to 3 minutes for Docker to answer again, then retries the same attempt once, like a phase that ran over. If Docker doesn't come back, the build stops with "Docker is not responding".
- **No sleep.** On macOS, `build`, `run`, `holdout`, `resume` and `regress` start `caffeinate -is -w <pid>`, which keeps the Mac awake until blindforge exits. Turn it off with `caffeinate: false`.

### Running builds side by side

You can run builds for different issues of the same app at the same time (separate `blindforge build` processes). Each build has its own containers, clones and reports. Pick issues that don't depend on each other; blindforge doesn't check that.

- **At most N builds at once on the machine.** `build`, `run`, `resume`, `holdout` and `regress` each take a build slot before they start, however they were started (by a queue, a script or by hand), and give it back when they exit. N is `maxParallelBuilds`, or `floor(docker MemTotal / memoryPerBuildGB)`, at least 1. The slots are shared by every app (one Docker VM); when apps disagree, the smallest N among the waiting process and the current holders applies. Slots go first come, first served: a waiting process joins a line (a ticket in `state/slots/waiting/`), and a freed slot goes to the oldest live waiter, not to whichever process asks first, so a build started by hand is not starved by a queue that keeps starting new builds. With every slot taken, the command logs `waiting for a free build slot (position K of M; …)`, repeats a short line every 5 minutes, and shows `waiting for slot` in `blindforge status`; the wait comes before the first phase, so it counts toward no time limit or stall check. Held slots are files in `state/slots/` (pid, command, app, target, start time); a slot whose process is gone (killed by a signal, crashed) is removed by the next process that looks. "Gone" is checked by process identity, not by pid alone: every run file, slot, waiting ticket and lock also records its process's start time (`pidStartedAt`), and a record counts as alive only while its pid exists and that process started at the recorded time (`ps -o lstart=`). A build killed hard whose pid the OS later hands to an unrelated process (macOS reuses pids quickly) is therefore dead, not "still running". Records written before this field existed fall back to the command line (it must contain `blindforge`). Slots are per checkout of blindforge (they live in its `state/`). Turn them off with `BLINDFORGE_NO_SLOTS=1` or `maxParallelBuilds: 0`.
- **At most M heavy phases at once on the machine.** The gates, every holdout run (scoring, the repeat check, the check against the unimplemented app, the re-score after a moved base) and regress run browsers, the app server and builds, and slow each other down when they overlap: e2e tests that pass alone then time out. So each of them takes a heavy slot (`state/slots/heavy-<k>`), separate from the build slots, and gives it back as soon as it ends. The AI's phases (agent, test writer, judge) mostly wait on the model and take none, so one build's AI keeps working while another tests. The implementing AI still runs checks in its own container outside these slots, so by default it runs only the e2e tests related to its change and leaves the whole suite to the gates (`agentE2e`). M is `maxHeavyPhases`; unset, it is `maxParallelBuilds - 1` (at least 1) when `maxParallelBuilds` is set, else 2. Heavy slots go first come, first served too (their own line). With every heavy slot taken, the build logs `waiting for a heavy slot for <phase> (position K of M; …)`, repeats a short line every 5 minutes, and shows `waiting (heavy)` in `blindforge status`. The slot is taken before the phase's time limit and stall check start, so the wait counts toward neither; the run file adds it up in `heavyWaitMs`, and `blindforge stats` reports it. A build holding a build slot (or the merge lock) can wait for a heavy slot without deadlock: a heavy slot is held only while one phase runs, and that phase waits for nothing else. Same cleanup as build slots (a dead holder's slot is reaped). Turn them off with `BLINDFORGE_NO_HEAVY_SLOTS=1` or `maxHeavyPhases: 0`.
- **Merges go one at a time.** A build that passes waits for a per-app lock (`state/<app>.merge.lock`) before it merges. The lock is freed after the deploy, so the regression run doesn't block the next merge. A lock left by a process that has exited is removed.
- **The latest base branch before every attempt and every scoring run.** A build can run for hours, and an issue that merges meanwhile has its tests released (no longer owned by an open issue, see the test owners ledger) and scored in this build. Scored against a branch still on the old base, without that issue's implementation, they would fail through no fault of this issue's code or the tests. So before each attempt, before scoring it (the AI may have worked for an hour), and before a re-score after a test fix, blindforge fetches the base branch and, if it moved since the branch last merged it, merges it in (`origin/main moved (abc1234 → def5678): merging it in before attempt 3`), with the AI resolving conflicts as below, and updates the hidden tests. A re-score after such a merge runs the gates again. If the merge can't be done, the attempt goes on on the old base and the merge before the PR tries again. No merge lock is taken for this: it changes only the build's own branch. The base commit merged last is part of the score record's key (`reuseScores`), so a score from before a base merge is never reused after it.
- **A moved base branch is scored again.** If another build merged while this one ran, blindforge merges the new base branch into the branch, updates the hidden tests (the other build may have added or fixed some), and runs the gates and the holdout again before merging. If they fail, the build keeps fixing as usual. If the merge conflicts, the AI resolves it (`resolveConflicts`) and the build goes on as after a clean merge. The merge lock is let go while the AI works, so other builds can merge meanwhile; then it is taken again, and a base that moved once more is merged too (up to 3 resolutions). If the AI can't resolve it, blindforge opens a draft PR and stops; run `blindforge resume` to try again, or `blindforge build` to start from the new base.
- **Tests that change other specs' behavior.** If a spec changes behavior that other specs' tests check, merge the rewritten tests right before that build, and don't run builds that those tests cover at the same time.

### A queue of issues

```
blindforge queue <app> <issue>... [--parallel N] [--regress-at-end] [--dry-run]
```

Builds the issues one after another (or N at once) without waiting for a human to start the next one.

- **How many at once.** `--parallel N` (default 1), capped by Docker's memory: `floor(docker MemTotal / memoryPerBuildGB)`. `memoryPerBuildGB` goes in the app config (default 4); `maxParallelBuilds` caps it too. If `docker info` doesn't answer, the queue stops before starting anything. The queue holds no build slot itself; each build it starts takes one, so builds running outside the queue count too, and a build it started may wait for a slot. Before it starts a build, the queue subtracts the held slots and the processes already waiting in line from the machine's free slots, so it doesn't start a build that would take a freed slot ahead of a build that was waiting first; the item then shows `waitingFor: "slot"`.
- **Order and dependencies.** Issues start in the order given. An issue waits for its dependencies: every `#N` on a body line that starts with `依存`, `Depends on` or `Blocked by`, plus GitHub's "blocked by" relationships. A dependency in the queue goes first and counts once it merges (or, for a PR left for a human, once its issue closes); if it ends as a draft or fails, the issues that depend on it are not built. An open dependency outside the queue is checked every 3 minutes until it closes; other issues go ahead meanwhile. A cycle inside the queue stops the queue before it starts.
- **Each build is its own process**: `blindforge build <app> <issue>`, detached from the terminal, output in `reports/<app>/queue-<runId>/<issue>.log`. Merges still go one at a time (see above). A failure doesn't stop the others; a summary (merged / exception / draft / failed / not started) is printed at the end, and the exit code is 0 only if every issue merged or is waiting for a human.
- **Regression at the end.** With `regressAfterMerge: "affected"`, the full run that's due is run once the queue drains. `blindforge queue <app> --regress-at-end` with no issues does only that: it waits until nothing else of the app is at work and runs the full regression once, for after builds started some other way (`resume`, a build by hand). `--regress-at-end` runs `blindforge regress` even when none is due, unless the last full run passed on the very commits of the app's and the holdout's base branches that are there now (another queue just ran it): then it says so and skips it. Either way, only when nothing else of the app is at work: no other build, run, resume, holdout or regress (from its run file in `state/` or a held slot in `state/slots/`, whose process is still alive: same pid and same start time, so a build killed hard long ago doesn't block it once its pid is reused) and no other queue still building. Otherwise a due run is skipped with a log line naming what is at work, and left to the last one to finish (the merges stay counted in `state/<app>.regress-count.json`, so the next queue that drains on an idle machine, the `fullRegressEvery`-th merge or `blindforge regress <app>` by hand runs it). With `--regress-at-end` the queue waits instead, checking every minute, and runs it once the others are done. Queues that drain at the same moment leave it to the one with the lowest pid.
- **Ctrl+C / SIGTERM** stops launching new builds. Running builds keep going (they are not sent the signal), and the queue waits for them and records their results. A second Ctrl+C leaves at once; the builds still run to the end and show up in `blindforge status`.
- `--dry-run` prints the dependencies and the order it would start them in, without starting anything.
- The queue writes `state/<app>-queue-<runId>.json`: `parallel`, and per issue `status` (`waiting` / `running` / `done` / `failed`), `waitingFor` (`"#N"`, `"memory"` when ready but every slot allowed by Docker's memory is taken, `"slot"` when the machine's build slots are held or claimed by processes waiting in line, or `null`), `result` (`merged` / `draft` / `exception` / `failed`) and the build's own `stateFile`.

### Deploys

blindforge never touches production. It tags `main` and creates a GitHub Release (`deploy-YYYYMMDD-N`). Your app's GitHub Actions workflow deploys on that release. The release is created with your `gh` token, so the workflow fires (releases created with `GITHUB_TOKEN` don't trigger workflows).

## Status TUI

```
blindforge status
```

- Runs: running, done, failed, error or interrupted, with the stage, attempt, elapsed time and PR. A run without a result whose process is gone (same pid but a different start time counts as gone) shows as interrupted
- Where each run is in the pipeline, as one line under a running run and in its details. `✓` done (with how long it took), `▶` running now (with the time so far), `○` not yet, `✗` failed there, `■` stopped there. Inside the attempt it shows the step (AI → gates → holdout); judge and regress show only when they run.

  ```
  ✓spec 1m › ✓holdout 4m › ▶attempt 2/3 39m01s (✓AI ✓gates ▶holdout 2m01s) › ○merge › ○deploy › ○regress
  ```

- The details of a run add:
  - one line per attempt (and per judge call): how long the AI, the gates and the holdout took, and the failing IDs or `✓`
  - an estimate of the time left, from the median time of each stage over the app's past successful builds (shown only with 3 or more of them). It assumes the running attempt passes, so read it as a guess
  - how long ago the run last did something (the last event, or a write to `agent.jsonl` / `agent.log` / `gates.log` / `progress.jsonl` / `app.log`). Yellow `!` past half the app's `stallMinutes` (default 10), red `!!` past 90%
- Queues (`blindforge queue`), when there are any: what's running, and what each waiting issue waits for (another issue, or free memory)
- `NO_COLOR=1` turns the colors off. The symbols carry the same meaning
- Containers and traffic, per issue:

  ```
  [sample-app #135] build
    <#135 app>     --»-npm----->  <internet>  ↑200B/s ↓300kB/s
    <#135 holdout> -»--test-----> <#135 app>  localhost:8787
    <#135 holdout> ----npm----->  <internet>  idle
  ```

  - Each arrow points from the side that starts the connection to the side that answers. While data flows, `»` moves along the arrow, and the more data, the faster it moves.
  - Colors show roles: AI in magenta, tests in yellow, the app in green, gates in blue, outside hosts in gray.
  - Traffic comes from the growth of `docker stats` network counters. `holdout → app` traffic stays on the app's localhost, so it counts as flowing whenever `holdout` is up and `app` is healthy.
- Holdout progress while the acceptance tests run: the current phase (waiting for the app, installing test dependencies, running), a progress bar with passed / flaky / failed / skipped counts, elapsed time and an estimate of the time left, the tests running right now, and the ones that failed. The runs list shows a compact `holdout 34/120 ✗2`.

  ```
  Holdout progress
    #############----------------- 10/24 41%  1m01s elapsed, ~1m26s left
    ✓ 9  ~ 0 flaky  ✗ 1  - 0 skipped  ↻ 0 retried  4 workers
    running  D26 12s
    ✗ D25 header is gone on /history
  ```

  A small Playwright reporter (`reporter/progress-reporter.cjs`) is mounted read-only into the holdout container and writes test titles and outcomes to `reports/.../progress.jsonl` on the host. It records no test code and no error details, and the implementing AI never sees it.
- The events of the selected run, plus the AI's recent tool calls while it works

## Measuring speed (`blindforge stats`)

```
blindforge stats <app> [--since <time>|<N>d] [--until <time>|<N>d] [--compare <time>|<commit>] [--slo [--check]] [--by day|week] [--json] [--gh|--no-gh] [--state-dir <dir>]
```

Computes speed and quality numbers from the run files blindforge already writes to `state/` (the same ones `status` reads), so you can compare before and after a change to the factory. `--since` defaults to 7 days ago and `--until` to now. Both take a date (`2026-03-01`, UTC midnight), a date-time (`2026-03-01T13:40` is local time, `2026-03-01T13:40Z` UTC) or `14d` (14 days ago), and filter runs by when they started. `--json` prints everything for scripts. It works offline; `--gh` also asks `gh issue view` when each issue was closed, which catches PRs merged by hand (exception paths). `--slo` does this by default, since without the close times an issue merged by hand looks like a person still waiting and the human-wait and lead-time SLOs come out far worse than they are; `--no-gh` turns it off (offline). `--state-dir` reads another `state/` directory.

`--by day` (or `--by week`, weeks from Monday) prints a time series instead: one row per local day with the issue runs that started that day, the share of the finished ones that ended ok, a finished run's time without slot waits (p50 / p90), the share of wasted attempts (KPI 3), runs stopped by infrastructure (KPI 7), merges and their lead time (KPI 1), and the full regression runs that weren't cut short. Use it to see when a change to the factory took effect; `--json` gives the rows.

```sh
blindforge stats my-app --since 14d                              # the last two weeks
blindforge stats my-app --since 2026-03-01T09:00 --until 2026-03-03T18:00
blindforge stats my-app --compare 1a2b3c4                        # before / after a blindforge commit
blindforge stats my-app --compare 2026-03-02T13:40 --since 30d   # before / after a time
```

### Before and after (`--compare`)

`--compare` splits the runs in the window into before and after, and prints each number for both sides with the change and an arrow (`↓` lower, `↑` higher); `--json` prints `{ split, before, after }`, each side in the same shape as without `--compare`.

- **A time** (an ISO date or date-time): a run is after when it started at or after it.
- **A commit-ish of the blindforge repository** (a hash, a tag, `HEAD~3`): every run file records the blindforge commit it ran on (`blindforgeCommit`, the short `HEAD` of the checkout; left out when blindforge isn't a git checkout). A run is after when its commit includes the given one (`git merge-base --is-ancestor`), so a run on a branch without the change counts as before even if it ran later. Runs without the field, or on a commit this clone doesn't have, fall back to the commit's committer time. Each distinct commit is checked once.

Attempts per merged issue, the share of wasted attempts by cause and the per-phase medians come first: they change soonest after a fix. Lead time and first-pass rate need merged issues, so they say `(n small)` when a side has fewer than 5. An issue whose runs fall on both sides counts toward neither side's merged-issue numbers (the header says how many); its runs still count in the run-level numbers, and a stop for a person counts on the side of the run that stopped.

The window applies to merges (KPIs 1–3) and to the runs that started in it (4, 5, 7, 8) or the stops that happened in it (6). Lead time still counts from the issue's first run, even if that was before the window.

1. **Lead time**: first `build` / `resume` / `run` / `holdout` run of an issue → its `Merged:` event (with `--gh`, the issue's `closedAt`). Median and p90, plus how many merged and how many are still open.
2. **First-pass rate**: share of merged issues that merged from their only run (one build, no resume, no stop for a person).
3. **Attempts per merged issue**: implementing-AI runs (`attempt N: agent is working…`) over all of the issue's runs. Median and mean.
4. **Wasted attempts**: AI attempts that didn't pass, by the cause of the failure: infra (the holdout couldn't run, Docker errors, exit 125, a failed clone), stall (cut off for no output or the time limit), flaky (failed only when repeated), gates, holdout. Also the infra / stall / flaky retries that happened inside attempts, and the judge's verdicts (how many judge calls blamed the test, the implementation, the spec).
5. **Time by phase**: total and per-occurrence median of agent, gates, holdout, holdout-writer (including the new tests' run against the unimplemented app) and judge, plus regress: hidden tests run by a regression inside an issue run (after a merge, at the end of a queue), which aren't the scoring of an attempt and don't count toward holdout. A phase runs from its start line to the next event; `… Retrying` lines don't end it. Under the phases, `agent の e2e` is how many e2e commands the implementing AI ran in its own container, their total time and the number per attempt (`agentE2eMaxRuns`), from the `agentE2e` counts in the run file; runs from before those were recorded don't count.
6. **Human wait**: from a stop for a person (exception paths, `Finished without passing`, the judge waiting or finding a spec problem, a zero-test holdout, a conflict, an error that isn't infrastructure) to the issue's next run or its merge. Total and median of the finished waits; waits still going are shown apart.
7. **Runs stopped by infra**: runs that ended with an infrastructure error or a stall that happened twice. When a regression run in the window was cut short, a `regress を途中で止めた` row adds how many: stopped early because most tests failed, or at the time limit (see "Stopping a regression run early").
8. **Slot waits**: time spent waiting for a build slot (`slotWaitMs`) and for heavy slots (`heavyWaitMs`), total, median and how many runs waited, over every run of the app (regress too). The wait lines end the phase before them and the next phase starts after the slot is held, so no wait is counted in 5.

Runs without `finishedAt` (still running, or killed) count as unfinished: their open attempts aren't counted as wasted and their last phase isn't timed. The header splits them: `途中` for runs whose process is still alive, `放棄` (abandoned) for runs without a result whose process is gone (killed hard; its pid free or reused by another process). The run files are left as they are.

### SLOs (`slo`)

Set Service Level Objectives in the app config, and `blindforge stats` adds a section 9 that checks them against the same run history. Each SLO says what share of events must be good: `{ within: 30m, target: 0.9 }` means at least 90% take 30 minutes or less. Every SLI is optional.

```yaml
slo:
  window: 7d                 # how far back from now (default 7d)
  phases:                    # any of agent, gates, holdout, holdout-writer, judge
    agent: { within: 30m, target: 0.9 }
    gates: { within: 12m, target: 0.9 }
  slotWait: { within: 10m, target: 0.9 }
  humanWait: { within: 4h, target: 0.8 }
  leadTime: { within: 3h, target: 0.75 }
  regressAffected: { within: 20m, target: 0.9 }
  regressFull: { within: 45m, target: 0.9 }
  infraFree: { target: 0.95 }
```

Durations are `45s`, `30m`, `3h`, `2d` or combinations such as `1h30m`; `target` is a fraction in (0, 1]. What each SLI counts:

| SLI | Events | Good when |
|---|---|---|
| `phases.<phase>` | Finished phases of issue runs (the same phases as KPI 5) | the phase took ≤ `within` |
| `slotWait` | Finished runs of the app, regress included | build slot wait + heavy slot wait ≤ `within` |
| `humanWait` | Stops for a person (as in KPI 6) | the next run or the merge came ≤ `within` after the stop. A wait still going counts as bad once it is past `within`, and isn't counted before that |
| `leadTime` | Issues merged in the window | first run → merge (as in KPI 1, so `--gh` counts merges by hand) ≤ `within` |
| `regressAffected` | Regression runs of the affected tests (`regress: affected: … against …`, after a merge with `regressAfterMerge: "affected"`) | from that line to the end of the run, minus the heavy slot wait, ≤ `within` |
| `regressFull` | Regression runs of every test (`regress: every hidden test against …`: `blindforge regress`, a full run after a merge, the end of a queue) | the same, ≤ `within` |
| `infraFree` | Finished issue runs | the run wasn't stopped by infrastructure or a stall (KPI 7). Takes only `target` |

The window is `[now − window, now]`; with `--since` or `--until`, the window those give is used instead. As in the other numbers, runs and phases count when the run started in the window, stops when they happened in it, and merges when they merged in it; unfinished runs aren't counted.

Each row shows the target, the actual share (good / events), ✅ or ❌, and the error budget left: the bad events allowed, `floor((1 − target) × events)`, minus the bad events, over the allowed ones (negative when overspent). With no events, the row shows `-` and passes.

```sh
blindforge stats my-app --slo            # only the SLO section (--json for scripts)
blindforge stats my-app --slo --check    # exit 1 when an SLO is violated (cron, CI)
```

`--json` includes the SLOs under `slo`; `--slo --json` prints only them. Without `--check` the exit code doesn't change. `--slo` doesn't work with `--compare`.

## App config (`apps/<app>.yaml`)

See [`apps/sample-app.yaml`](apps/sample-app.yaml).

| Key | Meaning |
|---|---|
| `repo` | App repository (`owner/name`) |
| `holdoutRepo` | Repository of the hidden acceptance tests |
| `baseBranch` | Branch to build from and merge into |
| `maxAttempts` | Implement/test rounds before giving up with a draft PR |
| `extraAttempts` | Attempts allowed beyond `maxAttempts`, one at a time, while the run is still clearly improving (default 3, `0` = stop at `maxAttempts`). See [bin/extend-attempts.mjs](bin/extend-attempts.mjs) |
| `agent.maxTurns` | Turn limit for each Claude run |
| `installCommand` | Dependency install. On failure it exits 97, counted as an infrastructure failure. |
| `gatesCommand` | Lint, typecheck, tests and so on, run after the install |
| `agentCheckCommand` | What the implementing AI is told to run on its own work before it finishes, besides e2e (default `pnpm lint && pnpm typecheck && pnpm test`) |
| `agentE2eCommand` | How the implementing AI runs e2e tests; with `agentE2e: related` it is followed by spec files (default `pnpm e2e`) |
| `agentE2e` | Which e2e tests the implementing AI runs in its own container. `related` (default): only the spec files it added or changed and those that exercise the screens or APIs it changed. `full`: the whole suite (the old behaviour). `none`: no e2e. The gates run the whole suite either way and report failed tests back by name. `related` means less load and faster attempts, at the cost of a regression in an unrelated e2e test showing up one attempt later, in the gates |
| `agentE2eMaxRuns` | With `agentE2e: related` or `full`, the most e2e commands the implementing AI is told to run per attempt (default `3`; `0` = no limit). Each e2e command rebuilds the app and starts a server, so the prompt also tells it to get `agentCheckCommand` green first, run the related spec files in one command, re-run only the failed tests (`--last-failed`, `<file>:<line>` or `-g`) and never run one test more than twice, leaving the rest to the gates. The e2e commands it actually ran (and their time, from its transcript) are added up in the run file as `agentE2e`, and `blindforge stats` shows them as `agent の e2e` |
| `appCommand` | Starts the app on port 8787, run after the install |
| `healthPath` | Path polled to decide that the app is up |
| `appPorts` | Optional. Ports `appCommand` listens on when it starts several copies of the app (8787 is always one of them; `APP_PORTS` holds them, space-separated). Each Playwright worker of the hidden tests gets one (`BASE_URLS`), so one app server stops being the bottleneck of a long run |
| `exceptions` | Paths that are never auto-merged. A trailing `/` means a directory. |
| `contractDeletionPaths` | Paths where deleting lines blocks auto-merge. Pure additions are fine. |
| `holdoutScope` | `targeted` (default): a build runs this spec's tests plus `@golden`. `all`: every test |
| `scoreReferenced` | With `holdoutScope: targeted`, a build also runs the tests of other specs whose IDs the spec mentions, and the holdout writer updates those whose criteria the spec changes (default `true`, `false` = only this spec's tests plus `@golden`) |
| `preMergeFullRegress` | After a build passes its scored tests, run every hidden test against its branch before merging; failures go to the judge as a failing attempt (default `false`) |
| `regressAfterMerge` | After an auto-merge and deploy, run a regression. `"affected"`: the merged spec's tests, tests the spec mentions, and `@golden`. `"full"` (or `true`): every test. `false` (default): none |
| `fullRegressEvery` | With `regressAfterMerge: "affected"`, every this many merges run every test instead (default 5, 0 = only by hand or at the end of a queue) |
| `regressSkipUnmerged` | Leave the tests of specs whose issue is still open out of a regression's verdict, issue and flaky ledger (default `true`; one `gh issue list` per run) |
| `holdoutChecks` | Static checks run in the holdout clone before blindforge merges one of its holdout PRs, as a list of shell commands run after `npm ci` (default: `npx tsc --noEmit -p .` when the holdout has a `tsconfig.json` and TypeScript, unless its `lint` script runs `tsc`, plus `npm run lint` when it has that script; `[]` = off). See "The judge" |
| `testOwners` | Record which open issue changed which hidden test (`state/<app>.test-owners.json`), leave those tests out of other builds' and regression verdicts until it merges, and keep other issues' test writers off them (default `true`) |
| `regressTriage` | When a regression run fails, have the judge triage the failures: fix outdated tests in the holdout, open an issue per cause for regressions, open spec PRs (default `true`, `false` = only the regress issue; see "Triaging a failing regression") |
| `regressTriageMaxIds` | Don't triage a regression run with more failures than this (default 60, `0` = no limit); a run stopped early is triaged anyway |
| `regressMaxFailures` | Stop a regression run after this many failed tests (Playwright `--max-failures`; default: `regressTriageMaxIds` minus the workers (`regressWorkers` if a plain number, else 5), `0` = never; see "Stopping a regression run early") |
| `regressMaxFailureRatio` | Stop a regression run once more than this share of the finished tests failed (default `0.5`, `0` = never) |
| `regressMinTestsBeforeRatio` | How many tests must finish before `regressMaxFailureRatio` applies (default 50) |
| `regressWorkers` | Playwright `--workers` for regression runs (a number or a percentage such as `"50%"`). Unset: the holdout's own setting |
| `unimplementedCheckWorkers` | Playwright `--workers` for the holdout writer's run against the unimplemented app (a number or a percentage such as `"50%"`; default 4). Those tests mostly wait for timeouts, so more workers than the scoring runs is fine. Scoring and regression runs are unaffected |
| `gatesRetryUnrelated` | When the gates fail only on e2e (Playwright) tests, or unit tests (vitest, jest) that timed out, in files the attempt didn't change, run the gates once more; a pass then counts, and the tests go into the flaky ledger (default `true`, `false` = off) |
| `gatesRerunCommand` | The command for that re-run when only e2e tests failed, with `{tests}` standing for the failed tests' `file:line`s (quoted), e.g. `pnpm exec playwright install chromium > /dev/null && pnpm e2e {tests}`. Lint, typecheck, unit tests and the rest of the e2e suite already passed, so only the failed tests run again instead of the whole gates. Unset (default): the whole `gatesCommand` again |
| `resolveConflicts` | When `resume`, or a build whose base branch moved, merges the base branch and it conflicts, have the AI resolve the conflicts (keeping both sides' changes). The AI may only change the conflicted files: its changes to any other file are put back as git merged them, and logged. Then blindforge checks that the merge is committed with no conflict markers left; if not, the merge is aborted and blindforge stops as before (default `true`, `false` = always stop for a human) |
| `judgeAfter` | Ask the judge once the same hidden tests failed in this many attempts in a row (default 1: right after the first failing attempt; 2: only when the same IDs fail twice in a row) |
| `judgeMaxIds` | With `judgeAfter: 1`, skip the early judge when more than this many tests failed in the attempt (default 12, 0 = no limit). IDs that failed twice in a row are still judged |
| `judgeMaxCalls` | Ask the judge at most this many times per run (default 3, 1 = once per run). Failures it already blamed on the implementation aren't judged again until they fail `max(2, judgeAfter)` attempts after that answer |
| `judgeRepairRounds` | How many times the test writer may repair tests that a judge's test fix broke (they passed before it), re-scoring after each, before the run moves on (default 2) |
| `judgeEscalateAfter` | Once the judge has blamed a still-failing ID on the implementation this many times (across `resume`), make it re-examine the test's procedure first and justify another `implementation` verdict (default 2, 0 = off) |
| `unsureBaseCheck` | When the build's judge answers `unsure`, run those IDs against the base branch twice first: passing there turns the verdict into `implementation` (this change broke it) and the build continues; see "The judge" (default `true`, `false` = stop for a human at once) |
| `repeatCheck` | After a pass, run this spec's tests this many more times without retries (default 3, 0 = off) |
| `syncIgnorePaths` | Globs (`**`, `*`, `?`) for base-branch changes that don't need a re-score. If the base moves during a build and only these paths changed (and the hidden tests didn't), the base is merged in without scoring again (default `["specs/**", "docs/**", "design/**", "**/*.md"]`; `[]` = always re-score) |
| `reuseScores` | Every score is recorded in `state/scores/`. On `resume`, if the workspace tree, the base commit merged last, the hidden tests' tree, the test selection and the spec are the same as at the last score, reuse it (same feedback, same pass handling) instead of scoring again. A run without a usable report (HARNESS) is never reused (default `true`, `false` = always re-score) |
| `timeouts` | Time limits in minutes per phase: `agent` (30), `gates` (15), `holdout` (20), `holdoutWriter` (20, the test-writing AI) and `regress` (45, the full run). Set only the ones you want to change. The older key `timeoutsMinutes` still works; `timeouts` wins where both set a phase |
| `stallMinutes` | Stop a phase whose output hasn't grown for this many minutes (default 10, `0` = off) |
| `memoryPerBuildGB` | Docker memory one build needs, in GB (default 4). Sets how many builds run at once: `floor(docker MemTotal / memoryPerBuildGB)` |
| `maxParallelBuilds` | How many builds may run at once on this machine, instead of the number from Docker's memory (`0` = no limit; see "Running builds side by side") |
| `maxHeavyPhases` | How many CPU-heavy phases (gates, holdout runs, regress) may run at once on this machine, across all builds (default `maxParallelBuilds - 1`, at least 1, or 2 when `maxParallelBuilds` isn't set; `0` = no limit; see "Running builds side by side") |
| `slo` | Service Level Objectives for `blindforge stats` (per phase, slot wait, human wait, lead time, regress, runs not stopped by infra), each `{ within, target }`, and `window` (default `7d`). See "SLOs" |
| `caffeinate` | On macOS, keep the Mac awake while `build`, `run`, `holdout`, `resume` and `regress` run (default `true`) |

## Limitations

- Issue dependencies (GitHub's "Blocked by") are not checked before a build.
- Builds can run side by side, but blindforge doesn't decide which issues are safe to run together (see "Running builds side by side").
- Hidden tests are Playwright-only, so the app must be reachable over HTTP.
- The output watchdog can't tell a frozen Docker from a phase that is quiet on purpose: an AI waiting on a long command, or a hanging test, also stops after `stallMinutes`. Raise it if your phases are often quiet that long. A gates run that hangs twice counts as an infrastructure failure, not as a failed attempt.

## License

[MIT](LICENSE)
