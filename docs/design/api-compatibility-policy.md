# ADR: Public API compatibility policy

Status: **Accepted** (2026-09-29), **revised 2026-11-03**. This is the
canonical policy. `AGENTS.md`, [`docs/architecture.md`](../architecture.md)
§3.10, the `opengeni` maintainer skill and the `opengeni-client` integration
skill summarize it and link here; change it here first. The exception log at
the end of this file is append-only.

## The rule

**Existing integrations keep working across every production update.** A
change to the public surface is additive, or it preserves the old behaviour
next to the new one. A major release, a changeset or an elapsed deprecation
period never authorizes removing, renaming or narrowing existing behaviour.

## Context

Product teams integrate against the managed service (`app.opengeni.ai`) with a
pinned `@opengeni/sdk` version, and we cannot force them to upgrade. We deploy
the API continuously.

The first version of this policy (2026-09-29) allowed a breaking change after
a deprecation, at least 90 days and a new SDK major. In practice the
announcement and waiting steps were skipped several times under explicit
exceptions (see the log), majors arrived quickly because every published
package shares one lockstep version, and the npm `latest` SDK (4.6.1 on
2026-11-03) lagged far behind the source (6.7.0). A major version therefore
said little about whether an integration would keep working.

On 2026-11-03 the product owner decided that Opengeni does not ship breaking
changes from now on. There were no external API users yet, so surfaces removed
before that date (see the exception log) stay removed and are not restored.
The rule applies to every change made after it.

## Decision

### (a) The public surface

The following are public. Integrators may depend on them, and they change only
under this policy:

1. **Routes.** Every `/v1` route (method + path) reachable through a public
   `@opengeni/sdk` method, together with its request and response shapes,
   including every route a **published** SDK version calls.
2. **Events.** The session event envelope (`SessionEvent`), the set of event
   `type` names (`SessionEventType`), and the event payload fields documented
   in the SDK types and docs.
3. **Package exports.** Every export of every `package.json` entry point of
   `@opengeni/sdk` and `@opengeni/react`, plus the public members of exported
   SDK client classes.
4. **Ingress formats.** Public routes that no SDK method calls, listed in
   `PUBLIC_INGRESS_ROUTES` (`scripts/public-api/surface.ts`), such as the
   OpenAI-compatible routes a stock OpenAI client calls.
5. **Embedding protocols.** The SDK session proxy and React client's public
   REST/SSE protocol, customer-facing workspace/organization webhook envelopes
   and signatures, credential-provider callbacks, and the public Codemode
   operation/approval/result envelopes. Provider-owned callbacks below are
   different from callbacks that Opengeni sends to an integrator.
6. **Documented behaviour** of all of the above: defaults, error codes,
   limits and semantics that the SDK docs or types describe.

The following are **internal**. They may change without notice:

- Routes that only the web app uses and that no public SDK method calls. This
  includes SDK methods whose JSDoc carries `@internal` from the start. Marking
  an existing public method `@internal` later is a removal.
- Provider callbacks whose format the provider owns: Stripe, GitHub, Slack,
  and OAuth.
- Internal worker MCP transports, machine enrollment and NATS auth callout,
  and install scripts. This does not exempt customer-facing tool callbacks or
  the public Codemode operation protocol above.
- The worker↔API and web↔API protocols, including the meaning of
  `x-opengeni-api-contract` for cookie sessions.
- The database schema.

`packages/sdk/README.md` § Compatibility repeats this summary for integrators.

### (b) Allowed and breaking changes

| Change | Status |
| --- | --- |
| New route, new optional request field, new response field, new event type, new export | Allowed |
| New enum or union value **in a response** or event | Allowed. Clients must tolerate unknown values |
| New enum value accepted **in a request** | Allowed |
| Required request field becomes optional | Allowed |
| Mark a member `@deprecated` and document its replacement | Allowed; it keeps working |
| Remove or rename a route, request field, response field, event type, export, or SDK method | **Breaking** |
| Change a field's type; make a request field required; make a response field optional or nullable | **Breaking** |
| Remove an accepted request enum or union value | **Breaking** |
| New required request field | **Breaking** |
| Stop honouring a documented behaviour, default or error code even though the shape is unchanged | **Breaking** (review) |

