# 48. A scratch sandbox's disk takes no flushes

Status: Accepted, 2026-12-09; amended the same day (a scratch disk is part
of a template's shape). Amends
[47](0047-a-sandboxs-disk-passes-its-guests-flushes-on.md) (which drives
pass their guest's flushes on).

## Context

[47](0047-a-sandboxs-disk-passes-its-guests-flushes-on.md) made every
writable drive `Writeback`, so what a guest makes durable survives its host
losing power. Each guest `fsync` now waits for the host's disk. On the
production hosts that is about 2 to 9 ms at the median, with a tail near a
second on a busy one (`compute/docs/measurements.md`, "Flushes on the
hosts"), against 1.2 ms on the KVM runner 47 was measured on.

Work that syncs constantly paid for it at once. A container image build
syncs after each layer it writes: one build's 132 small `COPY` steps went
from 1 to 3 s in all to 94 to 123 s, and a CI job from 4 to 7 minutes.
Such builds run in CI runner sandboxes, which the E2B-compatible front
door creates as sandboxes killed at their timeout
([19](0019-e2b-compatible-front-door-and-guest-init.md)). Such a sandbox
never sleeps and is never copied to object storage: its contract is that
a sandbox its host loses is lost, as on E2B. Nothing reads its disk after a
host's crash; a runner's job ended with its VM. Durability bought for it
protects nothing, and its users pay for it on every sync.

The choice could be a setting per runner pool or template. That would ask
each caller to know about disk caches, and leave a durable caller free to
opt out by mistake. What a disk is for is already said by how the sandbox
lives.

## Decision

- **A sandbox's config says whether its disk is scratch**
  (`scratch_disk`). A scratch disk is `Unsafe`, Firecracker's default: the
  guest is offered no flush and its `fsync` ends in the host's memory, as
  before 47. Every other writable disk stays `Writeback`.
- **The front door sets it from the lifecycle the create asks for.** A
  sandbox killed at its timeout has a scratch disk; one that pauses at its
  timeout, and every sandbox of the native API, does not. No caller sets
  it directly.
- **It is part of the sandbox**, like its disk size: a create repeated with
  a different value asks for a different sandbox. Omitted it is `false`,
  so a host of an earlier release reads it and passes flushes on: a
  scratch sandbox there is slower, never less durable. Hosts and the
  control service roll out in either order.
- **A scratch disk is part of a template's shape.** A new sandbox is a
  restore of its shape's template, and a restore keeps the devices its
  memory image was saved with: Firecracker's snapshot load cannot change a
  drive's cache type, and the guest kernel already knows from boot whether
  its disk takes flushes. So a scratch sandbox restores only from a
  template whose VM booted with a scratch disk, a template of its own
  (`2x1024+scratch`), and every other sandbox from one booted with
  `Writeback`. Either template's disk is synced on the host before it is
  published, so the build's cache type changes nothing about the image.
  Ready sandboxes of a shape are claimed only by creates of that shape.

  As first shipped, template VMs always booted with `Writeback`, so every
  sandbox the front door created, scratch or not, still took its guest's
  flushes: three runner sandboxes on a host reported `Writeback` from
  their VMMs' `/vm/config`, and a guest's 4 KiB `O_DSYNC` write took about
  15 ms. Only a sandbox booted cold, without a template, got the scratch
  disk.

## Consequences

- Builds and other sync-heavy work in sandboxes killed at their timeout run
  as fast as before 47.
- A scratch sandbox whose host hangs or loses power and comes back
  ([32](0032-a-lost-hosts-sandboxes-wait-for-it.md)) may find its disk
  torn or missing recent writes. Its next fresh boot repairs the file
  system ([43](0043-a-fresh-boot-repairs-a-damaged-file-system.md)); what
  was lost stays lost, which is what its contract already said.
- Unsynced writes stay dirty in the host's page cache longer, charged to
  the sandbox's group ([14](0014-requests-limits-and-admission.md)), as
  before 47.
- A paused sandbox killed at its timeout keeps its scratch disk after a
  resume: the device its VM booted with is restored with it.
- A host keeps one template per disk class of a shape it serves, so a
  shape used both ways costs two templates' disk and build time.
