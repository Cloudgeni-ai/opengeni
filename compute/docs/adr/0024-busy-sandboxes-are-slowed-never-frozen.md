# 24. Busy sandboxes are slowed, never frozen, and the host never runs out

Status: Accepted, 2026-10-29. Replaces step 3 of the relief in
[14](0014-requests-limits-and-admission.md), its rule that a running VM is
never compressed, and its fixed out-of-memory score for VMMs. Amended
2026-11-14 by
[44](0044-a-request-the-kernel-may-compress-is-kept-by-memory-min.md):
the guarantee is kept by `memory.min`, not `memory.low`. Amended
2026-11-14 by
[44](0044-a-request-the-kernel-may-compress-is-kept-by-memory-min.md):
the guarantee is kept by `memory.min`, not `memory.low`.
Amended 2026-11-23: the swap device is sized to the sandboxes' memory, its
free slots are reported and alert, and a smaller one is made anew at boot.
Amended 2026-12-27: the waits before a shrink and before ending a VM are
cut short when the room left before the wall will not last them, and cache
the VMs keep is dropped before either.
Amended 2026-12-28: with hardly any room left a VM is ended without asking
its guest or waiting for one that answered, and its memory is taken back
without waiting for its threads.

## Context

A sandbox has a request (its guarantee) and a limit, and may use the space
between them while the host has some spare. When sandboxes in use grew past
what the host had, step 3 of 14 paused and saved the one furthest above its
request, held or not, until there was room. That is the wrong last resort
for anything that talks to the outside: a paused CI runner cannot answer
GitHub, nothing asks for it awake, and GitHub gives the job up after ten
minutes. One host lost two release builds in a day that way (23 pauses for
pressure in two days), and freeing one runner's memory took minutes of
compression, saving and upload at the moment memory ran out. Chats lose
open connections, servers and downloads the same way. Pausing an idle
sandbox stays right: nobody is waiting on it.

Memory comes back from a running VM in three ways: its guest gives some
back (seconds, cooperative), the host kernel compresses its pages
(instant, page by page, slower to touch again), or a process ends. Only
the kernel acts fast enough to keep a host from running out; the agent
samples once a second.

## Decision

- **A sandbox in use is never paused or saved for memory.** Relief pauses
  only idle sandboxes and ready spares (step 1 of 14) and asks balloons
  of idle sandboxes (step 2); step 3 is gone, and on a host with this
  rule no balloon is ever pressed on a sandbox in use: in the lab a
  3 GiB balloon on a busy guest holding 3.25 GiB stalled it so far that it
  could not answer a shrink. Idle means that memory pressure may put it
  to sleep: a sandbox that never sleeps, such as a CI runner ended at its
  timeout, is in use however quiet it is, since its work goes on with
  nobody calling it. A sandbox an earlier agent paused for memory still
  wakes by itself once there is room.
- **Running VMs that may borrow are compressed** on hosts with 4 KiB
  pages, zswap and a swap device: for a VM whose request is below its
  limit, `memory.zswap.max` and `memory.swap.max` open from launch,
  `memory.zswap.writeback` always 0, so nothing reaches the device. A VM
  guaranteed all of its memory never borrows, so it keeps zswap closed
  while it runs, as under 14. zswap still takes a swap slot per page at
  its original size, and stops taking pages while its pool is full, so the
  agent warns on swap smaller than the sandboxes' memory and a pool under
  20 %.
  Elsewhere the rule below does nothing and the host behaves as before,
  minus step 3.
- **The slots run out before the pool** (amended 2026-11-23). Guest memory
  compresses several times over: one host held 12.3 GB of a sandbox's
  memory in 1.7 GB of pool, about 7:1. Its 16 GiB swap file, a quarter of
  its 61 GiB of sandbox memory, was full with the pool a tenth used; three
  sandboxes in use then grew past their requests together, the kernel
  could compress none of them, and it ended four VMs at the wall. So the
  swap device should be at least as large as the sandboxes' memory, which
  host-setup's default already is: the agent warns at start below that,
  `compute.host.swap.total` and `compute.host.swap.free` report the slots,
  and a host with under 15 % of them free for five minutes alerts. A swap
  file an earlier setting left smaller than host-setup would make now is
  made anew at the next boot, before any VM runs, when it holds nothing.
