import type { CapabilityKind, CapabilitySource } from "./capabilities";
import type { SessionStatus } from "./sessions";

export type ToolAuthNeededPayload = {
  serverId: string;
  /** Configured connector for recovery; serverId retains the execution alias. */
  canonicalServerId?: string | undefined;
  /** Scope of the exact failed account, not the canonical catalog default. */
  connectionSubjectScope?: "workspace" | "subject" | undefined;
  /** The failed account as people know it (its email address). */
  accountLabel?: string | undefined;
  toolName?: string | null | undefined;
  providerDomain: string;
  provider?: string | undefined;
  connectionId?: string | null | undefined;
  authoritySource?: "host" | undefined;
  reason:
    | "missing_connection"
    | "expired"
    | "insufficient_scope"
    | "refresh_failed"
    | "personal_authority_unavailable"
    | "unsupported_auth"
    | "resource_scope_unavailable"
    | "designated_credential_unavailable"
    | "account_scope_fixed";
  hostReason?:
    | "missing_connection"
    | "expired"
    | "insufficient_scope"
    | "refresh_failed"
    | "personal_authority_unavailable"
    | "unsupported_auth"
    | "resource_scope_unavailable"
    | "designated_credential_unavailable"
    | "account_scope_fixed"
    | undefined;
  /**
   * Exact account reason beside the legacy-safe `unsupported_auth`: the
   * connected account cannot get the access this tool needs (`scopes`), so no
   * step-up is offered.
   */
  accountReason?: "account_scope_fixed" | undefined;
  scopes?: string[] | undefined;
  resource?: string | undefined;
  selectedResources?: Array<{ id: string; kind: "repository" }> | undefined;
  authorizationUrl?: string | undefined;
  subjectId?: string | null | undefined;
  capability?:
    | {
        id: string;
        name: string;
        kind: CapabilityKind;
        source: CapabilitySource;
        action: "connect" | "add_credentials" | "enable";
        rationale: string;
        requiredVariables: string[];
        /** Values the person enters on the card before connecting; `value` is the agent's prefill. */
        inputs?:
          | Array<{
              id: string;
              label: string;
              placeholder?: string | undefined;
              value?: string | undefined;
            }>
          | undefined;
      }
    | undefined;
  /** Agent suggestion; never a connection or permission grant. */
  setupRequest?:
    | {
        kind: "mcp";
        ownership?: "personal" | "workspace" | undefined;
        mcpSetup?: import("@opengeni/contracts/prepared-mcp-setup").PreparedMcpSetup | undefined;
        name: string;
        endpointUrl: string;
        rationale: string;
      }
    | undefined;
  /** The Connected Machine the agent asked for; names the request, grants nothing. */
  requestedSandboxId?: string | undefined;
  /** `chrome`: a Connected Machine card posted because the agent needs the person's own Chrome. */
  purpose?: "chrome" | undefined;
};

// Payload shapes for the high-traffic event types. `SessionEvent.payload` is
// `unknown` on the wire; these are the documented shapes producers emit today.
export type AgentTextDeltaPayload = { text: string };

export type AgentMessageCompletedPayload = { text: string };

export type AgentToolCallCreatedPayload = {
  id: string | null;
  name: string;
  arguments: unknown;
  raw?: unknown | undefined;
  /**
   * Content-free analytics family: an Opengeni first-party tool name,
   * `integration:<reviewed domain>`, or `custom`. Absent when unclassified.
   */
  toolFamily?: string | undefined;
};

export type AgentToolCallOutputPayload = { id: string | null; output: unknown };

export type SessionStatusChangedPayload = { status: SessionStatus };

// Adaptive-fleet shadow event. This is the typed, identity-free view
// consumed by UI/manager tooling; the durable replay record also contains the
// complete normalized policy/input needed for offline deterministic replay.
export type CodexFleetConfidence = "unknown" | "low" | "medium" | "high";

export type CodexFleetCacheState = "unknown" | "healthy" | "collapsed";

export type CodexFleetShadowComparison =
  | "match"
  | "different_candidate"
  | "different_outcome"
  | "not_comparable_truncated";

export type CodexFleetDecisionScore = {
  candidateKey: string;
  eligible: boolean;
  rejectionReason:
    | "allocator_disabled"
    | "unavailable"
    | "cooling"
    | "quota_ceiling"
    | "overlay_isolation"
    | null;
  quotaPressure: number;
  leasePressure: number;
  observedBurnPressure: number;
  inferredBurnPressure: number;
  runwayPressure: number;
  uncertaintyPressure: number;
  cacheAffinityBenefit: number;
  cacheState: CodexFleetCacheState;
  overlayPreferenceBenefit: number;
  total: number;
  confidence: CodexFleetConfidence;
};

