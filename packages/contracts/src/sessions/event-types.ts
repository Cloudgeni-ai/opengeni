import { z } from "zod";
import { defineSchema } from "../define-schema";

export const SessionEventType = /* @__PURE__ */ defineSchema(() =>
  z.enum([
    "usage.threshold_reached",
    "usage.exhausted",
    "usage.period_reset",
    "session.created",
    "session.variable_sets.updated",
    "session.runtime.configured",
    "session.personal_resources.attached",
    "session.visibility.changed",
    // Defensive read/transport projection for a malformed or historically
    // oversized retained event envelope. The original row stays durable; this
    // explicit synthetic type prevents unbounded free-form envelope fields from
    // crossing NATS, SSE, REST, or browser boundaries.
    "session.event.envelope_omitted",
    "session.status.changed",
    "session.realtime.started",
    "session.realtime.ended",
    "session.requiresAction",
    // An email that waits for the person's approval while the agent goes on. It
    // names the approval as `session.requiresAction` does, but pauses nothing.
    // Withdrawn: the agent took it back before anyone decided it.
    "session.approval.waiting",
    "session.approval.withdrawn",
    "session.humanInput.requested",
    // An agent's notification to the person who owns the session (notify_user),
    // and its withdrawal. They drive that person's inbox and phone notifications.
    "session.notification.posted",
    "session.notification.withdrawn",
    // An agent ringing the person's phones (call_user), and how the ring ended.
    "session.agentCall.ringing",
    "session.agentCall.settled",
    // A decision card an agent posted (or updated) in its chat, and its
    // withdrawal. An answer is an ordinary `user.message`.
    "session.card.posted",
    "session.card.withdrawn",
    "session.context.compaction.requested",
    "session.context.compaction.started",
    "session.context.compacted",
    "session.context.compaction.skipped",
    "session.context.cleared",
    "user.message",
    "user.pause",
    "user.approvalDecision",
    "user.humanInputResponse",
    "turn.queued",
    "turn.started",
    "turn.completed",
    "turn.failed",
    "turn.cancelled",
    "turn.superseded",
    "turn.recovery.requested",
    "turn.dispatch.expired",
    "turn.capacity_waiting",
    // Compact, attempt-fenced user-visible worker preparation checkpoints. The
    // payload phase is a closed enum and terminal events carry durationMs; no
    // session-specific value is ever promoted into Prometheus labels.
    "turn.startup.phase.started",
    "turn.startup.phase.completed",
    "turn.startup.phase.failed",
    "agent.message.delta",
    "agent.message.completed",
    "agent.reasoning.delta",
    "agent.toolCall.created",
    "agent.toolCall.output",
    // Attempt-fenced provider Responses lifecycle metadata (request identity,
    // liveness policy, first-event/terminal phase, provider request id). Never
    // request body, credentials, or model output.
    "agent.model.request",
    "agent.model.usage",
    "tool.auth_needed",
    // Tool discovery (tool_search, tool_list) showed no new Connect card for
    // an integration a request may name: skipped (and why), already in the
    // chat, not shown by the card tool, or a failed card call. Payload:
    // source, outcome, reason, the bounded query, and capability ids and names.
    "tool.discovery_card",
    "credential.auth_needed",
    "agent.updated",
    "rig.setup.started",
    "rig.setup.completed",
    "rig.setup.skipped",
    "rig.setup.failed",
    "sandbox.operation.started",
    "sandbox.operation.completed",
    "sandbox.operation.failed",
    "sandbox.recovery.selected",
    // A tool was refused because the organization has no verified card: the
    // chat shows Add a card at that step, also when it is opened again later
    // ({toolName}).
    "sandbox.card_required",
    "session.command.backgrounded",
    "session.command.finished",
    "session.wait.started",
    "session.wait.finished",
    "sandbox.command.output.delta",
    "artifact.created",
    "knowledge.confirmation.recovered",
    "instruction.confirmation.recovered",
    "knowledge.source.prepared",
    "knowledge.source.failed",
    "goal.set",
    "goal.updated",
    "goal.progress",
    "goal.rewrite.proposed",
    "goal.rewrite.rejected",
    "goal.completed",
    "goal.paused",
    "goal.resumed",
    "goal.cleared",
    "goal.held",
    "goal.continuation",
    "system.update.pending",
    "system.update.delivered",
    "system.update.superseded",
    "system.update.cancelled",
    "system.update.settled",
    "session.control.paused",
    "session.control.resumed",
    "session.control.steer_requested",
    "workspace.inference.paused",
    "workspace.inference.resumed",
    "session.queue.changed",
    "session.queue.prompt.cancelled",
    "session.queue.history",
    // A terminal/stale activity callback is retained as an audit wrapper rather
    // than being dropped or emitted as though it belonged to the current turn.
    "turn.event.rejected_late",
    "memory.saved",
    "memory.corrected",
    // Channel-B desktop pixel-plane signals (07-channel-b §1.2). The pixel socket
    // carries opaque RFB and cannot carry a control message the client can act on,
    // so these ride the durable, sequenced, gap-filled Channel-A SSE spine.
    "stream.url.rotated", // re-minted {url,token,expiresAt} on box rollover (event-driven)
    "stream.opened", // a viewer attached (audit + refcount visibility)
    "stream.closed", // a viewer detached / was reaped
    "stream.revoked", // a grant was revoked → connected clients MUST disconnect now
    // Desktop recording signals. The capture loop records the same display humans
    // watch, then stores the finalized artifact for replay.
    // → storage. The artifact ref rides the AVAILABLE event (storageKey, NOT a
    // long-lived URL — clients mint a short-TTL signed GET via the route).
    "recording.started", // ffmpeg launched on :0 (mode/codec/dimensions)
    "recording.available", // finalized: bytes PUT to storage, replayable
    "recording.failed", // ffmpeg/box-death/rollover/upload error — no artifact
    // Structured-service notifications. File, Git, and terminal reads are
    // synchronous API-direct point
    // queries (their result is the HTTP response, NEVER an event). What rides A1
    // here are the side-effect NOTIFICATIONS — a path changed, git state changed,
    // a pty opened/printed/exited — durable, sequenced, gap-filled like every
    // other session event, so any viewer's Pierre tree / diff / terminal stays
    // live. fs.changed/git.changed are cache-invalidation signals; the pty.*
    // events carry the interactive terminal byte stream.
    "fs.changed", // a path was created/modified/deleted (write or agent mutation)
    "git.changed", // working-tree/index/HEAD changed (debounced re-probe)
    "terminal.pty.started", // an interactive PTY session opened (carries ptyId)
    "terminal.pty.output.delta", // PTY stdout/stderr bytes (separate from command.output)
    "terminal.pty.exited", // PTY session ended (exitCode/reason)
    "session.title_set",
    // A chat's description or avatar changed (display metadata only).
    "session.profile_set",
    // Who the chat waits on, or that it no longer waits (./session-links.ts).
    "session.waiting_on.changed",
    // The chat's Linked items changed; the payload carries the whole list.
    "session.links.changed",
    // A guided agent setup on the chat changed (./agent-setups.ts); read it again.
    "session.agent_setup.changed",
    "session.model_settings.updated",
    // An authorized person or host changed the task root's usage limit.
    "session.usage_limit.updated",
    "session.mcp.approval_policy.updated",
    "session.tool_policy.updated",
    "session.agent.updated",
    // The Skills a session carries itself were replaced (names only).
    "session.skills.updated",
    // A person removed repositories from the chat; access ends on the next
    // Git or GitHub call and the next turn removes their sandbox folders.
    "session.resources.removed",
    // A repository was attached to the chat after it started, such as one the
    // agent asked for and a person approved. The next turn clones it.
    "session.resources.added",
    // An organization agent's tool server is attached without a usable login
    // for this turn (`reason`: missing_credentials or credentials_expired).
    "session.tool_server.unavailable",
    // Multi-account Codex (P1): the account a session's turn runs on changed
    // (manual switch in P1; failover/rotation in P3 reuse the same event). Drives
    // the in-session "Running on:" indicator's live flip.
    "codex.account.switched",
    // Provider-neutral, lease-backed serving selection and actual transitions.
    // Accepted model settings stay unchanged; payloads contain opaque ids only.
    "subscription.account.selected",
    "subscription.account.switched",
    "codex.account.selection.changed",
    // A person chose the account a session runs on (any provider's shared
    // connection or their own personal one), or returned it to automatic
    // placement. Payload: provider, connectionId (null for automatic), choice,
    // appliedTo, turnId and the choosing subject; never credential material.
    "model_account.selection.changed",
    // credential allocator per-turn selection audit. Payload is metadata only: credential row
    // id, bounded strategy/reason, and pool counts — never token material.
    "codex.credential.selected",
    // Adaptive fleet shadow decision record. Contains only bounded opaque candidate aliases,
    // normalized pressure/cache/confidence features, deterministic fingerprints,
    // the actual-vs-shadow comparison, and no credential/account identity.
    "codex.fleet.decision",
    // credential allocator durable zero-capacity wait lifecycle. Runtime/system events only;
    // no synthetic user message is created when capacity returns.
    "codex.capacity.waiting",
    "codex.capacity.resumed",
    "codex.capacity.superseded",
    // Sandbox durability observability (sandbox-file-persistence). The 2026-07
    // incidents (mid-session box death with /workspace loss; a fatal manifest-env
    // delta on a live box) were near-unattributable because box lifecycle left no
    // durable trace — only worker logs, which rotate within hours. These events
    // make every box transition and env recomputation drift readable from the DB
    // alone. Payloads carry ids/flags/key NAMES only — never env values (secrets).
    "sandbox.box.created", // box cold-created/cold-restored ({hydrated: "archive"|"none"})
    "sandbox.box.lost", // resume-by-id found the box gone (provider NotFound)
    "sandbox.box.terminated", // reaper drain terminated the box ({actor, persisted})
    "sandbox.box.snapshot", // mid-session /workspace snapshot persisted ({trigger})
    "sandbox.env.drift", // recomputed manifest env != live box env (key names only)
    // Active-sandbox pointer reconcile (issue #341 invariant B). Turn start found the
    // persisted (active_sandbox_id, active_epoch) pointing at a target the turn cannot
    // establish — a deleted/absent sandbox, a Modal sibling with no establisher, or a
    // selfhosted sandbox with no enrollment — and reset it to the session HOME under
    // the epoch fence instead of routing every op into the dead target. A VISIBLE,
    // never-silent downgrade: payload carries the typed reason + from/to epoch, never a
    // target id or command content. Announce-only; hits the timeline projection default
    // (no rendered item) like the other sandbox.* diagnostics.
    "session.route.reconciled",
    // Workbench v2 turn-end workspace capture. ANNOUNCE-ONLY: a new
    // capture revision was persisted at turn end; the client refetches the latest
    // capture. It carries metadata only (revision/turnId/capturedAt/leaseEpoch/stats),
    // never file content. Hits the timeline projection default case (ignored) — it
    // must NEVER gain a rendered timeline item without regenerating the golden
    // snapshots (golden-grammar gate).
    "workspace.revision.captured",
    // Repository discovery could not prove a complete capture. The worker
    // persisted a failed/degraded revision marker and clients must fall back to
    // the live box rather than trust a zero-repository snapshot.
    "workspace.revision.degraded",
    // Connected Machine (selfhosted) op-outcome observability (failure-visibility
    // doctrine, out-of-band plane). SESSION-scoped facts only: these fire for the
    // session whose turn ran the op (the two-planes rule — machine-plane facts like
    // pressure live in the M10 metrics DB, never as session events). Payloads carry
    // the op kind + a typed fault class + attempt count — NEVER command content.
    //
    // `machine.op.failed` fires ONLY for INFRASTRUCTURE fault classes (offline,
    // draining-exhausted, payload-too-large, reconnecting-timeout, OS/stream/protocol)
    // — a semantic miss the model asked about (a missing path, a consent gate, a
    // nonzero exit) is an OUTCOME, not an infra fault, and never fires this.
    // `machine.op.recovered` is the healed-fault leading indicator (a blip/backpressure
    // the transport absorbed): announce-only, quiet. Both hit the timeline projection's
    // quiet status-tick tier (the severity split's "degraded"); adding a rendered item
    // requires regenerating the golden snapshots (the golden-grammar gate).
    "machine.op.failed",
    "machine.op.recovered",
    // Connected Machine (selfhosted) LINK-plane observability (failure-visibility
    // doctrine). SESSION-scoped, ANNOUNCE-ONLY facts fanned out to the sessions that
    // had an active op running on the machine when its control link changed — never
    // to idle/historical sessions. Payloads carry ids / a typed reason / key-names
    // only, NEVER command content.
    //
    // `machine.link.lost` — the machine announced a clean GoingOffline (its control
    // link is going away) while a session had a running turn on it. `machine.link.
    // restored` — a reconnect Hello re-established the link that was previously lost.
    // `machine.runner.restarted` — the additional signal that the going-offline was
    // a self-update restart specifically (link.lost also fires for it; this
    // distinguishes a restart from a plain stop / host shutdown). All three hit the
    // timeline projection's quiet default tier (no rendered item); adding a rendered
    // item requires regenerating the golden snapshots (the golden-grammar gate).
    "machine.link.lost",
    "machine.link.restored",
    "machine.runner.restarted",
  ]),
);

