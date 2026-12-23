# Pull requests, merging and releases: rules

Read this before you change this area. Background: `docs/merge-batcher.md` and `CONTRIBUTING.md`.

## Merging to `main`

Follow [`docs/merge-batcher.md`](../merge-batcher.md). To land a PR, mark it
ready with native auto-merge (`gh pr merge --auto --squash`) **or** the
`queue-ready` label; either suffices. The merge batcher takes it once **PR CI**
has passed on its exact current head, tests it together with other ready PRs on
a `batch/<id>` branch (CI runs exactly what the combined change affects,
including integration, end-to-end and browser lanes) and lands each PR as one
squash commit, so the PR shows as merged. Agent comments, VM attestations and
reviewer session UUIDs are not admission requirements, and the batcher adds no
human or agent approval gate beyond the repository's protection policy.

The batcher is the **only normal path to main**. Do not squash or merge a PR to
main directly, use `--admin`, call a merge API or push main. Do not create,
update or delete `batch/*` or `batch-build/*` branches, or rerun or cancel their
CI: the batcher retries failed jobs once and splits a failing batch to find the
PR that broke it. A PR removed from the queue gets a comment saying why; fix it
and add the label again. Do not rebase or merge main into a PR merely because
main advanced: the batch tests the combined tree. A conflict with main is the
only reason to update the branch. Version PRs and PRs that change `.github/`,
`scripts/ci/` or `scripts/batcher/` always land in a batch of their own, and
changes to the batcher or its CI control files need explicit independent review.

Batch-green is not release-green. `main` runs the full suite (every lane plus
release images) on a cadence, at most every 30 minutes while it changes, not on
every push; see "Main CI cadence" in the runbook. Releases require full main CI
on the exact released tip, with verified Version ancestry and matching image
provenance. When recovering a release candidate, use **Re-run all jobs**: the
Full CI and canary image receipts must belong to the same attempt.

Budget/threshold increases, newly skipped tests and reduced coverage must be
explicit in the PR description, labelled `test-policy-change`, and confirmed in
independent review. Never conceal a failing check by weakening it.
The documented `hotfix/*` → `production` incident lane stays separate; ordinary
main changes never bypass the queue. An exceptional main action needs the
incident owner's explicit authorization, with the reason and evidence recorded.

If full main CI goes red, find the culprit against the last fully green SHA and
fix it forward promptly with a PR labelled `queue-ready` and `queue-priority`,
which is tested ahead of other batches. Do not leave main red. One cadence run
can contain several PRs: the newest PR is not automatically the culprit.
Cancelled runs are not failures.

## Pull requests while `main` moves

Treat a candidate as an immutable semantic source revision, not as a snapshot of
the latest protected branch. Create the branch from current `main` initially,
then keep the exact head frozen while CI and review run. Ordinary PRs into
`main` use targeted local checks without pull-request CI; post-merge CI remains
enabled. Freeze-head source admission runs only for
`hotfix/*` PRs into `production`.

- A protected-branch advance alone is **not** a source revision, does not
  invalidate a head-bound review, and must not produce another candidate label.
  “Current-main compatible” means that the frozen head's patch and
  resulting merge tree have been checked against current `main`; it does not
  mean that current `main` must be an ancestor of the candidate head.
- When `main` moves, leave the source branch untouched. Inspect provider
  mergeability and have the merge authority prove the fresh latest-main
  conflict, patch-equivalence, protected-path, migration/generated-file, and
  targeted compatibility checks. Do not merge or rebase unrelated `main`
  commits into the branch solely to make it look current.
- Mutate the candidate only for a source defect, an actual merge conflict, or a
  material semantic incompatibility that requires source changes. Record that
  reason explicitly.
- A structured release-review artifact that explicitly binds a reviewed base
  may need replacement evidence when that selected base identity changes. That
  evidence refresh stays on the same candidate head.
- Watchers and continuation goals must say “verify compatibility without source
  mutation.” They must never direct a source owner to “reconcile again” merely
  because `main` advanced. Candidate/version numbers count substantive source
  changes only.
- Run independent review as soon as the candidate is ready; CI and review may
  proceed concurrently, while merge still waits for both.

## Promotion and hotfixes

Promote `main` → `production` with a merge-commit PR (never squash / never
GitHub rebase-and-merge). Hotfix PRs into `production` keep freeze-head
admission; see `CONTRIBUTING.md` § Release / Publishing.
A merged hotfix ships with `bun run release:hotfix -- --pr <n>` in opengeni-ops
(runbook: [Ship an urgent fix to production](https://github.com/Cloudgeni-ai/opengeni-ops/blob/main/docs/runbooks/ship-urgent-fix.md)). Never roll back a release
because a hotfix "can't be deployed"; roll back only when no image can be built.

See the hotfix admission contract in
`.github/workflows/source-admission.yml`, `scripts/check-source-admission.mjs`,
and `scripts/check-source-admission.test.ts`. Do not reintroduce an
exact-current-tip ancestry requirement in prompts, goals, documentation, or
operator procedure.

## Canary publication

Canary publication freezes all archives before writing, retains each intent and
HTTP acknowledgement, then checks the cohort with bounded read-only receipts.
Receipt polling reads current tags and the selected immutable version, not full
package history; both requests share the original deadline, GET quota and custody
caps, including the final complete-cohort pass. Pre-write discovery stays unchanged.
Unknown writes never replay automatically. Site pins and independent signed-byte
acceptance remain separate gates; see `CONTRIBUTING.md`.

Acknowledged canary receipt recovery uses
`.github/workflows/reconcile-canary-publication.yml` and
`scripts/reconcile-canary-publication.ts`. It is a separate protected GET-only
controller, reads historical publisher source as data, and preserves the failed
origin and absent Site artifact. Only complete positive acknowledged cohorts are
eligible; unknown writes never replay. Distinct linked receipts and Site pins are
nonpromotable and require explicit manual staging consumer authority. Do not relax
the canonical receipt verifier's source equality, production or scheduled release guards.
Canary publication is two jobs: `publish` writes with credentials and hands the
acknowledged cohort to the credential-free `confirm` job, which waits for npm's
asynchronous processing and uploads the Site pins. When npm is slow, re-run the
failed `confirm` job; reconciliation is only for a failed `publish` job.
Exact-source canary publication may select a normally merged protected-main ancestor
with successful exact-source CI through `scripts/canary-source-admission.ts`.
The trusted current-main controller stays checked out separately, and supplied
Sigstore provenance identifies both it and the selected package source without
overriding GitHub identity. Split-source receipt protocol V2 is deliberately not
accepted by the canonical V1 reconciliation verifier. See `CONTRIBUTING.md`.
The publisher entrypoint is bundled by Bun and executed by pinned native Node;
package builds and packing remain on pinned Bun. Do not run TUF verification
under Bun 1.4.0: its missing default ECDSA digest rejects the real Sigstore root.
Never bypass root signatures or change their threshold to accommodate a runtime.