- **The guarantee is kept by the kernel.** The kernel charges a VM's
  compressed pages to its group, and `memory.low` protects an amount, not
  pages. So the agent keeps each running VM's `memory.low` at its request
  plus what it compressed (`memory.zswap.current`): what it holds
  uncompressed is then never pushed below its request while anything
  above a request is left to take.
- **The borrower pays.** Under the VMs' parent `memory.high` (14) whoever
  allocates reclaims, so a sandbox growing within its request would pay
  for another's borrowing. Instead the core gives every running VM a
  `memory.high` of its `memory.low` plus a level of borrowed memory, so
  that the borrowed memory of all of them fits in what the host has above
  every request and the low watermark. Sandboxes in use share that room
  first, with one level for all (water-filling: the smaller borrowers keep
  what they have, the largest give back first); idle ones get what is
  left. Past its own high a VM waits on its own allocations while the
  kernel compresses its coldest pages: it runs slower, and only it. A
  level that holds nobody back still keeps any one VM from taking more
  than is left. Settings change only by 64 MiB or more. Memory on its way
  back (sandboxes being put to sleep, spares ending) counts as available,
  so no sandbox in use is compressed for memory an idle one is about to
  give back, and a sandbox being put to sleep is left out of what running
  ones hold. Ready spares wait while the levels hold anyone back.
- **The reserve is free memory, not cache.** The levels count page cache
  charged to the VMs' group as available, since the kernel can drop it at
  once. But the kernel holds the group to its `memory.high` by all it
  charges, cache included, and that cache builds up whatever the VMs do
  now: what their disks read and wrote, and what VMs that ended left to
  the group. On a bare-metal lab host it filled 900 MiB of a 1 GiB
  reserve after a few sandboxes had come and gone, and a neighbour
  growing 1 GiB within its request waited 1% of the time while it dropped
  that cache and compressed the borrower beside it at the shared high. So
  whenever less than the low watermark is free under the VMs' high, the
  agent drops the group's cache, and only cache (`memory.reclaim` with
  `swappiness=0`, Linux 6.9 and later), by the difference, in the
  background, 32 MiB at a time, reading again after each step, and
  stopping when a step frees less than a quarter of what it asked.
- **What the kernel cannot hold costs the borrower too.** A `memory.high`
  only bounds what the kernel can compress: pages that do not compress
  (random or compressed data), a full pool or swap device leave a VM above
  its high, and one that has stopped allocating never even slows. Its
  neighbour growing within its request would then take the host down to
  the wall. So while less than the low watermark is available, a VM
  holding more than 64 MiB above its high on a reading, and not 64 MiB
  lower than on the reading before, counts as one the kernel cannot hold;
  one coming down, however slowly, is left to come down. After 10 s of
  that it is treated as costing the others, as a short host is: its guest
  is asked to free what it holds above its high. The 10 s count only once
  the host has brought the VM down as far as the kernel takes: before the
  kernel compresses any of a VM that has just written gigabytes it ages
  its pages, and on a one-CPU or busy host that took 6 to over 12 s at
  about 1 MiB/s before compression ran at about 240 MiB/s. A VM the host
  is still bringing down gets 60 s without coming down instead. Its
  neighbour does not pay meanwhile: the VM's high holds it where it is,
  the neighbour's low keeps its request, and the wall below stands.
- **A high is never set below what a VM holds while its memory may not
  compress.** Past its
  `memory.high` every page a VM takes waits, about 64 s times the square
  of how far past it is (as a share of the high) for every 256 KiB, at
  most 2 s: in the lab a VM bounded at half of what it held in random data
  stopped, its guest could not answer the shrink, and the VM was ended.
  So the agent brings a VM down in 64 MiB steps of its own reclaim, the
  first with the high at what the VM holds, and the next ones, once a
  step compressed, a thirty-second below it: a VM that compresses pays
  for what it takes meanwhile by compressing itself. Where the kernel
  takes no more, the high goes back to what the VM holds: only its growth
  past that waits. A new bound never raises a high above where it holds a VM
  unless the bound itself is higher, so a VM the kernel could not
  compress cannot grow by being bounded again. The agent reads each VM's
  `memory.high` with its other memory readings, and bounds a VM held
  above its bound again once it has come down by 64 MiB. Each page the
  kernel compresses is charged back to the VM at its compressed size, so
  while bringing a VM down the agent raises its high by what it
  compressed since the bound was set: the VM ends with what it holds
  uncompressed at its bound, never below. A pause lifts the high
  entirely, since a paused VM allocates nothing and its own save must
  not wait on it, and a resume sets it again from the next reading.
