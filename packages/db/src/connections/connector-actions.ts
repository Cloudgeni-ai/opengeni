import {
  type McpConnectionAccountBinding,
  ToolReviewContext,
  type ToolReviewEditedFields,
  type TurnInitiator,
} from "@opengeni/contracts";
import { recordToolApproval } from "@opengeni/observability";
import { and, asc, eq, inArray } from "drizzle-orm";
import * as schema from "../schema";
import { connectorActionFingerprint } from "../connector-action-fingerprint";
import {
  type ResolvedConnectorActionPolicy,
  connectorActionPoliciesForAccountRoutes,
  connectorActionPolicyDecision,
  resolveConnectorActionPolicy,
  withMinimumConnectorDecision,
} from "../connector-action-policy";
import { type Database, retryRlsPersistence, withRlsContext } from "../database";
import { withLosslessContentWriteVersion } from "../lossless-json";
import { lockSessionEventWriteRows } from "../session-control/write-lock";
import { assertWorkspaceAccountPairInScope } from "../slack/bot-lifecycle";

export type ConnectorActionPolicyDecision = schema.ConnectorActionPolicyDecision;

export type ConnectorActionPolicySnapshotEntry = schema.ConnectorActionPolicySnapshotEntry;

export type ConnectorActionAttemptIdentity = {
  accountId: string;
  workspaceId: string;
  sessionId: string;
  turnId: string;
  attemptId: string;
  executionGeneration: number;
  initiator: Pick<TurnInitiator, "kind" | "subjectId">;
};

export type ConnectorActionInvocation = {
  approvalId: string;
  connectionId?: string | null;
  serverId: string;
  toolName: string;
  arguments: unknown;
  reviewContext?: import("@opengeni/contracts").ToolReviewContext;
  /** Recommended decision when no explicit user choice matches. */
  defaultDecision?: "allow" | "ask";
  /** Schema-validated discriminator supplied by the trusted tool adapter. */
  actionName?: string;
  /** Legacy recommendation or capability-authorized mutation ledger mode. */
  approvalMode?: "session_mcp" | "connector_write";
  /**
   * Ask (or block) even when the policy allows: destructive or unrecognised
   * requests (the personal GitHub gateway), or an agent's Can use rule. An
   * explicit Block still blocks; nothing here loosens a decision.
   */
  minimumDecision?: "ask" | "block";
  /** The agent's Can use rule behind `minimumDecision`, recorded on its request. */
  minimumDecisionBy?: import("@opengeni/contracts").ToolReviewAgentRule;
  /**
   * This execution only tells the provider that the person declined the
   * question it asked mid-call (MCP elicitation). It is admitted once, from
   * the rejected round of a request that asked.
   */
  deliversDecline?: true;
  /**
   * This execution carries the person's answer to the question the provider
   * asked in this round (MCP elicitation). Its outcome can be lost between
   * attempts, so it is always recorded and runs once.
   */
  answersInputRound?: number;
};

export type PrepareConnectorActionApprovalResult =
  | { managed: false; decision: "unmanaged" }
  | {
      managed: true;
      decision: ConnectorActionPolicyDecision;
      requestId?: string;
      approvalStatus?: string;
      actionFingerprint: string;
      /** The agent's Can use rule that made it ask or blocked it. */
      agentRule?: import("@opengeni/contracts").ToolReviewAgentRule;
    };

export type BeginConnectorActionExecutionResult =
  | { allowed: true; managed: false }
  | {
      allowed: true;
      managed: true;
      requestId: string;
      actionFingerprint: string;
      /** What a person approved, when the call runs under their approval. */
      reviewed?: import("@opengeni/contracts").ToolReviewContext;
      /** What the person changed before approving: this version runs. */
      approvedEdits?: ToolReviewEditedFields;
    }
  | {
      allowed: false;
      managed: true;
      reason:
        | "approval_required"
        | "blocked"
        | "rejected"
        | "already_executed"
        | "uncertain_retry"
        | "not_executed";
      requestId: string;
      actionFingerprint: string;
      /** With `blocked`, the agent's Can use rule that blocked it. */
      agentRule?: import("@opengeni/contracts").ToolReviewAgentRule;
    };

const CONNECTOR_ACTION_POLICY_SNAPSHOT_MAX = 2048;

const CONNECTOR_ACTION_APPROVAL_ID_MAX = 1024;

const CONNECTOR_ACTION_CONNECTION_ID_MAX = 512;

const CONNECTOR_ACTION_SERVER_ID_MAX = 256;

const CONNECTOR_ACTION_NAME_MAX = 512;

export function boundedConnectorActionText(value: string, label: string, max: number): string {
  const trimmed = value.trim();
  if (trimmed.length === 0 || Buffer.byteLength(trimmed, "utf8") > max) {
    throw new Error(`${label} must be between 1 and ${max} UTF-8 bytes`);
  }
  return trimmed;
}

function connectorActionEvidenceName(
  resolved: Exclude<ResolvedConnectorActionPolicy, { managed: false }>,
): string {
  return resolved.entry?.actionName ?? ("actionName" in resolved ? resolved.actionName : "*");
}

function connectorActionAuditMetadata(
  row: typeof schema.connectorActionRequests.$inferSelect,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    requestId: row.id,
    sessionId: row.sessionId,
    turnId: row.turnId,
    attemptId: row.creationAttemptId,
    creationExecutionGeneration: row.creationExecutionGeneration,
    executionAttemptId: row.executionAttemptId,
    executionAttemptGeneration: row.executionAttemptGeneration,
    approvalId: row.approvalId,
    initiatorKind: row.initiatorKind,
    initiatorSubjectId: row.initiatorSubjectId,
    connectionId: row.connectionId,
    connectionVersion: row.connectionVersion,
    serverId: row.serverId,
    toolName: row.toolName,
    actionName: row.actionName,
    policyId: row.policyId,
    policyVersion: row.policyVersion,
    policySource: row.policySource,
    policyDecision: row.policyDecision,
    actionFingerprint: row.actionFingerprint,
    ...extra,
  };
}

export async function insertConnectorActionAudit(
  db: Database,
  input: {
    row: typeof schema.connectorActionRequests.$inferSelect;
    action: string;
    subjectId: string;
    extra?: Record<string, unknown>;
  },
): Promise<void> {
  await db.insert(schema.auditEvents).values(
    withLosslessContentWriteVersion(
      {
        accountId: input.row.accountId,
        workspaceId: input.row.workspaceId,
        subjectId: input.subjectId,
        action: input.action,
        targetType: "connector_action_request",
        targetId: input.row.id,
        metadata: connectorActionAuditMetadata(input.row, input.extra),
      },
      "metadata",
      "metadataCodecVersion",
    ),
  );
}

