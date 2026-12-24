# 52. A checkpoint gives way

Status: Accepted, 2026-12-23. Amends
[14](0014-requests-limits-and-admission.md) (who gets the disk a
checkpoint books), [30](0030-disk-relief-for-admission.md) (what counts
as relief) and [34](0034-a-checkpoint-copies-the-disk-alone.md) (when a
checkpoint runs).

## Context

While a checkpoint copies its clone, every block the guest writes over
takes a new one, so the host books that disk a second time
([ADR 34](0034-a-checkpoint-copies-the-disk-alone.md)). The booking is
right: without it a guest could meet a full disk. But it came before
everything else. With four checkpoints running, a host with 268 GB free
had 7 GB left to book and refused hundreds of wakes as host full.

## Decision

- **A running checkpoint is relief.** What it books besides its sandbox's
  own disk, and what its clone holds alone by now, counts as room for a
  wake, a create, an adopt or the fetch of an image. What the clone holds
  is estimated from what the guest wrote since. The estimate only chooses
  what gives way: work still starts only on a reading taken after the
  clone is gone, so nothing is promised twice. The work keeps that room
  booked until it starts or is refused, so the checkpoint that gave way
  cannot take it back first.
- **The clone's blocks go before the file does.** A checkpoint that gives
  way empties its clone and then removes it, so the reading that follows
  shows the room. A removed file keeps its blocks while anything has it
  open, and XFS frees those of one in very many pieces on a thread of its
  own, later. One that ends for any other reason only removes its clone,
  since emptying one in very many pieces takes seconds.
- **Checkpoints go last and newest first.** Idle copies and caches that
  cover what is short go before any checkpoint. Then the newest
  checkpoint ends, which lost the least work, and only as many as the
  work needs. A wake that not even all of them would let in ends none. A
  queued checkpoint never ends a running one.
- **Placement asks checkpoints last too.** Disk relief loses nothing, so
  placement counts what it frees as free
  ([ADR 30](0030-disk-relief-for-admission.md)). A checkpoint that ends
  starts over. A host therefore reports what its checkpoints would free
  apart, as `disk_from_checkpoints_mib`, less the starving one's, and a
  create goes to such a host only when no host has room without, to the one
  that lacks the least. A host or a service of an earlier release does not
  know the number, and then counts none. A sandbox that leaves a draining
  host ([51](0051-a-sandbox-leaves-a-draining-host-at-a-wake.md)) is kept a
  place only in room that ends none: it can run where it is.
- **Nothing is kept for a checkpoint that is only due.** It starts when
  its room is free, the longest due first, and one that gave way is due
  still. Room kept at all times would be refused to creates around the
  clock.
- **A starving checkpoint keeps its room from creates.** One starves once
  it has been due for as long as its interval, ten minutes by default:
  losing the host then costs twice what the sandbox's rules accept. The
  limit follows each sandbox's own rules. Room is kept for one sandbox at
  a time, the longest due, no more than its checkpoint books, and until
  it is done. One that would not fit even were nothing else booked keeps
  nothing. A checkpoint asked for before its rules have it due, as on a
  draining host, starts sooner but starves no sooner.
- **A wake ends a starving checkpoint too, for three intervals.** Another
  host can take a create; a wake has someone waiting. But where wakes never
  stop, one sandbox's checkpoint would be held off for hours. So once three
  intervals passed without a new copy, 30 minutes by default, the sandbox
  whose room is kept keeps it from wakes too, and its checkpoint runs to
  its end. That bounds what losing the host costs. One that failed and
  waits to be tried again keeps nothing meanwhile.
- **A wake refused for that says so.** The metric `compute.wake.refused`
  counts refused wakes by what was short, and `late_checkpoint` is a wake
  that would have fitted with the room a late checkpoint keeps.
- **A late checkpoint shows.** `compute.checkpoint.late` tells how overdue
  it is, how many times it gave way and to what, as it starts to starve
  and each time it gives way after. The gauge `compute.checkpoint.overdue`
  is the longest any sandbox's is due.

## Consequences

- Wakes are refused less. `full_host.rs` in `compute-core` runs a nearly
  full host for 12 hours under 16 seeds, with an 800 GiB drive, 24 GiB
  disks and people's sandboxes beside CI jobs. The first column is the
  sandboxes and the seconds between jobs. The others are the share of
  wakes refused, the share of creates refused and the longest any sandbox
  ran without a newer copy. In the last four, "booked first" already
  refuses over a quarter of the wakes: the host is overloaded, and no rule
  makes room that is not there:

  | Load | Booked first | Room always kept for one | This rule |
  | --- | --- | --- | --- |
  | 20, 240 s | 2.5%, 6.9%, 26 min | 1.9%, 3.4%, 23 min | 0.5%, 3.4%, 28 min |
  | 24, 240 s | 12%, 26%, 25 min | 9.5%, 20%, 31 min | 5.1%, 18%, 36 min |
  | 28, 240 s | 31%, 47%, 42 min | 23%, 44%, 31 min | 18%, 45%, 46 min |
  | 24, 120 s | 28%, 44%, 30 min | 24%, 42%, 34 min | 17%, 44%, 41 min |
  | 36, 240 s | 59%, 76%, 72 min | 55%, 76%, 33 min | 54%, 82%, 69 min |
  | 36, 60 s | 67%, 80%, 44 min | 64%, 79%, 32 min | 58%, 87%, 66 min |

- The price is longer gaps between copies at most loads and, at the two
  heaviest, more refused creates.
- Without the limit of three intervals the longest gap in the last two
  loads was 236 and 266 minutes, with 48% and 52% of the wakes refused.
- The limit is on when a checkpoint stops giving way, not on when it is
  done. One sandbox goes at a time and each copy takes its time, so on an
  overloaded host the last of several late ones waits longer.
- A sandbox without any copy yet is due after a minute at most, so its
  first checkpoint stops giving way to wakes after three.
- While a late checkpoint runs, a wake that needs its room is refused for
  as long as the copy takes.
- A wake that ends a checkpoint waits for it: `FICLONE` cannot be
  interrupted, so a clone being made is finished first.
- While a starving checkpoint runs, creates are held off by its booking
  and by what its guest wrote over since, as they were for every
  checkpoint before.
- Placement may count free disk that is kept for a starving checkpoint.
  The create is then refused there and goes elsewhere.
- A checkpoint that gave way mostly read and uploaded for nothing. The
  next one skips only the packs that come out the same as one already in
  the store, so from the first changed chunk on it sends them again.
- Emptying a clone takes longer the more pieces it is in: 2 seconds for
  131,000 and 12 for 262,000 on a busy machine. The work that waits for
  its room waits for that too.
