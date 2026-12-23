# Sandbox loss, restore and continuity

Lease warming, a lost provider, checkpoints a person or operator picks, and starting empty. Part of the [run lifecycle](../run-lifecycle.md).

## Warming, setup and a lost provider

Sandbox lease warming has two distinct bounded waits. A turn attached to a
sibling creator waits at most `OPENGENI_SANDBOX_WARMING_TIMEOUT_MS` (default 600000) for that durable warming lease to settle. The creator records the exact
provider instance as soon as create/restore returns, then gives Modal's command
router a separate 60-second readiness budget before publishing the lease warm.
The two failures retain different typed stages, group and instance identities,
and truthful durations; a command-readiness failure is never rewritten as a
600-second provider-capacity failure. It terminates the unpublished instance
and rolls only the exact warming epoch back to cold. When that instance was
freshly created by the elected spawner (not an attached, resumed, or
provider-continuity box) and the provider confirmed its termination, the same
turn re-enters ordinary lease admission after a jittered 2 to 10 second pause,
because boxes created in one burst tend to miss readiness together and their
replacements must not re-synchronize. The budget is one replacement per turn
attempt, shared by the eager establish and every lazy-provisioner retry of that
attempt, so a typed lease supersession cannot multiply it. The replacement goes
through the normal epoch-fenced cold->warming CAS (or attaches to a sibling that
won it), records its own provider instance before readiness, and replays
nothing: no model- or tool-visible work ran on the discarded box. An
archive-restored box is replaced the same way: its failed rematerialization
leaves the lease cold with a retryable `degraded` restore of the same durable
revision for the pause, and the replacement re-rematerializes that revision
under a new rematerialization id. A second readiness miss, a spent budget, an
unconfirmed termination, or cancellation during the pause fails the turn rather
than rapidly creating sibling boxes. `opengeni_sandbox_readiness_replacements_total`
(`outcome`: `replaced`, `failed_again`, `replacement_failed`, `cancelled`,
`budget_spent`) separates replaced boxes from failed turns; the first miss is
still counted by `opengeni_sandbox_warming_timeouts_total`. Any later
display/setup failure follows the same owned cleanup path.

A cancelled creator (Pause, Steer, or a worker shutdown during a rolling
deploy) owns its own cleanup. Before publication it terminates its unpublished
box and rolls the exact warming epoch back to cold; after publication it never
terminates the box and only drops its holder, so the replacement attempt resumes
the same box by exact provider id. Because a provider establish has no portable
abort, the turn finalizer joins every still-running physical establish (bounded
at 60 seconds and independent of the finalizer cancellation signal) before the
activity returns, so a shutting-down worker cannot exit mid-cleanup and strand a
warming lease naming a terminated box. A cancelled sibling waiter stops polling
immediately. If a creator dies hard anyway, the warming-death reaper drains the
attributed instance; when that never-published instance (provider recovery
still `creating`) is then missing, the cold commit keeps the pre-warming restore
truth (pending archive restore, or nothing to restore) and records provider
`not_created`/`replacement_failed`, never `unrecoverable`, and emits no
provider-missing audit, operator event, or metric. Only a published box's loss
before capture is a lost-workspace verdict.

After a managed lease is warm, immutable Sandbox Environment setup has a second, setup-specific
single-flight boundary. One worker claims the exact `(lease epoch, provider
instance, setup spec hash)` receipt and runs the existing marker-guarded script;
sibling turns join or reuse its durable completion instead of entering the
sandbox concurrently. Join reads back off from 100 ms to a two-second ceiling
and reset when the durable revision advances. If provider execution succeeds
but database settlement is unavailable, the current turn does not replay the
script; after the bounded claim deadline, a successor re-enters the same
box-local marker and records completion. Failed setup remains fail-closed and
retryable. Per-turn Git/run credentials, Codemode tokens, Azure login,
repository clone authority, file resources, and generated media are always
prepared privately after the shared Sandbox Environment boundary.

Lazy establishment observes one correlation-qualified logical provision at a
time. Its terminal durable `sandbox.provision` event records a closed structural
stage/category/code plus internal-attempt count; expected lease supersession or
capture/rotation wait is explicitly distinct from an actual logical failure.
Provider create/resume ownership annotates the unchanged source diagnostic with
its typed boundary stage, and classification otherwise uses typed error properties
and provider status/code evidence—never arbitrary message matching. Metrics keep
logical terminal outcomes separate from internal safe retries. A typed transport
category is diagnostic only and never licenses replay of an outcome-unknown
provider create or operation.

A recovering turn fenced by an active sandbox rotation persists one exact
`(sandbox group, lease epoch)` lifecycle-wait marker. The session workflow sees
that marker during its ordinary database work peek and closes after the bounded
signal race window instead of reserving another turn-worker slot or repeating
sandbox provisioning. Every authoritative rotation-ending or epoch-advancing transaction enqueues a
durable workflow wake only for recovering sessions whose active turn carries the
matching marker. The next claim removes the marker and either rematerializes the
successor or reports the already-durable restore blocker. Non-rotation capture
transitions retain their existing short pacing, so healthy starts and unrelated
recovery paths do not gain a new query, timer, or synchronization boundary.