function normalizedConnectorActionInvocation(
  identity: ConnectorActionAttemptIdentity,
  invocation: ConnectorActionInvocation,
): {
  approvalId: string;
  connectionId: string | null;
  serverId: string;
  toolName: string;
  policyActionSelector: string;
  arguments: unknown;
  reviewContext?: import("@opengeni/contracts").ToolReviewContext;
  approvalMode: "connector" | "session_mcp" | "connector_write";
  defaultDecision?: "allow" | "ask";
} {
  const approvalId = boundedConnectorActionText(
    invocation.approvalId,
    "connector approval id",
    CONNECTOR_ACTION_APPROVAL_ID_MAX,
  );
  const serverId = boundedConnectorActionText(
    invocation.serverId,
    "connector server id",
    CONNECTOR_ACTION_SERVER_ID_MAX,
  );
  const toolName = boundedConnectorActionText(
    invocation.toolName,
    "connector tool name",
    CONNECTOR_ACTION_NAME_MAX,
  );
  const policyActionSelector =
    invocation.actionName === undefined
      ? toolName
      : boundedConnectorActionText(
          invocation.actionName,
          "connector action name",
          CONNECTOR_ACTION_NAME_MAX,
        );
  const connectionId = invocation.connectionId?.trim()
    ? boundedConnectorActionText(
        invocation.connectionId,
        "connector connection id",
        CONNECTOR_ACTION_CONNECTION_ID_MAX,
      )
    : null;
  const approvalMode = invocation.approvalMode ?? "connector";
  if (
    approvalMode !== "connector" &&
    approvalMode !== "session_mcp" &&
    approvalMode !== "connector_write"
  ) {
    throw new Error("connector approval mode is unsupported");
  }
  if (approvalMode === "session_mcp" && !connectionId?.startsWith("session-mcp:")) {
    throw new Error("session MCP approval is missing its synthetic connection identity");
  }
  return {
    approvalId,
    connectionId,
    serverId,
    toolName,
    policyActionSelector,
    arguments: invocation.arguments,
    ...(invocation.reviewContext
      ? { reviewContext: ToolReviewContext.parse(invocation.reviewContext) }
      : {}),
    approvalMode,
    ...(invocation.defaultDecision !== undefined
      ? { defaultDecision: invocation.defaultDecision }
      : approvalMode === "session_mcp"
        ? { defaultDecision: "ask" as const }
        : approvalMode === "connector_write"
          ? { defaultDecision: "allow" as const }
          : {}),
  };
}

function durableConnectorActionInvocation(
  identity: ConnectorActionAttemptIdentity,
  invocation: ReturnType<typeof normalizedConnectorActionInvocation> & {
    connectionId: string;
  },
  resolved: Exclude<ResolvedConnectorActionPolicy, { managed: false }>,
): {
  approvalId: string;
  connectionId: string;
  serverId: string;
  toolName: string;
  actionName: string;
  actionFingerprint: string;
  reviewArguments: string;
  reviewContext?: import("@opengeni/contracts").ToolReviewContext;
} {
  const actionName = connectorActionEvidenceName(resolved);
  const reviewArguments = JSON.stringify(invocation.arguments) ?? "null";
  const reviewContext = invocation.reviewContext
    ? ToolReviewContext.parse(invocation.reviewContext)
    : undefined;
  if (
    Buffer.byteLength(reviewArguments, "utf8") > 4 * 1024 * 1024 ||
    (reviewContext && Buffer.byteLength(JSON.stringify(reviewContext), "utf8") > 4 * 1024 * 1024)
  ) {
    recordToolApproval("size_rejected");
    throw new Error("Tool review exceeds the supported size. Prepare smaller independent actions.");
  }
  return {
    approvalId: invocation.approvalId,
    connectionId: invocation.connectionId,
    serverId: invocation.serverId,
    toolName: invocation.toolName,
    actionName,
    reviewArguments,
    ...(reviewContext ? { reviewContext } : {}),
    actionFingerprint: connectorActionFingerprint({
      workspaceId: identity.workspaceId,
      connectionId: invocation.connectionId,
      serverId: invocation.serverId,
      toolName: invocation.toolName,
      actionName,
      arguments: invocation.arguments,
    }),
  };
}

async function connectorActionAttemptSnapshot(
  db: Database,
  identity: ConnectorActionAttemptIdentity,
): Promise<ConnectorActionPolicySnapshotEntry[]> {
  const [attempt] = await db
    .select({
      accountId: schema.sessionTurnAttempts.accountId,
      sessionId: schema.sessionTurnAttempts.sessionId,
      turnId: schema.sessionTurnAttempts.turnId,
      executionGeneration: schema.sessionTurnAttempts.executionGeneration,
      state: schema.sessionTurnAttempts.state,
      connectorActionPolicies: schema.sessionTurnAttempts.connectorActionPolicies,
      mcpAccountBindings: schema.sessionTurns.mcpAccountBindings,
    })
    .from(schema.sessionTurnAttempts)
    .innerJoin(
      schema.sessionTurns,
      and(
        eq(schema.sessionTurns.id, schema.sessionTurnAttempts.turnId),
        eq(schema.sessionTurns.workspaceId, schema.sessionTurnAttempts.workspaceId),
      ),
    )
    .where(
      and(
        eq(schema.sessionTurnAttempts.workspaceId, identity.workspaceId),
        eq(schema.sessionTurnAttempts.id, identity.attemptId),
      ),
    )
    .limit(1);
  if (
    !attempt ||
    attempt.accountId !== identity.accountId ||
    attempt.sessionId !== identity.sessionId ||
    attempt.turnId !== identity.turnId ||
    attempt.executionGeneration !== identity.executionGeneration ||
    !["claimed", "running"].includes(attempt.state)
  ) {
    throw new Error(`connector action attempt ownership is unavailable: ${identity.attemptId}`);
  }
  if (attempt.connectorActionPolicies.length > CONNECTOR_ACTION_POLICY_SNAPSHOT_MAX) {
    throw new Error("connector action policy snapshot exceeds the runtime bound");
  }
  return connectorActionPoliciesForAccountRoutes(
    attempt.connectorActionPolicies,
    attempt.mcpAccountBindings,
  );
}

