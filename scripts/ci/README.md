# PR browser and E2E selection

`pr-fast-plan.ts` also chooses which of Batch's E2E files and browser
acceptance lanes PR CI runs (`docs/main-ci.md`, "PR CI"). It starts from the
impact plan, so the PR never runs a test Batch would not, and records its
choice in the plan's `prBrowserE2e` summary:

- authored tests first: a changed E2E or browser acceptance test, or one that
  imports (transitively, through relative imports outside workspaces) a
  changed helper or fixture. A workspace test-support file those imports
  reach (under a package's `test/`, or named `*fixture(s)`) also counts, but
  is not followed further. They select their browser acceptance lanes, and
  E2E files use up to `PR_E2E_BUDGET_SECONDS`; authored E2E files over the
  budget are named in a warning annotation;
- then E2E tests related to the change, within `PR_E2E_DIRECT_BUDGET_SECONDS`
  (about one shard): tests whose own or declared workspaces a changed file
  belongs to, or that mention a symbol or phrase on a changed line
  (`diff-mentions.ts`), or that import or name a changed file themselves
  (`test-dependency-graph.ts`, which counts files a test names by path, so a
  test reading `apps/web/dist` names `apps/web/vite.config.ts`). Mentions go
  first, then the nearest by dependency distance, then the cheapest;
- shard count is the estimate over `PR_E2E_SHARD_TARGET_SECONDS`, at most
  `PR_E2E_SHARD_CAP`. The target is half the shard deadline, because a shard
  has measured up to about 1.6 times its estimate; the whole budget is the
  cap times the target. Estimates come from `e2e-shard-profile.json`; without
  a usable profile a file counts as one minute.

Batch impact is transitive, so most product PRs select nearly every browser
test there. Running all of them on each PR push would add about eleven jobs
per run; this selection keeps the PR cost near one job per run. Tests that
do not fit are listed as deferred and still run in Batch.

# PR unit selection

`pr-fast-plan.ts` runs, from the impact plan's unit files, in every mode but
docs: the PR's own added or changed test files (cheapest first, up to
`PR_AUTHORED_UNIT_CAP` files and `PR_AUTHORED_UNIT_SECONDS` estimated
seconds; the rest run in the shared-module shards below), the pinned
inventory tests and closure suites
(`PR_CLOSURE_SUITES`: aggregate locks such as the composed prompt, run for
any change to a module `PR_PROMPT_COMPOSITION` imports, followed by
`importClosure`, and otherwise when the nearest is within
`PR_CLOSURE_SUITE_DISTANCE`), the direct tests of a narrowly used changed
file (every unit test depending directly on a changed file that at most
`PR_DIRECT_TEST_FAN_IN` unchanged unit test files depend on directly, up to
`PR_DIRECT_UNIT_CAP` files and `PR_DIRECT_UNIT_SECONDS`; `changedTestFanIn`),
and a sample of
at most `PR_UNIT_FILE_CAP` files and `PR_UNIT_SAMPLE_SECONDS` estimated
seconds (less for a full-mode PR): tests mentioning the change (at most half),
then by dependency distance, then the touched packages' tests, with ties to a
touched workspace's tests and then the cheapest. `estimatedUnitSeconds` costs
the PR's own changed unit files by their measured time in
`unit-time-profile.json` when listed (half of it for a file the fast job's
pool of two runs beside another), a new one that the profile lacks by the
profile's median for its kind when that kind is PostgreSQL or alone, and
every other file by how
`run-unit-shard.ts` runs it (ordinary, real PostgreSQL, or
alone), from Batch CI's per-file times. The graph scans for named paths with
comments removed. The distance weighs a
step out of a file with `n` dependencies `1 + log2(n)`, so importing the
changed module ranks above reaching it through a package index. When the
graph or diff cannot be read, selection falls back to touched packages with a
warning annotation. `pr-ci-escapes.test.ts` replays recorded escapes
(`fixtures/pr-ci-escapes/`) through `impact.ts` and `pr-fast-plan.ts`.

`selectPrSharedTests` picks the "PR shared-module tests" job's files: first
the PR's own unit files the fast checks had no room for
(`prAdmissionUnits.authoredOverflow`), then every
impacted unit test depending directly on a changed file that at most
`PR_SHARED_TEST_FAN_IN` unchanged unit test files depend on directly
(`changedTestDependents`), minus the fast selection, least shared module
first, within `PR_SHARED_SHARD_CAP` shards of `PR_SHARED_SHARD_SECONDS`;
the rest are deferred to Batch, and authored files among them get a warning
annotation. A PR that changes a file under `patches/` runs every unit test
the fast checks do not, in `PR_PATCH_SHARDS` shards: patches reach tests
through `node_modules`, which the graph does not follow. The plan records them as
`prSharedUnitTests`, `prSharedMatrix` and `prSharedUnits`, and each shard runs
its part through `run-unit-shard.ts`, as Batch's unit shards do.

