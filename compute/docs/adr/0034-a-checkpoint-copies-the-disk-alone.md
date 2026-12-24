# 34. A checkpoint copies the disk alone

Status: Accepted, 2026-11-11. Amends
[18](0018-the-control-service-leases-and-fences.md) (what a checkpoint
captures, and how) and [14](0014-requests-limits-and-admission.md) (what a
sandbox that is only checkpointed books on disk). Amended by
[51](0051-a-checkpoint-gives-way.md): the disk a checkpoint books gives
way to other work.

## Context

A checkpoint copied a running sandbox to the store with its memory: it
paused the VM, had its VMM write the pages changed since the last
snapshot, cloned the disk, resumed the VM, merged the pages into a new
image and uploaded the bundle. The memory in it was never used. Since
2026-10-19 an adopt after a lost host boots the sandbox from the copy's
files ([ADR 18](0018-the-control-service-leases-and-fences.md)), because
the lost host may have run it on past the copy; a hand-off or drain, the
only adopts that restore memory, makes its own save first. So every
checkpoint stored a memory image that the next adopt set aside and
deleted.

It cost a great deal. Measured on a production fleet over 24 hours,
scheduled checkpoints were about 93% of everything the hosts wrote to
the store. Those of a single sandbox with 16 GiB of memory uploaded about
3.3 GB each, 335 GB in all. Its guest stood still for 25 seconds
on average and up to 62, while the VMM wrote the snapshot, and nine
checkpoints were cancelled after about 40 seconds of pause and taken
again. Memory changes far more than a disk does, and freed guest pages
still hold old data until the guest reuses them, so each diff carried
gigabytes the guest no longer needed.

## Decision

- **A checkpoint copies the disk and nothing else.** The step asks the
  guest to write its disks out (`sync`), clones the disk sharing every
  extent, archives the clone as the owner's next save with no memory
  image, under the same owner stamp and fences as an archive, and records
  `backed_up_ms` as the moment of the clone. The clone is a single
  `FICLONE` the filesystem makes while holding the disk file's locks, which
  also hold back the VM's own writes to it, so it holds the disk as at one
  instant, as a power cut would leave it.
- **It does not read what is still the image's** (2026-12-23). A copy read
  all the disk had allocated to find what changed, gigabytes for a few
  megabytes of changes, though most of a disk cloned from its image, or
  fetched over it ([ADR 8](0008-lazy-wake-with-a-working-set.md)), still
  lies in the image's own blocks. The step now maps the extents of the
  clone and of the image (`FIEMAP`, on a thread of its own), and gives each
  chunk that lies in the same blocks in both the hash the image has there.
  An archive of a stopped disk does the same. It is safe because two files
  that hold one block at once hold the same bytes there: both are open and
  unwritten while they are mapped, what is only in memory is written out
  first, and only extents the kernel calls shared, and nothing else, count
  (not one unplaced, unwritten or encoded). The image is held only until
  its hashes are taken, once per version of its file; one removed or
  replaced meanwhile lends none, and the disk is read as before.
  Writing out what a stopped guest left in memory may take seconds, so it
  goes in pieces of 8 MiB, without the file's lock, and a wake that cancels
  the step waits for none of it. A checkpoint's clone has nothing left to
  write out: `FICLONE` does that to the disk first, under its locks.
- **It never pauses the VM**, nor waits for a lazily woken VM's memory to
  arrive. The guest runs and works throughout; `compute.paused_us` is gone.
- **A lost host's sandbox boots from that disk**, as it already did, and
  the adopting host raises `programs_lost`. A copy with no memory image
  needs no change in the store first.
- **Memory is still saved when it is kept:** when a sandbox goes idle
  (pause, save, archive), and when a hand-off or drain moves it, so a
  planned move still keeps its programs running.
- **A sandbox that is only checkpointed books no save.** Nothing saves its
  memory unasked, so like a CI runner's it books none, and a checkpoint
  books only what its guest may write over the clone, the disk's whole
  growth bound, until a reading measures it.

## Consequences

- Store writes fall to what the guests' disks change, typically hundreds
  of MB per checkpoint instead of gigabytes, and a working guest is no
  longer frozen every ten minutes.
- A lost host costs a sandbox what it did before: its programs, and what
  its files took on since the newest checkpoint was cloned.
- A copy still reads all the disk holds in blocks of its own, whether or
  not it changed since the last copy, in whole chunks of 256 KiB, and all
  of a disk that shares nothing with an image: one brought back without
  it, or on a file system that shares no extents.
- An adopt from files of a copy that never held memory, such as an idle
  archive of a sandbox that never ran, now raises `programs_lost` too.
  Nothing durable tells it apart from a checkpoint's copy, and the alarm
  is cheap and conservative.
- The next save after checkpoints is a diff over the VM's last memory
  image, as if no checkpoint had run: a checkpoint no longer moves the
  base.