function connectorActionRequestMatches(
  row: typeof schema.connectorActionRequests.$inferSelect,
  input: {
    identity: ConnectorActionAttemptIdentity;
    invocation: ReturnType<typeof durableConnectorActionInvocation>;
    resolved: Exclude<ResolvedConnectorActionPolicy, { managed: false }>;
  },
): boolean {
  const entry = input.resolved.entry;
  return (
    row.accountId === input.identity.accountId &&
    row.workspaceId === input.identity.workspaceId &&
    row.sessionId === input.identity.sessionId &&
    row.turnId === input.identity.turnId &&
    row.creationAttemptId === input.identity.attemptId &&
    row.creationExecutionGeneration === input.identity.executionGeneration &&
    row.approvalId === input.invocation.approvalId &&
    row.initiatorKind === input.identity.initiator.kind &&
    row.initiatorSubjectId === input.identity.initiator.subjectId &&
    row.connectionId === input.invocation.connectionId &&
    row.serverId === input.invocation.serverId &&
    row.toolName === input.invocation.toolName &&
    row.actionName === input.invocation.actionName &&
    row.policyId === (entry?.id ?? null) &&
    row.policyVersion === (entry?.version ?? null) &&
    row.policySource === input.resolved.source &&
    row.policyDecision === connectorActionPolicyDecision(input.resolved) &&
    row.actionFingerprint === input.invocation.actionFingerprint
  );
}

/** The fingerprint of the call the agent wrote, also when a person's version of it was approved. */
const agentCallFingerprint = (row: typeof schema.connectorActionRequests.$inferSelect) =>
  row.callFingerprint ?? row.actionFingerprint;

function connectorActionRequestMatchesLogicalCall(
  row: typeof schema.connectorActionRequests.$inferSelect,
  identity: ConnectorActionAttemptIdentity,
  invocation: ReturnType<typeof normalizedConnectorActionInvocation>,
): boolean {
  if (!invocation.connectionId) return false;
  return (
    row.accountId === identity.accountId &&
    row.workspaceId === identity.workspaceId &&
    row.sessionId === identity.sessionId &&
    row.turnId === identity.turnId &&
    row.approvalId === invocation.approvalId &&
    row.initiatorKind === identity.initiator.kind &&
    row.initiatorSubjectId === identity.initiator.subjectId &&
    row.connectionId === invocation.connectionId &&
    row.serverId === invocation.serverId &&
    row.toolName === invocation.toolName &&
    agentCallFingerprint(row) ===
      connectorActionFingerprint({
        workspaceId: identity.workspaceId,
        connectionId: invocation.connectionId,
        serverId: invocation.serverId,
        toolName: invocation.toolName,
        actionName: row.actionName,
        arguments: invocation.arguments,
      })
  );
}

async function insertConnectorActionRequest(
  db: Database,
  input: {
    identity: ConnectorActionAttemptIdentity;
    invocation: ReturnType<typeof durableConnectorActionInvocation>;
    resolved: Exclude<ResolvedConnectorActionPolicy, { managed: false }>;
    status: "pending" | "blocked" | "executing";
    /** The provider question this first recorded execution answers. */
    inputRound?: number;
  },
): Promise<{
  row: typeof schema.connectorActionRequests.$inferSelect;
  inserted: boolean;
}> {
  const entry = input.resolved.entry;
  const [inserted] = await db
    .insert(schema.connectorActionRequests)
    .values({
      accountId: input.identity.accountId,
      workspaceId: input.identity.workspaceId,
      sessionId: input.identity.sessionId,
      turnId: input.identity.turnId,
      creationAttemptId: input.identity.attemptId,
      creationExecutionGeneration: input.identity.executionGeneration,
      approvalId: input.invocation.approvalId,
      initiatorKind: input.identity.initiator.kind,
      initiatorSubjectId: input.identity.initiator.subjectId,
      connectionId: input.invocation.connectionId!,
      serverId: input.invocation.serverId,
      toolName: input.invocation.toolName,
      actionName: input.invocation.actionName,
      policyId: entry?.id ?? null,
      policyVersion: entry?.version ?? null,
      policySource: input.resolved.source,
      policyDecision: connectorActionPolicyDecision(input.resolved),
      agentRule: input.resolved.source === "default" ? (input.resolved.agentRule ?? null) : null,
      actionFingerprint: input.invocation.actionFingerprint!,
      ...(input.status === "pending"
        ? {
            reviewArguments: input.invocation.reviewArguments,
            reviewContext: input.invocation.reviewContext ?? null,
          }
        : {}),
      status: input.status,
      ...(input.status === "executing"
        ? {
            inputRound: input.inputRound ?? 0,
            executionAttemptId: input.identity.attemptId,
            executionAttemptGeneration: input.identity.executionGeneration,
            executionStartedAt: new Date(),
          }
        : {}),
    })
    .onConflictDoNothing({
      target: [
        schema.connectorActionRequests.workspaceId,
        schema.connectorActionRequests.sessionId,
        schema.connectorActionRequests.turnId,
        schema.connectorActionRequests.approvalId,
      ],
    })
    .returning();
  if (inserted) return { row: inserted, inserted: true };
  const [existing] = await db
    .select()
    .from(schema.connectorActionRequests)
    .where(
      and(
        eq(schema.connectorActionRequests.workspaceId, input.identity.workspaceId),
        eq(schema.connectorActionRequests.sessionId, input.identity.sessionId),
        eq(schema.connectorActionRequests.turnId, input.identity.turnId),
        eq(schema.connectorActionRequests.approvalId, input.invocation.approvalId),
      ),
    )
    .for("update")
    .limit(1);
  if (!existing || !connectorActionRequestMatches(existing, input)) {
    throw new Error("connector action approval id conflicts with different immutable inputs");
  }
  return { row: existing, inserted: false };
}

export type ConnectorActionPolicyWrite = {
  accountId: string;
  workspaceId: string;
  subjectId: string;
  connectionId: string;
  serverId: string;
  toolName: string;
  actionName: string;
  policy: ConnectorActionPolicyDecision;
};

type NormalizedConnectorActionPolicyWrite = ConnectorActionPolicyWrite & {
  subjectId: string;
};

function normalizeConnectorActionPolicyWrite(
  input: ConnectorActionPolicyWrite,
): NormalizedConnectorActionPolicyWrite {
  return {
    ...input,
    subjectId: boundedConnectorActionText(input.subjectId, "policy actor", 1024),
    connectionId: boundedConnectorActionText(
      input.connectionId,
      "connector connection id",
      CONNECTOR_ACTION_CONNECTION_ID_MAX,
    ),
    serverId: boundedConnectorActionText(
      input.serverId,
      "connector server id",
      CONNECTOR_ACTION_SERVER_ID_MAX,
    ),
    toolName: boundedConnectorActionText(
      input.toolName,
      "connector tool name",
      CONNECTOR_ACTION_NAME_MAX,
    ),
    actionName: boundedConnectorActionText(
      input.actionName,
      "connector action name",
      CONNECTOR_ACTION_NAME_MAX,
    ),
  };
}

function connectorActionPolicyScopeKey(input: ConnectorActionPolicyWrite): string {
  return [input.connectionId, input.serverId, input.toolName, input.actionName].join("\0");
}

