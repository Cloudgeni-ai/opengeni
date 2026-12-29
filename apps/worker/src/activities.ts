/**
 * Compatibility/test activity barrel.
 *
 * Production workers do not import this module: the control and turn process
 * loaders resolve their role-specific activity graph independently. Keeping
 * this superset preserves the historical workflow type surface and direct test
 * harness without charging every production process for both dependency trees.
 */
import { createDocumentServices } from "@opengeni/documents";
import { speakerMemory } from "./activities/recording-memory";
import { createProductionAgentRuntime, summarizeForCompaction } from "@opengeni/runtime";
import { createControlActivities, createControlActivitiesFromServices } from "./activities-control";
import { createTurnActivities, createTurnActivitiesFromServices } from "./activities-turn";
import { createSharedActivityServices } from "./activity-services";
import type { ActivityDependencies, ActivityServices } from "./activities/types";
import { runtimeMetricsHooksForObservability } from "./observability-metrics/runtime-hooks";

export type {
  ActivityDependencies,
  ActivityServices,
  ControlActivityServices,
  DispatchScheduledTaskRunInput,
  DispatchScheduledTaskRunResult,
  ExpireSessionHumanInputInput,
  ExpireSessionHumanInputResult,
  IndexDocumentInput,
  MaybeContinueGoalInput,
  MaybeContinueGoalResult,
  CodexCapacityWaitRef,
  GetCodexCapacityWaitInput,
  ReconcileCodexCapacityWaitInput,
  ReconcileCodexCapacityWaitResult,
  RecoverDispatchInput,
  RecoverDispatchResult,
  RecoverEscapedMcpTimeoutInput,
  RecoverEscapedMcpTimeoutResult,
  PersistSessionAttemptQuiescenceInput,
  ReconcileSessionAttemptQuiescenceInput,
  ReconcileSessionAttemptQuiescenceResult,
  FailSessionAttemptInput,
  FailSessionAttemptResult,
  RunAgentTurnInput,
  RunAgentTurnResult,
  VideoGenerationReconcileResult,
  VideoGenerationTerminalStatus,
  SessionAttemptQuiescenceProof,
  SharedActivityServices,
  TurnActivityServices,
} from "./activities/types";
export { createControlActivities, createTurnActivities };

/** Direct full-graph harness for tests; production always chooses one role. */
export function createActivityTestHarness(dependencies: ActivityDependencies = {}) {
  const shared = createSharedActivityServices(dependencies);
  let servicesPromise: Promise<ActivityServices> | null = null;
  const services = async (): Promise<ActivityServices> => {
    servicesPromise ??= (async () => {
      const common = await shared();
      return {
        ...common,
        runtime:
          dependencies.runtime ??
          createProductionAgentRuntime({
            metrics: runtimeMetricsHooksForObservability(common.observability),
          }),
        requestWorkerDrain:
          dependencies.requestWorkerDrain ??
          (() => {
            throw new Error("Test host must provide requestWorkerDrain for stalled cleanup");
          }),
        turnFinalizationTimeoutMs: dependencies.turnFinalizationTimeoutMs,
        turnClaimStallMs: dependencies.turnClaimStallMs,
        summarizeContextForCompaction:
          dependencies.summarizeContextForCompaction ?? summarizeForCompaction,
        documentServices:
          dependencies.documentServices ??
          createDocumentServices(common.settings, {}, { memory: speakerMemory }),
      };
    })();
    return await servicesPromise;
  };
  return {
    ...createTurnActivitiesFromServices(services),
    ...createControlActivitiesFromServices(
      services,
      async () => (await services()).documentServices,
    ),
  };
}

const defaultControlActivities = createControlActivities();
const defaultTurnActivities = createTurnActivities();

export const runAgentTurn = defaultTurnActivities.runAgentTurn;
export const reconcileVideoGenerationOperation =
  defaultTurnActivities.reconcileVideoGenerationOperation;
export const reconcileSessionTitleOperation = defaultTurnActivities.reconcileSessionTitleOperation;
export const indexDocument = defaultControlActivities.indexDocument;
export const indexKnowledge = defaultControlActivities.indexKnowledge;
export const failSessionAttempt = defaultControlActivities.failSessionAttempt;
export const settleSessionInterruptions = defaultControlActivities.settleSessionInterruptions;
export const persistSessionAttemptQuiescence =
  defaultControlActivities.persistSessionAttemptQuiescence;
export const reconcileSessionAttemptQuiescence =
  defaultControlActivities.reconcileSessionAttemptQuiescence;
export const reconcileSettledSessionAttempt =
  defaultControlActivities.reconcileSettledSessionAttempt;
export const recoverDispatch = defaultControlActivities.recoverDispatch;
export const recoverEscapedMcpTimeout = defaultControlActivities.recoverEscapedMcpTimeout;
export const peekSessionWork = defaultControlActivities.peekSessionWork;
export const settleSessionInputWait = defaultControlActivities.settleSessionInputWait;
export const expireSessionHumanInput = defaultControlActivities.expireSessionHumanInput;
export const expireSessionInteractionIntervention =
  defaultControlActivities.expireSessionInteractionIntervention;
