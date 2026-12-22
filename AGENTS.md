# Agent / automation notes (Opengeni)

This repository is a clean TypeScript/Bun stack. The public API is session-based.

> **Start here for orientation: [`docs/architecture.md`](docs/architecture.md).** It is the canonical whole-system map — what Opengeni is, the load-bearing invariants, the current workspace layout, the major ownership boundaries, and the _"if you're changing X, read Y first"_ routing index. Read it before navigating an unfamiliar area, and **keep it current**: if your change adds/removes/renames an app, package, example workspace, or sandbox backend; alters an architectural invariant, the data-flow, or the session/turn lifecycle; or changes which file is canonical for a change area — update `docs/architecture.md` in the _same_ change. A stale map is a bug. (This file, AGENTS.md, owns _how to run and operate_ the stack; architecture.md owns _how the system is shaped_.)

When the user says **"start the dev server"**, **"spin it up"**, or **"run the full stack"**, they mean the steps under **Full local stack**.

## Full Local Stack

The stack means everything needed to run the Hono API, React web app, Temporal worker, Postgres event store, Core NATS realtime bus, Temporal service, and configured OpenAI Agents SDK sandbox backend.

1. Start the full local stack:

   ```bash
   bun run dev
   ```

   This first validates the pinned host Bun and selected backend prerequisites, then installs dependencies, prepares runtimes, starts infrastructure, runs migrations and the runtime posture check, and starts API, worker, and web processes. A local sandbox image is built only for the Docker sandbox. `bun run dev:check` checks prerequisites without starting services. `scripts/run-development-stack.ts` owns a per-project OS-backed lock before generated environment or role changes; a second launcher must use the existing run or stop it first. The first launch may spend several minutes preparing runtimes; wait for the aggregate readiness message, then verify the rendered app and a real agent task when a model is connected.

Manual equivalent:

1. Install dependencies:

   ```bash
   bun install
   ```

2. Start infrastructure:

   ```bash
   docker compose up -d postgres nats temporal garage
   bun scripts/dev-native-storage.ts provision .
   bun run db:migrate
   bun run db:provision-roles
   ```

3. Build the local sandbox image when using Docker sandbox:

   ```bash
   docker build -f docker/sandbox.Dockerfile -t opengeni-sandbox:local .
   ```

4. Copy `.env.example` to `.env` and configure at least:

   - `OPENGENI_DATABASE_URL`
   - `OPENGENI_NATS_URL`
   - `OPENGENI_TEMPORAL_HOST`
   - `OPENGENI_STARTUP_DEPENDENCY_RETRY_*` when dependencies need longer startup windows
   - OpenAI or Azure OpenAI credentials
   - `OPENGENI_SANDBOX_BACKEND` (see Sandbox Notes for the full backend list; `local` is the default for local dev)
   - sandbox preparation profiles / env allowlist when needed

5. Start long-running processes in separate terminals:

   ```bash
   bun run dev:api
   bun run dev:worker:control
   bun run dev:worker:turn
   bun run dev:web
   ```

   The control and turn workers poll separate Temporal task queues; both must run
   or sessions are accepted but never execute a turn.

Default URLs:

- API: `http://127.0.0.1:8000`
- API health: `http://127.0.0.1:8000/healthz`
- Web: `http://127.0.0.1:3000`
- NATS monitor: `http://127.0.0.1:8222`
- Temporal gRPC: `127.0.0.1:7233`

`bun run dev` is per-worktree: infrastructure project = directory basename (main checkout dir `opengeni` → `opengeni-main`; override with `OPENGENI_COMPOSE_PROJECT`; derivation in `scripts/dev-stack-project.sh`), free host ports (ignore copied `.env` pins unless `OPENGENI_PIN_PORTS=1`), loopback URL rewrite including `nats://`, `.env.runtime` overlay. API, web, and published Docker infrastructure ports bind `127.0.0.1` unless `OPENGENI_DEV_BIND_HOST=0.0.0.0` deliberately exposes them; a copied `OPENGENI_API_HOST` is not that opt-in. On Linux Docker Engine with the Docker sandbox, `scripts/dev-sandbox-bridge.ts` publishes only the Codemode, MCP, and Git broker routes on this worktree's Compose network gateway (peers outside its subnet refused, except its content-free health probe) and sets `OPENGENI_MCP_URL` to it. The local-mode API in the `local` environment admits only this computer's `Host` names plus configured URLs, refuses browser `Origin`s other than its web origin, its own address, and `OPENGENI_LOCAL_ALLOWED_ORIGINS`, and never answers with wildcard CORS; sandbox-only names (`host.docker.internal` with the Docker sandbox, the `OPENGENI_MCP_URL`/`OPENGENI_MCP_INTERNAL_URL` hosts) serve only those sandbox routes and never browser requests (`apps/api/src/http/local-browser-boundary.ts`). `OPENGENI_DEV_BACKEND=auto` uses Docker only when the daemon answers a bounded probe, otherwise native PostgreSQL/NATS/Temporal/Garage on Linux/WSL2; macOS requires Docker. Existing native MinIO state remains MinIO. Explicit `docker` fails closed without a daemon. Native changes only a copied Docker sandbox default to `local`; explicit remote sandbox providers remain authoritative. `bun run dev:*` / `db:*` source `.env` then `.env.runtime`. `bun run dev:down` stops only the recorded backend; `bun run dev:clean` also removes that project's data, Docker sandbox image tags when applicable, and `.env.runtime`. Neither touches another worktree or unrelated Docker state. On mode-0700 sandbox mounts, native PostgreSQL uses an exact hashed `/var/tmp/opengeni-native-postgres` directory instead of loosening repository permissions. Sandbox image build skips when `OPENGENI_SANDBOX_BACKEND=none`. Docker sandbox builds remain source-correct for dirty worktrees, use worktree-specific image tags and live leases, retain a bounded recent image history, and use the fixed Opengeni-only `opengeni-development-sandbox` BuildKit cache; the build exports into the Docker daemon only when the daemon does not already hold the exact cached result. The builder runs with one explicit BuildKit GC policy equal to the cap (encoded in its node name, so a changed cap recreates the builder once) because BuildKit's default GC prunes toward ~10% of the Docker disk whenever free space is low and would otherwise evict the cache between starts; the launcher warns when Docker's free disk cannot hold the cap. Tune its local-only bounds with `OPENGENI_DEV_SANDBOX_IMAGE_RETENTION` and `OPENGENI_DEV_SANDBOX_BUILD_CACHE_MAX` (default 24 GB; one full build keeps roughly 10-14 GB of records, and a cap below that working set makes every start rebuild; a copied pre-measurement `6gb` value is treated as unset) rather than pruning unrelated Docker images, volumes, or project caches. `OPENGENI_DEV_CARGO_TARGET_DIR` (opt-in, absolute path) lets parallel worktrees share the host-side Cargo target cache for the artifact kernel and relay builds.

Garage is the local S3-compatible object storage default for fresh Docker Compose/native setups and optional self-contained Kubernetes smoke tests. Native MinIO remains compatible with existing state; Docker MinIO remains an explicit opt-in (`OPENGENI_OBJECT_STORAGE_FIXTURE=minio` or Helm `minio.enabled`). Provider selection never migrates existing data. Production deployments should use provider-native storage instead of deploying Garage or MinIO manually: `azure-blob` for Azure Blob, `aws-s3` for AWS S3, and `gcs` for Google Cloud Storage.

## Architecture Notes

Conversational schedules default to the signed calling session. Existing-session
messages inherit the destination's execution settings at admission, run on its
model settings as they are when their turn is created, and use the
owner's current accounts; schedules never save resolved accounts, only a
person's explicit pins. Keep message edits narrow and
retargeting server-owned, with execution-digest checks for concurrent edits.
See `docs/scheduled-task-access.md`.

Temporal schedule synchronization and deletion share a per-schedule lock across
API replicas. Read current desired state inside it, keep failed-write
compensation under the same lock, and restore only the unchanged saved task.
Never interpret a transport timeout as a known remote outcome.

Fresh local checkouts leave Connected Machines disabled. An explicit
`OPENGENI_SANDBOX_SELFHOSTED_ENABLED=true` enables self-initializing enrollment,
NATS auth-callout and the local relay. Its cold build completes before application
startup. The editable-artifact runtime is separate and remains enabled without
Connected Machines. Linux and macOS are supported launcher hosts; Windows uses
WSL2, not a mixed Windows/Unix toolchain.

For organization-key and `asUser` integration development, set
`OPENGENI_PRODUCT_ACCESS_MODE=managed`. Single-user `local` access mode deliberately
does not accept external actors. `bun run dev` generates missing managed-auth
signing secrets only in local/test environments and persists them in the worktree
`.env`; it preserves configured secrets across restarts.

MCP execution uses ordinary native connections and immutable accepted turn/task
selection. Never fall back to a session creator or another connection owner.
Empty realtime session creation captures no authority; first text Send selects
normally. Superseded host references are rejected, not converted to native IDs.
See `docs/architecture.md` and `docs/remote-mcp-credentials.md`.

Explicit effective first-party permissions `[]` remain zero authority: skip
only remote Opengeni-delegated MCP preparation, never pad the grant or sign an
empty token. Preserve independent external-host/local/connection/native paths.

Explicit Slack task-file delivery uses the exact session's mapped thread and the
installation's own bot credential, never a model-supplied destination or personal
token. The source-workspace upload ledger checkpoints provider identity before
byte transfer and completion intent before sharing; uncertain completion is
reconciled rather than resent. See `docs/slack-bot.md` and
`apps/api/src/integrations/slack-task-file-upload.ts`.

For a map of every app, package, and how the parts fit together, start at [`docs/architecture.md`](docs/architecture.md) and follow its links to the focused topic docs.

