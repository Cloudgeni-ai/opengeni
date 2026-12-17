# Contributing To Opengeni

Thanks for considering a contribution.

## Development Setup

1. Install the exact Bun version in [`.bun-version`](.bun-version), Git, curl, rustup, a C build toolchain, and Docker. See the [local prerequisites](README.md#quick-start).
2. Copy `.env.example` to `.env`.
3. Fill in the required `OPENGENI_*` values for the workflow you want to test.
4. Start the full local stack:

```bash
bun run dev
```

[`docs/local-development.md`](docs/local-development.md) covers manual startup,
configuration, the native (no Docker) path, and the web-app walkthrough.

## Toolchain

Package manager is Bun everywhere (one intentional npm exception for release publishing).
Typechecking and declaration emission run on exact-pinned `tsrs`, including compiler
fixtures and packed-consumer checks. TypeScript dependencies remain only where metadata
or editor/framework compatibility requires them. See
[`docs/toolchain.md`](docs/toolchain.md) for what runs typecheck/lint/format and why.

## Checks

Run the normal PR check before opening a pull request:

```bash
bun run check
```

For quick local iteration, run:

```bash
bun run typecheck
bun run test:unit
```

`bun run test:unit` stops at the first failing file and reports how many files it
skipped. To run every unit test file and get a list of all failures, use
`bun run test:unit:all`.

For broader changes that touch persistence, orchestration, sandboxing, or the web/API boundary, also run:

```bash
bun run test:integration
bun run test:e2e
```

## Issues

Open issues with the bug report or feature request form. Every issue says why it
matters: who is affected and what it blocks or costs, with a use case or a
measurement where you have one. That reason is what we prioritize by; an issue
without one may be closed. Issues filed from the CLI or API skip the forms, so
include a "Why it matters" section yourself. Report vulnerabilities privately as
described in [SECURITY.md](SECURITY.md).

## Pull Requests

- Keep changes focused.
- Main merges go through the [merge batcher](docs/merge-batcher.md): run the
  relevant local suites, get review, then add `queue-ready` or turn on
  auto-merge. Batch green is not release green; main's cadence CI is.
- Include tests for behavior changes.
- Update README or docs when setup, public API, configuration, or user-facing behavior changes.
- Do not commit secrets, local `.env` files, generated credentials, or private infrastructure details.
- Keep a reviewable candidate head frozen while CI and review run. Ordinary PRs
  into `main` do not run freeze-head source admission; that check is for
  `hotfix/*` into `production`. If `main` advances, verify mergeability and
  material compatibility; do not merge or rebase unrelated `main` commits into
  the branch solely to make it look current.
- Treat candidate/version labels as substantive source revisions. Base-only
  evidence refreshes stay on the same head. Change the head only for a source
  defect, actual conflict, or material semantic incompatibility.
- PR CI in [`.github/workflows/ci.yml`](.github/workflows/ci.yml) checks out
  the exact PR head, not GitHub's synthetic merge commit. Closing and reopening
  an unchanged PR starts another run of the same source; it does not incorporate
  fixes from a newer base. Keep current-main integration evidence separate from
  exact-head CI evidence.
- Workflow-owned registry regressions run from the exact workflow revision, even
  when a frozen candidate predates them. Candidate builds, impact and admission
  retain exact candidate authority; incomplete tooling and failed tests never
  become capability-based skips.
- Before retrying a failed check, inspect its failing leaf and checkout SHA.
  If the candidate contains a real defect already fixed on `main`, apply the
  necessary scoped correction to the candidate and run review and CI on that new
  head. An unchanged-head retry needs evidence of a transient failure, not an
  expectation that moving `main` changed the tested source.

## Keeping Docs True

Use [`docs/README.md`](docs/README.md) as the docs map. If you move or rename files or packages, run `bun run check:docs-refs` and fix the current-tier references it reports. New packages need a package README plus an update to the [`docs/architecture.md`](docs/architecture.md) package table. New embed surfaces or ports belong in [`docs/embedding.md`](docs/embedding.md). New processes or commands belong in their canonical home from the docs map; link there instead of copying volatile details into multiple docs. The public product docs at docs.opengeni.ai live in [`docs-site/`](docs-site/README.md) and are deployed by Mintlify from `main`; update them in the same change when user-facing behavior they describe moves.

## Release / Publishing

Release and publishing guidance starts here; executable truth lives in [`package.json`](package.json) and the workflow files under `.github/workflows/`. When publishable packages change, keep changesets, package manifests, and the release workflow expectations aligned.

### Release credential boundary

Store release credentials as **environment secrets**, never repository-wide
secrets. Configure required human reviewers and disable administrator deployment
bypass on each credential-bearing environment. Restrict deployment branches to
`main`; `agent-release` additionally admits the `agent-v*` tag pattern and
`desktop-release` the `desktop-v*` tag pattern (tag rules, not branch rules).
Review tagged source before approving its signing job.

| Environment | Secret names | Consumers |
| --- | --- | --- |
| `package-release` | none (npm trusted publishing) | Canary, stable, CLI and explicit package publication |
| `production-release` | none (npm trusted publishing) | Verified official release |
| `embedded-release` | none (npm trusted publishing) | Embedded release |
| `agent-release` | `OPENGENI_AGENT_MINISIGN_KEY`, `APPLE_ASC_KEY`, `APPLE_CERT_P12`, `APPLE_CERT_PASSWORD`, `APPLE_DEVELOPER_ID` | Agent build and publication |
| `desktop-release` | `APPLE_ASC_KEY`, `APPLE_CERT_P12`, `APPLE_CERT_PASSWORD` | Desktop signing and notarization |
| `public-release` | `OPENGENI_AGENT_MINISIGN_KEY` | Release candidate and exact-main CI agent bake |

The CI API-image job selects `public-release` only on a `push` to `main`.
All other CI events select `ci-build`, which must contain **no secrets** and
requires no release approval. Do not approve a release merely to unblock a PR.
Other jobs already using `public-release` also inherit its approval requirement.
Environment approval happens before the job can access its environment secrets;
the existing repository-level copies must be removed to establish this boundary.
Repository administrators and organization owners can still change environment
configuration, so this does not isolate credentials from administrators.

Secret migration must preserve the exact existing values. GitHub does not expose
them through its read API: use the original secure store, or a reviewed one-time
transfer that seals each value to the destination environment's public key on the
runner. Only sealed ciphertext may leave that runner. Verify destination secret
metadata before deleting source entries, and remove one-time transfer workflows
and artifacts afterward. Never print values or commit them to Git.

### npm trusted publishing

Every npm write uses [npm trusted publishing](https://docs.npmjs.com/trusted-publishers):
the job's GitHub OIDC identity is exchanged for a short-lived token that can
write one package. No environment or repository holds an npm token, so nothing
credential expires or leaks between releases. The npm environments still require
approval: npm trusts a write only from the named workflow file **and**
environment.

[`scripts/npm-trusted-publishing.ts`](scripts/npm-trusted-publishing.ts) lists
the trusted publishers (`NPM_TRUSTED_PUBLISHERS`); its test keeps the list equal
to the workflows that write to npm. Print the configuration every publishable
package needs with:

```sh
bun scripts/npm-trusted-publishing.ts matrix
```

Each row is a package, this repository, a workflow file, its environment and
the permissions. On npmjs.com, add one GitHub Actions trusted publisher per row
under the package's **Settings**, allowing publishing; allow **npm dist-tag**
only on `publish-stable.yml`, which moves `latest` back onto an
already-published version. Then set **Publishing access** to the option that
requires two-factor authentication and disallows tokens; trusted publishing
still works with it.

Before its first write, every publishing job exchanges an OIDC token for each
package it may publish (the canary publisher does the same in-process). A
package that does not trust the job fails the run before anything reaches npm,
naming the package. The best-effort unscoped `opengeni` CLI only warns, except
in `publish-cli.yml`. The npm CLI must be 11.5.1 or later (11.21.0 or later for
`npm dist-tag`), so these jobs pin Node 24.24.0, which bundles npm 11.21.3.

**New packages.** npm configures trusted publishers only on packages that
exist. Before a release first includes a new publishable package, an npm org
owner with two-factor authentication publishes a `0.0.0` placeholder by hand
(a `package.json` with only `name`, `version`, a `description` and a README),
deprecates it (`npm deprecate <name>@0.0.0 "Name reservation; install a
release"`) and adds the package's rows from the matrix. Until then the
preflight stops every publication that includes the package.

**First publish within two days.** npm keeps a newly added trusted publisher
*pending validation* until a publish through it succeeds, and
[expires it](https://docs.npmjs.com/trusted-publishers#trusted-publisher-configuration-expiry)
if that does not happen within two days. A validated publisher stays valid.
Canary publication runs often enough to validate the `publish-canary.yml` rows,
but rows for workflows that run rarely (stable, package, CLI, release and
embedded publication) can expire before their first run. An expired row acts
like a missing one: the preflight stops the run before any write. To recover,
delete the expired publisher under the package's **Settings**, add it again
from the matrix, and run that workflow within two days.

There is deliberately no fallback npm token: npm is retiring tokens that
bypass two-factor authentication for direct publishing, a token reintroduces
the expiry this setup removes, and the preflight already fails loudly before any
write when trust is missing.

`main` is the daily integration branch. GitHub's default branch stays `main`. `production` is the official source pointer, not a live-cluster deploy. Staging pins already-baked `canary-sha-<commit>` images from a `main` SHA; it does not auto-deploy on merge.

**Promote `main` → `production`:** open a GitHub PR with base `production` and compare `main`. Merge with a **merge commit** (never squash, never GitHub rebase-and-merge: both rewrite SHAs and poison the next promote). The extra merge commit lives only on `production`. The next ship is the same PR shape again. Do not PR `production` back to `main` just because of that merge commit. Do not force-push `production`.

**Hotfix (urgent fix to production):** a merged hotfix can always be shipped
without waiting for a release and without rolling back. Follow
[Ship an urgent fix to production](https://github.com/Cloudgeni-ai/opengeni-ops/blob/main/docs/runbooks/ship-urgent-fix.md):

1. Branch `hotfix/<name>` from `production`, PR it into `production`, get an
   approving review of the exact head from someone other than the author, and
   merge with a merge commit. Put the changeset in the forward-port, not here.
2. In opengeni-ops run `bun run release:hotfix -- --pr <number>`. It builds the
   candidate with `release-candidate.yml` `lane=hotfix` (pending changesets are
   allowed; the chart version is `<live version>-hotfix-<sha12>`) and rolls
   production forward through the ordinary release operator.
3. Open the forward-port PR into `main` at the same time (the same patch plus
   the changeset) and land it through the batcher, so the next ordinary release
   ships it.

**Official cut:** dispatch `open-version-pr.yml` on `main` (or set `VERSION_PR_ON_PUSH=true`). Merge the Version PR, promote that SHA to `production`, then `workflow_dispatch` the evidence-bound candidate / acceptance / publication workflows. Do not commit version bumps onto `production`. Official source ancestry is `origin/production`. The `production` pointer already exists; do not recreate it and do not force-push.

**Staging:** dispatch `staging-canary-dispatch.yml` with any `main` SHA whose `canary-sha-*` tags already exist. Pending changesets are allowed. Missing tags fail closed; do not rebuild unsigned `:ci` images.

**Canary packages:** dispatch `publish-canary.yml` on `main` with an exact
`source_sha`. Selecting the workflow's own commit retains the ordinary publication
path. An older source must be an ancestor of that frozen controller, an exact
merged PR commit into protected `main`, and have successful latest exact-source
main-push CI including Typecheck and unit tests, Deployment artifacts, and Workload
image builds. PR heads, foreign repositories, unmerged commits, incomplete CI,
failed/cancelled checks and unprotected branches are refused before source code
executes. `package-release` environment approval remains in force.

The controller stays at its real GitHub workflow SHA; a separate admitted-source
worktree supplies the frozen manifests, build scripts and tarballs. Both use the
same pinned Bun version, with separate frozen-lockfile installs. Current-head
publication retains automatic npm provenance. Ancestor publication signs a SLSA
statement with Sigstore, identifying the actual controller and selected source as
distinct resolved inputs and the exact tarball SHA-512 as subject. The official
publishing library verifies this supplied bundle before its registry write. Never
override `GITHUB_SHA`, dispatch an untrusted workflow, or relabel controller bytes
as source bytes. Source admission evidence and source-named Site pins are retained.
The successful publisher run's head is the controller, not necessarily the source;
consumers must select `site-package-versions-<source_sha>`, not infer source from head.

The trusted publisher is bundled from `scripts/publish-canary-node.ts` by Bun,
then executed by pinned native Node 22.20.0. Build/pack subprocesses still use Bun.
This is necessary for the official Sigstore/TUF verifier: Bun 1.4.0 rejects the
default ECDSA digest used by its trust-root signature verification. The offline
regression verifies the real packaged TUF root and rejects a tampered root; no
signature checks, keys or thresholds are overridden. Signed source bundles are
retained in `canary-source-provenance-<source_sha>` and linked by byte count and
SHA-256 from the V2 custody records before write intent. They are signing evidence,
not registry acceptance. Sanitized write diagnostics never change `WRITE_UNKNOWN`.

Ancestor source signing permits at most six complete attestation attempts for
allowlisted transient Rekor transport/HTTP failures, with backoff from 2s doubling
to 30s and
the existing 30s per-request timeout. This includes a reset while reading a
successful HTTP response body, outside Sigstore's own HTTP retry boundary.
An uncertain Rekor append may already exist; a fresh signature for the identical
statement may add another log entry. Only the returned, retained bundle passes
through official verification before npm PUT. Identity, certificate, evidence and
permanent HTTP failures are not retried. npm writes are resent only as described
below;
exhausted signing stops before that package's write intent, without undoing
earlier acknowledgements or making an incomplete cohort reconcilable. After a
controller repair, the lifecycle owner may dispatch the normally merged current
controller with the same admitted `source_sha` and a fresh run/version; do not
rerun the old controller or replay any partially published version.

It publishes `{next-patch}-canary.N` with dist-tag `canary` (committed `1.0.0`
publishes `1.0.2-canary.N`, skipping a retired patch), without consuming changesets
or moving an existing `latest` tag. Registry first-publication behavior is unchanged.
Each canary manifest records its exact source commit as `gitHead`
(`npm view @opengeni/sdk@canary gitHead`). `canary` only moves forward through main
history: when the source does not descend from the source of the version `canary`
names now (a staging deploy of an earlier commit, a late dispatch or a re-run
attempt), the run still publishes its exact versions for pinning, but under
dist-tag `canary-backfill`, and `canary` stays on the newer source. A canary
published before sources were recorded does not hold the tag back; a source order
Git cannot establish fails before any write.

All archives are packed and frozen before the first write. Each topological
publication retains an intent and a positive library HTTP acknowledgement before
the next write; the library's own HTTP retries are disabled. Acknowledgements are
not independent signed-byte acceptance.

A write whose outcome is uncertain (timeout, 5xx, 429, transport or Rekor error)
is resent at most three times, after 5s, 15s and 45s, and each resend is the same
frozen archive under the same version. That version is unique to the workflow run
and attempt, so a resend is idempotent: npm either accepts it or answers that it
already holds the version. Before each resend the publisher rereads the registry:
an identical served archive counts as the write (`WRITE_PRESENT`), a different
archive or a moved stable tag fails. A version conflict on a resend while npm does
not serve the version yet also counts as `WRITE_PRESENT`; `confirm` still requires
every version served with this archive's integrity, canary tag and provenance.
A resend starts only if it can finish within 15 minutes of the start of the write
phase, so the 30-minute `publish` job is not cut off mid-write. A conflict on the first write
(even when npm serves an identical copy), a definitive refusal (400-404,
`ENEEDAUTH`, `EOTP`, `EUSAGE`, `EPRIVATE`, `EUNSCOPED`, `EBADSEMVER`,
`EPACKAGEEXTENSIONS`, `EAUTHIP`, a failed trust root), an npm answer without
confirmed provenance, or exhausted resends stop with the write unknown. Each failed
attempt records `WRITE_UNKNOWN` with its attempt and sanitized diagnostic and prints
one line with the package, attempt and diagnostic; each resend records
`WRITE_RETRY`. A cohort with resent writes is not eligible for receipt-only
reconciliation. Bounded safe
receipts survive ordinary workflow failure, retained per attempt as
`canary-publication-receipts-<source_sha>-<attempt>`; a lost runner can still lose
its artifact. Existing versions are never repaired in place.

npm accepts each write with `202 Accepted` and processes it afterwards; the version
is unreadable until then. That usually takes 5-25 minutes for the largest archives
and once took 55 minutes (December 2026). The `publish` job therefore ends after the
acknowledged write phase and hands its frozen cohort (names, versions, previous
`latest`, SHA-512 integrity) to the credential-free `confirm` job as a job output.
`confirm` polls each still-invisible version with backoff (5s doubling to one
minute) for one 90-minute window, treating timeouts, 429 and 5xx as "not yet".
Once every version has been seen it rereads the complete cohort, preserving the
latest, archive integrity, canary tag and provenance checks, and only then uploads
`site-package-versions-<source_sha>`. A canary tag already moved to a later canary
is accepted; an older one is still pending. A backfill publication is confirmed the
same way through `canary-backfill`. Waiting reads keep one observation
record each; the final complete-cohort reread retains full response custody in
`canary-confirmation-receipts-<source_sha>-<attempt>`. If npm needs longer than
one window, re-run the failed `confirm` job: it reuses the publish job's output,
publishes nothing and turns the same run green. A moved `latest`, different
integrity or invalid identity fails immediately. Polling selects the current
dist-tags document and the exact immutable version manifest rather than unrelated
historical versions. Pre-write discovery and occupied-version/stable-tag guards
still use their existing metadata path.

**Receipt-only recovery:** after a failed canary workflow has acknowledged its
entire cohort, `reconcile-canary-publication.yml` can observe that exact source,
run and attempt without publishing again. The protected current controller reads
historical source only as immutable JSON data. It requires the original provider
failure, absent Site artifact, bounded receipt artifact, complete linked positive
acknowledgements and zero unknown writes. It verifies actual archive/manifest
hashes and official GitHub provenance, then runs the shared metadata poller and
final complete-cohort reread. Unknown writes, expired/ambiguous artifacts,
unsupported producer protocols, changed latest or a canary tag older than the
publication fail closed; this command cannot repair tags, rebuild packages or
dispatch another run. It applies only when the publish job itself failed after
acknowledging the whole cohort. When only the `confirm` job failed, re-run that
job instead; reconciliation holds and says so. Every hold records and prints its
exact reason (`RECONCILIATION_HELD.reason`).
This verifier supports only same-source receipt protocol V1. Ancestor publication
records truthful split-source V2 identities; if it fails, retain those receipts and
stop for a separately reviewed V2 recovery path. Do not feed them to V1 recovery,
manufacture a failed canonical run, replay unknown writes, or rewrite the source.
After diagnosis and independent review, an authorized release owner may explicitly
supersede an incomplete publication with a fresh workflow run and its new unique
version. That does not repair or relabel the old unknown write, and must not reuse
its version. There is no automatic retry or continuation of an unknown cohort.
Its immutable ops producer closure must be explicitly audited and re-pinned when
publisher/controller code changes; new hashes are never implicitly trusted.
The new `canary-publication-reconciliation-*` receipt and
`reconciled-site-package-versions-*` artifact retain both controller and failed
origin identities and set `promotionEligible: false`. They never replace the
failed publisher conclusion or masquerade as its missing Site artifact.
Consumers need explicit manual staging authority for this distinct contract;
normal production, promotion, scheduling and image/source checks remain mandatory.
Additional archive/provider GETs have a separate 15-minute stage deadline and
finite byte/request quotas. Metadata still has one 180-second/256-GET/four-parallel
phase with its original custody caps. Official `gh attestation verify` retains
its default public-good TUF trust fetches outside the controlled GET byte quota;
each verifier child, stdio and cache is bounded separately.

In GitHub Actions, `N` has a floor derived from the workflow run ID and attempt
(`run ID * 1000 + attempt`), so retries do not reuse versions hidden by stale
registry tags or staged publication. A visible version at or above that floor
rejects a superseded attempt: dispatch a new workflow instead of retrying the
older one. Fixed package groups remain aligned. An admitted retry publishes a fresh set rather than
overwriting or removing any partially published versions.

**Lockstep versions.** Every published `@opengeni/*` package, and the unscoped `opengeni` CLI, is in one Changesets `fixed` group and always releases at one shared version (the line restarted at `1.0.0`); the CLI is published best-effort (`scripts/publish-unscoped-first.ts`): if npm refuses it, the release warns and continues, and it is never part of release candidates, expected package sets or canary cohorts; a new published package must join that group (`scripts/release/lockstep-version.test.ts` enforces it). Published manifests pin sibling packages exactly (`workspace:*` becomes the exact version), so consumers install every `@opengeni` package at the same version. The retired pre-reset line already burned some 1.x versions (for example `@opengeni/contracts@1.0.1`, `@opengeni/runtime@1.4.2`); `bun run changeset:version` runs `scripts/release/lockstep-version.ts`, which moves the whole group to the next free patch when the computed version is one of them (`1.0.1` → `1.0.2`), and rewrites the new CHANGELOG heading. The retired list in that script is closed history; never publish an `@opengeni` version by hand.

A publish-coherence rule learned the hard way:

- **Merging a Version PR only creates versioned source; it does not publish.** GitHub branch protection may still require a review to merge into `main`. Ordinary candidate and operator admission bind the merged associated PR, not a later GitHub `APPROVE` or structured PASS body. Merge deliberately, then run the evidence-bound candidate, acceptance, and release workflows for that exact retained source.

### Registry dependency export smoke

`bun run test:publish-consumer` proves a local release train: its sibling tarballs
and overrides intentionally do not prove compatibility with published dependencies.
Build packages, then run `bun run test:effective-dependency-exports` before
publication with Node/npm available. Candidate packing uses `npm pack` with
scripts disabled to preserve publication file/ignore semantics. This stages
the selected consumer dependency closure and exposes ordinary npm range
resolution through a read-only loopback registry: existing dependency versions
use integrity-checked immutable npm tarballs, while genuinely new versions use
the cut's candidate tarballs and their pending stable `latest` tags. Each root
consumer installs its locally packed candidate, including when that root's
version already exists on npm, so registry root bytes cannot hide local imports.
Shipped source, semantic manifest, and non-generated asset drift without a new
version fail. Order-insensitive JSON metadata is normalized; conditional
`exports`/`imports` order is preserved. No workspace links or install overrides
substitute an invalid range.

Generated `dist` `.js`/`.d.ts` files and matching maps outside asset subtrees are
not required to be byte-identical to a published build: the current tsup entry
expansion can depend on filesystem ordering even for identical source. This does
not assert compiled runtime equivalence or replace a reproducible-build check. The export
proof instead runs the actual local root build against immutable published
dependency bytes. Source drift is only detectable for source files actually
shipped in the package; extending generated-output or build-input provenance
checks is separate work.
Frozen Version PR CI and stable publication run this effective guard before any
publish. Ordinary PRs run the hermetic regression because pending changesets do
not yet represent frozen package versions.

The hermetic regression is workflow-owned tooling: CI checks out the immutable
`github.workflow_sha` separately, installs its frozen dependencies, and uses its
Bun pin. It still runs when an older exact candidate predates the guard files.
Missing tooling declarations, tests or helpers and failing tests fail the job
rather than skipping coverage.
The candidate checkout, impact plan, builds, and effective Version-PR closure
remain bound to the selected candidate, with its Bun pin restored afterward.

`bun run test:registry-dependency-exports --candidate` packs each selected package
separately and installs only its declared registry dependency closure, without
sibling candidates, links, or overrides. Build packages first. `--published-source`
instead installs exact workspace versions from npm; `--published` checks current
`latest`, or use `--package @opengeni/react@<version>` to reproduce a historical failure.

Every stable publication route uses the shared `release:publish` prepublication
guard with its admitted publication set. The stable workflows additionally run
registry-only candidate and exact-published modes **after** registry reconciliation.
These postpublication checks fail on an incoherent published closure but do not
undo an npm publish.
Running a registry-only candidate before its prerequisite versions are published
fails intentionally, so this is not a pre-publication gate for an unpublished
release train. Ordinary CI runs the hermetic missing-export regression.

Both modes test normal resolution and the lowest **published** compatible version
of each direct `@opengeni/*` runtime dependency; the effective mode also admits
genuinely new versions from the intended publication set. Browser Vite builds
retain all exports of the selected client entrypoints; Node imports cover the Connect,
contracts, SDK, and Codemode profiles. Initial coverage is bounded to the explicit
profiles in `scripts/test-registry-dependency-exports.ts`: not every package,
subpath, conditional export, intermediate semver version, optional peer behavior,
third-party minimum, native runtime, or computed dynamic import is proven. Add
profiles and regression fixtures when extending the supported closure.

## Code Style

- Prefer existing repository patterns over new abstractions.
- Keep public API and contract changes explicit.
- Treat agent activity retries carefully because model calls, sandbox commands, GitHub operations, and cloud-provider actions can be side-effectful.

## Migration Authoring

- Migrations must be schema-agnostic: they run under a caller-selected schema/search path. Use `current_schema()` in policy/guard queries, and never pin Opengeni tables to `public` or issue `SET search_path` inside a migration.
- `opengeni_app` grant blocks must also be schema-agnostic: use `current_schema()` with dynamic SQL (`EXECUTE format(... %I ...)`) instead of `IN SCHEMA public`, and include default privileges when future tables or sequences must inherit app-role access.
