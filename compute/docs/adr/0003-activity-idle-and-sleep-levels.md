# 3. Idle means no activity; a ladder of sleep levels

Status: Accepted, 2026-10-16

## Context

A timer since the last request misjudges both ways: it pauses a long build
nobody is watching, and keeps an agent's sandbox awake while it waits for a
human. Sleep also has to be cheap to undo, or nobody will let it happen early.

## Decision

A sandbox is in use while any of these holds: a caller holds it (an agent
turn), its VM uses a quarter of a processor or moves 4 KiB/s over five
seconds, a command started through its guest helper still runs, a stream
into it carries traffic, or a port saw recent traffic. A stream silent both
ways for 10 minutes (configurable) stops counting, so a forgotten browser
tab or terminal does not keep a sandbox awake (a write waiting on a client
that stopped reading is silence too; one waiting on the guest is not, as
only a running guest takes it); any byte it moves after that, including the
rest of that write, wakes the sandbox again. A quiet command (a long poll,
`sleep 300 && deploy`) uses neither processor nor traffic, so before a
sandbox sleeps only for being idle the host asks its guest how many such
commands run (`activity` on the notice port), whatever the processor and
traffic rules; one that runs any keeps it running for another idle period.
So does one whose guest takes no connection when asked: it may have
stopped, and is ended as a crashed one is if it keeps taking none
([10](0010-crash-safety-bar.md)), rather than saved as it is.
The host also learns of quiet commands ahead of time, for memory pressure
([4](0004-memory-pressure-evicts.md)): once nobody holds a sandbox and it
has been quiet for two seconds, its guest is asked the same question every
three seconds. While it says a command runs, the sandbox is in use, and is
not due to sleep for being idle either. The question before an idle sleep
stays: it finds a stopped guest, and covers a command the host has not heard
of yet.
A caller can start one as fire-and-forget, which counts for neither. Idle
means none of them. Holds carry a name and a lease the caller renews, so a crashed
caller cannot pin a sandbox; the API still accepts a hold without a lease,
which lasts until released, and that will be removed.

Idle sandboxes step down a ladder: Running, Paused, Compressed (bare metal
only), Saved (local disk), Archived (local disk and object storage), Remote
(object storage only). Where memory is and which copies exist are separate:
a Paused sandbox may already be saved and archived. Recommended rules: pause
after 10 s, save after 30 s while staying paused in RAM, archive after 2
minutes, delete the local copy after 3 days and the memory image after 30.
Any use wakes the sandbox. `sleep` asks for a minimum depth once holds allow
it; a later wake cancels it.

## Consequences

- Pausing is cheap to undo (about 10 ms), so it happens early and idle VMs
  burn no processor.
- The early background save means ending a VM later loses nothing.
- Once its archive completes (due 2 idle minutes in), a sandbox survives
  losing its host.
- Connections the guest opens out through the host do not hold it awake on
  their own; only their traffic and processor use count. This is deliberate.
- Time keeps passing for a sleeping guest: its monotonic and wall clocks
  include the sleep, so a timer that came due while it slept fires right
  after it wakes (the engine test requires under a second after a pause and
  after a save; it took about 0.1 s) and later ones fire on time. That test
  uses one-shot sleeps; periodic timers and programs that catch up on
  missed work were not tested.
- Except on a host whose KVM keeps no realtime clock in its images: a
  nested host whose hypervisor gives it no invariant TSC runs on
  `kvm-clock`, and Firecracker refuses to move the guest's clock on from
  such an image. The engine then restores it with its clocks as saved. The
  restore notice still sets the wall clock, but the monotonic clock leaves
  the sleep out, so a timer that came due during it waits for the time it
  had left. Nested hosts should get an invariant TSC (for libvirt, the
  `invtsc` CPU feature) to keep the behavior above.
