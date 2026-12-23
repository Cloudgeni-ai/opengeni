# Turn startup: tools, Skills and the sandbox

What an attempt prepares before the first model request, and how it reaches or skips a sandbox. Part of the [run lifecycle](../run-lifecycle.md).

## Tool and metadata preparation

Fresh progressive-disclosure attempts complete only session-marked eager MCP
connection and schema admission before inference, plus the first-party
`opengeni` server when it can list an authorized harness control tool (goal
lifecycle, `command_read`, `command_wait`, `wait_for_input`; only those exact
schemas become first-request visible). All other non-eager MCPs, strict or
optional, connect/list concurrently with the first provider request. A plain
terminal model response does not join that background work. Configured agents
decide router visibility from authorized pending server identities without
joining preparation. Once exposed, that router stays in the request tool prefix
even if background discovery returns no tools; an already-settled empty catalog
does not introduce a router. Preparation-independent
tools such as `skill_read` execute without joining it. Other local
function calls join the one exact preparation promise before Runner can
dispatch it, including always-visible base tools such as `exec_command` and
`write_stdin`; their stable first-request schemas remain eager, but their
execution does not bypass catalog persistence. An in-process model-tool server
is never bound to a provisional local-only catalog: its first invocation waits
for and uses the final environment containing every admitted local and MCP
definition, which is the same environment exposed to Codemode. Search
disclosure, deferred
invocation, Codemode activation, catalog persistence, and cleanup join that same
promise, so no partial catalog grants authority. An exact preparation failure is
therefore observed at the first tool-call boundary and the tool body never runs.
Approval/human-interaction resumes and editable-artifact turns retain the fully
prepared catalog path because their continuation depends on exact prior tool or
catalog identity.

Startup metadata reads overlap only within independent pairs. When Skills are
enabled, video policy and Skill descriptors load after native-link authorization;
disabled Skills skip those reads and bundled Skill files. An empty bundled Skill
selection reads no packaged files. Before agent construction, per-attempt recovery
instructions and the live video-policy read still run unconditionally. Each
required pair finishes before downstream catalog writes and each reader retains
its own RLS scope. Required-read failures prevent downstream preparation without
bypassing execution fences.

Two more reads of tool-context preparation start with that metadata, after
native-link authorization, instead of each waiting for the step before it: the
agents whose Can use rules apply to the chat, and whether the chat's history
holds a tool-search router. Neither reads anything the steps in between write.
The metadata join waits for both, so neither outlives a failed preparation. Each
is used, and its failure raised, where it was read before: the agent chain after
the title operation, and the router fact before the session's first-request
tools revision is recorded. An earlier step's failure therefore still wins, and
the events, their order and the prepared tools are unchanged.

The initiating human used for attribution is not started early. It is read under
the turn's cancellation wait, after the `tools` phase starts and before any tool
is prepared. Started with the metadata it could hold a pool connection that a
joined read is waiting for, and the join cannot be cancelled, so Stop would wait
behind it.

An explicitly empty effective first-party permission ceiling is zero delegated
authority. Before eager/deferred preparation, runtime omits only remote
Opengeni-delegated MCP matches; it neither signs an empty token nor pads the
grant. Empty broad tool selection is silent; requested first-party tools and
dedicated `files`/`docs` stay unavailable with the existing `insufficient_scope`
advisory. External-host, local-registration, connection-backed and
already-authorized native paths retain their independent authorization.

## Skills, credentials and materialization

