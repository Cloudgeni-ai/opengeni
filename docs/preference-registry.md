# Structured preference registry (Skills authority)

The preference registry is the technical authority behind user-facing
**Skills**. It stores stable, reusable, conditional ways of working at
organization, workspace, and personal scope. It is
deliberately separate from:

- Documents/RAG and imported source content;
- `knowledge_memories` and its retrieval/ranking lifecycle;
- Memory facts, decisions, incidents, fixes, and outcomes;
- workspace instruction-policy charters and their separate authority;
- model, tool, connector, or prompt-composition policy.

The registry provides storage, service operations, HTTP and first-party MCP
retrieval, SDK types, and isolation guarantees. Migration
`0157_session_policy_role_snapshots.sql` now invokes its exact-attempt snapshot
at runtime and composes only bounded descriptors with workspace policy. Full
content remains on-demand. The Knowledge page provides a deliberately
small human surface over these same governance routes: active Skill cards, an
agent-assisted creation prompt, and a compact manual editor. It does not show
inactive proposals, revision hashes, or lifecycle controls, and it does not add
a connector, source/fact schema, browser full-content read path, or parallel
preference authority.

## Scope and identity

Each preference has one stable key unique within its exact target. The same
semantic key may be layered at all three tiers:

- **organization** maps to the existing managed account that owns the current
  workspace;
- **workspace** targets one workspace in that account;
- **user** targets one subject in that account and is self-only at human API
  ingress.

Organization writes require organization administration on the unique
authenticated account grant matching the workspace grant's account and subject:
the literal `account:admin` permission, or an active `owner` or `admin` role
proven by the canonical human session. Workspace permissions never substitute
for that account authority, and admin rights never cross organizations.
Workspace writes require `documents:manage` (Members hold it; workspace Skills
are shared team content). Personal writes derive the target
from the authenticated human and accept no caller-selected subject. A scope change
requires authorization for both the old and new scopes and advances a
compare-and-swap scope version. Every lifecycle request carries the expected
scope version. The database locks the visible head first, runs route scope
authorization while that lock is held, and rejects a stale version before
creating a revision or event.

Model-facing reads are stricter than ordinary human list/get reads. Summary and
full-content operations require an exact signed session, turn, attempt, and
execution generation. Direct human turns derive the personal subject from the
immutable accepted initiator. Trusted goal continuations and compactions retain
a service initiator but freeze the causal turn's human in the separate immutable
`session_turns.initiating_human_subject_id` field. A worker, service principal,
delegated-token subject, membership role, session creator, or mutable grant
subject can never substitute its identity. Service-only work with no causal
human fails closed to no preference snapshot.
Authority resolution and snapshot/list/detail/full-content access share one
transaction. Ordered workspace, session, turn, and attempt locks revalidate the
exact account, workspace, session pointer, turn pointer, attempt state,
attempt/turn/request generations, interruption state, and initiating human.
Attempt replacement therefore either waits for an authorized read to finish or
causes the stale read to fail; an existing snapshot never revives stale worker
authority.

## Immutable revisions and lifecycle

Migration `0137_preference_registry.sql` adds four dedicated FORCE-RLS tables:

- `preference_registry_preferences` holds stable identity, target, status,
  active revision/hash, scope version, and activation version;
- `preference_registry_revisions` is immutable content and metadata history;
- `preference_registry_events` is immutable lifecycle audit history;
- `preference_registry_snapshots` freezes the descriptors visible to one exact
  accepted attempt and initiating human.

Every proposal begins inactive with status `proposed`; creating a proposal can
never activate it. Immutable revisions contain the bounded title, bounded plain
descriptor, full content, server-verified SHA-256, typed precedence/conflict
metadata, provenance/trust, optional expiry, correction linkage, and actor/time
evidence. Mutable heads store the exact active revision number, ID, and hash.

The audited lifecycle supports proposal creation, activation, correction,
deactivation, rejection, supersession, scope change, and expiry. Activation,
correction, deactivation, and supersession use both active-head and scope-version
compare-and-swap; activation and rejection also require the expected scope
version, while scope changes lock and compare the existing head. Corrections append a new
revision and retain the corrected revision. Rejected and superseded records are
terminal. Expiry is derived at read time: expired heads remain historical truth
but do not produce descriptors.

The record that superseded another one can move to another scope afterwards, be
removed for good, or go with its workspace. The superseded record then stays
superseded, and its event keeps who did it, when, and why. Only the two links to
the removed record are emptied, by their foreign keys.

