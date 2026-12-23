# Workspace instruction policies

Workspace instruction policies provide a dedicated, auditable backend control
plane for versioned workspace charters and policies. They are intentionally
separate from `workspace_model_policies`: instruction governance does not choose
models, providers, tools, integrations, or Linear behavior.

The backend remains the sole charter/policy authority. Migration
`0157_session_policy_role_snapshots.sql` adds the runtime delivery layer: an
immutable session policy-role binding, accepted-turn policy snapshots, and
deterministic composition with the existing structured preference registry.
It does not create another policy, preference, memory, document, or skills
store.

## Targets and normalization

Each immutable revision addresses exactly one target:

- one workspace charter: `kind=charter`, `scope=global`, `roleKey=null`;
- one global workspace policy: `kind=policy`, `scope=global`, `roleKey=null`;
- a role policy: `kind=policy`, `scope=role`, with one normalized role key.

Role keys are identifiers, not display names. Contract ingress applies Unicode
NFKC normalization, trims the value, lowercases it, replaces whitespace runs
with `-`, and collapses repeated `-` characters. PostgreSQL accepts only the
already-normalized `[a-z0-9._-]` identifier form, up to 64 characters. A nullable
role key is valid only for global targets.

## Immutable revisions and provenance

Migration `0130_workspace_instruction_policies.sql` adds dedicated
`workspace_instruction_policy_*` storage:

- `workspace_instruction_policy_revisions` is append-only revision history;
- `workspace_instruction_policy_heads` is the mutable active-head projection;
- `workspace_instruction_policy_activation_events` is append-only audit history.

Migration `0168_workspace_instruction_policy_operation_receipts.sql` adds
immutable request fingerprints for natural-convergence replay. Migration
`0169_workspace_instruction_policy_onboarding_proposals.sql` adds immutable
onboarding evidence that references exactly one inactive authoritative revision.

Revision numbers come from one monotonic PostgreSQL sequence. The server computes
the SHA-256 hash of the exact UTF-8 content, and PostgreSQL independently checks
that the stored hash matches. A revision may identify a superseded revision only
inside the same workspace and exact target. Runtime writers receive only
`SELECT` and `INSERT` on revisions and activation events; PostgreSQL mutation
guards reject updates or deletes even through a privileged application path.

Every revision records its creator, creation time, optional superseded revision,
and one provenance source:

- `human`;
- `onboarding`;
- `knowledge_proposal`;
- `legacy_import`.

The optional provenance source identifier is evidence about where the content
came from. The legacy-import operation does not trust a caller-provided label: it
uses the fixed source `workspaces.agent_instructions`.

## Draft-only onboarding proposals

An onboarding proposal is evidence for one suggested charter, global policy, or
normalized role policy. It does not create another prompt, Memory, preference,
Documents, or knowledge authority. One transaction:

1. locks the workspace and checks the exact target's active-head baseline;
2. fences the operation ID against every instruction-policy mutation kind;
3. converges the natural `(source id, source version, target, baseline
   activation version)` identity;
4. creates a normal inactive instruction-policy revision with `onboarding`
   provenance and the immutable proposal UUID as its provenance source ID; and
5. appends the immutable proposal evidence with bounded source/version,
   confidence basis points, actor, baseline, request fingerprint, and timestamp.

The caller must supply both the expected current revision ID and activation
version (`null` and `0` only when the target has never had a head). An inactive
target retains a revision-free boundary with its latest positive activation
version in the additive deactivation ledger, which callers obtain from the
bounded `inactiveHeads` list projection.
A changed boundary returns
`WORKSPACE_INSTRUCTION_POLICY_ONBOARDING_PROPOSAL_STALE`. Reusing the same
source version for the same target with different content or confidence
returns `WORKSPACE_INSTRUCTION_POLICY_ONBOARDING_PROPOSAL_CONFLICT`.

A *different baseline* is deliberately not a conflict. One knowledge proposal
may own more than one inactive instruction-policy proposal, at most one per
baseline activation version. This exists for a single case: the head moved
after a human already confirmed a rule, and `remember_confirm` rebaselines onto
the current head rather than discarding their answer. The successor reuses the
exact immutable source facts, so the human's confirmation - which is bound to
the knowledge proposal ID, not the instruction-policy proposal - still
describes precisely what activates. Activation resolves the live head first and
selects the proposal bound to it; when no candidate matches, the stale boundary
is raised so the confirm path can rebaseline again.

