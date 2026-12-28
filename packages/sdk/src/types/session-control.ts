import type { ComposerDraft } from "./composer-drafts";
import type { McpPersonalConnectionSummary } from "./connections";
import type { LatencyMode, ReasoningEffort } from "./models";
import type { SessionEvent } from "./session-events";
import type { SessionTurn } from "./session-turns";

// --- Turn queue --------------------------------------------------------------

export type EffectiveControlBlocker = {
  kind: "session" | "workspace";
  sessionId?: string | undefined;
  displayName: string;
  actor: string | null;
  reason: string | null;
  changedAt: string | null;
  revision: number;
};

export type EffectiveControlResumeOption = {
  scope: "selected" | "session" | "workspace";
  targetId?: string | undefined;
  selectedStateAfter: "active" | "paused";
  remainingPrimaryBlocker?: EffectiveControlBlocker | undefined;
  impactCopy: string;
};

export type EffectiveSessionControl = {
  state: "active" | "paused";
  controlVersion: number;
  controlEtag: string;
  directState: "active" | "paused";
  primaryBlocker: EffectiveControlBlocker | null;
  additionalBlockerCount: number;
  blockers: EffectiveControlBlocker[];
  resumeOptions: EffectiveControlResumeOption[];
  override: { rootSessionId: string; revision: number } | null;
  settlement: {
    state: "stopping";
    attemptCount: number;
    interruptionPendingCount: number;
    quiescencePendingCount: number;
  } | null;
  backgroundCommandSettlement?: { state: "stopping"; commandCount: number } | null | undefined;
};

export type SessionCommandReceipt = {
  id: string;
  action: string;
  operationKey: string;
  targetSessionId: string | null;
  targetTurnId: string | null;
  appliedControlRevision: number | null;
  appliedQueueVersion: number | null;
  appliedTurnVersion: number | null;
  appliedDraftRevision: number | null;
  createdAt: string;
};

export type SessionPromptRouting =
  | "accepted_for_execution"
  | "queued_for_execution"
  | "accepted_for_steering";

export type SessionQueueSnapshot = {
  version: number;
  effectiveControl: EffectiveSessionControl;
  /** Secret-safe personal MCP summaries frozen on the exact active turn. */
  activePersonalConnections: McpPersonalConnectionSummary[];
  /** The latest interrupted attempt has not yet durably proved physical quiescence. */
  stoppingPreviousAttempt: boolean;
  items: SessionTurn[];
  /** Canonical pending machine inputs. Events only invalidate this snapshot. */
  pendingInputs: SessionPendingInputPreview[];
  /** Exact next bounded input batch that will join an already-waiting prompt. */
  pendingInputAttachment: {
    turnId: string;
    inputIds: string[];
  } | null;
};

export type SessionPendingInputPreview = Pick<
  SessionSystemUpdate,
  "id" | "sessionId" | "kind" | "classification" | "sourceId" | "summary" | "createdAt"
>;

export type SystemUpdateClassification = "success" | "failure" | "action_required" | "info";

export type SessionSystemUpdateKind =
  | "scheduled_occurrence"
  | "goal_continuation"
  | "agent_message"
  | "agent_steer_instruction"
  | "session_wait_timeout"
  | "background_command_result"
  | "child_terminal_result"
  | "media_generation_result"
  | "child_requires_action"
  | "child_requires_action_resolved"
  | "child_paused"
  | "child_waiting_capacity"
  | "child_progress"
  | "secret_use_approval_decided"
  | "capability_setup_completed";

export type SessionSystemUpdateState =
  | "pending"
  | "delivered"
  | "cancelled"
  | "superseded"
  | "failed";

export type SessionSystemUpdatePayload =
  | {
      type: "session_wait_timeout";
      waitTurnId: string;
      deadlineAt: string;
      reason: string;
      /** Present when a person's message was answered after the wait began. */
      answeredPerson?: { turnId: string; messageAt: string; finishedAt: string } | undefined;
      /** Present when the wait was a decision card nobody answered: what the agent goes on with. */
      decisionCard?:
        | { cardId: string; key: string; revision: number; pick: string; choiceId: string | null }
        | undefined;
      [key: string]: unknown;
    }
  | {
      type: "background_command_result";
      commandId: string;
      state: "exited" | "lost";
      exitCode: number | null;
      reason: string;
      outputLocator: {
        eventType: "sandbox.command.output.delta";
        commandId: string;
      };
      /** Bounded start and end of the output (absent for lost commands and older results). */
      output?: string | undefined;
      [key: string]: unknown;
    }
  | ({
      type: Exclude<SessionSystemUpdateKind, "session_wait_timeout" | "background_command_result">;
    } & Record<string, unknown>);

export type SessionSystemUpdate = {
  id: string;
  sessionId: string;
  kind: SessionSystemUpdateKind;
  classification: SystemUpdateClassification;
  sourceId: string;
  dedupeKey: string;
  summary: string;
  payload: SessionSystemUpdatePayload;
  lineage: Record<string, unknown>;
  state: SessionSystemUpdateState;
  deliveredTurnId: string | null;
  deliveredHistoryItemId: string | null;
  deliveredAt: string | null;
  createdAt: string;
};

export type SessionRetryRequest = {
  clientEventId: string;
  failureEventId: string;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  latencyMode?: LatencyMode;
};

export type SandboxRecoverySelection = {
  version: 1;
  sessionId: string;
  sandboxGroupId: string;
  leaseId: string;
  routeEpoch: number;
  authorityEpoch: number;
  leaseEpoch: number;
  workspaceGeneration: number;
  archiveGeneration: number;
  artifactId: string;
  revision: string;
  capturedAt: string;
};