async function upsertConnectorActionPolicyInTransaction(
  db: Database,
  input: NormalizedConnectorActionPolicyWrite,
): Promise<{
  policy: typeof schema.connectorActionPolicies.$inferSelect;
  changed: boolean;
}> {
  const [existing] = await db
    .select()
    .from(schema.connectorActionPolicies)
    .where(
      and(
        eq(schema.connectorActionPolicies.workspaceId, input.workspaceId),
        eq(schema.connectorActionPolicies.connectionId, input.connectionId),
        eq(schema.connectorActionPolicies.serverId, input.serverId),
        eq(schema.connectorActionPolicies.toolName, input.toolName),
        eq(schema.connectorActionPolicies.actionName, input.actionName),
      ),
    )
    .for("update")
    .limit(1);
  if (existing?.policy === input.policy) return { policy: existing, changed: false };
  const now = new Date();
  const [row] = existing
    ? await db
        .update(schema.connectorActionPolicies)
        .set({
          policy: input.policy,
          version: existing.version + 1,
          updatedBySubjectId: input.subjectId,
          updatedAt: now,
        })
        .where(eq(schema.connectorActionPolicies.id, existing.id))
        .returning()
    : await db
        .insert(schema.connectorActionPolicies)
        .values({
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          connectionId: input.connectionId,
          serverId: input.serverId,
          toolName: input.toolName,
          actionName: input.actionName,
          policy: input.policy,
          createdBySubjectId: input.subjectId,
          updatedBySubjectId: input.subjectId,
        })
        .returning();
  if (!row) throw new Error("Failed to persist connector action policy");
  await db.insert(schema.auditEvents).values(
    withLosslessContentWriteVersion(
      {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        subjectId: input.subjectId,
        action: "connector.action.policy_changed",
        targetType: "connector_action_policy",
        targetId: row.id,
        metadata: {
          connectionId: row.connectionId,
          serverId: row.serverId,
          toolName: row.toolName,
          actionName: row.actionName,
          policy: row.policy,
          version: row.version,
          previousPolicy: existing?.policy ?? null,
          previousVersion: existing?.version ?? null,
        },
      },
      "metadata",
      "metadataCodecVersion",
    ),
  );
  return { policy: row, changed: true };
}

export async function upsertConnectorActionPolicies(
  db: Database,
  inputs: readonly ConnectorActionPolicyWrite[],
): Promise<
  Array<{
    policy: typeof schema.connectorActionPolicies.$inferSelect;
    changed: boolean;
  }>
> {
  if (inputs.length === 0 || inputs.length > 128) {
    throw new Error("connector action policy batch must contain between 1 and 128 entries");
  }
  const normalized = inputs.map(normalizeConnectorActionPolicyWrite);
  const first = normalized[0]!;
  if (
    normalized.some(
      (input) =>
        input.accountId !== first.accountId ||
        input.workspaceId !== first.workspaceId ||
        input.subjectId !== first.subjectId,
    )
  ) {
    throw new Error("connector action policy batch must share one workspace and actor");
  }
  const sorted = [...normalized].sort((left, right) =>
    connectorActionPolicyScopeKey(left).localeCompare(connectorActionPolicyScopeKey(right)),
  );
  if (
    sorted.some(
      (input, index) =>
        index > 0 &&
        connectorActionPolicyScopeKey(input) === connectorActionPolicyScopeKey(sorted[index - 1]!),
    )
  ) {
    throw new Error("connector action policy batch contains duplicate scopes");
  }
  return await withRlsContext(
    db,
    { accountId: first.accountId, workspaceId: first.workspaceId },
    async (scopedDb) =>
      await scopedDb.transaction(async (tx) => {
        await assertWorkspaceAccountPairInScope(tx, first.accountId, first.workspaceId);
        const results = [];
        for (const input of sorted) {
          results.push(
            await upsertConnectorActionPolicyInTransaction(tx as unknown as Database, input),
          );
        }
        return results;
      }),
  );
}

export async function upsertConnectorActionPolicy(
  db: Database,
  input: ConnectorActionPolicyWrite,
): Promise<{
  policy: typeof schema.connectorActionPolicies.$inferSelect;
  changed: boolean;
}> {
  return (await upsertConnectorActionPolicies(db, [input]))[0]!;
}

export async function listConnectorActionPolicies(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    connectionIds: readonly string[];
  },
): Promise<ConnectorActionPolicySnapshotEntry[]> {
  if (input.connectionIds.length === 0) return [];
  if (input.connectionIds.length > 128) {
    throw new Error("connector action policy read exceeds 128 connections");
  }
  const connectionIds = [
    ...new Set(
      input.connectionIds.map((connectionId) =>
        boundedConnectorActionText(
          connectionId,
          "connector connection id",
          CONNECTOR_ACTION_CONNECTION_ID_MAX,
        ),
      ),
    ),
  ];
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      await assertWorkspaceAccountPairInScope(scopedDb, input.accountId, input.workspaceId);
      return await scopedDb
        .select({
          id: schema.connectorActionPolicies.id,
          connectionId: schema.connectorActionPolicies.connectionId,
          serverId: schema.connectorActionPolicies.serverId,
          toolName: schema.connectorActionPolicies.toolName,
          actionName: schema.connectorActionPolicies.actionName,
          policy: schema.connectorActionPolicies.policy,
          version: schema.connectorActionPolicies.version,
        })
        .from(schema.connectorActionPolicies)
        .where(
          and(
            eq(schema.connectorActionPolicies.accountId, input.accountId),
            eq(schema.connectorActionPolicies.workspaceId, input.workspaceId),
            inArray(schema.connectorActionPolicies.connectionId, connectionIds),
          ),
        )
        .orderBy(
          asc(schema.connectorActionPolicies.connectionId),
          asc(schema.connectorActionPolicies.serverId),
          asc(schema.connectorActionPolicies.toolName),
          asc(schema.connectorActionPolicies.actionName),
          asc(schema.connectorActionPolicies.id),
        );
    },
  );
}

const connectorActionPolicySnapshotColumns = {
  id: schema.connectorActionPolicies.id,
  connectionId: schema.connectorActionPolicies.connectionId,
  serverId: schema.connectorActionPolicies.serverId,
  toolName: schema.connectorActionPolicies.toolName,
  actionName: schema.connectorActionPolicies.actionName,
  policy: schema.connectorActionPolicies.policy,
  version: schema.connectorActionPolicies.version,
};

/**
 * The tool choices a turn starts with. A workspace login's choices are that
 * workspace's. A personal login's choices belong to the login: they are stored
 * once, in the workspace it was connected from, and follow it to every
 * workspace where its owner's turn uses it. A copy left in this workspace is
 * ignored. A login whose choices don't fit the snapshot bound is left out
 * whole, so its recommendations apply; never part of its rules. The
 * workspace's own rows keep database order and followed logins come after
 * them, so exact-attempt re-entry compares equal snapshots.
 */