export type CodexFleetDecisionEventPayload = {
  schemaVersion: 1;
  mode: "shadow";
  actual: {
    outcome: "selected" | "waiting" | "none";
    candidateKey: string | null;
    reason:
      | "lease_reused"
      | "pin"
      | "rotation"
      | "active"
      | "all_capped"
      | "allocator_disabled"
      | "none";
  };
  comparison: CodexFleetShadowComparison;
  replay: {
    schemaVersion: 1;
    policyVersion: "adaptive-shadow-v1";
    mode: "shadow";
    input: { candidates: Array<{ key: string }> } & Record<string, unknown>;
    truncatedCandidateCount: number;
    inputFingerprint: string;
    decisionFingerprint: string;
    decision: {
      outcome: "selected" | "paced" | "none";
      selectedCandidateKey: string | null;
      reason:
        | "fenced_in_flight"
        | "fenced_candidate_missing"
        | "admission_paced"
        | "no_eligible_candidate"
        | "overlay_isolated_empty"
        | "best_score"
        | "affinity_best"
        | "hysteresis_hold";
      admission: {
        outcome: "admit" | "pace";
        reason:
          | "fenced_in_flight"
          | "pacing_disabled"
          | "capacity_unknown"
          | "capacity_available"
          | "work_conserving_borrow"
          | "manager_priority"
          | "standard_starvation_bound"
          | "capacity_saturated"
          | "emergency_fuse";
        borrowedIdleCapacity: boolean;
      };
      borrowedOverlayCapacity: boolean;
      strandedEligibleCount: number;
      confidence: CodexFleetConfidence;
      scores: CodexFleetDecisionScore[];
    };
  } & Record<string, unknown>;
};

// Recording payloads (P4.3 — plain TS mirror of the contracts Zod schemas).
// These are TYPES, not Zod (F15), so ordinary SDK entries remain runtime-clean.
// The contract-parity test asserts the event-type literals; these shapes
// document the wire payloads.
export type RecordingMode = "manual" | "on-turn" | "on-verify";

export type RecordingCodec = "h264-mp4" | "vp9-webm";

export type RecordingContentType = "video/mp4" | "video/webm";

export type RecordingFailedReason =
  | "ffmpeg-error"
  | "box-death"
  | "box-rollover"
  | "upload-failed"
  | "max-bytes-exceeded"
  | "display-unavailable";

export type RecordingStartedPayload = {
  recordingId: string;
  turnId: string | null;
  mode: RecordingMode;
  codec: RecordingCodec;
  dimensions: [number, number];
  framerate: number;
  startedAt: string;
  reason?: string | null | undefined;
};

export type RecordingAvailablePayload = {
  recordingId: string;
  turnId: string | null;
  codec: RecordingCodec;
  contentType: RecordingContentType;
  storageKey: string;
  durationSeconds: number | null;
  sizeBytes: number;
  dimensions: [number, number];
};

export type RecordingFailedPayload = {
  recordingId: string;
  turnId: string | null;
  reason: RecordingFailedReason;
  detail?: string | null | undefined;
};

// ── Channel-A structured services (P4.4) — hand-written wire mirrors ─────────

// A1 notification payloads.
export type SandboxCommandOutputDeltaPayload = {
  stream: "stdout" | "stderr";
  chunk: string;
  commandId?: string | undefined;
  seq?: number | undefined;
};

export type FsChangeKind = "created" | "modified" | "deleted" | "renamed";

export type FsChangedPayload = {
  changes: {
    path: string;
    kind: FsChangeKind;
    isDir: boolean;
    sizeBytes: number | null;
    oldPath?: string | undefined;
  }[];
  source: "write" | "watch" | "agent";
  revision: number;
  leaseEpoch: number;
};

export type GitChangedPayload = {
  head: string | null;
  dirty: boolean;
  ahead: number;
  behind: number;
  changedFileCount: number;
  reason: "commit" | "checkout" | "stage" | "worktree" | "fetch" | "unknown";
  revision: number;
  leaseEpoch: number;
};

export type TerminalPtyStartedPayload = {
  ptyId: string;
  cols: number;
  rows: number;
  shell: string;
  cwd: string;
};

export type TerminalPtyOutputDeltaPayload = {
  ptyId: string;
  stream: "stdout" | "stderr";
  chunk: string;
  seq: number;
};

export type TerminalPtyExitedPayload = {
  ptyId: string;
  exitCode: number | null;
  reason: "exit" | "killed" | "owner_gone" | "timeout" | "lost";
};
