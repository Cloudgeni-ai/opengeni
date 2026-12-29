import {
  McpPersonalConnectionDelegations,
  PersonalResourceAttachmentSummary,
  TimelineAnnotations,
  type LatencyMode,
  type McpPersonalConnectionDelegation,
  type ReasoningEffort,
  type ResourceRef,
  type SandboxBackend,
  type SandboxOs,
  type SessionTurn,
  type SessionTurnSource,
  type SessionTurnStatus,
  type ToolRef,
} from "@opengeni/contracts";
import { fromPostgresLosslessText } from "./lossless-json";
import {
  SANDBOX_CAPACITY_WAIT_METADATA_KEY,
  SUBSCRIPTION_CAPACITY_RELEASE_METADATA_KEY,
} from "./capacity-release-line";
import type * as schema from "./schema";
import { initiatorFromStorage } from "./turn-initiator";

export function parsedPersonalConnectionDelegations(
  value: unknown,
  context: string,
): McpPersonalConnectionDelegation[] {
  const parsed = McpPersonalConnectionDelegations.safeParse(value);
  if (!parsed.success) {
    throw new Error(`Invalid personal MCP delegation snapshot at ${context}`);
  }
  return parsed.data.map((delegation) => ({ ...delegation }));
}

/** The public projection of one `session_turns` row. */
export function mapSessionTurn(row: typeof schema.sessionTurns.$inferSelect): SessionTurn {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    sessionId: row.sessionId,
    triggerEventId: row.triggerEventId,
    temporalWorkflowId: row.temporalWorkflowId,
    status: row.status as SessionTurnStatus,
    source: row.source as SessionTurnSource,
    position: row.position,
    prompt: fromPostgresLosslessText(row.prompt, row.promptCodecVersion),
    annotations: TimelineAnnotations.parse(row.annotations),
    resources: row.resources as ResourceRef[],
    tools: row.tools as ToolRef[],
    toolsProvided: row.toolsProvided,
    model: row.model,
    reasoningEffort: row.reasoningEffort as ReasoningEffort,
    latencyMode: (row.latencyMode as LatencyMode | null | undefined) ?? "standard",
    sandboxBackend: row.sandboxBackend as SandboxBackend,
    sandboxOs: (row.sandboxOs as SandboxOs | null) ?? null,
    metadata: row.metadata,
    version: row.version,
    executionGeneration: row.executionGeneration,
    activeAttemptId: row.activeAttemptId,
    lineage: row.lineage,
    initiator: initiatorFromStorage(
      row.initiatorKind,
      row.initiatorSubjectId,
      row.initiatorContext ?? {},
    ),
    initiatorContext: row.initiatorContext ?? {},
    personalConnections: parsedPersonalConnectionDelegations(
      row.personalConnectionDelegations,
      `session_turns:${row.workspaceId}:${row.sessionId}:${row.id}`,
    ).map(({ serverId, providerDomain }) => ({ serverId, providerDomain })),
    personalResources: row.personalResourceAttachmentSummary
      ? PersonalResourceAttachmentSummary.parse(row.personalResourceAttachmentSummary)
      : null,
    cancelledBy: row.cancelledBy,
    cancelReason: row.cancelReason,
    startedAt: row.startedAt ? row.startedAt.toISOString() : null,
    finishedAt: row.finishedAt ? row.finishedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** Turn metadata only the server reads: a place in a capacity release line
 *  carries a deployment-wide ticket number. */
const SERVER_ONLY_TURN_METADATA_KEYS = [
  SANDBOX_CAPACITY_WAIT_METADATA_KEY,
  SUBSCRIPTION_CAPACITY_RELEASE_METADATA_KEY,
];

/** A turn as API callers read it: `mapSessionTurn` without server-only metadata. */
export function publicSessionTurn<T extends SessionTurn>(turn: T): T {
  const metadata = turn.metadata as Record<string, unknown> | null | undefined;
  if (!metadata || !SERVER_ONLY_TURN_METADATA_KEYS.some((key) => key in metadata)) return turn;
  const visible = { ...metadata };
  for (const key of SERVER_ONLY_TURN_METADATA_KEYS) delete visible[key];
  return { ...turn, metadata: visible };
}