- **Memory that does not compress is not scanned again.** zswap takes a
  swap slot for every page reclaim hands it; one it refuses keeps its
  slot and stays in RAM, unmapped from the VM, to be handed to it again.
  In the lab, reclaim of a VM full of random data never ended: it scanned
  millions of pages for a few thousand, the VM faulted its own pages back
  all along, and its guest could not answer. So each step lets the VM
  hold one step more of swap than it does (`memory.swap.max`); once that
  is spent the kernel takes none of its anonymous pages, for that reclaim
  or any other, the VM's own and the host's included, and the step ends.
  A step that spent most of that swap on pages zswap refused closes the
  VM's swap: what it compressed stays so, nothing more is taken, the rest of
  the descent drops only cache, and its growth past its high only waits
  until its guest is shrunk. A later bound tries it again for one step,
  and a lifted bound, a pause or a resume opens it. Memory that does not
  compress costs a VM at most a step's work each time it is bounded. Once
  a step showed that the VM's memory compresses, one refusing step is not
  enough: reclaim walks pages coldest first, a run of them may not
  compress among many that do, and the counters lag the step a little.
  The swap of such a VM closes after two refusing steps in a row, or one
  that also brought it no lower, so memory that does not compress costs
  it at most one step more, and a VM whose memory compresses is not left
  with nothing the kernel may take (closed after one such step, the
  borrower's program was ended instead of compressed in three of five
  gate runs). **A page counts as refused only if zswap says so** (amended
  2026-12-28): the slots a step took less the pages kept out of RAM
  (`zswpout` and `swpout_zero`), but never more than zswap's own counts in
  debugfs rose by. Until then every slot without a kept page counted. But
  on a busy host the kernel gives pages their slots and then holds them
  back, because something else still has hold of them: beside busy
  processors 20 steps on memory that all compresses left 32 to 55 of their
  64 MiB without a kept page, and zswap had refused 1.2 MiB of it at most.
  Two such steps in a row closed the swap, and the borrower's program was
  ended in 5 of 96 runs. A step whose pages were held back shows nothing,
  and the descent goes on, adding up what zswap refused in such steps; it
  gives up after four in a row that brought the VM no lower. zswap's counts are the whole host's and a page each
  without transparent huge pages. Where they cannot be read, or its pool
  is so full that it refuses uncounted, every slot without a kept page
  counts, as before. A new bound starts from where the one before settled, never
  from the thirty-second below that a descent it overtook left.
- **The guest is asked to shrink.** When the host is short even with
  every running VM at its request and what is on its way back counted,
  for 10 s (by then pressure has put to sleep every idle sandbox it
  could), or the kernel has not held a VM to its bound for 10 s while the
  host is pressed, the guest of the sandbox in use holding the most host
  memory above its request, compressed pages included, among those that
  cost the others is asked over the restore-notice port to free what the
  host is short of (or what that VM holds above its high), never below
  its request. An idle sandbox is put to sleep instead, never shrunk. A
  VM that only stalls (all its threads waiting on memory, `full avg10` of
  its `memory.pressure`) slows only itself, and is never shrunk or ended
  for it: its stall is reported. Until it answers, the VM's high is lifted
  to what it holds plus 256 MiB, the least a shrink asks, so that its
  guest can run to answer; the first reading after the answer bounds it
  again. The guest init drops its page cache and then ends, one at a time
  and at most eight, the processes its kernel's out-of-memory killer
  would end first, sparing itself, the services it supervises (envd,
  Opengeni's agent, the image's command), kernel threads and processes
  marked -1000, and never choosing again one it signalled. It ends none
  after 8 s and answers what it freed, what it ended and whether
  anything is left it may end; the agent waits 15 s for that answer, the
  core 10 s more for the agent's word. The program that used too much
  sees `Killed`; the sandbox, its files and its other programs run on.
  A GitHub Actions runner gives its job's steps an `oom_score_adj` of
  500 and keeps itself at 0, so it is the step that ends, and the runner
  reports the failed job. One shrink or end at a time per host, the next
  only on a reading taken 10 s after, once freed pages have reached the
  host.