export type SessionEventType = z.infer<typeof SessionEventType>;

/**
 * The assistant channel on `agent.message.delta` / `agent.message.completed`:
 * the provider-declared Responses phase, or else the Agents SDK's own rule once
 * the response is known: `commentary` when the same response asks for tool work
 * or ends with a later message (the SDK never returns it as the final output),
 * `final_answer` for the message it returns. Deltas carry only a declared
 * phase. Absent on legacy events and on the settlement copy.
 */
export type AssistantMessagePhase = "commentary" | "final_answer";

function sessionEventPayloadRecord(payload: unknown): Record<string, unknown> | null {
  return payload !== null && typeof payload === "object" && !Array.isArray(payload)
    ? (payload as Record<string, unknown>)
    : null;
}

export function assistantMessagePhase(payload: unknown): AssistantMessagePhase | null {
  const phase = sessionEventPayloadRecord(payload)?.phase;
  return phase === "commentary" || phase === "final_answer" ? phase : null;
}

/**
 * The reply a human or API message received from a turn that ended waiting for
 * input. Such a turn settles with an empty `output` (the wait, not an answer,
 * ended it), and its answer shares a model response with the `wait_for_input`
 * call, so it streams as commentary. Settlement records that latest assistant
 * message on `turn.completed` as `reply` so unread attention and Slack treat it
 * as the answer (SDK chat and the timeline already show a wait-ended turn's
 * latest message). It is not a result: a parent joining a child result still
 * reads `output`. Machine-started turns never carry one.
 */
