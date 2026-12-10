# Measurements

Observations from lab runs, not bounds. Firecracker v1.17.0 under its jailer,
one host agent per host, synthetic data only. Measured on 2026-10-16 at
revision `282fea09e` with the smoke guest's port change (`69e0ed5c9`)
applied; the run records name that build `44b0b6d8c`. Changes after it on
this branch: template builds book every input they copy on disk, a zero
`MemAvailable` reading stays zero, the agent refuses a state filesystem
whose allocation it cannot bound, and tests.

Commit hashes in this file name commits on the branches compute was
built on. They stay reachable after the merge into main through the tags
`archive/compute-2026-10` (compute) and
`archive/compute-backend-2026-10` (Opengeni's compute backend).

Each sandbox has 1 vCPU and 512 MiB, except in the memory-pressure test.
"First response" is the time from the wake request until a command in the
guest answers; "done" is until that command finishes. "a/b" means p50/p90
across the sandboxes woken together. Each run puts the sandboxes to sleep
and wakes them twice; the numbers are from the second round, after the
working set was learned once. MiB and GiB are binary units.

Workload (the "realistic" set): each sandbox copies a repository, runs its
tests and commits; each wake reads the repository and loads it in Node.

## Hosts

| Host | Machine | Memory profile | Object storage |
| --- | --- | --- | --- |
| Bare metal | GCP z3-highmem-192-highlssd-metal (192 vCPUs), us-central1-a, local NVMe | `bare-metal`: 4 KiB pages, compression | GCS, same region |
| Nested | GCP n2-highmem-32, a VM with nested virtualization, europe-north1-a, local NVMe | `nested`: 2 MiB huge pages | GCS, same region |

The Compressed rows on the nested host use the bare-metal profile, because
huge pages cannot be compressed.

## Waking

| Level | Bare metal, 1 | Bare metal, 100 at once | Nested, 1 | Nested, 100 at once |
| --- | --- | --- | --- | --- |
| Paused | 12 ms (done 97 ms) | 78/121 ms (done 197/238 ms) | 12 ms (done 134 ms) | 145/218 ms (done 769/889 ms) |
| Compressed | 57 ms (done 298 ms) | 168/207 ms (done 629/694 ms) | 154 ms (done 686 ms) | 4.4/4.8 s (done 14.9/15.3 s) |
| Saved | 104 ms (done 303 ms) | 277/385 ms (done 443/536 ms) | 166 ms (done 308 ms) | 1.2/2.0 s (done 1.9/2.5 s) |
| Archived | 127 ms (done 327 ms) | 292/416 ms (done 532/617 ms) | 169 ms (done 309 ms) | 1.2/1.9 s (done 1.8/2.4 s) |
| Remote | 1.4 s (done 1.6 s) | 6.8/9.2 s (done 8.3/9.9 s) | 0.77 s (done 0.91 s) | 17.7/20.7 s (done 18.3/21.0 s) |

- Saved and Archived wake from the local disk, usually from the host's file
  cache.
- Remote first runs a fetch step: it downloads the sandbox's disk and
  device state and its working-set pack (the first 128 MiB of memory the
  guest touched, counted before compression) and prepares them; then the
  pager serves the rest of memory as the guest touches it. One fetch step
  took 1.06 s on bare metal and 0.54 s on the nested host. With 100 at once
  the fetches share the host's network and fetch slots: a fetch step took
  2.6 s on average on bare metal and 5.7 s on the nested host, and wakes
  queued for them. A few uploads met GCS 429 and 503 answers and were
  retried; every sandbox completed.
- Compressed with 100 at once is slow on the nested host because 4 KiB page
  faults are expensive under nesting; such hosts run the nested profile.

Time until 100 sandboxes all reached a level, once their rule allowed it:

| Level | Bare metal | Nested |
| --- | --- | --- |
| Paused | 0.16 s | 0.12 s |
| Compressed | 11.0 s | 16.5 s |
| Saved | 3.8 s | 30.7 s |
| Archived | 86 s | 67 s |
| Remote | 126 s | 116 s |

## Host memory per sandbox

| Level | Bare metal | Nested |
| --- | --- | --- |
| Paused | 269 MiB less available host memory. Its cgroup is charged 690 MiB, because that includes its disk's file cache, which the kernel can reclaim | 303 MiB of huge pages |
| Compressed | 64 MiB resident and 57 MiB compressed; 111 MiB less available | not used (59 MiB and 55 MiB with the bare-metal profile) |
| Saved, Archived, Remote | none | none |

## Agent restart

`kill -9` of the agent with 100 sandboxes, 25 each Running, Paused, Saved in
place (paused in RAM with a saved copy) and Saved:

| | Bare metal | Nested |
| --- | --- | --- |
| Serving again after | 347 ms | 325 ms |
| Sandboxes lost | none | none |
| Host wake wait after restart: Running | 0.5/0.8 ms | 0.6/1.1 ms |
| Paused | 73/87 ms | 45/99 ms |
| Saved in place | 96/127 ms | 76/90 ms |
| Saved | 191/200 ms | 174/214 ms |

The wake rows are the agent's own wait until the sandbox runs again, as
its connect reply reports it. They leave out the guest answering a
command, so they are not comparable with the first-response times above.

With 100 Remote sandboxes, a restart was serving after 478 ms on the nested
host and 643 ms on bare metal, and had settled every record after 510 and
742 ms. One remote wake right after the restart answered in 1.0 s on the
nested host and 4.0 s on bare metal (a single sample each).

## New sandboxes

Create until a first command (reading the id, 16 random bytes and dmesg)
finishes in the new sandbox; 1, then 100 at once.

| Start | Bare metal: 1 / 100 at once | Nested: 1 / 100 at once |
| --- | --- | --- |
| Ready pool (a resume) | 56 ms / 151/214 ms, all in 0.29 s | 54 ms / 582/827 ms, all in 1.0 s |
| Template (a restore) | 197 ms / 1.7/2.1 s, all in 2.2 s | 189 ms / 1.6/2.1 s, all in 2.2 s |
| Cold boot | 1.6 s / 3.5/3.7 s, all in 4.0 s | 1.6 s / 8.4/9.6 s, all in 9.9 s |

Filling a ready pool of 101 took 9.3 s on bare metal and 9.5 s on the nested
host. A template was ready 4.0 to 4.6 s after it was asked for.

## Memory pressure

On bare metal, two held sandboxes run: one with 2 GiB and a 256 MiB
request, filled well above that request, and one within its request.
Other processes then take the host's memory until it is short. The first
sandbox gave its file cache back through its balloon in 1.1 s and kept
running. When the host was made shorter than its balloon could cover, it
was paused and saved in 0.7 s although it was held, and it woke by itself
105 ms after the room came back, with its programs. The sandbox within its
request was never touched.

## Network

100 sandboxes restored from Saved all answered within 3.8 s (bare metal) and
4.6 s (nested). Each then tried every blocked destination: the host, the
cloud metadata address, internal ranges and every other sandbox. All 10,700
attempts per host were refused, unreachable or dropped. A first outbound
connection took 17/18 ms on bare metal and 25/56 ms on the nested host.

## Agent memory

Proportional set size of the agent, in MiB:

| State | Bare metal | Nested |
| --- | --- | --- |
| No sandboxes | 37 | 15 |
| 100 sandboxes running | 151 | 57 |
| 100 Remote sandboxes, 100 s after they got there | 138 | 109 |
| Right after a restart with 100 Remote sandboxes | 101 | 50 |
| 2 s after one remote wake and removing all 100 | 384 | 302 |
| 100 s after that | 95 | 46 |

The bare-metal host has 192 processors, and the agent keeps a worker and
some buffers per processor. With 100 Remote sandboxes most of the rest is
pooled connections to object storage, which close within minutes. After
the restart the run woke one sandbox from object storage and then removed
all 100; the agent held more 2 s later and was back down 100 s later.

Two changes got it here, both found with 10 sandboxes on bare metal. With
glibc's allocator the agent held about 730 MiB after waking them from Saved
and archiving them. heaptrack, attached after the first wake, found only
about 35 MB of what it tracked still allocated (178 MB at its peak): most
of the 730 MiB was freed memory kept in per-thread arenas, made by hundreds
of blocking threads that hash and compress chunks. jemalloc, also used for
the C code the agent links, brought the same run to 123 MiB. And chunks
fetched for remote wakes stayed in a cache (capped at 1 GiB) for the
agent's lifetime; they now expire 60 s after arrival, which took the
agent's memory 100 s after the last remote wake and removal from 279 MiB
to 54 MiB.

## Observability overhead

What [ADR 16](adr/0016-observability.md) costs the agent, measured on
2026-10-17 on an Azure Standard_E32ds_v5 (32 vCPUs, nested, `nested`
memory profile, westeurope) with 1,000 sandboxes of 128 MiB running and
one wake per second. Each phase restarted the agent (the VMs kept
running), let it settle for 90 s and then read its processor time and
memory over 240 s, in the order baseline, observability with events
journaled only, observability exporting to an OpenTelemetry Collector on
the same host, and baseline again. The baseline is the lab branch the
observability work started from. No canary ran.

| Phase | Processor, % of one core | Resident at end | Anonymous at end |
| --- | --- | --- | --- |
| Baseline | 10.33 | 38.3 MiB | 29.5 MiB |
| Journal only | 10.26 | 38.6 MiB | 29.9 MiB |
| Exporting | 10.29 | 40.2 MiB | 30.3 MiB |
| Baseline again | 10.23 | 37.6 MiB | 29.0 MiB |

Processor time with observability is within the baselines' own spread
(0.1% of a core between the two here, 0.14% across both runs below), so
this method does not resolve its cost, and whether it is under ADR 16's
0.1% target is unresolved at this precision. An earlier run of the same
method, on the build before each sample read `memory.stat` in one pass,
measured 0.16% (journal only) and 0.20% (exporting) of a core above the
mean of its baselines (10.20 and 10.23). A profile of that build (perf at
499 Hz over 120 s, with export on) put 84% of the agent's samples in
system calls reading cgroup and `/proc` files, which the baseline's
per-VM sampling already does, and under 0.1% of them in the
observability code's own functions; that bounds those functions, not
the work they add inside shared code. The one addition it pointed to
was a second scan of each VM's `memory.stat` for `pgmajfault`, every
second, which the one pass removed.

Exporting held 1.1 MiB more anonymous memory than the mean of the
baselines, within ADR 16's 2 MiB target, and 1.2 MiB more file-backed
pages, the binary's code for HTTP and TLS; counting those, the resident
set grew 2.3 MiB, a little over it. Journaling only held 0.6 MiB more
anonymous memory. Events journaled took 85 KB of log per 240 s, about
30 MB a day at this rate.

The same method on a GCP n2-highmem-32 (32 vCPUs, Intel Xeon at 2.8 GHz,
nested, `nested` memory profile, europe-west4) with 1,000 sandboxes of
128 MiB running, on the final build:

| Phase | Processor, % of one core | Resident at end | Anonymous at end |
| --- | --- | --- | --- |
| Baseline | 14.46 | 36.1 MiB | 27.5 MiB |
| Journal only | 15.05 | 37.2 MiB | 28.3 MiB |
| Exporting | 14.67 | 39.8 MiB | 29.7 MiB |
| Baseline again | 14.91 | 38.0 MiB | 29.3 MiB |

The baseline itself costs more here, and its two runs differ by 0.45% of
a core, so this host resolves the observability cost even less well:
journaling only measured 0.36% of a core above the mean of the baselines
(above both of them) and exporting 0.01% below it; both differences are
smaller than that spread. Exporting held 1.3 MiB more anonymous memory
than the mean of the baselines and 2.7 MiB more resident memory;
journaling only held about the same as the baselines. The journal grew
85 KB per 240 s, as on Azure.

## Cost per sleeping sandbox

Illustrative estimates of the main resources a sleeping sandbox holds,
priced at GCP us-central1 on-demand list prices for a 730-hour month:
memory $0.004237 per GiB-hour (N2, about $3.09 per GiB-month), local SSD
about $0.08 per GiB-month, GCS standard storage about $0.020 per
GiB-month. A sleeping sandbox runs no guest code; the host's own work for
it (sampling, saves, uploads) is small and not priced here.

Sizes come from the bare-metal run's manifests. The memory image is
512 MiB; its manifest maps 234.5 MiB to chunks (231.5 MiB of distinct
content) and the rest to zeros, and stored compressed it is 59 MiB. On
local disk the image file can take the whole 512 MiB, because zeros the
guest wrote stay allocated. Across a sample of ten sandboxes' disks,
324 MiB stored was common to all ten (mostly the base image), another
6.8 MiB was shared by some of them, and each disk referenced 5.1 to
5.2 MiB stored (47 MiB before compression) beyond the common part; the ten
together came to 348 MiB stored. The working-set pack holds at most
128 MiB of memory before compression; at the image's ratio that is about
33 MiB stored.

| Level | What it holds | About per month |
| --- | --- | --- |
| Paused | 0.26 to 0.30 GiB of RAM | $0.81 to $0.92 |
| Compressed | 0.11 GiB of RAM | $0.34 |
| Saved | its memory image (up to 0.5 GiB) and what it wrote to its disk, on local SSD; the base disk is shared | up to $0.04 plus its writes |
| Remote | its compressed memory image, working-set pack and disk chunks beyond the common part (about 0.1 GiB together) | about $0.002 for this live footprint; older copies until they are collected and a share of the common part come on top |

A running sandbox costs what its memory and processors use.

## An idle sandbox's fixed cost (2026-10-21)

One GCP N2 host machine running its sandboxes under nested
virtualization, with the bare-metal memory profile (4 KiB pages, free page
reporting on). The sandboxes are Opengeni's: 4 vCPUs, up to 8 GiB, the
native agent and a virtual desktop running, and envd for E2B clients. "Held"
is the VM's cgroup memory less clean page cache the host can drop.

| State | Held | Host processor time |
| --- | --- | --- |
| Awake, idle | 177 to 179 MiB | 9.2 millicores |
| Paused (from 10 s idle) | 159 MiB; 160 MiB median across 67 sandboxes on the host | none |
| Compressed | 28 MiB, 23 MiB of it compressed, after 2.0 s of compressing | none |
| Saved (from 30 s idle), VM process ended | none | none |

Where it goes:

- **Memory.** Of the paused sandbox's 159 MiB, the guest's page cache is
  about 94 MiB, its slab 22 and its processes' own memory 20: envd 7.9,
  the desktop's X server 7.6 and the agent 5.1 MiB. Dropping the guest's
  clean page cache brings it to 108 MiB, but free page reporting returns
  the pages over about 10 s while the guest runs, and the next command
  then runs cold (259 ms against 98 to 195 ms).
- **Maximum memory.** A sandbox booted afresh at 8 GiB holds 288 to
  301 MiB, one at 1 GiB 90 MiB: the guest kernel's page tables for all of
  its memory (128 MiB at 8 GiB) and its 64 MiB of bounce buffers, which
  the guest reports reserving at boot (235,836 KiB). Sandboxes started
  from a ready template never touch those pages: the template restores
  lazily, and the host had made 65 sandboxes from restores against 3
  boots. Booting small and hot-plugging memory would pay only on those
  boots.
- **Processor time awake.** All of it is the guest's 4 vCPU threads
  waking about 60 times a second (local timer 52, function-call
  interrupts 16; envd 12 task wakes a second, the agent 6.6, the X server
  1); the VMM thread takes 0.04 millicores. Under nested virtualization a
  guest wake costs about 150 µs of host time. Turning KVM's halt polling
  off changed nothing (9.08, 9.22 and 9.01 millicores with it on, off and
  on again).

Waking, time to the wake and then three commands (`ls`, `git --version`
and a Python import), on the same desktop sandbox:

| From | Wake | First command | Next two |
| --- | --- | --- | --- |
| Compressed | 0.07 s | 0.266 s | 0.049, 0.082 s |
| Saved, VM process ended, image in the host's page cache | 0.32 s | 0.396 s | 0.117, 0.053 s |
| Saved, image read from disk | 0.31 s | 0.454 s | 0.116, 0.051 s |

So an idle sandbox costs memory only until it is saved; from then its VM
process can end at once whenever another sandbox needs the room, and it
wakes in well under a second. Placement and host groups now count that
memory as free, as the host's admission does (ADR 14): before, a host
full of saved, idle sandboxes looked full to placement, which refused
creates the host would have made room for, and grew its group for them.
Compressing every idle sandbox would save only physical memory that
admission frees on demand anyway, and costs 2 s of compressing each time
a sandbox goes idle; memory pressure still compresses before it ends a
VM process.

Starting programs only when first used would pay little, so the guest
starts them as before:

- envd serves only E2B clients (Opengeni's sandboxes use the agent, ADR
  21), and the X server only a desktop in use. Starting each on first use
  would save 7.9 and 7.6 MiB of a paused sandbox's memory and 12 and 1
  of its 60 wakes a second while it is awake. The host frees that memory
  on demand once the sandbox is saved, and the processor time is spent
  only in the 10 s before it pauses. In exchange an E2B create would wait
  for envd to start, and the guest's readiness and restore notices, which
  wait on envd, would depend on who created the sandbox.
- Dropping the guest's page cache when it goes idle would cut 70 MiB, but
  under memory pressure the host compresses the same sandbox to 28 MiB, and
  every wake would then run its first commands cold.

## Fleet decisions

Phase 3, measured on 2026-10-17 by `compute-fleet`'s budget test
(`FLEET_BUDGET_PRINT=1 cargo test --release -p compute-fleet --test budget
-- --nocapture`), release build on one core of an Apple M4 Pro. The fleet
has 5,000 hosts of 384 GiB in 3 zones and 2 memory-image classes, ready
clones of 8 shapes, and 500,000 sandboxes placed one at a time. Each row
times one decision in the service's memory; a real request adds its store
round trips and the proxy hop on top.

| Decision | Count | p50 | p99 | Max |
| --- | --- | --- | --- | --- |
| Create: place and reserve, fleet filling up | 500,000 | 0.42 µs | 1.0 µs | 58 µs |
| Create: place, 98 % of hosts full | 20,000 | 0.17 µs | 0.46 µs | 8 µs |
| Create: no host has room by the view (every pool walked, then one asked anyway) | 2,000 | 11 µs | 17 µs | 31 µs |
| Renewal: a host's capacity into the view | 15,000 | 0.50 µs | 0.96 µs | 19 µs |
| Wake: find the owner | 200,000 | 0.21 µs | 0.50 µs | 105 µs |
| Recovery: one pass over every host's renewal count | 200 | 90 µs | 163 µs | 343 µs |
| Host lost: clear its sandboxes (about 100) | 200 | 20 µs | 33 µs | 41 µs |
| Host back: reconcile what it lists (about 100) | 200 | 9 µs | 15 µs | 16 µs |

The test fails if any p99 reaches 1 ms (20 ms in a debug build). The
recovery pass runs every 250 ms, so watching 5,000 hosts takes under 0.1 %
of one core.

The protocol simulation (`tests/protocol.rs`) passed 1,000 seeds of each
of its two runs (`FLEET_SIM_PRINT=1 FLEET_SIM_SEEDS=1000 cargo test
--release -p compute-fleet --test protocol`, 216 s on a 16-core desktop):
16 hosts and 600 sandboxes for 600 s with clocks up to 0.05 % off, and 8
hosts and 200 sandboxes for 300 s with clocks up to 1 % off, the most the
lease terms allow. Both run under partitions, lost and late messages,
agent and guard stalls and restarts, suspends, power losses (some for
good), stuck freezes and kills, and leader failovers. The guard plans with
each VM's group, so VMs marked as their sandbox's only copy run on past
the deadline, agent restarts leave marks orphaned until recovery, groups
sometimes cannot be listed, and guards hand over to the next one. One
sandbox in ten is a runner, which never sleeps and is archived only to be
handed off. Over the 2,000 runs:

| | 16 hosts, 0.05 % | 8 hosts, 1 % |
| --- | --- | --- |
| Hosts given up on and their sandboxes recovered elsewhere | 47,901 | 18,830 |
| Adopts from an archive | 1,354,514 | 429,240 |
| Moves while asleep | 525,806 | 115,750 |
| Writes fenced (a former owner's archive refused) | 380 | 179 |
| Watchdog reboots (a guard that could not stop its VMs) | 10,863 | 4,687 |
| VMs ended by the guard or a host's kill | 10,499 | 4,022 |
| Suspends | 9,556 | 4,264 |
| Registration answers that arrived after a copy was sent again | 15,468 | 6,599 |
| Guard hand-overs | 39,988 | 10,267 |
| Steps only copies ran past their host's deadline | 2,950,524 | 696,931 |
| Steps VMs ran with their mark orphaned | 9,483,464 | 2,514,339 |
| Hosts that died for good / sandboxes lost with them (never archived) | 3,831 / 12,525 | 1,692 / 4,071 |
| Least time a given-up host's other VMs had been stopped when the service gave up | 4.80 s | 4.69 s |

The terms leave 1.98 s and 1.67 s to spare at those clock errors (the
term and margin, less the term and watchdog on the slowest host clock);
the simulation counts no time to stop the machine. No sandbox ran on two
hosts or under an older epoch in any run, no pointer's stamp went back,
no VM marked as its sandbox's only copy ran while the service held an
archive pointer for it, and every lost sandbox had never been archived
and last ran on a host that died. Most lost sandboxes are runners and
sandboxes that never took a checkpoint, which have nothing to be
recovered from.

Mutation checks: dropping the rule that a not-found answer must come
after the create it might have overtaken runs one sandbox on two hosts at
seed 247, and letting the sleep hook skip the freeze does so at seed 1.
Making every registration copy a new attempt fails the lease's unit test
for a registration answered after copies were sent again, and the
simulation then never sees such an answer count. Starting a VM with the
mark its group was left with fails at seed 1. An archive that does not
clear the mark of the sandbox's running VM fails too, and a guard that
keeps feeding the watchdog but never stops anything runs a VM after its
host was given up on.

## Checkpoints

Measured on 2026-10-17 by `save_wake`'s
`a_checkpoint_of_a_running_guest_brings_it_back_on_another_host` (release
build, real Firecracker, `COMPUTE_TEST_PROFILE=nested`) on one Azure
Standard_D32ds_v5 in norwayeast: 32 vCPUs, 128 GiB, nested virtualization,
the state root on XFS so the disk clone shares every extent. The sandbox has
2 vCPUs and 512 MiB, runs a program holding a sum in memory and has written
files; it is checkpointed every 4 seconds, and a second agent then adopts it
from the store under a later owner epoch.

The pause is the time the guest stood still: from asking Firecracker to
pause until its resume returned (`compute.paused_us`). The step is the whole
checkpoint, including the upload. Five runs:

| Checkpoint | Pause p50 | Pause range | Step p50 |
| --- | --- | --- | --- |
| First: a whole image | 122 ms | 112 to 154 ms | 2.58 s |
| Next: a diff merged into the last image | 131 ms | 112 to 147 ms | 1.54 s |

Merging a diff into the last image used to happen while the guest was
paused, which made the diff's pause about 261 ms, twice the whole image's.
The guest now runs again as soon as the snapshot is written and its disk is
cloned; the merge and the upload run while it works. What is left in the
pause is Firecracker writing the snapshot, the disk's sync and the clone.

In every run the adopting host woke the sandbox from the checkpoint with
its program still running and its sum and files as they were at the
checkpoint (in 933 ms in the run that timed it); what the guest wrote after
it (a file on disk and one in memory) was lost, as it should be, and the
first host's next checkpoint was fenced off and dropped its copy.

Since 2026-10-19 an adopt after a host loss no longer restores the copy's
memory: a host restores memory only when the control service says the copy
is whole, as after a hand-off, and otherwise boots the sandbox from the
copy's files with its programs ended (ADR 18). The runs above adopt with
`whole`, so they measure the memory restore a move or drain still uses.
The host also asks the guest to
sync its disks before each pause. The host-loss rows of the end-to-end
suite below measure the boot from files.

## Multi-host fleet on GCP (2026-10-17)

Measured on 2026-10-17 by `compute-control`'s `cloud` tests (release
build) against a fleet deployed by `lab/fleet-gcp.sh` in GCP
europe-west4-a: the control service and its Postgres store on one
n2-standard-4, and a managed instance group of n2-standard-8 hosts (8 vCPUs,
32 GiB, nested virtualization, 24 GiB of 2 MiB huge pages for VMs, the
state root on a 250 GB pd-ssd with XFS), starting at 3 and allowed 5. The
service grants 10-second leases, archives go to one GCS bucket, and every
host runs the cut-off guard with a 3-second watchdog. Each test sandbox
runs a beater, a shell loop holding a count in memory and sending it over
UDP 20 times a second to a witness in the test, which records when each
beat arrived and from which host. A program kept across a move or a
restore counts on from where it was; a sandbox running on two hosts at
once would send beats from both.

**Moves.** A 1-vCPU, 512 MiB sandbox was put to sleep down to object
storage and moved twice, through three hosts. Each time the new host woke
it with its file and its beater as they were, and no beat came from the
old host after the first from the new one.

| Move | Sleep and move | Wake and first command | Count |
| --- | --- | --- | --- |
| First | 11.4 s | 1.33 s | 11, then 12 |
| Second | 5.6 s | 3.70 s | 23, then 24 |

**A host cut off from the service.** A firewall rule cut one host off from
the service but not from the witness, 25 seconds after its sandbox
(checkpointed every 10 seconds) started beating. Two runs:

| Run | Last beat from the cut host | First beat from the new host | Gap | Cut host live again |
| --- | --- | --- | --- | --- |
| 1 | 6.69 s after the cut | 20.6 s | 13.9 s | 71 s |
| 2 | 6.71 s after the cut | 20.3 s | 13.6 s | 70 s |

The cut host's VM stopped within its 10-second lease (the guard froze it
once its last renewal ran out), and the sandbox ran elsewhere only some 14
seconds later, from its last checkpoint: it never ran on two hosts at once.
The service reset the cut host's instance before giving up on it, and the
host registered again about 70 seconds after the cut.

