# 4. Memory pressure, not timers, evicts from RAM

Status: Accepted, 2026-10-16

## Context

A paused sandbox whose state is already saved costs only memory. Taking it
out of memory on a timer makes its next wake slower and saves nothing while
the host has room to spare.

## Decision

Sandboxes leave memory only when the host needs it. When available memory
falls below a low watermark, the host pushes idle sandboxes one step deeper,
least recently used first (compress where the profile allows, then end the
VM process), until the expected available memory reaches a high watermark.
Busy sandboxes are never pushed.

A sandbox whose guest runs a command counts as busy, however quiet the
command ([3](0003-activity-idle-and-sleep-levels.md)). The host knows before
memory is short, and never asks as it picks: what it picked would already
count as memory on its way back, so a host whose sandboxes all run commands
would see no shortage and never reach the rule that frees memory from
sandboxes in use ([24](0024-busy-sandboxes-are-slowed-never-frozen.md)), and
a picked sandbox's checkpoint would give way for nothing.

- Every request that can start a command counts as activity. So an answer
  that none runs stands until the next activity, and from then the sandbox
  is busy until its guest has answered again. The guest registers a command
  up to a second after its request, so an answer speaks for two seconds
  before it was asked. A sandbox that just woke is busy until its first
  answer.
- A guest too slow to answer keeps its last answer for five asks in a row
  (about 15 to 30 seconds), then only its activity counts, until it answers
  again: a hung helper cannot hold the host's memory for good.
- A guest that never answered and closes the connection, or says something
  else, does not know the question (an earlier release): only its activity
  counts, at once.

## Consequences

- Idle sandboxes stay in the fastest level for as long as memory allows.
- Eviction removes the sandboxes a timer would have picked, but only as many
  as are needed.
- When the safety save already exists, eviction is just ending a process. A
  sandbox hit by pressure before its save is saved first, which takes seconds.
- If every sandbox is busy, eviction cannot help; admission must refuse new
  work instead ([14](0014-requests-limits-and-admission.md)), and memory
  comes from the rule for sandboxes in use: bounds, then shrinking guests,
  then ending a VM whose guest cannot shrink. That rule may end a VM that
  runs a command; pressure may not.
- Asking costs a quiet sandbox nobody holds one short connection to its
  guest every three seconds. A busy or held one is not asked.
- `compute.memory.vms.ended` counts the VMs ended for host memory without
  their memory saved, by what ended them and whether a command was known to
  run. `pressure` with `running` should be 0, but for a sandbox that a
  caller put to sleep with a command in it.