export function turnCompletedReply(payload: unknown): string | null {
  const reply = sessionEventPayloadRecord(payload)?.reply;
  return typeof reply === "string" && reply.trim().length > 0 ? reply : null;
}

/**
 * A completion the worker streamed for one provider message: it always carries
 * a `phase`, and the provider `messageId` when the provider sent one. The
 * phase-less, id-less shape is the settlement copy published with
 * `turn.completed` by older workers, or when a stream did not complete the
 * final text itself. A streamed final message is followed by its
 * `turn.completed` with the same output, so consumers that act on settled
 * answers (Slack, `session_wait` change mode) wait for that instead.
 */
export function isStreamedAssistantMessageCompletion(event: {
  type: string;
  payload: unknown;
}): boolean {
  if (event.type !== "agent.message.completed") return false;
  const payload = sessionEventPayloadRecord(event.payload);
  return (
    (typeof payload?.messageId === "string" && payload.messageId.length > 0) ||
    assistantMessagePhase(payload) !== null
  );
}

/**
 * Stable semantic groups for bounded session monitoring. These are a read
 * projection only: an event keeps its canonical durable `type`, and callers
 * can always combine a class with explicit type include/exclude filters.
 */
export const SessionEventSemanticClass = /* @__PURE__ */ defineSchema(() =>
  z.enum(["control", "terminal", "failure", "checkpoint", "tool_receipt", "provider_account"]),
);