All human governance lifecycle mutations require a positively identified
`human_session` principal. Delegated bearer principal kind is a mandatory
immutable HMAC-signed claim; agent-attempt, service, API-key, configured-key,
and missing principal kinds fail closed even when their permission strings
would otherwise be sufficient. Mixed or mismatched authenticated
subject/account contexts also fail closed. Organization authorization uses the
matching account grant rather than copying `account:admin` into workspace
permissions. The verified kind is propagated into the database transaction and
rechecked by the lifecycle function. Each successful transition
records the actor, bounded reason, old/new revision or target, related
preference where applicable, and monotonic event version.

Ordinary runtime SQL cannot update or delete a preference head, insert
lifecycle events, or insert snapshots. Three target-schema-local
security-definer functions own canonical head locking, lifecycle application,
and snapshot creation. They derive authority
from transaction-local RLS context, lock related heads in UUID order, repeat the
scope/revision CAS checks, perform only the operation-specific transition, and
append its complete event atomically. A deferred constraint requires every new
proposal head to have its exact version-1 creation event before commit.
Supersession locks both heads and rejects a replacement whose active immutable
revision is expired at transaction time, leaving the source and event history
unchanged.
Workspace-owned Skill heads, revisions, and lifecycle events follow deletion
of their owning workspace after the unified Skill cutover (0433). Dedicated
private guards allow only the nested parent cascade; ordinary history deletion
remains forbidden. Organization/personal Skills retain restrictive deletion
semantics and are not removed by another workspace's deletion. Supersession
requires matching scope, workspace, and subject; synthetic invalid cross-scope
references fail closed rather than erasing surviving history. Instruction-policy
retention is unchanged.
Exact-attempt descriptor snapshots are immutable while their ownership chain
exists, but cascade with deletion of their account, workspace, session, turn,
or attempt because they are execution-state projections rather than the
registry's lifecycle ledger.

## Imported material is proposal-only

Knowledge, imported documents, Slack messages, meeting transcripts, and call
transcripts are evidence sources, not preference authority. They may create
only inactive proposals with a required provenance source ID and
`untrusted_proposal` trust. Neither ingestion nor a connector/service identity
can activate a preference or change its scope. The currently implemented human
route requires a separately authorized direct human to activate the exact
immutable revision and produce audit evidence. The only authorized future
automatic seam is the separate governed-learning controller: it must activate
an exact immutable proposal through this canonical lifecycle under a versioned
automatic policy. Connectors, ingestion, workers, source text, and arbitrary
services still cannot activate directly.

This registry does not ingest source content and does not define connector or
source/fact schemas. The governed Company Brain write adapter can now
materialize an exact workspace-scoped Knowledge change proposal as one inactive
workspace preference. Exact replay converges by stable key plus Knowledge
proposal provenance; changed content or a pre-existing key from another source
fails closed. The resulting revision retains `knowledge_proposal` provenance
and `untrusted_proposal` trust. Its security-definer writer revalidates the exact
current attempt, execution generation, immutable causal human, and absence of a
live interruption, then records a content-free service actor instead of
borrowing `human_session`. The adapter cannot select organization or user scope,
activate, correct, change scope, or bypass the existing human lifecycle.
Its separate immutable workspace receipt preserves exact operation/input and
destination revision identities, so a retry does not depend on mutable current
status, active head, or scope after a later human lifecycle action.

## Deterministic descriptors and authorized full content

An applicable active revision exposes only a sanitized descriptor containing
stable identity, bounded title and description, scope, active version, exact
revision/hash, typed precedence/conflict and provenance metadata, expiry, and a
retrieval handle. Descriptor text strips controls, invisible formatting, line
breaks, and prompt-like delimiter characters into one deterministic plain line.
Full preference content is never embedded in a descriptor.

A descriptor also carries `activationAuthority` (`human_confirmed`,
`automatic`, or null), read from the governed-learning activation receipt that
activated the exact active revision. This is deliberately separate from
`provenance.trust`, which is the frozen creation-time fact and stays
`untrusted_proposal` for anything an agent proposed no matter who later
approved it. Null means no governed-learning receipt describes the current
activation - either the revision was activated through the ordinary registry
lifecycle, its activation was undone, or the descriptor predates the field.

Descriptor snapshots are deterministic and bounded to 64 entries and 16 KiB of
canonical UTF-8 JSON. Ordering is organization, workspace, user; precedence
rank descending within a tier; then stable key and preference ID by code-point
order. If either bound is reached, the snapshot records `truncated=true`.
The narrow snapshot function locks exact attempt authority, derives the
initiating human, complete descriptor array, hash, truncation flag, and
transaction timestamp, and validates an existing immutable race winner. The
caller cannot supply any of those canonical fields.