Tolerance runs in both directions:

- **Servers** accept every request that any published SDK could send.
  Strict request schemas are fine, provided an accepted field or value is
  never removed.
- **Clients** ignore unknown response fields, enum values, and event types.

**Versions describe releases, not compatibility.** All published `@opengeni/*`
packages share one lockstep version, so a major can happen for unrelated
reasons; it never permits a break. Official servers report their build through
`serverVersion`.

### (c) Evolving incompatibly: add, don't replace

When a design cannot be expressed compatibly, ship the new behaviour **next
to** the old one:

1. **Opt in, don't flip.** A new optional request field or option selects the
   new behaviour; omitting it keeps the old behaviour and defaults.
2. **Add, don't redefine.** Return new information in a new response field or
   event type instead of changing what an existing one means. Add a new error
   code alongside the old one rather than renaming it.
3. **New route or method for new semantics.** Keep the old route registered
   and answering as before.
4. **A new API version for a redesign.** Introduce the new version (for
   example a new route family or an explicit version field or header) beside
   the old one. Each version gets a thin, version-specific adapter (routing,
   validation and response mapping) over **shared application logic** in
   `packages/core`, so both versions stay correct without duplicating the
   domain code. The old version is not removed.
5. **Deprecate softly.** Mark the old member `@deprecated` with its
   replacement and update the docs. Deprecated surface keeps working; a
   deprecation never starts a removal clock.

Request-usage telemetry cannot yet show which customers use what, and absence
of recent traffic never proves a dormant integration is safe to break.

### (d) Exceptions

Only two reasons can justify a breaking change, and both are rare:

1. **An emergency security fix** that cannot be made compatible.
2. **An explicit, recorded approval from the product owner** for that specific
   change (a link to the PR comment or decision).

Every exception needs all of:

- an entry in `scripts/public-api/breaking-changes.json` with
  `"securityException": true` or `"approval": "<link>"`, plus the ids of the
  findings it covers and a reason;
- a row in the exception log below;
- a `Compatibility exception: <link>` line, outside code blocks, in every
  changeset that declares a major release of any package (all published
  packages share one lockstep version, so any major makes `@opengeni/sdk` and
  `@opengeni/react` majors). The link is a
  `https://github.com/Cloudgeni-ai/opengeni/...` URL or
  `docs/design/api-compatibility-policy.md#exception-log`;
- migration notes, and direct notice to affected integrators.

A security refusal of old contract revisions uses
`REFUSED_API_CONTRACT_REVISIONS` (`apps/api/src/app.ts`): the refusal is a
typed `409 API_CONTRACT_CHANGED` naming the minimum SDK version, never a
generic reload prompt.

### (e) The contract header only guards stale stock-web tabs

`x-opengeni-api-contract` exists so that a stale first-party browser tab
(cookie session) reloads onto the matching bundle before it writes. It is not
a versioning mechanism for integrations:

- **Bearer callers** (API keys, delegated tokens) are admitted with an older or
  missing revision. Only a revision in `REFUSED_API_CONTRACT_REVISIONS` is
  refused.
- **New SDKs** default to a compatible mode outside a cookie browser.
- **Bumping the revision** is a web-bundle event, never by itself a public API
  change.

### (f) Enforcement