export async function connectorActionPolicySnapshotForTurn(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    bindings: readonly McpConnectionAccountBinding[] | null;
  },
): Promise<ConnectorActionPolicySnapshotEntry[]> {
  const followed = new Map<string, Set<string>>();
  for (const binding of input.bindings ?? []) {
    if (binding.subjectScope !== "subject" || binding.originWorkspaceId === input.workspaceId)
      continue;
    const ids = followed.get(binding.originWorkspaceId) ?? new Set<string>();
    ids.add(binding.connectionId);
    followed.set(binding.originWorkspaceId, ids);
  }
  const followedIds = new Set([...followed.values()].flatMap((ids) => [...ids]));
  const stored = await db
    .select(connectorActionPolicySnapshotColumns)
    .from(schema.connectorActionPolicies)
    .where(
      and(
        eq(schema.connectorActionPolicies.accountId, input.accountId),
        eq(schema.connectorActionPolicies.workspaceId, input.workspaceId),
      ),
    )
    .orderBy(
      asc(schema.connectorActionPolicies.connectionId),
      asc(schema.connectorActionPolicies.serverId),
      asc(schema.connectorActionPolicies.toolName),
      asc(schema.connectorActionPolicies.actionName),
      asc(schema.connectorActionPolicies.id),
    )
    .limit(CONNECTOR_ACTION_POLICY_SNAPSHOT_MAX + 1);
  if (stored.length > CONNECTOR_ACTION_POLICY_SNAPSHOT_MAX) {
    throw new Error("Connector action policy snapshot exceeds the 2048-row bound");
  }
  const snapshot: ConnectorActionPolicySnapshotEntry[] = stored.filter(
    (row) => !followedIds.has(row.connectionId),
  );
  for (const [originWorkspaceId, ids] of [...followed].sort(([left], [right]) =>
    left < right ? -1 : left > right ? 1 : 0,
  )) {
    // Read the login's home under that workspace's tenant scope, without the
    // session-tenancy fence: this is a read inside the claim transaction.
    const rows = await withRlsContext(
      db,
      { accountId: input.accountId, workspaceId: originWorkspaceId },
      async (scoped) =>
        await scoped
          .select(connectorActionPolicySnapshotColumns)
          .from(schema.connectorActionPolicies)
          .where(
            and(
              eq(schema.connectorActionPolicies.accountId, input.accountId),
              eq(schema.connectorActionPolicies.workspaceId, originWorkspaceId),
              inArray(schema.connectorActionPolicies.connectionId, [...ids].sort()),
            ),
          )
          .orderBy(
            asc(schema.connectorActionPolicies.connectionId),
            asc(schema.connectorActionPolicies.serverId),
            asc(schema.connectorActionPolicies.toolName),
            asc(schema.connectorActionPolicies.actionName),
            asc(schema.connectorActionPolicies.id),
          )
          .limit(CONNECTOR_ACTION_POLICY_SNAPSHOT_MAX + 1),
      undefined,
      "none",
    );
    for (const connectionId of [...ids].sort()) {
      const group = rows.filter((row) => row.connectionId === connectionId);
      if (snapshot.length + group.length <= CONNECTOR_ACTION_POLICY_SNAPSHOT_MAX)
        snapshot.push(...group);
    }
  }
  return snapshot;
}

/** An already prepared action keeps its original choice across resumed attempts. */
async function priorConnectorActionPreparation(
  db: Database,
  identity: ConnectorActionAttemptIdentity,
  invocation: ReturnType<typeof normalizedConnectorActionInvocation>,
): Promise<PrepareConnectorActionApprovalResult | null> {
  const [row] = await db
    .select()
    .from(schema.connectorActionRequests)
    .where(
      and(
        eq(schema.connectorActionRequests.workspaceId, identity.workspaceId),
        eq(schema.connectorActionRequests.sessionId, identity.sessionId),
        eq(schema.connectorActionRequests.turnId, identity.turnId),
        eq(schema.connectorActionRequests.approvalId, invocation.approvalId),
      ),
    )
    .limit(1);
  if (!row) return null;
  if (!connectorActionRequestMatchesLogicalCall(row, identity, invocation)) {
    throw new Error("connector action approval id conflicts with different immutable inputs");
  }
  return {
    managed: true,
    decision: row.policyDecision,
    approvalStatus: row.status,
    requestId: row.id,
    actionFingerprint: row.actionFingerprint,
    ...(row.agentRule ? { agentRule: row.agentRule } : {}),
  };
}

/** Exact rows of one attempt whose canonical write prefix a ledger write takes. */
type ConnectorActionLedgerPrefix = (scope: {
  sessionId: string;
  turnId: string;
  attemptId: string;
}) => Promise<void>;

/** Refuses an attempt that no longer owns its turn. */
export async function assertConnectorActionAttempt(
  db: Database,
  identity: ConnectorActionAttemptIdentity,
): Promise<void> {
  await connectorActionAttemptSnapshot(db, identity);
}

/**
 * One idempotent connector-ledger transaction. Before its first ledger write it
 * takes the canonical session event-write prefix (workspace KEY SHARE, session,
 * event cursor, exact turn, exact attempt): a ledger row's attempt FK otherwise
 * KEY SHAREs the attempt outside that order while parallel tool calls of the
 * same attempt append events and settle receipts. Reads before the prefix take
 * no row locks. The whole transaction retries on 40P01/40001; it never contains
 * a provider effect, so a retry cannot replay one.
 */
async function runConnectorActionLedgerTransaction<T>(
  db: Database,
  input: { accountId: string; workspaceId: string; stage: string; correlationId: string },
  fn: (tx: Database, lockPrefix: ConnectorActionLedgerPrefix) => Promise<T>,
): Promise<T> {
  return await retryRlsPersistence(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    { stage: input.stage, correlationId: input.correlationId },
    async (scopedDb) =>
      await scopedDb.transaction(async (txRaw) => {
        const tx = txRaw as unknown as Database;
        let locked: string | null = null;
        return await fn(tx, async (scope) => {
          const key = `${scope.sessionId}:${scope.turnId}:${scope.attemptId}`;
          if (locked === key) return;
          if (locked) throw new Error("connector ledger transaction spans two attempts");
          await lockSessionEventWriteRows(tx, {
            rowProjection: "event",
            workspaceId: input.workspaceId,
            controlLock: "none",
            sessionLock: "key_share",
            sessionIds: [scope.sessionId],
            turnIds: [scope.turnId],
            attemptIds: [scope.attemptId],
          });
          locked = key;
        });
      }),
  );
}