export const expireScheduledRunHumanWait = defaultControlActivities.expireScheduledRunHumanWait;
export const markSessionIdle = defaultControlActivities.markSessionIdle;
export const dispatchScheduledTaskRun = defaultControlActivities.dispatchScheduledTaskRun;
export const reserveScheduledTaskStartSlot = defaultControlActivities.reserveScheduledTaskStartSlot;
export const recordScheduledTaskDispatchFailure =
  defaultControlActivities.recordScheduledTaskDispatchFailure;
export const enqueueGoalRetryWake = defaultControlActivities.enqueueGoalRetryWake;
export const maybeContinueGoal = defaultControlActivities.maybeContinueGoal;
export const getCodexCapacityWait = defaultControlActivities.getCodexCapacityWait;
export const reconcileCodexCapacityWait = defaultControlActivities.reconcileCodexCapacityWait;
export const prepareSandboxLeaseSweep = defaultControlActivities.prepareSandboxLeaseSweep;
export const listDueBrowserCheckpoints = defaultControlActivities.listDueBrowserCheckpoints;
export const checkpointBrowserBeforeDeadline =
  defaultControlActivities.checkpointBrowserBeforeDeadline;
export const renewBackgroundCommandCredentials =
  defaultControlActivities.renewBackgroundCommandCredentials;
export const drainSandboxLease = defaultControlActivities.drainSandboxLease;
export const listIdleSandboxCheckpoints = defaultControlActivities.listIdleSandboxCheckpoints;
export const checkpointIdleSandboxLease = defaultControlActivities.checkpointIdleSandboxLease;
export const maintainSandboxLeaseSweep = defaultControlActivities.maintainSandboxLeaseSweep;
export const reapSandboxLeases = defaultControlActivities.reapSandboxLeases;
export const reapExpiredFileUploads = defaultControlActivities.reapExpiredFileUploads;
export const deleteTransientObjects = defaultControlActivities.deleteTransientObjects;
export const readKnowledgeFile = defaultControlActivities.readKnowledgeFile;
export const advanceAccountDeletion = defaultControlActivities.advanceAccountDeletion;
export const maintainSessionStorage = defaultControlActivities.maintainSessionStorage;
export const archiveIdleSessions = defaultControlActivities.archiveIdleSessions;
export const storeCodeCallAnswers = defaultControlActivities.storeCodeCallAnswers;
export const storeTechnicalEvents = defaultControlActivities.storeTechnicalEvents;
export const storeOldModelHistory = defaultControlActivities.storeOldModelHistory;
export const storeOldToolCalls = defaultControlActivities.storeOldToolCalls;
export const storeOldCommandOutput = defaultControlActivities.storeOldCommandOutput;
export const stopArchivedSessionWork = defaultControlActivities.stopArchivedSessionWork;
export const storeArchivedSession = defaultControlActivities.storeArchivedSession;
export const restoreArchivedSessions = defaultControlActivities.restoreArchivedSessions;
export const recoverVideoGenerationWorkflows =
  defaultControlActivities.recoverVideoGenerationWorkflows;
export const recoverSessionTitleWorkflows = defaultControlActivities.recoverSessionTitleWorkflows;
export const transcribeRecordingVersion = defaultControlActivities.transcribeRecordingVersion;
export const scanRecordingSpeakers = defaultControlActivities.scanRecordingSpeakers;
export const failRecordingTranscript = defaultControlActivities.failRecordingTranscript;
export const summarizeImportedRecording = defaultControlActivities.summarizeImportedRecording;
export const archiveDeletedMeetingSummaries =
  defaultControlActivities.archiveDeletedMeetingSummaries;
export const deleteRecordingMedia = defaultControlActivities.deleteRecordingMedia;
export const expireDictation = defaultControlActivities.expireDictation;
export const recoverRecordingWorkflows = defaultControlActivities.recoverRecordingWorkflows;
export const applyRecordingRetention = defaultControlActivities.applyRecordingRetention;
export const createBrowserRecordingFromBundle =
  defaultControlActivities.createBrowserRecordingFromBundle;
export const encodeBrowserRecordingVideo = defaultControlActivities.encodeBrowserRecordingVideo;
export const failBrowserRecording = defaultControlActivities.failBrowserRecording;
export const maintainRetainedScreenshots = defaultControlActivities.maintainRetainedScreenshots;
export const maintainBrowserStateArtifacts = defaultControlActivities.maintainBrowserStateArtifacts;
export const reconcileRecentModelCallFacts = defaultControlActivities.reconcileRecentModelCallFacts;
export const recordRecentTurnTimingProfiles =
  defaultControlActivities.recordRecentTurnTimingProfiles;
export const sweepUnusedNangoConnections = defaultControlActivities.sweepUnusedNangoConnections;
export const settleEndedRigVerifications = defaultControlActivities.settleEndedRigVerifications;
export const beginOrgAgentPublishMove = defaultControlActivities.beginOrgAgentPublishMove;
export const moveOrgAgentChatsBatch = defaultControlActivities.moveOrgAgentChatsBatch;
export const finishOrgAgentPublishMove = defaultControlActivities.finishOrgAgentPublishMove;
export const maintainSiteAuthConnections = defaultControlActivities.maintainSiteAuthConnections;
export const dispatchSessionWorkflowWakes = defaultControlActivities.dispatchSessionWorkflowWakes;
export const maintainSessionWorkflowWakes = defaultControlActivities.maintainSessionWorkflowWakes;
export const verifyRigChange = defaultControlActivities.verifyRigChange;
export const verifyRigVersion = defaultControlActivities.verifyRigVersion;