The retrieval handle binds the exact preference, immutable revision, and
content hash. Full-content retrieval succeeds only when the exact handle exists
in the exact attempt snapshot and the revision still matches all three values.
A later correction, deactivation, expiry, or scope change cannot rewrite that
snapshot or redirect its handle. Runtime reconstructs active state from the
immutable lifecycle ledger at the logical turn's acceptance timestamp, so a
turn queued before a later activation/deactivation retains its accepted
descriptor set. Recovery attempts copy the first immutable descriptor snapshot
for that same turn and initiating human, including its exact encoding, hash,
and truncation flag. Permanent Skill removal or a later descriptor-rendering
change must not rebuild that accepted receipt. Removed revision content remains
unavailable; snapshot replay never restores it or grants stale-attempt access.
A new human turn, continuation, or compaction gets a new boundary and the
then-current state.

## Runtime composition

The worker creates or replays the preference snapshot immediately after the
exact attempt claim, before credit admission, provider allocation, compaction,
or model work. The runtime renders descriptors only, ordered organization then
workspace then immutable initiating user, and interleaves them with charter and
policy in the precedence documented in
[`workspace-instruction-policies.md`](workspace-instruction-policies.md).
Descriptor count and canonical JSON remain bounded to 64 entries and 16 KiB;
the combined governance prompt has its own 131,072-byte fail-closed limit.

The same descriptor snapshot and retrieval handles are used by normal turns,
goal continuations, and compaction. The exact handle remains authorized only
for its session/turn/attempt/generation and initiating human. Automatic prompt
composition never retrieves or embeds the full preference body.

## API, MCP, and SDK boundaries

Human governance routes are below
`/v1/workspaces/:workspaceId/preferences`. List/get operations require
`workspace:read` and expose only organization, current-workspace, and current
personal rows. Proposal and lifecycle operations apply the scope authorization
rules above.
Derived active/expired predicates execute in the joined SQL query before
deterministic ordering and `LIMIT`, so bounded status pages cannot be emptied by
expired rows that sort earlier.

`/workspaces/:workspaceId/state` uses those same human governance routes for the
user-facing Skills surface. It lists active authorized records and permits a
direct human to create and activate an explicit Skill. The full proposal and
lifecycle API remains available for purpose-built governance clients, but is
not presented in the default Knowledge UI. Organization controls require
organization administration (owner or admin) on the matching account grant,
workspace controls require
`documents:manage`, and personal controls remain self-only.

The summary and full-content routes require exact attempt authority. The same
restriction applies to the first-party MCP tools
`preference_registry_summary` and `preference_registry_get`. They are registered
only when complete signed attempt metadata exists and are not registered on the
Codemode surface. `@opengeni/sdk` exposes the corresponding governance and
retrieval contracts without introducing a second content system. Browser
governance detail returns descriptor/revision/audit metadata but not stored full
content or an attempt retrieval handle. A correction therefore supplies a
complete replacement body. Agents retrieve full content only through
`preference_registry_summary` followed by `preference_registry_get` under the
exact accepted-attempt snapshot. Because correction immediately activates its
new immutable revision, the console requires the same explicit new-attempt
boundary confirmation used by other authority-changing lifecycle actions.

## Isolation and canonical implementation

All four tables carry account/workspace visibility keys, use ENABLE + FORCE RLS,
and are accessed through account/workspace/subject context wrappers. Ordinary
runtime DML is SELECT + INSERT for proposal heads and revisions and SELECT-only
for events and snapshots. Snapshot INSERT and head UPDATE/DELETE are available
only through their narrow security-definer functions. Database constraints,
scope-aware lifecycle-ledger foreign keys, lifecycle-cascading snapshot foreign
keys, and immutable-history triggers defend revision/hash, target, active-head,
snapshot, and audit integrity beneath the service layer.

Canonical implementation:

- `packages/contracts/src/preference-registry.ts`;
- `packages/db/src/preference-registry-schema.ts`;
- `packages/db/src/preference-registry.ts`;
- `apps/api/src/routes/preference-registry.ts`;
- `apps/api/src/mcp/server.ts`;
- `packages/sdk/src/preference-registry.ts`;
- `apps/web/src/routes/workspace-state-loader.ts`;
- `packages/runtime/src/workspace-governance.ts`;
- `apps/worker/src/activities/agent-turn/governance-model.ts`.
