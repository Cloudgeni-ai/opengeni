# Stored session data and event delivery: rules

Read this before you change this area. Background: `docs/run-lifecycle.md` and `docs/session-storage-lifecycle.md`.

## What is stored where

- **Three memory stores, three jobs.** `session_history_items` is protocol-preserving, exact JSON conversation truth fed to the model (default read path); SDK-origin history, pending tool call/result receipts, approval snapshots, and durable event projections pass through one protocol boundary that omits only object properties whose JavaScript value is `undefined` (JSON-wire absence) and rejects every other non-JSON graph with a path. Accepted user, agent, tool, and source content is never regex-scanned or rewritten because it resembles a credential. `session_pending_tool_calls` holds in-flight receipts plus the bounded `requires_action` open suffix (pending call, tied reasoning, interruption kind); unpaired calls never enter model-facing history. `agent_run_states` holds the open-suffix sentinel plus approval/human-input control snapshots and is never conversation memory — resume uses the open suffix plus paired history. `session_events` is the exact append-only human/audit timeline for accepted payloads and must never be fed back to the model; deterministic size/protocol projections are separate from content classification. Sandbox recovery state is separate again in `sandbox_session_envelopes`. Knowledge (`knowledge_entries` and exact revisions) is durable retrieval context, never conversation memory. It replaces Memory and the separate reviewed-Knowledge writer after maintenance migration 0461. An exact live attempt uses `knowledge_save` with accepted Agent learning settings: Automatic publishes; Review first stores an inactive revision without pausing; Off refuses authoring while existing retrieval remains available. Scope and transitive evidence checks precede ranking and counts; relationships never grant access. Personal Knowledge follows the verified initiating human. Instructions and Skills retain their native authorities and use adjacent learning settings. Policy is immutable per accepted logical turn and scheduled run; children/recovery preserve their producer policy. Historical Memory, learning and scoped-claim records remain audit/compatibility evidence, not new writers. Already answered legacy confirmations recover only against their original exact proof. See `docs/knowledge.md` and `docs/run-lifecycle.md`.

Ordinary chat restore retains the old bundle and transcript for 35 days for
database recovery. Deletion and applied secret scrubs supersede that window;
never put a blanket delay on the archive deletion worker. See
[`docs/session-storage-lifecycle.md`](../session-storage-lifecycle.md#recovery-and-deletion).

## Events

- Browser streaming uses `GET /v1/workspaces/:workspaceId/sessions/:id/events/stream` with SSE.
- Core NATS is the realtime bus between producers and API instances. Every supported
  `EventBus` must pair accepted durable session-event publication with versioned
  subscriber-recovery notification so an API instance performs one bounded Postgres
  catch-up after reconnect; a publish-only embedded bus is supported only when it
  provides that recovery capability, and missing capability fails readiness/startup
  before durable outbox acknowledgement.
- Workspace-control events are compact invalidations, not evidence blobs: control reasons and
  actors have canonical UTF-8 ingress/storage bounds, legacy rows carry explicit loss facts, and
  REST/NATS/SSE projections are independently byte-bounded. The rolling storage migration rewrites
  only pre-existing cap violations; already-bounded legacy rows stay untouched with projection-time
  byte facts.
- **Session replay must bound upstream payload reads.** SSE uses byte-selected durable pages before formatting frames. Interactive page planning sizes only the selected prefix; one oversized event stays complete and travels alone. A short page is not EOF, and the downstream one-frame queue is not a substitute for an upstream byte bound.
