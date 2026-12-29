export type SessionGoalReportRequirement = { id: string; title: string };

export type SessionGoalReportDelivery = {
  requirementId: string;
  artifactId: string;
  inspectionReceiptId: string;
};

export type GoalSpec = {
  text: string;
  successCriteria?: string | undefined;
  rootConstraints?: string[] | undefined;
  reportRequirements?: SessionGoalReportRequirement[] | undefined;
  maxAutoContinuations?: number | undefined;
  mutationPolicy?: SessionGoalMutationPolicy | undefined;
};

// --- Goals -------------------------------------------------------------------

export type SessionGoalStatus = "active" | "paused" | "completed";

export type SessionGoalCreatedBy = "api" | "agent" | "scheduled_task";

export type SessionGoalMutationPolicy =
  | "review_changes"
  | "preserve_intent"
  | "autonomous_adaptation";

export type SessionGoalChangeKind = "refinement" | "adaptation" | "replacement";

export type SessionGoalRevision = {
  id: string;
  accountId: string;
  workspaceId: string;
  sessionId: string;
  goalId: string;
  disposition: "applied" | "proposed" | "rejected";
  changeKind: SessionGoalChangeKind;
  baseObjectiveRevision: number;
  resultObjectiveRevision: number | null;
  text: string;
  successCriteria: string | null;
  rootConstraints: string[];
  mutationPolicy: SessionGoalMutationPolicy;
  rationale: string;
  actor: "agent" | "api" | "scheduled_task";
  actorTurnId: string | null;
  actorAttemptId: string | null;
  proposalId: string | null;
  rollbackOfRevisionId: string | null;
  createdAt: string;
};

export type ApplySessionGoalRevisionRequest = {
  expectedObjectiveRevision: number;
  rationale?: string | undefined;
};

export type ListSessionGoalRevisionsOptions = {
  limit?: number | undefined;
  before?: string | undefined;
};

export type ListSessionGoalRevisionsResponse = {
  revisions: SessionGoalRevision[];
  hasMore: boolean;
  nextCursor: string | null;
};

export type RejectSessionGoalRevisionRequest = {
  expectedObjectiveRevision: number;
  rationale: string;
};

export type RejectSessionGoalRevisionResponse = {
  revision: SessionGoalRevision;
  replay: boolean;
};

export type RollbackSessionGoalRevisionRequest = {
  expectedObjectiveRevision: number;
  rationale: string;
};

export type SessionGoalContinuationState =
  | "inactive"
  | "scheduled"
  | "running"
  | "blocked"
  | "invariant_broken";

export type SessionGoalContinuationReason =
  | "goal_inactive"
  | "wake_pending"
  | "continuation_pending"
  | "human_work_pending"
  | "goal_turn_running"
  | "human_turn_running"
  | "workstream_paused"
  | "approval_required"
  | "provider_backpressure"
  | "session_cancelled"
  | "system_work_pending"
  | "held_for_input"
  | "backoff_pending"
  | "compaction_failed"
  | "missing_obligation";

export type SessionGoalContinuation = {
  state: SessionGoalContinuationState;
  reason: SessionGoalContinuationReason;
  wakeRevision: number;
  observedRevision: number;
  nextAttemptAt: string | null;
  lastError: string | null;
  /** Agent-stated reason for a `wait_for_input` hold; null otherwise. */
  holdReason?: string | null | undefined;
};

export type SessionGoal = {
  id: string;
  accountId: string;
  workspaceId: string;
  sessionId: string;
  status: SessionGoalStatus;
  text: string;
  successCriteria: string | null;
  rootConstraints: string[];
  /** Optional for older-server/source compatibility; current servers always supply this projection. */
  reportRequirements?: SessionGoalReportRequirement[] | undefined;
  evidence: string | null;
  rationale: string | null;
  pausedReason: string | null;
  createdBy: SessionGoalCreatedBy;
  version: number;
  objectiveRevision: number;
  mutationPolicy: SessionGoalMutationPolicy;
  autoContinuations: number;
  noProgressStreak: number;
  maxAutoContinuations: number | null;
  metadata: Record<string, unknown>;
  /** Optional for source compatibility; the API always supplies this projection. */
  continuation?: SessionGoalContinuation | undefined;
  createdAt: string;
  updatedAt: string;
};

export type UpdateSessionGoalRequest =
  | {
      status: "paused" | "active";
      rationale?: string | undefined;
    }
  | {
      text: string;
      successCriteria?: string | null | undefined;
      rootConstraints?: string[] | undefined;
      mutationPolicy?: SessionGoalMutationPolicy | undefined;
      rationale: string;
      expectedObjectiveRevision: number;
    };
