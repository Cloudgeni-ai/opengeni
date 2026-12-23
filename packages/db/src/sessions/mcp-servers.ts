import type { EnvironmentsEncryptionKey } from "@opengeni/config";
import {
  type McpServerConnectionRef,
  type SessionGoalStatus,
  type SessionMcpApprovalPolicy,
  type SessionMcpApprovalPolicyTarget,
  type SessionMcpServerMetadata,
  projectGoalStoppedBySessionFailure,
} from "@opengeni/contracts";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import * as schema from "../schema";
import { resolveMcpApprovalRecommendation } from "../capabilities/mcp-config";
import { listEnabledMcpCapabilityServers } from "../capabilities/mcp-servers";
import {
  type Database,
  withRlsContext,
  withWorkspaceRls,
  withWorkspaceSessionActivityRls,
  readInWorkspace,
} from "../database";
import { decryptEnvironmentValue } from "../environment-crypto";
import {
  SESSION_MCP_PROGRESS_STORAGE_CHARS,
  projectSessionMcpProgressText,
  sessionMcpProgressScalarIsEncodedSql,
} from "../session-mcp-progress";

/** Raised when a durable session tool-policy write lost its version fence. */
export class SessionToolPolicyVersionConflictError extends Error {
  readonly code = "SESSION_TOOL_POLICY_CONFLICT";

  constructor(readonly currentVersion: number) {
    super("The session tool policy changed in another client");
    this.name = "SessionToolPolicyVersionConflictError";
  }
}

export type CreateSessionMcpServerInput = {
  id: string;
  name?: string | null;
  url: string;
  allowedTools?: string[] | null;
  timeoutMs?: number | null;
  cacheToolsList?: boolean | null;
  requireApproval?: SessionMcpApprovalPolicy | null;
  connectionRef?: McpServerConnectionRef | null;
  headersEncrypted?: Record<string, string>;
};

export type UpdateSessionMcpServerCredentialsInput = {
  id: string;
  headersEncrypted: Record<string, string>;
};

export type UpdateSessionMcpServerCredentialsResult = {
  servers: SessionMcpServerMetadata[];
  missingIds: string[];
};

export type UpdateSessionMcpApprovalPolicyResult = {
  server: SessionMcpApprovalPolicyTarget | null;
  changed: boolean;
};

export type SessionMcpServerForRun = SessionMcpServerMetadata & {
  allowedTools?: string[];
  timeoutMs?: number;
  cacheToolsList?: boolean;
  requireApproval: SessionMcpApprovalPolicy;
  headers: Record<string, string>;
};

function mapSessionMcpServerMetadata(
  row: typeof schema.sessionMcpServers.$inferSelect,
): SessionMcpServerMetadata {
  return {
    id: row.serverId,
    name: row.name ?? null,
    url: row.url,
    headerNames: Object.keys(row.headersEncrypted ?? {}).sort(),
    credentialVersion: Number(row.credentialVersion),
    requireApproval: row.requireApproval ?? false,
    connectionRef: row.connectionRef ?? null,
  };
}

export async function sessionMcpServerMetadataForSessions(
  db: Database,
  workspaceId: string,
  sessionIds: string[],
): Promise<Map<string, SessionMcpServerMetadata[]>> {
  const grouped = new Map<string, SessionMcpServerMetadata[]>();
  if (sessionIds.length === 0) {
    return grouped;
  }
  const rows = await db
    .select()
    .from(schema.sessionMcpServers)
    .where(
      and(
        eq(schema.sessionMcpServers.workspaceId, workspaceId),
        inArray(schema.sessionMcpServers.sessionId, sessionIds),
      ),
    )
    .orderBy(asc(schema.sessionMcpServers.createdAt), asc(schema.sessionMcpServers.serverId));
  for (const row of rows) {
    const list = grouped.get(row.sessionId) ?? [];
    list.push(mapSessionMcpServerMetadata(row));
    grouped.set(row.sessionId, list);
  }
  return grouped;
}

export async function insertSessionMcpServers(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    servers: CreateSessionMcpServerInput[];
  },
): Promise<SessionMcpServerMetadata[]> {
  if (input.servers.length === 0) {
    return [];
  }
  const rows = await db
    .insert(schema.sessionMcpServers)
    .values(
      input.servers.map((server) => ({
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        serverId: server.id,
        name: server.name ?? null,
        url: server.url,
        allowedTools: server.allowedTools ?? null,
        timeoutMs: server.timeoutMs ?? null,
        cacheToolsList: server.cacheToolsList ?? false,
        requireApproval: server.requireApproval ?? null,
        connectionRef: server.connectionRef ?? null,
        headersEncrypted: server.headersEncrypted ?? {},
      })),
    )
    .returning();
  return rows.map(mapSessionMcpServerMetadata);
}

