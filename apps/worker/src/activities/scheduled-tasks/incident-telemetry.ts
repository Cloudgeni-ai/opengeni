import type { ScheduledTaskRunAcceptedExecution } from "@opengeni/contracts";
import { type Database, requireSession } from "@opengeni/db";
import { resolveIncidentTelemetryResponderMetadata } from "../incident-telemetry-authority";
import {
  INCIDENT_TELEMETRY_AUTHORITY_FENCE_LINEAGE_KEY,
  type IncidentTelemetryPreflightBlockReason,
  evaluateIncidentTelemetryPreflight,
  incidentTelemetryAuthorityFence,
} from "../incident-telemetry-preflight";
import type { ControlActivityServices } from "../types";

export class IncidentTelemetryPreflightBlockedError extends Error {
  constructor(readonly reason: IncidentTelemetryPreflightBlockReason) {
    super(reason);
    this.name = "IncidentTelemetryPreflightBlockedError";
  }
}

export async function prepareIncidentTelemetrySource(input: {
  tx: Database;
  settings: ControlActivityServices["settings"];
  taskId: string;
  workspaceId: string;
  sessionId: string;
  alertOccurrenceLabels: Readonly<Record<string, string>> | null;
  acceptedExecution: ScheduledTaskRunAcceptedExecution;
}) {
  const session = await requireSession(input.tx, input.workspaceId, input.sessionId);
  const { task, personalConnectionDelegations } = input.acceptedExecution;
  const responder = await resolveIncidentTelemetryResponderMetadata({
    db: input.tx,
    settings: input.settings,
    task,
    session,
    personalConnectionDelegations,
    personalResourceAuthoritySubjectId:
      input.acceptedExecution.personalResourceAuthoritySubjectId ?? null,
    executionPolicy: input.acceptedExecution.targetSessionExecution
      ? {
          tools: input.acceptedExecution.targetSessionExecution.tools,
          firstPartyMcpTools:
            input.acceptedExecution.targetSessionExecution.effectiveFirstPartyMcpTools ??
            input.acceptedExecution.targetSessionExecution.firstPartyMcpTools,
          firstPartyMcpPermissions:
            input.acceptedExecution.targetSessionExecution.firstPartyMcpPermissions,
          rigId: input.acceptedExecution.targetSessionExecution.rigId,
          rigVersionId: input.acceptedExecution.targetSessionExecution.rigVersionId,
          toolPolicy: input.acceptedExecution.targetSessionExecution.toolPolicy,
          mcpServerIds: input.acceptedExecution.targetSessionExecution.mcpServerIds,
          toolPolicyVersion: input.acceptedExecution.targetSessionExecution.toolPolicyVersion,
        }
      : {
          tools: input.acceptedExecution.resolvedTools,
          firstPartyMcpTools: input.acceptedExecution.resolvedFirstPartyMcpTools,
          firstPartyMcpPermissions: input.acceptedExecution.resolvedFirstPartyMcpPermissions,
          rigId: input.acceptedExecution.resolvedRig?.id ?? null,
          rigVersionId: input.acceptedExecution.resolvedRig?.versionId ?? null,
          toolPolicy: session.toolPolicy,
          mcpServerIds: [],
          toolPolicyVersion: session.toolPolicyVersion,
        },
  });
  const preflight = evaluateIncidentTelemetryPreflight({
    agentConfig: task.agentConfig,
    incidentTriggered: input.alertOccurrenceLabels !== null,
    alertOccurrenceLabels: input.alertOccurrenceLabels,
    responder,
  });
  if (preflight.action === "blocked") {
    throw new IncidentTelemetryPreflightBlockedError(preflight.reason);
  }
  const fence = incidentTelemetryAuthorityFence({
    task,
    responder,
    alertOccurrenceLabels: input.alertOccurrenceLabels,
  });
  if (!fence) {
    throw new IncidentTelemetryPreflightBlockedError("incident_preflight_metadata_missing");
  }
  return {
    lineage: {
      [INCIDENT_TELEMETRY_AUTHORITY_FENCE_LINEAGE_KEY]: fence,
    },
  };
}