export async function prepareConnectorActionApproval(
  db: Database,
  identity: ConnectorActionAttemptIdentity,
  invocation: ConnectorActionInvocation,
): Promise<PrepareConnectorActionApprovalResult> {
  const normalized = normalizedConnectorActionInvocation(identity, invocation);
  if (!normalized.connectionId) {
    return { managed: false, decision: "unmanaged" };
  }
  return await runConnectorActionLedgerTransaction(
    db,
    {
      accountId: identity.accountId,
      workspaceId: identity.workspaceId,
      stage: "connector_action_prepare",
      correlationId: normalized.approvalId,
    },
    async (tx, lockPrefix) => {
      const snapshot = await connectorActionAttemptSnapshot(tx, identity);
      const prior = await priorConnectorActionPreparation(tx, identity, normalized);
      if (prior) return prior;
      const resolved = withMinimumConnectorDecision(
        resolveConnectorActionPolicy(snapshot, {
          connectionId: normalized.connectionId!,
          serverId: normalized.serverId,
          toolName: normalized.toolName,
          actionName: normalized.policyActionSelector,
          ...(normalized.defaultDecision !== undefined
            ? { defaultDecision: normalized.defaultDecision }
            : {}),
        }),
        invocation.minimumDecision,
        normalized.toolName,
        invocation.minimumDecisionBy,
      );
      if (!resolved.managed) return { managed: false, decision: "unmanaged" } as const;
      const durable = durableConnectorActionInvocation(
        identity,
        { ...normalized, connectionId: normalized.connectionId! },
        resolved,
      );
      const decision = connectorActionPolicyDecision(resolved);
      recordToolApproval(decision, resolved.source);
      if (decision === "allow") {
        return {
          managed: true,
          decision,
          actionFingerprint: durable.actionFingerprint,
        } as const;
      }
      await lockPrefix(identity);
      const { row, inserted } = await insertConnectorActionRequest(tx, {
        identity,
        invocation: durable,
        resolved,
        status: decision === "ask" ? "pending" : "blocked",
      });
      if (inserted) {
        await insertConnectorActionAudit(tx, {
          row,
          action:
            decision === "ask" ? "connector.action.approval_requested" : "connector.action.blocked",
          subjectId: identity.initiator.subjectId,
          extra: { outcome: decision },
        });
      }
      return {
        managed: true,
        decision,
        approvalStatus: row.status,
        requestId: row.id,
        actionFingerprint: row.actionFingerprint,
        ...(row.agentRule ? { agentRule: row.agentRule } : {}),
      } as const;
    },
  );
}

/** Resolve the frozen connector policy without creating approval or audit state. */
export async function previewConnectorActionApproval(
  db: Database,
  identity: ConnectorActionAttemptIdentity,
  invocation: ConnectorActionInvocation,
): Promise<PrepareConnectorActionApprovalResult> {
  const normalized = normalizedConnectorActionInvocation(identity, invocation);
  if (!normalized.connectionId) {
    return { managed: false, decision: "unmanaged" };
  }
  return await withRlsContext(
    db,
    { accountId: identity.accountId, workspaceId: identity.workspaceId },
    async (scopedDb) => {
      const snapshot = await connectorActionAttemptSnapshot(scopedDb, identity);
      const prior = await priorConnectorActionPreparation(scopedDb, identity, normalized);
      if (prior) return prior;
      const resolved = withMinimumConnectorDecision(
        resolveConnectorActionPolicy(snapshot, {
          connectionId: normalized.connectionId!,
          serverId: normalized.serverId,
          toolName: normalized.toolName,
          actionName: normalized.policyActionSelector,
          ...(normalized.defaultDecision !== undefined
            ? { defaultDecision: normalized.defaultDecision }
            : {}),
        }),
        invocation.minimumDecision,
        normalized.toolName,
        invocation.minimumDecisionBy,
      );
      if (!resolved.managed) return { managed: false, decision: "unmanaged" } as const;
      const durable = durableConnectorActionInvocation(
        identity,
        { ...normalized, connectionId: normalized.connectionId! },
        resolved,
      );
      return {
        managed: true,
        decision: connectorActionPolicyDecision(resolved),
        actionFingerprint: durable.actionFingerprint,
        ...(resolved.source === "default" && resolved.agentRule
          ? { agentRule: resolved.agentRule }
          : {}),
      } as const;
    },
  );
}

/**
 * The decision this attempt's frozen tool permissions give one connector tool
 * on one connection, as a call of it would resolve: an explicit choice, else
 * `defaultDecision`. Reads only the snapshot; creates no request or audit row.
 * Lets one tool follow the choice a person made for another, such as a bot
 * send following the person's own Slack send permission.
 */
export async function resolveAttemptConnectorToolDecision(
  db: Database,
  identity: ConnectorActionAttemptIdentity,
  input: {
    connectionId: string;
    serverId: string;
    toolName: string;
    defaultDecision: "allow" | "ask";
    /** Decide from the resolved policy instead of its plain decision. */
    decide?: (resolved: ResolvedConnectorActionPolicy) => "allow" | "ask" | "block";
  },
): Promise<"allow" | "ask" | "block"> {
  const { decide, ...policyInput } = input;
  return await withRlsContext(
    db,
    { accountId: identity.accountId, workspaceId: identity.workspaceId },
    async (scopedDb) => {
      const snapshot = await connectorActionAttemptSnapshot(scopedDb, identity);
      const resolved = resolveConnectorActionPolicy(snapshot, {
        ...policyInput,
        actionName: policyInput.toolName,
      });
      if (decide) return decide(resolved);
      return resolved.managed ? connectorActionPolicyDecision(resolved) : input.defaultDecision;
    },
  );
}

async function markConnectorActionUncertain(tx: Database, requestId: string, subjectId: string) {
  const [uncertain] = await tx
    .update(schema.connectorActionRequests)
    .set({
      status: "uncertain",
      outcome: "retry_after_execution_started",
      executionFinishedAt: new Date(),
      updatedAt: new Date(),
    })
    .where(eq(schema.connectorActionRequests.id, requestId))
    .returning();
  if (!uncertain) throw new Error("Executing connector action request disappeared");
  await insertConnectorActionAudit(tx, {
    row: uncertain,
    action: "connector.action.execution_uncertain",
    subjectId,
    extra: { outcome: "retry_denied" },
  });
  return uncertain;
}

/**
 * Whether a paused call that an earlier attempt started, and that left no
 * result, may start again because its connector action never began. The record
 * turns `executing` before the provider is reached, so one that still holds
 * the person's approval, or their undelivered decline of the provider's
 * question, proves that nothing was sent. An `executing` record is closed as
 * uncertain. Any other record, or none, proves nothing and stays as it is.
 */