# Path rules after a split

A CI rule that names one source file stops matching when that file is split
into a folder of the same name, and nothing fails: the tests it selected just
don't run. Two things prevent that.

- `bun run check:path-rules` (`scripts/check-path-rules.ts`) reads the
  workflow filters, impact rules, inventory pins and the other files that
  select by path. It fails when a rule names a workspace source path that no
  longer exists, or an entry file beside a folder of the same name that no
  rule in that file names. Name the folder too, or add the entry to
  `ENTRY_ONLY` with a reason.
- A test that reads a module's source through `@opengeni/testing/module-source`
  depends on every file in that module's folder (`moduleParts` in
  `test-dependency-graph.ts`), so a change to any part selects it.

Tests that read the source tree itself (a folder's file list, a digest of a
file, a pattern no file may contain) have no import the graph can follow.
List a new one in `PR_SOURCE_TREE_TESTS` with the paths it reads.

# Test shard timing profiles

`run-test-shard.ts` uses deterministic longest-first placement, then runs each
shard's files serially in path order. Timing weights affect placement only: they
never change the impact plan, test assertions, engine matrix, eight-shard ceiling,
or the 900-second E2E deadline.

`e2e-shard-profile.json` records completed CI file durations. Its evidence names
the exact source and jobs; a duration includes every browser engine and child
startup/teardown. Do not use a killed file's partial time as its full cost. The
current weights pool every successful shard job on main or a merge-batcher batch
with identical file
content, dependency lock, Bun pin and browser runner; each file's weight is its
lower-median observed interval, and `fileSources` names the job that observed
it. These are planning observations, not performance guarantees or
cross-source efficacy claims.
Since the shard job moved to the reusable `ci-e2e-shards.yml`, Batch names it
`Impacted E2E / Impacted E2E shard N/M`; PR CI's
`PR impacted E2E / Impacted E2E shard N/M` runs a subset and is not a source.

The profile is used only when its schema, tier, units and platform/architecture
match; a missing or malformed profile falls back to deterministic source-byte
weights and reports the reason. A Bun runtime/pin, dependency lock, browser
runner or service-image change keeps the measured times and reports what
drifted: those changes shift file times a little, while source-byte weights put
the slowest suites together and overrun the shard deadline. Test files are
fenced one by one: a file whose content changed keeps its last measured time,
a new file is estimated from its size at
the profile's median milliseconds per byte, and a removed file is ignored, so
ordinary test edits never discard every other file's timing. Refresh the
profile when many files or the toolchain have drifted. Neither profile is
execution or release authority.

To refresh, retain the CI file profiles (or timestamped job logs), record only
successful complete file intervals from file start through the next start or
shard completion, and update the source/job provenance, integer millisecond
weights and corresponding hashes together. Validate with the profile tests and
`run-test-shard.ts --plan <impact-plan> --tier e2e --shard 0 --shards 8 --list-json`;
repeat listing for every shard and confirm the selected union is unchanged.
Re-run the affected complete shard under the unchanged deadline. The wrapper
buffers browser child output, so silence after a file marker alone is not proof
that its build or first test is stuck; inspect the aggregate profile deadline.

`unit-time-profile.json` uses the same content-fenced shape for unit files,
for PR planning only (it never places Batch unit shards). It lists only
files whose lower-median time is at least
`UNIT_TIME_PROFILE_MINIMUM_MILLISECONDS`; every other file, including a new
one, keeps its source estimate. Each weight is one file's own Bun process
time in a successful Batch unit shard job. Shard logs interleave the output
of the pool's processes, so `unit-time-profile.ts` matches each closing
`Ran ... [T]` line to the process that started T before it, not to the
preceding `##[group]` header. Its header names the refresh command.

Unit shards (`run-unit-shard.ts`) use `unit-shard-profile.gen.json` the same
way, inside each execution category, with the Bun pin and dependency lock as
the toolchain fence. A file's weight is its own process time from bun's `Ran`
line in Batch CI unit shard logs, lower median across the listed runs; a killed
file has no `Ran` line and is never counted. Each shard log prints
`[unit-shard] planning:` with the mode in use. Refresh it from recent Batch CI
runs with `bun scripts/ci/unit-shard-profile.ts --latest 5`, or name the runs as
`<runId>[:<attempt>]`. Do so when the slowest shard nears its deadline or that
log line counts hundreds of new files, which are only estimated from size. A
shard starts its parallel files longest first, and the packing counts on it.

A shard with a full pool runs its role-changing PostgreSQL files one at a time
in one slot of the parallel phase, on a second PostgreSQL server
(`rolesGetOwnPostgres`): roles belong to a whole server, so on the shared one
those files must wait until everything else is done. Other sensitive files
still run alone after the parallel phase, so each one costs its full time;
`docs/rules/testing.md` says how a file avoids that.