| Check | Where | What it proves |
| --- | --- | --- |
| Public surface diff | `bun run check:public-api` (refresh: `bun run public-api:refresh`) | The candidate removes or narrows nothing the merge base exposed |
| Published SDK routes | `bun run check:public-api`, over `scripts/public-api/published-sdk.gen.json` | Every exact registered route (`METHOD /path`) a recorded published `@opengeni/sdk` call resolved to is still registered |
| Major releases | `scripts/ci/changeset-plan.ts` (PR fast checks and Batch) | The pending release plan does not release `@opengeni/sdk` or `@opengeni/react` as a major (directly or through the lockstep version group) unless every changeset declaring a major links an exception |
| Contract parity | `packages/sdk/test/contract-parity.test.ts` | SDK wire types match `@opengeni/contracts` |
| Published SDK integration | `bun test --timeout 240000 ./test/integration/sdk-compatibility.integration.ts` | Real npm clients against current HTTP/API, worker, database and storage; current source runs the same scenario |
| Tested-version retention | `bun run check:public-api` | Exact pinned versions; removing an existing test pin fails, including after a major release or deprecation period |
| Review | PR template "External API impact" | Behaviour, defaults and payload semantics the static checks cannot see |

**Public surface diff.** `bun run check:public-api` regenerates
`scripts/public-api/surface.gen.json` from source:

- SDK call sites are matched to the routes the API actually registers.
- Contracts zod schemas are flattened from JSON Schema (`io: input` for
  requests, `output` for responses).
- SDK/React entry-point exports and SDK client members and signatures are
  collected.

It fails when the committed snapshot is stale (additive changes only need a
refresh), when a public SDK method calls a route the API does not register, or
when the diff against the snapshot on the merge base with `origin/main` has any
breaking finding not covered by an exception entry (d). Entries written under
the earlier major-based policy carry `removedInMajor`; they are history and
admit nothing new.