- **A VM is ended only as a loud last resort**: the host is still short
  with every VM at its request, or the kernel still cannot hold a VM to
  its bound while the host is pressed, and the guest of the one furthest
  above its request (by at least 256 MiB) among those cannot shrink: it
  has nothing left to end, does not answer within 15 s, or is older than
  shrinking. The
  `ended_for_memory` alarm counts it; the VM is restored from its last
  copy as any VM that ended on its own, and its wake waits for admission.
- **No wait is longer than the room left lasts** (amended 2026-12-27). The
  10 s, 60 s and 15 s above assume that the room between the low watermark
  and the wall outlasts them. Measured with a borrower whose memory does
  not compress and a neighbour that grew 100 MiB a second within its
  request, it did not: the guest was not asked in time, and the kernel
  ended both VMs. So the agent also reads what the VMs may still take
  before the wall (their `memory.max` less what they hold; what is
  available says 0 from their `memory.high` on), and how fast that went
  over the last two seconds. From twice the low watermark down it reads
  that alone four times a second, and twelve times once less than 512 MiB
  is left: the later the host may look again, the earlier it has to act,
  and the more often for growth that then stops by itself. While less than
  the low watermark is available, or less than that is left before the
  wall:
  - When the room will not last 5 s, the guest of a VM that holds 64 MiB
    or more above its high is asked at once if its memory was found not to
    compress: if a step of its descent closed its swap, or took next to
    nothing. Only its guest can give that memory back. Any other VM the
    kernel usually brings down in the end, though it can take ten seconds
    to start, and borrowing should cost a sandbox speed, not programs.
    What was found is forgotten once the VM holds no more than its
    request: what it borrows next is other memory.
  - It is asked for what it holds above its high and what goes in the next
    10 s at the present rate, though never for more than it borrowed: asked
    for the first alone, a guest had to end the next program seconds later,
    or its VM ended with programs left that could have been.
  - **With less than 128 MiB left, the VM is ended at once** (amended
    2026-12-28), that of any borrower 64 MiB or more above its high, at
    whatever rate the room goes, and whether or not its guest was asked or
    has answered. No earlier, because the host cannot know that growth is
    about to stop: in CI, a neighbour that took 1 GiB at up to 375 MiB a
    second and no more stopped with 180 to 440 MiB left. And not by the
    rate, because past their `memory.high` the kernel holds all VMs back,
    so what they still ask for does not show: in one run the room went by
    30 MiB a second for two seconds and then by 57 MiB in a quarter of one;
    in another both VMs stood still for 16 s with 66 MiB left, the
    neighbour within its request too.
  - Until then the guest was asked there too, and given 2 s to answer and
    2.5 s more for what it freed to arrive, unless the rate said that the
    room would not last. That cannot be made safe. In one run the guest
    answered after 0.35 s that it had freed 3.3 GiB; the host saw none of
    it for 2 s, in which the room stood still at 55 MiB, and then the
    kernel ended both VMs. **What a guest says it freed is not room on the
    host**: its kernel hands free pages back in steps two seconds apart.
    Over 89 answers the room had grown by 128 MiB after 1.6 s in the median
    and 3.0 s at most, or the VM was ended first; after a VM was ended,
    0.25 s in the median. Of 48 borrowers asked with less than 128 MiB
    left, 46 lost their VM all the same. So there only room that is seen to
    come back counts, over the last half second.
  - **The next borrower does not wait 10 s either.** It is asked once what
    the last one gives back is due: 2.5 s after an answer that it freed at
    least 256 MiB, 1.5 s after a VM was ended, at once after a guest that
    did not answer. One that can give nothing more is passed over while
    there is time to ask another. With less than 128 MiB left the next VM
    is ended 0.6 s after the last if no room has come back by then: a VM of
    18 GiB gave nothing back for 0.16 s after it was killed, 1 GiB after
    0.23 s and all of it after 1.15 s. What one still gives back is waited
    for, even when another guest answers in the meantime. The kernel is
    asked to take an ended VM's memory back at once (`process_mrelease`,
    Linux 5.15): by itself it does so only when the last thread has ended,
    and one that was taking memory past its `memory.high` first went on
    reclaiming, for up to 5 s with nothing back. It can be asked only while
    a thread of the VM still has that memory. After that whoever still
    looks at it frees it, a reclaim or a monitor, as slowly as that one
    gets a processor: asked by an ordinary thread on a busy host, more than
    half the calls came too late, and the memory took up to 3.6 s. So a
    thread of its own, ahead of the ordinary ones, kills the VM and asks
    right after. The agent warns at its start where the kernel refuses that
    thread real-time priority (`SCHED_FIFO`). And what the VMs hold in
    all is read last of what a look reads: beside a VM that ends, a read of
    `memory.stat` waited for up to 2 s, and a total read before it had a
    second VM ended when 2 GiB had come back. With the 10 s, a
    model of the host with one to six borrowers reached the wall in 156 of
    360 cases, from 300 MiB a second and four borrowers; now in none, at up
    to 600.
  - **Borrowers can cost the others together.** The bounds share what the
    host lacks among all who borrow. With the wall in sight that is about
    the low watermark, so many that hold about the same are each less than
    64 MiB above their high, however much they hold together. In the model
    nobody was then asked or ended in time: the wall could be reached from
    ten equal borrowers on, and from six where the low watermark is
    512 MiB. So with less than 128 MiB left, less than the low watermark
    available and nobody 64 MiB above its high, everyone in use who borrows
    counts, and the one that holds most above its request is ended first.
    One less than 256 MiB above it is only asked.
    The model then never reached the wall with 2 to 72 equal borrowers and
    low watermarks from 512 MiB to 4 GiB.
  - Until the guest answers, its high is lifted by a quarter of the room
    left and at most 64 MiB, not by 256: it is room taken from the others.
