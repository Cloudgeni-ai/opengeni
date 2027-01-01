import type { Settings } from "@opengeni/config";
import type {
  ConnectionCredentialsPort,
  DocumentAuthorityKind,
  EntitlementsPort,
  ScheduledTaskTriggerType,
  TurnInitiator,
} from "@opengeni/contracts";
import type {
  Database,
  SessionWorkflowWakeDeliveryResult,
  SessionAdmissionFence,
} from "@opengeni/db";
import type { DocumentServices } from "@opengeni/documents";
import type { EventBus } from "@opengeni/events";
import type { Observability } from "@opengeni/observability";
import type { OpenGeniRuntime } from "@opengeni/runtime";
import type { ObjectStorage } from "@opengeni/storage";
import type { VaultConnectionCredentialsPort } from "@opengeni/vaults";
import type {
  ExternalVaultProviderFactories,
  OnePasswordVaultProviderFactory,
} from "@opengeni/core";
import type { BackgroundCommandCredentialsState } from "../background-command-credentials-contract";
import type { DocumentIndexWait } from "../document-index-contract";
import type { TurnFailureDetail } from "../turn-failure-detail";

// Signal (start-if-needed) a session's Temporal workflow so a queued turn it
// cannot otherwise observe gets claimed. Used to wake a PARENT session's
// workflow when a spawned worker completes: the parent may have idled and let
// its workflow run complete, so a plain signal would not start one — this must
// signalWithStart. Injected (not built from the worker's NativeConnection)
// because the worker package owns only the worker runtime, not a client; an
// missing signaler leaves the committed outbox revision for the global repair
// sweep; production workers always inject this dependency.
export type WakeSessionWorkflowSignal = (input: {
  accountId: string;
  workspaceId: string;
  sessionId: string;
  workflowId: string;
  wakeRevision: number;
  interruptionRequested?: boolean;
  /** Called after transport acceptance, before the fallible durable ACK. */
  onSignalAccepted?: () => void;
}) => Promise<SessionWorkflowWakeDeliveryResult | void>;

export type SignalCodexCapacityWorkflow = (input: {
  accountId: string;
  workspaceId: string;
  sessionId: string;
  workflowId: string;
  wakeRevision: number;
}) => Promise<void>;

/**
 * Start the renewal that keeps an attempt's cloud identity files for the
 * session's background commands still running after its turn.
 */
export type StartBackgroundCommandCredentialRenewal = (
  state: BackgroundCommandCredentialsState,
) => Promise<"started" | "already_running">;

/** Start the versioned, per-box sandbox reaper from the history-stable legacy
 * activity. The legacy Schedule workflow must keep its exact historical
 * ScheduleActivity command across mixed-version worker pools. */
export type StartSandboxReaperWorkflow = () => Promise<"started" | "already_running">;

/** Start-or-observe the one durable reconciler for a paid video operation. */
export type StartVideoGenerationWorkflow = (input: {
  accountId: string;
  workspaceId: string;
  operationId: string;
}) => Promise<"started" | "already_running">;

/** A separately owned display-metadata operation, never a conversation turn. */
export type StartSessionTitleWorkflow = StartVideoGenerationWorkflow;

/** Start-or-observe a recording's transcript or deletion workflow. */
export type StartRecordingWorkflow = (input: {
  kind: "transcript" | "deletion";
  accountId: string;
  workspaceId: string;
  recordingId: string;
  versionId: string | null;
  ownerSubjectId: string;
}) => Promise<"started" | "already_running">;

/** Start the next round of a document that went back in line, after the delay. */
export type StartDocumentIndexRound = (input: {
  workspaceId: string;
  workflowId: string;
  delayMs: number;
  input: IndexDocumentInput;
}) => Promise<"started" | "already_running">;

/**
 * Start the clean-replay verification that rebuilds a sandbox environment
 * version's provider image for the deployment's current base image. The
 * start is deduplicated per version, expected content and UTC day, so every
 * turn that meets the stale image may ask without starting more than one
 * rebuild a day.
 */
export type StartRigProviderImageRefresh = (input: {
  workspaceId: string;
  versionId: string;
  contentHash: string;
}) => Promise<"started" | "already_running">;

/**
 * Whether a sandbox environment verification run is still open on any engine it
 * could run on. "ended" also covers a run no engine knows; an engine that
 * cannot answer throws.
 */
