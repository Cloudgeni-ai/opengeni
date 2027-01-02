# Marking the disk blocks a guest changes

`marks-fc.patch` is an experiment for Firecracker v1.17.0. It is not part of
the host bundle, and nothing in the agent uses it yet.

## Why

A checkpoint clones the disk and reads it to find what changed. Blocks that
still lie in the image are skipped, but every block the disk owns is read
again, also when it has not changed since the last copy. Only the VMM sees
each write, so only it can say cheaply what did change.

## What the patch does

- If a file named `<disk>.marks` lies beside a drive's file when the drive is
  opened, Firecracker maps it shared. It holds one bit for each 4 KiB block:
  768 KiB for a 24 GiB disk. Without the file nothing changes.
- Each guest write and discard sets its blocks' bits before it starts and
  again when it ends, also if it failed. The first covers a copy that reads
  the block meanwhile, the second one that took the first mark and read the
  block too early.
- A copy takes the marks by swapping each word for zero, then reads the blocks
  it took.
- Only the `Sync` block engine marks. `Async` refuses a drive with marks.

With marks a checkpoint needs no clone. It reads the marked blocks while the
guest runs, then those written meanwhile, until 32 MiB or less is left. It
then pauses the guest, reads the rest into memory and lets the guest go on.

```sh
git clone --depth 1 --branch v1.17.0 https://github.com/firecracker-microvm/firecracker
git -C firecracker apply "$PWD/marks-fc.patch"
```

## Measured

One guest with a 24 GiB disk holding 8 GiB, on XFS on an NVMe drive, on a
bare-metal machine that other work kept busy (load 100 to 300). A new copy
started 3 seconds after the last. Copies went to a second local file, not to
object storage. Each "marks" row is 95 copies. Each "clone" row is the slower
of 2, clone and read together, and stands under the medians for comparison
only. The guest is not paused then, but its disk writes wait while the clone
is made (46 and 94 s here).

| Guest writes | Copy | Read, median | Read, worst | Time, median | Guest paused, median | Guest paused, worst |
| --- | --- | --- | --- | --- | --- | --- |
| 7 MB/s | marks | 32 MB | 4.4 GB | 0.9 s | 6 ms | 107 ms |
| 7 MB/s | clone, all of it read | 10.4 GB | | 109 s | none | |
| 23 MB/s | marks | 520 MB | 7.5 GB | 6.2 s | 95 ms | **13.1 s** |
| 23 MB/s | clone, all of it read | 23.4 GB | | 298 s | none | |

The harness asked for 8 and 60 MB/s; the table gives what the guest wrote on
average. How much a copy reads depends on the time between copies. What holds
for any interval is the ratio: the median copy read 1.0 to 1.1 times what had
changed, the worst 1.7 times.

- **Right bytes:** 5 copies at each rate were compared whole with the paused
  disk, and no block was wrong. With 1 mark in 1,000 dropped on purpose, the
  comparison found wrong blocks 6 of 6 times.
- **Cost for the guest:** random 4 KiB direct writes ran at 0.98 times the
  speed of the released Firecracker (95% interval 0.92 to 1.05, 24 alternating
  rounds), so no slowdown was measurable. Marking a write twice takes about
  29 ns, and taking all marks of 24 GiB 1.2 ms.

### Without a patch: a clone kept between copies

Comparing the extent maps of a new clone and the one before finds the same
changes. Over 9 copies a clone took 110 s in the median and reading both maps
18 s, with 566,000 extents. The kept clone also holds blocks the disk no
longer has, which must be booked. So this was rejected.

## What is left

1. **A limit on the longest pause.** Nothing bounds it now: a guest that
   writes faster than it is copied was paused for 13.1 s once. A copy that
   can't end within the limit should let the guest go on and fall back to a
   clone.
2. **The agent's side.** It has to create the marks, keep those a copy took
   until that copy is stored, and read everything when the marks can't be
   trusted: after a power cut, or when something else wrote to the disk.
3. **Tests that stop the agent or Firecracker in the middle of a copy.** None
   were run. A lost mark would leave an old block in a stored copy without any
   error, so a copy should also check a sample of unmarked blocks.
4. **A patched Firecracker to build, pin and carry along** at each upgrade,
   until something like it is accepted upstream.