**A host that dies.** Three sandboxes, each checkpointed every 15
seconds, were gathered on one host by moves, and after 35 seconds that host
was ended at once (no shutdown, nothing saved). Each came back on another
host from its last checkpoint, its beater counting on from there:

| Sandbox | Back after the kill | Work lost (beats ÷ 20 a second) |
| --- | --- | --- |
| 1 | 69 s | 9.8 s |
| 2 | 76 s | 17.0 s |
| 3 | 85 s | 20.0 s |

What each lost is what it did since the capture of its newest checkpoint
in the store; the test allows a period plus 5 seconds. The period is when
checkpoints are due, not a bound on that loss (ADR 18): the recovery point
is the age of the newest published capture, which each sandbox's status
reports. "Work lost" here counts the beats lost and divides by the
beater's nominal 20 a second. Its shell loop beats a little slower than
that, so the real time lost was somewhat longer; the test now also times
the loss from when the witness received the old host's beats, and checks
the larger of the two. The host was
powered off from inside (`sysrq o`), and GCP went on reporting its instance
as stopping for a while: the service's first fence once the lease had run
out, an instance reset, was refused (`RESOURCE_NOT_READY`), and the next,
12 seconds later, found the instance stopped, which counts as fenced. The
service gave up on the host about a minute after the kill. The test then
woke the three sandboxes one after another with a command each, from object
storage, 7 and 9 seconds apart. A host that is merely cut off is fenced at
once, as the table above shows.

**Scale-out.** Busy 1-vCPU, 2 GiB sandboxes were created every 8 seconds,
37 in all, two more than the 3 starting hosts' 73,216 MiB of free memory
holds. The service asked for a host when spare memory fell below 30 per
cent of the group's; the new host was live 325 seconds in, after 31
creates, and all 37 creates succeeded, on 4 hosts. Until then spare memory
never read below 13,824 MiB, room for six more sandboxes, so the group grew
before it ran out. That run read spare memory only after each create; the
test now reads it every second while the creates go on, and fails if it
falls below one more sandbox's before the new host is live.

**What the runs found.** Two defects showed only on fresh cloud hosts and
are fixed with regression tests:

- At boot systemd had not yet enabled the cpu controller at the cgroup
  root, so the agent could not create its VMs' parent group (ENOENT). It
  now enables the memory and CPU controllers in every group above it.
- A move named its target host's renewal before handing the sandbox off,
  and a hand-off longer than the host's request window made the adopt too
  old to accept. The service now takes the target's renewal at each try,
  and retries a named host that refused a request as expired.

The test setup itself had two faults, fixed in `lab/`: the hosts' lab
filesystem kept the 20 GB size of the image it came from on a 250 GB disk,
so placement saw under 7 GB free; and idle sandboxes slept and gave their
memory back, so the scale-out test now keeps each one busy.

## Admission gaps (2026-10-17)

Measured on 2026-10-17 on branch `feat/compute-gaps`, on one Azure
Standard_D32ds_v5 in swedencentral: 32 vCPUs and 128 GiB, a VM with nested
virtualization, its local temporary disk as XFS for the state root, and
Azure Blob storage in the same region. Host kernel 7.0, guest kernel
6.18.54, Firecracker v1.17.0 under its jailer. The smoke guest image, as in
the gate.

### Huge pages and free page reporting

A 1 vCPU, 2 GiB sandbox on the nested profile; its guest touched 1.5 GiB
and exited, and the host's huge-page pool was read from `/proc/meminfo`:

| VM | Before | Guest holding 1.5 GiB | 2 s after it freed it | 30 s after |
| --- | --- | --- | --- | --- |
| Booted | 182 MiB | 1724 MiB | 1582 MiB | 232 MiB |
| Restored from Saved | 152 MiB | 1522 MiB | | 226 MiB |

Firecracker maps guest memory as private anonymous huge pages in both
cases, so a range the guest reports free frees the whole huge pages inside
it. A balloon of 1500 MiB on the same VM, with the guest's memory full of
tmpfs data and page cache, took the guest's free memory from 868 to 56 MiB
and returned nothing to the pool (1716 MiB before, 1738 MiB after): it gives
back 4 KiB pages, and a huge page is freed only whole.

### Ready sandboxes and their fill booking

Four ready sandboxes of 1 vCPU and 512 MiB, 10 s after they were filled,
next to the non-zero part of their template's memory image (what a fill
books, with 64 MiB more):

| Profile | Template footprint | Each ready sandbox holds |
| --- | --- | --- |
| Bare metal | 131 MiB | 43 MiB |
| Nested | 145 MiB | 149 MiB (huge pages) |

On bare metal a restored guest maps its image and holds only what it
touches; with huge pages the pager fills what the guest touched before the
snapshot, rounded to whole huge pages. Either way a ready sandbox holds
less than footprint plus 64 MiB; nested hosts book fills whole anyway.

### Agent threads

The agent's async workers, blocking threads and concurrent compressions at
four settings, on the nested profile with Azure Blob storage. Each run
created 40 sandboxes of 1 vCPU and 512 MiB, wrote 96 MiB of random data and
92 MiB of text into each one's `/tmp`, put all 40 to sleep at Remote at
once, then woke them all at once and read the text back
(`compute-host bench --count 40 --level remote`). Agent processor time is
the agent process's user and system time over the whole run, so it
includes the creates and wakes; its average is that time over the run's
wall time.

| Workers, blocking, compressions | All 40 at Remote | Each at Remote, p50 | Remote wake, first byte p50 / p90 | Agent processor time | Processors on average | Agent threads at most |
| --- | --- | --- | --- | --- | --- | --- |
| 2, 66, 2 | 238 s | 146 s | 8.7 s / 9.0 s | 549 s | 2.2 | 73 |
| 4, 68, 4 | 152 s | 97 s | 5.0 s / 5.2 s | 576 s | 3.5 | 77 |
| 8, 72, 8 (the default on this host) | 110 s | 71 s | 3.1 s / 3.2 s | 614 s | 5.1 | 87 |
| 32, 512, 512 (the previous default) | 44 s | 33 s | 2.3 s / 2.4 s | 816 s | 15.0 | 561 |

Archiving is processor-bound: hashing and compressing each chunk, so the
number of compressions at once sets how fast sandboxes reach Remote. The
previous default archived 40 sandboxes in a third of the time by taking
half the host's processors from its sandboxes for most of a minute, and
spent a third more processor time doing it. The default keeps the agent
near a sixth of this host while a mass wake still reaches its first byte
in about 3 s. Archiving happens after a sandbox has been idle for minutes,
so a slower archive costs local disk for longer, not a user's wait;
`--compress-threads` raises it on hosts whose archives fall behind.

### Noisy neighbours

What the agent sets to keep sandboxes apart: each VM's cgroup gets
`cpu.weight` 100 per processor requested (`cpu_request_millis`; when this
was measured, all its vCPUs unless set lower, and since requests became
guarantees a tenth of each), `memory.low` at its memory request and no swap.
It sets no limit on disk or network bandwidth and no processor ceiling
beyond the VM's vCPU count.

One busy sandbox next to one other, on the same host as above with
networking on: a victim of 1 vCPU and 2 GiB measured alone, then again
3 s after an aggressor of 4 vCPUs and 4 GiB started a 45 s load. Each
number is the victim's, higher is better.

| What the aggressor ran | Victim's probe | Alone | Next to the aggressor |
| --- | --- | --- | --- |
| 4 processes spinning | `openssl speed sha256`, 16 KiB blocks | 1454 MB/s | 1448 MB/s |
| 4 processes copying 512 MiB buffers | copying a 512 MiB buffer 8 times in Python | 1.81 GB/s | 1.80 GB/s |
| `fio` random 64 KiB reads and writes, direct, 4 jobs at depth 64 | `fio` 4 KiB random reads, direct, depth 32 | 125,574 IOPS | 122,985 IOPS |
| the same | `fio` 1 MiB sequential writes, direct, depth 16 | 1382 MiB/s | 3819 MiB/s |
| 8 loops downloading a 1 GiB blob from the same region | downloading the same blob | 206 MiB/s | 199 MiB/s |

A single 4-vCPU sandbox cannot saturate this 32-vCPU host's processors or
memory bandwidth, and both sandboxes' disks are files on the host, so a
guest's direct I/O still goes through the host's page cache: the files fit
in it, and the sequential-write numbers vary with the host's writeback, not
with the neighbour. The network loop shared the host's link and lost 3 %.
A sandbox that writes more than the host caches, or saturates the link,
would slow its neighbours, since neither has a per-sandbox limit.

Processors are where neighbours collide first, so the weights were
measured with 16 aggressors of 4 vCPUs each spinning on every vCPU, twice
the host's processors, the host 99 % busy during each probe:

| Victim | Aggressors' request each | Alone | Next to the aggressors | Share of alone |
| --- | --- | --- | --- | --- |
| 4 vCPU, weight 400 | 4000 millis, weight 400 | 5812 MB/s | 2561 MB/s | 44 % |
| 4 vCPU, weight 400 | 1000 millis, weight 100 | 5815 MB/s | 5338 MB/s | 92 % |
| 1 vCPU, weight 100 | 4000 millis, weight 400 | 1456 MB/s | 671 MB/s | 46 % |

With equal requests per vCPU the victim gets close to its weighted share:
400 of 6800 weight is 1.9 of the host's 32 processors, 47 % of its 4 (and
49 % for the 1-vCPU victim). Sandboxes that request less than
their vCPUs give way: against aggressors requesting a quarter of theirs,
the victim kept 92 % of its speed. A processor request is a guarantee
under contention, not a cap, so a sandbox requesting little still runs at
full speed on an idle host.

## Sandbox images (2026-10-17)

Measured on 2026-10-17 at `588e229ff` on branch `feat/compute-e2b`, on one
GCP n2-highmem-32 with nested virtualization in europe-west4-a, `nested`
memory profile. Each sandbox has 1 vCPU and 512 MiB and runs our init and
envd. Images were pulled anonymously from Docker Hub and GHCR.

Building an image:

| Image | Content | Layers | Pull | Unpack | ext4 | Id | Total |
| --- | --- | --- | --- | --- | --- | --- | --- |
| alpine:3.20 | 23 MB | 1 | 0.96 s | 0.10 s | 0.08 s | 3.3 s | 4.4 s |
| busybox:1.37 | 18 MB | 1 | 0.93 s | 0.07 s | 0.06 s | 3.3 s | 4.4 s |
| ghcr.io/cloudgeni-ai/opengeni-sandbox:0.20.0 | 1.66 GB | 18 | 9.3 s | 16.8 s | 4.5 s | 3.0 s | 34.3 s |

Each file is 6 GiB and sparse. "Id" is the BLAKE3 digest of the whole
file, holes read as zeros, so it costs the same for small and large
images.