export type InspectRigVerificationRun = (workflowId: string) => Promise<"running" | "ended">;

/** Exact activity-owned proof that the hard sandbox/tool fence physically
 * drained. This is delivery evidence only: the workflow still validates the
 * persisted attempt dispatch and commits the authoritative Postgres receipt. */
export type SessionAttemptQuiescenceProof = {
  accountId: string;
  workspaceId: string;
  sessionId: string;
  attemptId: string;
  workflowId: string;
  workflowRunId: string;
  activityId: string;
};

export type SignalSessionAttemptQuiesced = (input: SessionAttemptQuiescenceProof) => Promise<void>;

export type InspectSessionAttemptActivity = (input: {
  workflowId: string;
  workflowRunId: string;
  activityId: string;
}) => Promise<"pending" | "settled">;

/** Services shared by both Temporal worker roles. Keep this graph free of the
 * agent runtime and document parser so each process can load only its role. */
export type SharedActivityServices = {
  settings: Settings;
  /**
   * Original environment/host settings retained across live database-catalog
   * refreshes. Older embedded test hosts may omit it and fall back to settings.
   */
  catalogSourceSettings?: Settings;
  db: Database;
  bus: EventBus;
  objectStorage: ObjectStorage | null;
  observability: Observability;
  wakeSessionWorkflow: WakeSessionWorkflowSignal | null;
  /** Durable signalWithStart fallback used only after the activity's direct
   * physical-quiescence receipt write exhausts its bounded DB retries. */
  signalSessionAttemptQuiesced: SignalSessionAttemptQuiesced | null;
  /** Server-authoritative Temporal activity lease inspection used only to
   * recover a missing quiescence receipt after the original activity vanished. */
  inspectSessionAttemptActivity: InspectSessionAttemptActivity | null;
  /** Revision-carrying capacity nudge; generic outbox repair is also sufficient. */
  signalCodexCapacityWorkflow?: SignalCodexCapacityWorkflow | null;
  /** Production control workers inject this Temporal client edge. A null edge
   * deliberately retains the composite implementation for embedded/test hosts. */
  startSandboxReaperWorkflow?: StartSandboxReaperWorkflow | null;
  startVideoGenerationWorkflow?: StartVideoGenerationWorkflow | null;
  startSessionTitleWorkflow?: StartSessionTitleWorkflow | null;
  startRecordingWorkflow?: StartRecordingWorkflow | null;
  startRigProviderImageRefresh?: StartRigProviderImageRefresh | null;
  /** Without it, a document waits for its turn in the worker for as long as it takes. */
  startDocumentIndexRound?: StartDocumentIndexRound | null;
  inspectRigVerificationRun?: InspectRigVerificationRun | null;
  /** Hosts without it remove run credentials when the turn ends, as before. */
  startBackgroundCommandCredentialRenewal?: StartBackgroundCommandCredentialRenewal | null;
  // §7.5 P3 — host-entitlements port, the WORKER half of the same seam the API
  // edge exposes on `AppDependencies`. When set, `ensureRunAllowed` (turn-entry
  // AND the mid-stream budget valve) delegates the funding decision to
  // `admitRun` instead of reading `getBillingBalance` locally. null/undefined
  // (standalone default) → today's local-ledger read runs unchanged.
  //
  // IDEMPOTENCY: the worker calls `admitRun` ONLY as an admission READ ("may
  // this run/continue?"), never to RECORD consumption. Usage is recorded
  // exactly once, by `recordUsageEvent` keyed on a deterministic idempotency
  // key the API already wrote at create-time — so a host PULL meter that also
  // observes that same recorded event is consulted without double-charging:
  // admission and metering are separate operations, and only metering carries
  // the idempotency key.
  //
  // CONCURRENCY: before each model request the worker calls `admitRun`
  // together with its local admission reads (task usage limit, allowance,
  // static limits), so it may be consulted for a request that a local check
  // then refuses. The reported refusal keeps the sequential order.
  entitlements?: EntitlementsPort | null;
  // §7.6 connection-credential provider — host connection-credential provider, the WORKER half of the
  // federated-connection boundary. When set, the run's per-run credential mint
  // delegates to the host instead of self-minting from `settings`:
  //   - `gitCredentials` REPLACES `createGitHubAppInstallationToken(settings,…)`
  //     in `sandboxEnvironmentForRun` (the GH_TOKEN / git-extraheader source).
  //   - `vaultProvider` links a host-owned secret store as a `source: "host"`
  //     vault (see `@opengeni/vaults` `VaultConnectionCredentialsPort`).
  // Each leg is independently optional; an unset leg falls through to today's
  // self-mint for THAT leg. null/undefined (standalone default) → every leg
  // self-mints byte-for-byte as today.
  //
  // workspace-scope cross-check CROSS-CHECK: a provider echoes the `workspaceId` it scoped the
  // credential to; the consuming activity ASSERTS agreement with the run's
  // workspace BEFORE injecting `GH_TOKEN` (or applying decrypted values). A host
  // mapping bug returning tenant B's creds for a tenant-A run is caught here.
  connectionCredentials?: VaultConnectionCredentialsPort | null;
  /**
   * Builds 1Password providers for linked vaults (dynamic import of
   * `@opengeni/vaults-onepassword`); null leaves 1Password vaults unavailable.
   */
  onePasswordVaultProvider?: OnePasswordVaultProviderFactory | null;
  externalVaultProviders?: ExternalVaultProviderFactories | null;
  /** Standalone, default-off personal GitHub smart-HTTP broker consumer. */
  personalGitHubCredentials?: ConnectionCredentialsPort["gitCredentials"] | null;
};

