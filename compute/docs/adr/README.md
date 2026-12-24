# Architecture decisions

Short records of the choices that shape compute: what we decided, why, and
what it costs. A decision changes through a new record that supersedes the
old one; old records stay as history.

| # | Decision | Status |
| --- | --- | --- |
| 1 | [Our own sandbox system: one agent per host, Firecracker microVMs](0001-own-sandbox-system-one-agent-per-host.md) | Accepted |
| 2 | [A pure decision core](0002-pure-decision-core.md) | Accepted |
| 3 | [Idle means no activity; a ladder of sleep levels](0003-activity-idle-and-sleep-levels.md) | Accepted |
| 4 | [Memory pressure, not timers, evicts from RAM](0004-memory-pressure-evicts.md) | Accepted |
| 5 | [One memory profile per host: bare metal or nested](0005-host-memory-profiles.md) | Accepted |
| 6 | [A memory image is valid only with its disk; images are self-contained](0006-memory-images-and-disks.md) | Accepted |
| 7 | [Never delete the only good copy](0007-never-delete-the-only-good-copy.md) | Accepted |
| 8 | [Wake from object storage lazily, working set first](0008-lazy-wake-with-a-working-set.md) | Accepted |
| 9 | [VMs outlive the agent](0009-vms-outlive-the-agent.md) | Accepted |
| 10 | [The crash-safety bar](0010-crash-safety-bar.md) | Accepted |
| 11 | [The same guest network everywhere, firewalled per sandbox](0011-fixed-guest-network.md) | Accepted |
| 12 | [Templates and a ready pool for new sandboxes](0012-templates-and-ready-pool.md) | Accepted, in progress |
| 13 | [Structure rules checked on every change](0013-structure-rules.md) | Accepted |
| 14 | [Requests, limits and admission](0014-requests-limits-and-admission.md) | Accepted |
| 15 | [Placement and moving sandboxes between hosts](0015-placement-and-moves-between-hosts.md) | Accepted, built by 18 |
| 16 | [Observability: wide events, small metrics, zero alarms](0016-observability.md) | Proposed |
| 17 | [Sweeping the chunks no copy names](0017-sweeping-unnamed-chunks.md) | Accepted, safety by 25 |
| 18 | [The fleet: one service, leases in Postgres, fences on every write](0018-the-control-service-leases-and-fences.md) | Accepted, in progress |
| 19 | [An E2B-compatible front door and our own guest init](0019-e2b-compatible-front-door-and-guest-init.md) | Accepted, in progress |
| 20 | [Opengeni runs on compute through its e2b backend](0020-opengeni-runs-on-compute-through-its-e2b-backend.md) | Superseded by 21 for Opengeni |
| 21 | [Opengeni runs natively: its machine agent in every sandbox, behind the host's link](0021-opengeni-runs-natively-its-agent-behind-the-hosts-link.md) | Accepted |
| 22 | [Templates saved from sandboxes](0022-templates-saved-from-sandboxes.md) | Accepted |
| 23 | [GitHub Actions runner pools: a fresh sandbox per job](0023-github-actions-runner-pools.md) | Accepted |
| 24 | [Busy sandboxes are slowed, never frozen, and the host never runs out](0024-busy-sandboxes-are-slowed-never-frozen.md) | Accepted |
| 25 | [Pointers live in the control service, and stored objects carry their day](0025-pointers-in-the-control-service-and-objects-by-day.md) | Accepted, periods by 28 |
| 26 | [A host that shares its machine](0026-a-host-that-shares-its-machine.md) | Accepted |
| 27 | [Resizing a sandbox](0027-resizing-a-sandbox.md) | Accepted |
| 28 | [Stored objects carry their hour, and the sweep runs hourly](0028-stored-objects-carry-their-hour.md) | Accepted |
| 29 | [A sweep lists each period once](0029-a-sweep-lists-each-period-once.md) | Accepted |
| 30 | [Disk relief counts as room](0030-disk-relief-for-admission.md) | Accepted |
| 31 | [An archive stores its chunks in packs](0031-an-archive-stores-its-chunks-in-packs.md) | Accepted |
| 32 | [A lost host's sandboxes wait for it](0032-a-lost-hosts-sandboxes-wait-for-it.md) | Accepted |
| 33 | [A restart stays where it is, and a hand-off yields to a wake](0033-a-restart-stays-where-it-is-and-a-hand-off-yields-to-a-wake.md) | Accepted |
| 34 | [A checkpoint copies the disk alone](0034-a-checkpoint-copies-the-disk-alone.md) | Accepted |
| 35 | [Built images nothing uses are forgotten](0035-built-images-nothing-uses-are-forgotten.md) | Accepted |
| 36 | [Idle memory stays in RAM](0036-idle-memory-stays-in-ram.md) | Accepted |
| 37 | [Compressing idle memory is asked for](0037-compressing-idle-memory-is-asked-for.md) | Accepted |
| 38 | [A full owner hands a wake on](0038-a-full-owner-hands-a-wake-on.md) | Accepted |
| 39 | [A fresh boot waits for nothing it does not use](0039-a-fresh-boot-waits-for-nothing-it-does-not-use.md) | Accepted |
| 40 | [An image is built over the one before](0040-an-image-is-built-over-the-one-before.md) | Accepted |
| 41 | [Every host keeps each new image ahead of its creates](0041-every-host-keeps-each-new-image-ahead.md) | Accepted |
| 43 | [A fresh boot repairs a damaged file system](0043-a-fresh-boot-repairs-a-damaged-file-system.md) | Accepted |
| 44 | [A request the kernel may compress is kept by `memory.min`](0044-a-request-the-kernel-may-compress-is-kept-by-memory-min.md) | Accepted |
| 45 | [The leader removes a spare host, keeping programs](0045-the-leader-removes-a-spare-host-keeping-programs.md) | Accepted |
| 46 | [A full host tells a request it cannot wake](0046-a-full-host-tells-a-request-it-cannot-wake.md) | Accepted |
| 47 | [A sandbox's disk passes its guest's flushes on](0047-a-sandboxs-disk-passes-its-guests-flushes-on.md) | Accepted |
| 48 | [A scratch sandbox's disk takes no flushes](0048-a-scratch-sandboxs-disk-takes-no-flushes.md) | Accepted |
| 49 | [A disk grows where its sandbox runs](0049-a-disk-grows-where-its-sandbox-runs.md) | Accepted |
| 50 | [A machine going down saves its VMs first](0050-a-machine-going-down-saves-its-vms-first.md) | Accepted |
| 51 | [A sandbox leaves a draining host at a wake](0051-a-sandbox-leaves-a-draining-host-at-a-wake.md) | Accepted |
| 51 | [A checkpoint gives way](0051-a-checkpoint-gives-way.md) | Accepted |

## Format

Each record has a title, a status line with a date, and three parts:
**Context** (the forces at play), **Decision** (what we do) and
**Consequences** (what follows, good and bad, including what we gave up).
Keep it to one screen.