From the guest's side:

| Image | Create until envd answers | Wake from Saved until envd answers |
| --- | --- | --- |
| alpine:3.20 | 730 ms | 60 ms |
| busybox:1.37 | 727 ms | 61 ms |
| opengeni-sandbox:0.20.0 | 745 ms | 49 ms |

A create is a cold boot here: these sandboxes had no template. The first
create naming an image the host lacked took 3.1 s, from a store on the
same disk, most of it checking the 6 GiB file against its id.

## The E2B front door (2026-10-17)

Measured on 2026-10-17 with `conformance/e2b/run.sh` at `dd50cbedb` on
branch `feat/compute-e2b`, on the same GCP host as above (`nested`
profile), with the control service, its front door on HTTPS and one host
agent all on that host, so there is no network between them. The client
is the unchanged E2B JS SDK 2.56.0. The `base` template is
`opengeni-sandbox:0.20.0` at 2 vCPUs and 1,024 MiB, with a ready pool of
one. All 30 SDK checks, the 10 header-routed ones, the 12 checks of the
E2B client Opengeni uses and the 16 `ecw` smoke scenarios passed.

| What the SDK timed | Median of 5 or one run |
| --- | --- |
| `Sandbox.create` from a ready clone | 14 ms (12 to 17) |
| `Sandbox.create` until its first `commands.run` returns | 80 ms (76 to 88) |
| The run's first create (cause not broken down) | 856 ms |
| `Sandbox.connect` to a running sandbox | 2 ms |
| `sandbox.pause()`, complete when it answers (saved to disk) | 256 ms |
| `Sandbox.connect` resuming a paused sandbox | 68 ms |
| A command to a paused sandbox with auto-resume | 93 ms |
| A command to a sandbox the host saved to disk on its own | 81 ms |

A create answers once envd in the clone has its own environment and
access token, so a create from the pool is the API's own work; the
first command adds a TLS connection and envd's process start. In the
guest, envd used 22.1 MiB of resident memory, and the guest as a whole
144 MiB of its 1,024 MiB (`free`, used). A sandbox left with only a
background command, its stream let go, was paused by the host 44 s later:
ten seconds idle, after the guest stopped counting as busy on processor
or disk.

Building the two images for the run, from the registries, with the
store upload:

| Image | Content | Layers | Pull | Unpack | ext4 | Id or store | Total |
| --- | --- | --- | --- | --- | --- | --- | --- |
| busybox:1.37 (bash and `user` added) | 18 MB | 1 | 0.95 s | 0.15 s | 0.07 s | 3.7 s | 4.9 s |
| opengeni-sandbox:0.20.0 (`user` added) | 1.66 GB | 18 | 9.8 s | 17.1 s | 4.6 s | 3.0 s | 35.2 s |

## An Opengeni session on compute (2026-10-17)

The proof ADR 20 asks for. An Opengeni development stack (API, worker
and web on a laptop in Norway, branch `feat/opengeni-e2b-endpoint` at
`f2c3868a7`) ran with `OPENGENI_SANDBOX_BACKEND=e2b`, a timeout of 900 s,
`OPENGENI_E2B_TIMEOUT_ACTION=pause` and auto-resume, against the control
service's E2B front door over HTTPS with a test certificate authority. The
fleet ran on one GCP n2-highmem-32 with nested virtualization in
europe-west4-a (one host agent, `nested` profile, local NVMe), with the
Azurite emulator on the same host as its object storage. The sandbox image
was `ghcr.io/cloudgeni-ai/opengeni-sandbox:0.20.0`, built into a bootable
image by compute's OCI image builder; each sandbox had 2 vCPUs and
1 GiB. A hosted model drove the session from two user messages.