export type SessionEventSemanticClass = z.infer<typeof SessionEventSemanticClass>;

/**
 * The semantic classes accepted by an exclusive latest lookup. `receipt` is
 * the concise public spelling for the historical `tool_receipt` class; the
 * latter remains accepted everywhere for backwards compatibility.
 */
export const SessionEventLatestClass = /* @__PURE__ */ defineSchema(() =>
  z.enum([
    "control",
    "terminal",
    "failure",
    "checkpoint",
    "tool_receipt",
    "provider_account",
    "receipt",
  ]),
);

export type SessionEventLatestClass = z.infer<typeof SessionEventLatestClass>;

export function sessionEventLatestClassToSemanticClass(
  value: SessionEventLatestClass,
): SessionEventSemanticClass {
  return value === "receipt" ? "tool_receipt" : value;
}

export const SessionEventPayloadMode = /* @__PURE__ */ defineSchema(() =>
  z.enum(["none", "summary", "full"]),
);

export type SessionEventPayloadMode = z.infer<typeof SessionEventPayloadMode>;

/** Select the compact semantic-result projection instead of an event array. */
export const SessionEventResultMode = /* @__PURE__ */ defineSchema(() =>
  z.enum(["events", "compact"]),
);

export type SessionEventResultMode = z.infer<typeof SessionEventResultMode>;