- **Cache goes before programs** (amended 2026-12-27). Before a guest is
  shrunk or its VM ended, the agent drops the page cache VMs keep under
  their `memory.min`, the borrower's first and then the others'
  ([44](0044-a-request-the-kernel-may-compress-is-kept-by-memory-min.md)),
  when there is at least 256 MiB of it, and looks again half a second
  later. With less than 128 MiB left it looks after a fifth of a second,
  and with less than 64 a VM is ended first. It drops cache at
  most once a minute: a sandbox that reads the same files again at once
  would otherwise drop and read them in turn while nothing else gave.
- **The kernel's wall, if the agent cannot act in time.** The VMs' parent
  group gets `memory.max` at the host's memory less the midpoint of the
  two watermarks, above its `memory.high` (14 measured a low watermark
  short of all of it as too little: the kernel's own memory left under
  350 MiB), so the VMs together never take the agent's or the host's
  memory. Each VMM and pager has an `oom_score_adj` of -999
  times its request over that wall plus swap (the kernel scales by both),
  so the kernel's choice at the wall is the VM furthest above its request.
  Every kill by the out-of-memory killer in the VMs' group is the
  `oom_killed` alarm.
- **A host shared beyond compute** says how much of its memory compute may
  use (`--memory-total-mib`): the capacity, the watermarks, `memory.high`
  and the wall come from that share, so sandboxes never take memory
  promised to VMs beside them.
- **Observability.** Host metrics, with no sandbox labels (16): memory
  requested, borrowed, compressed and out of RAM by running sandboxes;
  running sandboxes by memory stall (under 1 %, to 10 %, to 40 %, above);
  the borrowed level for idle and busy sandboxes, how many it holds back,
  how many the kernel cannot hold to their bound and how many it is still
  bringing down to it, the memory on its way back, and the shortfall;
  shrinks by answer, memory they freed and programs they ended; the two
  alarms. Each shrink is an event naming its sandbox
  and the programs it ended, and each running sandbox's periodic summary
  carries its peak use, request, compressed and swapped memory and its
  stall time, from which requests and packing are tuned per kind of job.
  The compute dashboard has a Sandbox memory row, and sandboxes stalled
  above 40 % for ten minutes alert.