Lease liveness is not provider or workspace truth. The durable recovery
projection independently records provider existence, archive availability,
restore progress, and verified workspace readiness alongside lease liveness and
epoch. API attach/swap paths therefore resume the exact live instance and pass a
bounded command probe before reporting success. A legacy `warm` row projects to
`unknown` until that verification succeeds; a provider `NOT_FOUND` instead
retires only the exact `(lease_epoch, instance_id)` and advances the epoch once.

A lost provider is rematerialized by one cold-to-warming winner. Under the lease
row lock it selects one versioned archive revision. A native Modal revision must
match its immutable current artifact receipt, source mutation generation, and
canonical provider-workspace binding; the exact authenticated client embedded
in the created session must match that binding before hydration. The verified
native artifact also pins the restore client's workspace-persistence mode; the
process default governs only archive-free creations and cannot invalidate an
older selected revision. A real tar
revision instead carries byte/hash plus deterministic content-tree metadata.
Repeated starts with the same rematerialization id are idempotent; rivals and
stale progress/commit writes are fenced. Native restore trusts Modal's snapshot
semantics and verifies receipt/readiness; only tar restore verifies the restored
tree. A partial hydrate or failed verification terminates the unpublished box
and leaves typed degraded/unrecoverable state; it never publishes a clean
replacement, a previous revision, or a mixed snapshot. A legacy per-session
archive can participate only after its archive fields—never provider identity—
are imported and selected under that same lock.

## Current workspace retry and deliberate empty continuation

A degraded/unrecoverable verdict describes one restore attempt, not a permanent
ban on the conversation. A new cold election may revalidate the exact CURRENT
complete archive when its archive generation equals the workspace generation.
It never implicitly selects `archive.previous` or accepts a generation gap.
The cold election stamps the backend from the accepted session route; the source
archive envelope retains its original backend/provenance. Live instances and
outcome-unknown provider creates cannot be retargeted. Portable host archives can
restore into a remote provider after an object-store migration: the configured
store resolves the retained key, byte count and SHA are checked, and the hydrated
content-tree fingerprint must match before warm publication. Native provider
checkpoints retain their provider/binding constraints.

The existing session `sandbox-recovery` GET/POST surface also exposes `retry`
and `continue_fresh` actions to the canonical managed or built-in local human.
The latter requires `acceptEmptyWorkspace: true`, control of EVERY group member
under the exclusive workspace control fence, and a quiescent group. Group identity
is immutable: no private chat is detached to evade another member's authority.
Mixed-ownership groups require the operator path below. Both actions bind an
operation UUID to the exact GET `target` (session/group/route/authority/lease
epochs, generations, archive revision and restore verdict). A repeated identical
operation replays; stale selections and changed payloads fail. An uncertain POST
outcome is reconciled by read-only GET, never by automatically issuing new consent.

`retry` retains the archive and clears only the failed attempt verdict so the
normal verifier can run. `continue_fresh` explicitly authorizes an empty workspace,
retains the old archive and generation-gap evidence, and writes an immutable
receipt and `sandbox.recovery.selected` notice to every group member. It neither
rewrites messages nor rolls back external effects nor replays commands. The normal
restore/creation path still has to prove readiness. Empty publication advances
the workspace generation once; its receipt also retains the abandoned revision,
excluding that revision from ordinary and automatic historical recovery after a
later provider loss. An operator may still explicitly authorize historical recovery.
Every future agent attempt receives the discontinuity from its durable receipt
as a new turn-scoped operational notice at the history tail. Earlier items and
the legacy session-instruction prefix are never rewritten by this decision;
compaction does not erase the receipt. Migration 0871 requires
warning protocol v4 on affected turn claims, so older workers cannot silently
omit the new reason during a rolling deployment; ordinary sessions are unaffected.

Operators use the same decision seam through:

```sh
bun scripts/operator/sandbox-recovery.ts preview /private/recovery-scope.json
bun scripts/operator/sandbox-recovery.ts apply /private/recovery-request.json
```

The private preview JSON contains `accountId`, `workspaceId`, `sessionId`, and
`subjectId`. The application database configuration supplies operator authority;
`subjectId` attributes the audit and is not a grant by itself. The apply JSON adds
`request: { operationId, action: "retry", target }`, copying the exact preview target.
For deliberate empty continuation use `action: "continue_fresh"` and also set
`acceptEmptyWorkspace: true`. Preview is provider-free; apply persists the choice
but does not dispatch a turn. Retry the chat or send a new message afterwards.
If the group is active, quiesce its work normally and preview again. Do not edit
lease JSON, remove archive references, fabricate provider success, or reuse a
stale target. The historical-checkpoint CLI filename remains a compatibility alias.

An operator may explicitly authorize recovery from an older, verified checkpoint
after the provider is gone. `scripts/operator/historical-checkpoint-recovery.ts`
accepts `preview` or `authorize` and a private JSON input file. Preview needs
account/workspace/group IDs. Authorization additionally requires the exact lease
epoch, workspace and archive generations, selected revision, operation UUID,
operator subject, reason, and `acceptHistoricalCheckpoint: true`. Authorization
uses operator-controlled database access; the subject is audit attribution.
Activity checks reuse session control's pending-quiescence predicate: a historical
closed attempt without a quiescence timestamp is not itself an active writer.
Claimed/running attempts and actual pending interruption receipts remain blockers.
Every attempt in the group must be quiescent and the cold lease must have no holders or
unsettled mutations. The existing audit store retains that decision and its
generation gap. Neither generation nor checkpoint artifact provenance is
rewritten. Existing election, restore verification, and warm publication consume
the exact receipt; unrelated revisions or newer writes invalidate it. Only a
subsequent fresh checkpoint makes the archive current. This operation does not
resume a turn, modify session history, or claim recovery of unavailable writes.

