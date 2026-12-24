# Main CI and release candidates

Pull requests land through the [merge batcher](merge-batcher.md), whose batch
CI runs what the combined change affects. `main` itself runs the **full** suite
and builds the release images; releases deploy only a SHA whose full run passed.

## PR CI

`pr-ci.yml` gives each PR one required result, **PR CI**, which the batcher
needs on the exact head. Beside the fast checks (lint, guards, affected types
with the declarations of published packages, a capped unit sample and the web
bundle), it runs part of the browser and E2E coverage that batches run, so a
PR's own deterministic browser failure shows on the PR instead of failing a
batch of PRs:

- It runs when a PR opens or gets a new head, drafts included. Marking a draft
  ready starts no second run. A stacked PR that moves to `main` needs a new head,
  or to be closed and reopened.
- The jobs are Batch's own: `ci-e2e-shards.yml` and `ci-browser-acceptance.yml`
  are reusable workflows that `ci.yml` and `pr-ci.yml` both call.
- Real-service tests on the Postgres orchestrator: the PR's impacted
  real-service (integration) tests run with `--orchestrator postgres` in
  `ci-integration-shards-postgres-orchestrator.yml`, sharded as Batch shards
  them (at most six). Batch and main run the same reusable workflow on their
  own impacted set, and both aggregates require it.
- React warnings: whenever the change impacts any React unit test (the full
  impacted set, not the capped sample below), or a React unit test imports or
  names a changed file, or a file a changed workspace `package.json` can
  change (that workspace's files and every file importing it by name, even
  when its exports no longer resolve), through the import graph below (React
  tests also import packages React does not declare, such as
  `@opengeni/events`), the **PR React warning-free tests** job runs Batch's
  whole `bun run test:react:clean`
  gate at Batch's test concurrency, beside the fast checks. A React runtime
  warning, such as an update not wrapped in `act`, then fails the PR instead
  of a batch.
- Unit tests: the PR's own added or changed test files always run on the PR,
  whatever the plan's mode, so a workflow, root-file or dependency-patch
  change that makes Batch run everything no longer defers them: in the fast
  checks, cheapest first, up to 120 files and 150 estimated seconds, and the
  rest in the **PR shared-module tests** shards (any that fit neither get a
  warning and run in Batch). A file's estimate is its measured time when
  `scripts/ci/unit-time-profile.json` lists it; a new PostgreSQL or run-alone
  file counts as the profile's median for its kind, and any other file as a
  guess from how it runs. Closure suites that lock an aggregate (the composed system prompt)
  always run for a prompt edit (any module the prompt composition imports),
  and otherwise when the change is near them in the dependency graph. A
  changed file that at most 5 other unit test files import or name directly
  has those tests run too (up to 40 files and 120 estimated seconds), so a
  module's own few tests are not lost among a shared module's hundreds. Then
  a sample of at most 40 files
  and 60 estimated seconds (30 for a broad-impact PR): tests that mention a
  symbol or phrase the diff changed, then tests by dependency distance to the
  change (imports, and files a test names by path outside comments, such as a
  config it reads or the build output a config shapes; see
  `scripts/ci/test-dependency-graph.ts`), then the touched packages' tests.
  Ties go to a touched workspace's tests, then the cheapest.
  `scripts/ci/pr-ci-escapes.test.ts` replays PRs that escaped PR CI into a
  failed batch and requires the tests Batch failed on to be selected; add a
  new escape there.
- Shared modules: every other unit test file that imports or names a changed
  file directly, when at most 80 unchanged unit test files do (an access
  index, a route file, a contract), runs in the **PR shared-module tests**
  job beside the fast checks: up to 6 shards of about 100 estimated seconds
  each, at Batch's unit test concurrency, the least shared module's tests
  first; the rest are deferred to Batch. In the sample those tests tie with
  the module's hundreds of indirect dependents (#8591). The database client,
  test settings and other mega-hubs stay with the sample and Batch.
- Migrations: a PR that touches a file under `packages/db/drizzle/` also runs
  every `packages/db` test that judges the whole migrated schema (routines,
  policies, grants, runtime readiness), as extra shards of the same job, never
  deferred. No list names them: `scripts/ci/schema-guards.ts` takes each test
  on a real database with a catalog query that names no object, and the
  `runtime-posture*` suites, so a new guard is included by how it is written.
