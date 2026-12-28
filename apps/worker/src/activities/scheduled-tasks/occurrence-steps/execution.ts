import { type Settings, resolveSessionFirstPartyMcpTools } from "@opengeni/config";
import {
  type SandboxBackend,
  type ScheduledTask,
  type Session,
  type ToolRef,
  type Workspace,
  resolveWorkspaceCodexCompactionDefault,
  resolveWorkspaceDefaultExecutionTarget,
} from "@opengeni/contracts";
import {
  WORKSPACE_DEFAULT_PERSONAL_MACHINE_SCHEDULE_MESSAGE,
  resolveSessionToolPolicy,
} from "@opengeni/core";
import {
  type Database,
  getEnrollment,
  getNestedAgentDepthDeploymentPolicy,
  getSandbox,
  type getScheduledTargetSessionExecution,
  isCodexBilledModel,
  listInstalledApiIntegrationServerIdsForDelegations,
  requireWorkspace,
} from "@opengeni/db";
import { personalMachineScheduleOwner } from "../personal-machine";
import type { RefuseAdmission } from "./admission-contract";
import type { OccurrenceConnections } from "./connections";

export type OccurrenceExecution = Extract<
  Awaited<ReturnType<typeof resolveOccurrenceExecution>>,
  { exit: null }
>;