Empty and oversized content use the typed `..._EMPTY` and `..._OVERSIZED`
responses. Exact operation replay returns the original proposal; changed input
under that operation ID returns `WORKSPACE_INSTRUCTION_POLICY_OPERATION_REUSED`.
The compare-and-set baseline is not part of that identity: it is staleness
detection at write time, so an ordinary turn-recovery replay of the same
operation ID stays idempotent even when the head moved underneath it.

The proposal table is append-only, uses `FORCE ROW LEVEL SECURITY`, and receives
only `SELECT`/`INSERT` runtime privileges. PostgreSQL validates that its linked
revision has the same tenant, target, actor, content fingerprint, and exact
`onboarding` provenance. Proposal creation never writes a head or activation
event, and there is intentionally no proposal activation endpoint.

## Knowledge-backed inactive proposals

The governed Company Brain write adapter reuses the same immutable proposal and
inactive-revision lifecycle for workspace-scoped Knowledge evidence. It requires
an exact `knowledge_change_proposals` row, exact supporting claim/evidence,
explicit target, and caller-supplied active-head revision/version baseline. Its
draft records `knowledge_proposal` provenance with the Knowledge proposal UUID
as source ID; the proposal source version is the exact content hash.

Because it inherits that lifecycle, it also inherits the per-baseline proposal
identity described above: one Knowledge proposal may own more than one inactive
instruction-policy proposal, at most one per baseline activation version, which
is what lets `remember_confirm` rebaseline a human's confirmation onto a head
that moved underneath it.

Migration `0255_company_brain_governed_write_proposals.sql` extends the existing
database validator to require that the Knowledge proposal has workspace scope,
the same workspace, `instruction_policy` target kind, exact normalized target
key, `proposed` status, and the same content hash as the inactive draft. The
original onboarding branch remains unchanged. This adapter has no API route and
cannot write a head or activation event; activation and rollback remain in the
existing authenticated human lifecycle.

## Activation, conflicts, and rollback

At most one head may exist for each charter, global policy, or normalized role
policy target. Partial unique indexes enforce those cardinalities. Head and event
triggers require the workspace, target, revision number, and content hash to
identify the exact immutable revision.

Activation and rollback are one transaction. The transaction locks the
workspace row before reading a head, which serializes both initial activation
when no head exists and later changes. The caller supplies the revision it
expects to be current (`null` for a first activation). A stale expectation
returns the typed `WORKSPACE_INSTRUCTION_POLICY_CONFLICT` response with the
current head; it never silently overwrites another activation.

Each successful change advances the target's activation version and atomically
writes the head plus an immutable event containing:

- activation or rollback type;
- actor subject and bounded reason;
- old revision id, number, and content hash, when a head existed;
- new revision id, number, and content hash;
- activation version and timestamp.

Migration `0269_governed_learning_activation_controller.sql` adds one narrow
service-only compensation operation for an instruction policy activated from a
final governed-learning `automatic` receipt. It cannot be called as the generic
human lifecycle and does not change human activation or rollback. Exact undo is
CAS-fenced to the controller's still-current activation. When that activation
replaced no prior head, the operation removes only that exact active head and
appends a durable monotonic `automatic_deactivate` boundary in an additive
history whose shape does not weaken the legacy activation-event contract.
Canonical accepted-turn reconstruction
treats that later boundary as no active policy; the automatic activation remains
in history and no evidence is deleted. A later human or automatic activation
must CAS against the inactive boundary and continues the target's monotonic
version sequence.

The cutover remains rolling-compatible: the legacy head table keeps its
non-null shape and contains no row while a target is inactive, so old readers
cannot surface a tombstone as active. A pre-0269 writer that omits the activation
version still computes version 1 for that absent row, which conflicts with the
target's immutable historical version-1 activation event and rolls back before
it can recreate a head. New writers read the additive boundary and continue at
the exact next version.

Rollback never mutates history. Its target must be a revision that was previously
active for the same target, and rollback creates a new activation event and a new
head version.

### Clearing a policy

