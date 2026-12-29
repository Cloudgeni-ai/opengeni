# Organization identity

> **Retired.** The organization identity no longer reaches any prompt, its
> editors and Agent learning row are gone from the app, and the agent tools
> `company_profile_propose` and `company_profile_confirm` are no longer
> offered. Standing guidance belongs in the organization instructions (short
> rules every workspace of the organization follows, set by its owners and
> admins) and the workspace instructions
> ([`workspace-instruction-policies.md`](workspace-instruction-policies.md#organization-instructions));
> long guidance belongs in an organization or workspace Skill;
> facts belong in organization Knowledge; a distinct agent gets its own
> identity through Agents or a session's `agent.identity`. The stored data, the
> REST routes and the SDK methods remain (deprecated) so existing integrations
> keep working, and turns still record a profile snapshot for their context
> receipt. A turn that was waiting on `company_profile_confirm` resumes without
> that tool, so its proposal stays unconfirmed. The rest of this page describes
> the retired behavior.

Organization identity is the single active always-on authority for two small,
stable facts: who the company is and why it exists. It is organization-scoped
(`managed_accounts.id`) and is known across every workspace in that account.
Products, customers, goals, constraints, strategy, and changing facts are
organization-scoped Documents/RAG evidence, retrieved only when relevant. They
are not standing identity fields.

The persistence and public API retain the historical `company_profile` name and
its list fields so old revisions, hashes, snapshots, and integrations remain
readable without mutation. Current product surfaces and new writes use only
`identity` and `mission`. Nonempty list fields on an already-active historical
revision remain prompt-composed as explicitly labeled compatibility context
until an organization owner or admin replaces that profile; this prevents silent context
loss while the organization moves those facts into Documents.

Canonical implementation:

- contracts: `packages/contracts/src/company-profile.ts`;
- persistence and exact-attempt snapshots:
  `packages/db/src/company-profile.ts`,
  `packages/db/src/company-profile-schema.ts`, and migration
  `0201_company_profile_authority.sql`;
- HTTP/SDK administration: `apps/api/src/routes/company-profile.ts` and
  `packages/sdk/src/company-profile.ts`;
- policy-governed agent administration:
  `packages/db/src/company-profile-agent-policy.ts` and the routines of migrations
  `0324_human_confirmed_company_profile_agent_admin.sql` and
  `0380_autonomous_company_profile_agent_policy.sql`;
- the only prompt composer: `packages/runtime/src/workspace-governance.ts`,
  resolved by `apps/worker/src/activities/agent-turn/governance-model.ts`;
- admin presentation (removed): Organization settings → Organization identity.

## Scope and authority

There is at most one active company-profile head per account. A workspace id is
required at API and accepted-attempt boundaries only to authenticate the caller,
apply tenant RLS, and identify the consuming session. Workspace membership,
workspace admin, session creation, provenance, documents, collections, memory,
and preference records never widen organization authority.

Reads require `workspace:read` in a workspace belonging to the account. Human
administration requires a direct authenticated human session that administers
the organization: either the exact account's `account:admin` (granted to
organization owners), or an active `owner` or `admin` organization role proven
by the canonical Better Auth cookie session (or a signed delegated human proof
for the same organization that itself carries `account:admin`). Admin rights in
one organization never apply to another. `workspace:admin`, organization
members, services, agent attempt grants, and API-key identity cannot activate
or roll back through the admin route.

An exact live agent attempt may administer the profile only through the
separate `company_profile_propose` path. Proposal admission resolves the
logical turn's initiating human and requires that human's current active
organization membership to be the `owner` or `admin` role, i.e. exactly the
people who can use the manual editor (migration 1096). A separate
organization-scoped policy, editable only by an active organization owner or
admin, controls the result:

- `off` rejects the operation before a proposal revision is created;
- `suggest` (shown as **Review first**, and the default for existing and new organizations) creates an
  inactive immutable proposal and requires the bound
  `company_profile_confirm` human-confirmation path;
- `automatic` creates the same immutable proposal and immediately activates it
  through the existing company-profile compare-and-swap lifecycle, without a
  second human prompt.

In the web app an owner or admin changes this policy on Settings > Agent
learning, as an owner/admin-only **Organization identity** row beside the workspace modes and in
the same Off / Review first / Automatic words. Organization settings >
Organization identity shows the current mode as one row that links there. The
stored values and the `PATCH /company-profile/agent-policy` contract are
unchanged.

The policy mode and version are frozen on the proposal receipt. Changing the
policy afterward does not reinterpret an existing proposal, and every mode
still requires an exact live turn initiated by an active organization owner or
admin.
Under `suggest`, confirmation requires the canonical question returned by the
proposal to have been answered `activate` by that same human, then revalidates
the current attempt, organization membership, immutable proposal
provenance/hash, and unchanged active-profile head before activation. Under
`automatic`, a dedicated immutable receipt retains the initiating owner,
membership, policy version, exact attempt, proposal, revision, and activation
event; the activation event is attributed to
`service:company-profile-autonomy` so the event actor truthfully describes the
automatic lifecycle writer while the causal owner remains auditable. Proposal,
confirmation, and automatic-activation receipts carry the restrictive
`session_visibility_isolation` policy like every other session-referencing
receipt. The revision uses the distinct `agent_admin` provenance, not
`durable_learning`. MCP authorization supplies only ordinary exact-session
control/read capabilities; organization role is resolved authoritatively in
PostgreSQL, so an agent never receives `account:admin`.

The proposal and confirmation SECURITY DEFINER capabilities follow the
canonical lock order: `workspaces FOR KEY SHARE`, the initiating human's
`organization_memberships` row `FOR KEY SHARE` (the migration 0299 membership
seam orders workspaces, then memberships, then sessions), then the exact
session/turn/attempt rows `FOR SHARE`. Only after that prefix does `propose`
touch `managed_accounts` (`FOR KEY SHARE`) and does reviewed or automatic
activation reach the organization row `FOR UPDATE` through the nested
`company_profile_apply_activation` call. Nothing stronger than
`managed_accounts FOR KEY SHARE` ever precedes the session prefix, so the
capabilities cannot form an ABBA cycle with the canonical event writer, which
holds the session row and then reaches `managed_accounts` through the
`session_events` account foreign key. One residual remains: the nested
`company_profile_apply_activation` (migration 0201) still takes
`managed_accounts FOR UPDATE` after the session/turn/attempt `FOR SHARE` rows,
while the post-0299 membership seam (0263 suspend/offboard) opens
`managed_accounts FOR KEY SHARE` and then locks the target human's sessions
`FOR NO KEY UPDATE`, so an owner confirming while being suspended or offboarded
can be deadlock-detected (`40P01`, both sides retry-safe); the fix is
downgrading `company_profile_apply_activation` to `KEY SHARE` plus the
organization advisory key in the 0299 style (follow-up).

The proposal, confirmation, and automatic-activation paths are idempotent
across replacement attempts of the same logical turn. Their input hashes bind
account, workspace, session, turn, operation id, content/proposal identity, and
the initiating membership, never the attempt id or execution generation (those
are persisted on the receipt rows). After a worker death re-claims the turn at
generation G+1, the same proposal operation id replays. An automatic proposal
replays its original activation receipt, and a `confirm` retry under a fresh
operation id after a successful reviewed activation replays the existing
confirmation for that proposal (same bound human-input request) instead of
reporting a profile conflict. The first reviewed confirmation still requires
the exact content hash and the `P <= R < L` generation rule.

This explicit administration path is not governed learning and never consults
workspace learning mode. In particular, turning learning off cannot block the
owner's explicit request to manage the organization profile. Agent behavior is
instead controlled by the separate organization-level company-profile policy.
The direct profile administration route remains direct-human-only, as do the
policy read/update routes.

New products, customers, goals, constraints, strategy, and other changing facts
must go to organization-scoped Documents/knowledge rather than this authority.
Automatic derivation of explorable organization knowledge from sessions and
integrations is a separate retrieval pipeline, not a reason to widen the
always-on prompt.

## Bounded structured content

Each immutable revision retains the compatibility shape:

- nullable `identity` and `mission` strings, each at most 2,048 characters;
- up to 16 keyed entries in each of `products`, `customers`, `goals`, and
  `constraints`;
- normalized stable keys up to 96 characters and entry content up to 1,024
  characters;
- a total canonical JSON ceiling of 28,672 UTF-8 bytes.

At least one field is required. List keys are unique within their section. The
server stores one canonical JSON representation and hashes those exact UTF-8
bytes. The four lists are legacy storage only: current UI and agent proposals
write them empty. Existing revisions are not rewritten, and nonempty historical
lists remain composed with a legacy compatibility label until the next explicit
profile replacement. Richer material belongs in organization-authority
Documents/RAG and is retrieved as evidence.

Those numbers are compatibility ceilings, not targets. Only identity and
mission are always-on prompt context.

Entry counts and total byte bounds remain unchanged so historical payloads keep
validating under the same hash contract. The human `account:admin` API keeps
`CompanyProfileContent` and the wider bounds for compatibility; the current UI
edits only identity and mission and clears the retired lists on the next write.
Existing revisions are never rewritten.

Identity and mission should each be one plain descriptive statement: no
numbered procedure, no marketing copy, no rationale essay, no restating of
platform defaults. The equivalent rule for workspace rules and preferences is in
[`workspace-instruction-policies.md`](workspace-instruction-policies.md).

## Revisions, activation, audit, and rollback

`company_profile_revisions` is append-only immutable history. Every revision
records a monotonic account-local revision number, intent (`active` or
`proposal`), exact content hash, creator, provenance, optional source identity,
and superseded account revision. Operation UUID plus a complete canonical
request fingerprint provides natural-convergence replay; changed input under a
used operation UUID is rejected.

`company_profile_heads` is the one mutable active projection.
`company_profile_activation_events` is immutable audit history. Activation and
rollback serialize on the account row and run only through
`company_profile_apply_activation`, a tenant-, actor-, principal-, and
compare-and-swap-validated `SECURITY DEFINER` lifecycle function. The ordinary
runtime role has read-only access to the head and event tables; trigger fencing
also rejects direct owner mutation outside that function. Each successful call
atomically changes the head and appends exactly one activation event. A stale
writer receives `COMPANY_PROFILE_CONFLICT`; it never silently overwrites newer
truth.

Agent-admin proposals, confirmations, and automatic activations add no second
mutation mechanism. Migration
`0324_human_confirmed_company_profile_agent_admin.sql` routes a confirmed
operation through the same `company_profile_apply_activation` lifecycle and
attributes that event to the confirming human. Migration
`0380_autonomous_company_profile_agent_policy.sql` adds the organization policy
and routes `automatic` through that same lifecycle under the dedicated service
actor while retaining the initiating owner as causal evidence. All policy and
receipt tables are FORCE-RLS, immutable or lifecycle-fenced, and have no direct
runtime table privileges; the runtime role can execute only the bounded
SECURITY DEFINER capabilities.

Rollback creates another immutable event and moves the head to a previously
active revision. Router rollback tokens restore the exact prior head, including
absence for a first activation. The rollback operation fingerprint depends only
on immutable router input, and the lifecycle function checks an existing event
before inspecting the mutable head, so retry after an authority/receipt crash
gap returns the original result even after the head was deleted or advanced by
that operation. No history row is edited or deleted.

The API below `/v1/workspaces/:workspaceId/company-profile` exposes current and
historical revisions, one revision, deterministic JSON diff, direct-admin
update-and-activate, proposal activation, rollback, and owner-only
`agent-policy` read/update. Purpose-built governance clients may use this API
directly. List responses contain a separate bounded `activeRevision`
lookup in addition to the bounded newest-revision page, so more than 50 newer
proposals cannot hide the effective profile or initialize the editor from an
empty value.

## Agent proposals, review, and automatic activation

No agent tool proposes or confirms a profile today: `company_profile_propose`,
`company_profile_confirm` and the durable-learning adapter behind them are
removed. What they wrote stays valid history, and the database side stays in
place: `propose_company_profile_for_attempt_v2`,
`confirm_company_profile_for_attempt`, their receipt tables and the
organization policy. A caller of those routines gets these rules:

- The result depends on the organization policy frozen at proposal time: `off`
  creates nothing, `suggest` appends one inactive revision and returns the exact
  structured-human-input payload, and `automatic` appends the proposal and
  activates it through the existing lifecycle.
- For `suggest`, the returned question's `helpText` binds the revision number and
  content SHA-256 and renders a readable summary of the proposed identity and
  mission, never raw JSON. It also discloses any nonempty legacy lists before a
  human can activate them.
- Only a confirmation after the initiating owner answered the bound question with
  `activate` can then move the head. It revalidates the live attempt, current
  organization role, proposal receipt and hash, human-input request, and the
  active-head compare-and-swap baseline.

## Exact-attempt prompt delivery and precedence

Every accepted execution attempt creates or replays one immutable
`company_profile_snapshots` row. PostgreSQL validates the exact active
session/turn/attempt/generation and resolves the last activation event at or
before the logical turn's immutable `created_at`. A later activation cannot move
an already accepted turn; same-turn recovery resolves the same snapshot.

The existing workspace-governance composer is the sole prompt authority. When a
profile is active, the bounded deterministic order after non-bypassable platform
CORE is:

1. organization identity and mission, plus explicitly labeled nonempty legacy
   details retained by an older active revision until replacement;
2. organization preference descriptors;
3. workspace charter;
4. workspace global policy;
5. workspace preference descriptors;
6. immutable initiating-user preference descriptors;
7. matching session role policy;
8. durable session instructions;
9. selected tool/repository substrate;
10. bounded Memory/knowledge retrieval.

Per-message `modelContext` is outside this authority block. It enters only as ordinary chronological user-role content attached to its accepted message and cannot modify company-profile authority or the persistent instruction prefix.

The rendered company-profile slice fails closed above 32,768 UTF-8 bytes, and
the existing complete governance block retains its 131,072-byte fail-closed
ceiling. Snapshot/revision hashes and activation evidence are prompt-visible;
raw operation ids, actor identities, source ids, Documents, Memory, and
preference full content are not.

When an active revision contains only historical list fields, its compatibility
section remains present until replacement. When all six fields are empty, the
section is absent. Migration `0201` performs no backfill and creates no default
profile.

## Deliberate non-goals

This authority does not implement natural-language remember commands,
learning-policy resolution, Documents ingestion/search, automatic derivation of
organization knowledge, Memory, Skills, workspace-instruction activation, or a
generic company knowledge explorer. Organization Documents own that larger
retrieval surface.
