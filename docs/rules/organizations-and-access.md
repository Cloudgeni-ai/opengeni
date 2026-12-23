# Organizations, access and session visibility: rules

Read this before you change this area. Background: `docs/organization-tenancy.md` and `docs/agent-session-authority.md`.

## Organization tenancy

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

Canonical organization tenancy is the access decision for Connections, scheduled-Connection authority and sessions. Session tenancy is product-active for **every** organization: no runtime product path consults a `session_tenancy_activations` receipt, and the owner/admin `organization_private_session_settings` preference defaults to enabled when no row exists (an explicit disabled row still gates new shared-workspace Only-me creates, forks, and transitions). A receipt now has one remaining meaning: `opengeni_private.session_tenancy_account_activated` (0340) retires that organization's `legacy_user` connection lane and unattributed workspace writers; organizations without one keep those compatibility lanes unchanged. Do not reintroduce a per-organization product gate, infer ownership to close a legacy lane, or hand-edit tenancy authority/grant tables. History: the per-organization `db:activate-session-tenancy` command, the 0340 settled-receipt prerequisite, and `OPENGENI_ORGANIZATION_TENANCY_CANONICAL_ACTIVATION_ENABLED` (now accepted and ignored with a warning) were retired by 0611; the 0349/0399 greenfield helpers remain but are dormant without a receipt witness. See [`docs/organization-tenancy.md`](../organization-tenancy.md).

## Sign-up, invitations and organization keys

- **Pre-registration organization invitations.** Invitation creation and verified-email convergence share the normalized-email advisory fence before any organization lock; public projections never reveal whether the target email is registered. See `docs/organization-tenancy.md`.
- **Post-sign-in organization setup.** Public signup is an ordinary Better Auth account create; a separate authenticated organization-name-only lifecycle creates exactly one active owner membership plus its canonical Personal workspace and control row - never a shared/`Default` workspace, never a Personal `workspace_memberships` row, and never a second organization for a human who already holds a membership. A bound invitation always wins over self-service creation. The stock web console may then show a skippable product step to connect a model or buy Opengeni credits; that step does not widen the name-only API. Because managed-access convergence no longer self-heals, that lifecycle **adopts** an orphaned legacy `better-auth:user` account (one carrying no organization membership at all) instead of refusing it, and defers the adoption rename until after the canonical workspace prefix; an account that already has a membership is refused rather than reinterpreted. Invited-user setup is a separate signed-out digest-only bearer: hashed at rest, single-use, expiry-bounded, rate-limited and preflighted before any password hashing, minting no session and no plaintext or temporary password. See `docs/organization-tenancy.md` and `docs/deployment.md`.

Migration 0351 owns invited-user email delivery. Persist the stable bearer and payload digests plus `provider_started` attempt marker before provider I/O; never store or log the bearer/message body, derive a new key for an HTTP retry, or blindly resend an `outcome_unknown` attempt. Preserve normalized-email advisory → organization advisory → account row → actor membership → invitation → delivery → attempt lock order, and let revocation win every in-flight settlement. The application role reaches both delivery tables only through the PUBLIC-revoked claim/prepare/settle/preview SECURITY DEFINER seams.

- Organization-key policy authority is defined in `packages/contracts/src/organization-access.ts`. Legacy keys retain their stored permissions and wildcard; explicit policies use literal permissions and live all/selected shared-workspace scope. Personal workspaces remain excluded from organization service authority.
- Every organization API key belongs to a service account (`organization_service_accounts`, role `admin` or `member`, never owner; see `docs/organization-tenancy.md`). A member's keys never hold administrator permissions; the cap is stored in the key permissions.

## What an agent may reach

- Live agent session authority is capability-first. An exact current agent attempt may read, message, and control peer workspace sessions; parent/child lineage is not an access deny. Slack-private stays same-root for agents, and `user_private` still requires the initiating human as owner. An agent cannot Steer itself. Goal tools stay self-only. A live attempt may answer another session's structured human-input request (`session_human_input_respond`, `session.human_input.write`) but `session.approval.write` is denied to every agent attempt: tool approvals stay human-only. Compact `sessions_list` discovery still validates the live attempt. An optional embedding-host callback may narrow access; it cannot grant a private session Opengeni denied. See `docs/agent-session-authority.md`.
- **Agent access scope is one seam and never widens.** Every session freezes `agentAccess` (`session` | `user` | `workspace`, raw default `workspace`), an optional opaque `endUser: { source, id }` label, and `memoryScope`; children inherit and may only narrow, and `endUser` is a label (list filter), never a principal. `requireSessionAuthorization` plus `SessionAuthorizationListScope.agentAccessViewer` are the only places the rule lives: own tree always allowed, most restrictive side wins for peers. A child never widens `firstPartyMcpTools`, `firstPartyMcpPermissions`, access, label, or memory scope; an agent attempt cannot widen a parentless session through `PUT /tool-policy`; an agent-created scheduled task freezes the creator policy (migration 0428) for every session it generates, and only its owner's signed-in `refresh-access` re-freezes its tools and permissions, within that person's grants and never through an agent (see `docs/scheduled-task-access.md`); the Codemode SDK proxy derives its token permissions from the selected tools and keeps the agent's own SDK requests to a workspace prefix (`siteHostWorkspacePath`), while Site code (console bridge, Codemode preview, and the API's `site-frame-guard`) is held to the `SITE_OPERATIONS` allowlist via `siteSessionPath` and reaches only its own Site's sessions; a session-scoped grant without a `firstPartyMcpTools` claim registers nothing. Adding a session-read route or target-session MCP tool requires updating `test/session-agent-access-contract-surface.test.ts` deliberately. Human visibility stays a separate axis, so organization API keys (including `access: "read"` keys and `GET /v1/organizations/:id/sessions`) still read every shared-workspace session.
- Advisory work discovery never becomes authority. Apply tenancy/private-session rules, exact attempt validation, Slack-private scope, and optional host list narrowing before lifecycle filters, title/active-goal/typed-claim matching, ranking, counts, cursors, or ancestor expansion. Never search `initialMessage`, instructions, resources, tools, files, or full history. Work claims are bounded, durable, non-exclusive evidence with exact-attempt CAS/idempotency and lifecycle settlement; they do not lock, reserve, reassign, authorize, cancel, steer, message, or require a search. Preserve the literal `advisoryOnly` and `noAdditionalAccess` projection facts, keep automatic nudges off until separately reviewed, and use the independent rollout switches instead of deleting evidence or rolling back migrations. See `docs/work-discovery.md`.
- **Delegated service provenance never replaces authorization.** A trusted embedding host may sign a service-only causal initiator separately from the delegated grant subject. The grant subject and permissions remain the access boundary; the service assertion is immutable provenance only, cannot impersonate a human, and cannot coexist with exact worker-signed agent-attempt claims.