/** Control workers own short database and maintenance activities. Document
 * parsing is resolved lazily by the indexing activity itself. */
export type ControlActivityServices = SharedActivityServices;

/** Turn workers own the model loop and never construct document parsers. */
export type TurnActivityServices = SharedActivityServices & {
  /** Host-owned containment: stop polling and checkpoint peer turns before exit.
   * Bare activity embedders must provide their own worker lifecycle edge. It may
   * return a release that the caller invokes if its stalled cleanup recovers. */
  requestWorkerDrain: () => void | (() => void);
  /** Deterministic test clock for the cleanup-only monitor. */
  turnFinalizationTimeoutMs?: number | undefined;
  /** Test clock for how long a claim may heartbeat (TURN_CLAIM_STALL_MS). */
  turnClaimStallMs?: number | undefined;
  runtime: OpenGeniRuntime;
  /** Provider-free test/profiling seam; production injects the real runtime summarizer. */
  summarizeContextForCompaction: typeof import("@opengeni/runtime").summarizeForCompaction;
};

/** Full test/embedded harness retained as a source-compatible superset. */
export type ActivityServices = ControlActivityServices &
  TurnActivityServices & {
    documentServices: DocumentServices;
  };

export type CodexCapacityWaitRef = {
  /** Absent only for Temporal histories written before provider-tagged waits. */
  provider?: "codex" | "xai" | "claude" | "antigravity" | "cursor" | "api_key";
  waiterId: string;
  generation: number;
  nextCheckAt: string;
  wakeRevision: number;
};

export type GetCodexCapacityWaitInput = {
  workspaceId: string;
  sessionId: string;
};

export type ReconcileCodexCapacityWaitInput = {
  accountId: string;
  workspaceId: string;
  sessionId: string;
  waiterId: string;
  generation: number;
  cause: "timer" | "signal" | "queue" | "recovery";
  /** Absent only for Codex waits and pre-provider-tagged workflow histories. */
  provider?: CodexCapacityWaitRef["provider"];
};

export type ReconcileCodexCapacityWaitResult =
  | ({ action: "waiting" } & CodexCapacityWaitRef)
  | { action: "resumed" | "paused" | "superseded" | "stale" };

export type ActivityDependencies = Partial<ActivityServices>;

export type RunAgentTurnInput = {
  accountId: string;
  workspaceId: string;
  sessionId: string;
  workflowId: string;
  workflowRunId: string;
  attemptId: string;
  trigger: { kind: "next" } | { kind: "approval"; triggerEventId: string };
};

export type VideoGenerationTerminalStatus =
  | "completed"
  | "provider_failed"
  | "cancelled_before_submit"
  | "outcome_unknown"
  | "retention_failed";

export type VideoGenerationReconcileResult =
  | { action: "waiting"; delayMs: number }
  | { action: "terminal"; status: VideoGenerationTerminalStatus };