export async function connectorActionNeverBeganInTransaction(
  tx: Database,
  input: { workspaceId: string; sessionId: string; turnId: string; approvalId: string },
): Promise<boolean> {
  const requests = schema.connectorActionRequests;
  const [row] = await tx
    .select({
      id: requests.id,
      status: requests.status,
      inputRound: requests.inputRound,
      subjectId: requests.initiatorSubjectId,
    })
    .from(requests)
    .where(
      and(
        eq(requests.workspaceId, input.workspaceId),
        eq(requests.sessionId, input.sessionId),
        eq(requests.turnId, input.turnId),
        eq(requests.approvalId, input.approvalId),
      ),
    )
    .for("update")
    .limit(1);
  if (row?.status === "executing") await markConnectorActionUncertain(tx, row.id, row.subjectId);
  return row?.status === "approved" || (row?.status === "rejected" && row.inputRound > 0);
}

/**
 * What the person changed before approving this call, read before it starts so
 * only the version that runs is put together. Approval sets it once, so it is
 * the one `beginConnectorActionExecution` admits. Null for every other call.
 */
export async function readApprovedConnectorActionEdits(
  db: Database,
  identity: ConnectorActionAttemptIdentity,
  invocation: ConnectorActionInvocation,
): Promise<ToolReviewEditedFields | null> {
  const normalized = normalizedConnectorActionInvocation(identity, invocation);
  if (!normalized.connectionId) return null;
  const requests = schema.connectorActionRequests;
  return await withRlsContext(
    db,
    { accountId: identity.accountId, workspaceId: identity.workspaceId },
    async (scopedDb) => {
      const [row] = await scopedDb
        .select()
        .from(requests)
        .where(
          and(
            eq(requests.workspaceId, identity.workspaceId),
            eq(requests.sessionId, identity.sessionId),
            eq(requests.turnId, identity.turnId),
            eq(requests.approvalId, normalized.approvalId),
            eq(requests.status, "approved"),
          ),
        )
        .limit(1);
      return row && connectorActionRequestMatchesLogicalCall(row, identity, normalized)
        ? row.approvedEdits
        : null;
    },
  );
}

export async function beginConnectorActionExecution(
  db: Database,
  identity: ConnectorActionAttemptIdentity,
  invocation: ConnectorActionInvocation,
): Promise<BeginConnectorActionExecutionResult> {
  const normalized = normalizedConnectorActionInvocation(identity, invocation);
  if (!normalized.connectionId) {
    return { allowed: true, managed: false };
  }
  const resolveFrom = (snapshot: ConnectorActionPolicySnapshotEntry[]) => {
    const resolved = resolveConnectorActionPolicy(snapshot, {
      connectionId: normalized.connectionId!,
      serverId: normalized.serverId,
      toolName: normalized.toolName,
      actionName: normalized.policyActionSelector,
      ...(normalized.defaultDecision !== undefined
        ? { defaultDecision: normalized.defaultDecision }
        : {}),
    });
    return withMinimumConnectorDecision(
      resolved,
      invocation.minimumDecision,
      normalized.toolName,
      invocation.minimumDecisionBy,
    );
  };
  return await runConnectorActionLedgerTransaction(
    db,
    {
      accountId: identity.accountId,
      workspaceId: identity.workspaceId,
      stage: "connector_action_begin",
      correlationId: normalized.approvalId,
    },
    async (tx, lockPrefix) => {
      const snapshot = await connectorActionAttemptSnapshot(tx, identity);
      const existingRequest = () =>
        tx
          .select()
          .from(schema.connectorActionRequests)
          .where(
            and(
              eq(schema.connectorActionRequests.workspaceId, identity.workspaceId),
              eq(schema.connectorActionRequests.sessionId, identity.sessionId),
              eq(schema.connectorActionRequests.turnId, identity.turnId),
              eq(schema.connectorActionRequests.approvalId, normalized.approvalId),
            ),
          );
      const [unlocked] = await existingRequest().limit(1);
      if (!unlocked) {
        const resolved = resolveFrom(snapshot);
        if (!resolved.managed) return { allowed: true, managed: false } as const;
        // A recommended Allow with no explicit rule is ordinary tool use, not
        // a reviewed action: no ledger row, audit pair, or row lock. Every Ask,
        // Block, explicit rule, and connector write keeps its execute-once record.
        // So does a call that carries the person's answer: a later attempt
        // resumes it, and must not send an answered action twice.
        if (
          invocation.answersInputRound === undefined &&
          resolved.source === "default" &&
          connectorActionPolicyDecision(resolved) === "allow" &&
          normalized.approvalMode === "connector"
        ) {
          return { allowed: true, managed: false } as const;
        }
      }
      await lockPrefix(identity);
      const [existing] = await existingRequest().for("update").limit(1);
      if (existing && !connectorActionRequestMatchesLogicalCall(existing, identity, normalized)) {
        throw new Error("connector action approval id conflicts with different immutable inputs");
      }
      let row = existing;
      let inserted = false;
      if (!row) {
        const resolved = resolveFrom(snapshot);
        if (!resolved.managed) return { allowed: true, managed: false } as const;
        const decision = connectorActionPolicyDecision(resolved);
        const durable = durableConnectorActionInvocation(
          identity,
          { ...normalized, connectionId: normalized.connectionId! },
          resolved,
        );
        const created = await insertConnectorActionRequest(tx, {
          identity,
          invocation: durable,
          resolved,
          status: decision === "ask" ? "pending" : decision === "block" ? "blocked" : "executing",
          ...(invocation.answersInputRound !== undefined
            ? { inputRound: invocation.answersInputRound }
            : {}),
        });
        row = created.row;
        inserted = created.inserted;
        if (inserted) {
          await insertConnectorActionAudit(tx, {
            row,
            action:
              decision === "ask"
                ? "connector.action.approval_requested"
                : decision === "block"
                  ? "connector.action.blocked"
                  : "connector.action.execution_started",
            subjectId: identity.initiator.subjectId,
            extra: {
              outcome:
                decision !== "allow"
                  ? decision
                  : invocation.deliversDecline
                    ? "decline_delivery"
                    : "started",
              ...(row.inputRound > 0 ? { inputRound: row.inputRound } : {}),
            },
          });
        }
      }
      if (row.status === "approved") {
        const [executing] = await tx
          .update(schema.connectorActionRequests)
          .set({
            status: "executing",
            executionAttemptId: identity.attemptId,
            executionAttemptGeneration: identity.executionGeneration,
            executionStartedAt: new Date(),
            updatedAt: new Date(),
          })
          .where(eq(schema.connectorActionRequests.id, row.id))
          .returning();
        if (!executing) throw new Error("Approved connector action request disappeared");
        row = executing;
        await insertConnectorActionAudit(tx, {
          row,
          action: "connector.action.execution_started",
          subjectId: identity.initiator.subjectId,
          extra: { outcome: "started" },
        });
        return {
          allowed: true,
          managed: true,
          requestId: row.id,
          actionFingerprint: row.actionFingerprint,
          ...(row.reviewContext ? { reviewed: row.reviewContext } : {}),
          ...(row.approvedEdits ? { approvedEdits: row.approvedEdits } : {}),
        } as const;
      }
      if (row.status === "rejected" && row.inputRound > 0 && invocation.deliversDecline) {
        // The person declined the provider's question: the call runs once
        // more under that rejection, only to tell the provider so.
        const [executing] = await tx
          .update(schema.connectorActionRequests)
          .set({
            status: "executing",
            executionAttemptId: identity.attemptId,
            executionAttemptGeneration: identity.executionGeneration,
            executionStartedAt: new Date(),
            updatedAt: new Date(),
          })
          .where(eq(schema.connectorActionRequests.id, row.id))
          .returning();
        if (!executing) throw new Error("Declined connector action request disappeared");
        row = executing;
        await insertConnectorActionAudit(tx, {
          row,
          action: "connector.action.execution_started",
          subjectId: identity.initiator.subjectId,
          extra: { outcome: "decline_delivery", inputRound: row.inputRound },
        });
        return {
          allowed: true,
          managed: true,
          requestId: row.id,
          actionFingerprint: row.actionFingerprint,
        } as const;
      }
      if (row.status === "executing") {
        if (inserted) {
          return {
            allowed: true,
            managed: true,
            requestId: row.id,
            actionFingerprint: row.actionFingerprint,
          } as const;
        }
        const uncertain = await markConnectorActionUncertain(
          tx,
          row.id,
          identity.initiator.subjectId,
        );
        return {
          allowed: false,
          managed: true,
          reason: "uncertain_retry",
          requestId: uncertain.id,
          actionFingerprint: uncertain.actionFingerprint,
        } as const;
      }
      const reason =
        row.status === "pending"
          ? "approval_required"
          : row.status === "rejected"
            ? "rejected"
            : row.status === "blocked"
              ? "blocked"
              : row.status === "failed"
                ? "not_executed"
                : "already_executed";
      return {
        allowed: false,
        managed: true,
        reason,
        requestId: row.id,
        actionFingerprint: row.actionFingerprint,
        ...(reason === "blocked" && row.agentRule ? { agentRule: row.agentRule } : {}),
      } as const;
    },
  );
}

