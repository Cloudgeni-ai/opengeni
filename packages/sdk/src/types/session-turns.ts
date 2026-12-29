import type { McpPersonalConnectionSummary } from "./connections";
import type { LatencyMode, ReasoningEffort } from "./models";
import type { PersonalResourceAttachmentSummary, ResourceRef } from "./resources";
import type { SandboxBackend, SandboxOs } from "./sandbox-capabilities";
import type { ToolRef } from "./session-tools";

/** The immutable principal whose authority accepted a session or turn. */
export type TurnInitiator = {
  kind: "subject" | "service";
  subjectId: string;
  /** Display-only snapshot; never an authorization input. */
  label?: string | undefined;
};

/** A trusted embedding host's causal machine/service principal. */
export type ServiceTurnInitiator = TurnInitiator & { kind: "service" };

export type TurnInitiatorContext = Record<string, unknown>;

/** Bounded host provenance; Opengeni-owned lineage keys are reserved. */
export type ServiceTurnInitiatorContext = TurnInitiatorContext;

export type IntegrationClientMetadata = {
  client_id: string;
  client_name: "Opengeni" | "OpenGeni";
  redirect_uris: string[];
  token_endpoint_auth_method: "none";
  grant_types: Array<"authorization_code" | "refresh_token">;
  response_types: ["code"];
};

export type SessionTurnStatus =
  | "queued"
  | "running"
  | "requires_action"
  | "recovering"
  | "waiting_capacity"
  | "completed"
  | "failed"
  | "cancelled"
  | "superseded"
  | "withdrawn_for_edit";

export type SessionTurnSource =
  | "user"
  | "scheduled_task"
  | "api"
  | "goal"
  | "system"
  | "compaction";

export type TimelineAnnotationSourceKind = "user_message" | "assistant_message" | "tool_output";

export type TimelineAnnotationSourceEventType =
  | "user.message"
  | "agent.message.completed"
  | "agent.toolCall.output";

export type TimelineAnnotationSource = {
  kind: TimelineAnnotationSourceKind;
  eventId: string;
  eventType: TimelineAnnotationSourceEventType;
  sequence: number;
  turnId: string | null;
  startOffset: number;
  endOffset: number;
  contextBefore: string;
  contextAfter: string;
  label?: string | undefined;
};

export type DraftTimelineAnnotation = {
  id: string;
  source: TimelineAnnotationSource;
  quote: string;
  note: string;
};

export type SubmittedTimelineAnnotation = DraftTimelineAnnotation;

export type TimelineAnnotation = DraftTimelineAnnotation & {
  ordinal: number;
};

/**
 * The Opengeni credits one turn charged: `usage` on the payload of its
 * terminal event (`turn.completed`, `turn.failed`, `turn.cancelled`,
 * `turn.superseded`), on the turn webhooks' `data`, and on turns from
 * `listTurns`. Amounts are integer USD micros (1,000,000 = $1).
 *
 * `creditsMicros` is the total: model calls (title and compaction calls made
 * within the turn too), web search, image generation, the bring-your-own-key
 * platform fee and anything else. Subscription and customer-key calls cost 0
 * apart from that fee. It is `null` when a charge of the turn has no recorded
 * price, never a false 0. `breakdown` splits the known amounts by kind.
 * Sub-agents are separate sessions and report on their own turn events.
 */
export type TurnUsage = {
  creditsMicros: number | null;
  tokens: { input: number; output: number };
  breakdown: { model: number; webSearch: number; imageGeneration: number; other: number };
};

export type SessionTurn = {
  id: string;
  workspaceId: string;
  sessionId: string;
  triggerEventId: string;
  temporalWorkflowId: string;
  status: SessionTurnStatus;
  source: SessionTurnSource;
  position: number;
  prompt: string;
  annotations?: TimelineAnnotation[] | undefined;
  resources: ResourceRef[];
  tools: ToolRef[];
  toolsProvided?: boolean | undefined;
  model: string;
  reasoningEffort: ReasoningEffort;
  latencyMode: LatencyMode;
  sandboxBackend: SandboxBackend;
  sandboxOs: SandboxOs | null;
  metadata: Record<string, unknown>;
  version: number;
  executionGeneration: number;
  activeAttemptId: string | null;
  lineage: Record<string, unknown>;
  initiator: TurnInitiator;
  initiatorContext: Record<string, unknown>;
  personalConnections?: McpPersonalConnectionSummary[] | undefined;
  personalResources?: PersonalResourceAttachmentSummary | null | undefined;
  cancelledBy?: string | null;
  cancelReason?: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  createdAt: string;
  updatedAt: string;
  /**
   * The credits this turn charged, from its terminal event. Null while it
   * runs and on turns from before this field existed.
   */
  usage?: TurnUsage | null | undefined;
};
