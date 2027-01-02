import type {
  McpElicitationApprovalRequest,
  McpElicitationContent,
  ToolReviewEdits,
} from "@opengeni/contracts";
import type { McpConnectionAccountSelection } from "./connections";
import type { SubmitHumanInputResponseRequest } from "./human-input";
import type { LatencyMode, ReasoningEffort } from "./models";
import type { PersonalResourceAttachmentIntent, ResourceRef } from "./resources";
import type { SessionMcpCredentialUpdateInput } from "./session-tools";
import type { SubmittedTimelineAnnotation } from "./session-turns";

export const SESSION_EVENT_TYPES = [
  "usage.threshold_reached",
  "usage.exhausted",
  "usage.period_reset",
  "session.created",
  "session.variable_sets.updated",
  "session.runtime.configured",
  // Defensive bounded projection for malformed/legacy oversized envelopes.
  "session.event.envelope_omitted",
  "session.status.changed",
  "session.realtime.started",
  "session.realtime.ended",
  "session.requiresAction",
  "session.approval.waiting",
  "session.approval.withdrawn",
  "session.humanInput.requested",
  "session.notification.posted",
  "session.notification.withdrawn",
  "session.agentCall.ringing",
  "session.agentCall.settled",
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
  "turn.startup.phase.started",
  "turn.startup.phase.completed",
  "turn.startup.phase.failed",
  "agent.message.delta",
  "agent.message.completed",
  "agent.reasoning.delta",
  "agent.toolCall.created",
  "agent.toolCall.output",
  "agent.model.request",
  "agent.model.usage",
  "tool.auth_needed",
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
  "turn.event.rejected_late",
  "memory.saved",
  "memory.corrected",
  // Channel-B desktop pixel-plane signals (mirror of contracts SessionEventType;
  // the contract-parity test asserts sorted equality).
  "stream.url.rotated",
  "stream.opened",
  "stream.closed",
  "stream.revoked",
  // Channel-B recording signals (P4.3 — "agent films itself proving the fix").
  "recording.started",
  "recording.available",
  "recording.failed",
  // Channel-A structured-service notifications (P4.4; mirror of contracts
  // SessionEventType — the contract-parity test asserts sorted equality).
  "fs.changed",
  "git.changed",
  "terminal.pty.started",
  "terminal.pty.output.delta",
  "terminal.pty.exited",
  "session.title_set",
  "session.profile_set",
  "session.waiting_on.changed",
  "session.links.changed",
  "session.agent_setup.changed",
  "session.visibility.changed",
  "session.personal_resources.attached",
  "session.mcp.approval_policy.updated",
  "session.tool_policy.updated",
  "session.agent.updated",
  "session.skills.updated",
  "session.resources.removed",
  "session.resources.added",
  // An organization agent's tool server has no usable login for this turn.
  "session.tool_server.unavailable",
  "session.model_settings.updated",
  // An authorized person or host changed the task root's usage limit.
  "session.usage_limit.updated",
  // Multi-account Codex (P1): the session's inference account changed.
  "codex.account.switched",
  "subscription.account.selected",
  "subscription.account.switched",
  "codex.account.selection.changed",
  // A person chose the session's account (any provider) or returned it to
  // automatic placement.
  "model_account.selection.changed",
  // credential allocator metadata-only per-turn credential selection audit.
  "codex.credential.selected",
  // Bounded, identity-free deterministic shadow/replay decision.
  "codex.fleet.decision",
  // credential allocator durable zero-capacity wait lifecycle. These are system/runtime
  // events, never synthetic user messages.
  "codex.capacity.waiting",
  "codex.capacity.resumed",
  "codex.capacity.superseded",
  // Sandbox durability observability (mirror of contracts SessionEventType):
  // box lifecycle + manifest-env drift, attributable from the DB alone.
  "sandbox.box.created",
  "sandbox.box.lost",
  "sandbox.box.terminated",
  "sandbox.box.snapshot",
  "sandbox.env.drift",
  // Active-sandbox pointer reconcile (issue #341; announce-only; mirror of contracts
  // SessionEventType — the contract-parity test asserts sorted equality).
  "session.route.reconciled",
  // Workbench v2 turn-end workspace capture (announce-only; mirror of contracts
  // SessionEventType — the contract-parity test asserts sorted equality).
  "workspace.revision.captured",
  "workspace.revision.degraded",
  // Connected Machine op-outcome observability (announce-only, quiet; mirror of
  // contracts SessionEventType — the contract-parity test asserts sorted equality).
  "machine.op.failed",
  "machine.op.recovered",
  // Connected Machine link-plane observability (announce-only, quiet; mirror of
  // contracts SessionEventType — the contract-parity test asserts sorted equality).
  "machine.link.lost",
  "machine.link.restored",
  "machine.runner.restarted",
] as const;

export type KnownSessionEventType = (typeof SESSION_EVENT_TYPES)[number];

/**
 * Event types the SDK knows about today, kept open so a newer Opengeni server
 * can introduce event types without breaking older SDK consumers.
 */