export async function completeConnectorActionExecution(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    requestId: string;
    attemptId: string;
    /**
     * `input_required`: the provider stopped before finishing to ask the
     * person a question (MCP elicitation). The request opens its next input
     * round as an undecided `pending` request, so the answer is that round's
     * approval decision and the retry executes once under it.
     */
    outcome: "completed" | "uncertain" | "not_executed" | "input_required";
  },
): Promise<void> {
  await runConnectorActionLedgerTransaction(
    db,
    {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      stage: "connector_action_complete",
      correlationId: input.requestId,
    },
    async (tx, lockPrefix) => {
      const request = () =>
        tx
          .select()
          .from(schema.connectorActionRequests)
          .where(
            and(
              eq(schema.connectorActionRequests.workspaceId, input.workspaceId),
              eq(schema.connectorActionRequests.id, input.requestId),
            ),
          );
      const [located] = await request().limit(1);
      // Asking the person releases the executing attempt, so a repeated
      // settlement of the same question finds an undecided round instead.
      const settledQuestion = (row: typeof located) =>
        input.outcome === "input_required" &&
        row?.status === "pending" &&
        row.inputRound > 0 &&
        row.executionAttemptId === null;
      if (
        !located ||
        (located.executionAttemptId !== input.attemptId && !settledQuestion(located))
      ) {
        throw new Error("Connector action request not found for completion");
      }
      // Settlement is not admission: it takes the canonical prefix but never the
      // Pause/Steer write fence, so an interrupted attempt still settles.
      await lockPrefix({
        sessionId: located.sessionId,
        turnId: located.turnId,
        attemptId: input.attemptId,
      });
      const [existing] = await request().for("update").limit(1);
      if (!existing) throw new Error("Connector action request not found for completion");
      if (settledQuestion(existing)) return;
      if (existing.executionAttemptId !== input.attemptId) {
        throw new Error("Connector action request not found for completion");
      }
      if (input.outcome === "input_required") {
        if (existing.status !== "executing") {
          throw new Error(`Connector action request cannot ask from ${existing.status}`);
        }
        const [row] = await tx
          .update(schema.connectorActionRequests)
          .set({
            status: "pending",
            inputRound: existing.inputRound + 1,
            // The new question is decided and executed afresh; earlier
            // rounds' decisions stay in the audit log.
            decision: null,
            decisionBySubjectId: null,
            decisionByKind: null,
            decisionBySignedInPerson: false,
            decisionEventId: null,
            decidedAt: null,
            executionAttemptId: null,
            executionAttemptGeneration: null,
            executionStartedAt: null,
            updatedAt: new Date(),
          })
          .where(eq(schema.connectorActionRequests.id, existing.id))
          .returning();
        if (!row) throw new Error("Connector action request disappeared while asking");
        await insertConnectorActionAudit(tx, {
          row,
          action: "connector.action.approval_requested",
          subjectId: row.initiatorSubjectId,
          extra: { outcome: "input_required", inputRound: row.inputRound },
        });
        return;
      }
      // A not-executed completion is a terminal failure whose provider
      // request never happened; it keeps the existing status vocabulary.
      // Reaching the terminal status is idempotent even when a concurrent
      // begin already settled the row with a different uncertain outcome
      // (retry_after_execution_started).
      const terminalStatus = input.outcome === "not_executed" ? "failed" : input.outcome;
      if (existing.status === terminalStatus) return;
      if (existing.status !== "executing") {
        throw new Error(`Connector action request cannot complete from ${existing.status}`);
      }
      const [row] = await tx
        .update(schema.connectorActionRequests)
        .set({
          status: terminalStatus,
          outcome: input.outcome,
          executionFinishedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(schema.connectorActionRequests.id, existing.id))
        .returning();
      if (!row) throw new Error("Connector action request disappeared during completion");
      await insertConnectorActionAudit(tx, {
        row,
        action:
          input.outcome === "completed"
            ? "connector.action.execution_completed"
            : input.outcome === "not_executed"
              ? "connector.action.execution_not_executed"
              : "connector.action.execution_uncertain",
        subjectId: row.initiatorSubjectId,
        extra: { outcome: input.outcome },
      });
    },
  );
}
