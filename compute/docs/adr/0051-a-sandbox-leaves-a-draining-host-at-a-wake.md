# 51. A sandbox leaves a draining host at a wake

Status: Accepted, 2026-12-23. Amends
[18](0018-the-control-service-leases-and-fences.md) (where a wake goes),
[33](0033-a-restart-stays-where-it-is-and-a-hand-off-yields-to-a-wake.md)
(how long a hand-off refuses wakes),
[38](0038-a-full-owner-hands-a-wake-on.md) (when an owner hands a wake on)
and [45](0045-the-leader-removes-a-spare-host-keeping-programs.md) (what a
draining host is given).

## Context

A drain hands off what nothing holds awake and counts the rest as left. A
sandbox woken every few minutes was in use each time a drain looked, or
its wake cancelled the hand-off after two minutes and kept it, and every
wake went to its owner, the draining host. Such a host never emptied. Two
drains of one host at once each reported the other's hand-offs as
failures ("unexpected answer Done"), and a draining owner that had just
handed a sandbox off could be given it back from the archive.

## Decision

- **A wake moves a sandbox off a draining owner once nothing of it is left
  to store.** Before asking the owner to wake it, the service asks it to
  hand the sandbox off, once another host keeps a place for it
  (`once_stored` in the request). The owner agrees only if it is asleep
  and its latest state, disk and memory, is in the store. The wake then
  places it on another host. Otherwise the owner refuses at once and the
  sandbox is woken where it is: whoever waits for it waits for no upload.
- **Its place is kept first.** A draining host cannot take a sandbox back,
  so of several that leave at once no more may go than have somewhere to
  run. The place is written in the row of the host that is to have it,
  under that row's lock, and granted against what the host last reported
  and every place kept there already: two replicas cannot both give the
  last one. Placement on every replica counts it as taken. If no host has
  room by its last report, the sandbox is not asked to leave and wakes
  where it is. The place is given up when the hand-off is refused or
  cancelled, and shortly after the sandbox runs on its new host. If the
  wake ends before the hand-off does, the place is kept for the next one,
  for eleven minutes at most.
- **The owner makes it ready meanwhile.** From the first such refusal, or a
  drain that finds the sandbox in use, its host checkpoints it at once if
  its rules checkpoint it, and stores it with its programs as soon as it
  next sleeps, whatever its rules say. A later wake then finds it stored.
  A wake that comes earlier cancels the upload, as it does any.
- **It has half an hour.** One its host has not once got stored that long
  after it was first told goes at its next wake with something left to
  store, and that wake waits. As in any hand-off, a wake cancels it after
  two minutes, and it runs where it is; the next such try is half an hour
  later.
- **A sandbox nobody asks for any more is forgotten.** A host is not told
  that it was undrained: the answer to its renewals could say so, but a
  host refuses an answer with a field it does not know, and would then be
  fenced after a rollback. A wake of a sandbox on a draining host asks for
  it each time another host has room, so one not asked for in half an hour
  is dropped at its next sleep, unless no sleep since then was used to
  store it.
- **A restart does not end the programs of a sandbox between hosts.** One
  nobody owns and whose stored copy is whole is not stuck, only waiting for
  a host. Restarting it is refused as busy; its next wake brings its
  programs back, and then it can be restarted where it runs.
- **Both drains follow this rule**, an operator's and the leader's
  ([45](0045-the-leader-removes-a-spare-host-keeping-programs.md)).
- **A drain asked for those awake too empties the host.** It stores every
  sandbox where it stands, room elsewhere or not. Its hand-offs refuse
  wakes for ten minutes, not two: two is too short for a large memory
  image, and each wake that cancels one starts it over.
- **A wake during a hand-off joins it.** It asks for the same hand-off and
  hears when that is done. A host asked again for one it finished answers
  done again (it remembers the last 1,024 until its agent restarts), so
  the copy counts as whole whoever hears first.
- **The store gives a draining host nothing**, not even a sandbox it owns
  already under a new epoch. What it owns stays its own until handed off.
- **One drain per host runs at a time**, on any replica, by a lock the
  store keeps. Another is refused as busy. The leader's passes take it
  too.
- **A hand-off that ended while the row moved on says what became of it**:
  done if the row no longer names the host, and otherwise that the host
  took the sandbox up again.

## Consequences

- A sandbox woken often leaves at the first wake that finds it stored: one
  that slept for as long as its memory and what its disk changed took to
  upload. If none did, a wake half an hour after the first tries to move
  it. What stays longer is a sandbox that never sleeps, and one whose
  upload takes over two minutes and is always cut short; both leave with a
  drain that asks for those awake too.
- A wake that moves a sandbox takes a wake from the store, seconds rather
  than milliseconds. The service logs how long each kept its sandbox from
  running ("a wake moved a sandbox off a draining host", `paused_ms`), and
  a host how long each hand-off took.
- The one wake that waits for an upload fails as unavailable at its own
  deadline (a minute by default) if that is not enough. The hand-off goes
  on, and the next wake joins it.
- On a draining host a sandbox that sleeps gives up its place in host
  memory at once, so a wake there restores it from local disk rather than
  resuming it, until it leaves.
- The host keeps in memory alone which sandboxes are to leave. An agent
  that restarts is told again at the next wake, and the half hour starts
  over. After an undrain, one still marked is stored at each sleep until it
  is all stored once, for half an hour at most.
- A host does not know of the places kept on it. It may use that room for a
  wake of a sandbox it holds, and then refuses the one on its way as full;
  that one goes to another host, or waits for room.
- Each wake of a sandbox on a draining host writes the row of the host it
  would go to, twice if it stays.
- With no host to go to, a sandbox still on the draining host wakes there
  and is not asked to leave: a drain counts it as left. One the host no
  longer holds waits for room elsewhere or for the host to be undrained.
- A wake of or connection to a sandbox on a draining host costs one more
  request to that host.
- Hosts are upgraded before the control service: an earlier one ignores
  `once_stored` and stores what is left while the wake waits.