export type SettleSessionInterruptionsInput = {
  accountId: string;
  workspaceId: string;
  sessionId: string;
  attemptId: string;
  workflowId: string;
};

export type PersistSessionAttemptQuiescenceInput = SessionAttemptQuiescenceProof;

export type ReconcileSessionAttemptQuiescenceInput = {
  accountId: string;
  workspaceId: string;
  sessionId: string;
  attemptId: string;
  workflowId: string;
};

export type ReconcileSessionAttemptQuiescenceResult = {
  action: "quiesced" | "pending" | "stale";
};

export type ReconcileSettledSessionAttemptInput = {
  accountId: string;
  workspaceId: string;
  sessionId: string;
  turnId: string;
  attemptId: string;
  executionGeneration: number;
  workflowId: string;
  workflowRunId: string;
  activityId: string;
};

export type ReconcileSettledSessionAttemptResult = {
  action: "recovering" | "exceeded" | "pending" | "stale";
};

export type FailSessionAttemptInput = {
  accountId: string;
  workspaceId: string;
  sessionId: string;
  attemptId: string;
  /** Added in v2; old Temporal histories derive the session's canonical id. */
  workflowId?: string;
  /** Added in v2; old Temporal histories use the bounded 60-second floor. */
  retryDelayMs?: number;
  /** Added in v3. Upgraded turn workers classify failures from the atomic
   * admission transaction; omission is a rolling-deploy/legacy unknown and
   * deliberately keeps the recoverable wake behavior. */
  preClaimFailureDisposition?: PreClaimFailureDisposition;
  /** Added in v4. Retains the safe classified DB code so an ambiguously
   * committed claim discovered by the control lane can recover the exact
   * attempt instead of terminally failing it. */
  preClaimFailure?: PreClaimFailureDetail;
  admissionFence?: SessionAdmissionFence;
  /** Wake revision observed with `admissionFence`; omitted by older histories. */
  admissionWakeRevision?: number;
  /** Added in v4. A claimed attempt that lost operational database access
   * before turn-start completion carries its exact immutable turn identity so
   * the DB-only control lane can recover it instead of terminally failing it. */
  postClaimDatabaseRecovery?: PostClaimDatabaseRecoveryDetail;
  /** The workflow admission trigger is required to re-evaluate the same
   * durable admission branch before terminally settling a permanent failure. */
  trigger?: RunAgentTurnInput["trigger"];
  error?: string;
  /** Added in v5. The stable code of a typed refusal that ended the turn
   * before it started (`model_unavailable`, an admission refusal); older
   * histories omit it and record the failure uncoded, as before. */
  failureCode?: string;
  /** Added in v5, with `failureCode`: who that failure belongs to. */
  failureOrigin?: TurnFailureDetail["failureOrigin"];
};

export type FailSessionAttemptResult =
  | { action: "blocked" }
  | { action: "failed" }
  | { action: "recovering"; continueDelayMs?: number }
  | { action: "unclaimed" }
  | { action: "terminal" }
  | { action: "stale" };

export type PreClaimFailureDisposition = "retryable" | "permanent" | "blocked";

export type PreClaimFailureDetail = {
  disposition: PreClaimFailureDisposition;
  /** `contract_skew`: durable data from a newer release this worker cannot
   * read yet (rolling deploy). Retryable from the activity; the workflow makes
   * it permanent once it outlasts PRE_CLAIM_CONTRACT_SKEW_RETRY_WINDOW_MS. */
  code:
    | "db_deadlock"
    | "db_serialization_failure"
    | "db_failure"
    | "claim_invariant"
    | "contract_skew";
  sqlState?: string | null;
  reason?:
    | "database_claim_rejected"
    | "initiator_membership_required"
    | "personal_resource_grant_required";
  retryPolicy?: "explicit_recheck";
  /** `blocked`: the queued turns the refused claim tried to start. */
  turnIds?: string[];
  /** Class name of the underlying error (never its message), for
   * `claim_invariant` and `contract_skew`. */
  errorClass?: string;
  /** The one pending update the claim was admitting, for `claim_invariant` and
   * `contract_skew`, when the claim could say. A permanent failure then drops
   * only that update. */
  refusedUpdate?: { id: string; kind: string };
};