/** Where a new chat runs and under which nesting policy, or how the chat this schedule continues runs. */
export async function resolveOccurrenceExecution({
  db,
  task,
  taskAuthoritySubjectId,
  refuseAdmission,
  targetSessionExecutionBase,
  settings,
  model,
  sandboxBackend,
  sandboxOs,
  generatedTarget,
  connectionSettings,
  connectionTarget,
  toolWorkspaceSettings,
  connectionTools,
  taskPersonalConnectionDelegations,
}: {
  db: Database;
  task: ScheduledTask;
  taskAuthoritySubjectId: string | null;
  refuseAdmission: RefuseAdmission;
  targetSessionExecutionBase: Awaited<ReturnType<typeof getScheduledTargetSessionExecution>>;
  settings: Settings;
  model: string;
  sandboxBackend: SandboxBackend;
  sandboxOs: "linux" | "macos" | "windows";
  generatedTarget: boolean;
  connectionSettings: Settings;
  connectionTarget: Session | null;
  toolWorkspaceSettings: Workspace["settings"];
  connectionTools: ToolRef[];
  taskPersonalConnectionDelegations: OccurrenceConnections["taskPersonalConnectionDelegations"];
}) {
  let acceptedPersonalMachine = false;
  let resolvedMachineTarget = task.agentConfig.machineTarget ?? null;
  if (generatedTarget && task.agentConfig.executionTarget === "workspace_default") {
    const workspace = await requireWorkspace(db, task.workspaceId);
    let target;
    try {
      target = resolveWorkspaceDefaultExecutionTarget(workspace.settings);
    } catch {
      return {
        exit: await refuseAdmission(
          "machine_target_unavailable",
          false,
          "workspace default machine setting is invalid",
        ),
      };
    }
    if (
      target?.kind === "managed" &&
      (settings.sandboxBackend === "none" || settings.sandboxBackend === "selfhosted")
    ) {
      return {
        exit: await refuseAdmission(
          "machine_target_unavailable",
          false,
          "Managed sandbox is not available in this deployment",
        ),
      };
    }
    resolvedMachineTarget =
      target?.kind === "machine" ? { targetSandboxId: target.targetSandboxId } : null;
  }
  if (generatedTarget && resolvedMachineTarget) {
    if (
      task.agentConfig.executionTarget === "workspace_default" &&
      (!settings.sandboxOwnershipEnabled || !settings.sandboxSelfhostedEnabled)
    ) {
      return {
        exit: await refuseAdmission(
          "machine_target_unavailable",
          false,
          "Connected Machines are not enabled in this deployment",
        ),
      };
    }
    const access = {
      accountId: task.accountId,
      workspaceId: task.workspaceId,
      subjectId: taskAuthoritySubjectId ?? task.createdBy.subjectId,
    };
    const machine = await getSandbox(db, access, resolvedMachineTarget.targetSandboxId);
    if (machine?.scope === "user" && task.agentConfig.executionTarget === "workspace_default") {
      // Following a default never counts as consent to run unattended on a
      // personal machine; the automation has to choose it.
      return {
        exit: await refuseAdmission(
          "machine_target_unavailable",
          false,
          WORKSPACE_DEFAULT_PERSONAL_MACHINE_SCHEDULE_MESSAGE,
        ),
      };
    }
    // A personal machine runs only its owner's schedules, Only me or shared:
    // a schedule runs as its owner. The scoped lookup returns a personal
    // machine to its owner alone, and every attempt re-proves the owner's
    // membership, workspace access and grant in the database before the
    // machine is used.
    if (
      !machine ||
      machine.kind !== "selfhosted" ||
      !machine.enrollmentId ||
      (machine.scope === "user" && !personalMachineScheduleOwner(task, access.subjectId))
    ) {
      return {
        exit: await refuseAdmission(
          "machine_target_unavailable",
          false,
          "scheduled Connected Machine target is unavailable",
        ),
      };
    }
    const enrollment = await getEnrollment(db, access, machine.enrollmentId);
    if (!enrollment) {
      return {
        exit: await refuseAdmission(
          "machine_target_unavailable",
          false,
          "scheduled Connected Machine enrollment is gone",
        ),
      };
    }
    if (enrollment.status !== "active") {
      // A paused/suspended enrollment can be re-activated; skip this
      // occurrence rather than failing the schedule.
      return {
        exit: await refuseAdmission(
          "machine_enrollment_inactive",
          true,
          `scheduled Connected Machine enrollment is ${enrollment.status}`,
        ),
      };
    }
    sandboxBackend = "selfhosted";
    sandboxOs = enrollment.os;
    acceptedPersonalMachine = machine.scope === "user";
  } else if (generatedTarget && sandboxBackend === "selfhosted") {
    return {
      exit: await refuseAdmission(
        "machine_target_unavailable",
        false,
        "self-hosted scheduled task has no Connected Machine target",
      ),
    };
  }
  const generatedSessionDepthPolicy = generatedTarget
    ? await (async () => {
        const workspace = await requireWorkspace(db, task.workspaceId);
        const deployment = await getNestedAgentDepthDeploymentPolicy(db);
        const taskOverride = task.agentConfig.maxNestedAgentDepth ?? null;
        const workspaceOverride =
          typeof workspace.settings.maxNestedAgentDepth === "number"
            ? workspace.settings.maxNestedAgentDepth
            : null;
        return taskOverride !== null
          ? {
              effectiveMaxNestedAgentDepth: taskOverride,
              nestedAgentDepthPolicySource: "session" as const,
              codexCompactionMode: isCodexBilledModel(model)
                ? resolveWorkspaceCodexCompactionDefault(workspace.settings)
                : ("portable" as const),
            }
          : workspaceOverride !== null
            ? {
                effectiveMaxNestedAgentDepth: workspaceOverride,
                nestedAgentDepthPolicySource: "workspace" as const,
                codexCompactionMode: isCodexBilledModel(model)
                  ? resolveWorkspaceCodexCompactionDefault(workspace.settings)
                  : ("portable" as const),
              }
            : {
                effectiveMaxNestedAgentDepth: deployment.maxNestedAgentDepth,
                nestedAgentDepthPolicySource: deployment.policySource,
                codexCompactionMode: isCodexBilledModel(model)
                  ? resolveWorkspaceCodexCompactionDefault(workspace.settings)
                  : ("portable" as const),
              };
      })()
    : null;
  const targetSessionExecution = targetSessionExecutionBase
    ? await (async () => {
        const apiIntegrationServerIds = await listInstalledApiIntegrationServerIdsForDelegations(
          db,
          task.workspaceId,
          taskPersonalConnectionDelegations,
        );
        const availableMcpServerIds = new Set([
          ...connectionSettings.mcpServers.map((server) => server.id),
          ...apiIntegrationServerIds,
        ]);
        for (const id of targetSessionExecutionBase.mcpServerIds) {
          availableMcpServerIds.add(id);
        }
        const effective = resolveSessionToolPolicy({
          toolPolicy: targetSessionExecutionBase.toolPolicy,
          sessionTools: targetSessionExecutionBase.tools,
          availableMcpServerIds,
          defaultMcpServerIds: [
            ...connectionTools.map((tool) => tool.id),
            ...apiIntegrationServerIds,
          ],
        });
        return {
          ...targetSessionExecutionBase,
          effectiveFirstPartyMcpTools: resolveSessionFirstPartyMcpTools(
            settings,
            {
              ...targetSessionExecutionBase,
              ...(connectionTarget ? { agent: connectionTarget.agent } : {}),
            },
            toolWorkspaceSettings,
          ),
          effectiveMcpServerIds: [
            ...new Set(
              effective.toolRefs.flatMap((tool) => (tool.kind === "mcp" ? [tool.id] : [])),
            ),
          ].sort(),
        };
      })()
    : null;
  return {
    exit: null,
    acceptedPersonalMachine,
    resolvedMachineTarget,
    generatedSessionDepthPolicy,
    targetSessionExecution,
    sandboxBackend,
    sandboxOs,
  };
}
