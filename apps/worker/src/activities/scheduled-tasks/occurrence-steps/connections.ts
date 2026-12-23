import type { Settings } from "@opengeni/config";
import {
  type McpConnectionAccountSelection,
  type ScheduledTask,
  type ScheduledTaskDegradedAccount,
  type ToolRef,
  mergeResourceRefs,
} from "@opengeni/contracts";
import { PERSONAL_GITHUB_CONNECTION_SURFACE_ID } from "@opengeni/contracts/personal-github";
import {
  ConnectionAccountSelectionError,
  PersonalGitHubAccountUnavailableError,
  freezeConnectionAccounts,
  scheduledConnectionTools,
  settingsWithEnabledCapabilityMcpServers,
  settingsWithSessionMcpServerMetadata,
} from "@opengeni/core";
import {
  type Database,
  type getScheduledTargetSessionExecution,
  recordScheduledTaskAdmissionFailure,
  requireSession,
  requireWorkspace,
} from "@opengeni/db";
import type { DispatchScheduledTaskRunInput, DispatchScheduledTaskRunResult } from "../../types";
import { scheduledAdmissionRefusalResult } from "../dispatch-outcomes";
import { scheduledPinKey, scheduledStalePins } from "../pins";
import type { AdmissionClock } from "./admission-contract";

export type OccurrenceConnections = Extract<
  Awaited<ReturnType<typeof resolveOccurrenceConnections>>,
  { exit: null }
>;

