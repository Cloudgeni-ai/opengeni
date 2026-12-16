# 47. A sandbox's disk passes its guest's flushes on

Status: Accepted, 2026-12-08. Amends [10](0010-crash-safety-bar.md) (what
a host that comes back keeps) and narrows
[43](0043-a-fresh-boot-repairs-a-damaged-file-system.md) to a backstop.
Amended by [48](0048-a-scratch-sandboxs-disk-takes-no-flushes.md): a
sandbox killed at its timeout has a scratch disk, which takes no flushes.

## Context

A sandbox's drives used Firecracker's default cache, `Unsafe`: the guest
sees a disk without a write cache and never sends a flush, so its `fsync`
returns once the data reaches the host's page cache. The host writes that
back when it likes (30 s of dirtiness by default) and in any order. A host
that hangs or loses power therefore loses writes its guests were told were
durable, and tears their file systems: the journal's ordering promises
nothing when the device below it reorders and drops writes. [43](0043-a-fresh-boot-repairs-a-damaged-file-system.md) repairs
such disks at the next fresh boot, after one sandbox recorded 12,228
errors over a week; [32](0032-a-lost-hosts-sandboxes-wait-for-it.md) trusts a returning host's copy over the archive,
which is the copy with the torn writes.

Measured on a KVM runner (`compute/docs/measurements.md`, "Disk
flushes"): a guest made 300 log lines, 300 files and 300 SQLite commits
durable with `fsync`, then the host's disk was cut without a flush. With
`Unsafe`, all of them and the git repository written beside them were gone
after the reboot, in every run. With `Writeback` every one was there, the
database passed its integrity check and `git fsck` found nothing.

## Decision

- **Writable drives are `Writeback`.** The guest sees a volatile write
  cache and flushes it on each `fsync` and journal commit; the VMM answers
  a flush by syncing the drive's file. Read-only drives keep `Unsafe`:
  nothing is written to flush.
- **Templates are rebuilt (format 4)**, since a restore keeps the device
  its VM booted with. A sandbox restored from a memory image made before
  this keeps `Unsafe` until its next fresh boot.
- **The repair at a fresh boot stays**, as the backstop for disks damaged
  before, a guest that mounts without barriers, and a disk that lies about
  its cache.
- **The engine's gate cuts a host's power**:
  `what_a_guest_made_durable_survives_its_host_losing_power` puts the
  drive on a device-mapper target, swaps it for an error target without a
  flush right after the guest's `fsync`s returned, and requires every
  write back and a clean `e2fsck` after the journal's replay.

## Consequences

- A host that hangs or loses power and comes back keeps everything its
  sandboxes' guests made durable, in a consistent file system, as an
  ordinary machine would. Work a guest never synced can still be lost.
- Each guest `fsync` now waits for the host's disk. On the KVM runner one
  took about 1.2 ms against 0.3 ms before, and 500 SQLite commits took
  1.1 s against 0.3 s. Work that does not sync (git commits by default,
  `npm install`, copying files) took the same time. A large write that
  ends in `fsync` now reaches the disk instead of host memory (1 GiB: 6.8
  s against 3.3 s).
- The host's disk sees every sandbox's flushes. A disk without power-loss
  protection empties its cache on each, so a sandbox that syncs
  constantly (a database) costs its neighbours disk time it did not
  before; that is what such work costs on any machine.
- A guest's sync now writes its data back on the host, so less of it
  stays held as dirty page cache in its group ([14](0014-requests-limits-and-admission.md)).
- The host's check for lost writes around a snapshot (`DiskWatch`) is
  unaffected: it syncs through its own open file description, and the
  kernel reports a writeback error to every description open before it,
  whoever else synced first.