A target is cleared by activating an empty revision. Only a human draft may be
empty, and a human draft with blank content stores exactly `''`. Migration
`1085_workspace_instruction_policy_clear.sql` relaxes the revision content check
to "exactly empty, or not only spaces" (the old `btrim` rule; text of only
newlines or tabs was and stays storable through agent edits), and
`1086_validate_workspace_instruction_policy_content.sql` validates it. Response
schemas accept any stored content. The clear then uses the ordinary activation: it is CAS-fenced,
records the actor and reason, advances the activation version, and stays in
history, so rollback can restore any earlier version.

Company Brain packages leave empty revisions out: a clear is not guidance.

An active empty revision means no policy. Accepted-turn snapshots leave it out,
so that target composes nothing, exactly as when it has no head. The agent
instruction tools read it as no text: an append saves only the new rule and an
exact edit has nothing to match. Clearing deliberately does not remove the
head. Head removal stays limited to the governed-learning compensation above,
so no new privileged routine is needed.

When every charter and policy for the workspace is empty, a stored legacy
`workspaces.agent_instructions` override applies again, as before any policy
was activated. Knowledge > Instructions therefore also clears that override
when it saves empty text.

## HTTP and SDK surface

The API and `OpenGeniClient` expose:

- list revision history, active heads, bounded per-target inactive boundaries,
  legacy activation events, and additive deactivation events;
- get one revision;
- create a draft;
- import the stored legacy override as a draft;
- diff two revisions of the same target;
- activate a revision;
- roll back to a previously active revision.

They also expose list/create onboarding proposals below
`/v1/workspaces/:workspaceId/instruction-policies/onboarding-proposals`. Listing
requires `workspace:read`; creating an inactive proposal requires the same
access as editing (below).

The routes live below
`/v1/workspaces/:workspaceId/instruction-policies`. List, get, and diff require
`workspace:read`. Draft creation, legacy import, activation, and rollback are
open to everyone who may start chats in the workspace (`sessions:create`), like
shared Skills and Knowledge: workspace admins, the owner of a Personal workspace,
and Members. A Member must act as themselves: signed in to the app, or through
their own chat, connected agent or personal API key within what they allowed
(those act as the Member). An agent's own token, organization and workspace
API keys without settings access, services and people from another product
are refused (`requireWorkspaceContributorGrant` in
`packages/core/src/access/index.ts`); agents change instructions only through
agent learning below. Reviewing the agent's proposed instruction changes
(`/v1/workspaces/:workspaceId/agent-learning/instructions/*`) needs the same
access. The workspace's learning settings (Off, Review first, Automatic) stay
with workspace admins and the Personal owner.

The agent-facing `instruction_policy_save` surface is deliberately an edit
contract rather than a complete-document save. The agent must read the active
content and exact baseline before every change, then choose one mode:

- `append` is the normal mode for a new rule. It preserves the active content
  byte-for-byte and inserts only the blank-line separator needed before the new
  text;
- `edit` replaces one exact `oldText` occurrence with `newText`, which may be
  empty for a removal. A missing, repeated, or complete-document anchor fails
  closed.

Agents cannot replace the complete instruction. An authorized human can use the
manual workspace editor when a whole-policy rewrite is genuinely intended.
Every agent mode retains the active-head revision and activation-version
compare-and-set. A stale baseline, invalid edit shape, ambiguous or whole-policy
anchor, or result outside the agent-authored destination budget creates no
revision. During a rolling deployment, an older application request without
`editMode` is accepted only when its proposed content preserves the complete
active instruction byte-for-byte. Unsafe older pending revisions and explicit
replacement revisions cannot be activated after the preservation guard is
installed.

## Session role binding and accepted-turn snapshots

`CreateSessionRequest.policyRole` binds one normalized policy role to the
session. The value is immutable after creation and is deliberately separate
from human workspace membership roles and hierarchical-memory role selectors.
When the binding is absent, runtime keeps the compatibility fallback to a
normalized `session.metadata.role`. An invalid present fallback fails closed to
no role policy; metadata such as `membershipRole` is never consulted.

Each accepted logical turn has one immutable `created_at` boundary. Every exact
execution attempt for that turn installs or replays one
`workspace_instruction_policy_snapshots` row containing at most:

1. the active workspace charter;
2. the active global policy;
3. the active policy matching the session policy role.

