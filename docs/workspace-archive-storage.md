# Workspace archive storage

Linux host-backed Local/Docker captures with object storage retain the SDK v1
JSON archive format but spool payload bytes to private disk files. Capture and
restore fingerprint the persistent projection in bounded chunks; publication
allocates a fresh physical object key for every upload, validates the outgoing
stream, and reads back every stored byte through version-pinned ranges before
publishing a locator. Restoration validates the complete archive before changing
the destination. This does not rely on conditional PUT support.

For a full streamed Modal tar save, a matching tree fingerprint is a hint,
not proof that the old object is usable. Hash the same tar records in the box
(including metadata), then prove the scoped object still holds those bytes. On
a match, advance `workspaceArchiveAt` under the normal publication checks
without changing the immutable revision or either recovery slot. This is never
a fresh object for candidate cleanup. On a miss, stream and store a fresh
archive. Both paths check the tree again after reading.

Proving the stored object moves no archive bytes when its locator records
`versionTokenSha256`: the SHA-256 of the provider version token (ETag,
generation) of the object version whose every byte a readback matched. Every
new upload records it from its own readback. Keys are written once and any
write changes the provider version, so one HEAD showing the same version and
size is the proof (`verifyStoredWorkspaceArchiveObject`). A locator without a
recorded version (written before it was recorded), or whose object now has a
different version, is read and hashed once without a local copy; the
publication then records the proved version on the same locator, so the next
proof is a HEAD again. Before this, every drain, drain retry and warm
checkpoint of an unchanged box downloaded its whole stored archive only to
re-verify it: gigabytes read from object storage per attempt for a large
workspace. At-rest integrity of an unchanged version is left to the object
store; restore still verifies the full SHA-256 before changing the box.

Archive bytes moved to or from object storage are counted by storage backend
and purpose in `opengeni_workspace_archive_object_bytes_total` (`upload`,
`upload_readback`, `reuse_verify`, `restore`). Each drain and warm checkpoint
capture also observes `opengeni_workspace_capture_transfer_bytes` once per
direction (`source_read` from the box, `storage_write`, `storage_read`) with
`operation` `drain` or `checkpoint`, and a drain logs the same counts as
`sandbox reaper: workspace capture transfer`. An unchanged box shows zeros.