- `scripts/ci/pr-fast-plan.ts` picks from the impact plan. Authored tests (a
  changed test, or one that imports a changed shared helper or fixture, or a
  fixture under a package's `test/` directory) run in E2E and in their
  browser acceptance lanes; a lane also runs when one of its tests imports or
  names a changed file, such as its harness config. Authored E2E tests that do not fit the budget get
  a warning annotation on the PR. E2E tests of a touched workspace, or that
  mention the change or import or name a changed file, add a sample of about
  one shard: mentions first, then the nearest by dependency distance, then
  the cheapest. A CI or toolchain fence does not hide either.
- E2E has a budget of estimated profile seconds and at most four shards.
  Whatever does not fit is deferred to Batch, which still runs the complete
  impacted set. The plan step's summary lists the selection and what it
  deferred.
- Docs-only PRs select nothing and stay fast. The aggregate requires each
  selected lane to succeed and each unselected one to be skipped.

## Full CI on main

- `ci.yml` uses a full plan on `main`: every test lane, deployment artifacts,
  the artifact runtime and the release images. With `MAIN_CI_DEFERRED=true`,
  ordinary pushes wait for the cadence in
  [merge-batcher.md](merge-batcher.md#main-ci-cadence); Version merges always
  run in full on their own push.
- Every main run has its own concurrency group (`ci-<run id>-<attempt>`) and is
  never cancelled or replaced once it has started, so each tested SHA keeps its
  own run and receipt. Runner capacity, not workflow concurrency, decides how
  many run at once.
- The API image is the only job behind a protected environment
  (`public-release`). Its `release-image-validation` prerequisite checks every
  other lane first, so approval is requested only after tests, contracts and
  deployment artifacts passed, and a red run finishes red without waiting.
  The canary agent it serves is compiled unsigned beside the lanes in
  `api-agent-bake` (no secrets, no registry access), so the approval wait
  overlaps that compile; after approval the API job verifies each bake's
  digest, signs it, and builds, pushes and attests the image itself.
  `main-approval-superseded.yml` cancels older parked approvals, keeping the
  newest five, anything under three hours old and the current `main` SHA.
- Scheduled runs do not publish canary images. Release candidates come from
  successful `push` runs, including a re-run of a deferred push.

## Full-green receipts

When the full aggregate, deployment and image jobs succeed and landed content
is verified, CI publishes a `Full CI` status on the exact `main` SHA and a
`full-green-main-<SHA>` JSON artifact. Find the newest with:

```bash
bun scripts/ci/latest-green-main.ts
```

It returns JSON, never a moving branch name. Release tooling still verifies
`main` ancestry, the exact successful run, image receipts and source admission.
A missing receipt is an error, not permission to use the latest `main` head.

## Landed-content checks

Every push to `main` runs `merge-content.yml`
(`scripts/ci/verify-merge-content.ts`). It recomputes each first-parent merge
with `git merge-tree`, and each squash commit titled `... (#N)` from its parent
and PR #N's head, then compares the complete tree, so a dropped or altered
change is detected. Other single-parent commits are reported as unverified,
never attested. The full-green gate also audits every landing since the
previous full-green SHA, so deferring CI cannot hide a content failure from
release evidence. A mismatch is an incident: stop the batcher
(`MERGE_BATCHER` to anything else), investigate and repair through a PR.

## Version PRs and release admission

Version PRs are opened with `GITHUB_TOKEN`, which starts no pull request
workflows, so `open-version-pr.yml` dispatches both their authenticated full CI
and PR CI on the exact head. With PR CI green and `queue-ready` added, they land
through the batcher alone, as a true merge commit, because release provenance
needs it.

The same holds for every PR a workflow here opens with `GITHUB_TOKEN`, such as
the browser-engine and Grok client pin refreshes. PR CI accepts a
`workflow_dispatch` run for a PR whose branch is in this repository and whose
author is `github-actions[bot]`, and only on its exact head. To give such a PR
CI, run `gh workflow run pr-ci.yml --ref <branch> -f pr_number=<n> -f head_sha=<head>`.

Release source admission accepts an exact-head merge onto a moving `main` only
when the merge keeps that head, the integration base keeps the reviewed base,
and the reviewed file delta equals the landed delta. Extra or overlapping
changes, incomplete trees and missing ancestry fail. Production promotion
(`hotfix/*` and `main` into `production`), canary dispatch and image admission
are separate and unchanged.