## Operator recovery from an independent portable copy

Use this only for a lost Modal workspace with a **newer independent full tar**
and an older, still retained managed tar. A concurrent copy is not an exclusive
save: writes during or after capture may be missing. Browser state is separate.
Tell the people relying on it what may be missing. This path adds no message,
model instructions, tool, public consent or automatic recovery policy.

First verify the source lease, lost epoch, instance, generation, capture time,
matching tree observations and the full version-pinned storage readback.
Keep the independent object and receipt separately protected. Check worker
scratch space, destination space and streaming support. **All API, worker and
reaper processes must understand this selection before use. Do not roll back
with a pending selection.** Older readers cannot interpret the tagged historical
pointer and may make a different recovery decision. If a successor has been
used, preserve both histories and reconcile separately; never extract over it.

```sh
bun scripts/operator/sandbox-recovery.ts preview-copy /private/scope.json
bun scripts/operator/sandbox-recovery.ts decide-copy /private/decision.json
```

Use the four private scope fields above (`accountId`, `workspaceId`, `sessionId`,
`subjectId`). Preview returns `target`, ordered `members` including route and
authority epochs, `loss`, `liveness`, `selectedOperationId` and
`pendingFreshWorkspace` (`{ operationId, source }` or null). It is a snapshot,
not permission to proceed. The flat decision JSON contains the scope, exact
preview `target` and `members`, a new `operationId` UUID, a nonempty `reason`
without secrets, and one of:

- `action: "select"`, `acceptConcurrentGap: true`, `verifiedReadback: true`,
  `compatibleReaders: true`, `source: { leaseId, leaseEpoch, instanceId,
  workspaceGeneration }` from the original lost instance, the complete v1
  `descriptor` and `ref` from the independent upload, and `versionTokenSha256`
  (lowercase SHA-256 of the exact opaque storage version token in UTF-8, quotes
  included if present). Use a unique upload UUID scoped to the same group.
  No reduced save, host projection, raw version token or credentials.
  While an **automatic** empty-workspace decision is pending (no empty box
  published yet), also pass its exact preview operation ID as
  `supersedesFreshWorkspaceOperationId`. The selection replaces that decision
  in the same transaction and records it in the selection audit. It is
  required while one is pending and refused otherwise. A person's explicit
  empty-workspace choice, or an empty workspace already published, is never
  replaced. Members keep their earlier notice that the system chose an empty
  workspace; tell the people relying on the session that the copy was
  restored instead.
- `action: "withdraw"`, the exact `selectedOperationId` and
  `acceptResumeNormalRecovery: true`. Use a **new preview** after a failure.
  Withdrawal makes ordinary recovery choices possible again, including empty
  continuation if eligible. It is not a rollback of a published workspace and
  does not reinstate a replaced empty-workspace decision; a later one is a new
  decision with new notices.

The transaction checks the cold, idle group and original loss, rejects unresolved
creates and competing decisions, and waits for any matching late publication
window plus the decision delay to pass (retry the preview afterwards). Decisions
are audited and idempotent by exact request and operation UUID. On an unknown
result, reconcile preview and audit; a replay confirms the original decision,
not that it is still pending. Neither command starts work or contacts a provider.

Only an independently authorized turn of the selected session can perform the
normal cold restore. It must use a freshly attributed streaming destination,
verify the pinned bytes and tree, pass readiness and recheck the group and lease
before publication. Check `sandbox.portable_copy.verified` for that operation,
not just `sandbox.portable_copy.selected`. Publication consumes the selection,
advances the workspace generation and leaves CURRENT, PREVIOUS and archive
generation unchanged. Confirm a subsequent normal managed save. A failed or
stale selection blocks fallback; reconcile the create outcome, then withdraw
while quiescent and make a new decision if appropriate. Do not bypass a pause,
replay work or edit lease state to force a restore.

## Explicit same-session historical checkpoint consent

The managed browser exposes a separate public contract at
`GET|POST /v1/workspaces/:workspaceId/sessions/:sessionId/sandbox-recovery`.
GET is a bounded, provider-free projection. POST requires the canonical managed
human cookie or an organization key acting as one verified external user on
that user's own behalf (`asUser`), current session-control authority, an
operation UUID, explicit historical-checkpoint acceptance, and the exact
selection returned by GET. The external proof is request-local: a copied grant
or another workspace never qualifies.
The exact built-in local human may read GET to see the system-selected Retry
route; local mode cannot submit POST consent.
Agents, delegated bearers, bare API keys, service initiators, shared groups,
non-Modal homes, active foreign routes, legacy/unregistered archives, and
`archive.previous` are unsupported.