export async function createSessionMcpServers(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    servers: CreateSessionMcpServerInput[];
  },
): Promise<SessionMcpServerMetadata[]> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => await insertSessionMcpServers(scopedDb, input),
  );
}

export async function listSessionMcpServerMetadata(
  db: Database,
  workspaceId: string,
  sessionId: string,
): Promise<SessionMcpServerMetadata[]> {
  return await readInWorkspace(db, workspaceId, async (scopedDb) => {
    const grouped = await sessionMcpServerMetadataForSessions(scopedDb, workspaceId, [sessionId]);
    return grouped.get(sessionId) ?? [];
  });
}

/**
 * Returns the complete stored server configuration needed to snapshot an
 * immediate parent's MCP context onto a child session. Credential values stay
 * encrypted throughout this path: the core can copy the ciphertext into the
 * child's rows, but it never receives plaintext headers.
 *
 * This is intentionally distinct from `listSessionMcpServersForRun`, whose
 * worker-only responsibility is decrypting credentials at the execution
 * boundary.
 */
export async function listSessionMcpServersForChildInheritance(
  db: Database,
  workspaceId: string,
  sessionId: string,
): Promise<CreateSessionMcpServerInput[]> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const rows = await scopedDb
      .select()
      .from(schema.sessionMcpServers)
      .where(
        and(
          eq(schema.sessionMcpServers.workspaceId, workspaceId),
          eq(schema.sessionMcpServers.sessionId, sessionId),
        ),
      )
      .orderBy(asc(schema.sessionMcpServers.createdAt), asc(schema.sessionMcpServers.serverId));
    return rows.map((row) => ({
      id: row.serverId,
      name: row.name ?? null,
      url: row.url,
      allowedTools: row.allowedTools ?? null,
      timeoutMs: row.timeoutMs ?? null,
      cacheToolsList: row.cacheToolsList,
      requireApproval: row.requireApproval ?? null,
      connectionRef: row.connectionRef ?? null,
      headersEncrypted: { ...(row.headersEncrypted ?? {}) },
    }));
  });
}

export async function updateSessionMcpServerCredentials(
  db: Database,
  input: {
    workspaceId: string;
    sessionId: string;
    updates: UpdateSessionMcpServerCredentialsInput[];
  },
): Promise<UpdateSessionMcpServerCredentialsResult> {
  return await withWorkspaceRls(
    db,
    input.workspaceId,
    async (scopedDb) =>
      await scopedDb.transaction(
        async (tx) => await updateSessionMcpServerCredentialsInTransaction(tx, input),
      ),
  );
}

export async function updateSessionMcpServerCredentialsInTransaction(
  tx: Pick<Database, "update">,
  input: {
    workspaceId: string;
    sessionId: string;
    updates: UpdateSessionMcpServerCredentialsInput[];
  },
): Promise<UpdateSessionMcpServerCredentialsResult> {
  const servers: SessionMcpServerMetadata[] = [];
  const missingIds: string[] = [];
  for (const update of input.updates) {
    const [row] = await tx
      .update(schema.sessionMcpServers)
      .set({
        headersEncrypted: update.headersEncrypted,
        credentialVersion: sql`${schema.sessionMcpServers.credentialVersion} + 1`,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(schema.sessionMcpServers.workspaceId, input.workspaceId),
          eq(schema.sessionMcpServers.sessionId, input.sessionId),
          eq(schema.sessionMcpServers.serverId, update.id),
        ),
      )
      .returning();
    if (!row) {
      missingIds.push(update.id);
    } else {
      servers.push(mapSessionMcpServerMetadata(row));
    }
  }
  return { servers, missingIds };
}

/** A response and its write-only header replacements share one commit. */
export async function applySessionResponseMcpCredentialUpdatesInTransaction(
  tx: Database,
  input: {
    workspaceId: string;
    sessionId: string;
    mcpCredentialUpdates?: UpdateSessionMcpServerCredentialsInput[];
  },
): Promise<void> {
  if (!input.mcpCredentialUpdates?.length) return;
  const result = await updateSessionMcpServerCredentialsInTransaction(tx, {
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    updates: input.mcpCredentialUpdates,
  });
  if (result.missingIds.length) {
    throw new Error(`Unknown session MCP server: ${result.missingIds[0]}`);
  }
}

export async function updateSessionMcpApprovalPolicy(
  db: Database,
  input: {
    workspaceId: string;
    sessionId: string;
    serverId: string;
    requireApproval: SessionMcpApprovalPolicy;
  },
): Promise<UpdateSessionMcpApprovalPolicyResult> {
  return await withWorkspaceSessionActivityRls(
    db,
    input.workspaceId,
    async (scopedDb) =>
      await scopedDb.transaction(
        async (tx) =>
          await updateSessionMcpApprovalPolicyInTransaction(tx as unknown as Database, input),
      ),
  );
}