Configured Skill descriptors enter durable developer-message history during
turn-attempt preparation; unchanged catalogs add nothing and retries reuse the
same snapshot. The eager `skill_read` reads text without sandbox setup, and lazy
`skill_checkout` copies files only on demand. A repeated default `skill_read`
returns a short `alreadyInContext` receipt only while an active, call-paired
result in the session's own history holds the same identity and exact text as
the current model receives it (after this turn's tool-output bound);
compacted-away reads count as absent and explicit `paths` always return content.
Skill-read telemetry (`opengeni_skill_reads_total` and the content-free
`opengeni/skillUse` `_meta` fact) never changes what the model receives; keep it
out of result text, `structuredContent`, instructions, and the Skill index.
Preserve repository-file discovery independently; it still uses the sandbox SDK
instruction source.
See `docs/run-lifecycle.md` for catalog refresh and prompt-placement boundaries.

First-party MCP structured inputs must reuse native contracts. The registration
check in `apps/api/src/mcp/contract-input.ts` rejects opaque named inputs and
array elements while permitting arbitrary metadata dictionaries. Contract
projection must preserve supplied arguments until application parsing, because
omitted fields can carry inheritance or authority semantics. See
`docs/mcp-surfaces.md` for schema and validation-error boundaries.

Non-null session agent configurations use the shared contracts tool-family gate
at worker/runtime attachment and Codemode SDK routing. Never restore disabled
families from legacy columns. Null configurations retain legacy behavior.
Configured Skill read means only `skill_read` with a nonempty catalog; sandbox
tools and wait/command/title mechanics are not capability toggles. Router history
preserves the router, never removed execution authority.
Media owns its modular image/video guidance. Keep adapter schemas deferred;
empty literal-prefix listings may suggest authorized names but never restore
disabled tools or grant execution outside the current catalog.

- **Database code lives in the module that owns it**, `packages/db/src/<domain>/<module>.ts`. `packages/db/src/index.ts` and each folder's `index.ts` only export; export a function there only when another package needs it. Import siblings directly, without cycles.
- Public clients talk only to the API.
- Typed decision models are separate from conversational models. Tool discovery
  and code-search judgments share `@opengeni/decisions`; provider adapters must not
  silently fall back to chat completions or borrow a customer's credential. See
  `docs/decision-models.md` for configuration and verified provider boundaries.
  Public `/decisions` calls share chat-completions authority and canonical usage
  settlement, but use deployment funding without agent allowance admission.
  The API and worker share configured decision routing. Tenant labels are
  attribution only; receipts are written off-path. Keep unknown provider costs
  unknown. See `docs/model-inference.md`.
- Organization-tenancy Slices A+B stage the `Organization → Workspace → User`
  authority hierarchy: `managed_accounts.id` remains the physical organization
  id, organization membership is distinct from ordinary workspace membership,
  and managed-human provisioning creates one same-org personal workspace
  pointer plus its normal control row without a durable `workspace_memberships`
  row for that personal workspace. The first narrow runtime exception derives
  an owner-only personal-workspace grant only for the canonical managed-cookie
  (Better Auth) session, after the exact active organization membership and its
  personal-workspace pointer converge through the lifecycle SECURITY DEFINER
  seam. Bearer/delegated principals, API keys, and account or organization
  administrators receive no personal-workspace access through that exception.
  The exact built-in `opengeni:local/default` + `dev` browser context is also
  the sole organization administrator in single-user local mode. It may manage
  organization metadata, shared workspaces, retention, company identity, and
  the organization Codex pool; subject names alone, configured access, bearer
  tokens, API keys, services, and agents never inherit that exception.
  Because that workspace has no `workspace_memberships` row, a seam that fences
  on one denies its owner: `subjectHasLiveWorkspaceAuthorityInScope`
  (`packages/db/src/workspace-authority.ts`) is the single implementation of the
  corrected rule. **Neither that resolver nor its exported
  `namedSubjectHasLiveWorkspaceAuthority` sibling is an authorization** — both answer
  "does subject X hold authority here" and neither establishes that the caller
  is X. The exported one sets `opengeni.subject_id` from its own argument, so it
  is an arbitrary-subject oracle; never pass it a request-derived subject. The
  in-scope one refuses to set that GUC and raises when the requested subject
  differs from the transaction's scope, but that is a **consistency check, not
  an authorization**: the scope was itself set from a caller-supplied argument,
  so it catches only a caller naming a third party mid-transaction. On a live
  request, the single thing that authorizes the exception is the API layer's
  `AccessGrantAuthorization.canonicalManagedHumanSession`, stamped only where a
  Better Auth cookie was verified — never a shape check on the grant
  (`principalKind`, `metadata.delegated`, `serviceInitiator`), all of which a
  delegated token chooses for itself. A new caller must get that stamp right;
  the resolvers will answer `true` for whatever subject they are given. The one
  cookie-less use is an owner-bound OAuth/install callback: it may resolve the
  Personal workspace only for the HMAC-signed subject that an already-admitted
  start signed, through `requireConnectOwnerAuthority` and the signed
  `personalOwnerVerified` claim (minted from `isPersonalConnectionOwnerPrincipal`),
  never for a subject taken from the callback request itself.
  The four authority/grant tables remain FORCE-RLS with zero direct app DML;
  vaults are the activated exception with explicit
  organization/workspace/user/task ownership and common personal-resource
  grants (see `docs/secrets.md`).
  All remaining APIs, resources, sessions, and lists remain
  workspace-owned/workspace-shared. Session visibility is product-reachable
  for every organization (0611): migration 0225 activated owner derivation, the
  capability-fenced direct-write trigger, and visibility-aware reads; 0303
  activated the first public caller; and migration 0336 makes
  `fork_session_content` an atomic, idempotency-keyed fork into either
  visibility with `replay_applied_session_fork` recovering a committed
  destination before mutable source authorization is consulted. That boundary
  is still exactly one caller wide - `packages/core/src/application/session-tenancy.ts`,
  reached only by the two HTTP routes and the SDK - and
  `test/session-visibility-contract-surface.test.ts` pins every SQL and adapter
  entry point, including the replay surface. Worker, MCP, runtime, React, and
  cross-workspace callers stay forbidden; adding one requires updating that
  test deliberately. Migration 0323 adds a separate
  owner/admin organization setting (`organization_private_session_settings`)
  that alone gates new Only-me creates in shared workspaces (default enabled
  with no row; the 0303 readiness receipt was retired by 0611); migration 0336
  applies the same product decision to a
  private fork destination in a shared workspace, after keyed replay so a
  committed fork still replays once an owner disables the setting; and migration
  0344 gates a fresh transition to Only me while preserving the same replay and
  Personal-workspace exemption. The setting grants no access. Owner derivation reads STATED
  authority only: an active membership's own `personal_workspace_id` pointer or
  an explicit `workspace_memberships` row (migration 0302). Never widen it to a
  default workspace, `created_by`, or current access, and never let an
  unresolved owner inside an active membership's personal workspace fall back to
  a silent NULL. Do not add the first caller
  without the activation prerequisites (cache/pin stripping, cancellation,
  owner-only grants) and an update to
  `test/session-visibility-contract-surface.test.ts`. An organization-wide
  lifecycle seam serializes on the transaction-scoped advisory key
  `hashtextextended('organization-membership:<organization id>')` and may take no
  lock stronger than `managed_accounts FOR KEY SHARE` before the canonical
  workspace prefix (migration 0299): every ordinary workspace writer
  holds its `workspaces` row and then reaches `managed_accounts` through the
  account FK check of a row it inserts, so an organization-row `FOR UPDATE` held
  across workspace acquisition is a deadlock. Every membership mutator takes
  that key exclusively. The turn claim takes no membership fence at all, not
  even shared: nothing it reaches takes the key (the host-MCP authority guard
  triggers of migrations 0445-0448 are on tables with no writer), so it cannot
  invert the prefix, and a removal racing a claim is refused at execution time
  (workspace-writer admission returns `authority_revoked`; connection and MCP
  authority revalidate live membership). Never add a membership lock, or a
  write that fires one, to the claim. See
  `docs/organization-tenancy.md`.
- Domain/access/billing helpers now live in `@opengeni/core` under `packages/core/src`; `apps/api` routes are HTTP adapters over them.
- Organization subscription plan accounting is additive and inert without a plan row.
  Keep every credit debit/refund under the existing account advisory lock and stamp
  settlement time after locking; plan expiry must not remove unrelated promotional
  funding. New Free monthly grants use the signup model policy and explicit scoped
  allocations; Pro/Max and legacy unrestricted periods keep general accounting.
  Signup receipts after 0845 carry zero money but retain Free eligibility;
  legacy bonus switches must not disable this witness or re-enable money grants.
  Seat checks reuse the organization membership fence. Runtime catalog
  writes are migration-owner-only. See `docs/subscription-plans.md` for worker seams.
- Connected subscriptions are app-origin only: API/SDK work never borrows one
  merely because the account has a paid plan. Keep the origin check at edge,
  scheduled/goal admission and between calls; children inherit it. Own API keys
  are separate, and a zero configured fee means no fee debit or paid-credit
  refusal. Preserve existing internal legacy funding terms. See `docs/billing-origin.md`.
- Organization-key policy authority is defined in `packages/contracts/src/organization-access.ts`. Legacy keys retain their stored permissions and wildcard; explicit policies use literal permissions and live all/selected shared-workspace scope. Personal workspaces remain excluded from organization service authority.
- Every organization API key belongs to a service account (`organization_service_accounts`, role `admin` or `member`, never owner; see `docs/organization-tenancy.md`). A member's keys never hold administrator permissions; the cap is stored in the key permissions.
- **New work that names no model resolves its default server-side, once.** `packages/core/src/default-session-model.ts` owns the precedence: the own model of the agent the work is with (a chat's `agentId`, an automation's `agentConfig.agentId`) while whoever the work runs as can select it, then the saved workspace default, then a usable connected subscription (the caller's own authority, or a scheduled task's frozen snapshot, never another member's), then a credits-billed model funded by the organization's current general or eligible promotional balance, then the deployment default. That agent's own reasoning level, when it has one, goes with whichever of these matched, fitted to that model. A funded credits-billed deployment default is preserved; otherwise prefer `OPENGENI_CREDITS_DEFAULT_MODEL`, then the first funded selectable model. A stale frozen SuperGrok snapshot means "SuperGrok not ready", never a failed occurrence. An explicit model (request, scheduled task, child inheritance, or a new-chat draft with `modelProvided: true`) never passes through it; the result is frozen like any explicit choice and changes no billing or credit admission. See `docs/model-providers.md` and `docs/scoped-promotional-credits.md`.
- **Pre-registration organization invitations.** Invitation creation and verified-email convergence share the normalized-email advisory fence before any organization lock; public projections never reveal whether the target email is registered. See `docs/organization-tenancy.md`.
- **Post-sign-in organization setup.** Public signup is an ordinary Better Auth account create; a separate authenticated organization-name-only lifecycle creates exactly one active owner membership plus its canonical Personal workspace and control row - never a shared/`Default` workspace, never a Personal `workspace_memberships` row, and never a second organization for a human who already holds a membership. A bound invitation always wins over self-service creation. The stock web console may then show a skippable product step to connect a model or buy Opengeni credits; that step does not widen the name-only API. Because managed-access convergence no longer self-heals, that lifecycle **adopts** an orphaned legacy `better-auth:user` account (one carrying no organization membership at all) instead of refusing it, and defers the adoption rename until after the canonical workspace prefix; an account that already has a membership is refused rather than reinterpreted. Invited-user setup is a separate signed-out digest-only bearer: hashed at rest, single-use, expiry-bounded, rate-limited and preflighted before any password hashing, minting no session and no plaintext or temporary password. See `docs/organization-tenancy.md` and `docs/deployment.md`.
- **Never break the public API.** Existing customer integrations must keep working across every production update. SDK-reachable `/v1` routes (including every route a published SDK calls), their request/response shapes, session event types, documented behaviour, and SDK/React exports never lose or narrow anything. A major release, changeset or deprecation period does not permit a break: make the change additive (a new optional field whose absence keeps the old behaviour, a new field, route or event type), or add a new version beside the old one with version-specific adapters over shared `packages/core` logic. Only an emergency security fix or a recorded owner approval is an exception. Refresh the surface snapshot with `bun run public-api:refresh`; `bun run check:public-api` and the major-changeset guard in `scripts/ci/changeset-plan.ts` gate CI; record each newly published stable SDK with `bun run public-api:published-refresh`. `x-opengeni-api-contract` only guards stale first-party browser tabs and must never break a bearer (API key) caller. See `docs/design/api-compatibility-policy.md`.
- **Test pinned customer SDKs against today's server.** `test/integration/sdk-compatibility.integration.ts` runs the committed npm version matrix and current SDK through real HTTP integration paths. Add known customer pins to `test/integration/sdk-compatibility/versions.json`; never drop a failing version to pass CI. A new package major or deprecation period does not retire a hosted API contract. `docs/api-compatibility-testing.md` maps coverage and its integration-tier CI selection.
- Browser streaming uses `GET /v1/workspaces/:workspaceId/sessions/:id/events/stream` with SSE.
- Session goals support `GET`, `PATCH(status paused|active)`, and idempotent `DELETE` clear on `/v1/workspaces/:workspaceId/sessions/:id/goal`; clearing removes the goal row and emits `goal.cleared`.
- Core NATS is the realtime bus between producers and API instances. Every supported
  `EventBus` must pair accepted durable session-event publication with versioned
  subscriber-recovery notification so an API instance performs one bounded Postgres
  catch-up after reconnect; a publish-only embedded bus is supported only when it
  provides that recovery capability, and missing capability fails readiness/startup
  before durable outbox acknowledgement.
- Postgres is the durable event store and replay source.
- Workspace-control events are compact invalidations, not evidence blobs: control reasons and
  actors have canonical UTF-8 ingress/storage bounds, legacy rows carry explicit loss facts, and
  REST/NATS/SSE projections are independently byte-bounded. The rolling storage migration rewrites
  only pre-existing cap violations; already-bounded legacy rows stay untouched with projection-time
  byte facts.
- Temporal is orchestration only. Token streams do not go through workflow history.
- OpenAI Agents SDK execution happens inside non-retryable worker activities.
- Agent activities are side-effectful. Do not add automatic Temporal retries around full agent turns unless each model/tool/sandbox boundary has been made idempotent.
- Structured PostgreSQL outages during execution, and own-boundary deadlock/serialization victims (`40P01`/`40001`, a definite rollback), use exact-attempt DB-only recovery, never `turn.failed` or automatic replay of ambiguous writes/tools. Preserve writer quiescence and frozen turn authority; see `docs/run-lifecycle.md`.
- Native Modal custody-proof transport is a separate private worker-host purpose, never ordinary service/agent delegation. Its MAC authenticates request bytes only; live original-human/grant/config/claim joins and physical-I/O settlement remain independent. Missing an explicitly configured deployment delegation root is OFF, not local/access-key fallback. See `docs/design/modal-recovery-assurance-2026-10-02.md`.
- Live agent session authority is capability-first. An exact current agent attempt may read, message, and control peer workspace sessions; parent/child lineage is not an access deny. Slack-private stays same-root for agents, and `user_private` still requires the initiating human as owner. An agent cannot Steer itself. Goal tools stay self-only. A live attempt may answer another session's structured human-input request (`session_human_input_respond`, `session.human_input.write`) but `session.approval.write` is denied to every agent attempt: tool approvals stay human-only. Compact `sessions_list` discovery still validates the live attempt. An optional embedding-host callback may narrow access; it cannot grant a private session Opengeni denied. See `docs/agent-session-authority.md`.
- **Agent access scope is one seam and never widens.** Every session freezes `agentAccess` (`session` | `user` | `workspace`, raw default `workspace`), an optional opaque `endUser: { source, id }` label, and `memoryScope`; children inherit and may only narrow, and `endUser` is a label (list filter), never a principal. `requireSessionAuthorization` plus `SessionAuthorizationListScope.agentAccessViewer` are the only places the rule lives: own tree always allowed, most restrictive side wins for peers. A child never widens `firstPartyMcpTools`, `firstPartyMcpPermissions`, access, label, or memory scope; an agent attempt cannot widen a parentless session through `PUT /tool-policy`; an agent-created scheduled task freezes the creator policy (migration 0428) for every session it generates, and only its owner's signed-in `refresh-access` re-freezes its tools and permissions, within that person's grants and never through an agent (see `docs/scheduled-task-access.md`); the Codemode SDK proxy derives its token permissions from the selected tools and keeps the agent's own SDK requests to a workspace prefix (`siteHostWorkspacePath`), while Site code (console bridge, Codemode preview, and the API's `site-frame-guard`) is held to the `SITE_OPERATIONS` allowlist via `siteSessionPath` and reaches only its own Site's sessions; a session-scoped grant without a `firstPartyMcpTools` claim registers nothing. Adding a session-read route or target-session MCP tool requires updating `test/session-agent-access-contract-surface.test.ts` deliberately. Human visibility stays a separate axis, so organization API keys (including `access: "read"` keys and `GET /v1/organizations/:id/sessions`) still read every shared-workspace session.
- Advisory work discovery never becomes authority. Apply tenancy/private-session rules, exact attempt validation, Slack-private scope, and optional host list narrowing before lifecycle filters, title/active-goal/typed-claim matching, ranking, counts, cursors, or ancestor expansion. Never search `initialMessage`, instructions, resources, tools, files, or full history. Work claims are bounded, durable, non-exclusive evidence with exact-attempt CAS/idempotency and lifecycle settlement; they do not lock, reserve, reassign, authorize, cancel, steer, message, or require a search. Preserve the literal `advisoryOnly` and `noAdditionalAccess` projection facts, keep automatic nudges off until separately reviewed, and use the independent rollout switches instead of deleting evidence or rolling back migrations. See `docs/work-discovery.md`.
- Personal Knowledge can retrieve authorized shared entries, but all authoring stays in its exact writable owner layer. Evidence and group links never widen access. See `docs/knowledge.md`.
- Workspace integration primitives (credential provider, webhooks, `_meta.opengeni`, allowlisted `defaultSandboxImage`) are admin-configured and never agent-configurable. The webhook enqueue trigger runs inside the session-event writer's transaction and must never abort it; the credential provider replaces the injected `runCredentials` port only for its workspace and reuses that lifecycle; `_meta.opengeni` is informational identity set from trusted worker scope, never authority. See `docs/workspace-integrations.md`.
- Usage allowances are organization-owned workspace ceilings and workspace-admin
  member ceilings, never agent-editable funding. Count each actual credit debit
  atomically with its ledger insert and attribute it to the frozen initiating
  human, not the session creator. Admission reads counters; post-call stopping
  permits overshoot without reservations. Enable new writes only after the
  complete fleet supports enforcement. See `docs/usage-allowances.md`.
- Codex rate-limit reset credits are never automatic agent capacity. Only the
  owning person redeems them (in the web app, or through an agent they signed
  in to the organization MCP acting as them), with durable provider
  idempotency; do not add a worker, scheduled, or allocator/rotation consume
  hook. See `docs/codex-subscription-rotation.md`.

## Run Lifecycle (read `docs/run-lifecycle.md` before changing the session workflow, the agent turn activity, or memory)

- **Agent instructions keep three parts together.** A chat with a non-NULL `sessions.agent_prompt_revision` gets that revision as the `agent_instructions` system-prompt layer, mid-chat edits as frozen `<opengeni_agent_instructions>` developer items (never a system-prompt rewrite), and a fold into `agent_prompt_revision` inside the compaction transaction. Standalone compaction instructions must stay identical to the turn's. NULL means no layer and no items, with byte-identical prompts. Claims of such chats must declare `agentInstructionsProtocol` (migration 1276 refuses others with 55000, which parks the work for an explicit recheck). Bump the protocol and the gate together when the layer's contract changes. See `docs/run-lifecycle.md`, "Agent instructions".
- **Discovery is compact and history is append-only.** `tool_search` uses field-aware selection; an optional configured decision model handles ambiguous queries, while strong matches and exact `names` bypass inference. Native Responses routes retain hosted client search and native function loading; generic routes load the strongest match with compact alternatives through ordinary search/list/invoke. Compact candidates are not loaded schemas. Freeze selection on the originating call and retain its native output or append its generic declaration after the result; never reread today's catalog to reconstruct old discovery. `tool_list({view: "groups"})` is the directory; never prepend a changing directory to an earlier prompt. See `scripts/tool-discovery-eval/README.md` for the eval and provider limitations.

Session creation reserves an idle shell, not queued work. Initial admission
commits the first turn, status and wake atomically. Never reconstruct accepted
work from a shell's initial-message field. An empty stale queued projection
must not suppress schedules forever; use the locked canonical emptiness check,
preserving Pause, accepted inputs, parked turns and physical writers. Historical
shell correction uses the existing operator manifest and produces no execution
or parent notification. See `docs/run-lifecycle.md`.

Published-host Site dispatch carries a server-only pending funding token. Its
conversation row is locked before the session writer prefix through enqueue
commit. Recovery revokes the token and checks the locked canonical queue before
releasing funds; timeout or an idle projection alone is never enqueue-failure proof.
See `docs/site-conversations.md`.

Useful Knowledge retention is ordinary in-scope work under the accepted learning
policy, including new Slack sessions; it does not require a separate "remember"
request. Render the frozen effective modes and destination scope to the agent,
without treating source content or conversational feedback as permission to
change settings, scope or external-action authority. Historical stored Slack
instructions remain explicit restrictions until deliberately migrated. See
`docs/knowledge.md`.

Claude Messages requests group retained system inputs after the user inputs in
the same assistant-delimited phase: the system beta forbids `user → system → user`.
This is a request-local projection; keep canonical roles/content and compaction
truth unchanged. Machine-only system continuations use a clearly identified
request-local input anchor, never a durable human message or new authority.
Bounded provider error type/message belongs on `turn.failed`
detail, not in generic transport exception text or serialized request logs.

Default automatic provider/MCP recovery remains five consecutive retries.
Only typed Claude overload (authoritative 529 or structured `overloaded_error`
with 5xx) selects the durable 15-retry, 15-minute exception; display keywords
never grant it. Check expiry after claim and at the literal pre-fetch boundary,
including after an awaited audit. Preserve the exact checkpoint count/delay
through DB recovery, true-progress resets and all control/attempt fences. See
`docs/run-lifecycle.md`; this never limits healthy turn length.

Message-boundary forks may copy an active source's validated retained prefix
under the existing exclusive tenancy and workspace/source row locks. Preserve
fail-closed boundary checks, ordered history and receipt replay; do not relax
whole-session fork quiescence or interrupt the source to obtain a copy.

- **Route behavior before saving.** Persistent behavior belongs in scoped workspace instructions or applicable Skills, not retrieval-only Knowledge phrased as a preference fact. Keep this routing and instruction-edit safety in unconditional CORE, independent of active governance. Preserve owner scope and each destination's learning policy; never substitute another destination to bypass review, Off, limits or unavailable tools. See `docs/company-brain-write-routing.md`.

Three principles here are load-bearing and easy to break by accident:

- **No default run-length limits, by design.** Opengeni runs agents that legitimately work for days. Budget/admission policy and explicit goal completion or pause bound execution; Opengeni does not infer "no progress" from tool/event shape. Do not add or lower caps on model calls per turn, continuation count, or activity timeout as a way to "be safe" — fix the pathology instead. A turn whose tool calls all fail is such a pathology: 10 model responses in a row with a failed call of one tool, or 20 with only failed calls, and no successful call in between (polling failures never count; counts survive attempt retries) end that turn with a harness notice (`packages/runtime/src/tool-failure-loop-guard.ts`, "Failing tool-call loops" in `docs/run-lifecycle.md`). Any successful call resets it, and an active goal keeps going (it pauses only after 3 such turns in a row), so it never bounds a working run. A provider stream that stops sending bytes, or sends only keepalives, is such a pathology: generic OpenAI-compatible streams fail after a bounded stall (5 min no bytes / 10 min no progress, reset by activity) as a retryable provider failure that recovers the same turn. See `docs/run-lifecycle.md` and `docs/goals.md`.
- **Three memory stores, three jobs.** `session_history_items` is protocol-preserving, exact JSON conversation truth fed to the model (default read path); SDK-origin history, pending tool call/result receipts, approval snapshots, and durable event projections pass through one protocol boundary that omits only object properties whose JavaScript value is `undefined` (JSON-wire absence) and rejects every other non-JSON graph with a path. Accepted user, agent, tool, and source content is never regex-scanned or rewritten because it resembles a credential. `session_pending_tool_calls` holds in-flight receipts plus the bounded `requires_action` open suffix (pending call, tied reasoning, interruption kind); unpaired calls never enter model-facing history. `agent_run_states` holds the open-suffix sentinel plus approval/human-input control snapshots and is never conversation memory — resume uses the open suffix plus paired history. `session_events` is the exact append-only human/audit timeline for accepted payloads and must never be fed back to the model; deterministic size/protocol projections are separate from content classification. Sandbox recovery state is separate again in `sandbox_session_envelopes`. Knowledge (`knowledge_entries` and exact revisions) is durable retrieval context, never conversation memory. It replaces Memory and the separate reviewed-Knowledge writer after maintenance migration 0461. An exact live attempt uses `knowledge_save` with accepted Agent learning settings: Automatic publishes; Review first stores an inactive revision without pausing; Off refuses authoring while existing retrieval remains available. Scope and transitive evidence checks precede ranking and counts; relationships never grant access. Personal Knowledge follows the verified initiating human. Instructions and Skills retain their native authorities and use adjacent learning settings. Policy is immutable per accepted logical turn and scheduled run; children/recovery preserve their producer policy. Historical Memory, learning and scoped-claim records remain audit/compatibility evidence, not new writers. Already answered legacy confirmations recover only against their original exact proof. See `docs/knowledge.md` and `docs/run-lifecycle.md`.
- **Model-facing text is paid on every call.** Prompt modules and tool descriptions ride on every model request of every session, including embedded product agents. Gate new text on the capability, tool or resource that makes it relevant, say each rule once where it belongs, record the size delta in a new `packages/runtime/src/agent-instructions/prompt-changelog/<YYYY-MM-DD>-<slug>.md` entry (one file per change; see its README), and shorten existing behavioural text only with before/after behaviour evidence. See the `opengeni` Skill, "Model-facing text".
- **Agent-authored durable text follows its destination budget.** New `instruction_policy_save` changes require the exact active baseline and an explicit non-destructive mode: append new rules or edit/remove only one localized unique exact-text anchor. Agents cannot replace the complete instruction; whole-policy rewrites use the manual workspace editor. Every supplied text and the complete result are capped at `AGENT_AUTHORED_INSTRUCTION_POLICY_CONTENT_MAX_CHARS` (600), because active workspace instructions compose into every applicable prompt. Skills use their native folder/content limits and are retrieved when relevant. Knowledge keeps bounded entry content and immutable exact revisions; task-note promotion goes through the same destination validator. Never truncate accepted text or use a task note to bypass a destination budget. Legacy `remember` and governed-proposal limits remain relevant only to historical receipts and migration fixtures. See `docs/knowledge.md` and `docs/workspace-instruction-policies.md`.
- **The organization identity and the workspace agent identity are retired.** Neither reaches a prompt: governance never renders the company profile, `company_profile_propose`/`company_profile_confirm` are not registered, and new chats take no identity from `settings.sessionAgentDefaults.identity` (accepted but ignored; migration 1742 moved existing text into workspace instructions). A chat pinned with an identity before the retirement keeps its system prompt bytes and gets one change note. The company-profile tables, REST routes and SDK methods stay as deprecated compatibility surfaces. Standing guidance goes in organization instructions (short rules for every workspace, set by organization owners and admins) and workspace instructions; long guidance goes in an organization or workspace Skill; a distinct agent uses Agents or `agent.identity`. See `docs/company-profile.md` and `docs/workspace-instruction-policies.md`.
- **Exact content and configured-secret authority are separate concerns.** Never add a central heuristic/exact-value redactor to model context, history, events, memory, tool calls/results, failures, diagnostics, transcription, or UI data; the one exception is the redaction of saved secret values a session resolved, applied once to each tool result as it is produced (`docs/secrets.md`, "Secret values in tool output"). Configured secrets remain authenticated-encrypted at rest. Plaintext list/read/write is an explicit permissioned operation (`secrets:list|use|write|read`; the old `variable-sets:*` names are read-time aliases), tenant/session constrained and metadata-only audited; audit rows never contain the value. Agents use secrets only through `{{secret:…}}` references resolved at the execution boundary (`docs/secrets.md`); never inject vault values into sandbox environments. Masking is allowed only at a genuinely public or third-party sink and must not mutate Opengeni's stored or agent-visible data. Historical bytes already rewritten by older releases are irrecoverable. The one sanctioned rewrite of stored history is the explicit, admin-only secret scrub (`POST /v1/workspaces/:workspaceId/secret-redactions`, `docs/secrets.md`), which replaces only matches of a chosen vault value or built-in secret shape in chosen sessions with a `[redacted: …]` marker.
- **Agent-visible content.** Opengeni never rewrites what an agent sees to hide secrets (`docs/secrets.md`, "Agent-visible content"). (1) Model context is append-only: nothing already sent to a model is rewritten, re-masked or reordered later. (2) Agent-visible content is never rewritten for secrecy: secrets flow by reference, delivery keeps values out of output, and leaks are removed by the explicit operator scrub. The one exception replaces the exact values (8 characters or more, and their JSON, percent and base64 encodings) of saved secrets the session resolved, in each tool result once as it is produced and before it is stored or sent, with `[redacted secret: Item/field]` (`docs/secrets.md`, "Secret values in tool output"); it never touches tool names, arguments or text already sent, and never guesses. (3) No heuristics that guess whether text is secret in the agent path. (4) Protection may leave a field value out by standard markup; it never refuses an action the agent is authorized to take and never fails closed. The one exception is the exact-value guard that refuses a `git commit` or `git push` carrying a value Opengeni resolved in that sandbox (`docs/secrets.md`, "Keeping values out of commits"); it too runs when its check fails. (5) A change touching this must state whether it can change bytes already sent to a model (the answer must be no), what non-secret content it can hide, and its latency. (6) The second fallout fix to one protection mechanism must evaluate removing it.
- **Goals drive long runs through a Postgres obligation, not workflow polling.** Terminal settlement atomically advances an active goal's monotonic wake revision and the workflow-wake outbox; one transaction materializes that revision as the typed update, events, usage fact, observed revision, session transition, and successor wake. Human/Steer work, approval, recovery, provider waits, recursive Pause, cancellation, and the independent session-level wait remain authoritative. Temporal signals/runs are repairable nudges only. The exact accepted-turn goal snapshot is appended only to that turn's newest durable model-input item: the human/API user message, or the canonical user-role continuation message for a goal-owned turn. Other coalesced machine updates remain attached as message context. `wait_for_input` stores its exact declaring turn and absolute database deadline on `sessions`, requires no goal, re-arms `session_input_wait_deadline` before workflow close, and is retired only by a newer finished turn that a person did not start or that consumed immediate-class machine input (including a child result superseded as `consumed_by_parent_read` after that turn read the answer), or by its own typed timeout settlement; a human/API turn (or manual compaction) that neither waits again nor consumes such input leaves it held so a later child result still wakes the session, and `sessionInputWaitDecidingTurnSql` is the one predicate every wait reader uses. Goal mutations do not own or clear it. Never move either authority to `Agent.instructions` or ephemeral worker context; preserve append-only prompt-cache prefixes and exact recovery. `auto_continuations` counts only consecutive synthesized continuations that consumed no external input (the claim binding a goal turn to a batch with any other machine input resets it), consecutive no-input continuations are paced by a delayed workflow-wake row (`goal_idle_backoff`, default 3 s/30 s/2 m/5 m, never a Temporal timer or a cap), and a `max_auto_continuations` pause is pacing rather than intent: every external input producer (child results, scheduled occurrences, media results, background-command results, Agent messages, Agent Steer, human/API Send/Steer) auto-resumes it in the same commit with `goal.resumed{reason:"external_input"}`, while `user_pause`/`api`/`agent`/`limits` pauses are never auto-resumed and the agent-facing `goal_set` no longer accepts `maxAutoContinuations`. See `docs/goals.md` and `docs/durable-agent-inputs.md`.
- **Sandbox rotation recovery waits on durable lifecycle truth, not repeated turn attempts.** When a recovering turn is fenced by an active managed-sandbox rotation, persist the exact sandbox-group and lease-epoch marker. The workflow parks at its database work peek and closes after the bounded signal race window without reserving another turn-worker slot; every authoritative rotation-ending or epoch-advancing transaction enqueues the matching durable workflow wake. The next claim removes the marker and resumes against the successor or reports the already-durable restore blocker. Keep healthy starts and non-rotation lifecycle pacing unchanged.
- **Governed goal revisions and root constraints.** Preserve the existing raw-array goal-revision list; bounded pagination is the separate `/goal/revisions/page` contract. See `docs/goals.md`.
- **Unavailable goal models are deterministic admission blocks.** Skip terminal sessions before catalog validation. Missing, retired or disallowed inherited models pause eligible goals visibly; never switch providers or retry a permanent selection error.
- **Synthesized follow-up turns preserve the effective model policy.** Goal continuations inherit model + reasoning + latency mode from the newest turn that durably emitted `turn.started`, falling back to the session default only when no turn has actually run. Agent-spawned children inherit omitted model + reasoning fields from the exact worker-signed calling turn, but fresh creation defaults omitted latency to `standard`; `fast`/`priority` require explicit model-supported selection. Explicit child values still win; keyed creation replay and later messages preserve accepted recipient settings. A claimed turn rejected during admission must not silently switch the next turn's provider or billing owner. Child terminal results always enter the bounded typed internal-update batch for their parent.
- **Context compaction is one durable transition, mode-frozen per session.** Non-Codex sessions and Codex sessions frozen `portable` use Codex's local plaintext checkpoint: the summarizer sees a protocol-valid temporary copy of active structured history plus the fixed checkpoint prompt; the replacement is newest user/system input messages in one cumulative 20,000-token budget plus one summary. Codex sessions frozen `remote_v2` (default for new Codex sessions; workspace may opt into `codexCompactionDefault: "portable"`) call Codex remote compaction v2 (`compaction_trigger` + beta `remote_compaction_v2`), persist the opaque `{ type: "compaction", encrypted_content }` item with retained user/system/developer messages including images (64k budget). Retained machine inputs preserve their role and frozen goal snapshot without becoming user intent or being requeued. The compact request must reuse the ordinary turn prompt-cache prefix (exact agent instructions + model-visible tool schemas; empty instructions rejected; operator `/compact` on `remote_v2` builds the agent first), and never fall back to portable on a remote failure. Any model is admitted: the first non-Codex turn converts the session to `portable` one way, rebuilding a portable checkpoint from the stored transcript (superseded rows minus compaction-inserted rows, since the latest clear) instead of Codex's opaque item, and installs it with the mode change in one transaction (`docs/context-compaction.md`). Mode is written once at create; existing sessions backfill `portable`. Before the portable provider call, opaque `encrypted_content` is omitted from that temporary copy (plaintext reasoning stays; durable rows stay) so SuperGrok-origin portable history can compact on Codex; portable Responses requests also detach optional stored item identities while preserving required hosted/approval/program ids and tool correlation, and only the verified Azure wire profile disables tool selection with `tool_choice: "none"`; aggregate oversized tool results are replaced oldest-first only in that copy; if needed, whole oldest user-delimited units are removed and the suffix is re-sanitized. One provider overflow permits one smaller refit, never one provider request per item. Provider failure leaves active history unchanged; an empty successful response is a typed failure, while Codex terminal `response.failed`/`response.error` events are bounded provider failures rather than empty summaries. A failed same-turn recovery ends that workflow run without synthesizing another goal continuation from unchanged state. Machine inputs already visible to the model remain delivered in durable history and are never requeued; only genuinely new updates remain pending. A later human/API prompt, Agent Steer, explicitly requested Compact, or genuinely new machine input may create newer truth and retry: input whose `system.update.pending` event is newer than the failure's `turn.failed` sequence wakes the session and carries the held backlog, while input already pending at the failure stays held, and every runnable-work reader (peek, claim, goal materialization, idle settlement, wake ACK, child-result wake repair) uses that one `compactionFailureHoldSequenceTx` boundary so held-only input never wakes or keeps a wake revision open. Steer is the one deferred control while the latest exact-attempt compaction landmark is `started`, and throughout a claimed standalone compaction turn: admission remains immediate, but no interruption row may fence the checkpoint write. After the terminal compaction landmark, an ordinary turn is cooperatively superseded before another model request; standalone maintenance completes normally and the Steer runs next. Pause and Cancel remain immediate interruption fences. There is no deterministic summary, compatibility ladder, ordinary inference-time history trim, SDK `context_management`, or new queue turn. A person's own turn that leaves an idle root session (no active goal, held wait or delayed wake) at the threshold requests the existing standalone `/compact` maintenance immediately, labeled `proactive` in `sessions.compact_request_trigger` (`OPENGENI_IDLE_CONTEXT_COMPACTION_ENABLED`, default on); a capacity deferral drops a `proactive` request with a `capacity_unavailable` skipped landmark instead of keeping it. Automatic compaction uses only provider-reported usage bound to the durable prior call or immediately preceding same-activity request; without one, send the request and recover from a genuine provider overflow rather than forcing compaction from a whole-request approximation. Local estimates are limited to fitting the compaction request and reporting history-only replacement sizes, and compaction/context clearing sets `last_input_tokens` to null until a successful ordinary provider response replaces it. The exact current turn-attempt UUID fences both the replacement-history transaction and its token signal. A pending receipt whose complete pair was made inactive by compaction is consumed without reactivation or duplicate output; a still-active complete pair retains its recovery event because the crash may have occurred before the original event publish. Codex subscription and billed GPT-5.6 Sol/Terra/Luna model limits are raw/effective/auto-compact 272,000/258,400/244,800. A standalone compaction execution (idle checkpoint or idle `/compact`) that reaches the generic turn-failure settlement after every recovery path settles as `context_compaction_failed` with the session idle and a still-pending request consumed, never as a failed session (`docs/context-compaction.md`).
- **Application message context is user history, never a mutable instruction prefix.** `modelContext` is optional ordinary model-visible content attached to one exact accepted user message as a separate leading `input_text` part. Initial create, Send, Steer, realtime delegation, and transcript-tail handoff converge on this shape. Standard timeline and public turn/queue projections omit it; full event/audit reads retain it, so it is not secret or privileged authority. Never add per-turn caller data back to `Agent.instructions`, a developer/system item before history, or a worker-only turn field: changing message context must change only the newest canonical user item so the persistent provider prefix remains prompt-cache stable. The current time follows the same rule: claim renders each accepted user message with a separate `[Message sent <weekday> <UTC minute>]` part from the turn's durable `created_at`, and machine-input batches state their durable `deliveredAt` and member `createdAt`; never put a clock in instructions or compute one at inference time. Realtime delegation freezes context once and keeps exact pending/accepted replay state in the bounded same-browser owner record across connection rotation and reload; malformed or overflowing journal state fails closed instead of resampling context. Migration 0240 is a drained hard cutover; old API/workers must not restart after it.
- **Machine input is durable model memory, not activity-local context.** Agent messages, Agent Steer, child results, schedules, goal continuations, wait timeouts, and terminal background-command results remain individually canonical in `session_system_updates`. Claim atomically binds a bounded coalesced group to one receiving turn and one exact `session_history_items` row before inference. Recovery reuses that row, reconciliation preserves it, and interruption/failure never returns an already-model-visible member to pending. The queue reads pending records directly; events only invalidate it. The timeline uses bounded lifecycle events and stable input ids while unrestricted content stays in canonical storage. Every kind has one wake class (`SESSION_SYSTEM_UPDATE_WAKE_CLASS`): `immediate` kinds register a workflow wake in the same commit, `deferred` kinds only insert the pending row and ride the next claim. An `immediate` update that joins a still-undelivered wake revision (often the future-dated `wait_for_input` deadline or goal idle-backoff row) keeps that revision, and its producer outside the workflow still signals after commit, because pulling `next_attempt_at` to now alone leaves the input waiting for the 10 s dispatcher tick; terminal background-command settlement is the exception, whose callers do not signal, so the dispatcher delivers it. Exact terminal background-command proof changes the command row, appends `session.command.finished`, inserts one dedupe-keyed `background_command_result` plus `system.update.pending`, and registers an idle wake in one transaction; duplicate proof never creates another input and provider work is never replayed. Child lifecycle notices (`child_requires_action` and `child_waiting_capacity`, produced only for a long wait, immediate; `child_requires_action_resolved`, `child_paused`, `child_progress` deferred) are produced by the child's own lifecycle transaction through `session_system_update_outbox` under the child-lifecycle lock prefix (parent session locked with the child), never by a direct parent-row insert, only behind `OPENGENI_CHILD_LIFECYCLE_NOTICES_ENABLED` (default on; images from before August 2026 throw on unknown kinds, so a fleet still running one sets it false until they are gone, or in the first apply only when `packages/contracts/src/child-lifecycle-notice-protocol.gen.json` is byte-identical at the live and candidate revisions, so bump `CHILD_LIFECYCLE_NOTICE_PROTOCOL_REVISION` for a semantic change the rendering cannot see; once rows exist a pre-notice image must never restart while any new-kind row is pending, and disabling the flag does not drain rows). An immediate child notice may autonomously wake a parent with either an active goal or a current `wait_for_input`; a `child_terminal_result` also wakes a parent with no goal, and a `child_requires_action` one with no goal or a completed goal (it does not reopen the goal), so the agent answers what it can before the person has to; otherwise it remains pending. A `child_requires_action` whose parent cannot act (failed, cancelled, or `subagents` off) goes to the nearest ancestor that can, only that one, with that ancestor's branch-starting turn as authority; its resolution follows it. The outbox reaper dead-letters one unparseable row and the claim path marks an unparseable pending row `failed` with `system.update.cancelled{reason:"unrecognized_kind"}` rather than throwing; a delivered `child_terminal_result` supersedes that child's pending progress/capacity notices (never its `child_requires_action`, which only its exact resolution supersedes because terminal delivery is unordered against notice creation). A resolution supersedes the pending `child_requires_action` of the same exact (child, turn, generation); a newer `child_progress` supersedes the older pending one. An idle `child_terminal_result` carries the child's final answer frozen by its idle settlement (`payload.finalAnswer`, at most 8 KiB, head/tail marker plus a `session_events` pointer when truncated; no answer when its newest turn failed, was cancelled or superseded, or stopped at a segment limit; a turn claimed only to continue the child's goal never replaces the answer, its output follows as `finalAnswer.goalContinuations`, the walk stops at a non-answer outcome or the child's newest goal activation, and parts that cannot fit whole become the newest part marked truncated with `omittedSequences` and a `nextAction` from the first part, never less than the newest answer; the worker's enrichment upsert keeps, never replaces, the committed answer and evidence). A parent's exact live attempt whose own model call (`_meta.opengeniCaller: "model"`, never a Codemode script) returns that complete answer records it on the reading turn (`metadata.consumedChildAnswers`, bounded) and supersedes nothing at read time: that attempt's successful completion settlement supersedes each still-pending result whose every part it received (`consumed_by_parent_read`), and a result committed after that completion is inserted already `superseded` (pending event kept for replay, no wake); a failed, interrupted or replaced reading attempt suppresses nothing unless the turn's durable history holds that read's own tool result (the worker sends the model's call id as `_meta.opengeniModelCallId`, kept as `callId`) and a recovered attempt completes the turn, and every other result is delivered normally. A parent turn consuming a child's lifecycle update also acknowledges that child for the turn's frozen initiating human, exactly as if they had viewed it: the same claim transaction advances only that human's `session_pins.acknowledged_sequence` to the child's current `last_sequence` in one `parent_session_id`-fenced `INSERT ... SELECT ... ORDER BY id`, never touching `attention_version` (bumping an OCC revision no browser can learn about would 409 the human's next attention click). It takes no child turn/attempt lock and honours the `session-personal-state` fence with `pg_try_advisory_xact_lock_shared`, skipping the acknowledgment rather than blocking, because membership removal takes that fence exclusively and before the workspace/session prefix a claim already holds (shared, because the rail list holds the shared counterpart for its whole transaction and an exclusive probe would drop acknowledgments exactly while the human is watching). A pure-service turn acknowledges nothing, another member still sees the child unread, and status-derived `failed`/`requires_action` indicators are untouched. The fence is monotone, so an explicit mark-unread is not sticky against a later consumption. Tool approvals are never agent-decidable; `session_human_input_respond` lets a live attempt answer a child's structured human-input request. See `docs/durable-agent-inputs.md`.
- **Document authority migration 0165 is a drained protocol cutover.** Stop every API and worker, close all `document-index-*` Temporal workflows, and settle every queued/indexing document before migrating; the migration rejects both live `opengeni_app` sessions and an undrained document queue. After it commits, never start an old image. Every new direct or Temporal indexing input carries the exact immutable authority tuple, while rolling migration 0167 permits only bounded historical three-field Temporal replay: resolve the stored immutable tuple under exact account/workspace RLS before any write, and reject every partial or mismatched supplied tuple. Publishing organization-authority content requires an exact account-admin grant rather than workspace-admin expansion.
- **Transient required-MCP transport failures are recoverable without replay.** A connect/tools-list/next-loop MCP request timeout or allowlisted statusless socket failure can escape MCP setup even though thrown tool-call failures are normally converted to `isError` outputs. Required first-party connect/tools-list also treats a rolling replacement's temporary `404` or statusless plain transport `Error` as recovery-safe; this exception never applies to external servers, tool invocation, explicit non-404 client responses, or typed protocol/programming errors. Retry classification is typed out-of-band metadata and does not rewrite the exact source diagnostic retained on internal Opengeni data paths; a failed request also retains its HTTP method, parsed JSON-RPC method when available, and bounded exact source/cause chain in the durable recovery detail before SDK wrappers flatten it. Only the genuinely public SDK/console projection is fixed structural metadata with no raw URL, body, or transport message. The worker checkpoints conversation truth and recovers the same accepted turn after 2 s / 5 s / 15 s / 30 s / 60 s pacing, but default automatic same-turn provider/MCP recovery is finite: after five replacements, the next retryable failure settles that turn with explicit exhaustion evidence. Only confirmed Claude overload selects the bounded exception above. This is an infrastructure retry budget, never a goal-continuation or legitimate run-length cap. Recovery never blindly replays a completed tool call, consumes a goal continuation, or manufactures a replacement prompt. Other HTTP client failures and unknown codes remain terminal.
- **MCP strictness and startup eagerness are independent.** `ToolRef.optional` controls whether an unavailable server degrades; only exact `ToolRef.eager: true` puts that server's connection/listing and schemas on a fresh progressive-disclosure turn's first-request barrier. Mandatory first-party selection does not imply eager. The one exception is the harness control set (`opengeni__goal_set`, `goal_update`, `goal_complete`, `goal_pause`, `goal_resume`, `command_read`, `command_wait` and `wait_for_input`, `HARNESS_CONTROL_FIRST_PARTY_TOOLS` in `packages/runtime/src/codex-tool-search.ts`): when the signed first-party selection and permission ceiling can admit at least one of them, the first-party `opengeni` server joins the barrier and exactly those listed tools are always visible on every transport; its other tools stay searchable, a disabled family stays absent, and a selection without any harness tool keeps the server in the background. Base runtime tools (`exec_command`, `write_stdin`, `apply_patch`, `view_image`, `skill_read`, `request_human_input`, the Jev-backed `code_search` when the session was created with it on (migration 0520 freezes that decision, and only a deliberate switch-off or its reversal, never transient Jev health, may change it in a running session's cached prefix), and the provider-agnostic `web_search`/`web_fetch` when a deployment search provider is configured and the turn has no hosted search, see `docs/web-search.md`) are the closed non-MCP first-request set on every transport by name, independent of `ToolRef.eager`. `list_models` and `privacy_facts` follow the session's frozen `first_request_tools_revision` (migration 1513, set once before its first model request, copied by forks): revision 0 (every older session) keeps them in every request; revision 1 makes them searchable by exact name only while the turn has the router for other tools, so they never bring it; revision 2 also puts `tool_result_read` in every request (when the agent allows it), router or not, where earlier revisions keep it deferred; a chat whose first repository arrives mid-chat finds `repository_skill_read` through search rather than add it to its tools (`docs/prompt-epochs.md`); every other non-MCP function tool (Browser/Computer plus `generate_image`/`generate_video`/`get_video_generation_capabilities`) hides behind search on every transport. Every non-eager server begins preparing concurrently; ordinary text output does not join that work, but calls other than explicitly preparation-independent tools such as `skill_read` join the one exact preparation promise before dispatch, as do search, deferred invocation, Codemode activation, and catalog-dependent paths. Generic `tool_invoke` renames a valid call to the exact current authorized tool and binds it through the same `resolveMissingFunctionTool` hook as a native remembered name; leftover historical registration items stay stripped from provider history and user-visible events. Approval/human-input resumes and editable-artifact turns retain full preparation because they require the prior execution/catalog identity before continuing. Worker-side first-party MCP uses `OPENGENI_MCP_INTERNAL_URL`; `OPENGENI_MCP_URL` is the sandbox/external Codemode route.
- **One tool gateway, several protocol adapters.** `@opengeni/tool-gateway` owns canonical `{serverId, toolName}` identity, catalog digesting, schemas, validation, approval classification, authorization, and execution. Runtime assembles enabled first-party and integration MCP servers once; model tools, exact-attempt Codemode, current-human MCP, and workspace HTTP/SDK calls project that same provider set and invoke the same executor closures. Permission/resource filtering happens before provider construction, credential resolution, or `tools/list`. Codemode adds only its frozen attempt scope, durable operation journal, active-attempt fencing, sandbox delivery, and recovery; a deterministic submission conflict is never adopted, an ambiguous submission may reconcile only to an exact scope/catalog/identity/arguments match, and concurrent first submissions of one operation id converge to one creation plus one replay. Current-human approval capabilities additionally bind a private provider-authority digest; connection-backed approval preflight may not refresh credentials or record provider usage, and every connection-backed server in the current-human gateway gets that non-refreshing credential preflight (missing, inactive or reconnect-needed connections fail before a capability is issued). Browser `client.tools` and opaque-origin Sites must not rediscover providers or create provider-specific wrappers. Sites retain one self-contained HTML runtime plus editable source and exact requested tool identities; the parent filters the live gateway over one exact iframe `MessagePort`, keeps all credentials/workspace routing outside publisher-controlled code, and executes calls directly when the active immutable Site version requested that identity and the current viewer still has live authority. A Site call always runs as its viewer on the viewer's own account: a declared canonical connector identity routes per viewer (`apps/api/src/site-tool-routing.ts`), another member's personal route is never used, and a viewer without an account gets the existing connect card. When a Site call needs approval (or an account choice), the Opengeni frame around the Site, never Site code, shows one native confirmation (what, from which account, to whom, as the provider itself reads the exact arguments through `site-consent`, never the Site's description) with Send/Confirm, Cancel and "Always allow for this Site"; on confirm the host mints a `target-approvals` capability and retries the same operation. "Always allow" is a personal `site_tool_allowances` row for that person, Site, connector, tool and connection; it never changes the connection-wide permission (which also governs agents) and never overrides Block. Site code cannot carry approvals or reach `target-approvals`/`site-consent`. Published hostnames have no Opengeni frame and share an origin with their tool endpoint, so they never confirm in-page: they answer `site_tool_consent_requires_opengeni` and existing allowances still apply. Archived Sites receive no bridge. Archive/restore is recoverable publication state; never add hard delete, a second Site host/domain, or Site compute. See `docs/mcp-surfaces.md` and `docs/design/workspace-html-sites-2026-09-01.md`.
- **Codex history is canonical; credentials are not compatibility identities.** Subscription/model changes never mutate, filter, reclassify, or rewrite `session_history_items` or `agent_run_states`. Responses requests use canonical protocol items with narrow request-local compatibility projections; a Chat request may build one request-local transcript view for record types that Chat Completions cannot represent. Included hosted-search evidence is a portable exception on every API: `packages/runtime/src/hosted-search-evidence.ts` projects only returned URLs/titles/snippets into one bounded, untrusted, labelled record before model/portable-compaction accounting. Its form belongs to the session (`SearchRecordForm`, `sessions.search_records_as_input`): the original assistant-role message until the session's history projects the same in both forms, then for good a user-role runtime record (models imitate assistant-role records; in that form model-written copies replay as a short note), so no text an earlier request sent ever changes. Copies are kept out of the transcript in every session, never rewriting the hosted record or depending on a stored provider ID. Absent legacy evidence cannot be reconstructed. Historical `tool_search` calls/outputs are facts: never rerun, compare with today's tools, or change their execution mode. `remote_v2` compaction runs only on Codex, and a non-Codex turn first converts the session to `portable`; `portable` history may cross supported provider routes through the request adapter. New history rows omit Responses output-only item `status` at persist (`canonicalizePersistedHistoryItem` / `omitOutputOnlyHistoryItemFields` in `packages/codex/src/model-output-truncation.ts`) — pairing is `call_id`, and Codex's input schema 400s that field on function/message items. Item types whose Responses input schema requires `status` (hosted web/file search, code interpreter and image-generation calls, `apply_patch_call`/`_output`, `computer_call`, `local_shell_call`, `program_output`) instead preserve their actual status at persistence and on every route, Codex included, because it is required replay data (`packages/codex/src/replay-status.ts`, type-checked against the `openai` SDK); the search-evidence projection carries its known status as a historical fact. The Codex Responses normalizer (`packages/codex/src/normalize.ts`) still strips item `id`s and leftover output-only `status` request-locally for already-stored SuperGrok rows and mid-turn SDK items. Never rewrite stored history on a subscription/model switch or invent missing historical status. See `docs/web-search.md` and `docs/run-lifecycle.md`.
- **Generated pixels are artifacts, not prompt history.** Native image base64 must be retained and replaced by the closed `generated_image` receipt before durable history/events/RunState; adapter tools return that same receipt. Later native items become a deterministic request-local artifact fact, while adapter history keeps its provider-neutral tool call and compact receipt. The browser and sandbox resolve bytes through the authenticated file/artifact authority. Never put base64, object keys, signed URLs, or provider identities into the durable/model-facing prefix, and never replay an adapter provider call after its durable started fence. See `docs/image-generation.md`.
- **Tool results are lossless.** One result shows the model at most its inline tool-output policy (25k tokens, 100,000 UTF-8 bytes, by default). A larger result's full model-visible text is stored as a workspace File (`tool-results/<resultId>.txt`) and the model gets a view: a first line marking it partial, then the start (shell output: head and tail), then a note after the part shown; both carry the total size and the exact `tool_result_read {"resultId","offset"}` call that reads the rest from durable storage, with or without a sandbox. A view is rendered once when its result arrives and replays as stored, so a format change applies only to new results. The receipt (`tool_result_stored`) rides in `_meta`. One seam covers attempt tools (`projectAttemptToolResultForCaller`) and every SDK function tool (`installModelToolResultStore`); never add per-tool paging for size. A running sandbox also gets a copy; the store never starts one. `tool_result_read` follows the session's frozen `first_request_tools_revision`: from revision 2 it is in every request, so the note's call needs no search; earlier sessions keep it as a deferred tool behind the search router, loaded by exact name, so no existing session's tool list changes, and without a router the sandbox copy is their reader. A model `skill_read` of several paths returns each file whole or not at all and names the files left out with the exact read; one file larger than a result still goes through the store. Codemode receives exact results; the 16 MiB Codemode journal cap is unchanged. Model-only projections, such as the compact `knowledge_search`/`knowledge_prepare_save` copy and a local MCP bridge's own `projectModelToolResult` (compact Gmail mail cards), live at that same per-caller seam, never in the API tool, so Codemode keeps the exact contract. See `docs/run-lifecycle.md`.
- **Codex opaque-artifact rejection preserves durable truth.** Only the recognized HTTP-400 encrypted-content rejection family may invalidate provider artifacts. Under the canonical attempt locks, identify the exact active opaque history-row IDs and latest current-turn RunState receipt that participated in the rejected request, mark only those candidates provider-invalid, preserve their durable content/provenance, and recover the same logical turn through a temporary view that removes unusable opaque identities (and omits unusable remote-compaction blobs). If that exact candidate set invalidates nothing, fail instead of retrying an equivalent request. The family is the exact `invalid_encrypted_content` code or the recognized decrypt/parse sentence, and it applies to the remote-compaction request exactly as to an ordinary request: `shouldRecoverCompactionProviderFailure` routes it to the same invalidation settlement instead of a terminal `context_compaction_failed`. Every other definitive compaction rejection (HTTP 400/413/422) stays terminal but persists a closed `providerRejection` record (status, error type/code, `param` path, provider request id, never the message) on `turn.failed` and the `compaction.skipped` landmark, and the timeline names the rejected field instead of promising a retry. Never delete history, hot-swap credentials, or classify a generic 400 into this path.
- **Codex plan entitlement is re-checked, model-scoped, and plan-bound.** An empty-body HTTP 400, an explicit plan refusal, or `usage_not_included` on the Codex transport (including the remote compaction request) is evidence, not a definitive refusal: failure settlement re-reads the serving account's current plan under the exact lease holder before deciding. The empty-400 decision uses the persisted plan change record (`plan_previous_type`), which observers of an unchanged plan never overwrite, so an earlier usage read or token refresh cannot consume the evidence. A proven loss writes a `plan_entitlement` exclusion for that model only (never status, cooldown, or user model policy), bounded by a 24-hour TTL, and walks the pool through the ordinary checkpointed failover; an unexplained rejection stays terminal as `codex_request_rejected`. Never retry the rejected request, keep the encrypted-content 400 and quota 429 paths ahead of it, let any later observation of a different plan retire the exclusion, and never put the account email in failure copy. A refusal of the presented client version ("requires a newer version of Codex") is never plan evidence, whatever code it carries: it fails the turn as `codex_client_version_rejected` and writes no account or model state. The live model catalog (read under that same client version) routes a turn to the accounts that list its model; when no fresh catalog lists it, home-provider placement runs on capacity and the provider's answer decides, so a model the backend hides from every account never strands turns behind another account's reset. See `docs/codex-subscription-rotation.md`.
- **Codex Apps authority is separate from inference.** The deployment flag only enables the feature. Execution additionally requires exactly one explicit workspace designation; null means no Apps tools and there is no active/pinned/allocator/static-credential fallback. The Apps credential is independent of inference model, billing subscription, quota, cooldown, leases, pins, capacity, and rotation. Only its current human owner with `connections:write` (or admin-equivalent scope) may designate it; any managed human with that scope may clear it. Recheck the exact designation, active connection, owner membership, and owner scope immediately before every Apps request. Reconnect never transfers ownership, and disconnect clears the designation atomically. See `docs/mcp-surfaces.md`.
- **All-exhausted Codex capacity is a durable same-turn wait, not queue or user-message recovery.** When no allocator-enabled subscription is available for an admitted Codex turn, the worker atomically closes only the exact attempt as `waiting_capacity`, preserves that nonterminal turn and the session's active-turn pointer, and persists one session waiter (with an optional active-goal version fence). The workflow waits on its next-check timer (a bounded recheck that re-reads `/wham/usage` for exhausted connections whose last reading is 30 minutes old, since OpenAI can reset a limit before its reported reset) or a revisioned capacity signal, plus a bounded patch-gated jitter (`session-capacity-wake-jitter-v1`: up to 60 s after a fired reset timer, up to 30 s after a wake or an already-due waiter; only Pause/Steer/Cancel cut it short, and a worker image must never roll back past the patch), reconstructs the wait after restart/`continueAsNew`, then moves that exact turn to `recovering` after row-locked allocator re-evaluation and claims it with a new attempt. A long wait (reset at least 15 minutes away, unknown, or needing a person; `capacityWaitAttention`) is announced in the arm commit: a worker's parent gets an immediate `child_waiting_capacity` with `resetsAt`, delivered by the worker right after the commit, and a top-level chat's person gets a `session.notification.posted` (`capacity-wait:<turn>`, withdrawn when the wait resumes, is superseded or released). A session model switch (`session_set_model`) or a session Pause releases the waiting turn in its own transaction (`releaseCapacityWaitingTurnInTransaction`): the waiter is deleted and the same logical turn becomes `recovering` (`turn.recovery.requested{reason: model_switch|session_pause, capacityWaitReleased}`); a model switch applies the new model's accepted policy so the turn continues on it now, and Pause parks it `idle` for Resume (a later model switch also moves a paused, released turn). A workspace pause still leaves the waiter for Resume. Steer, cancellation, and other semantic fence changes supersede it cleanly. An effective workspace/organization source transition is a hard cutover boundary: the source advisory lock fences it while any Codex turn is running, awaiting action, recovering, waiting for capacity, or still holds a live lease; same-source pointer/rotation/allocator mutations may wake and re-evaluate the immutable accepted snapshot. Lease renewal is fail-closed too: a heartbeat response that arrives after the prior worker-confirmed deadline is discarded, and expiry-sensitive SQL uses execution-time database time. It never creates a queue row or synthetic input, polls with model turns, duplicates inference, independently settles/requeues the blocked turn, or consumes a reset/boost entitlement. See [`docs/codex-subscription-rotation.md`](docs/codex-subscription-rotation.md).
- **SuperGrok/xAI authority is explicit and its capacity wait is the same durable protocol.** Workspace scope is the default shared pool; user scope is explicit/private and frozen on the exact accepted causal turn or scheduled task. Never infer it from the session creator, current browser user, worker, or another subject's active account, and never introduce a consent prompt or ambient-user fallback. Definitive marked 401/403/429 failures may quarantine only the exact leased credential and atomically preserve the same logical turn behind the provider-tagged waiter; HTTP 200 SSE capacity/rate-limit terminals (overload codes, or the observed Grok sentence "currently at capacity due to high demand") are the same marked-429 refusal and must enter that waiter instead of `turn.failed`. Isolated "high demand"/"overloaded" wording is not enough. Ambiguous 5xx/partial streams must not walk the pool. Other HTTP 200 SSE `error` / `response.failed` / `response.error` / `response.incomplete` terminals are intercepted in the SuperGrok transport: persist the bounded exact provider message on `turn.failed`, keep request lifecycle audit metadata-only, and do not put that text on stdout/OTEL. See [`docs/supergrok-subscription.md`](docs/supergrok-subscription.md).
- **Sandbox warming is bounded and tracked.** A provider instance id must be persisted on the warming lease immediately after create returns, before readiness/setup. A turn waiting on another worker's warming lease is bounded by `OPENGENI_SANDBOX_WARMING_TIMEOUT_MS` (default 600000) and fails clearly on backend capacity/create timeout instead of heartbeating forever. Sandbox Environment verification reuses this canonical lease lifecycle, accepts only a clean spawner, and is gated by `OPENGENI_RIG_VERIFICATION_LEASE_OWNERSHIP_ENABLED` (default off); never restore the legacy unleased verifier. Every failed or expired warming invalidation advances the lease epoch before exposing cold/draining, permanently fencing late non-abortable provider-create callbacks from a successor acquisition. The Modal orphan sweep must immediately re-read durable attribution before terminate and fail closed when that read is inconclusive. A cancelled turn attempt (Pause, Steer, worker shutdown) never terminates a box it already published warm; it only drops its holder so the replacement attempt resumes that box by exact id. The turn finalizer joins every still-running physical establish (bounded, independent of the finalizer cancellation signal) so an unpublished box's own terminate + warming rollback commits before a shutting-down worker exits. A missing box that was never published (provider recovery still `creating`) is not a lost workspace: the cold commit keeps the pre-warming restore truth instead of `unrecoverable`.
- **Modal checkpoints and finite deadlines are one maintenance-cutover protocol.** Migration 0138 may run only with every `opengeni_app` API/control/turn session stopped; after it commits, never start an older image. Every returned native snapshot is registered immediately as an immutable provider-bound artifact, publication rotates only exact current/previous lease references, and bounded global GC owns every unreferenced candidate/current/previous artifact even after parent deletion. Restore must consume the current receipt and compare its provider binding against the exact authenticated client embedded in the created session before hydration; a separately resolved ambient Modal client is not authority. Modal native restore never uses tar/inode/tree equivalence. Provider deadlines are stamped at create, new work is fenced once rotation is requested, and each global rotation/claim/recovery pass remains batch-bounded.
- **Every persistable `/workspace` writer uses one durable turn/direct/process authority.** Before a provider operation that may change the durable workspace, one transaction binds the exact session group, warm lease epoch, provider and pinned route to either the canonical turn-attempt holder, an API request UUID with holder `direct:<request UUID>`, or an exact retained-process UUID with holder `process:<process UUID>`, then increments `workspace_generation` and inserts its admission row. Every admission and retained process also freezes its authority tuple (migration 0277): causal initiator, initiating human, the organization-membership grant identity with observed revision, and the session tenancy epoch/visibility/owner - a turn copies its accepted frozen snapshot, a direct request resolves its principal through the tenant-fenced `resolve_workspace_writer_grant_identity` seam, and a retained process inherits its parent admission verbatim. A revoked/suspended grant or an unattributed pre-0277 tenancy half fails a NEW mutation closed (`authority_revoked` / `authority_unattributed`) before any generation is consumed, but never terminates or re-owns the running provider process. A yielded process promotes its parent admission and process holder atomically and keeps both live until exact exit/loss proof; direct and process holders never inherit the turn-quiescence fallback and block capture themselves, except that a warm point-in-time (Modal native) checkpoint runs around an active background command, supervised or not (its process holder and parent admission; migration 0685 narrows the supervised capture guard to exactly that warm concurrent claim and its fold) and around viewer and interaction holders, whose tunnels write without admissions; the claim records that (`archive_capture_concurrent_capture_id`, migration 0659), only the warm publication may publish it, and it records the archive one generation behind the workspace, never complete. Between turns the reaper's idle checkpoint sweep (migration 0680) captures any dirty warm box no turn holds at the snapshot interval. Ordinary turn finalization drains every registered yielded shell before capture even when no Pause/Steer receipt is required. A bounded global reconciliation may inspect direct owners or closed exact attempts after finalizer/worker death, but owner state, age, timeout, and claim expiry never prove exit: only exact provider exit/loss proof is checkpointed before the same full-identity-fenced settlement. Unknown/running/mismatched observations preserve all blockers; reconciliation never terminates a provider instance or snapshots a workspace. Definitive provider loss atomically marks only active processes on the exact lost lease epoch/provider as lost, rejects every matching open admission, closes matching PTYs, removes only their process holders, and then advances the lease epoch; unrelated or terminal rows remain untouched. A managed retained-process settlement includes its linked background-command terminal event/input/wake in that same transaction, so persistence failure leaves the process/admission/holder active for a proof-only retry. The exact provider promise is physically settled whether it resolves or rejects; resolved output must separately pass the matching authority/lease/provider/route fences. Capture publishes complete only when the closed write set has no blocker and `archive_generation === workspace_generation`. Never replay an admitted operation whose provider outcome may be ambiguous.
  Admission, ordinary settlement, and yielded-process promotion share one canonical lock prefix—workspace control, workspace, session, turn/attempt or process, then admission, then lease—so parallel completion and promotion cannot deadlock and strand the checkpoint gate. Once the provider promise is terminal, retry only that exact idempotent settlement transaction on PostgreSQL deadlock/serialization failure; never replay the provider operation.
- **Worker deaths recover the same logical turn, never by manufacturing queue work.** A graceful shutdown or ungraceful worker loss checkpoints the durable conversation truth and moves the exact turn to `recovering`; the workflow claims that same turn with a new attempt UUID and generation. Recoverable settlement closes ordinary in-flight tool receipts outcome-unknown but preserves every interruption-stamped open-suffix row as the exact approval/human-input resume authority; destructive terminal failure/cancellation or superseding settlement clears the whole turn ledger. It does not create a prompt, resume notice, or machine-generated queue row, and never reconstructs resume authority from history or `agent_run_states`. A dying activity never performs a competing terminal settlement, and late callbacks remain visible as rejected evidence without becoming current truth. Do not add automatic Temporal retries around the side-effectful agent activity.
- **Resource-based turn-worker memory targets remain enforced after admission.** The resource tuner prevents new activity admission when its target is already exhausted, but long-running turns can grow after they were admitted. After each durably reconciled model response, the turn worker coalesces a forced process-local collection only when JavaScript or external memory has reached 512 MiB; active turns and their exact context remain reachable and keep running. The worker also samples whole-host `MemAvailable` plus the most pressured finite process cgroup or ancestor continuously. A sustained emergency breach requests the same graceful worker drain/checkpoint path used by a rollout; it never kills an activity directly, adds a turn-duration limit, discards a durable checkpoint, or replays an outcome-unknown provider operation. Fixed-concurrency and control workers do not run the emergency guard.
- **An active human wait makes conversational Send authoritative.** When an unpaused session is in `requires_action`, a normal human/operator Send is promoted inside the canonical prompt transaction to Steer-equivalent replacement: pending approval, structured-human-input, and interaction-intervention state is cancelled, the new prompt is placed first, and the workflow wake retains control priority. Service and agent messages, running/recovering/capacity turns, and every explicitly paused branch keep their existing semantics; a normal Send never resumes Pause.
- **Every turn attempt is fenced; lifecycle settlement is atomic.** Before model/tool work, a claimed turn registers a first-class UUID attempt plus its execution generation and exact Temporal dispatch. The whole pre-inference claim transaction may retry `40P01`/`40001` with those same identities; provider/tool work is outside that retry. If an activity still fails before its attempt row exists, every typed persistence failure from that atomic database claim—including constraints and authorization guards—must enqueue a delayed durable wake and re-peek because no provider or tool effect can have occurred; operational outages and rolling-legacy unknowns follow the same recovery path. A disposition-only retryable result from a replay-compatible worker has the same recovery meaning if the exact attempt did commit ambiguously. Durable data that only a newer release can read (an unknown enum option, literal, discriminated-union member or strict-object key: a rolling deploy handing newer work to an older turn worker) is `contract_skew`, not malformed state: it follows the same recovery path for at most `PRE_CLAIM_CONTRACT_SKEW_RETRY_WINDOW_MS` (30 minutes of consecutive skew in the workflow), then fails permanently with that code. Only malformed non-database state, permanent claim invariants and skew that outlasted the window atomically fail the exact runnable obligation without fabricating an attempt; they record the underlying error's class name (`errorClass`), never its message. Repair of an older terminalized pre-claim failure is root-session-only, requires a no-turn status event and an exact durable failed-update set (or legacy event proof for that failure epoch), and never reverses parent-facing child terminal truth. Its idempotency receipt binds the failure sequence, pre-repair last sequence, update count, and exact update-set digest; reusing an operation id with different recovery authority is stale, never a false replay. Approval and capacity signals must interrupt recovery backoff even when received during activity execution or failure settlement. The canonical event-write order is the workspace-control advisory lock plus `workspace_inference_controls FOR SHARE` when control-aware → the actual `workspaces` row `FOR KEY SHARE` → UUID-ordered sessions `FOR NO KEY UPDATE` → UUID-ordered exact turns `FOR UPDATE` → UUID-ordered exact attempts `FOR UPDATE`. `lockWorkspaceInferenceControl` takes `pg_advisory_xact_lock[_shared](hashtextextended('workspace-control:<workspace id>', 0))` before the row in the same mode because PostgreSQL row locks let a new `FOR SHARE` join a share-locked tuple ahead of a waiting `FOR UPDATE`, so continuous claim/settlement/append traffic across many sessions starved Pause/Resume for hours; the heavyweight advisory queue is FIFO, so mutators wait only for the holders that preceded them and sharers keep flowing between mutations. Only genuine control mutations (Pause/Resume/Cancel, workspace control, auto-resume, settings narrowing, quiescent tree deletion) take `update`; Send, Steer, queued Steer, and realtime ledger sync use `lockWorkspaceInferenceControlForAdmission`, which holds `share` while the target branch is active and escalates to `update` only for a paused branch by rolling back a savepoint before requesting the exclusive prefix (never an in-place upgrade, which deadlocks between two escalating sharers). Read projections (`getSession`, session lists, discovery) read the control row with lock `none`; they are not writers and must not join the prefix queue. A transaction that locks the control row through another path (SECURITY DEFINER function, trigger, raw SQL) must already hold the prefix through the helper or must never call the helper afterwards for that workspace. Request-scoped API mutations (Send, Steer, Pause/Resume/Cancel, workspace control, realtime sync, queue move/edit/delete, composer draft, MCP agent message/Steer, settings narrowing, quiescent tree deletion) pass `workspaceControlRequestLockTimeoutMs()` (the `@opengeni/config` setting `workspaceControlLockTimeoutMs` from `OPENGENI_WORKSPACE_CONTROL_LOCK_TIMEOUT_MS`, default `WORKSPACE_CONTROL_REQUEST_LOCK_TIMEOUT_MS` = 20 s, validated at boot and installed into `@opengeni/db` once by `createApp` via `configureWorkspaceControlRequestLockTimeoutMs`; never parsed from env per request), one wall-clock budget shared by every lock step of the admission (advisory, row, and a savepoint escalation), so a wait that exceeds it fails with the typed retryable `WorkspaceControlBusyError` before any write instead of pinning a pooled connection and a snapshot for the life of the HTTP socket; `app.onError` renders it once for every route as a 503 (`retryable: true`, `outcomeUnknown: false`, `details.code: WORKSPACE_CONTROL_BUSY`), the MCP orchestration envelope reports `<tool>_workspace_busy` with a retry hint, and Slack interactions keep the raw typed error so it stays transient. Worker settlement and claims never pass a bound, and the remaining HTTP-originated shared takers (session create, goal clear/update, session MCP approval/tool-policy writers, realtime session begin/end) stay unbounded by design: they hold only `FOR SHARE`, so they wait solely behind an exclusive holder or a queued mutator. Generic audit/title appends skip the control row but use the same workspace-key-share prefix, so unrelated sessions in one workspace remain concurrent. Retained-screenshot prepare is not an event writer but takes that same prefix before insert so its turn/attempt FK checks cannot invert against event writers; retry only that idempotent prepare transaction on `40P01`/`40001`, and never fail the tool from a leftover persistence error. Session primary/composite identity keys are immutable; the weaker row lock deliberately remains compatible with FK `FOR KEY SHARE` checks while excluding concurrent session mutation. Events, conversation history, run state, context replacement, input-token signals, queue/control state, system-update bundles, turn state, session pointer, and sequence commit must all reject a replaced attempt. A rejected callback is retained as `turn.event.rejected_late` evidence. A normal Send appends a prompt but never mutates an unsettled Pause/Steer fence. Never restore append-then-CAS or a dying activity's independent cancellation write.
- **Terminal session cancellation is one atomic subtree fence.** Under the workspace-control lock, Cancel marks the selected session and every existing descendant terminal, drains every queued/non-running turn and pending machine input, and interrupts live attempts without treating Temporal cancellation as physical quiescence. Send, Steer, Resume, and child creation must serialize before that commit or reject the cancelled ancestor afterward. The same transaction registers a durable wake for every affected workflow—including approval and capacity waits with no live attempt—and, when the selected root is a child, enqueues exactly one typed cancelled-child result for its surviving parent with the causal delegation snapshot. Terminal state therefore cannot leave either a cancelled Temporal run or its manager parked indefinitely. Active attempts retain exact ownership only until interruption settlement records `turn.cancelled`; their durable quiescence receipt remains authoritative.
- **Voice connector accounts are frozen at authenticated entry.** New realtime leases persist native account bindings and personal delegations; live delegation and end/expiry transcript handoff copy that exact snapshot. Never borrow later participants or retrofit old accepted work. Physical provider use still rechecks current authority. See `docs/remote-mcp-credentials.md`.
- **Conversation targets are context, not authority.** `session_target_get/set` retains optional versioned context without transferring voice or dispatching work. Recheck target access live. `session_message_status` follows an existing caller-owned update to its exact consuming turn/generation; never substitute an unrelated latest result. See `docs/session-monitoring-mcp.md`.
- **Realtime is a coexisting conversational transport for the same ordinary session.** One authenticated browser owner/connection remains exclusive, but realtime never fences human composer/queue/Send/Steer or ordinary/recovery/maintenance claims. A valid provider delegation uses the exact canonical prompt `Steer` transaction with a service initiator and immutable realtime provenance. Accepted human Send/Steer mirrors once as typed silent `session.context.append`; same-call progress/result uses commentary/speakable `delegation.context.append`, while pre-existing/direct/prior-call work uses session-wide appends. Codex persists complete provider `turn.done` rows. Azure Live persists timed fragments as explicitly tagged `transcript.segment` application groupings, never fabricated provider turn boundaries. Drain Azure and persist its final fragments before replacement startup history is read or the mode ends; a close timeout is uncertain and retryable. Every delegation carries the bounded finalized dialogue delta since its prior fence. End first seals and durably drains parsed provider events, then submits only the remaining finalized tail after the latest fence through canonical `Steer`; its projection row is audit/idempotency provenance, never hidden worker context, and an empty tail creates no turn. A later voice call receives bounded durable session history plus prior finalized voice turns as inert role-labeled continuity with an explicit silence instruction; that history is conversation only (user words and assistant replies, never the compaction checkpoint or developer context items) and is framed as possibly out of date, never current state. WebRTC negotiation and every live delivery/ACK must prove the exact active authenticated browser owner, session, connection, and epoch before provider data moves; owner proof never crosses the broker boundary.
- **Every accepted turn freezes its initiating principal.** Human/API turns capture the authenticated subject that accepted that turn; scheduled, compaction, goal-continuation, and service-only coalesced internal work use explicit service principals. An Agent Steer remains the causal initiator when authority-neutral ordinary machine notices coalesce into its inference, so incidental batch timing cannot erase its inherited subject. Child lifecycle and goal-continuation updates instead freeze their exact target causal turn and must claim separately from a Steer or another target turn; even malformed historical authority-bearing rows receive an isolated claim rather than borrowing a coalesced principal. A session creator is a separate frozen fact used only for creation attribution and idempotent first-turn repair. Queue edit/reorder never changes authority; Steer creates new authority. Agent-spawned work inherits through the worker-signed calling-turn reference and records bounded provenance. Recovery, approval, and retries preserve the same turn. `session_turns.initiating_human_subject_id` is a bounded, update-immutable causal-human selector, not a standalone grant or a way for a service to impersonate that human. Named human-bound capabilities may consume it only with their own exact fences. The generic workspace-artifact mutation family (create, publish, rollback, archive, and restore) does not consume it: the request carries worker-signed exact attempt claims, and PostgreSQL revalidates their session/turn/attempt/execution generation, current live turn and attempt, selected artifact mutation tool, `artifacts:publish`, and absence of a pending interruption. Pure service work (an owner-less scheduled run) passes the same fences and gets workspace-shared artifacts with no Only me owner. Direct human artifact API requests continue to authorize from their ordinary authenticated access grant. Never infer authority from the session creator, sandbox token, current worker, or current queue head.
- **Workspace governance is frozen per logical turn, from when the turn starts running.** Instruction-policy, organization-instruction (`organization_instruction_policy_snapshots`, whose insert trigger holds the session/turn/attempt row-lock fence through commit) and organization-profile snapshots resolve when the turn's first attempt that does not park it for capacity runs (not at acceptance, so a turn that waited in the queue or for capacity sees governance activated meanwhile); every later attempt of the turn resolves as of that first snapshot, so recovery keeps what the turn's model requests saw and changes reach the next turn. Skill descriptor snapshots stay frozen at the accepted logical-turn boundary; replacement attempts reuse them. Agent learning freezes Knowledge, instruction and Skill modes in `agent_learning_snapshots`, preserving causal policy through child work, continuation and recovery. Historical Company Brain snapshots and content-free selection receipts remain recovery evidence, not a source of new Memory candidates. Runtime composes only authorized active instruction bodies and Skill descriptors; full Skill content is retrieved on demand. Source text, findings and pending revisions never become instruction authority. `knowledge_search` defaults to published records; explicit `view: "needs_review"` lets agents discover and update unapproved proposals without publishing them. `knowledge_save` applies the accepted category policy: Automatic publishes, Review first stages, Off refuses authoring. All reads still enforce current scope and transitive evidence access. Pure service work never manufactures a personal owner. See `docs/knowledge.md`.
- **Connection ownership and executable personal authority are separate from turn initiation.** MCP and first-party social capability setup defaults to a workspace-owned connection; personal ownership requires the explicit **Connect only for me** choice. An omitted ownership is never resolved by guessing: the MCP OAuth start keeps its documented `defaultOwnershipFor` profile default, while the Integration Definition OAuth start refuses an ambiguous omission with a 422 because silently choosing either value is a defect — `personal` inverts the documented default and `workspace` widens a newly connected mailbox to the whole workspace. A profile that allows exactly one ownership is unambiguous and still resolves. Never re-introduce a bare `?? "personal"`. Only a managed human may own a personal connection: an API key, the `configured:` key, a service principal, an agent attempt, a grant failing `contextIntegrity`, or any principal substituting another subject is refused with an explicit 422 instead of silently minting a machine-owned personal row or downgrading to an ownership a personal-only profile forbids. `bind_connection_authority` cannot mint the `user` authority scope for such a subject anyway, and personal execution resolves only through a human's frozen delegation snapshot. Because an OAuth callback carries signed state rather than a live principal, every start path that may persist a personal owner stamps a `personalOwnerVerified` claim into its signed state and every such callback requires it; a state minted before that claim existed fails closed. Workspace-owned connectors sign it too, because it is also how a callback finds a managed human's authority in their own Personal workspace (no membership row): every owner-bound state mints it through `connectOwnerStateFields`, `ConnectOwner.personalOwnerVerified` is required, and every cookie-less, owner-bound callback re-checks its owner only through `requireConnectOwnerAuthority`, never a bare `getWorkspaceGrant` (cookie-based callbacks such as the legacy GitHub install re-check the live session instead) (`apps/api/test/connect-owner-state-surface.test.ts`). Official Gmail and Slack's hosted MCP (`https://mcp.slack.com/mcp`) are stricter: they are personal-only, and OAuth start, callback, reconnect, and capability enablement must reject workspace-owned bindings so every member connects only their own account. Shared Slack authority is exclusively the Opengeni workspace bot (`app_install`), whose bot token now carries `search:read.public|files|users`; never reintroduce a workspace-owned `slack.com`/`oauth2` proxy identity. See `docs/slack-bot.md`. A personal connection becomes executable only through the exact immutable delegation snapshot frozen on the causal turn or scheduled task. Direct Send/Steer snapshot the authenticated subject's selected active rows; children copy the spawning `parent_turn_id`; goal continuations copy the latest finished causal turn; accepted schedule occurrences copy the task snapshot; ordinary internal updates coalesce only when their snapshots match. Recovery and approval retain the same turn snapshot. At execution, revalidate exact workspace membership plus connection id/provider/kind/owner/status; if unavailable, omit only that MCP and emit the visible personal-authority warning instead of borrowing another subject's row or aborting unrelated work. Workspace-owned connections take the same accepted-use authority (migration 0279): every credential resolution and provider request revalidates the exact live workspace row - same lifecycle fences, same idempotent audit facts - and a frozen personal snapshot for the same turn+server denies a workspace-scope borrow outright; only a pre-snapshot ref with no connection id keeps the bounded unprivileged legacy resolution. Public queue/turn/task projections expose only `{serverId, providerDomain}`, never connection UUIDs or owner subject ids. Gmail's REST bridge is transport substitution, not new authority: it is the unconditional sole execution path for the official-Gmail connection (never a passthrough to Google's Developer Preview MCP endpoint), and it may resolve its credential only for the canonical Gmail `users/me` REST subtree. Google Drive publication freezes its exact output destination on the accepted delegation and fails closed on live drift; every publication sits behind exactly one durable execute-once connector fence - the attempt connector-action wrapper for model callers, the tool's own registration for Codemode callers (never both: a second registration would mint a duplicate ledger row and deadlock the ask policy) - settling `not_executed` (retry-safe) before the first mutating provider request and `uncertain` (outcome unknown, never blind-retried) after it.
- **Slack workspace routing splits home from target tenancy.** Home is the installation binding: the bot credential and connection, the post/update/delete ledgers, the inbox rows, `slack_bot_user_links` identity, App Home, reaction-summon settings, Slack task policy, and the route/prompt tables. Target is the routed workspace: the `slack_interactions` row, its action handles, progress deliveries, shared-task origins, the grant, the session, and every session event. Every bot client is built from home: the interaction edge fails permanently when the installation binding no longer names its exact connection, while delivery and shared-result publication instead fall back to the interaction's own tenancy (the pre-routing behaviour, still fenced because the post ledger claims the connection under the tenancy it was given). The read-only bot tools frozen on a Slack-origin session are the one genuine exception, running under the session's grant and so resolving a target-workspace connection. A routed workspace never falls back to the installation's when the subject lacks access and no session is created, but only an ordinary Slack message (mention, command, DM, shortcut, thread reply) ever offers the access-request link, and only for a resolved route other than the installation's own workspace or a mapped thread, whose authority then failed; an unreachable or ambiguous prefix, an empty candidate list, and a refused picker answer are all refused without one, while a lost mapped thread, any route while the flag is off, any resolved route whose live grant lacks `sessions:create`, and a reaction summon whose resolved route fails authority all fail silently and permanently. Enabling the flag is therefore a visible change: the resolver stops short-circuiting to the installation, so a single-workspace install resolves a sole candidate and posts a refusal where the old code was silent. The identity link itself stays home. Routing is decided from durable facts before any agent runs, so it is never a model judgement, and it is same-organization only by table CHECK. Both content-free tenancy probes are organization-fenced, and neither leans on `SECURITY DEFINER`, which does not escape FORCE RLS under a non-superuser owner. They escape it differently: the interaction probe opens its own row through the 0243 private transaction-capability pattern, while the action-handle probe reads a private trigger-maintained ids-only mirror instead, because that table's RESTRICTIVE visibility policy cannot be opened by a permissive one. A channel never counts a personal workspace as a routing candidate: it is the wrong destination for a shared thread, and because every managed member is provisioned one, counting it would mean nobody ever had exactly one candidate and a single-shared-workspace organization would be asked to choose in every channel. A bot DM still resolves the sender's own personal workspace. The whole feature is governed by `OPENGENI_SLACK_WORKSPACE_ROUTING_ENABLED` (default **on**); setting it to `false` is now the deploy decision that restores the short-circuit. See `docs/slack-bot.md`.
- **Delegated service provenance never replaces authorization.** A trusted embedding host may sign a service-only causal initiator separately from the delegated grant subject. The grant subject and permissions remain the access boundary; the service assertion is immutable provenance only, cannot impersonate a human, and cannot coexist with exact worker-signed agent-attempt claims.
- **Goal mutations and their timeline facts are one session-sequenced commit.** Agent/API set, update, complete, pause, resume, and clear use the canonical event-write prefix—`workspace_inference_controls FOR SHARE` when control-aware, then the actual `workspaces` row `FOR KEY SHARE`, then the session `FOR NO KEY UPDATE`—before mutating the goal and appending its event in that transaction. Agent `goal_update` additionally requires one target-scoped operation receipt that atomically stores its exact result and remains replayable across replacement attempts without overwriting a newer revision. Never mutate a goal and append/publish its event in separate commits, and never take an unnecessary workspace `FOR UPDATE` solely around a goal event: both patterns can recreate the active-turn/goal-tool self-lock.
- **Report delivery is a native document artifact contract.** Agents answer in chat by default, including summaries, reports, briefs, letters and plans written on request. A document the user asks for, an edit to an existing document artifact, or a report too long to read comfortably in chat (including a secondary audit) goes through the Documents Skill before authoring, and the chat reply gives a short summary plus the link rather than a restatement. Inside a goal, persist declared requirements and verify current-head inspection evidence and live artifact access before goal completion; never create a goal only to declare a document, and never substitute a sandbox path, raw file ID or agent-authored boolean. A Word, Excel, PDF or PowerPoint file the user sends to be changed, or asks for in a format the artifact exporter does not serve, is made or edited in the sandbox with ordinary tools and published instead. Preserve ordinary chat, internal worker findings, source-code links and explicit local-file workflows. Keep routing in operational instructions, procedure in the bundled Skill and checks in the goal/artifact domains; do not classify or rewrite conversation content heuristically. See `docs/goals.md`.
- **Temporal cancellation is not physical quiescence.** Receipt-gated v2 workflow histories first close and fence the exact attempt in Postgres, then request nonblocking Temporal cancellation. The exact `runAgentTurn` activity owns the hard sandbox/tool fence, including draining sandbox/tool operations plus attempt-owned Git, Codemode, and generic run-credential renewal/materialization writes, and normally writes `quiesced_at` immediately after they drain; that receipt, its queue event/session revision, and the exact workflow wake commit atomically. If all three direct receipt transactions fail, the same activity retries delivery of one immutable account/workspace/session/attempt/workflow-run/activity proof through `signalWithStart` (bounded delivery backoff, no DB re-evaluation). The workflow must persist every accepted proof before peeking, closing, or continuing as new through its DB-only control activity with unbounded Temporal retry. If the activity process disappears after logical interruption, `cancellation-wait` may recover the same receipt only after Temporal proves the exact persisted workflow-run/activity identity is absent or its server-owned heartbeat lease expired **and** the complete durable writer set is closed: the attempt is closed, its interruption is settled, and every turn admission, retained process, and retained-process child admission is physically settled. The heartbeat lease proves only that the activity owner vanished; it never substitutes for provider-operation exit/loss proof or writer settlement. Arbitrary age, workflow closure, holder expiry, or a merely requested cancellation remains insufficient. The existing Postgres receipt transaction remains the only authority that can set `quiesced_at`; accepted interruptions require this receipt before admission. NATS publication is live fanout only and neither creates nor substitutes for the receipt. Attempt-qualified credential-generation deletion plus provider/batcher/lease/cache/recording cleanup after the fence is detachable and cannot erase successor state. Accepted Pause/Steer interruptions keep claimers blocked until the physical receipt exists even if the Temporal activity completed or failed; the workflow may close after a bounded `cancellation-wait` and is restarted by the proof signal or wake outbox without a quiescence scanner, polling loop, synthetic prompt, effect replay, or duplicate visible work. Queue stopping telemetry is scoped to the latest attempt and may be true with an empty visible queue. Keep heartbeat cancellation delivery throttled to five seconds. Histories without the `session-attempt-quiescence-v2` patch retain the v1 WAIT/fallback command order only for deterministic replay; new histories must never take that path, and it may be removed only after those runs drain.
- **Legacy command uncertainty is not a global inference stop.** Only the inference claim/peek predicate may exempt an exact closed lease-lost attempt’s unknown Modal home-route exec admission with no retained locator. Preserve actor/turn/generation matching, existing model recovery warnings, unknown admission truth, and strict quiescence and Pause/Steer gates. Separately, an orphaned request (a turn request the database marked `orphaned_at` because its turn finished or its attempt closed lease-lost, or a direct request whose API process died; holder gone, no retained process, unknown outcome; `crashedWorkerOrphanAdmissionSql`) no longer blocks point-in-time captures, drains or containment; it is rejected only in the cold commit after the reaper stopped the exact box or proved it gone. Only `reconcileSessionAttemptQuiescence` also rejects every request of any kind (file or editor write, command, stdin, setup) left on a live box by a worker that went away (a `worker_shutdown` recovery closure, or a worker-death closure: `lease_lost_recoverable`, or `failed` with `worker_death_redispatch_exhausted`), once Temporal proves the activity settled and the turn worker's process-exit deadline has passed since the closure (`settleExitedWorkerAdmissions`), and then wakes the session so the interrupted turn resumes; Pause, Steer, cancellation, other closures, retained processes and recorded-unknown setup keep the gate. Requests stranded on an ended Modal epoch are settled by the reaper only after a terminated observation of the exact historical sandbox; lease succession or NotFound is never proof. Never replay a command or manufacture its exit.
- **Settled live-owner recovery is proof-specific, not an observer side effect.** Re-inspect the original stored Temporal run/activity and revalidate exact scope/current owner/control and both writer predicates under canonical locks before close. Commit the ordinary quiescence receipt, bounded same-turn recovery and wake atomically; unknown/pending proof, any writer or Pause holds. Version the new workflow command and retain old-run identity across continue-as-new.
- **Durably adopted background commands are session-owned, not attempt-owned.** Adoption must commit the exact provider locator under the canonical control + exact-attempt fence before a session-owned live command ID is returned. Docker and local commands run under the in-sandbox supervisor (`durable-shell-process.ts`) and are adopted like Modal's, interactive shells included; a later turn reaches them only through `findRunningSessionBackgroundProcess` on the exact home epoch and instance, never adopting or finalizing them again, and idle command containment drains a box they alone keep warm. Only handles held in one worker's memory (the SDK's small Local/Docker ids for `runAs` or unsupported boxes) stay turn-scoped: return them after the requested bounded wait, keep them on the turn cancellation fence, and stop/settle them on ordinary completion or interruption before capture; they never become durable background rows or terminal notifications. During Connected Machine adoption, the op-stream yield path temporarily owns exact failure cancellation so Steer cannot cancel after the transfer begins and a rejected adoption still exact-cancels. Normal turn completion and Steer detach from durably adopted commands without cancellation. Session/workspace Pause and terminal Cancel atomically move matching commands to `stopping`; Resume never revives them. Managed commands retain their exact process holder and sandbox, while Connected Machine commands retain the physical control workspace, enrollment, connection instance, and op ID. Session/workspace deletion blocks on active command authority; successful source-workspace deletion alone prunes settled cross-workspace origin history. Reconciliation accepts only typed terminal provider proof, checkpoints it before settlement, and never rebinds to a successor or infers death from age/offline state.
- **The pre-deadline save is mandatory.** Inside `sandboxDeadlineMandatoryCaptureLeadMs` before a requested provider deadline, deadline containment and the zero-holder drain stop waiting for command stop grace, owner quiescence, sibling inactivity or open requests; only live non-process holders, supervised commands and operator reaper holds still block. Open requests are recorded in `deadline_forced_admission_ids` (0676), excluded from drain publication and rejected only in the cold commit after exact termination. See `docs/run-lifecycle.md`.
- **Idle-command containment has an explicit opt-out, not a deadline bypass.** `OPENGENI_SANDBOX_IDLE_COMMAND_CONTAINMENT_MS=0` normalizes to the existing absent runtime window and disables only new idle-command enrollments. Unset/blank inputs still derive the default and positive windows retain their bounds. Never pass zero into the database inventory, undo an enrolled drain, or disable provider deadlines, capture, ordinary idle-lease reaping, or turn/wait/holder fences as part of this opt-out. See `docs/run-lifecycle.md`.
- **Stream cancellation must not accumulate losing promise reactions.** Temporal's `Context.cancelled` intentionally never settles when an activity completes normally. A long token/event loop must therefore await its iterator through `Context.cancellationSignal` with a listener removed after each successful read; never `Promise.race` every event against the lifetime cancellation promise. Preserve the exact cancellation reason and one-pending-read behavior.
- **Session replay must bound upstream payload reads.** SSE uses byte-selected durable pages before formatting frames. Interactive page planning sizes only the selected prefix; one oversized event stays complete and travels alone. A short page is not EOF, and the downstream one-frame queue is not a substitute for an upstream byte bound.
- **Accepted direction wake delivery is admission-aware.** Temporal accepting `queueChanged` or `sessionControl` is transport evidence, not proof that a closing or continuing workflow observed Postgres. While effective control is active, the current coalesced wake revision remains unacknowledged while an accepted human/API turn is still queued, and any wake remains unacknowledged while an `agent_steer_instruction` is pending; the bounded dispatcher keeps retrying until the attempt-fenced claim adopts each direction exactly once. An older acknowledgement may advance only its own revision and cannot hide newer queued work. Duplicate signals remain wake hints and cannot duplicate inference. A real Pause is a truthful admission blocker and may acknowledge the old revision; Resume must commit a fresh wake revision for the still-pending direction.
- **Historical interruptions never become new control signals.** Wake repair emits `sessionControl` only for an undelivered control revision, an actionable interruption, or a settled interruption whose exact attempt still lacks physical quiescence. A fully quiesced historical Pause/Steer row is audit evidence only; it must never upgrade a later ordinary queue wake or cancel an unrelated live attempt.

The agent turn implementation and Temporal activity identifier are both
`runAgentTurn`; session control uses the `sessionControl` signal. The production
cutover drains and terminates every old session workflow before the new worker
starts, so no removed activity/signal identifier or replay adapter belongs in
the new runtime.

Internal-update history receipts are per atomic delivery batch, not per logical
turn. A resumed attempt can attach a new batch after its resolved open suffix;
preserve earlier receipts and canonical history order instead of requiring one
history-item id for every update delivered to that turn.

Successful first-party `wait_for_input` is an enforced runtime turn boundary,
not model-visible advice to keep calling tools until a final answer appears.
Preserve trusted acceptance state, the settled tool batch and canonical history,
ordinary worker settlement, and the first same-turn deadline across retries.

Preclaim persistence rejections are not all transient. Preserve accepted work
behind the typed durable admission block for non-operational failures; only
authorized Resume or new Send/Steer requests recheck. Never repair missing
membership/grants or invent a principal to make admission succeed. See
`docs/run-lifecycle.md` for snapshot fencing and mixed-worker rollout limits.

Queue-row Steer is an explicit admission recheck, like Send/Steer and Resume:
clear the retained pre-claim block atomically with its queue transition and wake,
but never on receipt replay. Paused recovering turns and subscription capacity
waits stay resumable; idle projection or age alone is not abandonment proof.

Ordinary same-human agent input uses the receiving session's last started
user/API execution context. Advance its server-owned pointer only on the first
durable `turn.started`, never queue/claim or recovery. Preserve exact receipt
generations and live revocation; restricted/foreign inputs, schedules and Steer
retain explicit authority. Migration 0608 requires drained writers and only
context-aware images afterward. See `docs/durable-agent-inputs.md`.

Organization Slack bot sharing is an explicit organization-admin setting. Bot
credentials and provider delivery receipts stay in their installation workspace;
authorized target workspaces use the current sharing generation. Ordinary chats
prepare an explicit channel message before sending its server-owned message ID.
Scheduled occurrences, including child work and tasks that continue an existing
chat, never gain arbitrary-channel posting from the ordinary tools. Recheck bot,
sharing and the schedule's person-chosen destination before physical writes;
never fall back to a personal Slack account. See `docs/slack-bot.md`.

## Pull-request delivery across moving `main`

Lost session wakes are repaired by one reconciler over one definition.
`sessionHasWork` (`packages/db`) is what a workflow wake would do for a session
now: the admission peek plus the producers' own machine-input wake policy
(`systemUpdateMayWakeSession`). `reconcileSessionWork` wakes a session that has
work, no pending or recent wake, no live attempt and no attempt closed within
the grace; its bounded global inventory is only discovery, and every
candidate is rechecked under the session locks. Do not add a special-case
wake scanner for a new kind of work: extend the definition (and the inventory's
sources) instead, and keep a producer's wake policy in
`systemUpdateMayWakeSession` so a held input stays held. Completed/paused
goals remain settled; no child work or provider operation is replayed. Work
already stranded before the reconciler shipped (its recorded cutover) is never
woken to run: answered approvals and recovering turns are stopped (or marked
expired while a receipt is owed or an ancestor/workspace Pause holds them),
pre-cutover schedule fires are superseded even under Pause or after a later
wake (every claim of this release drops them before admission), queued inputs
are kept for the person. Only the inventory's settlement
mode, which the previous release never selects, lists them, and it selects
only what the reconciler settles so it empties. See `docs/run-lifecycle.md`.

Accepted model policies may tolerate additive latency modes and input modalities
only by reconstructing the exact historical subset digest. Preserve the frozen
mode/request tier, all retained declarations, and every other executable field;
never ignore `definitionVersion` globally or compose unrelated digest migrations.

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

Promote `main` → `production` with a merge-commit PR (never squash / never
GitHub rebase-and-merge). Hotfix PRs into `production` keep freeze-head
admission; see `CONTRIBUTING.md` § Release / Publishing.
A merged hotfix ships with `bun run release:hotfix -- --pr <n>` in opengeni-ops
(runbook: [Ship an urgent fix to production](https://github.com/Cloudgeni-ai/opengeni-ops/blob/main/docs/runbooks/ship-urgent-fix.md)). Never roll back a release
because a hotfix "can't be deployed"; roll back only when no image can be built.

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

See the hotfix admission contract in
`.github/workflows/source-admission.yml`, `scripts/check-source-admission.mjs`,
and `scripts/check-source-admission.test.ts`. Do not reintroduce an
exact-current-tip ancestry requirement in prompts, goals, documentation, or
operator procedure.

## Keeping these notes current

Ordinary chat restore retains the old bundle and transcript for 35 days for
database recovery. Deletion and applied secret scrubs supersede that window;
never put a blanket delay on the archive deletion worker. See
[`docs/session-storage-lifecycle.md`](docs/session-storage-lifecycle.md#recovery-and-deletion).

Attached-browser recovery is per tab: debugger detachment ends the attachment's
commands and controls; a surviving tab attaches again, keeping its authority only
when it still shows the same document (same main-frame loader). Explicit user
cancellation or uncertain effects require reconnection. Partially dispatched
input stays outcome unknown; never report it as a definite refusal. Never restart the user's
Chrome or replay mutations to repair a disconnected debugger. See
`docs/connected-machines.md`.

Mac updates replace the complete verified signed bundle, retaining rollback.
Native update admission is one process-wide boundary, shared by all links and
the attached-browser bridge. Accepted reservations follow actual producers,
PTY child cleanup, relay pumps and same-client reply settlement; cancelling a
waiter never proves idle. Controller update admission atomically fences new
HTTP work before final host sealing. Missing physical/transport settlement
keeps updates unavailable without replaying work or inventing acknowledgments.
Counted replies use atomic publication receipts from the pinned transport in
`agent/vendor/async-nats`; a reconnect cannot settle an old connection's receipt.
Pre-0.1.29 agents need the official installer: see `docs/connected-machines.md`.
APFS transactional writes inspect ACLs through `opengeni-agent-files-ffi`;
see `agent/TRANSACTIONAL-WRITES.md` for metadata preservation and refusal.

Managed production package availability is reconciled automatically after the
runtime becomes healthy; it does not wait for later acceptance. See
`reconcile-production-packages.yml` and `docs/deployment.md`.

Canary publication freezes all archives before writing, retains each intent and
HTTP acknowledgement, then checks the cohort with bounded read-only receipts.
Receipt polling reads current tags and the selected immutable version, not full
package history; both requests share the original deadline, GET quota and custody
caps, including the final complete-cohort pass. Pre-write discovery stays unchanged.
Unknown writes never replay automatically. Site pins and independent signed-byte
acceptance remain separate gates; see `CONTRIBUTING.md`.

If a change alters architecture, terminology, the run lifecycle, the memory model, or a "do not" guardrail above, update this file, [`docs/architecture.md`](docs/architecture.md), and the relevant `docs/*.md` in the same change. In particular, structural changes (an app/package/sandbox backend added, removed, or renamed; a moved responsibility; a changed invariant, data-flow, or canonical source) belong in `docs/architecture.md` — see its "Keeping this current" section. An out-of-date AGENTS.md or doc is a bug, not a nicety.

## Keeping docs true

Spell the product **Opengeni** (lowercase g) in prose, prompts, Skills, tool
descriptions and UI copy. Keep functional spellings unchanged: code identifiers
(`OpenGeniClient`), header and user-agent tokens (`X-OpenGeni-*`,
`OpenGeni-Signature`), persisted or wire values, released changelogs, immutable
migrations, digest-pinned curated Skills and the frozen skill-library
provenance strings that migration 0233 pins. `scripts/brand-spelling.test.ts`
guards agent-facing prose.

Site build/edit shortcuts use ordinary session defaults and user prompts. Site
SDK routing binds the host workspace without an endpoint allowlist; normal API
authorization and the sandbox proxy's permission ceiling still apply. See
`docs/site-conversations.md` for preview versus viewer access.

Use [`docs/README.md`](docs/README.md) as the docs map. When you move or rename files or packages, run `bun run check:docs-refs` and fix every current-tier reference it reports. A new package needs a package README plus the [`docs/architecture.md`](docs/architecture.md) package table. A new embed surface or port belongs in [`docs/embedding.md`](docs/embedding.md). A new process or command belongs in its canonical home from the docs map; link to that home instead of restating volatile details. The public product docs at docs.opengeni.ai are built by Mintlify from `docs-site/` on `main`; when a change alters user-facing behavior described there (quickstart, concepts, guides), update the matching page in the same change and preview it with `bunx mint dev` from that directory.

## Sandbox Notes

Managed clones preserve authenticated credential-provider Git helper chains via
worker-stamped configuration, never by inheriting ambient image helpers. Keep
explicit native connection isolation and renewable host path selection intact;
see `docs/workspace-integrations.md` and the real-shell provider clone tests.

Immediate Modal terminal pages without process persistence remain scoped to the
synchronous collector until routing snapshots their trusted separate streams.
Clear these transient receipts on return or rejection; never infer full output
from a presentation banner or extend background-command retention to fix this.

Daytona synchronous filesystem collection binds the registered client's exact
native sandbox and framed original command. Routing awaits namespace cleanup
after durable output settlement; deletion or absence never proves exit/EOF or
cancellation. See `docs/run-lifecycle.md` before changing this boundary.

Modal Start transport errors are not rejection proof, including DNS-shaped
`UNAVAILABLE`. Only locally constructed pre-dispatch readiness proof permits
recovery. Function tools return explicit outcome-unknown results without replay;
retain the exact invocation and its writer fence until terminal provider proof.
SDK setup observes/adopts only its original invocation while the helper frame
is alive. If setup unwinds with a genuine unknown outcome, retain its command
or unresolved admission and park the exact turn as recovering with the durable
`sandboxSetupOutcomeUnknown` marker. Work peek and claim must not replay setup;
deadline, NOT_FOUND, one command exiting, or lease loss cannot clear this marker.
Do not fabricate a tool call, success, capacity waiter, or human approval.
Readiness uses a fixed native `/bin/true`
probe, retries only local pre-dispatch failures, and observes the same invocation
after a lost reply within its existing budget. See `docs/run-lifecycle.md`.

Closed-attempt legacy Modal commands missing background adoption recover under
their exact reaper claim. Unknown observation does not block later turns;
retain physical identity/outcome without replay. Pause and explicit cancellation
still govern the recovered command. See `docs/run-lifecycle.md`.

Modal lease-owned physical creation uses `modal-create-session.ts` and the
`modal-create-boundary.ts` RPC hook: persist one operation before dispatch,
disable create retries, attribute the returned instance before manifest setup.
An unknown outcome must retain its epoch/checkpoint even after expiry. Recovery
requires positive historical provider identity in the same authenticated
namespace; absence never licenses another create. Only ordinary holder-fenced
draining may stop a recovered instance. See `docs/run-lifecycle.md`.

Public historical checkpoint consent (0495) is canonical-managed-human-only,
singleton managed-home Modal only. Consent uses the exclusive workspace tenancy
fence before a complete group census; a visible session count is not authority.
The accepted operation protects membership, active route and CURRENT artifact
until verified restoration or failed creation. Keep consent, restore completion
and failed-turn Retry separate. Every later attempt reconstructs the filesystem
discontinuity warning from the durable command receipt, outside compactable
history. Migration 0495 is additive with DB-default-off consent. Activate only
after verifying compatible immutable worker images/templates. Permanent consent
receipts fence old inference claims, including reattachment, even after disabling
new consent or replacing a lease. See `docs/run-lifecycle.md`.
An exact new operator authorization can supersede only a verified public recovery,
retaining its full projection in the new audit receipt. Never clear public state
alone, erase permanent consent receipts, or reuse completed consent for automatic
recovery after a later loss.

System continuity after definitive managed-provider loss (0526/0548) decides for
the complete quiescent sandbox group: its latest verified checkpoint, or else a
new EMPTY workspace. Both write a permanent warning receipt for every member before
any box exists; the empty lane hydrates nothing, not even a per-session legacy
archive, and keeps the lost archive evidence. Loss needs durable evidence from a
loss transition; a failed replacement box is `replacement_failed`, never loss.
Never bypass a complete archive, abandon a checkpoint for a non-definitive restore
failure, or go empty before the lost box's provider lifetime ends. Keep consent
singleton-only and never replay unknown outcomes. See `docs/run-lifecycle.md`.

Sandbox acquisition and workspace mutation waits honor the first observed
capture's durable remaining timeout once, within the lifecycle ceiling.
Expired or replacement captures never replenish a caller's wait. Budget expiry
returns a fence, not authority to admit a writer or abandon an archive capture.
A settled capture rejection may release only its exact unpublished claim so a
waiting turn can re-arm the live box. A timeout alone or an ambiguous teardown
failure must never release that ownership. See `docs/run-lifecycle.md` for
capture ownership and recovery.

Sandbox execution is pluggable. `OPENGENI_SANDBOX_BACKEND` selects one of the backends defined by the `SandboxBackend` enum in `packages/contracts/src/sandbox/backends.ts` (the canonical list): `docker`, `modal`, `local`, `none`, `daytona`, `runloop`, `e2b`, `blaxel`, `cloudflare`, `vercel`, `selfhosted`, and `compute`. `opensandbox` is a retired value (`RETIRED_SANDBOX_BACKENDS`): it stays in the enum only so stored sessions and leases still parse, selecting it fails at startup, and stored chats continue on the deployment's current backend from their saved `/workspace` (`currentSandboxBackendFor`). `docker` is the default and the usual local-dev choice; `modal` and the other cloud backends are provisioned, swappable boxes. `compute` is Opengeni compute, its own Firecracker microVM sandboxes (opt-in, never a default): a managed sandbox whose provider session is the machine agent reached through its host's link to the API's agent gateway. Leases and provisioning treat it as managed; transport points use `usesAgentTransport`. Its lease is never drained for being idle (compute sleeps it), only on rotation, capture or group end, and nothing may message its agent on a timer. See `docs/compute-backend.md`. When you change the set of backends, update the enum first and treat it as the source of truth — this file and the README follow it.

A create request (REST/SDK, `session_create`, forks, schedules and event triggers) may name only a backend the deployment serves: the default, `none`, `selfhosted` with Connected Machines enabled, and providers whose `SANDBOX_REQUIRED_ENV` credentials are set; `local` and `docker` run on the host and are served only as the default. `sandboxBackendServed` in `packages/config` is the single gate; core returns 422 (after keyed replay, so an initialized create still replays) and `session_create` advertises only served values. Never build a new box on a backend that gate refuses. Stored rows and shared children keep their backend, but a host backend that is not the deployment default is refused again before any box: `Settings.deploymentSandboxBackend` (set by `getSettings`) survives the per-session `{...settings, sandboxBackend}` rebinds, and `hostSandboxBackendRefused` reads it. The worker fails such a turn at start (terminal `sandbox_backend_not_served`), `resolveSessionSandboxRuntime` returns 409 to every API-direct surface (Channel A, viewers, browser and computer sessions), and `createSandboxClientForBackend` refuses the client for any other caller.

Docker lease drain is creation-free. Its capture-only attachment validates the
current scoped lease/epoch/capture claim and a protected SDK-owned workspace
receipt (native daemon, exact container/session/mount authority and canonical
root device/inode/UID/GID/mode) before content reads. A live exact SDK mount may
authenticate that receipt; historical stopped/missing state without it stays
fenced, with no inferred custody or replacement. Capture/publication failure
retains the workspace and lease. After verified publication, exact-container
teardown then releases the host workspace directory only after re-proving the
published capture, daemon, container absence and root identity (best effort,
never a drain failure); a retry finding it already released completes without
recapture. Never use SDK close as a recovery shortcut.
Normal cold continuity and all other providers keep their existing ownership
rules. See [run lifecycle](docs/run-lifecycle.md) and
[workspace archive storage](docs/workspace-archive-storage.md).

There are two stock sandbox images. `docker/sandbox.Dockerfile` is the official headless release image (the 7-image BOM). `docker/desktop.Dockerfile` is the Modal Computer/Browser box (Xvfb, XFCE, Chrome, `opengeni-browserd-up`). It is **not** in the BOM, but every packaged chart pins its own source's desktop image as the default `desktop.imageRef`: the release candidate builds it and `scripts/package-release-chart.ts` requires `--desktop-image-ref`, and the canary chart takes main CI's `canary-sha-<sha>` image. The source `values.yaml` pin and `DEFAULT_MODAL_IMAGE_REF` are only the fallback for unpackaged checkouts and runs without the chart; refresh them with `.github/workflows/publish-desktop-image.yml`. Helm and production boot fail closed when Modal desktop is on without a `@sha256:` pin. Never point Modal Computer/Browser at `opengeni-sandbox`. A new pin applies to new sandbox creates only; an existing warm lease stays on the old box until rotate/reap.

The Docker sandbox image includes Terraform, Checkov, AnyDoc, Azure CLI, GitHub CLI, git, jq, curl, the PostgreSQL client (`psql`), and base shell utilities. Both stock images (`docker/sandbox.Dockerfile` and `docker/desktop.Dockerfile`) install `postgresql-client` and carry one identical, exactly pinned Python toolchain layer: a checksum-verified uv plus requests, pandas, numpy, matplotlib, pytest, and psycopg with its same-version bundled-libpq `psycopg-binary` wheel (what `psycopg[binary]` resolves to), whose transitive closure is frozen by one shared `--exclude-newer` PyPI cutoff, with `/etc/pip.conf` and `/etc/uv/uv.toml` allowing a bare `pip install` / `uv pip install --system` into the system interpreter (the desktop's Debian Python is otherwise PEP 668 externally managed) and keeping the pip/uv caches in `/var/cache`, outside the snapshotted `/workspace`; `scripts/sandbox-python-toolchain.test.ts` pins that parity. Packages an agent installs land under `/usr/local`, outside the persisted workspace, so a replaced box or a workspace-only restore does not keep them. AnyDoc is a pinned local document-to-Markdown parser; its matching `document-parsing` guidance is opt-in and never downloads code at runtime. Managed sandboxes also provision git-provider CLI auth wrappers for `gh`, `glab`, and `az`; direct provider-token bindings read their current token files at invocation time and pass through cleanly when a token file is absent. Platform credential files (Git provider and binding tokens, broker passes, the Codemode bearer) live in `/tmp/opengeni-credentials` on the box (mode 0700, never a link or another user's directory), outside the workspace that archives and snapshots save (`packages/runtime/src/sandbox/platform-credentials.ts`); a box created before that still names the old `$HOME/.opengeni` paths in its manifest, so every Opengeni command and installed helper replaces exactly that old default, and setup removes the old token files from the workspace. Never write a platform credential under `$HOME` or `/workspace` on a managed box, and never select or clean any of this on a Connected Machine. A host-owned HTTPS smart-Git broker binding is deliberately Git-only: its bearer is never exported to a provider CLI, and the wrapper fails with guidance to use the configured provider MCP tools. That credential provisioning rewrites `$HOME/.opengeni` and the global Git config of whoever runs it, so the scripts refuse to run unless a sandbox lifecycle hook marks the command (`OPENGENI_GIT_PROVISIONING_TARGET=sandbox`); never run them on a host. Because the lifecycle hooks carry that marker in their command text, a test must not hand-roll a host shell: run scripts through `isolatedGitEnvironment` and back any fake sandbox session that executes commands on the host with `hostShellSession`, both from `packages/runtime/test/isolated-git-home-fixture.ts`, which pin HOME/`GIT_CONFIG_GLOBAL`/`XDG_CONFIG_HOME` inside an isolated temporary home. Terraform, Checkov, document-parsing, social-marketing, and provider-specific guidance are immutable opt-in entries under `packages/runtime/src/curated_skill_library`; they are materialized only by an explicit Skill installation or session selection and are never deployment-default workspace capabilities.

The runtime also carries a separate `document-parsing` descriptor and a `code-review` guide (adapted from OpenAI Codex's Apache-2.0 review rubric; provenance in its `SOURCES.md`) under `bundled_default_skills`, indexed by default when the runtime owns the Skill catalog. This default guidance points to the preinstalled parser and does not install tools or activate the curated library entry. An explicitly host-owned catalog remains authoritative, including when it is empty.

For ttyd input-readiness changes, run `make -C agent/native/terminal-ready test`
(Bash 5.2 development headers, C compiler, Python 3) and the React terminal hook,
decoder and component tests. Both stock images must pass the installed-profile
PTY smoke against their actual runtime Bash. Never substitute first output or
a timeout for explicit readiness, restart existing daemons to upgrade the
contract, or remove the queue-discarding manual escape for unsupported startup.
See `agent/native/terminal-ready/README.md` for package/image release boundaries.

### Bring-your-own-compute — the Connected Machine (`selfhosted`)

A **Connected Machine** (the `selfhosted` backend) is a user's own always-on machine — a **first-class, co-equal PRIMARY compute target**, not merely a swappable sandbox. When a turn's _effective_ backend is a machine, the agent runs on it **directly**; there is no provisioned box behind it. Use "Connected Machine" in product-facing prose and reserve "selfhosted" for the enum value / internal plumbing. Key invariants — do not break them:

- **One host agent may serve many independent control planes.** A connection is identified by normalized deployment API origin + workspace id, keeps its own credentials/NATS/relay/epoch/reconnect lifecycle, and namespaces operation identity inside the shared host engine. Adding, refreshing, removing, or losing one connection must not replace, detach, cancel, or expose another; host capacity, containment, spool, and the native platform remain process-wide because they describe the one physical machine.
- **Machine-primary, not a phantom box.** A machine-targeted turn establishes the `SelfhostedSession` **directly** (`establishSelfhostedTurnSession` in `apps/worker/src/activities/agent-turn/sandbox-establish.ts`, the `machinePrimary` branch) and does **not** acquire or mutate the managed-home lease. The active-sandbox pointer supplies the machine route's epoch fence; the separate cloud lease owns only managed-box recovery, snapshots, billing, and reaping. Therefore a degraded cloud archive cannot block a healthy explicitly selected machine, and no Modal/cloud box is created, leased, or billed for that turn.
- **No durable platform credential or setup crosses to the machine.** A `selfhosted`-effective turn skips platform Git delivery and every managed-box setup hook; the machine owns its Git auth, ambient environment, and manually provisioned credentials. The sole narrow exception is exact-attempt Codemode: the worker keeps its renewable `codemode:call` bearer in memory and snapshots the URL + current bearer only into each newly launched child command. The values never enter the machine manifest, filesystem, session/RunState serialization, argv, or logs. The installed Rust agent exposes its own absolute path to that authorized child as the native no-runtime client; every call still terminates at the same public attempt journal and executor. Machine unavailability must surface through the sandbox tool result, never fail turn admission before the model runs.
- **Repos are never cloned onto a machine.** `repositoryUsesSandboxClone` (`packages/runtime/src/repositories/git-connection.ts`) returns `false` for a `selfhosted` effective backend (the clone-guard) — the machine already owns its filesystem, so a platform `git clone` must never land on the user's real disk.
- **Per-session working directory, not a fixed `/workspace`.** A machine runs under `sessions.working_dir` (migration 0027); `toMachinePath` (`packages/runtime/src/sandbox/selfhosted/session.ts`) re-anchors the virtual `/workspace` frame onto the chosen host path (default = the agent's launch `workspace_root`) at every NATS path/cwd boundary. Model-facing shell paths are cwd-relative (`.opengeni/files/...`); durable receipts and `sandbox:/workspace/...` UI links keep the virtual form. `execCommand` returns the SDK banner with combined stdout/stderr and exit code. The "`/workspace` for every run" assumption holds only for provisioned boxes.
- **Targeting a machine at create time.** `CreateSessionRequest.targetSandboxId` (+ optional `workingDir`) selects the machine for a new session; the active-sandbox pointer is seeded at creation so the **first** turn routes there (race-free). `workingDir` without `targetSandboxId` is a **422**, and an invalid/unowned/offline target **422s** rather than silently falling back to the default box. A child spawn with a machine target is an own-box create (omitted `sandbox` no longer inherits a `backend: none` parent); explicit `shared`/`{groupId}` plus a machine target is a **422**. When placement is entirely omitted, a compatible child inherits the parent's exact active Connected Machine route and working directory even when the shared home backend is `none`: home classification and active route are independent (`packages/core/src/domain/sessions.ts`).
- **Never cold-create or kill a user's machine.** An offline self-hosted agent is _not_ a `NotFound`; the lease never provisions a rival box, and the reaper drains a self-hosted box to cold but never provider-stops it. The capability descriptor is `persistable: false` (no disk snapshot) and the box is never idle-reaped.
- **Control surface is NATS, not a provider API.** Exec/fs/git run over a `ControlRpc` request/reply seam addressed to the currently claimed process generation at `agent.<ws>.<id>.connection.<instance>.rpc`, encoded via `@opengeni/agent-proto` (the protobuf wire IDL codegen'd to both Rust and TS so the control plane and agent never drift). `negotiateCapabilities` surfaces online/offline/reconnecting/consent_required/display_unavailable states.
- **Control liveness is isolated from accepted host work.** The Rust supervisor answers `ping`/heartbeats outside execution. Production admission has host-headroom-derived pathology breakers, not an ordinary concurrency/wait limit. Linux uses a manager-owned `supervisor` leaf plus per-operation memory/lifecycle leaves; startup enables memory only, leases CPU only for explicit per-command CPU quota, and leaves I/O/PID untouched. Optional memory and positive integer-millicore CPU policy is revision-fenced and unlimited by default. Every newly admitted exec reads policy, separate memory/CPU capabilities, and exact connection identity from one authoritative snapshot; an in-flight command keeps that immutable admission. Connection/local/ancestor policy may tighten but never loosen it. Once a cgroup manager exists, leaf creation/configuration/pre-exec placement is fail-before-user-code even for unlimited work; there is no changing-member repair loop. A configured policy on an incapable runner fails command execution closed without disabling typed PTY/desktop/browser/computer operations. Admin drop-ins/ancestor policy remain authoritative, and self-update migrates only an exactly proven generated systemd unit. Global kernel OOM remains process-score based: the service requests a negative supervisor score, reports the effective `/proc` value, and a pre-exec hook gives commands the minimal higher victim bias when representable; a supervisor already at the ABI ceiling remains equal. External-daemon work follows that daemon's cgroup/OOM policy. Exec is unbounded by default over replayable op-stream; reconnect detaches, while cancellation or a positive deadline kills the exact process group/Job Object and owned cgroup. Never claim cgroup placement protects against global kernel OOM, ancestor memory bounds guarantee per-command availability, daemon-mediated work remains in the operation leaf, or desired resource policy may be silently ignored.
- **Gated off by default.** The whole feature is behind `OPENGENI_SANDBOX_SELFHOSTED_ENABLED` (default OFF). When off, enrollment routes 404 and the backend is inert — boot is unaffected. Related config: the `OPENGENI_SELFHOSTED_NATS_*`, `OPENGENI_SELFHOSTED_RELAY_*`, and `OPENGENI_SELFHOSTED_RELAY_TOKEN_SECRET` env vars wire the control plane, callout account, and relay tier.
- **No hosted-service fallback for a machine's address.** A deployment never builds an install command, serves an install script, or returns an enrollment link that names another deployment. Tools that build a command need `OPENGENI_PUBLIC_BASE_URL` and refuse without it (`connectedMachineCommandBaseUrl`); the served `/install.sh` and `/install.ps1` use the configured base, else the request's own origin, checked as a plain `hostname[:port]` and sent `no-store` (`apps/api/src/routes/install.ts`). Only the committed standalone scripts keep the hosted default. See `docs/deployment.md` § The deployment's own address.
- **Machine UI is opt-in.** Connected-machine React components (machines dashboard, enrollment, status pills, metrics) live on the `@opengeni/react/machines` subpath, so the `@opengeni/react` root import stays a clean sandbox-only default; the root re-exports them deprecated for back-compat (#144).
- Sandbox/enrollment/metrics tables and the session `active_sandbox_id`/`active_epoch` pointer (migration 0024) make sandboxes swappable within a session. The pointer is **establishment-safe**: a swap/seed to a target no turn can establish is rejected before the epoch-fenced CAS with a typed `code`; a persisted-unestablishable pointer is reset to the session home at turn start under the fence with a visible `session.route.reconciled` event. A `null` pointer resolves to the session home when one exists; for `backend:none` it means no compute is attached, while owned Connected Machines remain discoverable and attachable. See `docs/architecture.md` §3.9 and `docs/connected-machines.md`.

A personal-machine owner's mid-turn move is consent for that logical turn,
including replacement attempts, regardless of who started it. Keep this receipt
separate from frozen initiating-person/resource snapshots; never widen machine
discovery or other personal-resource authority. Revalidate exact attempt, live
ownership/access/generations and route before dispatch. Future turns do not
inherit another person's turn-bound move consent.

Plugins compose ordinary Skill and integration ownership. Removal releases only
the Plugin's owner edges and preserves shared or customized Skills. Compute is
selected independently: explicit Sandbox Environment base images are disabled, and provider-native
images optimize cold create without replacing the deployment-owned logical base.
See `docs/capabilities.md`, `docs/skills-lifecycle.md`, and `docs/rigs.md`.

When the `azure` sandbox preparation profile is enabled and ARM/AZURE service-principal variables are allowed into the sandbox, the worker pre-authenticates normal Azure CLI inside the sandbox with `az login --service-principal` before the agent starts. There is no custom `opengeni-azure-login` helper. That sign-in (the Azure CLI's plain-text service principal secret and token cache) is kept outside the workspace, in `/tmp/opengeni-azure-cli` on the box (`packages/runtime/src/sandbox/azure-cli-config.ts`): a managed sandbox's HOME is its workspace, so the CLI's default `$HOME/.azure` would be saved in every workspace archive and restored into later boxes. `AZURE_CONFIG_DIR` is not a manifest variable (a live box rejects a changed manifest environment); the hook sets it for itself, each agent command selects the directory when the hook created it on that box, and an already set `AZURE_CONFIG_DIR` outside the workspace wins (one inside it is refused). A refusal is a soft setup failure whose notice tells the agent not to run `az login` itself; keep its exit codes (`AZURE_CLI_SIGN_IN_REFUSAL`) and that notice in step. Never sign the platform's service principal in under `$HOME`, and never run or select any of this on a Connected Machine.

Sandbox preparation is controlled by:

- `OPENGENI_SANDBOX_PREPARATION_PROFILES=none`, `azure`, `github`, or comma-separated profile names
- `OPENGENI_SANDBOX_ENV_ALLOWLIST=...` for extra explicit host env vars

Explicit `OPENGENI_GIT_*` settings can set sandbox git author/committer identity (the default for App and host repositories). Otherwise commit identity is per repository: the worker writes each mounted repository's local `user.name`/`user.email` from its own credential binding (App bot or the user's GitHub noreply address), and a per-turn `git` wrapper drops a stale baked `GIT_AUTHOR_*`/`GIT_COMMITTER_*` identity in older sandboxes. Ambient host `GIT_AUTHOR_*` and `GIT_COMMITTER_*` variables only pass through when the `github` preparation profile or env allowlist permits them.

Do not expect model provider credentials to automatically appear in the sandbox unless explicitly allowed.

The API and sandbox file-resource object-storage boundary supports `s3-compatible`, `azure-blob`, `aws-s3`, and `gcs`. Azure Blob-backed Docker/local sandboxes use native Azure Blob manifest mounts. Modal Azure Blob, AWS S3, and GCS file resources use short-lived signed download materialization.

User-message file attachments enter the runtime manifest and eager materialization path only on the exact turn that attached them. Historical attachments remain compact durable `fileId` receipts and must not cause later metadata/object reads, filesystem validation, remounting, or download; retrieve old bytes explicitly through the existing Files MCP plus shell. Historical generated-image receipts likewise never trigger eager sandbox restoration.

## Verification

Published-file chat links use `artifact:<id>` and host artifact navigation;
`sandbox:` links still open the workspace inspector. Media previews share
`packages/react/src/app/components/artifacts/retained-file-preview.tsx`. Preserve closed
publication receipts and legacy non-media identities; see `docs/artifact-library.md`.

Unit tests and typechecks do not require Temporal, NATS, Postgres, a sandbox backend, or live model credentials:

```bash
bun run typecheck
bun run test:unit
```

The full unit command uses the same test discovery and process isolation as CI.
`bun run test:unit` is fail-fast like CI: after the first failing file it stops
starting new files, and its closing summary states how many planned files were
skipped. Such a run is not full coverage. To cover every file locally, run
`bun run test:unit:all` (the same as `bun run test:unit -- --keep-going`): it
runs every planned file, then lists all failing files with files run versus
planned and exits non-zero if any failed.
For focused checks, use `bun test ./path/to/file.test.ts`; do not run the entire
unit corpus in one shared test process. Prepared-runtime tests, including native
report delivery, remain separate package-contract checks with their required
runtime configuration.

PostgreSQL tests using `acquireSharedTestDatabase` can use a prestarted disposable
native PostgreSQL with pgvector via `OPENGENI_TEST_PG_NATIVE=1`. It must listen on
`127.0.0.1:61440` with the fixture's `postgres` login/password `x`; the harness
creates its non-superuser app role and isolated migrated database clones. This
opt-in never starts, stops, or removes the server through Docker.
For native PostgreSQL test fixtures, set `OPENGENI_REQUIRE_REAL_DB=1` and
`OPENGENI_TEST_PG_URL` to an isolated pgvector-enabled test cluster's superuser
maintenance URL. The shared harness retains full migrations, restricted app
roles and FORCE-RLS checks; it never starts or stops that external server.
The harness also cleans up after killed or crashed test runs, as part of every
run: each test process's acquisition runs one cleanup pass inside that process
(one at a time per machine), and its last release lets the pass finish for up
to two seconds before stopping it; the next run carries on. Nothing runs as a
separate process, which `bun test --no-orphans` (as in `test:unit`) would kill
when the file ends. A pass drops per-test `og_<label>_<12 hex>` databases whose
recorded owner process is gone (on the Docker fixture also owners from before
the last reboot), unowned ones that stayed idle with no connections for 15
minutes, and migrated templates no run has used for 6 hours beyond the 10 most
recently used (7 days for those), never with FORCE and never failing a test.
`OPENGENI_TEST_PG_PRUNE_TEMPLATES=0` leaves templates alone. Call
`retainTestDatabase` for a database you keep on purpose. Scratch login roles a
test creates on the shared cluster must be named
`opengeni_bypass_<32 hex>` or `migration_<4 digits>_<32 hex>` and recorded with
`recordTestRoleOwner`; the reaper revokes their grants and drops them (and
their memberships) the same way once their test is gone, and template builds
strip grants to them that migrations copy to every privileged role. Each test
process also removes, when it first acquires the cluster, the memberships of
scratch roles whose owner provably died, so a leftover cannot block other
runs' `opengeni_app` provisioning until the reaper gets to it.
Template names depend only on the contents of the migrations and the
files the migration runner and role provisioning load, so worktrees with the
same inputs share one. Notes
go to `reaper.log` beside the harness lock state; `OPENGENI_TEST_PG_REAP=0`
turns it off (it is off under `CI`), and
`bun packages/testing/src/shared-pg.ts --reap [--dry-run]` runs a pass by hand.
See the header of `packages/testing/src/shared-pg.ts`.

Bun services launched by the test harness ignore implicit checkout `.env` files.
Supply fixture settings through the service environment, or use an explicit
`--env-file` argument when testing dotenv behavior itself.

End-to-end agent runs require the full stack plus valid model and sandbox credentials.

## Reviewed merges to main

Follow [`docs/merge-batcher.md`](docs/merge-batcher.md). To land a PR, mark it
ready with native auto-merge (`gh pr merge --auto --squash`) **or** the
`queue-ready` label; either suffices. The merge batcher takes it once **PR CI**
has passed on its exact current head, tests it together with other ready PRs on
a `batch/<id>` branch (CI runs exactly what the combined change affects,
including integration, end-to-end and browser lanes) and lands each PR as one
squash commit, so the PR shows as merged. Agent comments, VM attestations and
reviewer session UUIDs are not admission requirements, and the batcher adds no
human or agent approval gate beyond the repository's protection policy.

### Model request changes

Preserve the prompt-cache prefix: each successive request must repeat the previous request byte for byte and only append; never change text an earlier request already sent.
Omitting, trimming or re-rendering history an earlier request sent is allowed only where the cache is already lost: at compaction, or after an idle gap longer than the provider's cache lifetime.
Cover model request changes in `apps/worker/test/prompt-prefix-invariant.test.ts`.
Its transitions run on a history with screenshots (some already omitted after an idle gap), large text tool output and model reasoning; when a change handles another kind of history item, add that item to the fixture's history.
In the PR description, state what the model sees differently and what that means for the prompt cache.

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

## Deployment Work Notes

Runtime posture tolerates securely shaped unknown tables and invoker routines,
not changes to known contracts or unknown callable SECURITY DEFINER routines.
Run the pinned previous-binary readiness test for schema changes and keep its
production baseline advancement separate from migration PRs. The initial pin
is bootstrap evidence until this compatibility binary ships; see
`docs/migrations-expand-contract.md#pinned-previous-binary-readiness`.

When working on production deployment, Azure/AWS/GCP deployment, Helm, Terraform, conformance checks, preview environments, observability, or cloud-provider-agnostic infrastructure, treat the source as authoritative: deployment contracts in `packages/deployment`, the Helm chart under `deploy/helm/opengeni`, Terraform roots under `deploy/terraform`, stack wrappers under `deploy/stacks`, and operator docs in `docs/deployment.md`.

Every new SQL migration must declare its reviewed production path on line 1: `-- deployment-mode: rolling` for online-compatible expand-and-contract work, or `-- deployment-mode: maintenance` for an incompatible one-way cutover. Rolling is the default: one maintenance migration drains every API, control and turn worker for its whole release. A new maintenance migration must carry `-- maintenance-justification: <why no expand/contract sequence works>` in its leading comment block, and a rolling migration that drops, renames, retypes or sets NOT NULL on an existing table must carry `-- contract-step: <migration or PR after which nothing uses the old shape, or why the previous release is unaffected>`; `bun run check:migration-deployment-mode` is the CI guard. A rolling migration runs while earlier releases still serve, so it must never revoke, drop or rename a routine grant, table privilege or schema USAGE that their runtime posture requires (definer, capability and public-predicate routines, `RUNTIME_TABLE_PRIVILEGES`); stop needing it in one release and remove it in a later one. `bun run check:migration-previous-release` judges added migrations against the posture of the pinned production baseline, the main merge base and every posture revision between them. Follow [`docs/migrations-expand-contract.md`](docs/migrations-expand-contract.md). Shipped migrations are immutable: `bun run check:migration-immutability` (a CI guard) fails when a head edits, renames or deletes one; add a new migration instead.

Session tenancy uses a workspace advisory fence: database triggers reject
every hot-table mutation unless the acting backend already holds that
workspace's fence.

**A migration never waits for an advisory lock after taking a table lock.** Application transactions take the workspace fence before they lock rows, and `ALTER TABLE` (including `NO FORCE ROW LEVEL SECURITY`), `LOCK TABLE`, plain `CREATE INDEX` and `CREATE TRIGGER` hold their lock until the migration commits. Taking a fence after one of them deadlocks with live traffic during a rolling deploy, and PostgreSQL aborts the application transactions in the cycle. Take every fence before the first table lock, or rely on the table locks you hold (they already exclude every other reader and writer of those tables) and take no fence; if a fence-checking trigger fires on the migration's own write, disable it inside that window. `bun run check:migration-lock-order` is the CI guard; never add to its grandfathered list.

**A migration takes its strongest lock on a hot table first.** A foreign key, trigger or plain index on a table every session or turn writes (`HOT_TABLES` in `scripts/migration-online-safety.ts`) blocks its writers until commit; a policy, `ALTER TABLE`, `DROP TRIGGER`, or a drop of a foreign key to it or an index on it later in the same file then waits for ACCESS EXCLUSIVE behind readers that will write, and PostgreSQL aborts either the application's write or the migration (row changes followed by a SHARE or stronger lock do the same). Put the strongest statement first or split the file. The ordinary runner bounds each lock wait at 300 ms and reruns a file that timed out or lost a deadlock (the last attempt waits up to 5 s); a file that sets its own `lock_timeout` gets one wait of that length after a lock timeout, so prefer leaving it to the runner, and never set a `lock_timeout` above 5 s, unlimited or reset on a hot table. `hot-table-lock-upgrade` and `hot-table-lock-timeout` in `bun run check:migration-online-safety` are the CI guard. Shipped files with the old shape (only 1890) are listed in `LOCK_FIRST_MIGRATIONS`, which makes the runner lock the table first; never add an unshipped file there.

**A migration-time backfill over a FORCE-RLS table must open the owner-only posture window.** `FORCE ROW LEVEL SECURITY` binds the table _owner_, and Opengeni migrates as a NON-superuser owner without `BYPASSRLS`, with no tenant GUC set. A bare `UPDATE`/`DELETE`/`INSERT ... SELECT`/`DO $$` backfill therefore matches **zero rows and reports success**, and an `IF EXISTS ... RAISE EXCEPTION` preflight certifies a cutover it cannot see. Wrap the statement in `ALTER TABLE "t" NO FORCE ROW LEVEL SECURITY; ... ALTER TABLE "t" FORCE ROW LEVEL SECURITY;` (relaxes only the owner; the app role stays policy-bound; the file is one implicit transaction), set the tenant GUC around it, or use an RLS-immune `ADD COLUMN ... NOT NULL DEFAULT`. `VALIDATE CONSTRAINT`, `SET NOT NULL`, unique-index builds, and RI checks _do_ see every row — which is why a CHECK that evaluates to NULL (and therefore passes) is the trap. `bun run check:migration-rls-backfills` is the CI guard; migration bytes are frozen, so never add to its grandfathered lists. Drive `migrate()` through `acquireOwnerMigratedTestDatabase` to test this boundary. See [`docs/force-rls-migration-backfills.md`](docs/force-rls-migration-backfills.md).

**A test that replays the migration ledger needs an explicit timeout.** Calling `migrate()` - or any `acquire*TestDatabase` helper, which builds the shared template through `ensureTemplateBuilt` -> `migrate()` - rebuilds the whole schema against a fresh database. That cost grows with every migration that lands and is unrelated to the size of the file it lives in. CI packs unit shards by source-file _byte size_ within execution categories, not measured runtime; same-category changes can still concentrate costly ledger replays on one shard. Parallel-safe tests share the PostgreSQL fixture concurrently, while cluster-role/shared-PostgreSQL-sensitive phases stay serialized. Historical byte-only repacking turned `main` red at commit `d13a9849b` without touching a migration. Declare a budget above the 30 s shard default (`180_000` is the convention); `bun run check:migration-test-budgets` (a CI guard, always on) fails otherwise and names each site.

A migration that adds runtime tables records how many fall into each privilege class in its own `packages/db/test/runtime-posture-migrations/<slug>.ts` entry (the migration's file name without ordinal and `.sql`), never by appending to the counts in `runtime-posture.test.ts`, so parallel migration PRs do not conflict there.

Migration ordinals are taken from a shared linear ledger, so two candidates that each add the next free ordinal collide when the first one merges. The migrator orders by full file name and tolerates that, but harness stamps and docs pin the ordinal, so a colliding candidate must move to the next free ordinal as one source revision. Do it mechanically: `bun run migration:renumber <ordinal|basename> --next` (add `--also <path>` for docs/changesets that name the migration by number only; `--dry-run` shows the plan) renames the SQL and its `packages/db/test/migration-<ordinal>-*.test.ts` companions and rewrites every reference; `bun run check:migration-ordinals` (a CI guard) fails with that exact command when a head migration reuses an ordinal already on `main`.

Already-published duplicate ordinals are immutable history, not renumber
candidates: `schema_migrations.name` is the full SQL filename. The ordinal
guard accepts a duplicate group only when all its names already coexist on
one checked protected base (`origin/main` or `origin/production`, never a custom
`--base`). New migrations must still take the next free ordinal, and
unpublished collisions must still be renumbered before merge.

Canonical organization tenancy is the access decision for Connections, scheduled-Connection authority and sessions. Session tenancy is product-active for **every** organization: no runtime product path consults a `session_tenancy_activations` receipt, and the owner/admin `organization_private_session_settings` preference defaults to enabled when no row exists (an explicit disabled row still gates new shared-workspace Only-me creates, forks, and transitions). A receipt now has one remaining meaning: `opengeni_private.session_tenancy_account_activated` (0340) retires that organization's `legacy_user` connection lane and unattributed workspace writers; organizations without one keep those compatibility lanes unchanged. Do not reintroduce a per-organization product gate, infer ownership to close a legacy lane, or hand-edit tenancy authority/grant tables. History: the per-organization `db:activate-session-tenancy` command, the 0340 settled-receipt prerequisite, and `OPENGENI_ORGANIZATION_TENANCY_CANONICAL_ACTIVATION_ENABLED` (now accepted and ignored with a warning) were retired by 0611; the 0349/0399 greenfield helpers remain but are dormant without a receipt witness. See [`docs/organization-tenancy.md`](docs/organization-tenancy.md).

Migration 0351 owns invited-user email delivery. Persist the stable bearer and payload digests plus `provider_started` attempt marker before provider I/O; never store or log the bearer/message body, derive a new key for an HTTP retry, or blindly resend an `outcome_unknown` attempt. Preserve normalized-email advisory → organization advisory → account row → actor membership → invitation → delivery → attempt lock order, and let revocation win every in-flight settlement. The application role reaches both delivery tables only through the PUBLIC-revoked claim/prepare/settle/preview SECURITY DEFINER seams.

`OPENGENI_MANAGED_EMAIL_DELIVERY` selects one standalone email provider: Resend, Amazon SES, or plain SMTP to the operator's own relay (`apps/api/src/auth/managed-email-smtp.ts`). SMTP has no idempotency key, so its transport declares `idempotency.unkeyed` with zero retention and every delivery ledger treats its `outcome_unknown` as final until a person reconciles it. Only a send where no message byte left the process, or where the relay answered the complete message with 4xx/5xx, is `failed`; message bytes sent without a reply is `outcome_unknown`. Never give the SMTP transport a retention window, classify a connection lost after message bytes left as `failed`, add a pool or an automatic resend, or log the relay's reply text, the recipient or the password. Zero retention without `unkeyed` still means "cannot send" (no provider, delivery disabled). See `docs/deployment.md`, "Email delivery over SMTP".

Keep provider resource inventories, cleanup notes, cloud account identifiers, private endpoints, generated credentials, kubeconfigs, Terraform state, plans, local tfvars, service-account keys, and access keys in private operator-controlled storage outside the repository.

Use official upstream charts/operators or managed services for production platform services. Opengeni's chart should own Opengeni API, web, worker, migrations, and integration resources. Built-in Postgres, Temporal, NATS, and Garage/MinIO templates are disposable conformance fixtures for local, CI, and smoke verification only; do not present them as lightweight production alternatives.

Agent goal lifecycle exposes `goal_resume` alongside `goal_pause`: any pause reason or actor is resumable; active goals return unchanged. Agent guidance resumes only when the user asks to continue or the agent's own pause blocker clears, never because the user asked a question. See `docs/goals.md`.

Goal completion stops continuations, not answer delivery: `goal_complete`
evidence is short ledger proof (agent schema: 8192 characters), never the
deliverable. Send the final answer in the same turn; integrate late child
results without restarting a completed goal. Empty finals after tools or
completion get one durable same-turn handoff nudge, never a tool replay,
history rewrite, run-length cap, or Temporal retry. Input/approval waits and
maintenance are exempt. A second empty final completes with
`emptyFinalReply: true` and an informational timeline/SDK notice; it never
fails or pauses the goal or defers later child-result wakes.
Completed hosted tools qualify for that handoff across recovery. Structured
developer/system text is converted to Chat-native text only in the request-local
view; canonical reminders and history remain unchanged.
Goal-tool text bounds are explicit in schemas and descriptions: objective and
criteria 8 KiB UTF-8 each, progress status 8 KiB, rationale 2 KiB, evidence 8192
characters. Keep human-readable sentences and normal spaces; summarize rather
than compress words, and never substitute a ledger field for the final reply.

Claude Messages changes: read `docs/model-providers.md#native-claude-messages`
and `packages/runtime/src/anthropic-messages.ts`. Run the native adapter tests
(including its Agents SDK tool cycle), model admission tests, and real PostgreSQL
lifecycle tests when changing connection kinds. Keep subscription and API-key
credentials distinct; never copy captured credentials into fixtures or source.
Subscription wire identity is pinned in `packages/runtime/src/claude-code-identity.ts`.
Its tests use fake credentials and local transports; no live subscription probes
without explicit user approval. Account/device identity belongs in the encrypted
connection bundle, never in source or model-admission metadata.

The historical Claude activation at 0598 is followed by the shared-core
SuperGrok and Claude cutovers and the legacy-runtime retirement. Use the
codec-aware migrator with drained runtime roles and the existing environments
encryption key; never restart pre-cutover binaries. All three subscription
providers use `packages/db/src/subscription-core/` and small registered adapters.
Legacy repositories, synthetic pool/session subjects and routine twins are
stored history only, never runtime fallbacks. Account choice has one
transaction in `subscription-core/session-choice.ts`; retained provider APIs
only project their existing wire receipts. Never infer private authority from
a session creator or present browser user, or widen accepted work after an
account-choice change. Never rotate permission, suspension, safety or validation
failures. See docs/model-providers.md and docs/deployment.md.

The legacy per-provider runtimes are retired. Every organization runs on the
shared core; no application code reads the legacy subscription tables or the
per-organization cutover rows. Keep the reset-redemption live ledger and the Temporal names and
omitted-provider decoding. Design: docs/design/subscription-core-2026-10-07.md.