The selection binds session/group, tenancy and route epochs, lease identity/epoch,
CURRENT artifact and revision, capture timestamp, and archive/workspace generations.
The generation gap is not a count of missing edits or files. Conversation and tool
receipts remain; changes after the checkpoint are unavailable and external effects
are not undone. Historical checkpoint consent never resets to an empty workspace
or replays commands; the explicit current-workspace action above and the separate
system lane below are distinct decisions.

Consent takes the existing workspace tenancy fence exclusively before checking
complete group membership, including actor-hidden sessions. It then takes the
canonical workspace-control/session/lease prefix and requires a cold, instance-free
lease with no holders, unsettled admissions, retained processes, active attempts,
pending quiescence or queued work. Current authority is checked before receipt
replay. An identical receipt replays before mutable eligibility; a changed body
with the same key conflicts. Database guards prevent group attachment, route
changes and CURRENT artifact replacement while the restore owns its selection.
The referenced CURRENT artifact stays pinned against existing checkpoint GC.
Authority revocation is not blocked and invalidates restore authorization.

Consent accepted, restoring, and verified completion are distinct projection states.
The API uses the existing direct lease election/create/verify/commit lifecycle with
an empty operation callback, not Send or Retry. Provider binding and native receipt
verification remain mandatory; native Modal verification is not a tar-tree proof.
The old generation gap and immutable artifact provenance survive publication.
Pause/Cancel and unknown-effect Retry fences remain independent. New Retry refuses
an unchanged authoritative blocked effective route; selecting another model does
not repair it, while a healthy selected Connected Machine is not blocked by its
managed home's condition.

After verified restoration, or a current selected Connected Machine projection,
the failure UI offers the existing exact failed-turn Retry as an explicit human
action, subject to its control and unknown-effect fences. Historical failure
classification and the retained recovery operation ID do not hide that action.
Model switching is not offered as a filesystem repair. A post-consent observation
or authorization failure returns only an unknown-outcome envelope, never newly
unauthorized session state or a false rejection. The browser retains its immutable
request, performs read-only status checks, and never resubmits automatically.
A browser whose recovery read is refused with 403 (not the canonical managed-human
cookie session, or no session control) treats the lane as not applicable, like an
unsupported projection: no failed-check notice and no polling, while a
nonstructural failure keeps its ordinary remedies, still fenced by the Retry
endpoint. A browser that retains a consent request never takes that shortcut: a
403 read after consent keeps the fail-closed notice, the retained request, and
read-only status checks.

Every later agent build reads the durable consent receipt and includes its exact
filesystem-discontinuity warning in session instructions. This warning is outside
compactable transcript state and is reconstructed after worker restart. Prior tool
success must not be treated as proof those files still exist. Consent alone does
not claim restore success. Failed/stale public restores and a later loss after
verified recovery remain explicit blockers requiring operator review: a non-null
public recovery also excludes the automatic lanes below, and there is no
automatic re-consent operation.

A fresh exact operator historical-checkpoint authorization may supersede a
`verified` public recovery after a later loss. Under the existing quiescence,
epoch, generation and revision fences, its audit receipt retains the complete
superseded public projection before atomically clearing that projection and
installing the new authorization marker. Permanent public consent receipts and
their warnings remain unchanged; accepted and failed public recoveries are not
superseded. Automatic selection still rejects every non-null public recovery.
Operators must accept the new checkpoint gap explicitly; a previous completed
consent is not authority for a later loss.

Migration `0495_consented_sandbox_recovery.sql` is additive with DB-default-off
consent. Activation is owner-only and follows verified immutable API/control/turn
images and worker templates; see [deployment](../deployment.md). Disabling new consent
does not interrupt accepted restoration or exact receipt replay. Finalized consent
receipts are immutable, survive lease churn and permanently require protocol v1
at every attempt INSERT, including `ON CONFLICT` reattachment. Ordinary, recovery,
approval, compaction and continuation claims all use that boundary. Only the
warning-aware worker module opts in, transaction-locally and without leaking its
stamp to later nested claims. Upgrading the DB library alone does not opt in.
Old workers fail closed for affected sessions; rollback after consent requires
compatible workers. Pause/Cancel and settlement remain available. This public gate
does not retrofit operator historical recovery that has no public consent receipt.
No cancellation/reaper protocol changes are included.

## Automatic continuity after a missing managed provider

This is separate from human consent. Before agent construction (including
on-demand sandbox turns), an exact live attempt may decide how a definitively
lost managed sandbox continues, on every backend Opengeni manages (Modal,
Docker, compute and the other hosted providers; not self-hosted or none). A
lost box never dead-ends its sessions:
the decision covers the complete sandbox group at once, including parents,
shared children and members private to another human.

