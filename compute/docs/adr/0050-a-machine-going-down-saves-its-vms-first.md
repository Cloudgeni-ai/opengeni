# 50. A machine going down saves its VMs first

Status: Accepted, 2026-12-20. Amends [9](0009-vms-outlive-the-agent.md)
(an agent's stop leaves its VMs running) for a machine going down, and
[18](0018-the-control-service-leases-and-fences.md) and
[26](0026-a-host-that-shares-its-machine.md) (what the guard does to the
VMs then).

## Context

An agent asked to stop leaves its VMs running for the next agent to take
back (ADR 9), which is how it is upgraded. When the machine itself is
going down (a planned power-off or restart), the VMs end with it all the
same: on a machine of its own the guard stops them as before a suspend
and the reboot ends them; on a shared one its stop hook kills them, as a
reset would. Either way it is a power cut for every sandbox. Each loses
its programs and whatever its guest had not yet written to its disk,
and once the host is registered again it boots afresh from that disk. In
a planned OS-upgrade reboot of a shared host, three sandboxes booted
afresh about two minutes later, and one found files it had written
seconds before the reboot empty. Draining the host first avoids this,
but a planned reboot should simply lose nothing.

## Decision

- **The trigger** is the agent asked to stop (SIGTERM or SIGINT) while
  systemd says the machine is going down, the same check the guard makes
  (asked for at most 2 s; no answer means no). A restart or upgrade of
  the agent alone is not that, and keeps its VMs running as before.
  systemd stops the agent before the guard (its unit is `After=` the
  guard's), so the saves come before the guard freezes or kills a VM.
- **Every sandbox with a VM (Running, Paused, Compressed) is put to
  Saved through the ordinary sleep request**, its programs kept: the same
  steps, the same disk rules (a save the disk cannot take is refused, as
  any is), the same events per sandbox. There is no second save path. A
  save asks the guest to write its disks out before it pauses, so even an
  image that proves unusable later leaves a whole disk.
- **Wakes are refused from then on**, since a wake would undo a save, and
  every hold and wake asked is let go (the agent's own tools and the
  service are already refused as any agent stops). Holds stay on disk, so
  a held sandbox wakes after the boot, from its image.
- **A budget bounds it**: `--going-down-save-secs`, else
  `COMPUTE_GOING_DOWN_SAVE_SECS` in `host.env` (blank is the default), 60
  s by default, 0 for none. 100 sandboxes of 512 MiB reached Saved in
  30.7 s on the measured nested host and 3.8 s on bare metal
  ([measurements](../measurements.md)): about 1.6 and 13 GiB of guest
  memory a second, so a minute saves some 100 GiB on the slower host
  and far more than most machines hold on the faster.
  The agent's unit sets `TimeoutStopSec=90s`: the budget and some 30 s
  for the rest of its stop (the agent links, the last events and log
  lines). The stop never waits past the budget.
- **The smallest saves go first, no more at once than the host's save
  limit** (`--limit save=`, 16 by default), ordered by what each writes:
  nothing for a paused VM already saved in place, the whole memory for a
  compressed one, otherwise what its VM holds. All at once would share
  the disk's bandwidth until nearly every save ends near the end, so a
  short budget would save none. Smallest first saves the most sandboxes
  in a fixed number of bytes. With the window at the save limit, the core
  starts each save as it is asked, so its own order does not override
  this one. At most one window of saves is cut off at the deadline.
- **One info line** says how many were saved, left and failed and how long
  it took (`saved before the machine went down`); a warning names each
  sandbox not saved and why.

## Consequences

- After the boot each saved sandbox recovers as Saved, Local, with its
  image. The registration's rulings depend on ownership alone, not on
  level, so it stays on this host, and its first wake restores it from
  the image with its programs and the same execution.
- Whatever is not saved within the budget (no room on disk, a save that
  failed, a VM that cannot be saved, the budget run out) keeps its VM and
  ends with the machine as before: the guard's fence is unchanged.
- The lease is renewed while the agent saves, so the save does not count
  toward `OpenGeniComputeHostUnreachable`; the reboot keeps the host away
  that much longer, though.
- A reboot that also changes the host kernel or Firecracker can make an
  image unreadable. The existing restore path handles that: a retained
  Firecracker reads older images, and an image refused a few times in a
  row is given up for a boot from the disk, which is no worse than today.
- A higher budget needs a higher `TimeoutStopSec`, or systemd kills the
  agent mid-save; the rest is then left as before.
- Not built: telling the control service the host is leaving, so that
  its next registration need not wait for the old lease to lapse
  (`StillLive`). That needs a new request, and proof that no VM still
  runs: a VM left unsaved runs until the power goes. The 30 s lease term
  usually lapses within a reboot anyway.
