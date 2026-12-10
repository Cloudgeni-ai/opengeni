# 49. A disk grows where its sandbox runs

Status: Accepted, 2026-12-09. Amends
[27](0027-resizing-a-sandbox.md) (resizing a sandbox) for a longer disk.

## Context

A sandbox's disk is as long as its image unless its create asks for more.
On staging that is about 7.5 GB with 3 to 4 GB free, and 2 to 3% of
Opengeni's compute sessions fill it each day: a monorepo's `bun install`,
container images and a database test container need well over that.
Making every disk longer would book the longer disk on its host for every
awake sandbox, whether it needs it or not.

A resize could already lengthen a disk, but only by handing the sandbox
off: saved, moved and woken again. A sandbox filling its disk is busy by
definition, and a hand-off in the middle of its work is what its user
notices most. Yet the parts of a live growth were all there: a host
lengthens a disk file (sparse, so the new end costs nothing until
written), Firecracker is told of the new length (`PATCH /drives`, as a
claimed clone is), and the guest grows ext4 online on the block device's
resize event.

## Decision

- **`POST /v1/sandboxes/{id}/grow-disk` with `{"disk_mib"}`** makes the
  disk at least that long where the sandbox is, and answers its view. A
  disk already as long is left as it is, so the ask is idempotent and
  callers name an absolute length. `disk_mib` is 1 to 1 TiB, as a
  create's.
- **Its owner does it in place** (host request `grow_disk`, under the
  owner's epoch). The host books the longer disk first, in the same check
  a create's disk passes, and refuses `no_capacity` when its disk cannot
  take it. One that fits only once disk relief (ADR 30) frees idle
  sandboxes' local copies or caches books that room as wanted, so relief
  frees it, and waits for the next disk reading within the request, as a
  create does. Then it lengthens the file, records the longer disk in the
  sandbox's config and allocation, and, while its VM runs, tells
  Firecracker. The guest grows its file system as it runs. A sandbox that
  sleeps on the host just has the longer file, which its next wake boots
  on. Bookings: an awake sandbox's longer disk is booked the moment it is
  checked, before the guest can write there, and its whole disk stays
  booked after the growth until the disk is measured again. A capture or
  a removal waits for a growth under way.
- **Nothing is handed off.** An owner in the middle of a step for the
  sandbox (a save, a wake, a move) answers `busy`, and the growth waits
  for none: the caller asks again. A host from before this request reads
  it as `invalid`, which the control service answers `unavailable`.
  Either way the sandbox keeps running where it is.
- **A sandbox with no owner takes the longer disk in its row**, as a
  resize records it, and its next wake makes the copy that long.
- **The row records the longer disk after the host does**, written only
  while it is the row read and its owner is not given up on; otherwise
  the growth reads it again (a few times) and asks the owner again, which
  is a no-op the second time.
- **Opengeni asks when its agent says the disk is short.** Its agent's
  heartbeat reports the workspace file system's size and use about every
  5 s. With under 2 GiB free, Opengeni asks for a disk 8 GiB longer
  than that file system, up to `OPENGENI_COMPUTE_DISK_GROWTH_MAX_MIB`
  (32 GiB by default; 0 turns it off). Each API replica asks for a
  sandbox at most once at a time and leaves it alone for a while after
  each answer; replicas do not share these waits, and the ask is
  idempotent, so several replicas asking only repeat it. A file system
  reports a little less than its disk (ext4 keeps about 3%), so the
  first step adds a little under 8 GiB of disk, and each replica
  remembers the length compute gave: the next step starts from it, and
  a sandbox at the cap, or whose file system has not grown to it yet, is
  not asked again. The default disk of a new sandbox does not change.

## Consequences

- A sandbox that fills its disk gets more within seconds, keeping its
  programs, and only those that need it cost more: host disk while awake,
  and archive storage for what they wrote.
- The default disk stays small, so a host still fits as many awake
  sandboxes. A grown sandbox books its longer disk for as long as it is
  awake there and wherever it wakes next: a disk never shrinks.
- The control service and hosts roll out in either order. A control
  service from before this answers Opengeni `404`; a host from before
  this answers `unavailable`. Both are asked again later.
- If the row cannot be written after the host lengthened the disk, the
  host holds the longer disk and the row the shorter: the next wake keeps
  the longer disk (a disk keeps its length), and placement books the
  row's length until the next growth writes it.
- A guest whose init is from before online growth keeps its file system
  at its old size on the longer disk until it next boots.
