# 51. A checkpoint gives way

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
- **Checkpoints go last and newest first.** Idle copies and caches that
  cover what is short go before any checkpoint. Then the newest
  checkpoint ends, which lost the least work, and only as many as the
  work needs. A wake that not even all of them would let in ends none. A
  queued checkpoint never ends a running one.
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
  nothing.
- **A wake always wins.** Another host can take a create; a wake has
  someone waiting. So a wake ends a starving checkpoint too.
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
  ran without a newer copy:

  | Load | Booked first | Room always kept for one | This rule |
  | --- | --- | --- | --- |
  | 20, 240 s | 2.5%, 6.9%, 26 min | 1.9%, 3.4%, 23 min | 0.5%, 3.4%, 28 min |
  | 24, 240 s | 12%, 26%, 25 min | 9.5%, 20%, 31 min | 4.8%, 18%, 37 min |
  | 28, 240 s | 31%, 47%, 42 min | 23%, 44%, 31 min | 16%, 48%, 58 min |
  | 24, 120 s | 28%, 44%, 30 min | 24%, 42%, 34 min | 17%, 44%, 45 min |
  | 36, 240 s | 59%, 76%, 72 min | 55%, 76%, 33 min | 48%, 86%, 236 min |
  | 36, 60 s | 67%, 80%, 44 min | 64%, 79%, 32 min | 52%, 89%, 266 min |

- On a host that already refuses half its wakes, the wakes it still takes
  can hold one sandbox's checkpoint off for hours. Such a host is far too
  small for its load, and the event and the gauge say so.
- A wake that ends a checkpoint waits for it: `FICLONE` cannot be
  interrupted, so a clone being made is finished first.
- While a starving checkpoint runs, creates are held off by its booking
  and by what its guest wrote over since, as they were for every
  checkpoint before.
- Placement may count free disk that is kept for a starving checkpoint.
  The create is then refused there and goes elsewhere.
- A checkpoint that gave way read and uploaded for nothing, except for
  the chunks that reached the store, which the next one need not send.