export const SessionEventReadMode = /* @__PURE__ */ defineSchema(() =>
  z.enum(["monitoring", "forensic"]),
);

export type SessionEventReadMode = z.infer<typeof SessionEventReadMode>;

export const SessionEventReadDirection = /* @__PURE__ */ defineSchema(() =>
  z.enum(["after", "before"]),
);

export type SessionEventReadDirection = z.infer<typeof SessionEventReadDirection>;

export const SESSION_EVENT_RAW_DELTA_TYPES = [
  "agent.message.delta",
  "agent.reasoning.delta",
  "sandbox.command.output.delta",
  "terminal.pty.output.delta",
] as const satisfies readonly SessionEventType[];

export const SESSION_EVENT_SEMANTIC_CLASS_TYPES = {
  control: [
    "usage.threshold_reached",
    "usage.exhausted",
    "usage.period_reset",
    "session.status.changed",
    "session.command.backgrounded",
    "session.wait.started",
    "session.wait.finished",
    "session.requiresAction",
    "session.approval.waiting",
    "session.approval.withdrawn",
    "session.humanInput.requested",
    "session.notification.posted",
    "session.notification.withdrawn",
    "user.pause",
    "user.approvalDecision",
    "user.humanInputResponse",
    "goal.set",
    "goal.updated",
    "goal.progress",
    "goal.rewrite.proposed",
    "goal.rewrite.rejected",
    "goal.completed",
    "goal.paused",
    "goal.resumed",
    "goal.cleared",
    "goal.held",
    "goal.continuation",
    "system.update.pending",
    "system.update.delivered",
    "system.update.superseded",
    "system.update.cancelled",
    "system.update.settled",
    "session.control.paused",
    "session.control.resumed",
    "session.control.steer_requested",
    "workspace.inference.paused",
    "workspace.inference.resumed",
    "session.queue.changed",
    "session.queue.prompt.cancelled",
    "session.mcp.approval_policy.updated",
    "session.tool_policy.updated",
    "session.agent.updated",
    "session.skills.updated",
    "session.resources.removed",
    "session.resources.added",
    "session.model_settings.updated",
    "session.usage_limit.updated",
  ],
  terminal: [
    "turn.completed",
    "agent.message.completed",
    "turn.failed",
    "turn.cancelled",
    "turn.superseded",
    "goal.completed",
    "goal.paused",
    "rig.setup.completed",
    "rig.setup.skipped",
    "rig.setup.failed",
    "sandbox.operation.completed",
    "sandbox.operation.failed",
    "recording.available",
    "recording.failed",
    "terminal.pty.exited",
    "session.command.finished",
  ],
  failure: [
    "session.event.envelope_omitted",
    "turn.failed",
    "tool.auth_needed",
    "credential.auth_needed",
    "session.tool_server.unavailable",
    "rig.setup.failed",
    "sandbox.operation.failed",
    "recording.failed",
    "sandbox.box.lost",
    "workspace.revision.degraded",
    "machine.op.failed",
    "machine.link.lost",
  ],
  checkpoint: [
    "session.context.compaction.requested",
    "session.context.compaction.started",
    "session.context.compacted",
    "session.context.compaction.skipped",
    "session.context.cleared",
    "turn.recovery.requested",
    "turn.dispatch.expired",
    "session.queue.history",
    "sandbox.box.snapshot",
    "workspace.revision.captured",
  ],
  tool_receipt: [
    "agent.toolCall.created",
    "agent.toolCall.output",
    "tool.auth_needed",
    "artifact.created",
    "knowledge.confirmation.recovered",
    "instruction.confirmation.recovered",
    "knowledge.source.prepared",
    "knowledge.source.failed",
  ],
  provider_account: [
    "agent.model.usage",
    "codex.account.switched",
    "subscription.account.selected",
    "subscription.account.switched",
    "codex.account.selection.changed",
    "model_account.selection.changed",
    "codex.credential.selected",
    "codex.capacity.waiting",
    "codex.capacity.resumed",
    "codex.capacity.superseded",
    "sandbox.box.created",
    "sandbox.box.lost",
    "sandbox.box.terminated",
    "sandbox.box.snapshot",
    "sandbox.env.drift",
    "session.route.reconciled",
    "machine.op.failed",
    "machine.op.recovered",
    "machine.link.lost",
    "machine.link.restored",
    "machine.runner.restarted",
  ],
} as const satisfies Record<SessionEventSemanticClass, readonly SessionEventType[]>;