The snapshot is reconstructed from immutable activation events at the accepted
turn boundary and records exact revision IDs, hashes, activation versions,
activation timestamps, bounded provenance, role source, canonical ordering,
and one aggregate hash. A policy activated after a turn was queued cannot move
that turn; a recovery attempt for the same logical turn resolves the same
accepted state. A newly accepted human turn, goal continuation, system turn, or
compaction receives the then-current state.

Snapshots use `FORCE ROW LEVEL SECURITY`, ownership-parent foreign keys that
cascade only with account/workspace/session/turn/attempt lifecycle deletion,
immutable-history triggers, and SELECT-only application table privileges. One
target-schema-local security-definer function validates the exact active
session/turn/attempt/generation and is the only runtime insert path.

## Runtime composition and precedence

For an exact attempt, the worker combines the policy snapshot and the existing
preference-registry descriptor snapshot. Automatic model context follows this
order after the non-bypassable platform CORE:

1. organization instructions (see [Organization instructions](#organization-instructions));
2. organization preference descriptors;
3. workspace charter;
4. workspace global policy;
5. workspace preference descriptors;
6. immutable initiating-user preference descriptors;
7. matching session role policy;
8. durable session instructions;
9. selected skills and repository/tool substrate;
10. bounded retrieved memory/knowledge.

Per-message `modelContext` is outside this authority block. It enters only as ordinary chronological user-role content attached to its accepted message and cannot modify governance or the persistent instruction prefix.

The organization identity (company profile, [`company-profile.md`](company-profile.md))
is retired and never rendered. The workspace agent identity
(`settings.sessionAgentDefaults.identity`) is retired too: new chats take no
identity from the workspace, and migration 1742 moved each workspace's identity
text into its global workspace instructions as a new activated revision
(provenance `legacy_import`, actor
`service:migration:retire-workspace-agent-identity`). The setting is still
accepted by the API and ignored. A distinct agent gets its own identity through
Agents or a session's `agent.identity`.

Preference entries are sanitized descriptors only. Full content remains behind
the exact attempt's authorized retrieval handle. Documents, imports, Slack
messages, transcripts, connectors, knowledge results, RAG evidence, and memory
proposals are not prompt-policy authorities and never enter this block unless an
authorized activation first creates an immutable policy or preference revision.

The complete governance block is deterministic and fails closed above 131,072
UTF-8 bytes, plus the organization instructions section when one is present
(it has its own allowance; see [Organization instructions](#organization-instructions)). Evidence includes snapshot IDs/hashes, revision IDs/hashes,
ordering, role source, descriptor counts, truncation, provenance, and retrieval
handles without copying private full preference content.

## Organization instructions

An organization can set one instruction text that every agent in every
workspace of the organization follows (Organization settings > General >
Instructions).

**What goes where.** Keep organization instructions to short rules that apply
to every agent in the organization, such as "Never commit secrets" or "Every
pull request needs a passing security scan". Put long guidance (procedures,
checklists, style guides) in an organization Skill, which agents load only when
it is relevant, and put rules for one workspace in that workspace's
instructions. Every turn carries the whole organization text, so each byte
there costs every turn in every workspace.

**Precedence.** Organization instructions come first and take precedence over
the workspace's charter, global policy and role policy, which in turn take
precedence over session instructions and Skills. CORE stays above all of them
and cannot be overridden. A workspace can add to the organization's rules or be
stricter; where they conflict, the organization's rule wins.

Migration `2077_organization_instruction_policy.sql` stores it:

- `organization_instruction_policy_revisions` holds every saved text as an
  immutable revision (number, SHA-256, author, optional reason). Text is at
  most 32,768 UTF-8 bytes; blank text is stored as `''` and clears the
  instructions without deleting history.
- `organization_instruction_policy_heads` names the active revision with a
  monotonic `activation_version`; `organization_instruction_policy_activation_events`
  records every activation and rollback append-only.
- `organization_instruction_policy_snapshots` records, per exact turn attempt,
  which revision that attempt composed.

All four tables are FORCE RLS. Revisions, heads and events are readable in the
organization's scope (`account_read`); snapshots are scoped to the workspace and
also carry the session-visibility restriction. The runtime role may insert and
read revisions, events and snapshots and may update only the head; an
immutability trigger refuses every update or delete of history except the
cascade from deleting the organization or the chat.

**Authority.** Only an organization owner or admin signed in as themselves, or
a credential holding `account:admin` for the organization, reads or changes
the text. Every write takes the organization-membership advisory fence shared,
sets the administration subject and checks it
(`assertOrganizationAdministrationAuthority`, SQLSTATE 42501 otherwise). The
tables enforce it again on every row: the insert and update policies on
revisions, activation events and the head admit a row only when
`opengeni_private.subscription_organization_admin` recognizes the
transaction's subject as an active owner or admin (or as holding the request's
proven `account:admin` capability) and the row names that same subject as its
author. A member, an outsider, a service subject, an agent turn's worker or
another organization's admin is therefore refused by PostgreSQL even on a
direct write, not only by the route. Agents never change it: the
write routes refuse an agent acting as a person and an agent turn's own
credential, and there is no agent tool for it. Writes are compare-and-swap on
`expectedActivationVersion`; a stale version answers 409 with the current
state.

**Placement.** The text is the first section of the governance developer item,
after the non-bypassable CORE prompt and before organization preference
descriptors and the workspace's own charter and policies. Its header tells the
agent it is set by the organization's owners and admins for every workspace and
takes precedence over the workspace sections. It has its own allowance on top
of the 131,072-byte composed governance limit (the limit grows by the rendered
organization section), so an organization save never pushes a workspace that
fits today over the limit; the limit still fails closed, and its error names
the organization allowance. With no text (or cleared text) the governance item
is byte-identical to one without the feature.

**Freezing.** The worker asks for one snapshot per exact attempt, alongside the
workspace policy and company-profile snapshots. A trigger on insert locks the
workspace, chat, turn and attempt rows with the workspace snapshot routine's
fence (`FOR KEY SHARE` of the workspace, `FOR SHARE` of the chat and turn,
`FOR UPDATE` of the attempt) until the inserting transaction ends, so an
attempt cannot be replaced while its snapshot is uncommitted. It then verifies
the exact live attempt (stale or replaced attempts are refused) and resolves it
from the organization's active head, the same way as workspace governance: a replacement attempt of a logical turn copies
the earlier attempt's snapshot, unless that attempt only waited for capacity, in
which case it resolves the then-current activation. A new turn, goal
continuation, child or compaction sees the text active when it first runs.
Because the governance item is appended as a developer history item, a change
reaches a running chat as a new item before its next turn and never rewrites the
prompt already sent.

**API.** `GET` and `PUT /v1/organizations/:organizationId/instruction-policy`,
`GET .../instruction-policy/revisions/:revisionId` and
`POST .../instruction-policy/rollback` (rollback activates an earlier revision
as a new activation). The SDK exposes `getOrganizationInstructionPolicy`,
`getOrganizationInstructionPolicyRevision`, `saveOrganizationInstructionPolicy`
and `rollbackOrganizationInstructionPolicy`. The read answers `changesEnabled`
so the console can tell whether this deployment accepts changes yet.

**Rollout.** Turn workers from before organization instructions never compose
them. Saves and rollbacks therefore answer 409
`ORGANIZATION_INSTRUCTIONS_NOT_ENABLED` until an operator sets
`OPENGENI_ORGANIZATION_INSTRUCTIONS_ENABLED=true` (default false; reading
stays available). Turn it on only once every turn worker, and every image a
rollback could restore, runs a release that composes organization
instructions. Turning it off again stops new changes; text already saved keeps
applying.

Canonical implementation: `packages/contracts/src/organization-instruction-policies.ts`,
`packages/db/src/organization-instruction-policies.ts`,
`apps/api/src/routes/organization-instruction-policy.ts`,
`apps/web/src/components/organization/organization-instructions.tsx`, and the
composition in `packages/runtime/src/workspace-governance.ts`.

## Personal instructions

Each person has one short instruction text per workspace (Knowledge >
Instructions > Personal; not shown in a Personal workspace, whose workspace
instructions are already the person's own). It lives in
`personal_instruction_revisions` and `personal_instruction_heads`, whose FORCE
RLS policy also requires `subject_id = current_subject_id()`: only that person
reads or writes it, and no workspace-wide or admin read can. The HTTP routes
under `/v1/workspaces/:id/personal-instructions` always act on the caller's own
subject; none names another person.

The worker reads the text of the person the turn works for (the turn's
initiating human, which worker chats inherit from the chat that started them;
the agent's tools resolve the same person) and sends it in its own
`<opengeni_personal_instructions>` developer item, after the governance item,
appended before the first turn that sees a new value (an edit, or another
person starting a turn in a shared chat). The item says the text has the
authority of that person's own requests and that a workspace rule wins on
conflict, which the agent then says. Personal text cannot open or close an
Opengeni context block (`<opengeni_` is escaped). It is bounded by its own
8,000 characters. Once the person was removed from the workspace, suspended or
revoked, a turn that still names them reads no text, as if they had none, and
the agent's tools refuse to read or change it; the saved text itself is kept.

They are preferences, not secrets: in a chat others can open, they can read
the text there like the rest of the chat's context. When another member starts
a turn in a shared chat, that member's own personal instructions apply.

The agent changes it with `instruction_policy_get`/`instruction_policy_save`
and target `"personal"`, under the Instructions learning mode: Automatic
applies the change and the chat shows an Undo card, Review first saves a
pending suggestion with Apply and Dismiss (on the card and on the Personal
tab; a suggestion made against text that changed since is shown as
superseded), Off saves nothing and is reported as not saved, never turned into
a Skill. The HTTP write routes need `sessions:create` and refuse agent tokens,
so agents change the text only through those tools. Undo restores the
replaced text as a new revision while the change is still current. Existing
personal preference Skills are not moved; a person can ask the agent to move
one.

## Running chats keep their prompt

Provider prompt caching keys on the exact bytes a chat already sent, so no
instruction change rewrites a running chat's system prompt or earlier history:

- governance (policies, learning settings), personal instructions, the Skill
  index, the filesystem layout and agent-revision instruction edits reach a
  running chat as developer history items appended before the next turn; the
  newest item of each kind replaces older ones, and compaction keeps only it;
- the earlier-settings workspace instructions (and, for a chat that started
  before its retirement, the workspace agent identity), which the system prompt
  is built from, are pinned per chat on its first turn
  (`sessions.prompt_workspace_persona`); an edit made later, or the identity's
  retirement, reaches the chat as a note in its governance item, and new chats
  use the new text.

`apps/worker/test/instruction-updates-prefix-postgres.test.ts` proves that the
system prompt, tools and earlier input stay byte-identical across these
updates. Turning a learning mode Off still narrows the tool list, a setting
change rather than an instruction.

## Agent-authored budgets and style

An active policy revision is composed verbatim into the prompt of every session
it applies to, for as long as it stays active. A global charter or global policy
applies to every session in the workspace; a role policy applies to every session
bound to that role. At most three entries compose at once (charter, global
policy, matching role policy). Agent and human instruction writes share the
same storage limit. This lets localized edits preserve existing long policies
without forcing a rewrite. Concise new rules remain the authoring guidance;
the separate 131,072-byte prompt-composition bound is unchanged.

| Author | Surface | Limit |
| --- | --- | --- |
| Agent | `instruction_policy_save` supplied text and resulting instruction; legacy `remember`/proposal/promotion paths | `WORKSPACE_INSTRUCTION_POLICY_CONTENT_MAX_CHARS` (262,144; agent compatibility export aliases it) |
| Agent | `remember` lane `preference`, `preference_propose`, `task_note_promote_preference` | `AGENT_AUTHORED_PREFERENCE_CONTENT_MAX_CHARS` (1,200) |
| Human | Workspace State editor, HTTP/SDK policy routes | `WORKSPACE_INSTRUCTION_POLICY_CONTENT_MAX_CHARS` (262,144) |

The constants and the actionable rejection messages live in
[`packages/contracts/src/agent-authored-durable-text.ts`](../packages/contracts/src/agent-authored-durable-text.ts).
The direct proposal surfaces are bounded by the request contracts. Native
instruction edits bound each supplied text and the complete result, so an append
cannot grow the stored instruction past the common limit and no path truncates
content. Rolling migration `0584_agent_instruction_size_parity.sql` updates the
database check without changing exact edits, authorization, review, CAS,
operation identity or the activation-preservation fence. Old applications may
still enforce 600 characters until their binaries are upgraded. Task-note
promotion is bounded in
[`packages/db/src/company-brain-governed-writes.ts`](../packages/db/src/company-brain-governed-writes.ts)
instead, because there the content is the note rather than a request field: a
note is bounded only by `TASK_NOTE_TEXT_MAX_BYTES` and promotion lands in exactly
the same destination materialization as a direct proposal, so without a check
there the note would be a way around the cap. The promotion is rejected rather
than truncated, before any evidence, claim, or proposal row is written; the note
bytes stay exact evidence, and a convergent replay of a promotion that was
already accepted is not re-checked.

The human limit is deliberately unchanged: somebody editing a charter in the UI
is making a deliberate, visible choice, and lowering their limit would reject
text they had already typed. Existing stored revisions are never rewritten, and a
legacy import stays byte-identical; only new agent writes are bounded.

The style rule the tool descriptions state, and the one to keep in prose and
prompts consistent with:

- write one imperative rule in 1-3 sentences;
- no numbered procedure, no examples, no rationale essay, no restating of
  platform defaults;
- prefer several small rules over one long one, each a separate revision;
- keep procedure in a Document or Skill and have the rule reference it.

A Skill is bounded for a different reason, and the wording matters because
the naive one is wrong: shortening a preference's content does **not** shrink any
prompt. Only its short title and description descriptors are composed; the full
content stays behind the exact attempt's retrieval handle. Its length is
therefore retrieval cost rather than standing prompt cost, which is why it gets
more room than a rule rather than less. A Skill should state one trigger and
outcome and include only necessary prerequisites, executable steps, verification,
and important failure handling; background, repetition, generic advice, and
decorative examples are omitted, and unrelated workflows are split. The Knowledge lane keeps the wider
`REMEMBER_CONTENT_MAX_CHARS` (4,000) ceiling because it is retrieval evidence and
never joins the always-composed prefix.

The `remember` confirmation card names the cost before a human agrees to it: its
question label carries the character count and where that text lands. See
[`company-brain-write-routing.md`](company-brain-write-routing.md).

## Legacy compatibility and inactive workspaces

Migration `0130_workspace_instruction_policies.sql` performs no backfill.
Creating or importing a draft does not create an active head.

When an exact attempt has no active policy revision and no active preference
descriptor, structured governance does not participate in prompt composition.
Existing runtime behavior is therefore preserved byte-for-byte:

- a stored `workspaces.agent_instructions` override remains the workspace
  instruction source;
- a workspace without that override continues to use the deployment/default
  persona template behavior;
- no default template is copied into revision storage.

If preference descriptors are active but no charter/policy is active, the
legacy workspace/deployment persona remains the instruction template and the
descriptor block is appended after CORE. Once any charter or policy is active,
the structured policy authority replaces the legacy workspace
`agent_instructions` override for that attempt; the deployment persona still
supplies the generic runtime substrate beneath CORE.

Legacy import reads only the stored `agent_instructions` value and creates one
inactive global charter draft with `legacy_import` provenance. It never imports
or materializes a deployment default, never activates the draft, and never
rewrites the legacy field.

## Isolation and deliberate non-goals

All instruction-policy tables carry account/workspace keys, `FORCE ROW LEVEL
SECURITY`, and the canonical `workspace_isolation` policy. The application role
can mutate only heads; revision, activation, receipt, snapshot, and onboarding
proposal evidence is immutable or append-only according to its exact privilege
class.

This slice deliberately does not implement:

- automatic proposal ingestion or source connectors;
- workspace memory or knowledge ingestion;
- model, tool, integration, or Linear enforcement;
- proposal review/approval state or proposal-specific activation authority;
- broader Workspace State source inventory, export, or governance authoring
  workflows beyond the existing policy backend.

Canonical implementation: `packages/contracts/src/workspace-instruction-policies.ts`,
`packages/db/src/workspace-instruction-policies-schema.ts`,
`packages/db/src/workspace-instruction-policies.ts`,
`apps/api/src/routes/workspace-instruction-policies.ts`, and
`packages/sdk/src/workspace-instruction-policies.ts`, with the bounded
composer in `apps/web/src/routes/workspace-state.tsx`, plus runtime composition in
`packages/runtime/src/workspace-governance.ts` and
`apps/worker/src/activities/agent-turn/governance-model.ts`.