export const PRE_CLAIM_FAILURE_TYPE = "OpenGeniPreClaimFailure";
export const PRE_CLAIM_FAILURE_MESSAGE = "Agent turn admission failed before attempt claim.";
/**
 * How long a session keeps retrying admission that fails only because this
 * release cannot read data a newer one wrote. A rolling deploy replaces every
 * turn worker well within it; past it the failure is recorded as permanent.
 */
export const PRE_CLAIM_CONTRACT_SKEW_RETRY_WINDOW_MS = 30 * 60_000;

export type PostClaimDatabaseRecoveryDetail = {
  turnId: string;
  triggerEventId: string;
  executionGeneration: number;
  code: "db_deadlock" | "db_serialization_failure" | "db_failure";
  /** Present when the database outage interrupted a retryable provider
   * recovery checkpoint. The control lane must advance this exact durable
   * count instead of reopening the same recovery generation. */
  providerRecoveryCount?: number;
  /** Safe classified provider cause paired with providerRecoveryCount. */
  providerFailureCode?: string;
  /** Preserve a confirmed-overload Retry-After through checkpoint DB outages. */
  providerRecoveryContinueDelayMs?: number;
  /** Persist the no-replay setup marker, not a new provider/setup attempt. */
  sandboxSetupOutcomeUnknown?: true;
  /** Preserve the exhausted budget for a command proven not dispatched. */
  sandboxSetupRecoveryExhausted?: true;
  /** Content-free task usage receipts whose write failed after their
   * provider responses were received. The DB-only control lane writes them
   * with their original identities before any replacement attempt, so known
   * usage is neither lost nor re-requested. Bounded; omitted when none. */
  sessionUsageReceipts?: PostClaimSessionUsageReceipt[];
};

export type PostClaimSessionUsageReceipt = {
  sessionId: string;
  sourceId: string;
  turnId: string | null;
  amountMicros: number | null;
  pricingSource: "configured_list_price" | "gateway_reported" | null;
  model: string | null;
};

export const POST_CLAIM_DATABASE_RECOVERY_FAILURE_TYPE = "OpenGeniPostClaimDatabaseRecovery";
export const POST_CLAIM_DATABASE_RECOVERY_FAILURE_MESSAGE =
  "Agent turn database recovery required after attempt claim.";

export type RecoverDispatchInput = {
  accountId: string;
  workspaceId: string;
  sessionId: string;
  attemptId: string;
  timeoutType: "HEARTBEAT" | "SCHEDULE_TO_START";
  /**
   * Set when the activity returned "cancelled" instead of timing out: no worker
   * died. `timeoutType` still says HEARTBEAT then, for the control workers of
   * an earlier release, which know only that recovery.
   */
  returned?: { exitReason: string };
};

export type RecoverDispatchResult =
  // The same current inference is now recoverable. It never enters the prompt
  // queue; the next claim creates a new attempt for this exact turn.
  | { action: "unclaimed" }
  | { action: "recovering"; turnId: string; redispatches: number }
  // The turn is no longer running/requires_action: the timed-out attempt was
  // a zombie that actually settled the turn after the server gave up on its
  // heartbeats. Nothing to redo; the workflow just continues its loop.
  | { action: "stale" }
  // The per-turn crash-loop guard tripped; the workflow must fail the
  // session for real. `redispatches` is the count already consumed (== the
  // ceiling), so the failed attempt was worker death number redispatches + 1.
  | { action: "exceeded"; turnId: string; redispatches: number };

export const ESCAPED_MCP_TIMEOUT_RECOVERY_FAILURE_TYPE = "EscapedMcpTimeoutRecoveryFailure";
export const ESCAPED_MCP_TIMEOUT_RECOVERY_FAILURE_MESSAGE =
  "MCP request timeout recovery checkpoint failed before model request";

/**
 * A session control activity failed against a session whose execution is
 * closed (archived, being archived, or an imported read-only copy). The
 * database refuses the write on every retry, so the activity ends with this
 * non-retryable failure and the session workflow closes instead of retrying.
 */
export const SESSION_READ_ONLY_FAILURE_TYPE = "SessionReadOnlyFailure";
export const SESSION_READ_ONLY_FAILURE_MESSAGE = "Session is read-only";

