import type {
  BillingOrigin,
  LatencyMode,
  ReasoningEffort,
  SessionRealtimeMode,
  TurnExecutionPolicyV1,
} from "@opengeni/contracts";
import type { submitHumanPromptInTransaction } from "../session-queue-commands/submit-prompt";
import type { AssertSessionRealtimeOwnerInput } from "../session-realtime";

export type SessionRealtimeConnectionState =
  | "negotiating"
  | "ready"
  | "active"
  | "failed"
  | "closed";

export type SessionRealtimeConnectionPromotionMode = "legacy" | "staged";

export type SessionRealtimeConnection = {
  id: string;
  realtimeId: string;
  operationId: string;
  connectionEpoch: number;
  startupFenceSequence: number;
  promotionMode: SessionRealtimeConnectionPromotionMode;
  state: SessionRealtimeConnectionState;
  sdpAnswer: string | null;
  failureCode: string | null;
  providerSessionId: string | null;
  startupEventId: string | null;
  startupAcknowledgedAt: string | null;
  negotiatedAt: string | null;
  closedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type ClaimSessionRealtimeConnectionInput = AssertSessionRealtimeOwnerInput & {
  operationId: string;
  expectedConnectionEpoch: number;
  rotate: boolean;
  promotionMode?: SessionRealtimeConnectionPromotionMode | undefined;
};

export type ClaimSessionRealtimeConnectionResult = {
  connection: SessionRealtimeConnection;
  startupEntries: SessionRealtimeLedgerEntry[];
  mode: SessionRealtimeMode;
  modeVersion: number;
  replay: boolean;
};

export type CompleteSessionRealtimeConnectionInput = {
  workspaceId: string;
  sessionId: string;
  realtimeId: string;
  connectionId: string;
  operationId: string;
  connectionEpoch: number;
  sdpAnswer: string;
  now?: Date;
};

export type CompleteSessionRealtimeConnectionResult = {
  connection: SessionRealtimeConnection;
  replay: boolean;
};

export type ActivateSessionRealtimeConnectionInput = AssertSessionRealtimeOwnerInput & {
  operationId: string;
  connectionId: string;
  connectionEpoch: number;
  expectedConnectionEpoch: number;
};

export type ActivateSessionRealtimeConnectionResult = {
  connection: SessionRealtimeConnection;
  mode: SessionRealtimeMode;
  replay: boolean;
};

export type FailSessionRealtimeConnectionInput = Omit<
  CompleteSessionRealtimeConnectionInput,
  "sdpAnswer"
> & {
  failureCode: string;
};

export type FailSessionRealtimeConnectionResult = {
  connection: SessionRealtimeConnection;
  replay: boolean;
};

export type SessionRealtimeLedgerDirection = "provider_in" | "provider_out";

export type SessionRealtimeLedgerKind =
  | "user_transcript"
  | "assistant_transcript"
  | "delegation_call"
  | "delegation_progress"
  | "delegation_result"
  | "interruption"
  | "session_update"
  | "error";

export type SessionRealtimeLedgerEntry = {
  id: string;
  realtimeId: string;
  operationId: string;
  connectionEpoch: number;
  sequence: number;
  direction: SessionRealtimeLedgerDirection;
  kind: SessionRealtimeLedgerKind;
  role: "user" | "assistant" | null;
  providerEventId: string | null;
  delegationItemId: string | null;
  sourceUpdateId: string | null;
  historyItemId: string | null;
  turnId: string | null;
  text: string | null;
  payload: Record<string, unknown>;
  clientAckedAt: string | null;
  providerAckedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type SessionRealtimeInboundEntryInput = {
  operationId: string;
  kind: Exclude<
    SessionRealtimeLedgerKind,
    "delegation_progress" | "delegation_result" | "session_update"
  >;
  role?: "user" | "assistant" | null | undefined;
  providerEventId?: string | null | undefined;
  delegationItemId?: string | null | undefined;
  text?: string | null | undefined;
  payload?: Record<string, unknown> | undefined;
  modelContext?: string | undefined;
};

export type SyncSessionRealtimeLedgerInput = AssertSessionRealtimeOwnerInput & {
  /** Request-scoped callers bound the control prefix wait; lifecycle callers omit it. */
  controlLockTimeoutMs?: number;
  /** The owner's own label (their email), so a voice request names its sender. */
  ownerSubjectLabel?: string | null | undefined;
  connectionId: string;
  connectionEpoch: number;
  entries?: SessionRealtimeInboundEntryInput[] | undefined;
  clientAckThroughSequence?: number | null | undefined;
  providerAckSequences?: number[] | undefined;
  providerStarted?:
    | { providerSessionId: string; providerEventId?: string | null | undefined }
    | undefined;
};

export type SyncSessionRealtimeLedgerResult = {
  accepted: Array<{ entry: SessionRealtimeLedgerEntry; replay: boolean }>;
  outbound: SessionRealtimeLedgerEntry[];
  eventIds: string[];
  workflowWakeRevision: number | null;
};

/**
 * What the caller's settings and access decided for the delegations of one
 * sync, as a typed message is decided before its own transaction. `selection`
 * is what the person has picked for their next message in this chat.
 */
export type SessionRealtimeDelegationAdmission = {
  selection: { model: string; reasoningEffort: ReasoningEffort; latencyMode: LatencyMode };
} & (
  | { refusal: string }
  | ({
      turnExecutionPolicy: TurnExecutionPolicyV1;
      billingOrigin: BillingOrigin;
    } & Pick<
      Parameters<typeof submitHumanPromptInTransaction>[1],
      "beforeFreshPromptCommit" | "captureTurnAuthority"
    >)
);

/**
 * Thrown by an admission's own transaction checks to refuse one delegation.
 * The delegation is undone and the voice is told `message`, or a neutral text
 * where it may not name the model; any other error
 * fails the sync, which the client retries.
 */
export class SessionRealtimeDelegationRefusedError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "SessionRealtimeDelegationRefusedError";
  }
}

export type SyncSessionRealtimeLedgerHooks = {
  /** Absent for low-level callers: delegations then run on the chat's settings. */
  delegationAdmission?: SessionRealtimeDelegationAdmission | undefined;
  /** Test-only failure injection after both durable admission rows exist. */
  afterDelegationAdmission?:
    | ((admission: { entryId: string; turnId: string }) => void | Promise<void>)
    | undefined;
};

export type AppendSessionRealtimeOutboundInput = {
  workspaceId: string;
  sessionId: string;
  realtimeId: string;
  operationId: string;
  connectionEpoch: number;
  kind: Extract<SessionRealtimeLedgerKind, "delegation_result" | "error">;
  delegationItemId?: string | null;
  text?: string | null;
  payload?: Record<string, unknown>;
  now?: Date;
};

export type AppendSessionRealtimeOutboundResult = {
  entry: SessionRealtimeLedgerEntry;
  replay: boolean;
};

export type ProjectSessionRealtimeDelegationProgressInput = {
  accountId: string;
  workspaceId: string;
  sessionId: string;
  turnId: string;
  events: ReadonlyArray<{
    id: string;
    sequence: number;
    type: string;
    payload: unknown;
  }>;
  now?: Date;
};