## Consequences

- No sandbox in use is frozen for memory. Past its request a sandbox
  runs slower when the host is short, and the dashboards show which and
  by how much. A CI job either finishes slower or, when memory cannot be
  had at all, fails with a named program killed, as on any machine out of
  memory.
- Ending a whole VM is an alarm, not a routine step.
- Compression costs processor time on the borrower. Pages that do not
  compress (archives, images, already compressed caches) stay in RAM, so
  a host of such sandboxes reaches the shrink sooner.
- While the kernel cannot hold a borrower to its bound, the host has less
  than its low watermark free for about 10 s before the borrower's guest
  is asked to shrink, or less when that will not last; a neighbour that
  grows past what is left in that time waits at the VMs' shared
  `memory.high`.
- Each VM's level is computed from one reading, so several borrowers
  growing at once between readings can take a little more than the room
  left. The low watermark absorbs that, the kernel reclaims at the shared
  `memory.high`, and the wall stops the rest.
- A sandbox within its request grows at once into the free reserve. Past
  it, growing into memory borrowers hold, it waits on their compression,
  which ran at about 200 to 250 MB/s for one borrower of partly random
  data on the lab's bare-metal host (zstd): a neighbour taking 1 GiB in a
  second beyond the reserve waits a few seconds. The reserve is the price
  of not waiting, and per-sandbox stall time shows who waited.
- A borrower's file cache is compressed with the rest of what it holds:
  its guest drops cache only when asked, in a shrink.
- Some kernels drop more cache than asked. On Linux 7.0 with the
  multi-generation LRU, each `memory.reclaim` write on the lab host took
  about half of the group's coldest cache whatever amount it named
  (526, 262, 131 and 65 MiB for four 32 MiB asks), where 6.18 took what
  was asked. A drop there takes more than the reserve lacks, and that
  cache is read from disk again when used. Only cache is over-dropped:
  what a step compresses of a VM's own memory is bounded by the swap the
  agent lets that step take, not by how much one write asks.
- On kernels whose `memory.high` writes cannot be non-blocking (before
  `O_NONBLOCK` support), a write reclaims toward the new high before it
  returns. Since a high is set at most a thirty-second below what a VM
  holds, and only once its memory compressed, that is at most a step's
  reclaim and what the VM took since it was read.
- The kernel can end more than one group at the wall before the first
  frees its memory (measured: three within 1.2 ms). The wall is a
  backstop; the shrink and the levels are what should act.
- A neighbour can still grow too fast for the host to act (measured
  2026-12-28 with 1,120 MiB from the low watermark to the VMs'
  `memory.high` and 60 MiB more to the wall, and a borrower whose memory
  does not compress): at 100 to 600 MiB a second the kernel ended nothing,
  in one run each at 100 and 200 and two at each higher rate; at 700 and
  at 800 it ended a VM in one of two. A host with less room, or with less
  of the processor to spare, reaches that sooner.
- That also rests on how soon an ended VM's memory starts to come back:
  0.16 s where it was measured. In the model, with 0.4 s in its place, many
  cases reached the wall from 300 MiB a second.
- Growth that comes within 128 MiB of the wall and then stops by itself
  costs the borrower its VM for nothing.
- A borrower loses its VM, not only a program, when the room is gone
  before its guest was asked in time and the host has what it freed: where
  the neighbour grows fast, where it is not known yet that the memory does
  not compress, and with so many equal borrowers that none is 64 MiB above
  its high.
- A borrower that is idle is paused and saved, not asked or ended, and its
  memory is back only once it is saved. A neighbour that grows fast can
  reach the wall before that.
- Guests older than this release cannot shrink; on a short host they go
  from compression to an ended VM.
- Not done: overflow of compressed pages to an encrypted local SSD, and
  bounding the guest's workload with a cgroup of its own in place of
  ending its processes from user space. Either is added if the metrics
  show compression or the shrink running out.