**Loss evidence.** Both lanes need durable proof that this lease lineage's
provider object was definitively lost: the reaper's missing-before-capture
cold commit, an exact warm-instance `NOT_FOUND`, or a failed same-lease
continuity restore (source `continuity_restore`). Each records
`opengeniProviderLoss` on the lease (source, lost epoch and instance, workspace
generation, observation time, stamped provider deadline); cold and warming
rebuilds carry it and a verified warm publication ends it. A failed or reset
replacement box writes provider `not_created` with diagnostic
`replacement_failed` and is never evidence. Rows committed before this release
qualify from their own loss transition's exact shape (the
`provider_not_found_before_workspace_capture` diagnostic, or the lost-instance
shape) or, when a replacement attempt overwrote that record (older code wrote
`missing`, current code `replacement_failed`), from the committed
`sandbox.provider_missing_before_capture` audit for the same lease and unchanged
workspace generation, so stuck sessions recover on their next turn or Retry. A
plain `not_created` (an ordinary drain, operator restore or capture failure)
never revives an older loss. A warming rebuild that fails while it carries a
loss record keeps the loss on the cold lease rather than clearing it into a
clean lease, which used to restart the session on a silent empty workspace. Turn start takes the workspace-control fence only
for a lease with an incomplete archive and a loss-shaped provider record (or a
pending decision), so the ordinary resume of a complete archive stays unlocked. A decision pins the evidence it used. Provider
`unknown`, `creating` or `exists`, an unresolved provider create, an explicit
public or operator authorization in force, or a complete archive (or one at the
workspace generation) is never eligible: an ordinary restore failure stops for
an operator exactly as before. A drain capture that was in flight when the box
vanished (`lateArchiveCapture`) may publish the lost generation only within a
durable one-hour window enforced by `persistDrainSnapshot`; both lanes wait
slightly longer than that window before deciding. Every such deadline is
compared with the database clock, never a host clock.

**Quiescence.** Checked under the exclusive workspace-control fence: no lease
holder, open workspace admission, active retained process, unclosed or
unquiesced attempt, or live pending tool call may exist in ANY member. A pending
call is live while its attempt is open or awaits quiescence, or while its turn is
not terminal; a row stranded by a terminal turn whose attempt settled is not a
writer.

