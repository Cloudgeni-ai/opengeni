import { createKnowledgeIndexingActivities } from "./activities/knowledge-indexing";
import { createKnowledgeFileReadActivities } from "./activities/knowledge-file-read";
import { createAccountDeletionActivities } from "./activities/account-deletion";
import { createSharedActivityServices } from "./activity-services";
import { createCodexCapacityActivities } from "./activities/codex-capacity";
import { createBrowserStateArtifactMaintenanceActivities } from "./activities/browser-state-artifact-reaper";
import { createBrowserDeadlineCheckpointActivities } from "./activities/browser-deadline-checkpoint";
import { createBackgroundCommandCredentialActivities } from "./activities/background-command-credentials";
import { createDocumentActivities } from "./activities/documents";
import { createFileUploadReaperActivities } from "./activities/file-upload-reaper";
import { createRecordingActivities } from "./activities/recordings/activities";
import { createBrowserRecordingActivities } from "./activities/browser-recordings";
import { createGoalActivities } from "./activities/goals";
import { createModelCallFactReconcilerActivities } from "./activities/model-call-fact-reconciler";
import { createNangoConnectionSweepActivities } from "./activities/nango-connection-sweep";
import { createOrgAgentPublishMoveActivities } from "./activities/org-agent-publish-move";
import { createRetainedScreenshotMaintenanceActivities } from "./activities/retained-screenshot-reaper";
import { createRigVerificationActivities } from "./activities/rig-verification/activities";
import { createRigVerificationSettlementActivities } from "./activities/rig-verification/settle-ended";
import { createSandboxLeaseActivities } from "./activities/sandbox-lease";
import { createScheduledTaskActivities } from "./activities/scheduled-tasks/activities";
import { createSiteAuthMaintenanceActivities } from "./activities/site-auth-maintenance";
import { createSessionStateActivities } from "./activities/session-state";
import { createCodeCallAnswerActivities } from "./activities/code-call-answers";
import { createOldModelHistoryActivities } from "./activities/old-model-history";
import { createOldCommandOutputActivities } from "./activities/old-command-output";
import { createOldToolCallActivities } from "./activities/old-tool-calls";
import { createTechnicalEventActivities } from "./activities/technical-events";
import { createSessionArchiveActivities } from "./activities/session-archive";
import { createSessionStorageActivities } from "./activities/session-storage";
import { createTurnTimingProfileActivities } from "./activities/turn-timing-profiles";
import type { ActivityDependencies, ControlActivityServices } from "./activities/types";
import { startOnce } from "./start-once";
import { createWorkflowWakeActivities } from "./activities/workflow-wake";

function createControlActivityServices(
  dependencies: ActivityDependencies,
): () => Promise<ControlActivityServices> {
  const shared = createSharedActivityServices(dependencies);
  return shared;
}

export function createControlActivitiesFromServices(
  services: () => Promise<ControlActivityServices>,
  resolveDocumentServices?: () => Promise<import("@opengeni/documents").DocumentServices>,
) {
  return {
    ...createAccountDeletionActivities(services),
    ...createDocumentActivities(services, resolveDocumentServices),
    ...createKnowledgeIndexingActivities(services, resolveDocumentServices),
    ...createKnowledgeFileReadActivities(services, resolveDocumentServices),
    ...createSessionStateActivities(services),
    ...createSessionStorageActivities(services),
    ...createSessionArchiveActivities(services),
    ...createCodeCallAnswerActivities(services),
    ...createTechnicalEventActivities(services),
    ...createOldModelHistoryActivities(services),
    ...createOldToolCallActivities(services),
    ...createOldCommandOutputActivities(services),
    ...createScheduledTaskActivities(services),
    ...createSiteAuthMaintenanceActivities(services),
    ...createGoalActivities(services),
    ...createCodexCapacityActivities(services),
    ...createRigVerificationActivities(services),
    ...createRigVerificationSettlementActivities(services),
    ...createBrowserStateArtifactMaintenanceActivities(services),
    ...createBrowserDeadlineCheckpointActivities(services),
    ...createBackgroundCommandCredentialActivities(services),
    ...createFileUploadReaperActivities(services),
    ...createRecordingActivities(services),
    ...createBrowserRecordingActivities(services),
    ...createModelCallFactReconcilerActivities(services),
    ...createTurnTimingProfileActivities(services),
    ...createNangoConnectionSweepActivities(services),
    ...createRetainedScreenshotMaintenanceActivities(services),
    ...createWorkflowWakeActivities(services),
    ...createSandboxLeaseActivities(services),
    ...createOrgAgentPublishMoveActivities(services),
  };
}

export function createControlActivities(dependencies: ActivityDependencies = {}) {
  const services = createControlActivityServices(dependencies);
  const resolveDocumentServices = startOnce(
    async (): Promise<import("@opengeni/documents").DocumentServices> => {
      if (dependencies.documentServices) return dependencies.documentServices;
      const [{ createDocumentServices }, { speakerMemory }] = await Promise.all([
        import("@opengeni/documents"),
        import("./activities/recording-memory"),
      ]);
      return createDocumentServices((await services()).settings, {}, { memory: speakerMemory });
    },
  );
  return createControlActivitiesFromServices(services, resolveDocumentServices);
}