**Published SDK routes.** `scripts/public-api/published-sdk.gen.json` records,
per published SDK version, every route call extracted from the TypeScript
source the package ships (`@internal` methods excluded), together with the
exact registered routes (`METHOD /path`) each call resolved to at refresh. A
call resolves to the routes that match it exactly for each of its verbs; an
SDK placeholder may stand in for a route literal only when every literal the
SDK wrote lines up with a route literal. The check fails when the candidate API
no longer registers one of the stored routes, by method and path. Calls the
API had already dropped before 2026-11-03 (26 for 4.6.1) are listed as
`acceptedGaps` with their reason. A generic call with no literal after its
first placeholder (such as the 4.6.1 session proxy's `${base}/${area}/${id}`)
never resolves loosely; its real routes are pinned by hand in
`routeOverrides` with a reason, and refresh keeps them. After
each stable SDK publication, record the new version with
`bun run public-api:published-refresh` (defaults to the npm `latest` tag;
`-- --version X` for another); it keeps earlier versions and refuses to record
a new gap without `--accept-gaps "<reason>"`, which is only for an approved
exception.

The surface and published-SDK checks run as the `public-api` CI guard in full
mode and whenever the impact plan touches `@opengeni/api-router`,
`@opengeni/contracts`, `@opengeni/sdk`, or `@opengeni/react`, including
anything those packages depend on. The changeset guard runs on every PR.

### (g) Published SDK executable coverage

The committed [matrix](../../test/integration/sdk-compatibility/versions.json)
records a bounded regression baseline, not a limit on compatibility. It starts with the latest patch of
each of the four most recent stable minor lines, plus every known customer pin
(including canaries). On 2026-11-03, npm's `latest` is **4.6.1**, not the
numerically greatest historical version or the repository's unpublished 6.5.1.
The stable representatives are 4.3.1, 4.4.1, 4.5.0 and 4.6.1; CloudGeni pins
5.5.2-canary.41014501986001. Patch releases within those lines remain additive;
testing a representative does not permit breaking another patch.

On release, review registry publication dates/tags and customer pins, add the
new representative and retain old entries. The guard rejects removal of an
existing test pin. A new major, an advancing four-minor window, a customer
upgrading or an elapsed deprecation period does not retire compatibility.
New known pins join the matrix even if they are outside those stable lines.
Legacy exceptions below remain historical, not permission for new breaks.

The integration lane runs sequentially, installs exact registry releases in
separate temporary projects with lifecycle scripts disabled, and starts each
consumer in a clean subprocess outside the monorepo. It never substitutes
workspace packages for published clients. Current source runs the same flow.
One disposable API/Postgres/NATS/object-storage stack serves the matrix. Only
the model and Temporal dispatch are scripted; public request handling,
authorization, persistence, worker execution and signed file transfer are real.
The synthetic MCP provider's HTTPS address is mapped to its local HTTP fixture
only at worker transport preparation. No paid provider or customer resource is
used. Failures name the SDK version and integration path.

This runs in the existing **integration tier**, not fast PR unit checks: full
Batch/main CI and focused impact plans for API, SDK/React, contracts, core,
worker/runtime, database, events, storage and testing changes select it. Changes
to its fixtures select it too. Do not skip an old client to make a failure green;
fix the regression while preserving the canonical compatibility policy. See the
[coverage audit](../api-compatibility-testing.md) for boundaries and commands.

### (h) Internal cutovers remain allowed

Maintenance migrations, worker/web protocol changes, Temporal or NATS
changes, and web-only route changes stay allowed if the public surface is
unaffected. The checks prove the route, schema, and export part of that claim.
The pull-request template asks every change for its external API impact.

## Consequences

- Additive PRs that touch the surface must commit a refreshed snapshot. This
  is a mechanical `bun run public-api:refresh`.
- The static checks derive from what the SDK declares and from
  `@opengeni/contracts`. They do not cover:
  - SDK-only types without a contracts schema (only the name, presence and
    signature of the SDK method are tracked);
  - opaque event payload internals;
  - request and response shapes of older published SDKs (only their routes);
  - semantic behaviour changes.

  Review owns these, guided by the PR template and the major-changeset guard.
- The published-SDK suite covers core integration flows, not every route. Add steps when
  an integration pattern becomes load-bearing.
- Package major ordering alone does not identify supported releases: the public
  packages were reset to lockstep 1.x after earlier 7.x publications. Use the
  explicit matrix and publication history, not a numeric maximum. The matrix
  records tested versions, not a limit on the compatibility promise.

## Follow-ups

- **Published React routes.** The published `@opengeni/react` session UI
  reaches routes through the session proxy that no inventory records yet.
  Record them alongside the SDK's.
- **Refusals name the minimum SDK version.** When a revision is first added to
  `REFUSED_API_CONTRACT_REVISIONS`, its refusal body must carry a typed field
  (for example `minimumSdkVersion`) and a message of the form "upgrade
  `@opengeni/sdk` to ≥ X". The generic "Reload this client" text only suits
  stale stock-web tabs.

## Exception log

Rows dated before 2026-11-03 were recorded under the earlier major-based
policy and are history; they are not precedents for new exceptions.

| Date | Change | Reason | Minimum SDK | Integrators notified |
| --- | --- | --- | --- | --- |
| 2026-10-15 | Published Site limits follow the viewer; `effectiveLimits` describes non-member limits, `free` responses normalize to `standard`, `guestTools` is accepted but ignored, and audience refusals use `not_available_for_viewer` with a `legacyCode` migration alias. SDK and React changesets declare major releases. | Bendik's immediate Site redesign and merge-blocker instructions require uncapped members, non-member data-only tools and new defaults on existing Sites without republishing. This records that user-directed semantic exception to the announcement/90-day sequence, following the earlier user-directed exceptions; it is not a security exception or a claim that Sites are pre-GA. See [migration guidance](../published-sites.md). | No SDK revision refusal; existing request shapes remain accepted. Clients matching earlier error codes must update or use `details.legacyCode`. | Requested by the managed-service operator; no outbound integrator notification was sent. |
| 2026-10-03 | Native Atlassian browse/source-save/resume and source-sync execution return retirement refusals; hosted MCP remains supported. | Operator explicitly requested immediate retirement of the native Jira/Confluence integration in favor of hosted MCP. This is a user-directed semantic compatibility exception to the usual announcement/90-day/new-major sequence, not a security exception. Routes, SDK methods, wire types, historical data and cleanup remain. See [migration guidance](../atlassian.md). | Unchanged; no SDK revision refusal is introduced. | Requested by the managed-service operator; no outbound integrator notification was sent. |
| 2026-10-12 | Variable Sets are replaced by vaults: `/variable-sets` and `/environments` routes return 410 `variable_sets_removed`, legacy selection fields (`variableSetIds`, `variableSetId`, `environmentId`, `defaultVariableSetIds`) return 422 when they carry a value, and protected-fill site authentication is removed. SDK and React move to 2.0.0. | Founder-directed secrets overhaul shipped as one release: existing sets were migrated to vaults with the same ids and values, and the replacement (`client.vaults(workspaceId)`, `{{secret:…}}` references, `vaultPolicy`) ships in the same release. User-directed exception to the 90-day deprecation window, not a security exception. | 2.0.0 for vault methods; older SDKs keep working except for the removed Variable Set calls. | Requested by the managed-service operator; no outbound integrator notification was sent. |
| 2026-10-21 | PR5165: `sessionRealtimeTransportKind` returns `websocket` instead of the deprecated `gateway` and `xai-subscription` names. Legacy negotiation helpers and transport starters remain available and deprecated. Ship the existing declaration unchanged: SDK/contracts minor, React patch. | Bendik (bendik@cloudgeni.ai) approved this **one-off** exception at **06:21 UTC on October 21, 2026**, recorded in PR5165 comment6309551766. The bounded audit found no known incompatible production consumer, not zero usage: historical Gateway counters, unidentified callers and unproven deployed bundles remain limits. This explicitly permits this change without the usual new-major/retained-behaviour sequence; it is not a security exception or a general policy relaxation. See the [release note](../../.changeset/realtime-kind-policy-exception.md) and [response compatibility disclosure](../../.changeset/realtime-response-compatibility-notes.md). | No new SDK revision refusal. Update consumers matching the old return names to `websocket`; response-validator and new-client/old-server limitations remain as disclosed. | Operator-approved exception; no outbound integrator notification is claimed. Independent review and normal release gates remain required. |
| 2026-10-27 | Removed without the 90-day window: the first automation API and its webhook ingress, PR Review and the Opengeni Lens App, resumable transcription recordings, the retired Knowledge search routes, the `Deprecation`/`Sunset` headers with the SDK `onDeprecation` option, the response-header omission for SDKs up to 7.x, and the 410 answers on the removed Variable Set routes (they now answer 404; non-empty legacy selection fields still answer 422). | Pre-launch cleanup directed by the maintainer: these surfaces had no users. | None (no refusal) | Not applicable |
| 2026-11-09 | PR7372: the public surface now describes `SaveGoogleDriveIntegrationSourceRequest` as an object with required `sources` and `idempotencyKey`, where it was recorded as `unknown`. | Security exception, description only: the CASA 6.1.1 upgrade moves zod off 4.4.3 (high-severity memory-exhaustion advisory), and zod 4.6 renders this `z.intersection` as one object instead of `allOf`. The contract schema and wire behavior are unchanged: both fields were always required, and the route has answered 410 since Knowledge source sync was retired. | None (no refusal) | Not applicable; no client-visible change |
| 2026-11-09 | PR7395: `DELETE /v1/workspaces/{workspaceId}/agents/{agentId}/slack/{connectionId}` answers 409 `agent_slack_always_available` instead of taking a shared agent out of one Slack workspace; a shared agent is in every Slack workspace linked to its workspace. | Bendik (bendik@cloudgeni.ai) approved it at 12:39 UTC on November 9, 2026, recorded in [PR7395 comment6741026523](https://github.com/Cloudgeni-ai/opengeni/pull/7395#issuecomment-6741026523). The route had never shipped in a production release or a published SDK call path. Not a security exception or a general policy relaxation. | None (no refusal) | Not applicable |
| 2026-12-07 | PR8581: creating an organization API key (`POST /v1/organizations/{organizationId}/api-keys`) or changing its access (`PATCH …/api-keys/{apiKeyId}`) answers 403 naming the permissions the caller can't give wherever the key reaches. A key for every workspace gets only what the caller can give in any workspace. A `PATCH` checked against a stale read of the key answers 409. Starting a chat (`POST /v1/workspaces/{workspaceId}/sessions`), changing its tool policy (`PUT …/sessions/{sessionId}/tool-policy`) or creating a schedule (`POST …/scheduled-tasks`) with organization powers in the agent permissions answers 403 unless the caller holds each in their own organization grant. | Security exception: an organization admin who isn't the owner, or an agent or personal key acting as a person, could mint or widen a key with permissions they don't hold (for example `secrets:read`). Also, a Workspace admin who isn't the owner could give a chat's agent `account:admin`, which its token carried to organization routes as the owner's administration. Newly refused: such admins asking for `secrets:read` or `members:manage` beyond their own workspaces; chat agent tokens asking for keys that reach every workspace, or for keys holding `api_keys:manage` or `usage_allowances:manage` without `account:admin`; chats, tool policies and schedules given organization powers the caller doesn't hold in their organization grant. Anything holding the owner's literal `account:admin` (the owner signed in, and agents given the owner's administration) and organization keys are unchanged, and the owner's agent without it stays within its access setting; existing keys and chats are not narrowed. Measured read-only in production on 2026-12-07: 84 active organization keys, none on admin-created service accounts; no session, schedule or trusted issuer with any organization power in its agent permissions; every active personal key holding `api_keys:manage` belongs to an owner and also holds `account:admin`. The web form shows what the admin can't give before submitting. | None (no SDK revision refusal) | No integrator affected in production; no outbound notification sent. |
| 2026-12-07 | PR8591: organization routes (keys, billing, members, workspace creation, organization administration) answer 403 to an agent's token for any organization power the person who started its turn doesn't hold at the organization (or through `account:admin`), and to a token whose turn has ended or was started by a key, for an external user, or under a service name a key caller asserted (key-started turns are recorded like asserted names, so neither is read as an identity). Starting a child chat (`POST /v1/workspaces/{workspaceId}/sessions`) with an organization power the creating token doesn't carry literally answers 403; an omitted list inherits without it. | Security exception: an agent's token exercised whatever organization powers its chat carried, so a chat started by a Workspace admin who isn't the owner with `api_keys:manage`, or one given more before PR8581, could revoke or mint the organization's keys, change billing or manage members. Newly refused: agent tokens using organization powers the person who started their turn doesn't hold, including agents in key-started chats. The owner's agents, workspace-level `api_keys:manage` and `members:manage`, and local and configured access are unchanged. Measured read-only in production on 2026-12-07: of 33,530 sessions (15,413 with an explicit permission list), none carries any organization power; no turn in the last 30 days ran on such a session; none of the 41 active schedules carries one. | None (no SDK revision refusal) | No caller affected in production; no outbound notification sent. |
| 2026-12-08 | PR8642: the `earlierTurnToolOutput` workspace setting is retired. `PATCH /v1/workspaces/{workspaceId}/settings` still accepts `"keep"`, `"clear"` or `null` and still rejects other values, and stored values are kept and returned, but `"clear"` no longer trims earlier turns' tool output from the model's copy of a chat. The SDK and contract types stay, marked deprecated. | Bendik (bendik@cloudgeni.ai) decided to remove the setting (Engineer decision eng-cloudgeni-clear-old-tool-output, December 8, 2026): how long a chat runs is the user's choice, not a workspace opt-in. The trimming behaviour was documented only in SDK canaries (6.46.x, 6.47.1); the stable SDK never described it. Measured read-only on 2026-12-08: 0 of 3,279 production workspaces and 0 of 508 staging workspaces have the field set to `"clear"`. Not a security exception or a general policy relaxation. | None (no SDK revision refusal); request and response shapes are unchanged. | No workspace uses the behaviour; no outbound notification sent. |
| 2026-12-23 | PR9396: a credential limited to selected workspaces gets 403 on organization routes that reach beyond them. For organization keys, personal keys and connected agents: changing organization webhooks or the credential provider (`…/webhooks`, `…/credential-provider`) unless `allowedWorkspaceIds` stays within its workspaces. The same for organization connectors, model connection access, organization vaults, the Slack and Teams bots' reach, and organization API keys and service accounts other than its own; saving organization Skills and documents (including the Slack bot's organization document destination) needs every workspace. For personal keys and connected agents: giving organization API keys for other workspaces, administering other workspaces, their members and budgets, inviting people to them or as anything but a member, changing organization members, Console, and tool servers. A chat message sent with one never turns on app-action changes or reads what needs organization administration. For organization keys: suspending, reactivating or removing an external user across the organization. Without `account:admin`: changing the organization's integration policy. For every caller: moving the token endpoint of a shared connection (`PATCH /v1/workspaces/{workspaceId}/connections/{connectionId}`) needs a new credential. Removing an organization's 1Password connection through the general route (`DELETE` on the same path) needs organization administration and `secrets:write`, as its own route does, and revoking a workspace API key that doesn't exist answers 404. | Security exception: a workspace limit on a credential didn't apply to every organization route. Apart from the three changes for every caller, credentials for every workspace, signed-in people and what a person confirms in their own chat are unchanged. | None (no refusal by SDK version) | Release note in the changeset |
| 2026-12-23 | PR9402: a schedule keeps at most one run waiting for model or sandbox capacity. A newer occurrence replaces an older one that has not started, whatever the task's `overlapPolicy` (except `skip` with new chats on a chosen Connected Machine, where the older one keeps waiting); the older run is recorded as `skipped` with error `scheduled_replaced_by_newer_run`. Before, with a new chat per run every occurrence waited and all of them ran once capacity returned; in one chat later occurrences queued behind the waiting turn; and with `skip` the older run kept waiting and later occurrences were skipped. | Bendik (bendik@cloudgeni.ai) approved it on December 23, 2026 (Engineer decision eng-scheduled-turn-capacity-deadline-20261219), accepting that a schedule relying on every occurrence gets one catch-up run: one schedule had built up 456 waiting runs, which overloaded staging when they all started at once. No request or response shape changes; event and manual runs and runs that started are unaffected. An API from before PR9402, beside newer workers or after a rollback, does not know this error; database triggers (migration 2183) keep it from sending its "last 3 runs failed or were skipped" notice when too few other runs failed (a notice that real failures cause may still count these skips) and from closing a Slack thread before the newer run answers, so the API and workers that include them can be released in any order. Not a security exception or a general policy relaxation. | None (no refusal) | Not applicable |
| 2026-12-28 | PR10009: a message sent with a personal key or connected agent limited to selected workspaces no longer uses the chat's full access (`…/admin-access`, `…/workspace-access`), and neither does the work that follows from it: goals, schedules it makes, edits or runs, runs started by events it sends, calls, messages to other chats and their results, and turns after a compaction. Answering a question or deciding an approval with one limits the rest of that turn. App actions there wait for a confirmation or are refused, as in a chat without full access. | Security exception, completing PR9396: a workspace limit on a credential didn't apply to a chat's full access. Credentials for every workspace and signed-in people are unchanged, and so are existing chats, goals and schedules. | None (no refusal by SDK version) | Release note in the changeset |
| 2026-12-24 | PR9588: a personal key or connected agent limited to selected workspaces gets 403 when it adds, changes or removes a trusted sign-in issuer (`…/mcp-trusted-issuers`) or rotates the organization's identity key (`…/identity/rotate`). Reading them is unchanged. | Security exception, completing PR9396: these settings apply to the whole organization. Credentials for every workspace, signed-in people and what a person confirms in their own chat are unchanged; organization keys were already refused. | None (no refusal by SDK version) | Release note in the changeset |
| 2026-12-24 | PR9698: `PUT /v1/workspaces/external` (`ensureWorkspace`) answers 403 `forbidden` when a personal key or connected agent limited to selected workspaces asks for an existing workspace that isn't one of them, including one it created itself. Creating a workspace is unchanged. | Security exception, completing PR9396: limited organization keys were already refused, with their own message. Credentials for every workspace, signed-in people and what a person confirms in their own chat are unchanged. | None (no refusal by SDK version) | Release note in the changeset |
| 2026-12-24 | PR9721: `PUT /v1/workspaces/external` (`ensureWorkspace`), `POST /v1/workspaces` and `PATCH /v1/workspaces/{workspaceId}` answer 409 `conflict` when another workspace in the organization uses the slug, and `POST` answers it for an external ID already in use. Before, they answered 500 `internal_error` marked retryable. | Bug fix, not a security exception: these requests already failed and could not succeed on a retry. Simultaneous identical `ensureWorkspace` calls with a slug now return the one workspace instead of a possible 500. Request and response shapes are unchanged. | None (no refusal by SDK version) | Release note in the changeset |
| 2026-12-28 | PR10011: approving or declining an outside client's sign-in to a workspace (`/oauth/authorize`) answers 403 to an organization API key; keys created with an access level could do it before for a workspace they had created. Saving, changing, archiving, restoring or reviewing organization Knowledge answers 403 to an API key, personal key or connected agent limited to selected workspaces, and its needs-review list no longer includes organization entries. | Security exception, completing PR9396: approving a sign-in is a person's decision, and every workspace reads organization Knowledge. Workspace Knowledge, credentials for every workspace, people signed in to the app or as an embedding product's external user, and what a person confirms in their own chat are unchanged. One exception: a Knowledge save or other change that such a limited credential with organization administration sent to the previous release, and repeats with the same `operationId` on this one (or the reverse after a rollback), answers 409 instead of its receipt, or 403 if it names `scope: "organization"`; nothing is saved twice. Measured read-only on 2026-12-28: production has no organization Knowledge entries and no recorded approval request in the 30 days before. | None (no refusal by SDK version) | Release note in the changeset |
| 2026-12-29 | PR10046: `POST /v1/me/account-deletion` answers 403 `forbidden` with details code `SIGN_IN_METHOD_REAUTHENTICATION_REQUIRED` to a web session older than five minutes. Before, any open session could delete the account. `GET /v1/me/account-deletion` gains the optional `signInAgainRequired`. | Security exception (Engineer decision eng-account-delete-recent-signin-20261224): deletion is permanent, and changing sign-in methods already needs a recent sign-in. Nothing has changed when it is refused; sign in again and repeat the request. App sessions (`ogapp_…`) are unchanged, and so are servers the released apps can't be approved on ([account deletion](../account-deletion.md#recent-sign-in-on-the-web)). | None (no refusal by SDK version) | Release note in the changeset |
| 2026-12-29 | PR10048: an automation started by app data that was written with a personal key or connected agent limited to selected workspaces no longer uses a chat's full access. That includes data written by app server code or a data sync it starts, and by an app webhook or data sync it made or changed. Work such a data sync's tool call starts, and one person's part of a personal data sync they opted in to with such a credential, are limited too. App actions in such a run wait for a confirmation or are refused, as in a chat without full access. | Security exception, completing PR10009: the limit didn't reach work started by app data. Credentials for every workspace and signed-in people are unchanged, and so are existing app webhooks, data syncs and events recorded before the upgrade. | None (no refusal by SDK version) | Release note in the changeset |
| 2026-12-29 | PR10055: an automation started by a recording that was made or changed, including its notes, with a personal key or connected agent limited to selected workspaces no longer uses a chat's full access. The limit stays with that recording's later events, whoever causes them, and with its earlier events that no automation has read yet. App actions in such a run wait for a confirmation or are refused, as in a chat without full access. | Security exception, completing PR10009 and PR10048: the limit didn't reach work started by a recording. Credentials for every workspace and signed-in people are unchanged, and so are recordings and events from before the upgrade until a limited credential changes the recording. | None (no refusal by SDK version) | Release note in the changeset |