/** The checkpoint automatic recovery restores, native or portable.
 * `artifactId` is null for a portable archive. */
export type SandboxCheckpointSelection = Omit<SandboxRecoverySelection, "artifactId"> & {
  artifactId: string | null;
};

export type SandboxRecoveryTarget = {
  sessionId: string;
  sandboxGroupId: string;
  leaseId: string;
  routeEpoch: number;
  authorityEpoch: number;
  leaseEpoch: number;
  workspaceGeneration: number;
  archiveGeneration: number | null;
  revision: string | null;
  restoreStatus: string;
  restoreCompletedAt: string | null;
};

export type SandboxRecoveryProjection = {
  version: 1;
  status: "unsupported" | "blocked" | "eligible" | "consent_accepted" | "restoring" | "restored";
  reason: string | null;
  /** The registered native checkpoint a person can consent to restore, and for
   * an automatic Retry its checkpoint when that one is native. */
  checkpoint: SandboxRecoverySelection | null;
  operationId: string | null;
  target?: SandboxRecoveryTarget;
  retryAvailable?: boolean;
  freshWorkspaceAvailable?: boolean;
  groupSessionCount?: number;
  automaticAvailable?: boolean;
  /** What an automatic Retry does: restore `automaticCheckpoint`, or continue
   * on a new empty workspace because no usable checkpoint survived the loss. */
  automaticLane?: "checkpoint" | "fresh_workspace";
  /** The checkpoint an automatic Retry restores (lane `checkpoint`), native or
   * portable. `checkpoint` is set as well only when it is native. */
  automaticCheckpoint?: SandboxCheckpointSelection;
  /** For a timed recovery wait: the earliest time a Retry or a new message can
   * let Opengeni decide again. Nothing proceeds by itself before then. */
  availableAt?: string;
};

export type SandboxRecoveryRequest =
  | {
      operationId: string;
      acceptHistoricalCheckpoint: true;
      selection: SandboxRecoverySelection;
    }
  | { operationId: string; action: "retry"; target: SandboxRecoveryTarget }
  | {
      operationId: string;
      action: "continue_fresh";
      acceptEmptyWorkspace: true;
      target: SandboxRecoveryTarget;
    };

export type SandboxRecoveryResponse = {
  outcome: "accepted" | "replayed";
  operationId: string;
  recovery: SandboxRecoveryProjection;
};

export type SessionRetryResponse = {
  outcome: "accepted" | "replayed";
  turnId: string;
  failureEventId: string;
};

export type SessionControlResponse = {
  receipt: SessionCommandReceipt;
  effectiveControl: EffectiveSessionControl;
  interruptionCount: number;
  wakeCount: number;
  cancelledSessionCount: number;
  cancelledTurnCount: number;
};

export type WorkspaceInferenceControlResponse = {
  receipt: SessionCommandReceipt;
  state: "active" | "paused";
  revision: number;
  interruptionCount: number;
  wakeCount: number;
};

export type WorkspaceControlEvent = {
  id: string;
  workspaceId: string;
  /** Same monotonic value as revision; named sequence for SSE resume cursors. */
  sequence: number;
  revision: number;
  type: "workspace.control.changed";
  scope: "workspace" | "session";
  rootSessionId: string | null;
  action: "pause" | "resume" | "timer_set" | "timer_cancelled";
  automatic: boolean;
  reason: string | null;
  actor: string;
  occurredAt: string;
  truncation?: {
    truncated: true;
    surface:
      | "durable_control"
      | "database_guard"
      | "http_projection"
      | "nats_legacy_guard"
      | "sse_legacy_guard";
    deliveredBytes: number;
    fields: Array<{
      field: "reason" | "actor";
      originalBytes: number;
      deliveredBytes: number;
      omittedBytes: number;
    }>;
    fullEvidence: {
      available: false;
      reason: "not_retained";
    };
  } | null;
};

export type SessionQueueMutationResponse = {
  receipt: SessionCommandReceipt;
  snapshot: SessionQueueSnapshot;
  draft?: ComposerDraft;
};

export type MoveSessionQueueItemRequest = {
  clientEventId: string;
  expectedQueueVersion: number;
  beforeTurnId: string | null;
};

export type EditSessionQueueItemRequest = {
  clientEventId: string;
  expectedTurnVersion: number;
  expectedDraftRevision: number;
  replaceDraft: boolean;
};

export type SteerSessionQueueItemRequest = {
  clientEventId: string;
  expectedTurnVersion: number;
  controlEtag?: string;
  /**
   * Interrupt the running turn now instead of at its next model step. Also
   * turns an already-waiting Steer into an immediate one.
   */
  interrupt?: boolean;
  /**
   * Other waiting prompts to Steer with this one. All of them keep their
   * queue order and reach the agent together, with no extra interruption.
   * Prompts that already left the queue (this one included) or wait for a
   * personal machine's owner are skipped; a changed one refuses the command.
   */
  together?: Array<{ turnId: string; expectedTurnVersion: number }>;
};

export type DeleteSessionQueueItemRequest = {
  clientEventId: string;
  expectedTurnVersion: number;
  reason?: string;
};

export type SubmitComposerDraftResponse = {
  accepted: SessionEvent;
  turn: SessionTurn;
  draft: ComposerDraft;
  receipt: SessionCommandReceipt;
  routing: SessionPromptRouting;
  interruptionCount: number;
  /** As on `SteerMessageResult`. Older servers omit it. */
  waitsForMachineOwner?: boolean | undefined;
  replay: boolean;
};