export type SessionEventType = KnownSessionEventType | (string & {});

export type SessionEvent = {
  id: string;
  workspaceId: string;
  sessionId: string;
  /** Per-session sequence number: positive, contiguous, strictly increasing. */
  sequence: number;
  /**
   * Server-owned durable high-water mark of a compact read: the last sequence a
   * merged event stands for, or the end of a gap where storage holds nothing.
   */
  coveredThrough?: number | undefined;
  type: SessionEventType;
  payload: unknown;
  occurredAt: string;
  clientEventId?: string | null | undefined;
  turnId?: string | null | undefined;
  turnGeneration?: number | null | undefined;
  turnAttemptId?: string | null | undefined;
  turnAssociation?: "current" | "late_rejected" | "duplicate" | null | undefined;
  duplicateOfEventId?: string | null | undefined;
  duplicateReason?: string | null | undefined;
};

export type SessionEventSemanticClass =
  | "control"
  | "terminal"
  | "failure"
  | "checkpoint"
  | "tool_receipt"
  | "provider_account";

export type SessionEventLatestClass = SessionEventSemanticClass | "receipt";

export type SessionEventPayloadMode = "none" | "summary" | "full";

export type SessionEventReadMode = "monitoring" | "forensic";

export type SessionEventReadDirection = "after" | "before";

export type SessionEventResultMode = "events" | "compact";

type SessionEventListCommonOptions = {
  after?: number;
  before?: number;
  limit?: number;
  compact?: boolean;
  mode?: SessionEventReadMode;
  direction?: SessionEventReadDirection;
  payloadMode?: SessionEventPayloadMode;
  resultMode?: "events";
  /**
   * With `excludeTypes` containing `agent.toolCall.created`, keep the created
   * rows of presented tools (images, published files, Skill changes). Servers
   * that predate this option ignore it and apply the plain type filter; a
   * server that applies it reports `SessionEventPage.conversationFilter`.
   */
  presentedToolCalls?: "include";
  /**
   * With `payloadMode: "full"`, return large `agent.toolCall.output` payloads
   * as bounded previews carrying an `outputPreview` fact (see
   * {@link SessionEventToolOutputPreview}). Read one row's exact output with
   * an ordinary full read around its sequence. Servers that predate this
   * option ignore it and return exact outputs.
   */
  toolOutputs?: "preview";
  /** Stop this read when the caller stops waiting for it. */
  signal?: AbortSignal | undefined;
};

/**
 * The fact a previewed `agent.toolCall.output` payload carries in
 * `payload.outputPreview`. `structured` keeps the output's shape with long
 * strings shortened to their head and tail around an omission marker; `text`
 * replaces the output with the head and tail of its text.
 */
export type SessionEventToolOutputPreview = {
  truncated: true;
  reason: "tool_output_preview";
  shape: "structured" | "text";
  originalBytes: number;
  previewBytes: number;
};

export type SessionEventListOptions = SessionEventListCommonOptions &
  (
    | {
        latest?: never;
        includeTypes?: SessionEventType[];
        excludeTypes?: SessionEventType[];
        includeClasses?: SessionEventSemanticClass[];
        excludeClasses?: SessionEventSemanticClass[];
      }
    | {
        /** Exclusive lookup for the newest event in exactly this semantic class. */
        latest: SessionEventLatestClass;
        includeTypes?: never;
        excludeTypes?: never;
        includeClasses?: never;
        excludeClasses?: never;
      }
  );

export type SessionEventCompactResult = {
  version: 1;
  semanticClass: SessionEventSemanticClass;
  source: {
    id: string;
    type: SessionEventType;
    sequence: number;
    occurredAt: string;
    turnId: string | null;
    turnGeneration: number | null;
    turnAttemptId: string | null;
    turnAssociation: SessionEvent["turnAssociation"];
  };
  id: string;
  type: SessionEventType;
  sequence: number;
  occurredAt: string;
  turnId: string | null;
  turnGeneration: number | null;
  turnAttemptId: string | null;
  turnAssociation: SessionEvent["turnAssociation"];
  coveredSequence: { first: number; last: number };
  status:
    | "completed"
    | "failed"
    | "cancelled"
    | "superseded"
    | "checkpoint"
    | "receipt"
    | "unknown";
  text: string | null;
  output: unknown;
  result: unknown;
  failure: {
    error: string | null;
    code: string | null;
    retryable: boolean | null;
    recovery: string | null;
  } | null;
  checkpoint: unknown;
  receipt: unknown;
  truncation: {
    truncated: boolean;
    fields: string[];
    originalBytes: number | null;
    deliveredBytes: number;
  };
};

export type SessionEventCompactResultOptions = {
  latest: SessionEventLatestClass;
  resultMode: "compact";
  mode?: SessionEventReadMode;
  payloadMode?: SessionEventPayloadMode;
};

