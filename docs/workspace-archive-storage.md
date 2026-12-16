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
(including metadata), then verify the scoped object's size and SHA-256 via
version-pinned readback. On a match, advance `workspaceArchiveAt` under the
normal publication checks without changing the immutable revision or either
recovery slot. This is never a fresh object for candidate cleanup. On a miss,
stream and store a fresh archive. Both paths check the tree again after reading.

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
Superseded locators and unknown publication outcomes are retained until a durable
retirement/garbage-collection mechanism can prove they cannot be reattached.
Storage retention can therefore grow; this correction does not introduce an
age-based deletion policy or a resource cap.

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