export async function updateSessionMcpApprovalPolicyInTransaction(
  tx: Database,
  input: {
    workspaceId: string;
    sessionId: string;
    serverId: string;
    requireApproval: SessionMcpApprovalPolicy;
  },
): Promise<UpdateSessionMcpApprovalPolicyResult> {
  const [existing] = await tx
    .select()
    .from(schema.sessionMcpServers)
    .where(
      and(
        eq(schema.sessionMcpServers.workspaceId, input.workspaceId),
        eq(schema.sessionMcpServers.sessionId, input.sessionId),
        eq(schema.sessionMcpServers.serverId, input.serverId),
      ),
    )
    .for("update")
    .limit(1);
  if (!existing) {
    const enabled = await listEnabledMcpCapabilityServers(tx, input.workspaceId);
    const inherited = enabled.find((server) => server.id === input.serverId);
    if (!inherited) return { server: null, changed: false };
    const [session] = await tx
      .select({ policies: schema.sessions.mcpApprovalPolicies })
      .from(schema.sessions)
      .where(
        and(
          eq(schema.sessions.workspaceId, input.workspaceId),
          eq(schema.sessions.id, input.sessionId),
        ),
      )
      .for("update")
      .limit(1);
    if (!session) return { server: null, changed: false };
    const policy =
      resolveMcpApprovalRecommendation(input.requireApproval, inherited.approvalFloor) ?? false;
    const server = { id: input.serverId, source: "workspace" as const, requireApproval: policy };
    if (
      Object.hasOwn(session.policies, input.serverId) &&
      JSON.stringify(session.policies[input.serverId]) === JSON.stringify(policy)
    ) {
      return { server, changed: false };
    }
    await withWorkspaceSessionActivityRls(tx, input.workspaceId, async (activityDb) =>
      activityDb
        .update(schema.sessions)
        .set({ mcpApprovalPolicies: { ...session.policies, [input.serverId]: policy } })
        .where(
          and(
            eq(schema.sessions.workspaceId, input.workspaceId),
            eq(schema.sessions.id, input.sessionId),
          ),
        ),
    );
    return { server, changed: true };
  }
  const current = existing.requireApproval ?? false;
  if (JSON.stringify(current) === JSON.stringify(input.requireApproval)) {
    return { server: mapSessionMcpServerMetadata(existing), changed: false };
  }
  const [updated] = await tx
    .update(schema.sessionMcpServers)
    .set({
      requireApproval: input.requireApproval,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(schema.sessionMcpServers.workspaceId, input.workspaceId),
        eq(schema.sessionMcpServers.sessionId, input.sessionId),
        eq(schema.sessionMcpServers.serverId, input.serverId),
      ),
    )
    .returning();
  if (!updated) {
    throw new Error(`Session MCP server disappeared during policy update: ${input.serverId}`);
  }
  return { server: mapSessionMcpServerMetadata(updated), changed: true };
}

export async function listSessionMcpServersForRun(
  db: Database,
  workspaceId: string,
  sessionId: string,
  attemptId: string,
  encryptionKey: EnvironmentsEncryptionKey | null,
): Promise<SessionMcpServerForRun[]> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [attempt] = await scopedDb
      .select({
        sessionId: schema.sessionTurnAttempts.sessionId,
        mcpApprovalPolicies: schema.sessionTurnAttempts.mcpApprovalPolicies,
      })
      .from(schema.sessionTurnAttempts)
      .where(
        and(
          eq(schema.sessionTurnAttempts.workspaceId, workspaceId),
          eq(schema.sessionTurnAttempts.id, attemptId),
          inArray(schema.sessionTurnAttempts.state, ["claimed", "running"]),
        ),
      )
      .limit(1);
    if (!attempt || attempt.sessionId !== sessionId) {
      throw new Error(`session MCP policy snapshot is unavailable for attempt ${attemptId}`);
    }
    const rows = await scopedDb
      .select()
      .from(schema.sessionMcpServers)
      .where(
        and(
          eq(schema.sessionMcpServers.workspaceId, workspaceId),
          eq(schema.sessionMcpServers.sessionId, sessionId),
        ),
      )
      .orderBy(asc(schema.sessionMcpServers.createdAt), asc(schema.sessionMcpServers.serverId));
    return rows.map((row) => {
      if (!Object.hasOwn(attempt.mcpApprovalPolicies, row.serverId)) {
        throw new Error(
          `session MCP policy snapshot is missing server ${row.serverId} for attempt ${attemptId}`,
        );
      }
      let headers: Record<string, string>;
      try {
        if (!encryptionKey && Object.keys(row.headersEncrypted ?? {}).length > 0) {
          throw new Error("missing encryption key");
        }
        headers = Object.fromEntries(
          Object.entries(row.headersEncrypted ?? {}).map(([name, stored]) => [
            name,
            decryptEnvironmentValue(encryptionKey!, stored),
          ]),
        );
      } catch {
        throw new Error("session MCP server credential decryption failed");
      }
      return {
        ...mapSessionMcpServerMetadata(row),
        ...(row.allowedTools ? { allowedTools: row.allowedTools } : {}),
        ...(row.timeoutMs ? { timeoutMs: row.timeoutMs } : {}),
        ...(row.cacheToolsList ? { cacheToolsList: row.cacheToolsList } : {}),
        requireApproval: attempt.mcpApprovalPolicies[row.serverId]!,
        headers,
      };
    });
  });
}

