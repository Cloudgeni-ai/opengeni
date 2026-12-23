# Run lifecycle: turns, goals, and memory

This is the orientation for how an Opengeni agent run actually executes over
time. It ties together three subsystems a contributor touching the session
workflow, the worker activity, or the runtime must keep straight. Code wins
over this doc; the canonical sources are `apps/worker/src/workflows/session.ts`,
`apps/worker/src/activities/agent-turn/` (orchestrator `run.ts`), `packages/runtime/src/runs/`,
`packages/runtime/src/model-input.ts`, and `packages/runtime/src/run-events.ts`.

Each topic has its own page. The rules to follow when you change this area are
in [`docs/rules/run-lifecycle.md`](rules/run-lifecycle.md); these pages explain
how the parts work and why.

| Topic | What it covers |
| --- | --- |
| [Turns: acceptance, claim and execution](run-lifecycle/turns.md) | What a turn is, what its acceptance freezes, how the queue works, how it is claimed, and what keeps it running. |
| [Turn startup: tools, Skills and the sandbox](run-lifecycle/startup.md) | What an attempt prepares before the first model request, and how it reaches or skips a sandbox. |
| [Agent instructions and organization agents](run-lifecycle/agents.md) | How a chat bound to an agent gets its instructions, and what an organization agent chat fixes. |
| [Chat titles, Send and the composer](run-lifecycle/titles-and-composer.md) | Chat titles, how the browser hands a message to the server, and which model it runs on. |
| [Live voice](run-lifecycle/live-voice.md) | Realtime voice on a chat: providers, delegation, durable speech and captions. |
| [Tool calls: receipts, approval, Codemode and loops](run-lifecycle/tool-calls.md) | How tool calls and results are recorded, recovered and bounded, and what happens when they repeat or fail. |
| [Settlement, waits, child results and goals](run-lifecycle/settlement-and-goals.md) | How an attempt closes, what a yielded or idle turn commits, and what makes long runs continue. |
| [Pause, Steer, Cancel and physical cancellation](run-lifecycle/pause-steer-cancel.md) | Control revisions, interruptions, and proving that cancelled work really stopped. |
| [Recovery, capacity waits and worker restarts](run-lifecycle/recovery.md) | Provider failures, subscription and sandbox capacity, database outages, worker deaths and Try again. |
| [Session wakes and reconciliation](run-lifecycle/reconciliation.md) | How a chat with work is woken, how a lost wake is repaired, and the operator tools for old stranded work. |
| [Requests a finished attempt left on its sandbox](run-lifecycle/leftover-sandbox-requests.md) | Finalization and how unanswered platform requests stop holding a box. |
| [Sandbox loss, restore and continuity](run-lifecycle/sandbox-recovery.md) | Lease warming, a lost provider, checkpoints a person or operator picks, and starting empty. |
| [Sandbox commands: start, observation and containment](run-lifecycle/sandbox-commands.md) | Retained commands on Modal, Connected Machines and other backends, and closing idle ones. |
| [Idle sandboxes and warm checkpoints](run-lifecycle/sandbox-idle-and-checkpoints.md) | Boxes held by browsers, desktops and viewers, and saving a workspace while it is in use. |
| [Conversation history, events and attachments](run-lifecycle/history.md) | The stores behind a chat, context limits and compaction, event reads, media and attachments. |
| [Request observability and debug capture](run-lifecycle/observability.md) | Startup and model request timing, fleet metrics, the Context inspector and the chat details summary. |

Put new detail on the page of its topic, not here.

## Sections older links name

- "Boxes held only by viewers": [idle sandboxes](run-lifecycle/sandbox-idle-and-checkpoints.md)
- "Tool results are lossless": [conversation history](run-lifecycle/history.md)
- <a id="failing-tool-call-loops"></a>[Failing tool-call loops](run-lifecycle/tool-calls.md#failing-tool-call-loops)
- <a id="agent-instructions"></a>[Agent instructions](run-lifecycle/agents.md#agent-instructions)
- <a id="organization-agents"></a>[Organization agents](run-lifecycle/agents.md#organization-agents)
- <a id="session-work-reconciliation-lost-wakes"></a>[Session-work reconciliation (lost wakes)](run-lifecycle/reconciliation.md#session-work-reconciliation-lost-wakes)
- <a id="codemode-recovery"></a>[Codemode recovery](run-lifecycle/tool-calls.md#codemode-recovery)
- <a id="current-workspace-retry-and-deliberate-empty-continuation"></a>[Current workspace retry and deliberate empty continuation](run-lifecycle/sandbox-recovery.md#current-workspace-retry-and-deliberate-empty-continuation)
- <a id="operator-recovery-from-an-independent-portable-copy"></a>[Operator recovery from an independent portable copy](run-lifecycle/sandbox-recovery.md#operator-recovery-from-an-independent-portable-copy)
- <a id="explicit-same-session-historical-checkpoint-consent"></a>[Explicit same-session historical checkpoint consent](run-lifecycle/sandbox-recovery.md#explicit-same-session-historical-checkpoint-consent)
- <a id="automatic-continuity-after-a-missing-managed-provider"></a>[Automatic continuity after a missing managed provider](run-lifecycle/sandbox-recovery.md#automatic-continuity-after-a-missing-managed-provider)
- <a id="empty-workspace-continuity-when-no-checkpoint-survives"></a>[Empty-workspace continuity when no checkpoint survives](run-lifecycle/sandbox-recovery.md#empty-workspace-continuity-when-no-checkpoint-survives)
- <a id="agent-loop-request-lifecycle-observability"></a>[Agent-loop request lifecycle observability](run-lifecycle/observability.md#agent-loop-request-lifecycle-observability)
- <a id="debug-context-capture"></a>[Debug context capture](run-lifecycle/observability.md#debug-context-capture)
- <a id="operational-notice-and-attachment-replay-stability"></a>[Operational notice and attachment replay stability](run-lifecycle/history.md#operational-notice-and-attachment-replay-stability)