export type EscapedMcpTimeoutRecoveryDetail = {
  turnId: string;
  triggerEventId: string;
  executionGeneration: number;
  providerRecoveryCount: number;
  continueDelayMs: number;
};

export type RecoverEscapedMcpTimeoutInput = EscapedMcpTimeoutRecoveryDetail & {
  accountId: string;
  workspaceId: string;
  sessionId: string;
  attemptId: string;
};

export type RecoverEscapedMcpTimeoutResult = {
  action: "recovering" | "stale" | "ineligible";
};

export type PeekSessionWorkInput = {
  workspaceId: string;
  sessionId: string;
  includeAdmissionFence?: boolean;
  /** Versioned workflow observer opt-in, never a caller authorization grant. */
  observerAccountId?: string;
  /** Patch-gated: old workflow histories only understand unavailable. */
  includeDeletion?: boolean;
};

export type SettleSessionInputWaitInput = {
  accountId: string;
  workspaceId: string;
  sessionId: string;
  waitTurnId: string;
  disposition: "held" | "timeout" | "superseded";
};

export type SettleSessionInputWaitResult = {
  action: "held" | "timeout" | "superseded" | "stale";
};

export type ExpireSessionHumanInputInput = {
  accountId: string;
  workspaceId: string;
  sessionId: string;
  requestId: string;
};

export type ExpireSessionHumanInputResult = {
  action: "expired" | "stale" | "not_found";
};

export type ExpireSessionInteractionInterventionInput = {
  accountId: string;
  workspaceId: string;
  sessionId: string;
  interventionId: string;
};

export type ExpireSessionInteractionInterventionResult = {
  action: "expired" | "stale" | "not_found";
};

export type ExpireScheduledRunHumanWaitInput = {
  accountId: string;
  workspaceId: string;
  sessionId: string;
  turnId: string;
  runId: string;
};

export type ExpireScheduledRunHumanWaitResult = {
  action: "expired" | "stale" | "not_found";
};

export type MarkSessionIdleInput = {
  workspaceId: string;
  sessionId: string;
};

export type MaybeContinueGoalInput = {
  accountId: string;
  workspaceId: string;
  sessionId: string;
  workflowId: string;
};

export type MaybeContinueGoalResult = {
  // `deferred`: idle backoff between consecutive no-input continuations.
  // Nothing was materialized; the obligation remains armed and a delayed
  // outbox wake at the pacing deadline restarts it.
  action: "none" | "queue" | "continue" | "paused" | "deferred";
};

export type DispatchScheduledTaskRunInput = {
  workspaceId: string;
  taskId: string;
  /** Stable Temporal workflow identity; retries must reuse the same source row. */
  producerKey?: string;
} & (
  | {
      triggerType: Extract<ScheduledTaskTriggerType, "scheduled">;
      clockRevision?: number;
      agentRunUsageIdempotencyKey?: never;
      initiator?: never;
      credentialRestriction?: never;
      limitedCredential?: never;
    }
  | {
      /** Events matched the automation's triggers; the run acts with its own authority. */
      triggerType: Extract<ScheduledTaskTriggerType, "event">;
      agentRunUsageIdempotencyKey?: never;
      initiator?: never;
      credentialRestriction?: never;
      limitedCredential?: never;
    }
  | {
      triggerType: Extract<
        ScheduledTaskTriggerType,
        "manual" | "initial" | "provider_event" | "retry" | "repair"
      >;
      agentRunUsageIdempotencyKey: string;
      /** Exact identity used by the API-side charge for this same trigger. */
      initiator: TurnInitiator;
      /** Trusted API-side caller ceiling for this occurrence, not the schedule. */
      credentialRestriction?: "developer_setup";
      /** The caller used a credential limited to selected workspaces; limits this run only. */
      limitedCredential?: true;
    }
);