| What | Result |
| --- | --- |
| Create (Opengeni's provision step, workspace root included) | 500 ms |
| Commands (`uname -a`, write and read a file under `/workspace`, start `python3 -m http.server 8000` in the background, `curl` it) | all exit 0; the first answered 1.7 s after the create finished, later tool calls took 71 to 111 ms, the commands themselves 62 to 104 ms |
| Preview port: `https://8000-<id>.<domain>/notes/fabric.txt` from the laptop | 200 with the file, 144 to 155 ms |
| Idle during the session | the agent paused it after its idle delay (2.3 ms), saved it locally (diff snapshot, 238 ms) and archived it (18.4 MB uploaded, 5.4 s) while the model was not calling it |
| Timeout | E2B's pause at 900 s asks for at least `saved`; the sandbox was already saved and archived, so the agent only released the paused VM (a `drop` step, 21 ms), leaving it `archived` with its local copy kept as a cache |
| Resume on the next message (Opengeni's provision, `origin: resumed`) | 230 ms seen from the laptop; the restore took 80 ms on the host, from that local copy: memory was served by the pager from local disk (`compute.memory.source` `pager`, not `remote`), so nothing was read from object storage |
| After the resume | the file still read `hello from the fabric`, the same server process (pid 901) still ran and answered; the first command itself took 91 ms, but its output reached Opengeni about 0.9 s after the resume finished (not broken down further) |

So this session exercised every level up to `archived`, but its wake read
only local disk. Waking from object storage, where the pages come from
the archive, is measured in the comparison with Agent Sandbox on GKE
(its Activation and Sustained activations tables, `remote` rows).

The run found two adapter defects, fixed on the Opengeni branch and
described in ADR 20: terminal commands never finished, and the workspace
root of this image was not writable by E2B's default user. Before the
fixes, the first turn hung until the sandbox's timeout and then failed
with "the sandbox is still transitioning". Opengeni has no tool that gives
the model a preview link, so the model could not hand one out; the
address above is the one the adapter's exposed-port lookup returns.

## Comparison with Agent Sandbox on GKE (2026-10-17)

The method is in `benchmark.md`; the harness in `lab/compare/`. Measured on
2026-10-17 in GCP europe-north1-a, every machine an Intel Cascade Lake N2:

- **Opengeni compute:** one n2-standard-16 (16 vCPUs, 64 GiB) with nested
  virtualization, its two local NVMe disks as one XFS for the state root,
  GCS in the same region for the archived and remote levels. Ubuntu 24.04,
  host kernel 7.0, guest kernel 6.18.54, Firecracker v1.17.0 under its
  jailer, the host agent built from `feat/compute-lab` at `2fc5fae85` with
  the nested profile (24576 huge pages of 2 MiB, 48 GiB). Reached through
  its own socket, relayed over one TCP hop to the client.
- **Agent Sandbox on GKE:** a Standard zonal cluster, GKE
  1.36.4-gke.1391002 with the managed Agent Sandbox and Pod Snapshot
  add-ons, containerd 2.2.7, Container-Optimized OS with kernel 6.12.105,
  gVisor (`runsc` google-972768331). Sandboxes on one n2-standard-16 node
  in a gVisor pool; the router (`sandbox-router-go` v1.0.7, two replicas)
  and the add-ons' own pods on one n2-standard-4 system node. Pod
  Snapshots go to a hierarchical-namespace GCS bucket in the region.
  Reached through the Kubernetes API and the router's internal load
  balancer.
- **Client:** an n2-standard-8 in the same zone, Bun 1.4.3.
- **Sandbox:** 2 vCPUs and 1 GiB at most, 0.25 vCPU and 512 MiB
  guaranteed, the same Ubuntu 24.04 files on both. Their warm pool holds
  10 pods; our ready pool 10 copies.

Each latency row is three runs of 30 measured operations after 5 warm-ups,
one at a time with a second between them, timed by the client from its
first request to the first byte of output. "echo" is `echo`; "state" is a
Python program that prints a file the sandbox wrote before it rested, and
the client checks the text. p50/p90/p99 over the 90 samples (60 for Pod
Snapshots: 20 per run); the spread is the p50 of each run.

### New sandboxes

Create until `echo` answers in the new sandbox:

| Start | Opengeni compute | Agent Sandbox |
| --- | --- | --- |
| Cold: no ready copy, no template | 1.25/1.30/1.35 s (a boot) | 2.02/2.93/3.85 s (a new pod) |
| From a template | 141/149/156 ms (a restore) | no such start |
| From a warm pool of 10 | 17/20/35 ms | 236/591/1840 ms |

- Ours from the pool is a resume of a ready VM; theirs is a SandboxClaim
  the controller binds to a running pod (Ready about 230 ms after the
  claim, of which about 20 ms is the API write). Their tail is the API
  server and controller: in 13 of 90 claims the claim took over 500 ms.
- Cold, theirs schedules a pod and starts gVisor and the runtime server
  (images already on the node); ours boots the guest kernel.

### Activation

| Resting state | Opengeni compute, echo | Opengeni compute, state | Agent Sandbox, echo | Agent Sandbox, state |
| --- | --- | --- | --- | --- |
| Running | 7.7/8.0/9.5 ms | 19/21/22 ms | 6.8/8.6/11 ms | 23/27/30 ms |
| Paused | 8.7/9.0/17 ms | 20/22/29 ms | no such state | |
| Saved (local disk) | 82/88/96 ms | 96/107/158 ms | no such state | |
| Archived (local disk and object storage) | 87/157/168 ms | 95/162/179 ms | no such state | |
| Remote (object storage only) | 548/586/747 ms | 541/571/1070 ms | | |
| Suspended to a Pod Snapshot (object storage) | | | 2.08/3.02/3.43 s | 2.15/3.27/3.69 s |

The p50 of each run was within 10 % of the others in every cell (saved
echo 81 to 82 ms, Pod Snapshot echo 2.02 to 2.09 s) except Pod Snapshot
state, 2.04 to 2.49 s.

- A Pod Snapshot is the closest Agent Sandbox state to our remote level:
  nothing of the sandbox is left on the node, and its memory and files
  come back from object storage. Ours answers in 0.55 s there, theirs in
  2.1 s; ours wakes from local disk (saved, archived) in about 85 ms, a
  state Agent Sandbox does not have. Of their 2.1 s, about 25 ms is the
  patch that sets the sandbox running and the rest is until the new pod
  is Ready with an address.
- Running sandboxes answer at the same speed on both: the command path
  (our vsock exec service, their router and HTTP server) costs about
  7 ms. The state program costs 12 ms more on ours and 16 ms more on
  theirs, Python's start under Firecracker and under gVisor.
- Paused is ours alone: the VM is stopped with its memory kept, so it
  costs memory but no processor, and wakes in 9 ms.

### Sustained activations

Open-loop arrivals, each picking a resting sandbox at random, running
`echo` in it and putting it back to rest, as in `benchmark.md`: 60-second
steps with the first 10 seconds discarded and at least 40 measured
arrivals, every window carrying exactly the offered load. A first search
per state found the limit; the reported search then offered a fixed
ladder around it, each rate three times for the slow states and twice for
the fast ones, each time with its own arrivals. A rate holds when every
repeat had no failed activation, every sandbox went back to rest, and p99
from the scheduled time stayed under the bound. One host (theirs: one
sandbox node) does all of it.

| Resting state | N | Bound | Sustained | Worst repeat there, p50/p99 | Next rate up |
| --- | --- | --- | --- | --- | --- |
| Ours, running | 40 | 1 s | at least 300/s | 8.1/16 ms | 500/s client-limited: no errors, p99 21 ms |
| Agent Sandbox, running | 40 | 1 s | at least 500/s | 6.4/14 ms | 1000/s client-limited: no errors, p99 65 ms |
| Ours, paused | 40 | 1 s | 80/s | 8.2/15 ms | 90/s: 8 `host_full` errors |
| Ours, saved (local disk) | 300 | 1 s | 0.8/s | 170/751 ms | 0.9/s: p99 1.07 s in the second repeat |
| Ours, remote (object storage only) | 150 | 3 s | 0.4/s | 643 ms/1.14 s | 0.5/s: p99 3.1 s in the first repeat |
| Agent Sandbox, Pod Snapshot | 60 | 8 s | 0.5/s | 4.6/7.5 s | 0.6/s: p99 8.8 s in the second repeat |

Each held repeat measured 40 to 25,000 arrivals; at 40, p99 is the
slowest of them, so one slow activation fails a repeat.

Per host, per host vCPU and per dollar-hour of on-demand host time
(europe-north1 list prices read from the Cloud Billing catalog on the
day: our host with its two local SSDs and boot disk $0.961 an hour, their
sandbox node with its boot disk $0.886 an hour; their system node and the
zonal cluster fee, $0.329 an hour, are a fixed cost per cluster):

| Resting state | Per host | Per vCPU | Per $1/h of host | Including the cluster's fixed cost |
| --- | --- | --- | --- | --- |
| Ours, paused | 80/s | 5.0/s | 83/s | |
| Ours, saved | 0.8/s | 0.050/s | 0.83/s | |
| Ours, remote | 0.4/s | 0.025/s | 0.42/s | |
| Agent Sandbox, Pod Snapshot | 0.5/s | 0.031/s | 0.56/s | 0.41/s with one sandbox node |

- **Running** is the command path alone, and both systems went past
  what 40 sandboxes let the client offer: a step is client-limited when
  an arrival finds every sandbox busy and nothing failed. At 500/s ours
  had no errors and p50/p99 9.3/21 ms, but 35 of 25,000 arrivals found no
  free sandbox; theirs held twice, at worst 6.4/14 ms. At 1000/s theirs
  had 1,638 such arrivals and p99 65 ms. Both run commands in running
  sandboxes at 300 to 500 a second or more on one host, theirs a few
  milliseconds faster under load. Ours pays one TCP connection per
  request through the lab relay; theirs reuses HTTP connections.
- **Paused** stops at the host agent's disk admission, not at the
  hardware: a running sandbox books room for its next save and for its
  disk to grow (about 9.3 GB here), a paused one only for its save (about
  4.65 GB). When a sandbox pauses, what it no longer books stays booked
  until the agent's next disk reading, once a second, since only a reading
  shows what the VM wrote. Each wake-and-pause therefore holds about
  4.65 GB for up to a second; at 90 a second that, with the 40 sandboxes'
  own bookings, passed the 733 GB the disk had free, though the disk was
  3 % used. The processor was not the limit: p99 was still 15 ms.
- **Saved** is bounded by the local disks. Each activation reads the
  memory image back (about 220 MB with the disk's changed blocks) and the
  rest writes a diff snapshot and merges it (about 160 MB, 360 ms); at
  1/s the NVMe array was a third busy and I/O pressure about 10 %, and
  saves queued behind wakes. The 48 GiB of huge pages in the nested
  profile leave about 13 GB for the page cache, too little to keep 300
  images cached, so every wake reads from disk; a host with fewer huge
  pages would serve repeat wakes from memory.
- **Remote** is the counterpart of a Pod Snapshot: each activation
  fetches the sandbox from object storage, and putting it back to rest
  saves and uploads it again. One host holds 0.4 a second against a 3 s
  bound (twice the state program's unloaded p99 of 1.07 s, rounded up),
  with p50 0.6 to 0.7 s and p99 at most 1.14 s. At 0.5/s 39 of the first
  repeat's 40 activations took at most 1.1 s; one took 3.1 s, of which a
  fetch from object storage was 2.6 s (it is usually 0.5 s), while about
  fifteen re-uploads of other sandboxes were in flight. Because each
  state is judged against its own unloaded p99, ours is held to a bound
  less than half of Pod Snapshot's. An exploratory observation, not
  confirmed with repeats: no remote step we ran, in either search, had a
  p99 over 3.5 s, up to a single window at a nominal 1/s in the first
  search, so against Pod Snapshot's 8 s our remote rate per host may well
  exceed their 0.5/s per node; an equal-bound search was not run.
- **Pod Snapshot** on one sandbox node holds 0.5 restores a second, each
  followed by a new snapshot when the sandbox goes back to rest, with p50
  rising from about 2.7 s at 0.3/s to 4.6 s at 0.5/s. The bound is 8 s, twice
  the state program's unloaded p99 of 3.69 s rounded up.

A first, single-repeat search with unconditioned Poisson arrivals had put
Pod Snapshot at 0.4/s and our saved and remote levels at 0.9 and 0.8/s;
its steps carried from 0.52 to 1.2 times their nominal load by chance,
which the method now rules out.

Caveats: our host is a nested VM, which costs every VM exit; a metal
host was not available in the region (no C3 metal quota). The nested
profile's huge pages are sized for density, not for the saved rate. The
lab host's 256 GB swap file was removed before these runs, which raised
the agent's disk budget. Every rate search first waits two minutes after
putting its N sandboxes to rest, so their writes and uploads are done.
The client widened its local port range for ours (one TCP connection per
request through the lab's relay; in production the socket is local).

## Opengeni end to end on GCP (2026-10-18)

The suite in `compute/e2e` (its README has the steps and checks). Method:
`env.sh up` in project-scoped resources in europe-west4-a: three
n2-standard-8 hosts with nested virtualization in a zonal group that
compute-control grows (hosts have no public address; Cloud NAT), an
n2-standard-32 stack VM (Ubuntu 24.04, kernel 7.0 gcp, 500 GB SSD) running
k3s 1.36 with the Opengeni chart at the compute commit: API, worker (turns
and control), web, relay, Postgres (`max_connections=500`), Temporal, NATS
with auth callout, Garage and `computeControl` (its own schema and role,
two replicas, API over TLS, host endpoint as a NodePort, link signing key,
the team link pointing at the API's agent gateway); Caddy in front with
Let's Encrypt certificates on sslip.io names. Opengeni runs with
`OPENGENI_SANDBOX_BACKEND=compute`, desktop enabled, and the managed
deployment's sandbox rollout controls (turn-owned sandbox leases, lazy
provisioning). The model is an Azure OpenAI deployment made for the runs
(`gpt-5.6-terra`, GlobalStandard). The suite drives sessions through the
public API with real model turns, reads the control service's own API for host and
sandbox facts, and finishes with a Playwright pass in the web app.

Opengeni's images are built on the stack VM from the development branch of the
backend, merged with the agent's compute mode branch; the sandbox images
come from the same checkout, so the agent in each sandbox is the one built
from that commit. Results carry the commits as `backend+agent`.

| run (UTC) | Opengeni | compute | passed | failed | first failure |
| --- | --- | --- | ---: | ---: | --- |
| r1 13:43 | 087c9cb83 | 171ffa83a | 3 | 1 | create: MCP tool startup got HTTP 500; Postgres was at its 100 connections (Temporal holds about 47). Fixed: `postgres.args` in the chart, 500 in the e2e |
| r2 13:46, r3 14:05, r4 14:25 | 087c9cb83, f973bd193 | 171ffa83a, 4dd28c3b3 | 3 | 1 | create: "creating a compute sandbox needs its lease identity". The deployment had sandbox ownership off (the chart's default), so the SDK created the sandbox without the lease; the e2e now sets the managed deployment's rollout controls |
| r5 14:46 | f973bd193+057cd2c06 | fec5f6e4d | 3 | 1 | create: the sandbox was created (17.0 s from the provision start to `sandbox.box.created`, the gateway logged the host linked and the agent's session opened), then the first file write failed: the agent refuses a transfer whose session epoch is 0, which the backend sends |
| r6 14:51 | the same, lazy provisioning off | fec5f6e4d | 3 | 1 | create: the same failure; eager provisioning does not change it |
| r8 15:38 | 1f341facf+e5441d3e1 | 6423207a7 | 10 | 9 | none before create: create (first turn 25.1 s), commands, files, git, browser, move (26.6 s to another host, files kept) pass; see below |
| r9 16:38 | 5ca485cef+734a3ba3a | ab08a672b | 8 | 12 | none before create: create (first turn 25.1 s), commands, files, git, browser pass; see below |
| r10 18:28 | 746756d73+af0b4552f | a89c70f53 | 10 | 11 | none before create: create (first turn 28.2 s), commands, files, git, port, browser, sleep-paused pass; see below |
| r11 20:23 | df78a13f3+af0b4552f | 53fe2cd59 | 13 | 10 | none before create: create (first turn 25.1 s), commands, egress, files, git, port, browser, sleep-paused (verified), move (32.3 s), connected-machine pass; see below |
| r13 21:51 | cf5152969+5faf66b21+6270b6eae | a1972ae1a | 21 | 3 | ui (desktop view too small in the dock; the e2e now maximizes it), delete (409 for 10 minutes; the cleanup row fails with it); every other check passes, the four sleeps verified in the journals; see below |
| r14 22:49 | 130eeb930+ac1951242+6270b6eae | 40a9c32dc | 24 | 0 | none; run-as is n/a (Opengeni cannot ask for it); see below |
| r15 23:06 | 8e8577dba | e53aa9512 | 24 | 3 | the suite's own host access (OS Login lacked `compute.projects.get`; fixed in the e2e); every product check passes |
| r16 00:51 | 41f1e7bae+58d022965+6270b6eae | b593c5e25 | 19 | 7 | ui desktop (the chart predated the relay's owner routing); vm-crash, move, host-loss, delete (a request in flight across a VM crash never ends); link-stream (the window was too short for two checkpoints under load); see below |
| r17 01:58 | 35d102db7+dc048ebe1+6270b6eae | 939d29e3b | 24 | 2 | vm-crash (the suite read the journal before the stream-end line), host-loss (the instance group recreated the host under its old name); both were check defects, fixed and passing in reruns; every product check passes; see below |
| r18 04:17 | 4da6a3229+971f1b9b6+6270b6eae | 167d351ea | 10 | 0 | none; a rerun of background, vm-crash, host-loss and delete on the link-lost fix; see below |
| r19 05:50 | 2c15dcf7d | 85708a8a7 | 8 | 6 | the first run of host-loss as a boot from files: the boot held, but the request in flight ended as a timeout (exit 124), not outcome unknown, and the check wrongly required the generation to rise across owners; sleep-saved and sleep-archived were woken by the reaper; three more failed only in the verifier (a suite defect, fixed); see below |

Checks after create were skipped through r6 because they need create.
In r8 (every request now carries a nonzero agent epoch) create and most
checks ran. What failed, from the host journals and Opengeni's events:
each sleep level (Paused, Saved, Archived, Remote) completed on the host
within seconds, but the next terminal command through Opengeni did not
wake the sandbox: the host resumed it only about 120 s later, when that
command's timeout fired, so every sleep check and the host-loss check
(which first archives) failed; the interactive terminal answered 409 (no
durable process authority); the desktop's computer session failed to
start (driver failed); a guest port relayed through the front door gave
up after 60 s; and deleting the session stayed at 409 ("still shutting
down") for 15 minutes. The background and desktop checks of r8 were
also too lenient or too strict and were corrected after it (background
commands are listed only while they run; the desktop needs a working
computer session and a screenshot). After the move, the host logged
repeated "more agent-link connections than a sandbox may hold" for the
same sandbox (124 times in 10 minutes). The run-as check
is not applicable: the backend and the agent support running as another
user, but Opengeni has no way to request it for a sandbox.

The port check of r8 and r9 was wrong: it opened `connect/8765`, which
reaches guest vsock port 8765, where nothing listens. A guest TCP port is
reached through the guest's gateway (`connect/57` with the header line
`tcp 8765`); the check does that from r10 on. The move check of r9 failed
because a sandbox is handed off only while it sleeps and the failed
sleep-remote check had left it awake (in r8 it was asleep by chance); the
check now puts it to sleep first.

r9 ran compute-control's versioned schema (`compute_schema`) for the first
time, over r8's database without a reset: both replicas started and all
three hosts registered again. In r9 the background command was listed
while it ran, but stopping it through Opengeni did not end it within
60 s; the terminal, desktop and delete failed as in r8; the UI pass failed
because the session page shows its Files, Terminal and Desktop tabs only
after "Open workspace" (fixed in the pass). The host journal explains
the sleep failures better than r8 did. From 16:39:32 to 16:45:13, right
after the background command started, the host ran the sandbox's
scheduled checkpoint about 110 times a second, each cancelled at once
(76,000 journal lines in six minutes); it stopped when a wake was refused
with "host full: disk, needed 8.1 GB, free 0" while the host's compute
disk had 481 GB free, so the host's disk booking had leaked. Later sleeps
(Saved at 16:47:23, which idle then took to Remote by 16:48:02) were
resumed by a request only at 16:49:24, again about 120 s after the
command that should have woken them.

r10 ran compute's fixes for those findings (the wake owed after a
sleep, restore notices ordered by owner epoch, the guest relay closing
fully, and the checkpoint and disk booking fix). In its host journals the
checkpoint loop, the "host full: disk" refusal and the "more agent-link
connections than a sandbox may hold" warning are gone; "guest not told of
its restore ... early eof" appeared once, for an r9 sandbox adopted from
its archive onto a freshly replaced host. The port check passed through
the gateway (2.1 s) and Paused woke in 0.1 s. Saved did not: the host
paused the sandbox and began a save, the suite's command arrived at
once, the host cancelled the save after 5.2 s and resumed the guest, and
the command was never answered (the client gave up after 293 s). The
guest's console shows why: each snapshot of a running guest (every
scheduled checkpoint and every save) drops the agent's control connection
for 0.4 to 1.7 s, and a command in flight then is lost. Ten minutes after
create Opengeni's maintenance revoked the live sandbox's enrollment as
stale (its lease's resume state no longer named the enrollment) and the
orphan sweep deleted the sandbox, so Archived, Remote, the move and the
host-loss check found no sandbox, and the delete stayed at 409 (a stale
browser holder and a direct holder still kept the lease). Stopping the
background command was accepted but nothing settled it; the desktop's
computer session failed in browserd ("interaction controller request
failed"); the API's PTY endpoint now refuses compute by design, so the
terminal check attaches a terminal viewer and speaks its relay PTY as the
web app does (from r10b on). The connected-machine check found the
machine listed as `display_unavailable`, which is how a headless machine
that is online is listed; the check accepts that from r10b on.

Two targeted runs on the r10 deployment followed (`ONLY=`, each under ten
minutes so the enrollment sweep above does not reach the sandbox). In
r10b (terminal, saved, archived, connected-machine) the terminal opened
its relay PTY but got no output: a scheduled checkpoint dropped the
agent's connection and the PTY channel with it. Saved passed only because
the sandbox had not yet gone to sleep when the command arrived, so the
sleep checks now wait for the level to settle before the first command
(2 s Paused, 15 s Saved, 45 s Archived, 60 s Remote), since compute
API does not report a sandbox's level. Archived hung as Saved did in r10.
Creating the Connected Machine's session without a first message got
422, so the check now starts the session on the machine with its first
message. In r10c (terminal, desktop, connected-machine) the terminal
passed (the typed command was echoed through the relay PTY) and so did
the Connected Machine: the same agent build enrolled on the stack VM was
online 3.0 s after connecting, ran a session turn and an exec, and still
answered an exec (0.1 s) after 90 s idle, never sleeping. The desktop
failed for a reason outside compute: browserd in the guest refused the
computer session with "This interaction runtime does not contain the
experimental CUA SDK". The sandbox images ask for an isolated Linux seat,
for which browserd chooses its CUA backend, and the CUA SDK it loads from
beside its binary is not installed in the images.

Three more targeted runs on that deployment, with the suite as revised
after an independent review (every check now asserts an effect only its
feature produces, and `suite/verify.ts` checks each sleep's level in the
host journals afterwards), changed the picture of the sleeps. In r10d
(19:36) commands (with a failing command's status and output kept),
egress, files and browser passed; browser now needed a browser tool result
carrying the random title of a page served in the sandbox. The background
command was read back by id after it finished, but stopping the long one
left its record `stopping` with no reconcile attempt and its processes
running in the guest, and the session then could not be deleted (409
"Stop this chat's background commands before deleting it"). In r10e
(19:45) paused, saved and archived failed in the verifier: each time the
host resumed the sandbox 1 to 60 ms after it paused it, with cause
`request`, while the suite had sent nothing yet, so the sandbox never
reached the level and the earlier sleep passes (r10's paused among them)
proved nothing. A scheduled checkpoint also dropped the agent's control
connection again. In r10f (19:50, terminal only) the relay accepted the
terminal and the typed input, but no output came back and the guest
console shows no terminal activity; r10c's terminal had passed on the same
deployment.

r11 was the first full run of the revised suite, with the backend's fix
for the stale-enrollment sweep (the sandbox lived through the whole
45-minute run). One of the three freshly rolled hosts did not start:
host setup asked for 13,637 huge pages right after the install had
unpacked the base image and got 12,331, and failed; after reclaiming the
page cache and compacting memory it reserved them all and the host joined.
The journals verify Paused: the sandbox paused at once and stayed paused
until the suite's command resumed it 2 s later. Saved, Archived and Remote
did not happen: each time the host paused the sandbox and took the save
(5.6 to 6.0 s, a diff snapshot), then cancelled it as it finished and
resumed the guest, with cause `request`, while the suite had sent nothing.
The suite's next command then found it running (its 32 MiB process was
intact, but it had never slept). The move's save, a minute after the last
command, did complete (Saved in 6.1 s, archived in 14.2 s, moved in 32.3 s).
For host loss the suite stopped the move's target: the control service fenced
it 2.3 minutes later and the sandbox came back on a third host (3.1 GB
fetched in 8.2 s, running 2.5 s later, its agent reconnected to Opengeni at
once, owner epoch 5). It came back from the copy the move had archived,
because the check's own sleep to Remote had been cancelled like the others,
so the file written after the move was missing and the check waited out its
20 minutes; it now fails as soon as the sandbox answers without the file,
and every sleep check waits for the host's own state (`GET
/v1/sandboxes/{id}/state`) to report the level with no step under way, and
holds it 3 s, before it sends the command that wakes it. Stopping the
background command again did nothing: the command ran out its 900 s and
exited on its own at 20:38:40. Deleting the session then stayed at 409
because a browser-session holder of the lease, whose heartbeat had stopped
at 20:25:59, still held it. The terminal failed for a reason in the e2e
environment: the chart's autoscaler keeps two relay replicas, the relay
pairs a stream's two dials in one replica's memory, and the e2e's Caddy
has no channel affinity (which `docs/deployment.md` requires with more
than one replica), so the viewer and the agent met only when both landed on
the same replica; the web app's Terminal tab passed in the same run. From
r12 the e2e runs one relay. The desktop failed as in r10c (the CUA SDK is
not in the images). The Connected Machine passed again, listed online at
every 5 s look through its 90 s idle with the same agent process.

From r13 the e2e runs the chart's default two relays and gives Caddy
(2.11.7) the channel affinity `docs/deployment.md` requires: a headless
Service of the e2e resolves every relay pod and Caddy hashes each dial's
`channel` query, so a stream's two dials meet in one replica. The chart's
own ingress has no setting for that affinity. The fleet checkpoints running
sandboxes every 60 s (`--checkpoint-every-s=60`), so every check runs
across checkpoints, and `FRESH=1` deploys on a new database. r13 (compute
6eafd93af, where only a request wakes a sandbox) passed 21 checks:

- Terminal through two relays (0.8 s), and the new checkpoint check: a
  viewer terminal printed 150 ticks a second apart and a `terminal/exec`
  command 110 alongside it while the host checkpointed the running sandbox
  three times (journal, 70 s apart); every tick arrived, the terminal was
  never quiet longer than 1.4 s, and the command's longest gap on the
  guest's clock was 2 s.
- All four sleeps, verified in the journals: each level reached (Paused
  0.3 s, Saved 6.6 s, Archived 16.0 s, Remote 19.1 s), no step began
  before the suite's request, and the wake that ended each (resume,
  restore, restore, fetch) was asked for over the agent link
  (`compute.wake.by=agent_link`), 0.03 to 0.07 s after the request. The
  32 MiB process lived through each with the same boot generation; the
  first command answered in 0.1 to 0.5 s, 10.6 s from Remote.
- Move in 35.2 s; host loss came back on another host from the archived
  copy under owner epoch 5 (stopped host fenced, 412 s in all); the
  background command stopped 61 s after the API's stop; the desktop API
  check decoded a 1024x640 frame; the Connected Machine passed.
- The host journals show no agent-link connection limit, no early-EOF
  restore notice, no "host full" refusal and no checkpoint loop; the
  guests' consoles show the agent reconnecting at once twice, one per move
  (move and host loss), not per restore.

The UI's desktop step failed because the dock's width draws the desktop as
a thumbnail; the suite now maximizes the dock first. Deleting the session
stayed at 409 for 10 minutes: the lease still had the agent's browser and
desktop holders (heartbeats stopped at 21:56 and 22:00) and a direct holder
made during the host-loss recovery that kept its heartbeat 8 minutes after
the check ended.

### r14: every check passes

r14 (22:49 to 23:04) ran on three freshly rolled hosts and a new
database (`FRESH=1`), with the backend merged with current main
(130eeb930, whose ancestors are the run-as branch ac1951242 and the agent's
compute-mode branch 6270b6eae) and compute 40a9c32dc (Rust 469570017, with the
pager's permissions fix). Rerun it with:

```sh
. p4.env   # PROJECT, PREFIX, LABELS, the three refs, the Azure account
compute/e2e/env.sh build && compute/e2e/env.sh fleet &&
  FRESH=1 compute/e2e/env.sh deploy && RUN=r14 compute/e2e/env.sh suite
```

Shapes: three n2-standard-8 hosts (nested virtualization, a 26.6 GiB huge-page
pool each), the n2-standard-32 stack VM with two API, two relay and two
compute-control replicas, checkpoints every 60 s. 24 checks passed and
run-as is not applicable; what each proves and how long it took:

| check | what it proves | r14 |
| --- | --- | --- |
| health, hosts, workspace | the API answers; three hosts are live in the fleet | 0.1 s |
| create | a session on the compute backend gets a compute sandbox and its first model turn runs a shell command in it | 22.1 s to the reply |
| commands | stdout, stderr and a nonzero exit status come back as the guest produced them | 0.3 s |
| egress | the sandbox reaches the internet (HTTPS 200) | 0.4 s |
| background | the agent's background command is read back by id with its output and status; a running one stopped through the API ends and its processes are gone | stopped in 8.7 s (61 s in r13) |
| files, git | write, read and list agree; git works in the workspace | 0.4 s each |
| terminal | a viewer terminal through the relay (two replicas, Caddy channel affinity) runs a typed command whose file appears | 0.8 s |
| checkpoint | a viewer terminal (150 ticks) and a command (110 ticks) stream without a gap across running checkpoints the journal shows | 2 checkpoints, quiet at most 1.7 s |
| port | a guest TCP port answers through compute's connect stream | 2.1 s |
| browser | the agent's browser tool loads a page served in the sandbox and returns its random title | 14.7 s |
| desktop | the agent opens a computer session, takes a screenshot, and the API's frame decodes to a real screen | 1024x640, 157 colours |
| ui | Playwright: the web app's file browser, terminal and desktop view | 64.8 s |
| sleep-paused, -saved, -archived, -remote | the host reached the level (state and journal), nothing began to wake it before the suite's request, the request woke it over the agent link (the journal step's `compute.wake.by` is `agent_link`), and a 32 MiB process kept its pid and memory under the same boot generation | reached in 0.3, 6.6, 15.2 and 19.0 s; first answer 0.1, 0.5, 0.5 and 8.3 s; each woken by `agent_link` 0.04 to 0.07 s after the request |
| move | a saved sandbox moves to another host and answers there with its files | 29.9 s |
| host-loss | a stopped host's sandbox comes back on another live host under a higher owner epoch, the old host fenced, from the archived copy | back in 280.9 s, owner epoch 3 to 5 |
| delete | deleting the session deletes its compute sandbox | 25.3 s |
| connected-machine | the same agent build enrolled on the stack VM comes online, runs a turn and an exec, and still answers after 90 s idle with the same process | online in 3.1 s |
| cleanup | the run's sessions are deleted and its enrollment revoked | nothing left |

The saved sleep's paged wake left the pager's `learned.json`, and no
pager logged "Permission denied" (it did once a second before compute's
fix). The host journals show no agent-link connection limit, no early-EOF
restore notice, no "host full" refusal, no stream protocol error and no
`madvise` EINVAL. The delete that stayed at 409 in r13 finished in 25 s.
The guest consoles cannot show the reconnects of this run: a VMM writes a
new console at each launch, so the minute copies keep only the last
launch, and the sandbox goes with the delete. From r15 the link-stream and
vm-crash checks count them on the host during the check.

### r16: the stock chart, every check

r16 (2026-10-19, 00:51 to 01:27) ran every check on three freshly
replaced hosts and a new database (`FRESH=1`). The backend was 41f1e7bae,
merged with the run-as branch 58d022965 and the agent's compute-mode branch
6270b6eae, and compute was b593c5e25. The relays ran as a stock install
has them: the chart's two replicas behind Caddy's plain reverse proxy, with
no channel affinity. Checkpoints ran every 60 s. Rerun it with:

```sh
. p4.env   # PROJECT, PREFIX, LABELS, the three refs, the Azure account
compute/e2e/env.sh build && compute/e2e/env.sh fleet &&
  FRESH=1 compute/e2e/env.sh deploy && RUN=r16 compute/e2e/env.sh suite
```

The shapes are those of r14: three n2-standard-8 hosts and the n2-standard-32
stack VM with two API, two relay and two compute-control replicas. 19
checks passed, 7 failed and run-as is not applicable. Two causes account
for six of the failures; the seventh was a check whose window was too
short.

- The deployed chart predated #4925, which lets any relay replica forward
  a viewer to the replica that owns its channel. The images had it, but
  the chart's relay lacked `OPENGENI_RELAY_ADVERTISE_IP`, so a viewer that
  reached the other replica waited forever. The web app's desktop view
  stayed on "Connecting..." while the API's own screenshot of the same
  desktop passed. With the chart carrying #4925 (compute a5f205ea2,
  same images, no affinity), terminal and ui passed in all three reruns
  (r16b, r16c, r16d): the desktop view drew 1422x888 frames, and the ui
  pass took 66.6 to 66.7 s.
- A request in flight when a sandbox's VM process dies never ends. The
  agent comes back on a new connection, but the request stays bound to the
  old one. It keeps a lease holder alive, so deleting the session answers
  409 for the whole 10 minutes of the delete check. It also asks the fleet
  to wake the sandbox every 5 s, which undid move's sleep to Saved and
  host-loss's sleep to Remote. Everything else vm-crash asserts held:
  - both writes were kept;
  - the boot generation went up by one;
  - the running process was gone, and the host raised a `programs_lost`
    alarm;
  - the VMM launched once and the agent connected once;
  - the old streams ended on host lines naming the sandbox, with no
    protocol error.
  The backend's fix is under review; vm-crash, move, host-loss, delete and
  background are rerun at its head.
- link-stream's data held (84 cycles, 336 MiB in and 672 MiB out, every
  sha256 matching, no reconnect), but the journal had only one checkpoint
  begin and end inside its 170 s window. Under that load a checkpoint took
  23 to 30 s, so the second ended at the window's edge. The check now
  transfers until the host's state has shown two checkpoints begin and end
  with a transfer after the second, and fails at 330 s. Its window is the
  transfers' own, under one deadline. The verifier passed it in both reruns:
  - r16b moved 352 MiB in and 704 MiB out over 88 cycles in 178 s.
  - r16e, at 6a0e7e253, moved 336 MiB in and 672 MiB out over 84 cycles in
    171 s, with checkpoints at 01:48:39 and 01:49:58. The sandbox was saved
    in 6.1 s and a read woke it in 0.9 s, over the agent link, 0.03 s
    after the request.

| check | what it proves | r16 (reruns) |
| --- | --- | --- |
| health, hosts, workspace | the API answers; three hosts are live in the fleet | 0.1 s |
| create | a session on the compute backend gets a compute sandbox and its first model turn runs a shell command in it | 25.3 s to the reply (22.0 and 21.7 s in r16b and r16c) |
| commands | stdout, stderr and a nonzero exit status come back as the guest produced them | 0.3 s |
| egress | the sandbox reaches the internet (HTTPS 200) | 0.4 s |
| background | the agent's background command is read back by id with its output and status; a running one stopped through the API ends and its processes are gone | stopped in 2.2 s |
| files, git | write, read and list agree; git works in the workspace | 0.3 and 0.4 s |
| terminal | a viewer terminal through a stock two-replica relay runs a typed command whose file appears | 0.9 s (0.8 s in each rerun) |
| checkpoint | a viewer terminal (150 ticks) and a command (110 ticks) stream without a gap across running checkpoints the journal shows | 2 checkpoints, quiet at most 1.6 s |
| port | a guest TCP port answers through compute's connect stream | 2.1 s |
| browser | the agent's browser tool loads a page served in the sandbox and returns its random title | 14.6 s |
| desktop | the agent opens a computer session, takes a screenshot, and the API's frame decodes to a real screen | 1024x640, 157 colours |
| ui | Playwright: the web app's file browser, terminal and desktop view | failed on the desktop view (chart without #4925); passed 3 of 3 with it, 66.6 to 66.7 s |
| sleep-paused, -saved, -archived, -remote | the host reached the level (state and journal), nothing began to wake it before the suite's request, the request woke it over the agent link, and a 32 MiB process kept its pid and memory under the same boot generation | reached in 3.0, 6.8, 15.7 and 20.3 s; first answer 0.1, 0.4, 1.1 and 8.8 s; each woken by `agent_link` 0.04 to 0.06 s after the request; the saved wake's pager wrote `learned.json` 2 s after it, no "Permission denied" |
| link-stream | 4 MiB files both ways through the agent's link across at least two running checkpoints and a Saved sleep, every file matching both ways, with no agent reconnect and one VMM launch for the wake | failed on the checkpoint window; passed in r16b (88 cycles in 178 s, saved in 8.9 s, woken by a read in 0.8 s) and r16e (84 cycles in 171 s, saved in 6.1 s, woken in 0.9 s) |
| vm-crash | a killed VM process boots again from its live disk (ADR 10): both writes kept, generation +1, programs lost and reported, one reconnect, old streams ended cleanly; the request in flight ends with an error | failed: the next command's first try and the request in flight never answered |
| move | a saved sandbox moves to another host and answers there with its files | failed: never reached Saved (woken every 5 s) |
| host-loss | a stopped host's sandbox comes back on another live host under a higher owner epoch, the old host fenced | failed: woken before reaching Remote |
| delete | deleting the session deletes its compute sandbox | failed: 409 for 10 minutes |
| connected-machine | the same agent build enrolled on the stack VM comes online, runs a turn and an exec, and still answers after 90 s idle with the same process | online in 3.1 s |
| cleanup | the run's sessions are deleted and its enrollment revoked | failed with delete; nothing left in r16b, r16c and r16d |

### r17: the restart fix, every check

r17 (2026-10-19, 01:58 to 02:33) ran every check on three freshly
replaced hosts and a new database (`FRESH=1`), with the stock two-replica
relays and no channel affinity. The backend was 35d102db7, which adopts a
command that may have started when its agent restarted and never lets a
request bound to a replaced connection wake the sandbox. It was merged
with the run-as branch dc048ebe1 and the agent's compute-mode branch 6270b6eae,
and compute was 939d29e3b. The shapes are those of r14. Rerun it with:

```sh
. p4.env   # PROJECT, PREFIX, LABELS, the three refs, the Azure account
compute/e2e/env.sh build && compute/e2e/env.sh fleet &&
  FRESH=1 compute/e2e/env.sh deploy && RUN=r17 compute/e2e/env.sh suite
# a single check against the same stack:
RUN=r17d ONLY=vm-crash,host-loss compute/e2e/env.sh suite
```

24 checks passed, 2 failed and run-as is not applicable. Every check that
r16's in-flight request broke now passes: the four sleeps, move, delete
(the sandbox was gone 20.4 s after the delete) and cleanup. Both failures
were in the checks, not the product:

- vm-crash: every assertion held except the evidence that the old streams
  ended. The host logged it ("agent-link streams the guest no longer has
  ended", naming the sandbox) 12 s after the kill. The check read the
  journal as soon as the first command on the new boot answered, before
  the rebooted agent's hello. It now reads the journal after the reconnect,
  retries for up to 30 s, and then counts the console again from the same
  mark, so a second reconnect during that wait would also be caught.
- host-loss: the sandbox came back as designed, but the check rejected it.
  The instance group's autohealer replaced the stopped host with a new
  machine under the same name. The new machine registered under a new host
  epoch with no sandboxes, adopted the sandbox, fetched it from the archive
  and restored its memory from there. The check compared host names. It
  now tells machines apart by their GCE instance id, and also requires a
  host epoch known before the stop and strictly higher after. It also keeps
  the stopped host's journal as `host-<name>@<instance>.log` before stopping
  it, so that the verifier can still check an earlier proof made on that
  host. Without that, r17b failed vm-crash's checkpoint proof after the
  host was replaced.

The reruns, against the same stack:

| run | compute | vm-crash | host-loss | cleanup |
| --- | --- | --- | --- | --- |
| r17b 02:34 | 17404e753 | assertions held; verifier failed (the replaced host took the journal with it) | pass, 285.8 s | pass |
| r17c 02:44 | bd065b066 | pass | pass, 446.0 s | fail: the session's delete answered 409 for 5 minutes |
| r17d 02:59 | 70dc8de19 | pass | pass, 293.3 s | pass |
| r17e 03:12 | 298ffb689 | pass | not finished: the workstation's agent restarted during the check and ended the suite after it had stopped the host | not run |
| r17f 03:22 | 298ffb689 | pass | pass, 297.4 s, back on another live host; the kept journal's instance and boot checked | pass |

r17c's cleanup failure is a backend bug. The suite's exec poll reached one
API replica just as the stopped host powered off, and was delivered into a
gateway session on that host's link. The gateway ended the link 38 s
later, but the request was neither failed nor sent again. The replacement
host restored the sandbox and linked through the other replica, and the
first request never ended. It held the session's live-sandbox mark, so
every delete answered 409 with `session_delete_live_sandboxes`. The fix is
the backend's (a reply to such a request when its link is lost);
host-loss and delete are rerun at its head.

The recovery takes 4.8 to 7.4 minutes. `gcloud compute instances stop`
shuts the guest down gracefully, which took 2 minutes 14 s to 2 minutes
23 s in r17, r17b and r17c, and the host kept running its sandbox and
re-linking meanwhile. The leader fenced the host as stopped in the last
seconds of that shutdown and gave up on it. The instance group recreated
it at once, and the new machine registered about a minute after its
insert. In r17 the request was delivered into a gateway session on the
old host's link while that host was still shutting down, and the gateway
dropped that link 29 s later. While the request sat in that session, no
compute wake was needed or made, until the session ended: the same backend
bug as r17c's, which there kept the request from ever ending. When the
wake request itself reached compute was not measured; neither the
control service nor the API logs wake requests at info. The adopt landed on
the new, empty host 61 s after it registered, although the other two
hosts had been live and empty all along. In r17f the sandbox came back on
another live host.

In vm-crash, the command in flight at the kill ended after 30.1 s in
r17b, r17c and r17d. The API answered 409, from agent code 9: the outcome
is unknown. The next command answered 4.2 to 5.2 s after the kill, on its
second try.

| check | what it proves | r17 (reruns) |
| --- | --- | --- |
| health, hosts, workspace | the API answers; three hosts are live in the fleet | 0.1 s |
| create | a session on the compute backend gets a compute sandbox and its first model turn runs a shell command in it | 22.2 s to the reply (25.0, 25.0 and 19.1 s in r17b, r17c and r17d) |
| commands | stdout, stderr and a nonzero exit status come back as the guest produced them | 0.3 s |
| egress | the sandbox reaches the internet (HTTPS 200) | 0.4 s |
| background | the agent's background command is read back by id with its output and status; a running one stopped through the API ends and its processes are gone | stopped in 2.2 s |
| files, git | write, read and list agree; git works in the workspace | 0.4 and 0.3 s |
| terminal | a viewer terminal through a stock two-replica relay runs a typed command whose file appears | 0.8 s |
| checkpoint | a viewer terminal (150 ticks) and a command (110 ticks) stream without a gap across running checkpoints the journal shows | 2 checkpoints, quiet at most 1.0 s |
| port | a guest TCP port answers through compute's connect stream | 2.1 s |
| browser | the agent's browser tool loads a page served in the sandbox and returns its random title | 14.8 s |
| desktop | the agent opens a computer session, takes a screenshot, and the API's frame decodes to a real screen | 1024x640, 157 colours |
| ui | Playwright: the web app's file browser, terminal and desktop view, through the stock relays | 64.8 s; the desktop view drew 1422x888 |
| sleep-paused, -saved, -archived, -remote | the host reached the level (state and journal), nothing began to wake it before the suite's request, the request woke it over the agent link, and a 32 MiB process kept its pid and memory under the same boot generation | reached in 0.3, 6.6, 15.0 and 18.3 s; first answer 0.1, 0.3, 0.5 and 8.8 s; each woken by `agent_link` 0.03 to 0.04 s after the request (observed in r17; the verifier asserts it from r17f's fixes on); the saved wake's pager wrote `learned.json` 3 s after it, no "Permission denied" |
| link-stream | 4 MiB files both ways through the agent's link across at least two running checkpoints and a Saved sleep, every file matching both ways, with no agent reconnect and one VMM launch for the wake | 87 cycles in 173 s (348 MiB in, 696 MiB out), 2 checkpoints, saved in 11.9 s, woken by a read in 1.1 s, 0 reconnects |
| vm-crash | a killed VM process boots again from its live disk (ADR 10): both writes kept, generation +1, programs lost and reported, one reconnect, old streams ended on host lines naming the sandbox, no protocol error; the request in flight ends with an error within its bound | failed in the check (see above); passed in r17c, r17d and r17f, the request in flight ending with 409 after 30.1 s |
| move | a saved sandbox moves to another host and answers there with its files | 21.8 s |
| host-loss | a stopped host's sandbox comes back on another live machine (a new instance id and host epoch, if the instance group reused the name) under a higher owner epoch, from its archived copy, the old host fenced | failed in the check (see above); passed in r17b, r17c, r17d and r17f in 285.8, 446.0, 293.3 and 297.4 s, the archived file kept and the late write lost |
| delete | deleting the session deletes its compute sandbox | 20.4 s |
| connected-machine | the same agent build enrolled on the stack VM comes online, runs a turn and an exec, and still answers after 90 s idle with the same process | online in 3.1 s |
| cleanup | the run's sessions are deleted and its enrollment revoked | nothing left; r17c failed (see above) |

### r18: a request on a lost host's link

r18 (2026-10-19, 04:17 to 04:23) reran the checks that r17c's bug
touched, on three fresh hosts built for the new compute commit and the
same database (no `FRESH`). The backend was 4da6a3229. When a host's link
session ends, the gateway now answers every request that session had not
answered with an empty reply marked as link-lost, so the requester sends
it again at once under the same delivery id, or ends a one-shot request
as outcome unknown. A cancelled-before-start answer from the agent now
settles a command's read as cancelled. It was merged with the run-as
branch 971f1b9b6 and the agent's compute-mode branch 6270b6eae. Compute was
167d351ea, whose control service no longer starts a stopped host that the
instance group is recreating. Rerun it with:

```sh
. p4.env
compute/e2e/env.sh build && compute/e2e/env.sh fleet && compute/e2e/env.sh deploy &&
  RUN=r18 ONLY=background,vm-crash,host-loss,delete compute/e2e/env.sh suite
```

All 10 checks passed, cleanup included:

| check | r18 |
| --- | --- |
| create | first turn in 25.1 s |
| background | read back by id with exit status 3; the stopped one unlisted and its process gone 2.3 s after the stop |
| vm-crash | the next command answered 4.5 s after the kill, on its second try; generation 1 -> 2; both writes kept; programs lost and reported; the request in flight ended with 409 after 30.1 s; one reconnect; the stream-end line names the sandbox |
| host-loss | back on another live host in 177.7 s (owner epoch 1 -> 3), against 285.8 to 446.0 s in r17; the archived file kept, the late write lost; the kept journal's instance and boot checked |
| delete | the compute sandbox gone 10.2 s after the delete |
| cleanup | nothing left |

The session that r17c left stuck could be deleted once the API pods had
been replaced by the deploy. Its stale holder was gone by then, the first
delete answered 409 while its sandbox drained, and a delete 35 s later
succeeded. That shows the new deploy clearing it, not the fix clearing a
request it already held.

This host-loss result restores the archived copy's memory, as compute
did until 2026-10-19. r19 below is the first run against the change that
makes a sandbox that was not handed off boot from its newest copy's files
after a host loss.

### r19: host loss boots from files

r19 (2026-10-19; r19 started at 05:50 and wrote its results at 06:00:23,
r19b and r19c at 06:08:12 and 06:12:43) ran on hosts, a guest image and a control
service rebuilt from compute 85708a8a7 (hosts first), with the backend
2c15dcf7d, which already carries the run-as and agent branches, and the
same database (it never ran 16d85d2b9's schema, so no `FRESH`). Its
host-loss check now asserts the boot from files listed in the suite's
README: one VMM launch and one `boot` step on the adopting host, no
`restore`, a new guest boot id and agent connection instance, the program gone, the checkpointed write kept and the late one
lost, and the request in flight ended as outcome unknown. In r19 it also
required the boot generation to rise, which was the check's own defect
(below). Rerun it with:

```sh
. p4.env   # OPENGENI_REF=origin/feat/compute-backend, COMPUTE_REF=origin/feat/compute-prod
compute/e2e/env.sh build && compute/e2e/env.sh fleet && compute/e2e/env.sh deploy &&
  RUN=r19 ONLY=background,sleep-paused,sleep-saved,sleep-archived,sleep-remote,vm-crash,host-loss,delete compute/e2e/env.sh suite
# the two narrower reruns below:
RUN=r19b ONLY=sleep-paused,sleep-saved,sleep-archived,sleep-remote compute/e2e/env.sh suite
RUN=r19c ONLY=background,sleep-saved,sleep-archived compute/e2e/env.sh suite
```

A control run first, r19dry (05:20), ran the new host-loss check against
the previous compute build (compute 167d351ea, backend 4da6a3229), which still
restored memory after a loss. The check failed it as it should: the same
guest boot id before and after, generation 1 -> 1, the program running
again, and the request in flight back as exit 124 after 148.2 s.

| check | r19 | r19b | r19c |
| --- | --- | --- | --- |
| create | first turn in 25.2 s | 25.1 s | 22.0 s |
| background | read back by id with exit status 3; the stopped one unlisted and its process gone 2.3 s after the stop | not run | the same, 2.3 s |
| sleep-paused | paused in 0.3 s, woke in 0.1 s; failed only in the verifier (below) | pass: paused in 0.3 s, woke in 0.1 s | not run |
| sleep-saved | failed: woken before reaching saved, with no request | failed in the verifier: with no stored copy yet, the sandbox archived at once on reaching saved (an artefact of running it first) | failed: woken before reaching saved, with no request |
| sleep-archived | failed: woken before reaching archived, with no request | pass: archived in 12.4 s, woke in 0.2 s | pass: archived in 36.5 s, woke by agent link in 0.2 s |
| sleep-remote | remote in 53.1 s; failed only in the verifier | pass: remote in 16.2 s, woke in 7.0 s | not run |
| vm-crash | the next command answered 4.9 s after the kill, generation 1 -> 2, both writes kept, programs lost and reported; failed only in the verifier | not run | not run |
| host-loss | failed on two items (below); the boot from files held, adopted 139 s after the stop | not run | not run |
| delete | the compute sandbox gone 5.2 s after the delete | not run | not run |
| cleanup | nothing left | nothing left | nothing left |

No run logged a warning that the guest did not write its disks out
before a pause.

The host loss itself behaved as designed. The suite stopped
sbx-p4-e-host-66vl at 05:57:36; sbx-p4-e-host-jqh8 logged "adopted from
its files" at 05:59:55.6, fetched the copy and booted it with one VMM
launch and no restore. The guest's boot id and the agent's connection
instance changed, the program was gone, the archived and checkpointed
files were there and the late write was not. Two assertions failed:

- The generation went from 2 to 1, and the check required it to rise.
  That was a defect in the check's assertion, not in compute, and the
  failure stays recorded as it ran: each owner numbers its boots afresh, so
  generations compare only under one owner epoch (the restore notice
  orders by owner epoch first). The adopting host's boot step logged
  `generation=1` at 06:00:03.8, as designed. The check now reports the
  generation and no longer compares it across owners; the boot itself is
  shown by the new guest boot id and the adopting host's journal.
- The request in flight at the loss (a 120 s command) came back as HTTP
  200 with exit status 124 after 149.1 s, not as outcome unknown. The API
  logged it as still running at 05:58:35.8 and 05:59:35.8, the new agent
  session opened at 06:00:04.77, and the exit 124 followed at 06:00:04.86,
  while a recovery probe at 06:00:04.81 got outcome unknown (409, agent
  code 9). Once the command's own timeout has passed, the request ends
  through the timeout path, not the replaced-connection path. It was not
  run again. This is in the backend.

The wakes of sleep-saved and sleep-archived come from the worker's
background-command reaper. After a background command ends and its
output has been read, the reaper sends the agent a release of that
output. It counts the send as unconfirmed until the agent's release is
observed, so it sends it again on every 30 s pass, and each send to a
sleeping sandbox wakes it. r19c reproduced it with the two background
commands' rows sampled every 5 s: the release was never observed, and
the second send (between 06:11:48 and 06:11:54, outcome
`output_ack_published`) matches the gateway's "a request wakes a sleeping
sandbox" at 06:11:49.3, 0.2 s after the sandbox paused for the save.
r19b, with no background command, had no such wake. The fix is in the
backend.

sleep-paused, sleep-remote and vm-crash passed in the run but failed in
the verifier, which refused the journal that host-loss had kept of the
stopped host because a failed check's proofs were not saved. The runner
now saves a check's proofs whatever its outcome (54424e676), so earlier
passes on a stopped host keep their evidence. r19's saved results predate
that and cannot be re-verified.

A boot from files after a host loss raised no programs-lost alarm in
r19, unlike a VM crash; that holds for the build r19 ran. The alarm
exists from compute 1d58a47c0, raised when an adoption sets the memory
image aside, and host-loss now requires one for the sandbox on the
adopting machine's boot, between the stop and the recovery. The next run
is the first to verify it. One gap stays open: the in-flight check reads the API's
answer, not a model turn's tool result; both carry the same text.

Where the figures come from, under each run's directory (`runs/<run>/`
in the suite's output): the table's per-check figures, the deletion
time, "nothing left" and r19dry's 148.2 s are the rows of `results.md`
(and `results.json`); the stop at 05:57:36 is in r19's `suite.log`; the
adoption at 05:59:55.6 (139 s after the stop) and the boot step's
`generation=1` at 06:00:03.8 are in `host-sbx-p4-e-host-jqh8.log`; the
in-flight request's API lines and the recovery probe are in `api.log`
(trace 8a57c1e67b392c70ada44e741e818363). For the reaper wake in r19c,
the gateway line is in `api.log`, the reaper's dispatch in
`worker-control.log`, the sleep and resume in
`host-sbx-p4-e-host-66vl.log`, and the 5 s samples of the command rows
in `bgc-sampler.log`.

### r20a: the backend fixes, the host-loss alarm

r20a (2026-10-19; deployed at 07:42, the suite ran from 07:43:32 to
07:49:57) ran on hosts, a guest image and a
control service rebuilt from compute f25df32f5 (hosts first), with the
backend ec9a064c7 (output release only while the sandbox is awake, and
no exit status 124 for a request whose outcome is not known) and the same
database. It ran a subset:

```sh
. p4.env
export OPENGENI_REF=ec9a064c7 COMPUTE_REF=f25df32f5
compute/e2e/env.sh build && compute/e2e/env.sh fleet && compute/e2e/env.sh deploy &&
  RUN=r20a ONLY=background,sleep-saved,sleep-archived,host-loss compute/e2e/env.sh suite
```

9 checks passed and 1 failed. background passed (18.0 s, the stopped
command's process gone 2.3 s after the stop) and sleep-archived passed
(archived in 11.2 s, woke in 0.3 s). Neither sleep was woken by the
reaper: every "a request wakes a sleeping sandbox" line in `api.log`
during the sleeps (07:44:53.4, 07:44:54.2 and 07:45:14.9) follows the
suite's own requests.

host-loss passed with every assertion of the boot from files, the first
live run of the full check. The suite stopped sbx-p4-e-host-dnv0 at
07:47:06; sbx-p4-e-host-kvm8 logged "adopted from its files" and the
`programs_lost` alarm for the sandbox at 07:49:27.65, and the sandbox was
back there 165.9 s after the stop (owner epoch 1 -> 3), after a fetch and
a boot step, with a new guest boot id and agent connection instance. The
program and the command in flight were gone and not run again, the
archived and checkpointed files were kept, and the late write was lost.
Either outcome was allowed for it: the stop operation finished 170.4 s
after the last checkpoint began, too late to rule out a later copy. The
request in flight ended after 152.1 s with HTTP 409 and the
outcome-unknown answer.

sleep-saved failed, in the verifier only, for the reason r19b gave: with
no stored copy yet, the save and drop at 07:44:20 was followed at once by
an idle archive that ended at 07:44:50.32, so the sandbox was archived,
not saved, when the check's request came. The live check had accepted
it. This is an artefact of a subset that runs sleep-saved before anything
has stored a copy, not a compute fault; in the full order the checkpoint
check stores one first.

The figures are the rows of `runs/r20a/results.md`; the stop is in its
`suite.log`, the adoption and the alarm in
`host-sbx-p4-e-host-kvm8.log`, the archive at 07:44:50.32 in
the kept journal `host-sbx-p4-e-host-dnv0@6239690355641972647.log`
(line 16; `host-sbx-p4-e-host-dnv0.log` is the replacement machine's
later boot), and the wake lines in `api.log`.

### r21: every check, before the output-release rework

r21 (2026-10-19, 08:12:29 to 08:34:09) is a full-order run of every
check. It validates the backend at d9d4cad74, which still releases a
background command's output only while the sandbox is awake (migration
0849); that release's replacement, one answered exchange (21114aca3),
needs the rerun that comes next. It ran on hosts, a guest image (with the agent's new
supervisor from the merged main) and a control service rebuilt from
compute f25df32f5, hosts first, with the backend d9d4cad74
(ec9a064c7, origin/main 4c9015433 merged, and the tombstone-identity
fix) and the same database (no `FRESH`). The fleet step replaced all
three hosts with the new template. The whole chain ran as one launchd job
on the operator's machine, so a restart of the agent driving it could not
end it:

```sh
. p4.env
export OPENGENI_REF=d9d4cad74 COMPUTE_REF=f25df32f5
compute/e2e/env.sh build && compute/e2e/env.sh fleet && compute/e2e/env.sh deploy &&
  RUN=r21 compute/e2e/env.sh suite
```

26 checks passed, none failed and one was not applicable (run-as:
Opengeni offers no way to ask for it), with the verifier's agreement.

| check | r21 |
| --- | --- |
| create | first turn in 22.1 s |
| background | read back by id with exit status 3; the stopped one unlisted and its process gone 2.3 s after the stop |
| checkpoint | the terminal showed all 150 ticks across 2 checkpoints (08:14:26.82 and 08:15:42.60), longest quiet 1.2 s; the command returned all 110 ticks in order across 1 (08:14:26.82), its proof ending before the second completed |
| ui | file browser, terminal and desktop pass (Playwright) |
| sleep-paused | paused in 0.3 s, woke in 0.1 s |
| sleep-saved | saved in 6.6 s, woke in 0.4 s |
| sleep-archived | archived in 16.5 s, woke in 0.4 s |
| sleep-remote | remote in 19.5 s, woke in 8.8 s |
| link-stream | 88 cycles in 177 s, 352 MiB in and 704 MiB out, every sha256 matching; saved in 11.7 s, woken by a read in 1.1 s |
| vm-crash | the next command answered 5.0 s after the kill, generation 1 -> 2 on the same host, both writes kept, the program lost and reported |
| move | k000 -> 745g in 23.9 s |
| host-loss | back on k0zb 161.6 s after the stop, booted from files, the in-flight request ended as outcome unknown (HTTP 409) after 148.1 s |
| delete | the compute sandbox gone 5.3 s after the delete |
| connected-machine | online 3.1 s after connecting; exec in 0.1 s after 90 s idle |
| cleanup | nothing left |

The sleeps passed after the background check had run, which in r19 was
enough for the reaper's output release to wake them every 30 s: every
"a request wakes a sleeping sandbox" line in `api.log` during the sleeps
(08:17:34.8, 08:17:47.5, 08:18:13.3 and 08:18:39.2) follows the suite's
own requests.

host-loss asked for sbx-p4-e-host-745g to stop at 08:26:31, a few
seconds after its last checkpoint (08:26:27.38) and a late write; the
stop operation finished 169.5 s after that checkpoint began, too late to
rule out a later copy, so the late write could be kept or lost (it was
lost). sbx-p4-e-host-k0zb logged "adopted from its files" and the
`programs_lost` alarm for the sandbox at 08:28:50.39, then fetched the
copy and booted it with one VMM launch and no restore: a new guest boot
id and agent connection instance, owner epoch 3 -> 5, the program and
the command in flight gone and not run again, and the archived and
checkpointed files kept. The generation read 0
under the old owner, where the sandbox had arrived by a move (restored,
not booted), and 1 under the new one. The request in flight came back as
HTTP 409 with the outcome-unknown answer. No run logged a warning that
the guest did not write its disks out before a pause.

The figures are the rows of `runs/r21/results.md` (and
`results.json`); the stop is in its `suite.log`, the adoption and the
alarm in `host-sbx-p4-e-host-k0zb.log`, the last checkpoint in the kept
journal `host-sbx-p4-e-host-745g@5571071858708082430.log`, the wake lines
in `api.log`, and the UI screenshots in `ui-*.png`. The in-flight check
still reads the API's answer, not a model turn's tool result; both carry
the same text.

### r22: every check on the final code

r22 (2026-10-19; the suite ran from 12:00:40 to 12:19:52) is the run of
every check, in full order, on the code that goes into the pull
requests: compute f1f6c9c82 (feat/compute-lab, after the rename; the
guest starts the agent with `run --compute`) and the backend 221bf022b
(feat/compute-backend: the agent-driven output recovery, the rename and
follow-up B, with main ac63730e6 merged and its migrations renumbered to
0847-0852). The hosts' bundle, the guest image and the control service
were rebuilt from f1f6c9c82, the hosts were replaced with the new
template, and the deploy ran with `FRESH=1`: new Opengeni and
control-service databases, so the run saw exactly the schema that ships
(the earlier database had applied a migration this backend removes). The
model was the existing gpt-6.1-sol deployment. The chain ran as one
launchd job:

```sh
. p4.env
export OPENGENI_REF=221bf022b COMPUTE_REF=f1f6c9c82
compute/e2e/env.sh build && compute/e2e/env.sh fleet &&
  FRESH=1 compute/e2e/env.sh deploy && RUN=r22 compute/e2e/env.sh suite
```

26 checks passed, none failed and one was not applicable (run-as:
Opengeni offers no way to ask for it), with the verifier's agreement.

| check | r22 |
| --- | --- |
| create | first turn in 28.2 s |
| background | read back by id with exit status 3; the stopped one unlisted and its process gone after the stop |
| checkpoint | the terminal showed all 150 ticks and the command returned all 110 in order, across 1 checkpoint (12:03:01.70); longest quiet 1.7 s |
| ui | file browser, terminal and desktop pass (Playwright) |
| sleep-paused | paused in 0.3 s, woke in 0.1 s |
| sleep-saved | saved in 6.6 s, woke in 0.4 s |
| sleep-archived | archived in 20.8 s, woke in 0.5 s |
| sleep-remote | remote in 24.1 s, woke in 8.7 s |
| link-stream | 87 cycles in 181 s, 348 MiB in and 696 MiB out, every sha256 matching; saved in 11.5 s, woken by a read in 1.7 s |
| vm-crash | the next command answered 5.1 s after the kill, generation 2 -> 3 on the same host, both writes kept, the program lost and reported |
| move | 7rhk -> 5bw3 in 31.2 s |
| host-loss | back on 7rhk 150.9 s after the stop, booted from files, the in-flight request ended as outcome unknown (HTTP 409) after 138.7 s |
| delete | the compute sandbox gone 15.4 s after the delete |
| connected-machine | online 3.1 s after connecting; exec in 0.1 s after 90 s idle |
| cleanup | nothing left |

The sleeps ran after the background check, whose stored output the
backend now releases in one answered exchange; none was woken by
anything but the suite's own requests.

host-loss began at 12:13:14 and asked for sbx-p4-e-host-5bw3, where the
sandbox had just moved, to stop at 12:15:22. sbx-p4-e-host-7rhk logged
"adopted from its files" and the `programs_lost` alarm for the sandbox
at 12:17:38.76, then fetched the copy and booted it with one VMM launch
and no restore: a new guest boot id and agent connection instance, owner
epoch 3 -> 5, the program and the command in flight gone and not run
again, and the archived and checkpointed files kept. The late write was
lost; either outcome was allowed for it, as the stop operation finished
167.2 s after the last checkpoint began. The request in flight came back
as HTTP 409 with the outcome-unknown answer. No run logged a warning
that the guest did not write its disks out before a pause.

One host needed a hand before the run. On sbx-p4-e-host-5bw3, freshly
made from the new template, the install's pull of the base image from
Docker Hub failed once at 11:52:00 (a connection error on the token
request). The startup script has no retry, so the machine stayed running
without registering, and the instance group, which has no health check,
kept it. A reset at 11:59:43 reran the install, which succeeded at
12:00:33, before the suite began. This is a gap in host installation,
not in a check.

The figures are the rows of `runs/r22/results.md` (and `results.json`);
the stop is in its `suite.log`, the adoption and the alarm in
`host-sbx-p4-e-host-7rhk.log`, the lost host's journal in
`host-sbx-p4-e-host-5bw3@3994006257558862528.log`, the wake lines in
`api.log`, and the UI screenshots in `ui-*.png`; the failed install is
in that host's serial console. The in-flight check still reads the API's
answer, not a model turn's tool result; both carry the same text.

### r24: the final run

r24 (2026-10-19; the chain started at 17:09:16, the suite ran from
17:26:42 to 17:46:04) is the run of every check, in full order, on the
heads that go into the pull requests. It supersedes r22 as the final run:

- compute feat/compute-lab 71e541269, which merges feat/compute-prod
  77c02d4c6: the control service as the hosts' certificate authority
  (6daf6ca09), the retries of transient registry failures and of a
  failed host install (aeb2ff178, f1f71baa3), and the host-enforced
  no-wake request class (839dd06dc, 16da8e66d);
- the backend feat/compute-backend fde01a4c2: housekeeping that never
  wakes a sandbox, single-use output recovery for every runner that
  reports an operation inventory, generation admission, and migrations
  0854-0859.

The hosts' bundle, the guest image (with the agent of fde01a4c2) and the
control service were rebuilt from 71e541269, the hosts were replaced with
the new template, and API, worker and web were deployed from fde01a4c2
with `FRESH=1`: new Opengeni and control-service databases. The model
was the existing gpt-6.1-sol deployment. The chain ran as one launchd
job:

```sh
. p4.env
export OPENGENI_REF=fde01a4c2 COMPUTE_REF=71e541269
compute/e2e/env.sh build && compute/e2e/env.sh fleet &&
  FRESH=1 compute/e2e/env.sh deploy && RUN=r24 compute/e2e/env.sh suite
```

26 checks passed, none failed and one was not applicable (run-as:
Opengeni offers no way to ask for it), with the verifier's agreement.

| check | r24 |
| --- | --- |
| create | first turn in 28.4 s |
| background | read back by id with exit status 3; the stopped one unlisted and its process gone 2.3 s after the stop |
| checkpoint | the terminal showed all 150 ticks across 2 checkpoints (17:28:52.36, 17:30:05.03); the command returned all 110 in order across 1 (17:28:52.36); longest quiet 1.5 s |
| ui | file browser, terminal and desktop pass (Playwright) |
| sleep-paused | paused in 0.3 s, woke in 0.1 s |
| sleep-saved | saved in 6.6 s, woke in 0.4 s |
| sleep-archived | archived in 17.8 s, woke in 0.7 s |
| sleep-remote | remote in 20.8 s, woke in 8.3 s |
| link-stream | 88 cycles in 184 s, 352 MiB in and 704 MiB out, every sha256 matching, across 2 checkpoints; saved in 11.7 s, woken by a read in 1.3 s |
| vm-crash | the next command answered 5.2 s after the kill, generation 1 -> 2 on the same host, both writes kept, the program lost and the `programs_lost` alarm raised |
| move | xfxn -> 2pv9 in 25.9 s |
| host-loss | back on g2c0 161.5 s after the stop, booted from files, the in-flight request ended as outcome unknown (HTTP 409) after 148.7 s |
| delete | the compute sandbox gone 15.4 s after the delete |
| connected-machine | online 3.1 s after connecting; exec in 0.1 s after 90 s idle |
| cleanup | nothing left |

(Host names drop the `sbx-p4-e-host-` prefix.)

host-loss began at 17:39:04 and asked for sbx-p4-e-host-2pv9, where the
sandbox had just moved, to stop at 17:41:04. sbx-p4-e-host-g2c0 logged
"adopted from its files" and the `programs_lost` alarm for the sandbox at
17:43:23.797, then fetched the copy and booted it at 17:43:31.99: a new
guest boot id and agent connection instance, owner epoch 3 -> 5, the
program and the command in flight gone and not run again, and the
archived and checkpointed files kept. The late write was lost; either
outcome was allowed for it, as the stop operation finished 167.3 s after
the last checkpoint began. No run logged a warning that the guest did
not write its disks out before a pause.

Nothing woke the sandbox that the run did not ask for. The three hosts'
journals hold 14 wake-path steps, four of them fetch steps, and ten
completed wakes (transitions into running): seven by `agent_link`, each
the suite's own request (the sleeps' wakes began 0.03-0.04 s after it;
`api.log` has a "a request wakes a sleeping sandbox" line for each), and
three by the control service: the boot at creation, the move and the
host-loss adoption. No step was caused by housekeeping, and the idle
sleeps between checks stayed asleep until the next check's request.

The authority change worked as designed on every host. There was no
Certificate Authority Service pool; each of the three hosts got its
certificate from the control service by an instance identity token at
install ("a certificate for sbx-p4-e-host-<name> by an instance identity
token", valid seven days), and the hosts check found all three
registered. The serial-console captures that show it cover the original
boots of sbx-p4-e-host-g2c0 and sbx-p4-e-host-xfxn and the replacement
boot of sbx-p4-e-host-2pv9 (17:44:30), not the original 2pv9 instance,
whose console went with it. No host install needed the new startup
retry: no attempt failed on the boots those captures show.

The full r24 suite does not assert that an output release completes; its
background check covers the commands and their stored output. Release
was measured only in r24-bg (17:50:53 to 17:53:40;
`ONLY=background,sleep-saved`), with the background-command rows read
from the database every second before the suite's cleanup deleted them.
Its two rows were released in the exchange that stored their output: the
exited command's stored at 17:51:25.272 and released at 17:51:25.288,
the stopped one's stored at 17:51:34.901 and released at 17:51:34.914,
each with `last_reconcile_outcome` `output_released` after one attempt.
That run's sleep-saved failed on its pager proof, "no learned.json ...
within 60 s of the wake". The cause, established by reproduction in
r25-s1 (below), is the check's assumption, not the pager. A pager writes
`learned.json` early only once the guest faults on pages its prefetch
did not bring in. Otherwise it writes when its 120 s recording window
closes, or when its VM stops. In r24-bg the sleep-saved wake was the
sandbox's second paged wake. The first, at 17:51:09 (`prefetch_us` 2,
nothing to prefetch), learned a profile. The idle archive at 17:52:17.91
kept that profile, and the restore at 17:52:21.13 (`prefetch_us` 103849)
prefetched it. Nothing then took the file: the sandbox's next steps
were an idle pause at 17:52:36 and an idle save at 17:52:58, and neither
takes `learned.json`; only a restore's start and an archive do. Nothing
is lost when nothing new is learned. The new profile equals the old one,
and a restore or archive that finds no `learned.json` keeps
`wake-profile.json` as it was. That restore's own pager statistics went
with the sandbox. In the full order, sleep-saved's wake was the
sandbox's first paged wake (`prefetch_us` 2), so it faulted and wrote
the file in 3 s. The same wake also met the subset mismatch r20a
describes (the idle archive finished before the wake request), behind
the pager failure.

One gap remains. The recovery of an output release whose exchange
failed, which the runner's next operation inventory completes, was not
exercised live: failing an exchange needs a fault the public API cannot
cause. It is covered by tests, not by this suite: the agent's
`unreleased_output_is_reported_again_with_backoff_and_only_while_it_remains`
(`agent/crates/opengeni-agent/src/inventory.rs`) and the backend's
"output Opengeni has not stored is never ended: it is collected, and
ended once stored" (`apps/api/test/operation-inventory.test.ts`). The
overlay-network option of the GCP module (2ff9d5e47, later than
71e541269 and off by default) was not in this run.

The figures are the rows of `runs/r24/results.md` (and `results.json`);
the stop is in its `suite.log`, the adoption and the alarm in
`host-sbx-p4-e-host-g2c0.log` (lines 3 and 4), the lost host's journal
in `host-sbx-p4-e-host-2pv9@9105887324079386369.log`, the steps in the
`compute.step` events of the three `host-*.log` journals, the wake lines
in `api.log`, and the UI screenshots in `ui-*.png`. r24-bg's rows are in
`runs/r24-bg/dbpoll.log` and its results in `runs/r24-bg/results.md`.

### r25: the authority review fixes, hosts, link and move

r25 (2026-10-19) is the targeted rerun after the fixes from the Rust
review of the host authority (e77b159d4, merged into feat/compute-prod as
3e0207fb8). They change four things. A host's key and certificate are
published as one unit, behind one symlink switch, and runs are
serialised. Renewal by certificate checks the presented certificate's
validity at the moment of issuance. Names ending in a dot are refused.
Google's keys are no longer trusted past their Cache-Control expiry.
Each certificate also records in its OU how its name was proven
("proven by gce-identity" or "proven by certificate"), and only one
proven by certificate renews by certificate. The backend stayed at
fde01a4c2 and the databases were kept (no `FRESH`). Only the checks
these fixes touch ran: `ONLY=hosts,link-stream,move`, with health,
workspace, create and files as their prerequisites.

The first attempt, r25-ca (chain from 18:09:06, suite from 18:20:13),
passed all 8 checks but did not test the fixes on the hosts. env.sh
replaced the hosts with the new bundle at 18:17:05, before it deployed
the new control service at 18:19:46. So the hosts got their certificates
from the previous control service, without the OU. 5bc1d3e05 fixes the
environment: a new `hosts` step comes after `deploy`. It replaces hosts
whose template is older, then waits until the control service reports
each of the group's hosts live (`stack/hosts.sh`, which takes over
deploy.sh's wait).

r25-cb is the run that counts. From 18:31:05 the group's hosts were
replaced onto the deployed 3e0207fb8 control service, and they were back
at 18:33:42. `env.sh hosts` (from 5bc1d3e05) found all three live at
18:33:48, and the suite ran from 18:33:53 to 18:38:41:

| check | r25-cb |
| --- | --- |
| hosts | 1wps, n6sv and t022 live |
| create | first turn in 25.2 s |
| link-stream | 97 cycles in 190 s, 388 MiB in and 776 MiB out, every sha256 matching, across 2 checkpoints; saved in 6.9 s, woken by a read in 0.8 s |
| move | t022 -> 1wps in 31.6 s, the first command after it answered |
| cleanup | nothing left |

8 checks passed, none failed (health, workspace and files also passed).
Each host's serial console has "a certificate for sbx-p4-e-host-<name>
by an instance identity token" at install. Each certificate has the
subject `CN = sbx-p4-e-host-<name>, OU = proven by gce-identity`, its
name as the single DNS SAN, server and client authentication, and seven
days' validity. Then four probes ran on n6sv against the same service:

- Asking for a renewal by certificate, presenting n6sv's own certificate,
  was refused with HTTP 403: "sbx-p4-e-host-n6sv's certificate was proven
  by an instance identity token: it renews only with a fresh one".
- The same request with no client certificate was refused with HTTP 401.
- A forced renewal with the bundle's `compute-host-certificate --force`
  at 18:41:10 got a new certificate by token, with a new serial and
  again the gce-identity OU. It moved the `certificate` symlink to a new
  directory, removed the old pair and restarted the host agent.
- At 18:41:22, `stack/hosts.sh` found all three hosts live again.

The figures are the rows of `runs/r25-cb/results.md` (and
`results.json`). The replacement and the hosts step are in
`chain-r25-cb.log`, and r25-ca's ordering in `chain-r25-ca.log`. Each
host's certificate and the console lines are in
`runs/r25-cb/host-certificates.log` and
`runs/r25-cb/serial-cert-sbx-p4-e-host-<name>.log`. The probes are in
`runs/r25-cb/authority-probe.log`.

#### r25-s1 and r25-s2: the saved sleep's pager proof

r25-s1 (suite 18:42:35 to 18:44:22, `ONLY=background,sleep-saved`,
`KEEP=1`) reproduced the cause of r24-bg's pager failure on the same build. The
sandbox was 01a15579 on n6sv. While the run went on, each host's
sandbox directories were polled every 2 s. Afterwards the kept sandbox
was driven through the control service's API.

- Its first paged wake, the suite's restore at 18:44:06, had no profile.
  It faulted 169 times, prefetched 1 page and wrote `learned.json` at
  18:44:06.9, so the check's pager proof passed in 1 s.
- A second paged wake followed: a sleep at saved, which the existing
  stored copy made archived, then a wake answered at 18:48:31.36. It
  prefetched the 163-page profile and faulted 0 times. No `learned.json`
  appeared up to 18:50:32. `wake-profile.json` was rewritten at
  18:50:31.35, 120 s after the restore, when the pager's window closed
  and the idle archive took the profile.

The run's own sleep-saved failed for r20a's subset reason only: the idle
archive finished at 18:44:02, before the wake request.

8d26abc54 changes the check. It now waits 150 s (the hosts' 120 s window
and a margin), and accepts either of two files. One is `learned.json`
written at or after the request: the wake's restore removes any older
one before its pager starts. The other is `wake-profile.json` rewritten
after the wake answered: a restore's own take of an older profile comes
before the VM resumes. On the reproduction's timings the second path
holds about 120 s after the answer. r25-s2 (suite 19:01:25 to 19:03:11,
`ONLY=sleep-saved`) ran the changed check: "learned.json on t022
written 2.6 s after the request", "Permission denied" 0 times. The
sleep-saved check failed again for r20a's subset reason (the archive
finished at 19:02:30.27, before the wake request). In the full order the
sandbox already has a stored copy when it sleeps at saved, and the check
passes (r24).

r25-s1's files are in `runs/r25-s1/`:

- `pager-01a15579.log`: one statistics line per pager.
- `s1watch-n6sv.log`: the 2 s poll.
- `manual.log`: the API calls.
- `host-sbx-p4-e-host-n6sv.full.log`: the journal.

r25-s2's results are in `runs/r25-s2/results.md`.

#### The environment's review fixes, after r25

The docs review of 5bc1d3e05 and 8d26abc54 found three gaps in the
environment. 536ff108c addressed them as described below. Its review
closed the host count and the one-clock comparison, and found two proof
gaps left in the other two, fixed after r26 (see the end of r26). None
changes a result above: r25-cb's hosts were replaced after the deploy,
so their certificates came from the deployed control service, and
r25-s2's pager file was written 2.6 s after the request, on either clock.

- The hosts step checked only that hosts were live, not where their
  certificates came from: hosts kept because the template was current
  would keep a previous control service's certificates. It now reads
  each host's certificate (its notAfter) on the host. It requires a
  matching "issued a host certificate" line for that host in the logs of
  the pods of the control service Deployment's current revision. A host
  without one gets a new certificate with `compute-host-certificate
  --force`, and is checked again.
- The step no longer checked `HOSTS`. Now the group must be stable and
  hold at least `HOSTS` hosts, and at least `HOSTS` of them must be live.
- The pager proof compared a host file's time with the stack's clock. Now
  both sides use the host's clock: the wake's completed `restore` step in
  the host agent's journal, and the file times on the host.
  `learned.json` must be written at or after the restore began, or
  `wake-profile.json` rewritten after it ended.

Checked live on sbx-p4-e (compute 3e0207fb8, backend fde01a4c2):

- With the template current, the control service was redeployed at
  19:45:42 (a rollout restart, revision 5) and `env.sh hosts` was run.
  It found none of the three hosts' certificates in revision 5's log
  (revision 4 had issued them). It renewed each by identity token from
  19:45:58 to 19:46:01, then matched all three to revision 5's log at
  19:46:08 (`runs/r25-pg/hosts-redeploy.log`).
- With `HOSTS=4`, the step failed with "holds 3 hosts ..., fewer than
  HOSTS=4". `hosts.sh issued` with a notAfter one second off exited 3,
  naming the host.
- r25-pg (suite 19:46:23 to 19:47:58, `ONLY=background,sleep-saved`)
  ran the host-clock pager proof. It reported "learned.json on
  sbx-p4-e-host-1wps written 0.8 s after the restore from archived
  (memory from the pager) ended, by the host's clock". The check failed
  for r20a's subset reason only: the idle archive finished at 19:47:40.81,
  before the wake request (`runs/r25-pg/results.md`).

### r26: the final run

r26 (2026-10-19; the chain started at 20:27:04, the suite ran from
20:43:15 to 21:01:48) is the run of every check, in full order, on the
heads that go into the pull requests. It supersedes r24 as the final run:

- compute feat/compute-lab 844cbfe73, which merges feat/compute-prod
  86e97a0df. Since r24 that adds the authority review fixes (e77b159d4),
  the guest's and the gateway's fixes for envd's access token
  (e5946eff0, 06eefb868), the control service managing its host group
  from off Google Cloud (14f588cc4), recoverable host certificates
  (658107ba0, 86e97a0df), the hosts step after the deploy (5bc1d3e05,
  536ff108c) and the pager proof's changes (8d26abc54, 536ff108c);
- the backend feat/compute-backend 9850e5feb: fde01a4c2 with main
  64e6d6ba9 merged and its migrations renumbered to 0855-0860.

The hosts' bundle, the guest image (with the agent of 9850e5feb) and the
control service were built from 844cbfe73. API, worker and web were
deployed from 9850e5feb with `FRESH=1` (new Opengeni and control-service
databases) at 20:40:18, and the hosts step then replaced the hosts with
the new template (from 20:40:20). It found sbx-p4-e-host-6rr2, h0vx and
tq0w live, each with a certificate from the deployed control service, at
20:43:10. The model was the existing gpt-6.1-sol deployment. The chain
ran as one launchd job:

```sh
. p4.env
export OPENGENI_REF=9850e5feb COMPUTE_REF=844cbfe73
compute/e2e/env.sh build && compute/e2e/env.sh fleet &&
  FRESH=1 compute/e2e/env.sh deploy && compute/e2e/env.sh hosts &&
  RUN=r26 compute/e2e/env.sh suite
```

A first r26 chain on lab 988fb1c8d was stopped during its build, before
the host bundle was made, when 86e97a0df arrived
(`chain-r26-aborted-988fb1c8d.log`); nothing of it was deployed.

26 checks passed, none failed and one was not applicable (run-as:
Opengeni offers no way to ask for it), with the verifier's agreement.

| check | r26 |
| --- | --- |
| create | first turn in 25.1 s |
| background | read back by id with exit status 3; the stopped one unlisted and its process gone 2.3 s after the stop |
| checkpoint | the terminal showed all 150 ticks across 2 checkpoints (20:45:15.40, 20:46:27.53); the command returned all 110 in order across 1 (20:45:15.40); longest quiet 1.5 s |
| ui | file browser, terminal and desktop pass (Playwright) |
| sleep-paused | paused in 0.3 s, woke in 0.2 s |
| sleep-saved | saved in 6.6 s, woke in 0.5 s; the pager wrote `learned.json` 2.9 s after the paged restore ended, by the host's clock |
| sleep-archived | archived in 16.5 s, woke in 0.5 s |
| sleep-remote | remote in 19.8 s, woke in 8.1 s |
| link-stream | 83 cycles in 174 s, 332 MiB in and 664 MiB out, every sha256 matching, across 2 checkpoints; saved in 11.2 s, woken by a read in 1.4 s |
| vm-crash | the next command answered 5.1 s after the kill, generation 1 -> 2 on the same host, both writes kept, the program lost and the `programs_lost` alarm raised |
| move | tq0w -> 6rr2 in 25.2 s |
| host-loss | back on tq0w 153.2 s after the stop, booted from files, the in-flight request ended as outcome unknown (HTTP 409) after 141.2 s |
| delete | the compute sandbox gone 20.4 s after the delete |
| connected-machine | online 3.1 s after connecting; exec in 0.1 s after 90 s idle |
| cleanup | nothing left |

(Host names drop the `sbx-p4-e-host-` prefix.)

host-loss began at 20:55:11 and asked for sbx-p4-e-host-6rr2, where the
sandbox had just moved, to stop at 20:57:11. sbx-p4-e-host-tq0w logged
"adopted from its files" and the `programs_lost` alarm for the sandbox at
20:59:29.494, then fetched the copy and booted it at 20:59:30: a new
guest boot id and agent connection instance, owner epoch 3 -> 5, the
program and the command in flight gone and not run again, and the
archived and checkpointed files kept. The late write was lost; either
outcome was allowed for it, as the stop operation finished 160.8 s after
the last checkpoint began. No run logged a warning that the guest did
not write its disks out before a pause.

Nothing woke the sandbox that the run did not ask for. The hosts'
journals (tq0w's and the lost 6rr2's) hold 14 wake-path steps, four of
them fetch steps, and ten completed wakes (transitions into running):
seven by `agent_link`, each the suite's own request (`api.log` has an "a
request wakes a sleeping sandbox" line just before each; its five other
such lines came while a wake was under way or while the host was lost),
and three by the control service: the boot at creation, the move and
the host-loss adoption. No step was caused by housekeeping.

In full order, sleep-saved's wake was the sandbox's first paged wake, so
the guest faulted and the pager wrote `learned.json` early. The proof ran
on the host's clock against the host agent's own restore step, as
536ff108c made it.

The gap r24 names remains: the recovery of an output release whose
exchange failed was not exercised live (the same tests cover it). The
overlay-network option of the GCP module (off by default) was not in
this run.

After r26, the final lab head adds commits r26 did not run:

- cc7e52d26: the hosts step matches a certificate by its serial, and the
  pager proof requires the host journal to show a paged restore;
- 973142f7d: the host's restart marker is written in one rename;
- 24bcb055a: a compute-host test and its module docs;
- 0d4a922d2: the control service logs and answers the serial of each
  host certificate it issues.

The follow-up rerun below verified cc7e52d26 and 0d4a922d2 live.

The figures are the rows of `runs/r26/results.md` (and `results.json`);
the stop is in its `suite.log`, the adoption and the alarm in
`host-sbx-p4-e-host-tq0w.log`, the lost host's journal in
`host-sbx-p4-e-host-6rr2@1925832633833176751.log`, the steps in the
`compute.step` events of the `host-*.log` journals, the wake lines in
`api.log`, the hosts step in `hosts.log`, and the UI screenshots in
`ui-*.png`.

#### r26c: the follow-up rerun

r26c checked the commits that came after r26 against the same stack
(chain 21:04:09 to 21:16:18, `chain-r26c.log`). The control service was
rebuilt from compute ecd9b2786 (the lab merge of 0d4a922d2) and
redeployed with the backend still at 9850e5feb, without FRESH and
without a fleet apply. The hosts kept r26's template and its 844cbfe73
bundle.

- Hosts step (`runs/r26c/hosts.log`). At 21:14:17 it found that the
  current revision of the control service (revision 2, 58c6df897d) had
  issued no certificate with a serial, so none of the three hosts held a
  certificate from it. It renewed each one with an instance identity
  token, from 21:14:19 to 21:14:22. Each renewal was valid for seven
  days, and the host agent was active afterwards. At 21:14:27 the step
  matched each host's certificate, by the serial read on the host, to
  revision 2's "issued a host certificate" line: 6rr2
  6356CB6B9B05C8C6221204232B20868C, h0vx
  5D92D48F0D9735322B308819C147864B, tq0w
  58AF8B143C30F4B701586F64DCD8B039 (`runs/r26c/compute-control.log`
  has the three lines).
- Suite (21:14:32.033 to 21:16:05.440 by `results.json`,
  `ONLY=background,sleep-saved`): 7 pass,
  1 fail. Background passed: the finished command was read back by its
  id with its output and exit status 3, and the stopped one was gone
  2.4 s after the stop. The pager proof now requires the journal to
  show a paged restore, and it passed: "learned.json on
  sbx-p4-e-host-h0vx written 3.2 s after the paged restore from
  archived ended, by the host's clock". Sleep-saved failed only for
  r20a's subset reason: the idle archive finished at 21:15:52.84, before
  the wake request (`runs/r26c/results.md`).

So the serial match, the paged-restore requirement and 0d4a922d2 passed
live. 973142f7d and 24bcb055a are in the host bundle. r26c did not roll
the hosts, so they ran under neither r26 nor r26c. Their coverage is the
certificate script's tests and compute-host's tests.

6c018d4be (a compute-host change to how a stream carried across a
take-up ends its window) reached feat/compute-prod at 21:08, after r26
and during r26c. Neither run's host bundle contains it.

### r27: the final run

r27 (2026-10-19; the chain started at 22:11:19, the suite ran from
22:29:27.269 to 22:47:56.849 by `results.json`) is the run of every
check, in full order, on the heads that go into the pull requests. It
supersedes r26 as the final run:

- compute feat/compute-lab fb947512b, which merges feat/compute-prod
  f68686496. Over r26's 844cbfe73 it adds:
  - cc7e52d26: the hosts step matches a certificate by its serial, and
    the pager proof requires the host journal to show a paged restore;
  - 973142f7d: the host's restart marker is written in one rename;
  - 24bcb055a: a stream seen uncarried only after a take-up ends at the
    next one;
  - 0d4a922d2: the control service logs and answers the serial of each
    host certificate it issues;
  - 6c018d4be: a stream seen uncarried after a take-up ends on a window
    of its own;
  - e4a335d16: a compute-link test fix;
  - 0f2ac77a4: only the VM process launched last proves or carries a
    stream;
  - f68686496: a launch that cannot close the connections an earlier VM
    process left waiting fails as transient instead of starting the VM.
- the backend feat/compute-backend 4987cc6d3. Over r26's 9850e5feb it
  adds two merges of main (the second at 818284325), the compute
  migrations renumbered to 0857-0862 after main's new 0856 (4b672c5bb),
  and a test-only fix (4987cc6d3).

The hosts' bundle, the guest image (with the agent of 4987cc6d3) and the
control service were built from fb947512b. The fleet apply put the new
bundle in the host template. API, worker and web were deployed from
4987cc6d3 with `FRESH=1` (new Opengeni and control-service databases) at
22:25:24 to 22:26:28. The hosts step then replaced the hosts with the new
template, starting at 22:26:29. The control service issued the new
hosts' certificates by instance identity token at 22:27:34 to 22:27:39.
At 22:29:22 the hosts step found sbx-p4-e-host-j759, q2bl and xr3f live
and matched each certificate, by its serial, to the deployed revision's
issuance line. No renewal was needed. The model was the existing
gpt-6.1-sol deployment. The chain ran as one launchd job:

```sh
. p4.env
export OPENGENI_REF=4987cc6d3 COMPUTE_REF=fb947512b
compute/e2e/env.sh build && compute/e2e/env.sh fleet &&
  FRESH=1 compute/e2e/env.sh deploy && compute/e2e/env.sh hosts &&
  RUN=r27 compute/e2e/env.sh suite
```

A first r27 chain on lab 39228f222 was stopped during its build, before
the host bundle was made, when f68686496 arrived. Its build on the stack
VM was stopped too, and nothing of it was deployed
(`chain-r27-aborted-39228f222.log`).

26 checks passed, none failed and one was not applicable (run-as:
Opengeni offers no way to ask for it). The suite's verifier
(`suite/verify.ts`, run by `env.sh suite`) agreed, and the chain ended
with status 0 at 22:48:12.

| check | r27 |
| --- | --- |
| create | first turn in 28.2 s |
| background | read back by id with exit status 3; the stopped one unlisted and its process gone 2.3 s after the stop |
| checkpoint | the terminal showed all 150 ticks across 2 checkpoints (22:31:16.84, 22:32:27.40); the command returned all 110 in order across 1 (22:31:16.84); longest quiet 1.4 s |
| ui | file browser, terminal and desktop pass (Playwright) |
| sleep-paused | paused in 0.3 s, woke in 0.2 s |
| sleep-saved | saved in 6.9 s, woke in 0.4 s; the pager wrote `learned.json` 3.2 s after the paged restore ended, by the host's clock |
| sleep-archived | archived in 16.2 s, woke in 0.6 s |
| sleep-remote | remote in 19.3 s, woke in 8.8 s |
| link-stream | 85 cycles in 172 s, 340 MiB in and 680 MiB out, every sha256 matching, across 2 checkpoints; saved in 11.4 s, woken by a read in 1.3 s, all 12 files matching both ways after |
| vm-crash | the next command answered 5.1 s after the kill, generation 1 -> 2 on the same host, both writes kept, the program lost and the `programs_lost` alarm raised |
| move | xr3f -> j759 in 24.3 s |
| host-loss | back on xr3f 148.1 s after the stop, booted from files, the in-flight request ended as outcome unknown (HTTP 409) after 141.6 s |
| delete | the compute sandbox gone 25.4 s after the delete |
| connected-machine | online 3.1 s after connecting; exec in 0.1 s after 90 s idle |
| cleanup | nothing left |

(Host names drop the `sbx-p4-e-host-` prefix.)

host-loss began at 22:41:26. At 22:43:22 it asked for
sbx-p4-e-host-j759, where the sandbox had just moved, to stop.
sbx-p4-e-host-xr3f logged "adopted from its files" and the
`programs_lost` alarm for the sandbox at 22:45:40.940, then fetched the
copy and booted it at 22:45:41. The boot gave a new guest boot id and a
new agent connection instance, and the owner epoch went from 3 to 5. The
program and the command in flight were gone and not run again. The
archived and the checkpointed files were kept. The late write was lost.
Either outcome was allowed for it: the suite saw the stop operation
confirmed done 167.9 s after the last checkpoint it knew of began, past
the time the next was due, so it could not rule out a later copy. That
figure is when the stop was confirmed, not when the host stopped: the
stop was asked for at 22:43:22, and j759's journal shows a checkpoint
begun at 22:43:00.391 and finished at 22:43:19.360. The group recreated
j759, and the control service issued that new instance a certificate by
identity token at 22:46:51. No run logged a warning that the guest did
not write its disks out before a pause.

Nothing woke the sandbox that the run did not ask for. The hosts'
journals (xr3f's and the lost j759's) hold 14 wake-path steps, four of
them fetch steps. They hold ten completed wakes (transitions into
running):

- seven by `agent_link`, each the suite's own request. `api.log` has an
  "a request wakes a sleeping sandbox" line just before each. Its six
  other such lines came while a wake was under way or during the
  host-loss adoption, from 22:45:22 to 22:45:43;
- three by the control service: the boot at creation, the move's
  restore on j759 and the host-loss boot on xr3f.

No step was caused by housekeeping.

Streams across launches, the subject of 6c018d4be, 0f2ac77a4 and
f68686496:

- The host agent logs at info. The debug line "an agent-link connection
  from an earlier VM process; closing it" therefore appears in no
  journal, and its absence says nothing either way.
- No journal has an "an agent-link stream cannot go on" line, a
  protocol error, a connection without a hello, or a failure to close
  waiting connections at a launch.
- After link-stream's restore from saved, the guest's console shows
  "lost this sandbox's connections" +0, and all 12 files matched both
  ways. The streams the guest kept were taken up again.
- The host ended streams the guest no longer had in two sweeps:
  - "ended=2" on xr3f at 22:40:42, after vm-crash killed the VM process;
  - "ended=1" on j759 at 22:42:10, after host-loss's wake from remote
    following the move.

  r24 and r26 show the same two sweeps, with 2 and 2.
- After host-loss the guest booted from files, so it had no streams
  left to take up. The first commands after the move and after the
  adoption answered.

r27 runs live what r26 did not. The rolled hosts ran 973142f7d,
24bcb055a, 6c018d4be, 0f2ac77a4 and f68686496 through every sleep level,
vm-crash, the move and host-loss. cc7e52d26 and 0d4a922d2 ran in the
hosts step and the pager proof, as in r26c.

The gap r24 names remains: the recovery of an output release whose
exchange failed was not exercised live (the same tests cover it). The
overlay-network option of the GCP module (off by default) was not in
this run.

The figures are the rows of `runs/r27/results.md` (and `results.json`).
The other evidence is also in `runs/r27/`:

- the stop: `suite.log`;
- the adoption and the alarm: `host-sbx-p4-e-host-xr3f.log`;
- the lost host's journal:
  `host-sbx-p4-e-host-j759@3935725393893074894.log`;
- the steps and the stream sweeps: the `compute.step` events and the
  `compute_host::resume` lines of the `host-*.log` journals;
- the wake lines: `api.log`;
- the certificates: `compute-control.log`;
- the hosts step: `hosts.log`;
- the UI screenshots: `ui-*.png`.

## The bare-metal profile on a nested host, and CPU requests (2026-10-20)

Measured on 2026-10-20 at `653fb9ec4` on one GCP n2-standard-8 in
europe-west4-a: 8 vCPUs (Intel Xeon at 2.80 GHz) and 32 GiB, a VM with
nested virtualization, host kernel 7.0, Firecracker v1.17.0 under its
jailer, the lab base image.

### First touch and steady state under each memory profile

One sandbox of 2 vCPUs and 4 GiB with a 512 MiB memory request, created
afresh by a new agent for each run (`--memory-profile`), the two profiles
alternating, twice each. Milliseconds, first run / second run:

| Guest workload | Nested (2 MiB huge pages) | Bare metal (4 KiB pages) |
| --- | --- | --- |
| `dd` 1 GiB of zeros into `/dev/shm`: memory the guest never touched | 448 / 458 | 5639 / 5548 |
| read that 1 GiB three times | 453 / 454 | 466 / 454 |
| start `/bin/true` 2000 times | 2579 / 2576 | 2693 / 2704 |
| `sort -n` 6 million shuffled numbers | 3999 / 3876 | 4048 / 3958 |
| `gzip -1` the same file | 837 / 833 | 830 / 830 |
| Python: allocate 1 GiB, then 3 million random writes into it | 3250 / 3262 | 6548 / 6446 |

Memory a guest already holds runs at the same speed under both profiles,
and so does work bound by its processors; process starts cost about 5%
more. The first touch of memory a guest has not held costs about twelve
times as much with 4 KiB pages: 1 GiB takes 5.6 s rather than 0.45 s. The
likely cause, not measured separately, is that each new 4 KiB page of a
nested guest is a fault the outer hypervisor handles too, 512 times as
many as with huge pages. The Python row is mostly that first touch (the
allocation zeroes the whole GiB). Hosts on bare metal should not pay it;
that was not measured here.

So on a nested host the bare-metal profile trades a guest's first touch of
new memory for booking each sandbox at its request rather than its whole
size. On a nested GCP host running Opengeni sessions on this profile, an
idle session sandbox of 4 vCPUs and 8 GiB held about 280 MiB in its guest,
and the host's free memory fell about 340 MiB at its first wake (8 GiB on
the nested profile).

On that host, a sandbox of 8 GiB that had just been paused and saved was
booked at 8 GiB while its VM held 336 MiB (315 MiB of guest memory and
the VMM's kernel memory): the other 7.7 GiB in its group's
`memory.current` was clean page cache from writing its image. The agent
now leaves page cache the host can drop out of what a VM holds (ADR 14),
and
`a_guests_disk_writes_are_not_memory_it_holds` checks it.

### CPU requests with every processor busy

`every_awake_sandbox_gets_its_cpu_request_when_every_processor_is_busy` on
the bare-metal profile with 5 sandboxes: each of 3 vCPUs, requesting 1500
millicores, which fills the host's 7500-millicore budget (8 processors less
the reserve of a sixteenth, at least 500 millicores). Every vCPU of every
sandbox spun, and 8 threads beside the VMs' group spun on the host, so 23
busy threads shared 8 processors; the host was never idle during the 20 s
window.

| Sandbox | Processor time, millicores | Of its request |
| --- | --- | --- |
| 1 | 1495 | 99.7% |
| 2 | 1509 | 100.6% |
| 3 | 1560 | 104.0% |
| 4 | 1597 | 106.5% |
| 5 | 1672 | 111.5% |

The VMs together got 7833 millicores, their group's weight (4500) beating
the busy threads beside it, which with everything else on the host shared
the remaining 167 or so. A sixth wake, asking for 10 millicores with none
free, was refused as host full in under 100 ms.

## Disk flushes (2026-12-08)

`lab/exp-flush.ts` on a GitHub `ubuntu-24.04` runner with KVM (nested, NVMe,
the lab on XFS in a loop-mounted file), Firecracker 1.17's Sync engine, a
guest of 2 vCPUs and 2 GiB, two rounds per mode, each boot from a cold
host page cache. `Unsafe` is Firecracker's default drive cache;
`Writeback` passes the guest's flushes on as an `fsync` of the drive's file
([ADR 47](adr/0047-a-sandboxs-disk-passes-its-guests-flushes-on.md)).
The guest saw its disk as `write through` and `write back` respectively.

| Guest work | Unsafe, ms | Writeback, ms | Flushes (Writeback) |
| --- | --- | --- | --- |
| 1000 × write 4 KiB and `fsync` | 256, 312 | 1391, 1538 | 2000 |
| 500 SQLite commits, rollback journal, `synchronous=FULL` | 289, 308 | 1088, 1138 | 2006 |
| 500 SQLite commits, WAL, `synchronous=FULL` | 164, 164 | 779, 809 | 1018 |
| `git clone --no-local` of express (200 commits) | 110, 108 | 110, 108 | 6 |
| 100 `git commit`s (git's default `core.fsync`) | 672, 643 | 570, 602 | 0 |
| `git gc` | 57, 59 | 67, 70 | 6 |
| `npm install --offline` of express | 4672, 4567 | 4651, 4647 | 2 |
| `cp -a` of express's `node_modules` | 131, 141 | 124, 142 | 0 |
| 1 GiB `dd` ending in `fsync` | 3326, 3276 | 6675, 6989 | 8 |

Under `Unsafe` the VMM saw no flush at all. Only work that syncs got
slower: an `fsync` cost about 1.2 ms on this runner instead of 0.3 ms.
The 1 GiB write's `fsync` under `Unsafe` returned with the data still in
the host's memory.

**Power cut.** `exp-flush.ts crash` puts the VM's directory on XFS over a
device-mapper linear target, boots, syncs, then has the guest append 300
log lines, create 300 files of 8 KiB (each with an `fsync` of the file and
its directory) and make 300 SQLite commits, and clone a repository and
commit 21 times, ending in `sync`. Once the guest reported all of it
done, the target was swapped for an error target without a flush, the VMM
was killed, and the host's file system was mounted again from what the
device held, after which the same disk was booted:

| Mode | Log lines | Files | SQLite rows | Repository | Guest kernel errors |
| --- | --- | --- | --- | --- | --- |
| Unsafe (2 runs) | 0 of 300 | 0 of 300 | gone | gone | 0 |
| Writeback (2 runs) | 300 of 300 | 300 of 300 | 300, integrity ok | 221 commits, `git fsck` clean | 0 |

Under `Unsafe` the guest's whole directory was gone: none of its writes had
left the host's page cache in the seconds before the cut. A cut after the
host had written some of them back would have lost the rest in whatever
order, which is how file systems tear ([ADR 43](adr/0043-a-fresh-boot-repairs-a-damaged-file-system.md)). The engine's gate keeps the Writeback
row true: `what_a_guest_made_durable_survives_its_host_losing_power`.

### Flushes on the hosts (2026-12-08)

200 writes of 4 KiB, each followed by `fsync`, in the state directory of two
production hosts (XFS in a loop-mounted file on NVMe, as the hosts run it),
with their sandboxes running, a few hours after `Writeback` went live:

| Host | p50, ms | p90, ms | p99, ms | Max, ms |
| --- | --- | --- | --- | --- |
| A | 8.9 | 13.6 | 55 | 76 |
| B | 2.3 | 3.9 | 996 | 1901 |

A guest's flush costs what the host's `fsync` of its drive file costs, so a
sandbox on these hosts pays several times the KVM runner's 1.2 ms per sync,
and on a busy host now and then a second. A CI job building a container
image, which syncs after each of its layers, saw its 132 small `COPY`
steps go from 1 to 3 s in all to 94 to 123 s, and the job from 4 to 7
minutes. Its sandbox is killed at its timeout, so its disk is now scratch
and takes no flushes ([ADR 48](adr/0048-a-scratch-sandboxs-disk-takes-no-flushes.md)).

As first shipped, that did not reach sandboxes restored from a template
(2026-12-09): three such runner sandboxes on a host reported `Writeback`
from their VMMs' `/vm/config`, the guest saw its disk as `write back`, and
2000 writes of 4 KiB with `O_DSYNC` took 30.3 s, about 15 ms each. A
restore keeps the drive its template booted with, so a scratch disk is now
part of a template's shape.
