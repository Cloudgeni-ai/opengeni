/**
 * @opengeni/orchestrator: the Postgres-native orchestrator engine
 * (docs/postgres-orchestrator.md). The worker and the API define the
 * workflows on top of it: the session workflow (`SessionLoopHost`), the job
 * workflows (`@opengeni/orchestrator/jobs`) and the scheduled-task handlers
 * (`@opengeni/orchestrator/schedules`). Those two entry points load pg-boss
 * and the schedule engine, so processes import them lazily, only when the
 * Postgres engine runs.
 */

// Session engine: one coordinator per control worker runs session workflows
// under fenced leases; one turn runner per turn worker runs their turns.
export {
  ORCHESTRATOR_DEFAULTS,
  PostgresSessionCoordinator,
  type PostgresSessionCoordinatorOptions,
} from "./sessions/coordinator";
export {
  fixedTurnAdmission,
  PostgresTurnRunner,
  type PostgresTurnRunnerOptions,
  type TurnAdmissionPort,
} from "./sessions/turn-runner";

// The contract a session workflow runs against.
export type {
  AttachedTurn,
  SessionLoopHost,
  SessionLoopInput,
  SessionWorkflow,
  SessionWorkflowTypes,
  TurnDispatchStart,
  TurnOutcome,
  WaitOptions,
} from "./sessions/host";
export type {
  OrchestratorBackend,
  OrchestratorQuiescenceProof,
  OrchestratorSessionCounters,
  OrchestratorSessionIdentity,
} from "./sql/sessions";

// Wake-ups: the per-process LISTEN connection and the post-commit hint sender.
export {
  createOrchestratorNotificationSource,
  type OrchestratorNotificationSource,
} from "./wake/notifications";
export { bindOrchestratorHintCounters } from "./wake/hints";

// Signals, routed to whichever engine owns the session.
export { signalOrchestratorSession } from "./sql/sessions";
export {
  createOrchestratorSessionRouter,
  temporalSignalArgs,
  type TemporalSessionSignalPort,
} from "./sessions/routing";
export { createOrchestratorSessionSignals } from "./sessions/signaler";

// Ownership and cutover between the Temporal and Postgres engines.
export {
  createTemporalSessionSignalPort,
  fenceTemporalSessionActivities,
  lazilyFencedTemporalSessionActivities,
  startOrchestratorMigrationSweep,
} from "./sessions/cutover";
export {
  notifyOrchestratorWakeOutbox,
  orchestratorCutoverMarkerExists,
  orchestratorDatabaseNowMs,
  readOrchestratorSessionByWorkflowId,
  recordOrchestratorCutoverMarker,
  recordOrchestratorTemporalEngineSeen,
} from "./sql/sessions";

// Per-workspace engine selection: workspaces listed to run on Postgres while
// the deployment's primary is Temporal. Starting a move is operator-only
// (@opengeni/orchestrator/operator).
export {
  createOrchestratorWorkspaceRouting,
  fixedOrchestratorRouting,
  type OrchestratorWorkspaceRouting,
} from "./sessions/workspaces";
export {
  createOrchestratorStartsInFlight,
  OrchestratorStartDeadlineError,
  OrchestratorStartFenceBusyError,
  OrchestratorWorkspaceStartsNotReadyError,
  orchestratorStartFence,
  orchestratorRetainedRuns,
  orchestratorTemporalFallbackStarter,
  orchestratorStartsInFlight,
  orchestratorStartWorkspaceId,
  trackedOrchestratorStarter,
  workspaceRoutedWorkflowStart,
  type OrchestratorRetainedRuns,
  type OrchestratorStartFence,
  type OrchestratorStartsInFlight,
  type OrchestratorRoutedStarter,
} from "./sessions/workspace-starts";
export {
  acknowledgeOrchestratorWorkspaceMoves,
  deregisterOrchestratorProcess,
  listLiveOrchestratorProcesses,
  listOrchestratorWorkspaceEngines,
  orchestratorEngineActivation,
  orchestratorProcess,
  orchestratorProcessAcknowledged,
  orchestratorProcessLeads,
  orchestratorWorkspaceWork,
  type OrchestratorProcess,
  type OrchestratorProcessRow,
  type OrchestratorWorkspaceEngineRow,
  type OrchestratorWorkspaceWork,
} from "./sql/workspaces";
// A Temporal-primary process's dormant engine, and reports both processes share.
export {
  ORCHESTRATOR_ACTIVATION_RECHECK_MS,
  ORCHESTRATOR_ENGINE_NOT_RUNNING_METRIC,
  ORCHESTRATOR_POSTGRES_OVERDUE_WORK_METRIC,
  orchestratorOwnedWorkText,
  repeatOrchestratorCheck,
  reportOrchestratorOverdueWork,
  startOrchestratorActivation,
  temporalDrainConnectError,
  type OrchestratorActivation,
} from "./activation";

// Status, drain checks and backlog for readiness, gauges and operators.
export {
  describeOrchestratorError,
  orchestratorCoordinatorStatus,
  orchestratorPostgresOverdueWork,
  orchestratorPostgresOwnedTotal,
  orchestratorPostgresOwnedWork,
  orchestratorTemporalDrainCounts,
  orchestratorTemporalHistory,
  orchestratorTemporalScheduleDrainCount,
  orchestratorTurnBacklog,
  type OrchestratorPostgresOwnedWork,
} from "./sql/sessions";
export { orchestratorLogMessage, type OrchestratorObservability } from "./metrics";

// The stuck-work checker: a periodic safety net that finds work the engine
// should be moving but is not, repairs it through the fenced normal paths,
// and reports it (docs/postgres-orchestrator.md §5, "Stuck work").
export {
  ORCHESTRATOR_STUCK_WORK_KINDS,
  startOrchestratorStuckWorkChecker,
  type OrchestratorStuckWorkCase,
  type OrchestratorStuckWorkChecker,
  type OrchestratorStuckWorkCheckerOptions,
  type OrchestratorStuckWorkKind,
  type OrchestratorStuckWorkReport,
} from "./stuck/checker";