export type DispatchScheduledTaskRunResult =
  | { action: "deleted" }
  /** An App data sync run, queued for the API's executor (no model run). */
  | { action: "handed_off"; runId: string }
  | {
      action: "blocked";
      runId?: string;
      diagnostic?: import("@opengeni/contracts").ConnectionAccountSelectionDiagnostic;
      /** Present when the occurrence was refused as a visible run receipt. */
      refusal?: import("@opengeni/contracts").ScheduledTaskAdmissionRefusal;
      reason:
        | "account_denied"
        | "insufficient_credits"
        | "allowance_exhausted"
        | "monthly_model_cost_limit"
        | "monthly_agent_run_limit"
        | "session_usage_limit"
        | "owner_only_event"
        | "scheduled_target_chat_unavailable"
        | "scheduled_slack_authority_unavailable"
        | "malformed_manual_trigger"
        | "scheduled_task_paused"
        /** A clock fire merged into a catch-up run or into the same local time's fire. */
        | "scheduled_fire_merged"
        | "scheduled_fire_obsolete"
        | "scheduled_authority_exhausted"
        | "scheduled_run_terminal"
        | "scheduled_execution_unrepresentable"
        | "connection_account_unavailable"
        | "scheduled_authority_unavailable"
        | "machine_target_unavailable"
        | "machine_enrollment_inactive"
        | "rig_version_unavailable"
        | "scheduled_model_unavailable"
        | "incident_preflight_metadata_missing"
        | "incident_responder_under_capable"
        | "incident_data_source_unsuitable";
    }
  | {
      action: "start" | "signal";
      accountId: string;
      workspaceId: string;
      sessionId: string;
      triggerEventId: string;
      workflowId: string;
      workflowWakeRevision: number | null;
    };

type DocumentIndexIdentity = {
  accountId: string;
  workspaceId: string;
  documentId: string;
};

type CurrentDocumentIndexAuthority = {
  authorityKind: DocumentAuthorityKind;
  authorityWorkspaceId: string | null;
  authoritySubjectId: string | null;
};

type HistoricalDocumentIndexAuthority = {
  authorityKind?: never;
  authorityWorkspaceId?: never;
  authoritySubjectId?: never;
};

export type IndexDocumentInput = DocumentIndexIdentity &
  (CurrentDocumentIndexAuthority | HistoricalDocumentIndexAuthority) & {
    /** Absent from a request's first run. */
    wait?: DocumentIndexWait;
  };

type ClaimedRunAgentTurnResult = {
  // "recovering": this attempt ended after durably preserving the same current
  // inference for a new attempt. Recovery is not prompt queue work.
  status: "idle" | "requires_action" | "failed" | "cancelled" | "recovering" | "waiting_capacity";
  turnId: string;
  attemptId: string;
  // Where a "cancelled" attempt ended without settling its turn. Results of
  // workers of an earlier release carry none.
  exitReason?: string;
  // Provider backpressure pacing: when set on an idle or recovering result, the
  // session workflow holds the loop this long before admitting the next attempt.
  continueDelayMs?: number;
  // Multi-account rotation all-capped idle: every connected Codex subscription is
  // rate-limited/cooling. This is a MANDATORY hold — session.ts must wait
  // continueDelayMs (floored to a minimum) and must NOT treat a 0/elapsed delay as
  // "continue now" (invariant 4: NO THRASH). Distinct from a normal continueDelayMs:0
  // which legitimately means "a rotation candidate is ready, re-dispatch immediately".
  idleUntilReset?: boolean;
  // Durable native zero-pool wait for this same nonterminal logical turn.
  // Unlike continueDelayMs, this reference is persisted in Postgres and
  // reconstructed after workflow/worker restart. The workflow must not call
  // maybeContinueGoal or manufacture queue/input work while it is active.
  capacityWait?: CodexCapacityWaitRef;
  // This execution reached a durable terminal-for-now boundary (for example,
  // maintenance could not run or same-turn context recovery failed). End this
  // workflow run without synthesizing another goal continuation from unchanged
  // state. A later prompt/control/new-update wake may retry through normal claim
  // ordering.
  deferredUntilWake?: boolean;
};

export type RunAgentTurnResult =
  | ClaimedRunAgentTurnResult
  | {
      status: "unclaimed";
      reason: "gate-closed" | "no-work" | "stale-approval" | "control-pending" | "dispatch-expired";
    };

/** How an attempt ends once its turn is claimed; a "cancelled" end always says where. */
export type ClaimedTurnEnd =
  | (Omit<ClaimedRunAgentTurnResult, "turnId" | "attemptId" | "status" | "exitReason"> & {
      status: Exclude<ClaimedRunAgentTurnResult["status"], "cancelled">;
    })
  | { status: "cancelled"; exitReason: string };