Session creation persists skill selection but never starts a sandbox. At turn
execution, bundled, curated, and inline session Skills use the shared
descriptor index and eager sandbox-free `skill_read`. Only an explicit
`skill_checkout` copies a selected Skill directory to the filesystem. The default
catalog includes `builtin:opengeni-client`, generated from the repository client
guide; an ordinary session can read it and its references without installing a
Skill, attaching a repository, or provisioning compute. Explicit host bundle
selections still narrow this catalog, including `[]` to exclude all defaults.
The worker discovers configured Skill descriptors during turn preparation, but
freezes the rendered catalog once per logical turn using an attempt-fenced history
receipt. The first catalog and subsequent changed catalogs are persisted developer
messages before accepted input; unchanged catalogs add no message. Earlier catalogs
remain byte-identical, and retries reuse their turn's receipt even if descriptors
changed meanwhile. The worker excludes this catalog from Agent.instructions.
Both compaction strategies restore only the latest configured catalog before retained
messages and the summary; receipts may reference inactive audit rows after compaction.
Empty catalogs explicitly report that no configured Skills are available. Provider
projection preserves developer messages for Responses and maps them to system
messages for Chat Completions without mutating canonical history. These descriptors
never grant authority. Contribution telemetry uses the frozen rendered catalog.
Existing sessions experience one instruction-prefix transition when this activates.
Standalone runtime callers retain their instruction-catalog behavior unless they
explicitly provide a durable catalog through skillCatalogInHistory.
Workspace-managed Skill reads return current authorized content, so a read can
observe a saved revision newer than its initial descriptor. Bundled/session Skill
reads use the selected attempt's artifacts. Read outputs enter ordinary tool-call
history. A repeated default `SKILL.md` read by the model returns a short
`alreadyInContext` receipt with the current revision identity instead of the text
when an active, call-paired `skill_read` result in this session already holds the
same identity and exact text. The check judges each result as the current model
receives it, after this turn's tool-output bound, so a result truncated when stored,
truncated by a lower bound of the current model, or stored as a view never counts. Compaction
marks those rows inactive, so the next read after compaction returns full text. The
lookup only saves tokens: when it fails, the read returns full text.
Explicit `paths` (the fresh-copy request, including `["SKILL.md"]`), `listFiles`,
and Codemode callers always receive content. The check reads only the acting
session's active history and leaves the tool schema, instructions, and Skill index
unchanged, so it does not move the cached prompt prefix.
An identifier that resolves to no configured Skill fails with the available
Skills listed by id and name only, the same set the index and `skill_search`
show. Entries resembling the requested identifier come first, the list stops at
25 entries or 4 KiB with a count that points to `skill_search`, and the requested
identifier is not echoed. `skill_checkout` resolves through the same reader and
fails the same way before starting a sandbox.
Every `skill_read` increments `opengeni_skill_reads_total{source, skill, kind, caller}`.
`source` is `builtin`, `session`, `workspace`, `organization`, `personal`, or
`unknown` for a read refused before a Skill resolved; `skill` is the built-in id,
or `custom` for every other Skill, so tenant ids, names, and requested identifiers
never become labels; `kind` is `full` (default SKILL.md read), `already_in_context`,
`files` (explicit paths), `list`, or `refused` (the read returned an error instead
of Skill text); `caller` is `model` or `codemode`. A successful model read also
carries a content-free `SkillUse` fact under MCP `_meta["opengeni/skillUse"]`:
the resolved id and source, a ledger `revisionId` or, for a built-in or session
artifact, the whole-artifact `contentSha256`, the kind, the UTF-8 `bytes` of the
text returned, `inIndex` (listed in this turn's frozen, model-visible Skill
index), and `searchedThisTurn` (returned by `skill_search` earlier in the same
attempt). The model output is the text part alone, so `_meta` never reaches the
model or model history; only the `agent.toolCall.output` event projection keeps
it. It holds no Skill text, user text, or Skill title; a read too large to show
whole keeps it beside the stored-result receipt. Codemode results never carry
it. The writer's `SkillUse` schema is closed; `skillUseFromToolOutput` reads a
stored event and drops fields a newer worker added instead of the whole fact.
The default `skill_read` (no `paths`) also returns a bounded `scripts` index:
each runnable file's path and first usage line (a shebang or script extension, or
any file under `scripts/` or `bin/` that is not a document or data file such as
JSON or YAML; at most 32 entries and 4 KiB,
with `scriptsOmitted` for the rest), so the agent sees the commands without a
checkout. Explicit `paths`, `listFiles`, and the tool schema are unchanged.
`skill_checkout` writes the selected files through one Channel-A
`fsWriteFiles` batch: normally one sandbox command, so one workspace mutation
admission and one `fs.changed` event, instead of several commands per file. It
never overwrites. A file already holding the same bytes is kept and reported
`unchanged`; any other existing entry, a symbolic link on the directory path, or
a path resolving outside the workspace fails before anything is written. A
request too large for one command (about 88 KiB of encoded content) runs
read-only checks first, then writes only missing files in batches, and reports a
later-batch failure as a partial mutation; repeating the same checkout finishes
it. A path whose directory chain alone cannot fit one check command is refused
as invalid rather than skipped. Optional `paths` copies exactly those files, for example one script to run.
Only a complete checkout that created its directory returns `revisionId` and
`scopeVersion` as a `skill_publish` base; any other result says
`publishable: false`, because a reused directory may hold files outside the
revision. Each call records `opengeni_skill_checkouts_total{outcome, selection}`,
`opengeni_skill_checkout_duration_seconds{phase, outcome}` (`resolve`,
`sandbox`, `write`, `total`; lazy box start falls in `sandbox` when checkout is
the turn's first sandbox use) and `opengeni_skill_checkout_files_total{result}`.
If repository resources are attached, ordinary repository setup first makes
their existing checkout available; runtime then indexes canonical
`.agents/skills` and compatible `.claude/skills` directories through the bound
sandbox session before the first model call. This performs no second clone,
copy, or manifest materialization. With no repository resource, that workspace
discovery capability is absent and cannot force provisioning. Repository descriptors
carry an exact `repository:` identifier and `repository_skill_read` reader; that
sandbox capability reads current files in place, including referenced text and
bounded file inventories. Configured `skill_read` stays sandbox-free and does
not resolve repository names. Identifiers cannot silently switch between these
sources, even when names match. Repository metadata uses the same YAML parser as
portable Skills, retaining multiline description text in the JSON descriptor.
When that strict parse fails, `parseLenientSkillFrontmatter`
(`packages/contracts/src/skill-metadata.ts`) recovers the top-level `name` and
`description` lines of common hand-written headers (an unquoted `: ` in a
description, tab indentation, unindented continuation lines, values starting
with a YAML indicator) and logs the bounded parser code plus key names, never
values. It never invents a name: a header without exactly one usable `name:`
line (an unquoted `null`, boolean or number is not a name, and stray
unindented text is never borrowed) is still skipped, and the "Skipped
repository skills" notice carries a `reason` for every omitted entry. Managed
and inline Skill admission stay strict.
Discovery, inventories, and reading accept ordinary files and directories;
symlink Skill entrypoints are excluded because portable filesystem APIs cannot
prove target containment. The repository index is discovered by the sandbox-SDK
capability, but the system prompt only carries a stable "Repository skills"
notice built from the search-path folders. The rendered index (a listing, an
empty, unreachable or degraded notice) is a durable developer history item on
its own session context channel (`ensureSessionRepositorySkills`,
`packages/contracts/src/repository-skills-context.ts`): the worker writes it
only when it differs from the latest item, freezes it per turn for retries, and
inserts it before the turn's first active history item. When a run stores a new
item, its model requests replace the run's durable history prefix with the same
rows re-projected with that item (`historyWithRepositorySkills`), so this turn's
requests and later turns' loaded history share one byte-identical prefix; a
mid-run rewrite of the input skips this. Deferred runs discover nothing up front:
they publish null, which freezes the turn on the earlier item so a later
attempt of the same turn cannot add one between its requests. A Skill added mid-chat, an unreachable
workspace or a deferred turn therefore never changes the system prompt, which
Claude binds signed thinking to and both providers cache. The index is fixed for
the bound capability; reads observe live edits or report missing files, and
rebinding refreshes discovery.
When discovery meets a typed unreachable workspace (a Connected Machine
`agentOffline` or control-timeout `SelfhostedControlError`), the bound
capability memoizes an explicitly unavailable, empty index and contributes a
short notice instead of failing instruction preparation; the next run rebinds
and discovers again. On every backend, including Modal, a failure that proves
the workspace answered but one search path or skill folder could not be used
(typed permission or not-a-directory errors, errno codes from a filesystem
call, a machine's consent, OS, run-as or payload refusal) skips only that entry,
listed with its `reason` under "Skipped repository skills"; other skills stay
indexed. A symlinked search path the confined file API refuses is skipped the
same way, like a symlinked skill entrypoint; it is left out of the notice only
when a sibling search path under the same root has skill folders (the usual
`.claude/skills -> ../.agents/skills`). Discovery bounds, no filesystem API, or an unusable folder
while comparing duplicate skills degrade the whole index to a short notice. Cancellation, fences, route and lease
transitions, a vanished sandbox (including Modal's bare `NotFoundError`), Channel
A's `ChannelAUnavailableError`, Connected Machine draining, replaced
connections and stream errors (`transport`), protocol and unspecified control
errors (`control_error`), Modal's untyped
`SandboxFilesystemError` (lost gRPC status or a killed filesystem helper),
transport loss and unrecognized errors still fail instruction preparation so
the turn's existing recovery sees them before the model runs
(`classifyRepositorySkillDiscoveryFailure` in
`packages/runtime/src/workspace-skills.ts`). Every failed discovery records
`opengeni_repository_skill_discovery_failures_total{backend, error_class, handling}`
and a content-free `Repository skill discovery failed` log line. In
`opengeni_sandbox_setup_operation_duration_seconds`, a read-only probe's
definite path miss (an absent `.agents/skills`) is `outcome="not_found"`, not
`failed`.

Host-owned rotating sandbox run credentials split resolution from sandbox
materialization when lazy provisioning is enabled. The worker binds and resolves
the exact accepted turn, attempt, shared sandbox group, initiator, and effective
backend once before model preparation so partial `auth_needed` state is available
as bounded model context and reconnect UI. Only the first actual sandbox
operation enters the existing single-flight provisioner, writes that exact
resolved material to the lease before the waiting operation, and starts renewal.
A model-only turn therefore owns no credential write, renewal, lease, box, or
exact-generation cleanup work. Signed file resources are eager only on the exact
turn that attached them; historical attachment ids do not cause sandbox work.
Active model-history images are independently read from object storage. This-turn generated-video files may still copy onto the
box before dispatch; a copy miss is deferred like generated images (the
durable File remains) and does not fail the turn.

Modal materialization verification uses a fixed read-only provider probe inside
the original routed operation and capture gate. It starts once and advances its
own ephemeral output cursor until both streams are terminal; an initial output
page is not completion. It never borrows the parent workspace mutation's retained
command handle, weakens command persistence, or retries the clone/check/turn.
Success requires exit zero and the exact visibility marker. A 30-second
observation deadline and turn cancellation abort outstanding provider RPCs;
if either probe output stream fails, its sibling is aborted and both reads drain
before the provider-operation gate is released. The original error is preserved.
Aborting observation does not prove process termination. Deadline failures stay
unconfirmed and preserve the known provider execution identity in authenticated
materialization diagnostics. Other providers retain their existing verification
contract, and Connected Machine materialization remains a no-op.
Source-bearing `generate_video` calls join that same single-flight provisioner
immediately before inspecting their `/workspace` references and use the active
routed session. Text-to-video requests do not acquire a sandbox.

## Attempts without a sandbox

A sandboxless attempt uses a plain Agent whose native capabilities cannot be
added in place. If an authorized attachment commits an active machine pointer,
the next provider-dispatch barrier first persists the complete preceding tool
batch, then emits `native_capabilities_changed_this_attempt`. The same route
recovery boundary rebuilds the agent from the committed route in a fresh attempt
of the existing logical turn. Completed attachment and peer-tool receipts are
not replayed; normal attempt authority and machine establishment checks still
apply. Native-capable attempts and deployments with routing disabled do not
perform this additional pointer check.

The Agents SDK checks a live provided session's manifest against the agent's
once per SDK run, at run start. One attempt can start several runs (after
in-turn compaction, a final-reply nudge or a withdrawn handover), and a swap or
home rebound between them leaves the attempt's agent built for the previous
route. The pinned SDK is patched so a different declared environment never
refuses a run: a provided session keeps the environment it was started with
(the SDK never applied an environment delta to one), and Opengeni's manifest
environment holds only deployment constants. The SDK's other run-start
refusals (root, users, groups, mounts, existing entries) carry the code
`provided_session_manifest_refused`. When one refuses a later run of the
attempt on a real backend other than the attempt's baseline (the first real
box it reached), the session moved under the attempt: the stream loop raises
`provided_session_changed_this_attempt` and the route recovery boundary
continues the same logical turn in a fresh attempt built for the committed
route. The move is proven by the backend object the check reads, not by run
count: before a lazy turn's first operation the routing proxy answers from a
placeholder whose manifest is the agent's own, so that check passes vacuously
and proves nothing about the box. Such an attempt's baseline is therefore the
first box its routing proxy resolves, which covers a lazy turn that provisions
its home box and moves to a Connected Machine within its first run. A refusal
of a first run, or on the baseline (even after the session moved away and
back), is the agent's own conflict with the box and still fails the turn. A
fresh attempt's baseline is the committed route, so each recovery needs a new
move and a fresh attempt never repeats it. A root that differs after a move to
a Connected Machine is already a route fence of its own
(`workspace_root_changed_this_turn`).