export type ResolveSessionEventTypeFiltersInput = {
  includeTypes?: readonly SessionEventType[] | undefined;
  excludeTypes?: readonly SessionEventType[] | undefined;
  includeClasses?: readonly SessionEventSemanticClass[] | undefined;
  excludeClasses?: readonly SessionEventSemanticClass[] | undefined;
  /** Applied unless the same type was explicitly included by type or class. */
  defaultExcludeTypes?: readonly SessionEventType[] | undefined;
};

/** Resolve class/type filter algebra once so every read surface behaves alike. */
export function resolveSessionEventTypeFilters(input: ResolveSessionEventTypeFiltersInput): {
  includeTypes: SessionEventType[];
  excludeTypes: SessionEventType[];
} {
  const included = new Set<SessionEventType>(input.includeTypes ?? []);
  for (const semanticClass of input.includeClasses ?? []) {
    for (const type of SESSION_EVENT_SEMANTIC_CLASS_TYPES[semanticClass]) included.add(type);
  }

  const excluded = new Set<SessionEventType>(input.excludeTypes ?? []);
  for (const semanticClass of input.excludeClasses ?? []) {
    for (const type of SESSION_EVENT_SEMANTIC_CLASS_TYPES[semanticClass]) excluded.add(type);
  }
  for (const type of input.defaultExcludeTypes ?? []) {
    if (!included.has(type)) excluded.add(type);
  }

  // An explicit exclusion always wins over a positive selector.
  for (const type of excluded) included.delete(type);
  return { includeTypes: [...included], excludeTypes: [...excluded] };
}