The decision prefers the latest registered CURRENT checkpoint older than the
lost workspace (lane `checkpoint`; singleton or shared): a native Modal
checkpoint on Modal, a verified portable tar checkpoint (which has no native
artifact, so its selection's `artifactId` is `null`) on the other backends. It
records a system-attributed audit, one immutable `sandbox.recovery.automatic`
receipt per member (the deciding attempt is the actor for its own session, the
system recovery subject for the others) and a lease marker. Restore then uses
the existing cold election, native provider binding and artifact checks. Only a
definitive, non-retryable integrity failure of that exact checkpoint's content
(its metadata, bytes or registered artifact) abandons it. A missing archive
object (`archive_object_missing`) or unconfigured archive storage
(`archive_storage_unavailable`) is never definitive, so a bad storage deploy
cannot abandon checkpoints. Any other failed system restore (capacity, a worker
death or reset, a rejected commit, a changed provider binding) is decided
again after a backoff of 1 minute, 5, 15, 60 and 240 minutes; after six attempts
an operator decides and the checkpoint is kept. The lease pins group
membership, route and CURRENT archive while a checkpoint selection is pending;
only verified warm publication releases that pin. Newer filesystem changes can
be unavailable while conversation and external effects remain.

### Empty-workspace continuity when no checkpoint survives

When the loss leaves no checkpoint Opengeni can restore automatically (no
archive, an unverified archive, a legacy or unregistered descriptor, an invalid
artifact, or a definitive integrity failure of the selected checkpoint), the
decision is lane `fresh_workspace`: continue on a new EMPTY workspace. Because
that is irreversible for the running sandbox, it also needs per-backend proof
that the lost object is really gone:

- Modal: the lost object is past its hard provider lifetime: its stamped
  provider deadline plus a one-hour create grace, or, for rows without one, the
  loss observation plus 24 hours. Opengeni validates the Modal timeout to at
  most 24 hours (Modal's own cap) and never renews it, so no Modal sandbox can
  outlive that bound in any workspace. Staging's 24-hour deadline kills satisfy
  it at loss time.
- Compute: the loss observation itself, because the compute control plane is
  authoritative for its own sandboxes and its deletion is final.
- Docker: a `workspace_absent` proof written when the continuity restore finds
  the workspace gone on the same daemon: the durable ownership receipt names
  that daemon, the daemon reports the exact container missing, and both owned
  host roots are absent (`ENOENT`) while the directory that held them exists,
  so an unmounted volume or another host's filesystem never passes.
- Other hosted providers with a configured hard or renewable lifetime: a
  `provider_lifetime` proof stamped at loss as the observation plus that
  lifetime plus the one-hour create grace.

Without such proof the lane is unavailable (`provider_death_unproven`): a
transient or false `NOT_FOUND` (a misconfigured credential or namespace, or a
host under memory pressure) can at most restore a checkpoint, never empty the
workspace by itself. The session is still not stranded: the lease keeps its
loss, so the public projection offers a person who controls the complete group
Retry or an explicit fresh-workspace consent. This proof needs no provider call
on the turn path. The decision writes
its own audit (`sandbox.fresh_workspace_recovery.authorized`), one immutable
`sandbox.recovery.fresh_workspace` receipt per member naming the loss time and
reason, and a pending lease marker, and retires any late-capture receipt in the
same commit.

This is truthful rather than a silent reset. Every member is told, on every
later agent build, that the previous sandbox was lost at that time, that no
checkpoint exists that Opengeni can restore automatically, that files, clones,
installs and processes from before it are not available in this workspace, and
never to replay operations with unknown outcomes. The next spawner (worker or
API) hydrates nothing, not even a per-session legacy archive, and resumes no
prior provider identity; `beginSandboxRematerialization` refuses under the
marker and `commitWarmingToWarm` accepts only an archive-free publication that
names the exact decision. A failed empty create, a reaper reset, or a drain of
its unpublished box keeps the decision for the next spawner, and spawners refuse
a per-session legacy archive for any session that already holds an
empty-workspace receipt. Human consent and a pending decision are mutually
exclusive. Nothing is deleted: the lost archive fields and checkpoint references
stay on the lease (and are listed in the audit) until ordinary capture rotation
supersedes them, and a later loss of the new box may still select that older
checkpoint with its own warning. Members that join the group while a decision is
pending receive the same receipt on their first turn start.

Retry may admit either lane once the group is quiescent, but does not itself
restore files or replay unknown effects. Nothing re-decides by itself: a timed
wait (restore backoff, provider lifetime, late capture) projects `availableAt`,
the earliest time a Retry or a new message can decide again. It never reopens a turn whose own
pending call has no recorded outcome; the projection then asks for a new
message, whose turn start makes the same decision. Human consent stays
singleton-only: it needs one accountable human for a single session, and the
system lanes already cover shared groups without widening what a person may
accept. Provider loss and both decisions are committed as audit facts before
process-local counters (`opengeni_sandbox_checkpoint_fallback_total` outcomes
`selected`, `selected_shared` and `fresh_workspace`); the reaper rebuilds a
fresh, release-scoped alert inventory from those receipts if a worker exits
after the transaction.

Every agent reconstruction appends the newest decision's warning to session
instructions, after the stable workspace prompt prefix. Maintenance migration
0526 requires warning protocol v2 at attempt claim for every session with an
automatic checkpoint receipt; rolling migration 0548 additionally requires v3
for a session with an empty-workspace receipt, including after lease churn.
Older workers fail closed only for affected sessions. Human-consented recovery
keeps its independent v1 gate.

## Modal snapshots, creation receipts and cleanup

New Modal sessions persist `/workspace` with `snapshot_directory`: the restored
directory Image layers user files onto the currently selected sandbox environment/base
image instead of replacing the whole machine. Existing serialized sessions keep
their recorded `snapshot_filesystem` or tar mode and remain recoverable.
A deployment that sets `OPENGENI_MODAL_WORKSPACE_PERSISTENCE=tar` keeps every
save in its own object storage: a session whose latest save is a directory
snapshot is restored from it into a tar destination, so that snapshot is the
last one it reads and it never writes another. A box that is still live keeps
the mode it was created in until it is next restored.
A tar save or restore never holds the archive in the worker's or API's memory.
On a save, `tar -c` runs in the box and its stdout streams through Modal's exec
stream into a private disk spool on the worker, hashed and checked member by
member as it arrives; the spool is then uploaded and read back as before. On a
restore, cold restore downloads the object into a verified disk spool (size and
SHA-256 against the descriptor) before any box is created, then streams it into
`tar -x` reading stdin in the new box. Every chunk passes the SDK's tar member
checks before the box sees it and is hashed again, so a spool that changed
after it was verified fails the restore. Symlinks restore as they were saved
(`tar -c` stores them); no member may descend through one or repeat a path, so
a link never redirects a write. A failed hydration logs the cause's class,
code, tar check reason and exit code, never file names or the extractor's
output. The restored tree is then
fingerprinted against the descriptor as before. A provider without these
stream methods reads the verified spool into one buffer and hydrates from it.
Filesystem snapshot recovery boots the exact selected immutable Image directly,
attributes that single destination before verification, and rejects a missing
snapshot without falling back to the base image or an older checkpoint. It does
not create a temporary box and ask SDK hydration to replace it. Directory and tar
archives still hydrate the elected destination. This removes the hidden second
create. Deployment/workspace image pins apply only to new sandbox creates. Turn,
viewer and direct-operation admissions retain a warming, warm or re-armable
draining group's recorded image under the lease row lock; a between-turn repin
neither relabels the existing provider nor requests rotation. The cold successor
election after normal rotation/reaping stamps the then-selected pin. Explicit
required-image changes retain their shared-state conflict behavior; rig-version,
capture, rotation and epoch fences remain enforced.

Migration 0523 adds a durable Modal creation receipt immediately before
the physical `SandboxCreate` RPC. The runtime's `modal-create-session.ts` owns
creation and retains the pinned SDK's public session implementation; its
`modal-create-boundary.ts` hook runs after image/secret preparation and before
provider dispatch. The receipt binds the lease epoch, authenticated provider
namespace, actual app and image IDs, selected archive revision, operation name,
and request digest. SDK retries are disabled for that mutation. Only the matching creator can
attribute an exact returned instance. Until then, failure rollback and both
lease reapers preserve the operation, epoch, and checkpoint; a database trigger
also rejects erasure by older transition paths. Orphan deletion is postponed
while any warming Modal lease lacks a provider identity. The operation name and
tag are created atomically with the provider box; absence from the running-box
inventory cannot prove that creation never happened. A returned instance is
attributed before manifest setup, including after cancellation.

This receipt is a fence, not a provider idempotency or replay guarantee. Losing
the creator and its reply can leave the lease blocked; time, a missing named
running sandbox, and termination of some other sandbox do not unblock it.
Logical-image fallback is allowed after a missing-image preparation failure,
before admission starts, and refused after admission starts. The maintenance
sweep discovers expired unknown operations in bounded batches, including
finished provider instances. It requires the same authenticated namespace and
one exact app, image, operation name and tag match. An atomic tenant/epoch/receipt
comparison attributes that instance without renewing the lease or publishing
the workspace; ordinary holder-fenced draining then owns cleanup. Discovery
absence, ambiguity or provider failure leaves the receipt unresolved. Never
clear it or silently create another sandbox. Cleanup rechecks the persisted
provider namespace before interpreting a missing instance or issuing a stop.
Warm
checkpoint attempts use the configured interval as a hard minimum even after a
new mutation generation; an already-complete generation never calls the
provider again. The zero-holder drain/rotation capture bypasses that interval so
the exact latest generation is durable before teardown. It may also use the
separate `OPENGENI_SANDBOX_DRAIN_SNAPSHOT_TIMEOUT_MS` provider budget so a large
workspace can receive extended recovery headroom without lengthening ordinary
periodic or turn-end finalization. Unset preserves the shared snapshot timeout;
logical turn closure does not let the reaper reclaim the sole holder of an
already-admitted warm capture before its original capture deadline. Otherwise
the sweep could adopt a still-running finalizer's snapshot with the longer drain
budget. This bounded reclamation exception grants no execution or heartbeat
authority; settlement restores ordinary idle grace, and deadline expiry still
permits dead-worker capture recovery.
The worker's holder-liveness loop applies that same bounded physical-retention
rule when heartbeat authority rejects a closed attempt. It does not refresh the
closed holder, renew execution authority, or extend the capture deadline; the
finalizer releases after physical settlement. Epoch replacement and expired
captures still release promptly.
A drain attempt stops waiting for its capture at its drain budget, but the
capture is not abandoned: it keeps reading and can publish late through its
claim's provider-request lineage, after which a retry tears down from that
archive. Inside one worker, a retry of the same lease epoch and instance defers
while an earlier drain capture is still reading, publishing or removing its
spool: it neither replaces that claim nor starts a second capture, so a capture
slower than the retry interval no longer gains another full read and host spool
per retry. Other leases are unaffected, an already published archive still
resumes teardown, a capture that failed releases its claim for a fresh one, and
an entry older than the one-hour capture ceiling stops deferring. The deferral
is per worker: another worker that receives the retry replaces the claim under
the ordinary takeover rules, so each worker runs at most one such capture. Host
spool reads also honour a capture's abort signal in the archive re-read and
inventory verification passes.
Migration 0497 repairs the global Modal orphan inventory for non-bypass migration
owners. Its private backend-PID/transaction read capability opens only inside the
inventory function, preserves cross-tenant warming/warm/draining attribution,
and closes before rows return. Direct runtime table reads remain tenant-scoped;
runtime cannot mint capabilities or gain DML through this repair. Fresh orphan
revalidation still protects matching instances and warming attributions whose
instance is not yet known; inventory read errors skip provider termination.
The append-only migration is rolling and atomic with an unchanged SQL signature.
Provision roles after migrating; never weaken RLS or use a broad owner bypass as
a fallback for an incomplete inventory.
Boot validation requires the larger configured capture budget, the legacy
command stop grace, and two reaper periods to fit strictly inside
provider-deadline rotation headroom even when the
default backend is no longer Modal, because historical Modal leases remain
durable across that rollout. The explicit drain budget is independently
rejected unless reaper dispatch, the full durable capture, and retry handoff fit
inside the caller/DB transition wait ceiling. Process-local configuration is
only the initial observational budget. Once an opted-in acquisition or mutation
waiter first sees a valid durable capture deadline, it may extend its wait once
using PostgreSQL's authoritative remaining `archive_capture_deadline_at` plus
retry-handoff grace, capped by the one-hour lifecycle ceiling. Later expired or
replacement capture claims cannot reset the wait or its grace. This honors an
older child's frozen input during a rolling timeout reduction without letting
repeated failed drain attempts starve a caller. Budget expiry returns the typed
capture fence; it grants no takeover, teardown, or writer admission authority.
Explicit zero-wait probes preserve their immediate fenced result.

Warm and drain capture failures share the bounded classifier in
`apps/worker/src/sandbox-snapshot-diagnostics.ts`. Structured diagnostics retain
an opaque lease key, epoch, closed provider error class/status, and the distinction
between an application capture deadline and a wrapped provider failure. Raw
provider messages, payloads and request IDs remain excluded. Logging failures
cannot replace the original capture failure or prevent exact-claim cleanup;
classification does not change retryability or grant teardown authority.

A rejected drain capture releases only its exact unpublished claim. This also
applies when the provider promise rejects after the local timeout: that detached
path cannot enter teardown, and release wakes waiters so they can re-arm the
intact live instance. The timeout alone never releases ownership. Late success
still publishes under the durable fence; publication or teardown failures retain
ownership, and an older failed callback cannot clear a replacement claim. A
provider-deadline/operator rotation is retained by the DB release operation.
Every fresh claim gets a new provider request ID; replacement attempts of an
uninterrupted claim retain its stored ID. A workflow retry after release and
intervening writes therefore cannot adopt an older snapshot as a newer generation.

Re-arming a draining lease preserves its recorded workspace readiness. A provider
address published during creation does not prove that workspace setup or restore
verification completed. Both holder admission and explicit re-arm keep such a
lease fenced until recovery settles it; they cannot promote recorded `not_ready`
state to warm. Legacy envelopes without a recovery record retain the existing
exact-provider-identity checks.

Modal cleanup waits for the provider's terminal exit result. A stop request
acknowledgement alone cannot settle SDK shutdown, by-ID rescue, or an orphan
sweep. Failed or unavailable exit confirmation propagates to recovery (and is
not reported as an orphan termination); borrowed SDK handles still leave their
provider running. This does not establish the outcome of an unattributed create.

Concurrent routed calls may all discover the same missing provider. Exactly one
observer wins the lease-loss transition; the others receive typed `superseded`
recovery. Each ambiguous operation is invoked at most once and is never replayed
on a replacement backend. In the winning loss transaction, every active
retained process on that exact lease epoch/provider is marked lost, all matching
open admissions are rejected, matching PTYs are closed, and only those process
holders are removed before the epoch advances. Each linked background command
gets its `session.command.finished` event and typed result input in that same
transaction; the transaction takes the session-event prefix (workspace control,
workspace, session) before any blocker or lease row, and only when such a
command exists; if a command was linked in the gap before the blockers were
locked, it rolls back and retries (bounded) rather than lock a session late. Terminal processes and every
other epoch/provider remain untouched. During idle drain, Docker uses a capture-only attachment, not its ordinary
SDK resume. Ordinary resume can restart a missing wrapper on a preserved host
workspace; if capture fails before the new ID is published, repeating that
resume would leak same-identity siblings. The reaper instead requires the current
scoped lease/epoch/capture-claim and writer fence, plus protected SDK ownership
evidence for the native daemon, exact container/session and mount fingerprint,
and canonical root device/inode/UID/GID/mode. A verified exact-live SDK attachment
may mint this evidence; a stopped/missing legacy envelope without it cannot.
The evidence is protected provider state, never authority from a caller's JSON
shape, a temporary path name, a sibling label or NotFound. The drain handle has
no normal execution, viewer, resume, hydration or close surface. Its host reader
compares the opened directory descriptor to that evidence before inventory.
Capture/publication/observation errors remain failures; absence is not archive
completion. Published-capture retries skip recapture only under the existing
claim/CAS. Exact-container teardown does not invoke SDK close. Once the
container is gone it releases the host workspace directory, because the
draining-to-cold commit is archive-only (no docker continuity) and nothing can
re-arm or reuse that root afterwards; without this every cold drain leaked a
whole workspace directory. Immediately before removal it re-proves the same
published capture, the native daemon, the exact container's absence and the
receipt's canonical root identity; it grants the owner u+rwx on read-only
descendant directories (the Go module cache is 0555), never follows symlinks,
and leaves the root's own mode untouched so the receipt still authenticates a
retry. Removal is best effort: a drift or failure retains the directory, logs
and counts `opengeni_sandbox_docker_workspace_release_total{status="retained"}`,
and the lease still commits cold from its published archive. A published-capture
retry that finds the root already absent (crash between release and the cold
commit) completes teardown without recapture, but only when the capture is
published, the daemon matches and the exact container is gone. Other providers
and elected normal cold-continuity owners retain their existing rules.
A drain that commits cold without capturing because the probe or attach
reported the container missing (a mutation still in progress, a capture
takeover, or a NotFound observed while the daemon was unhealthy) never released
the host directory, so the workspace still exists. That cold commit keeps the
lease's Docker continuity receipt (the same one a warm lost instance keeps), the
exact provider state and a pending restore, instead of the archive-only shape
that declared the workspace unrecoverable. The elected next owner restarts a
container on that exact owned directory, or reattaches the one a false NotFound
missed, and the chat continues without consent. Without an owned host root the
commit stays unrecoverable as before.
`bun run dev:clean` likewise removes the SDK workspace directories of the
sandbox containers it force-removes (its database is deleted with them);
plain `dev:down` keeps them for continuity.

## Idle drain and older cold rows

During idle drain, a resumable cloud box
is deleted only after a verified workspace capture is durably folded onto the
fenced lease. Definitive `NOT_FOUND` before capture preserves any existing
archive or records typed unrecoverable truth when no durable revision exists.

An older deployment may have committed the cold/advanced-epoch transition
before settling the exact lost-provider blocker rows. The exceptional operator
path is blocker-first: one DB-only, repeatable-read/read-only preview binds the
full account/workspace/session/group, lease/epoch/provider/route,
workspace/archive/verification tuple, fresh externally supplied provider-object
observation, and every process/admission/PTY/holder/interruption identity into a
`clrp1:` receipt. Unknown, incomplete, possible-writer, or mismatched truth
blocks. Apply accepts only that exact reviewed receipt, re-previews before and
under row locks, and settles the same narrow rows as the automatic loss
transaction, including linked command events and inputs. It never calls a provider, changes epoch/archive/recovery truth,
writes `/workspace`, or replays an ambiguous operation. The exact runbook is in
[`deployment.md`](../deployment.md#cold-lost-provider-blocker-reconciliation).