export type SessionEventPage = {
  events: SessionEvent[];
  mode: SessionEventReadMode;
  payloadMode: SessionEventPayloadMode;
  direction: SessionEventReadDirection;
  bytes: number;
  maxBytes: number;
  truncated: boolean;
  hasMore: boolean;
  truncatedBy: "count" | "bytes" | "http_bytes" | null;
  coveredSequence: { first: number; last: number } | null;
  nextAfter: number | null;
  nextBefore: number | null;
  forensicExact: boolean;
  /**
   * The conversation-filter version the server applied to a
   * `presentedToolCalls: "include"` read (see
   * `SESSION_EVENT_CONVERSATION_FILTER_VERSION`), or null when it announced
   * none: an older server may have ignored `presentedToolCalls`.
   */
  conversationFilter?: number | null;
};

export type UserMessageEventInput = {
  type: "user.message";
  clientEventId?: string | undefined;
  payload: {
    text: string;
    annotations?: SubmittedTimelineAnnotation[] | undefined;
    modelContext?: string | undefined;
    /**
     * IANA time zone of the person sending the message (for example
     * `Europe/Oslo`), so the model sees the message's local time. In a
     * browser or app the client fills in the device's zone when this is
     * omitted; invalid names are dropped.
     */
    timeZone?: string | undefined;
    /**
     * The dictations this message was spoken as: ids of dictation recordings
     * taken into this chat (`takeDictation`) whose text it carries. The chat's
     * agent gets a reference to their audio with this message only.
     */
    dictationRecordingIds?: string[] | undefined;
    resources?: ResourceRef[] | undefined;
    model?: string | undefined;
    reasoningEffort?: ReasoningEffort | undefined;
    latencyMode?: LatencyMode | undefined;
    controlEtag?: string | undefined;
    expectedDraftRevision?: number | undefined;
    mcpCredentialUpdates?: SessionMcpCredentialUpdateInput[] | undefined;
    connectionAccounts?: McpConnectionAccountSelection[] | undefined;
    personalResourceAttachment?: PersonalResourceAttachmentIntent | undefined;
  };
};

/**
 * Stable fields of each `session.requiresAction` `payload.approvals[]` entry.
 * Entries also carry producer-specific compatibility fields (`rawItem` on a
 * turn's first pause, `raw` on later ones); read only these three. Events
 * written before these fields existed need `approvalsFromRequiresAction`
 * from `@opengeni/react` or `approvalIdentifier` from `@opengeni/contracts`.
 */
export type SessionApprovalRequest = {
  /** Pass as `sendApprovalDecision({ approvalId })`; this is the tool call id. */
  id: string;
  /** Model-visible tool name, for example `crm__update_record`. */
  name: string;
  /** Tool arguments as the model produced them (usually a JSON string). */
  arguments: unknown;
  /**
   * Present when the tool's MCP server stopped mid-call to ask the person
   * (form elicitation). Approving sends `elicitationRound: elicitation.round`
   * and the answers as `content`, keyed by `requests[].id` and then by field
   * name; omitted fields take the form's defaults. Rejecting tells the server
   * the person declined.
   */
  elicitation?: McpElicitationApprovalRequest | undefined;
  [compatibilityField: string]: unknown;
};

export type UserApprovalDecisionEventInput = {
  type: "user.approvalDecision";
  clientEventId?: string | undefined;
  payload: {
    /** `session.requiresAction` `approvals[].id` (the pending tool call id). */
    approvalId: string;
    decision: "approve" | "reject";
    message?: string | undefined;
    /** Answers to the approval's `elicitation` forms; only with `approve`. */
    content?: McpElicitationContent | undefined;
    /** The `elicitation.round` an approval answers; required to approve one. */
    elicitationRound?: number | undefined;
    /**
     * The person's own version of an action whose review has `editable`, with
     * that review's `actionDigest`; only with `approve`. Exactly it runs.
     */
    edits?: ToolReviewEdits | undefined;
    /**
     * Up to 12 short facts the card showed ("Who: Anna Berg"; label 64 and
     * value 256 characters; anything longer is refused). History names the
     * first three beside the answer, so they must tell the request apart.
     * Everyone who can read the chat can read them.
     */
    shownFacts?: Array<{ label: string; value: string }> | undefined;
    /** Server-owned header rotation applied atomically when the response is accepted. */
    mcpCredentialUpdates?: SessionMcpCredentialUpdateInput[] | undefined;
  };
};

export type UserHumanInputResponseEventInput = {
  type: "user.humanInputResponse";
  clientEventId?: string | undefined;
  payload: {
    requestId: string;
    response: SubmitHumanInputResponseRequest;
    /** Server-owned header rotation applied atomically when the response is accepted. */
    mcpCredentialUpdates?: SessionMcpCredentialUpdateInput[] | undefined;
  };
};

/** Control/user events a client may POST to a session's event log. */
export type ClientSessionEventInput =
  | UserMessageEventInput
  | UserApprovalDecisionEventInput
  | UserHumanInputResponseEventInput;