/** Bounded MCP management facts. No config, goal metadata, or event payload is materialized.
 * The caller must authorize session.read first, just as for getSession/queue reads. */
export async function getSessionMcpMonitoringSummary(
  db: Database,
  workspaceId: string,
  sessionId: string,
): Promise<import("@opengeni/contracts").SessionMcpMonitoringSource> {
  return await withWorkspaceRls(db, workspaceId, async (tx) => {
    const [goal] = await tx
      .select({
        status: schema.sessionGoals.status,
        text: sql<string>`left(${schema.sessionGoals.text}, 600)`,
        textOriginalChars: sql<number>`char_length(${schema.sessionGoals.text})::integer`,
        evidence: sql<string | null>`left(${schema.sessionGoals.evidence}, 2000)`,
        evidenceOriginalChars: sql<
          number | null
        >`char_length(${schema.sessionGoals.evidence})::integer`,
        rationale: sql<string | null>`left(${schema.sessionGoals.rationale}, 600)`,
        rationaleOriginalChars: sql<
          number | null
        >`char_length(${schema.sessionGoals.rationale})::integer`,
        pausedReason: sql<string | null>`left(${schema.sessionGoals.pausedReason}, 600)`,
        pausedReasonOriginalChars: sql<
          number | null
        >`char_length(${schema.sessionGoals.pausedReason})::integer`,
      })
      .from(schema.sessionGoals)
      .where(
        and(
          eq(schema.sessionGoals.workspaceId, workspaceId),
          eq(schema.sessionGoals.sessionId, sessionId),
        ),
      )
      .limit(1);
    const [progress] = await tx
      .select({
        sequence: schema.sessionEvents.sequence,
        storedPrefix: sql<
          string | null
        >`left(${schema.sessionEvents.payload}->>'progressNote', ${SESSION_MCP_PROGRESS_STORAGE_CHARS})`,
        storedChars: sql<
          number | null
        >`char_length(${schema.sessionEvents.payload}->>'progressNote')::integer`,
        codecVersion: schema.sessionEvents.payloadCodecVersion,
        scalarIsEncoded: sessionMcpProgressScalarIsEncodedSql(
          sql`${schema.sessionEvents.payload}->>'progressNote'`,
          schema.sessionEvents.payloadCodecVersion,
        ),
        occurredAt: schema.sessionEvents.occurredAt,
      })
      .from(schema.sessionEvents)
      .where(
        and(
          eq(schema.sessionEvents.workspaceId, workspaceId),
          eq(schema.sessionEvents.sessionId, sessionId),
          eq(schema.sessionEvents.type, "goal.progress"),
        ),
      )
      .orderBy(desc(schema.sessionEvents.sequence))
      .limit(1);
    const [wait] = await tx
      .select({
        reason: schema.sessions.inputWaitReason,
        until: schema.sessions.inputWaitUntil,
        sessionStatus: schema.sessions.status,
      })
      .from(schema.sessions)
      .where(and(eq(schema.sessions.workspaceId, workspaceId), eq(schema.sessions.id, sessionId)))
      .limit(1);
    const projectedGoal = goal
      ? projectGoalStoppedBySessionFailure(goal, wait?.sessionStatus ?? "")
      : null;
    return {
      goal: projectedGoal
        ? {
            ...projectedGoal,
            status: projectedGoal.status as SessionGoalStatus,
            ...(projectedGoal !== goal
              ? {
                  rationaleOriginalChars: projectedGoal.rationale?.length ?? null,
                  pausedReasonOriginalChars: projectedGoal.pausedReason?.length ?? null,
                }
              : {}),
          }
        : null,
      progress: progress
        ? {
            sequence: progress.sequence,
            ...projectSessionMcpProgressText(
              progress.storedPrefix,
              progress.storedChars,
              progress.codecVersion,
              progress.scalarIsEncoded,
            ),
            occurredAt: progress.occurredAt.toISOString(),
          }
        : null,
      wait:
        wait?.reason && wait.until
          ? { reason: wait.reason, until: wait.until.toISOString() }
          : null,
    };
  });
}