An [operator-selected independent copy](run-lifecycle.md#operator-recovery-from-an-independent-portable-copy)
also binds the first HEAD to the SHA-256 of the version token recorded during
independent readback. The worker then uses the same pinned ranges, length,
digest and final HEAD checks before provider creation. Its private download
spool needs space for the full tar; the new box needs space for the extracted
tree. A streaming destination is required. Keep this object independently:
neither its selection nor verification puts it in a managed retention slot.

The canonical codec is `packages/runtime/src/sandbox/host-archive-spool.ts`;
bounded object transport is `packages/storage/src/workspace-archive-spool.ts`.
Warm capture, lease drain, worker cold restore, and API rematerialization share
this path. Metadata indexes still scale with member count, and temporary disk
space must hold the archive. Missing streaming/range storage capabilities fail
explicitly. Non-Linux hosts, inline archives without object storage, and remote
provider archive protocols retain their existing compatibility paths; this is
not a bounded-memory guarantee for those paths. Existing archive limits and
capture/publication ownership fences remain authoritative and unchanged.

A warm (periodic or turn-end) host spool capture is stopped at
`OPENGENI_SANDBOX_SNAPSHOT_TIMEOUT_MS`. Its reads are local, so the abort ends
them at the next chunk, removes the private spool and only then releases the
exact capture claim; it is settlement, not a timeout-based release. Without it
a slow host (swap, a very large workspace) held the workspace write fence for
the whole read, so writers failed with `SandboxWorkspaceMutationFencedError` and
turn finalization stalled behind the capture. A capture still waiting for the
in-process provider operation gate is abandoned the same way. Provider-native
captures and object-storage publication are not interrupted; the lease drain
capture keeps its own budget.

Host spool directories (`opengeni-host-archive-o<pid-namespace>.<pid>.<start-time>-*`,
`packages/runtime/src/sandbox/host-archive-temporary.ts`) record their owner
process. Object-storage restore download spools use the same rule with the
`opengeni-workspace-archive-o...` prefix: `@opengeni/storage` cannot depend on
runtime, so the API and worker pass runtime's
`workspaceArchiveDownloadTemporaryDirectory` to `downloadWorkspaceArchiveSpool`
(other callers keep the plain unmarked default). Callers dispose them on every in-process path and a normal process exit
removes the live ones. A worker that stops mid-capture, upload or restore cannot
do either, so each worker start and the first spool or download of a process sweep
directories whose owner is provably gone: same uid and PID namespace, and that
PID no longer exists or has a different start time. Live owners, including peer
workers sharing one TMPDIR, are never touched; unmarked legacy names are never
swept.

Docker drain's protected SDK receipt binds the canonical host root to its
native daemon and exact container/session/mount authority. Current scoped
lease/epoch/capture checks grant the reaper its read; the receipt alone does not.
The codec compares recorded device/inode/UID/GID/mode on the opened root
directory before inventory or file reads, preserving descriptor-relative
no-symlink access. A missing/stopped legacy container without sufficient custody,
changed root ownership, unknown observation or failed capture stays unresolved.
The drain attachment cannot execute commands or replace a container. Exact
post-publication container teardown then releases the fenced host workspace
directory (see [run lifecycle](run-lifecycle.md)).

The logical revision stays unchanged; physical locators append a random upload
UUID before `.tar`. Application-owned unique keys isolate simultaneous attempts
and malformed producers from existing checkpoints. This is not provider-enforced
immutability against arbitrary holders of storage credentials. A candidate is
publishable only after complete stream and stored-content verification.
Database publication binds the exact locator to its account, workspace, group,
revision, digest, and size. An exception or lost acknowledgement is an unknown
publication outcome, never permission to delete the candidate. Cleanup follows
transaction-derived ownership outcomes, not a separate before/after lease read.
Only a definitively unused fresh candidate is deleted automatically here.
Superseded locators, unknown publication outcomes and the archives of
sandboxes whose lease row was deleted are left to the retirement sweep below,
which deletes an archive only once it can show nothing can reattach it.

## Retiring unreferenced archives

Nothing in the capture or publication path deletes a published archive, so
without retirement the `sandbox-archives/v1/` prefix only grows: every
superseded revision stays, and so does every archive of a sandbox whose lease
row was deleted (a forgotten sandbox of archived chats, deleted chats),
CURRENT included. On one deployment 89% of 282 GB under the prefix was
unreferenced: 177 GB in groups with no lease row and 73 GB of older revisions.

The sandbox reaper retires those archives by mark and sweep against storage,
with a quarantine ledger (migration 2036,
`opengeni_private.sandbox_archive_retirements`). It is off by default:

| Setting | Default | Meaning |
| --- | --- | --- |
| `OPENGENI_SANDBOX_ARCHIVE_RETIREMENT` | `off` | `off` does nothing. `preview` lists and records unreferenced archives but never deletes. `enforce` also deletes archives that stayed unreferenced for the whole quarantine. |
| `OPENGENI_SANDBOX_ARCHIVE_RETIREMENT_MIN_AGE_MS` | 86400000 (24 h) | Objects younger than this are never considered. At least 6 h. |
| `OPENGENI_SANDBOX_ARCHIVE_RETIREMENT_QUARANTINE_MS` | 604800000 (7 days) | How long an archive must stay unreferenced before enforce deletes it. At least 1 day. |

**Observe** (`preview` and `enforce`). Each reaper pass continues a listing of
the prefix for up to 15 seconds, 1,000 keys a page; a full cycle starts at most
once an hour. The continuation lives in the worker's memory, so a restarted
worker starts the listing again from the top. Only canonical archive keys
count; anything else under the prefix is ignored. For each page and workspace
one call (`observe_sandbox_archive_objects_v1`) decides, in that workspace's
scope, which keys are referenced:

- named as CURRENT or PREVIOUS (`resume_state.sessionState.workspaceArchiveRef`
  or `workspaceArchivePrevRef`) by any lease row of the workspace, of any
  group, or named by a lease's `public_recovery`;
- named anywhere in a session's sandbox envelope
  (`sandbox_session_envelopes`): rematerialization imports those refs into a
  lease with no archive truth, which is how a sandbox whose lease row was
  deleted comes back;
- named by a `sandbox.portable_copy.*` audit record (an operator-selected
  independent copy).

References are only looked up in the key's own workspace, because a locator
only ever names an object of its own account, workspace and group
(`validateWorkspaceArchiveObjectRef`). Every key of a busy group is skipped: a
lease of the group holds an archive capture claim or concurrent capture, a
tar reader, a pending public, automatic checkpoint or fresh workspace
recovery, a late capture receipt (`opengeniRecovery.lateArchiveCapture`) or a
historical or portable recovery selection (`opengeniHistoricalArchiveRecoveryId`),
or is warming. Keys left over are quarantined (or their quarantine row is
refreshed). A quarantined key that turns out to be referenced again leaves the
quarantine and counts as `released_referenced`; that is not expected, and is a
signal to look at.

**Retire** (`enforce` only). Keys that stayed unreferenced for the whole
quarantine are claimed per workspace. The claim locks the leases of their
groups (`FOR SHARE NOWAIT`; publication takes those rows `FOR UPDATE`, so a
publication in flight makes the claim wait for a later pass) and checks the
references and busy state again in the same transaction. A claimed key is
deleted by its exact key, never by prefix, and settled `deleted`, or
`delete_failed` with a backoff of 5 seconds doubling per attempt up to 6 hours.
Deleted rows are kept as tombstones for 30 days. An archive listed again after
its deletion (a store that kept a copy) starts a fresh quarantine.

Switching from `preview` to `enforce` therefore deletes, within the following
passes, the backlog that preview has already held in quarantine for the full
period. Before switching, run
`bun run operator:sandbox-archive-retirement-summary`: it prints the ledger by
state, what enforce would delete now, how long rows have been unreferenced and
the groups holding the most bytes. The API image ships it: run it from `/app`
in an API pod (for example `kubectl exec deploy/<api> -- bun run
operator:sandbox-archive-retirement-summary`), which has the deployment's
settings and connects as the runtime.

**Dry run.** To see what retirement would keep and retire before turning
anything on, run

```sh
bun run operator:sandbox-archive-retirement-dry-run
```

from `/app` with the API image, like the summary. It lists the prefix once and
classifies every page with the same definer, in a transaction that is always
rolled back, so it records and deletes nothing, whatever
`OPENGENI_SANDBOX_ARCHIVE_RETIREMENT` says. It connects as
`OPENGENI_MIGRATIONS_DATABASE_URL` when that is set (the database owner, which
may always call the definer: run it in a pod of the API image with the
migration Job's environment), and otherwise as the runtime, which may once the
routines are granted (in an API pod). It prints what is listed,
what is kept (referenced, in a busy group, younger than the minimum age, or of
an unknown account), and what is unreferenced: the objects and bytes `preview`
would quarantine and `enforce` would delete after the quarantine, split into
older revisions of groups that still have a lease row and archives of groups
with no lease row, and those by why nothing names the group (the chats were
deleted; every chat naming it is archived; a chat naming it is not archived;
no chat names it), with group counts, plus a JSON line
(`OPENGENI_SANDBOX_ARCHIVE_RETIREMENT_DRY_RUN=`). Per-reason kept counts are
objects; bytes are given for the kept and unreferenced totals.

Why archives of a group with no lease row are not needed. The lease row is
what a sandbox resumes from; it goes away when

- the chat tree is deleted (its envelopes go too, and the group is recorded
  in `retired_session_sandbox_groups`): nothing can be restored;
- the archived-chat sweep forgets the cold sandbox of a chat whose every chat
  has been archived for a day: an unarchived chat starts on a new sandbox, and
  its envelope, which archiving keeps, names the archive it may still bring
  back, so that archive stays referenced;
- the workspace or account is deleted.

A fork gets a sandbox group of its own and copies no files; an imported chat
archive brings no sandbox. Neither reads another group's archives. The cause
is decided while the definer's maintenance claim shows every chat of the
workspace, private ones included.

Why an archive that is deleted cannot be needed:

- An uploaded but not yet published candidate is never retired. Every
  publication path needs a live capture claim or a late capture receipt, both
  of which make the group busy. Independently, the minimum age is at least
  twice the longest time from upload to publication: the capture claim
  (`SANDBOX_ARCHIVE_CAPTURE_MAX_TIMEOUT_MS`, 60 minutes), plus the late capture
  publication window (`SANDBOX_LIFECYCLE_TRANSITION_MAX_WAIT_MS`, 60 minutes),
  plus 5 minutes of clock skew, 125 minutes in all
  (`SANDBOX_ARCHIVE_UNPUBLISHED_CANDIDATE_MAX_AGE_MS`; a configuration test
  holds the floor at twice that).
- A published archive that any lease, envelope, recovery or portable copy
  selection can still reach is referenced, and the reference is checked twice:
  when it is quarantined and again under the lease locks at the claim.
- The quarantine covers a database restored to an earlier point: an archive
  the restored rows still name was deleted only if it had been unreferenced
  for the whole quarantine before the restore point's later state. A restore
  older than the quarantine can name archives that are gone; those sandboxes
  take the existing missing-archive recovery paths, as a lost archive does
  today.
- Copies an operator keeps outside the managed prefix are never listed.
- Keys of an account this database does not have are never quarantined or
  claimed: another deployment writing the same bucket and prefix owns them.
  Accounts are not deleted, so a deleted workspace's archives still retire.
  This does not protect a copy of the same database sharing the bucket (a
  staging restore of production, for example), which would see the original's
  newer archives as unreferenced; enable enforce only where one deployment
  writes the prefix.

A run state saved before the deletion is not scanned: a run resumed from a
much older saved state could write an old locator back into its envelope.
That locator would then be missing, and the sandbox would take the
missing-archive recovery path.

Migration 2036 creates the routines withheld from the runtime, as new
definers are; until a later release grants them (once the pinned previous
production release contains 2036), the sweep reports itself unavailable
(`opengeni_sandbox_archive_retirement_operations_total{outcome="unavailable"}`).
A storage backend that cannot list reports `unsupported` and does nothing.
Metrics: `opengeni_sandbox_archive_retirement_operations_total{outcome}`
(`quarantined`, `deleted`, `delete_failed`, `released_referenced`,
`referenced_while_deleting`, `unsupported`, `unavailable`),
`opengeni_sandbox_archive_retirement_objects{state}` and `_bytes{state}` (the
ledger: `quarantined`, `deleting`, `deleted`, `delete_failed`), and
`opengeni_sandbox_archive_retirement_deletable_objects` and `_bytes`.

Each completed listing cycle (in `preview` and `enforce`) also publishes what
the whole prefix holds, so a deployment can alert when archive storage grows:
`opengeni_sandbox_archive_storage_objects{state}` and `_bytes{state}`, with
states `referenced`, `busy`, `too_young`, `unreferenced` and `ignored` (not a
canonical key, or of an unknown account) adding up to every listed object;
`opengeni_sandbox_archive_storage_unreferenced_objects{cause}` and
`_bytes{cause}`, with causes `superseded` (older revisions of a group with a
lease row), `deleted_chat`, `archived_chat`, `live_chat` and `no_chat`; and
`opengeni_sandbox_archive_storage_listed_timestamp_seconds`, when that listing
finished. A process publishes them only after a full cycle, so alert on the
timestamp's age too. For example, alert when
`sum(opengeni_sandbox_archive_storage_bytes)` grows past what the
deployment's sandboxes explain, or when unreferenced bytes stay high in
`enforce` well past the quarantine.

New readers accept both legacy unsuffixed and new suffixed locators. Old readers
reject suffixed locators: deploy compatible API/worker readers before enabling
new writers, and retain suffix-aware readers on rollback. Existing objects are
not renamed or rewritten. Restore always follows the stored exact key.

The streaming reader supports canonical SDK-produced v1 archives; it rejects
malformed/noncanonical base64 and duplicate logical entries rather than adopting
the SDK reader's permissive base64 decoding. Hydration requires an exclusively
owned destination with trusted ancestors (the unpublished newly created
sandbox). Descriptor-relative access prevents symlink redirection but cannot
prevent an external actor from moving an already-open directory elsewhere.
Restoration is validated before mutation, not transactional against subsequent
disk I/O failures or concurrent writers.

The opt-in synthetic acceptance test exercises capture, object publication,
cold restore, and final file hashes with three 512 MiB files:

```sh
OPENGENI_TEST_LARGE_WORKSPACE_ARCHIVE=1 bun test apps/worker/test/workspace-archive-spool-roundtrip.test.ts
```

It records phase-level memory measurements, checks capture's raw heap growth,
and bounds VM heap capacity and total resident memory end-to-end. It does not
force garbage collection. Streaming chunks retain independent ownership so
downstream consumers cannot observe a reused buffer changing beneath them.