/** The connector accounts this occurrence uses, leaving out a pinned account that stopped working unless the schedule requires it. */
export async function resolveOccurrenceConnections({
  input,
  db,
  stableProducerKey,
  task,
  clock,
  taskAuthoritySubjectId,
  followAcceptedDelivery,
  heldForListedCause,
  acceptedTargetSessionId,
  targetSessionExecutionBase,
  settings,
  taskTools,
}: {
  input: DispatchScheduledTaskRunInput;
  db: Database;
  stableProducerKey: string;
  task: ScheduledTask;
  clock: AdmissionClock;
  taskAuthoritySubjectId: string | null;
  followAcceptedDelivery: () => Promise<DispatchScheduledTaskRunResult>;
  heldForListedCause: (reason: string) => Promise<boolean>;
  acceptedTargetSessionId: string | null;
  targetSessionExecutionBase: Awaited<ReturnType<typeof getScheduledTargetSessionExecution>>;
  settings: Settings;
  taskTools: ToolRef[];
}) {
  // A fresh occurrence resolves the immutable owner's current accounts.
  // Retry/recovery above uses the already accepted occurrence snapshot.
  const connectionSettings = await settingsWithEnabledCapabilityMcpServers(
    db,
    task.workspaceId,
    settings,
    taskAuthoritySubjectId ? { subjectId: taskAuthoritySubjectId } : {},
  );
  const connectionTarget =
    acceptedTargetSessionId && targetSessionExecutionBase
      ? await requireSession(db, task.workspaceId, acceptedTargetSessionId)
      : null;
  const toolWorkspaceSettings = (await requireWorkspace(db, task.workspaceId)).settings;
  let connectionTools = await scheduledConnectionTools(
    db,
    task.workspaceId,
    connectionSettings,
    connectionTarget,
    taskTools,
    taskAuthoritySubjectId ?? undefined,
  );
  // Connector accounts resolve live at each fresh occurrence: every
  // connector uses the owner's current accounts. Only an account a person
  // pinned on a schedule that starts its own session narrows its
  // connector. An existing-chat schedule never pins; that chat supplies
  // its connectors and the owner's current accounts.
  let runPins: McpConnectionAccountSelection[] =
    task.runMode === "existing_session" ? [] : [...(task.agentConfig.pinnedAccounts ?? [])];
  const resolveTaskConnections = () =>
    freezeConnectionAccounts({
      db,
      accountId: task.accountId,
      workspaceId: task.workspaceId,
      settings: connectionTarget
        ? settingsWithSessionMcpServerMetadata(connectionSettings, connectionTarget.mcpServers)
        : connectionSettings,
      tools: connectionTools,
      resources: mergeResourceRefs(connectionTarget?.resources ?? [], task.agentConfig.resources),
      source: taskAuthoritySubjectId
        ? { kind: "subject", subjectId: taskAuthoritySubjectId, accountId: task.accountId }
        : { kind: "none" },
      authoritySelections: runPins,
    }).catch((error: unknown) => {
      if (error instanceof ConnectionAccountSelectionError) return error;
      // Only a person can make their GitHub account usable again, so retrying
      // the occurrence cannot help.
      if (error instanceof PersonalGitHubAccountUnavailableError) {
        return new ConnectionAccountSelectionError(error.message, {
          version: 1,
          reason: "selected_account_unavailable",
          accounts: [
            {
              serverId: PERSONAL_GITHUB_CONNECTION_SURFACE_ID,
              connectionId: null,
              reason: error.reason,
            },
          ],
        });
      }
      throw error;
    });
  let taskConnections = await resolveTaskConnections();
  // A pinned account that can no longer be used is never replaced by
  // another account. Unless the schedule requires its pinned accounts,
  // the occurrence goes ahead without that connector and records what it
  // ran without, so its owner can be told; a connector keeps any of its
  // pins that still work.
  const degradedAccounts: ScheduledTaskDegradedAccount[] = [];
  while (
    taskConnections instanceof ConnectionAccountSelectionError &&
    task.agentConfig.pinnedAccountsRequired !== true
  ) {
    const failure: ConnectionAccountSelectionError = taskConnections;
    const stale = scheduledStalePins(runPins, failure);
    // A personal repository pin is bound to the schedule's repository
    // resources; there is no connector to leave out, so it cannot degrade.
    if (
      stale.length === 0 ||
      stale.some((pin) => pin.serverId === PERSONAL_GITHUB_CONNECTION_SURFACE_ID)
    ) {
      break;
    }
    degradedAccounts.push(...stale);
    const staleKeys = new Set(stale.map(scheduledPinKey));
    const staleServerIds = new Set(stale.map((pin) => pin.serverId));
    runPins = runPins.filter((pin) => !staleKeys.has(scheduledPinKey(pin)));
    const droppedServerIds = new Set(
      [...staleServerIds].filter((serverId) => !runPins.some((pin) => pin.serverId === serverId)),
    );
    connectionTools = connectionTools.filter(
      (tool) => !(tool.kind === "mcp" && droppedServerIds.has(tool.id)),
    );
    taskTools = taskTools.filter((tool) => !(tool.kind === "mcp" && droppedServerIds.has(tool.id)));
    taskConnections = await resolveTaskConnections();
  }
  if (taskConnections instanceof ConnectionAccountSelectionError) {
    if (await heldForListedCause("connection_account_unavailable")) {
      return { exit: { action: "blocked" as const, reason: "scheduled_run_terminal" as const } };
    }
    const receipt = await recordScheduledTaskAdmissionFailure(db, {
      ...clock,
      workspaceId: task.workspaceId,
      taskId: task.id,
      taskAuthorityRevision: task.authorityRevision,
      taskExecutionDigest: task.executionDigest,
      triggerType: input.triggerType,
      producerKey: stableProducerKey,
      diagnostic: taskConnections.diagnostic,
    });
    if (!receipt.admissionDiagnostic) {
      // A concurrent delivery accepted this producer first. Follow the
      // existing exact-receipt recovery path, never replace its outcome.
      return { exit: await followAcceptedDelivery() };
    }
    return { exit: scheduledAdmissionRefusalResult(receipt) };
  }
  const {
    personalConnectionDelegations: taskPersonalConnectionDelegations,
    mcpAccountBindings: taskMcpAccountBindings,
    connectionAccountIntent: taskConnectionAccountIntent,
  } = taskConnections;
  return {
    exit: null,
    connectionSettings,
    connectionTarget,
    toolWorkspaceSettings,
    connectionTools,
    degradedAccounts,
    taskPersonalConnectionDelegations,
    taskMcpAccountBindings,
    taskConnectionAccountIntent,
    taskTools,
  };
}
