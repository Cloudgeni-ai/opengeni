import { and, eq, isNull, lte, ne, or, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, withRlsContext, withWorkspaceRls } from "../database";
import { withLosslessContentWriteVersion } from "../lossless-json";

export type SlackBotPostOperation = {
  id: string;
  accountId: string;
  workspaceId: string;
  connectionId: string;
  operationId: string;
  clientMessageId: string;
  targetKind: "channel" | "user";
  targetId: string;
  requestDigest: string;
  status: "pending" | "provider_started" | "outcome_unknown" | "completed";
  claimHolderId: string | null;
  claimExpiresAt: Date | null;
  claimMode: "send" | "reconcile" | null;
  attemptCount: number;
  lastFailureCode: string | null;
  slackChannelId: string | null;
  slackMessageTimestamp: string | null;
  completedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

export type SlackBotUpdateOperation = {
  id: string;
  accountId: string;
  workspaceId: string;
  connectionId: string;
  operationId: string;
  slackChannelId: string;
  slackMessageTimestamp: string;
  requestDigest: string;
  status: "provider_started" | "completed";
  claimHolderId: string | null;
  claimExpiresAt: Date | null;
  attemptCount: number;
  lastFailureCode: string | null;
  completedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

export type SlackBotDeleteOperation = {
  id: string;
  accountId: string;
  workspaceId: string;
  connectionId: string;
  operationId: string;
  principalType: "subject" | "service";
  principalId: string;
  toolName: "slack_bot_delete_message";
  channelId: string;
  messageTimestamp: string;
  requestDigest: string;
  status: "pending" | "provider_started" | "outcome_unknown" | "completed";
  claimHolderId: string | null;
  claimExpiresAt: Date | null;
  attemptCount: number;
  lastFailureCode: string | null;
  slackChannelId: string | null;
  slackMessageTimestamp: string | null;
  completedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

export type ClaimSlackBotPostOperationResult =
  | {
      kind: "claimed" | "reconcile" | "in_progress" | "completed";
      operation: SlackBotPostOperation;
    }
  | { kind: "conflict" | "connection_not_found" };

/**
 * Claims one durable Slack post identity. The insert occurs before any provider
 * call; retries retain the original client_msg_id and immutable request digest.
 * A live claim suppresses concurrent work. An expired provider_started claim is
 * conservatively converted to outcome_unknown and may only be reconciled.
 */
export async function claimSlackBotPostOperation(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    connectionId: string;
    operationId: string;
    targetKind: "channel" | "user";
    targetId: string;
    requestDigest: string;
    claimHolderId: string;
    claimLeaseMs: number;
  },
): Promise<ClaimSlackBotPostOperationResult> {
  const claimLeaseMs = Math.max(1, Math.min(Math.trunc(input.claimLeaseMs), 120_000));
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) =>
      await scopedDb.transaction(async (txRaw) => {
        const tx = txRaw as unknown as Database;
        const [connection] = await tx
          .select({ id: schema.connections.id })
          .from(schema.connections)
          .where(
            and(
              eq(schema.connections.accountId, input.accountId),
              eq(schema.connections.workspaceId, input.workspaceId),
              eq(schema.connections.id, input.connectionId),
            ),
          )
          .for("share")
          .limit(1);
        if (!connection) return { kind: "connection_not_found" } as const;

        const [created] = await tx
          .insert(schema.slackBotPostOperations)
          .values({
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            connectionId: input.connectionId,
            operationId: input.operationId,
            clientMessageId: input.operationId,
            targetKind: input.targetKind,
            targetId: input.targetId,
            requestDigest: input.requestDigest,
            status: "pending",
            claimHolderId: input.claimHolderId,
            claimExpiresAt: sql`now() + (${claimLeaseMs} * interval '1 millisecond')`,
            claimMode: "send",
            attemptCount: 1,
          })
          .onConflictDoNothing({
            target: [
              schema.slackBotPostOperations.workspaceId,
              schema.slackBotPostOperations.connectionId,
              schema.slackBotPostOperations.operationId,
            ],
          })
          .returning();
        if (created) {
          return {
            kind: "claimed",
            operation: mapSlackBotPostOperation(created),
          } as const;
        }

        const [existing] = await tx
          .select()
          .from(schema.slackBotPostOperations)
          .where(
            and(
              eq(schema.slackBotPostOperations.workspaceId, input.workspaceId),
              eq(schema.slackBotPostOperations.connectionId, input.connectionId),
              eq(schema.slackBotPostOperations.operationId, input.operationId),
            ),
          )
          .for("update")
          .limit(1);
        if (!existing) throw new Error("Slack post operation disappeared after conflict");
        if (
          existing.accountId !== input.accountId ||
          existing.targetKind !== input.targetKind ||
          existing.targetId !== input.targetId ||
          existing.requestDigest !== input.requestDigest ||
          existing.clientMessageId !== input.operationId
        ) {
          return { kind: "conflict" } as const;
        }
        if (existing.status === "completed") {
          return {
            kind: "completed",
            operation: mapSlackBotPostOperation(existing),
          } as const;
        }

        if (
          existing.claimHolderId &&
          existing.claimExpiresAt &&
          existing.claimExpiresAt > new Date()
        ) {
          return {
            kind: "in_progress",
            operation: mapSlackBotPostOperation(existing),
          } as const;
        }

        const nextStatus =
          existing.status === "provider_started" ? "outcome_unknown" : existing.status;
        const claimMode = nextStatus === "outcome_unknown" ? "reconcile" : "send";

        const [reclaimed] = await tx
          .update(schema.slackBotPostOperations)
          .set({
            status: nextStatus,
            claimHolderId: input.claimHolderId,
            claimExpiresAt: sql`now() + (${claimLeaseMs} * interval '1 millisecond')`,
            claimMode,
            attemptCount: sql`${schema.slackBotPostOperations.attemptCount} + 1`,
            updatedAt: sql`now()`,
          })
          .where(eq(schema.slackBotPostOperations.id, existing.id))
          .returning();
        if (!reclaimed) throw new Error("Slack post operation reclaim returned no row");
        return {
          kind: claimMode === "reconcile" ? "reconcile" : "claimed",
          operation: mapSlackBotPostOperation(reclaimed),
        } as const;
      }),
  );
}

export async function markSlackBotPostOperationProviderStarted(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    connectionId: string;
    operationId: string;
    claimHolderId: string;
  },
): Promise<boolean> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const rows = await scopedDb
        .update(schema.slackBotPostOperations)
        .set({ status: "provider_started", updatedAt: sql`now()` })
        .where(
          and(
            eq(schema.slackBotPostOperations.workspaceId, input.workspaceId),
            eq(schema.slackBotPostOperations.connectionId, input.connectionId),
            eq(schema.slackBotPostOperations.operationId, input.operationId),
            eq(schema.slackBotPostOperations.status, "pending"),
            eq(schema.slackBotPostOperations.claimMode, "send"),
            eq(schema.slackBotPostOperations.claimHolderId, input.claimHolderId),
          ),
        )
        .returning({ id: schema.slackBotPostOperations.id });
      return rows.length === 1;
    },
  );
}

export async function releaseSlackBotPostOperationClaim(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    connectionId: string;
    operationId: string;
    claimHolderId: string;
    outcomeUnknown: boolean;
    failureCode: string;
  },
): Promise<boolean> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const rows = await scopedDb
        .update(schema.slackBotPostOperations)
        .set({
          status: input.outcomeUnknown ? "outcome_unknown" : "pending",
          claimHolderId: null,
          claimExpiresAt: null,
          claimMode: null,
          lastFailureCode: input.failureCode.slice(0, 128),
          updatedAt: sql`now()`,
        })
        .where(
          and(
            eq(schema.slackBotPostOperations.workspaceId, input.workspaceId),
            eq(schema.slackBotPostOperations.connectionId, input.connectionId),
            eq(schema.slackBotPostOperations.operationId, input.operationId),
            ne(schema.slackBotPostOperations.status, "completed"),
            eq(schema.slackBotPostOperations.claimHolderId, input.claimHolderId),
          ),
        )
        .returning({ id: schema.slackBotPostOperations.id });
      return rows.length === 1;
    },
  );
}

export type CompleteSlackBotPostOperationResult =
  | {
      kind: "completed";
      operation: SlackBotPostOperation;
      newlyCompleted: boolean;
    }
  | { kind: "not_found" | "not_owned" };

/** Completion and the single success audit receipt commit atomically. */
export async function completeSlackBotPostOperation(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    connectionId: string;
    operationId: string;
    claimHolderId: string;
    slackChannelId: string;
    slackMessageTimestamp: string;
    subjectId?: string | null;
    auditMetadata: Record<string, unknown>;
  },
): Promise<CompleteSlackBotPostOperationResult> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) =>
      await scopedDb.transaction(async (txRaw) => {
        const tx = txRaw as unknown as Database;
        const [current] = await tx
          .select()
          .from(schema.slackBotPostOperations)
          .where(
            and(
              eq(schema.slackBotPostOperations.workspaceId, input.workspaceId),
              eq(schema.slackBotPostOperations.connectionId, input.connectionId),
              eq(schema.slackBotPostOperations.operationId, input.operationId),
            ),
          )
          .for("update")
          .limit(1);
        if (!current) return { kind: "not_found" } as const;
        if (current.status === "completed") {
          return {
            kind: "completed",
            operation: mapSlackBotPostOperation(current),
            newlyCompleted: false,
          } as const;
        }
        if (current.claimHolderId !== input.claimHolderId) {
          return { kind: "not_owned" } as const;
        }
        const [completed] = await tx
          .update(schema.slackBotPostOperations)
          .set({
            status: "completed",
            claimHolderId: null,
            claimExpiresAt: null,
            claimMode: null,
            lastFailureCode: null,
            slackChannelId: input.slackChannelId,
            slackMessageTimestamp: input.slackMessageTimestamp,
            completedAt: sql`now()`,
            updatedAt: sql`now()`,
          })
          .where(eq(schema.slackBotPostOperations.id, current.id))
          .returning();
        if (!completed) throw new Error("Slack post completion returned no row");
        await tx.insert(schema.auditEvents).values(
          withLosslessContentWriteVersion(
            {
              accountId: input.accountId,
              workspaceId: input.workspaceId,
              subjectId: input.subjectId ?? null,
              action: "slack_bot.message.post",
              targetType: "connection",
              targetId: input.connectionId,
              metadata: input.auditMetadata,
            },
            "metadata",
            "metadataCodecVersion",
          ),
        );
        return {
          kind: "completed",
          operation: mapSlackBotPostOperation(completed),
          newlyCompleted: true,
        } as const;
      }),
  );
}

export async function getSlackBotPostOperation(
  db: Database,
  workspaceId: string,
  connectionId: string,
  operationId: string,
): Promise<SlackBotPostOperation | null> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select()
      .from(schema.slackBotPostOperations)
      .where(
        and(
          eq(schema.slackBotPostOperations.workspaceId, workspaceId),
          eq(schema.slackBotPostOperations.connectionId, connectionId),
          eq(schema.slackBotPostOperations.operationId, operationId),
        ),
      )
      .limit(1);
    return row ? mapSlackBotPostOperation(row) : null;
  });
}

export type ClaimSlackBotUpdateOperationResult =
  | {
      kind: "claimed" | "in_progress" | "completed";
      operation: SlackBotUpdateOperation;
    }
  | { kind: "conflict" | "connection_not_found" };

export async function claimSlackBotUpdateOperation(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    connectionId: string;
    operationId: string;
    slackChannelId: string;
    slackMessageTimestamp: string;
    requestDigest: string;
    claimHolderId: string;
    claimLeaseMs: number;
  },
): Promise<ClaimSlackBotUpdateOperationResult> {
  const claimLeaseMs = Math.max(1, Math.min(Math.trunc(input.claimLeaseMs), 120_000));
  return await withRlsContext(
    db,
    input,
    async (scopedDb) =>
      await scopedDb.transaction(async (txRaw) => {
        const tx = txRaw as unknown as Database;
        const [connection] = await tx
          .select({ id: schema.connections.id })
          .from(schema.connections)
          .where(
            and(
              eq(schema.connections.accountId, input.accountId),
              eq(schema.connections.workspaceId, input.workspaceId),
              eq(schema.connections.id, input.connectionId),
            ),
          )
          .for("share")
          .limit(1);
        if (!connection) return { kind: "connection_not_found" } as const;
        const [created] = await tx
          .insert(schema.slackBotUpdateOperations)
          .values({
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            connectionId: input.connectionId,
            operationId: input.operationId,
            slackChannelId: input.slackChannelId,
            slackMessageTimestamp: input.slackMessageTimestamp,
            requestDigest: input.requestDigest,
            status: "provider_started",
            claimHolderId: input.claimHolderId,
            claimExpiresAt: sql`now() + (${claimLeaseMs} * interval '1 millisecond')`,
            attemptCount: 1,
          })
          .onConflictDoNothing({
            target: [
              schema.slackBotUpdateOperations.workspaceId,
              schema.slackBotUpdateOperations.connectionId,
              schema.slackBotUpdateOperations.operationId,
            ],
          })
          .returning();
        if (created)
          return {
            kind: "claimed",
            operation: mapSlackBotUpdateOperation(created),
          };
        const [existing] = await tx
          .select()
          .from(schema.slackBotUpdateOperations)
          .where(
            and(
              eq(schema.slackBotUpdateOperations.workspaceId, input.workspaceId),
              eq(schema.slackBotUpdateOperations.connectionId, input.connectionId),
              eq(schema.slackBotUpdateOperations.operationId, input.operationId),
            ),
          )
          .for("update")
          .limit(1);
        if (!existing) throw new Error("Slack update operation disappeared after conflict");
        if (
          existing.accountId !== input.accountId ||
          existing.slackChannelId !== input.slackChannelId ||
          existing.slackMessageTimestamp !== input.slackMessageTimestamp ||
          existing.requestDigest !== input.requestDigest
        ) {
          return { kind: "conflict" } as const;
        }
        if (existing.status === "completed") {
          return {
            kind: "completed",
            operation: mapSlackBotUpdateOperation(existing),
          };
        }
        const [reclaimed] = await tx
          .update(schema.slackBotUpdateOperations)
          .set({
            claimHolderId: input.claimHolderId,
            claimExpiresAt: sql`now() + (${claimLeaseMs} * interval '1 millisecond')`,
            attemptCount: sql`${schema.slackBotUpdateOperations.attemptCount} + 1`,
            lastFailureCode: null,
            updatedAt: sql`now()`,
          })
          .where(
            and(
              eq(schema.slackBotUpdateOperations.id, existing.id),
              or(
                isNull(schema.slackBotUpdateOperations.claimHolderId),
                lte(schema.slackBotUpdateOperations.claimExpiresAt, sql`now()`),
              ),
            ),
          )
          .returning();
        return reclaimed
          ? {
              kind: "claimed",
              operation: mapSlackBotUpdateOperation(reclaimed),
            }
          : {
              kind: "in_progress",
              operation: mapSlackBotUpdateOperation(existing),
            };
      }),
  );
}

export async function releaseSlackBotUpdateOperationClaim(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    connectionId: string;
    operationId: string;
    claimHolderId: string;
    failureCode: string;
  },
): Promise<boolean> {
  return await withRlsContext(db, input, async (scopedDb) => {
    const rows = await scopedDb
      .update(schema.slackBotUpdateOperations)
      .set({
        claimHolderId: null,
        claimExpiresAt: null,
        lastFailureCode: input.failureCode.slice(0, 128),
        updatedAt: sql`now()`,
      })
      .where(
        and(
          eq(schema.slackBotUpdateOperations.workspaceId, input.workspaceId),
          eq(schema.slackBotUpdateOperations.connectionId, input.connectionId),
          eq(schema.slackBotUpdateOperations.operationId, input.operationId),
          eq(schema.slackBotUpdateOperations.status, "provider_started"),
          eq(schema.slackBotUpdateOperations.claimHolderId, input.claimHolderId),
        ),
      )
      .returning({ id: schema.slackBotUpdateOperations.id });
    return rows.length === 1;
  });
}

export async function completeSlackBotUpdateOperation(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    connectionId: string;
    operationId: string;
    claimHolderId: string;
    subjectId?: string | null;
    auditMetadata: Record<string, unknown>;
  },
): Promise<"completed" | "not_found" | "not_owned"> {
  return await withRlsContext(
    db,
    input,
    async (scopedDb) =>
      await scopedDb.transaction(async (txRaw) => {
        const tx = txRaw as unknown as Database;
        const [current] = await tx
          .select()
          .from(schema.slackBotUpdateOperations)
          .where(
            and(
              eq(schema.slackBotUpdateOperations.workspaceId, input.workspaceId),
              eq(schema.slackBotUpdateOperations.connectionId, input.connectionId),
              eq(schema.slackBotUpdateOperations.operationId, input.operationId),
            ),
          )
          .for("update")
          .limit(1);
        if (!current) return "not_found" as const;
        if (current.status === "completed") return "completed" as const;
        if (current.claimHolderId !== input.claimHolderId) return "not_owned" as const;
        await tx
          .update(schema.slackBotUpdateOperations)
          .set({
            status: "completed",
            claimHolderId: null,
            claimExpiresAt: null,
            lastFailureCode: null,
            completedAt: sql`now()`,
            updatedAt: sql`now()`,
          })
          .where(eq(schema.slackBotUpdateOperations.id, current.id));
        await tx.insert(schema.auditEvents).values(
          withLosslessContentWriteVersion(
            {
              accountId: input.accountId,
              workspaceId: input.workspaceId,
              subjectId: input.subjectId ?? null,
              action: "slack_bot.message.update",
              targetType: "connection",
              targetId: input.connectionId,
              metadata: input.auditMetadata,
            },
            "metadata",
            "metadataCodecVersion",
          ),
        );
        return "completed" as const;
      }),
  );
}

export type ClaimSlackBotDeleteOperationResult =
  | {
      kind: "claimed" | "reconcile" | "in_progress" | "completed";
      operation: SlackBotDeleteOperation;
    }
  | { kind: "conflict" | "connection_not_found" };

export async function claimSlackBotDeleteOperation(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    connectionId: string;
    operationId: string;
    principalType: "subject" | "service";
    principalId: string;
    toolName: "slack_bot_delete_message";
    channelId: string;
    messageTimestamp: string;
    requestDigest: string;
    claimHolderId: string;
    claimLeaseMs: number;
    /**
     * A row whose principal, tool, channel and timestamp all match is the same
     * request whatever its digest. The digest hashes those same fields plus the
     * operationId's spelling, which a UUID key does not distinguish.
     */
    matchRequestFields?: boolean;
  },
): Promise<ClaimSlackBotDeleteOperationResult> {
  if (input.toolName !== "slack_bot_delete_message") {
    return { kind: "conflict" };
  }
  const claimLeaseMs = Math.max(1, Math.min(Math.trunc(input.claimLeaseMs), 120_000));
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) =>
      await scopedDb.transaction(async (txRaw) => {
        const tx = txRaw as unknown as Database;
        const [connection] = await tx
          .select({ id: schema.connections.id })
          .from(schema.connections)
          .where(
            and(
              eq(schema.connections.accountId, input.accountId),
              eq(schema.connections.workspaceId, input.workspaceId),
              eq(schema.connections.id, input.connectionId),
            ),
          )
          .for("share")
          .limit(1);
        if (!connection) return { kind: "connection_not_found" } as const;

        const [created] = await tx
          .insert(schema.slackBotDeleteOperations)
          .values({
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            connectionId: input.connectionId,
            operationId: input.operationId,
            principalType: input.principalType,
            principalId: input.principalId,
            toolName: input.toolName,
            channelId: input.channelId,
            messageTimestamp: input.messageTimestamp,
            requestDigest: input.requestDigest,
            status: "pending",
            claimHolderId: input.claimHolderId,
            claimExpiresAt: sql`now() + (${claimLeaseMs} * interval '1 millisecond')`,
            attemptCount: 1,
          })
          .onConflictDoNothing({
            target: [
              schema.slackBotDeleteOperations.workspaceId,
              schema.slackBotDeleteOperations.operationId,
            ],
          })
          .returning();
        if (created) {
          return {
            kind: "claimed",
            operation: mapSlackBotDeleteOperation(created),
          } as const;
        }

        const [existing] = await tx
          .select()
          .from(schema.slackBotDeleteOperations)
          .where(
            and(
              eq(schema.slackBotDeleteOperations.workspaceId, input.workspaceId),
              eq(schema.slackBotDeleteOperations.operationId, input.operationId),
            ),
          )
          .for("update")
          .limit(1);
        if (!existing) throw new Error("Slack delete operation disappeared after conflict");
        if (
          existing.accountId !== input.accountId ||
          existing.connectionId !== input.connectionId ||
          existing.principalType !== input.principalType ||
          existing.principalId !== input.principalId ||
          existing.toolName !== input.toolName ||
          existing.channelId !== input.channelId ||
          existing.messageTimestamp !== input.messageTimestamp ||
          (!input.matchRequestFields && existing.requestDigest !== input.requestDigest)
        ) {
          return { kind: "conflict" } as const;
        }
        if (existing.status === "completed") {
          return {
            kind: "completed",
            operation: mapSlackBotDeleteOperation(existing),
          } as const;
        }
        if (
          existing.claimHolderId &&
          existing.claimExpiresAt &&
          existing.claimExpiresAt > new Date()
        ) {
          return {
            kind: "in_progress",
            operation: mapSlackBotDeleteOperation(existing),
          } as const;
        }
        const nextStatus =
          existing.status === "provider_started" ? "outcome_unknown" : existing.status;
        const [reclaimed] = await tx
          .update(schema.slackBotDeleteOperations)
          .set({
            status: nextStatus,
            claimHolderId: input.claimHolderId,
            claimExpiresAt: sql`now() + (${claimLeaseMs} * interval '1 millisecond')`,
            attemptCount: sql`${schema.slackBotDeleteOperations.attemptCount} + 1`,
            updatedAt: sql`now()`,
          })
          .where(eq(schema.slackBotDeleteOperations.id, existing.id))
          .returning();
        if (!reclaimed) throw new Error("Slack delete operation reclaim returned no row");
        return {
          kind: nextStatus === "outcome_unknown" ? "reconcile" : "claimed",
          operation: mapSlackBotDeleteOperation(reclaimed),
        } as const;
      }),
  );
}

export async function markSlackBotDeleteOperationProviderStarted(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    connectionId: string;
    operationId: string;
    claimHolderId: string;
  },
): Promise<boolean> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const rows = await scopedDb
        .update(schema.slackBotDeleteOperations)
        .set({ status: "provider_started", updatedAt: sql`now()` })
        .where(
          and(
            eq(schema.slackBotDeleteOperations.workspaceId, input.workspaceId),
            eq(schema.slackBotDeleteOperations.connectionId, input.connectionId),
            eq(schema.slackBotDeleteOperations.operationId, input.operationId),
            eq(schema.slackBotDeleteOperations.claimHolderId, input.claimHolderId),
            or(
              eq(schema.slackBotDeleteOperations.status, "pending"),
              eq(schema.slackBotDeleteOperations.status, "outcome_unknown"),
            ),
          ),
        )
        .returning({ id: schema.slackBotDeleteOperations.id });
      return rows.length === 1;
    },
  );
}

export async function releaseSlackBotDeleteOperationClaim(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    connectionId: string;
    operationId: string;
    claimHolderId: string;
    outcomeUnknown: boolean;
    failureCode: string;
  },
): Promise<boolean> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const rows = await scopedDb
        .update(schema.slackBotDeleteOperations)
        .set({
          status: input.outcomeUnknown ? "outcome_unknown" : "pending",
          claimHolderId: null,
          claimExpiresAt: null,
          lastFailureCode: input.failureCode.slice(0, 128),
          updatedAt: sql`now()`,
        })
        .where(
          and(
            eq(schema.slackBotDeleteOperations.workspaceId, input.workspaceId),
            eq(schema.slackBotDeleteOperations.connectionId, input.connectionId),
            eq(schema.slackBotDeleteOperations.operationId, input.operationId),
            ne(schema.slackBotDeleteOperations.status, "completed"),
            eq(schema.slackBotDeleteOperations.claimHolderId, input.claimHolderId),
          ),
        )
        .returning({ id: schema.slackBotDeleteOperations.id });
      return rows.length === 1;
    },
  );
}

export type CompleteSlackBotDeleteOperationResult =
  | {
      kind: "completed";
      operation: SlackBotDeleteOperation;
      newlyCompleted: boolean;
    }
  | { kind: "not_found" | "not_owned" };

export async function completeSlackBotDeleteOperation(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    connectionId: string;
    operationId: string;
    claimHolderId: string;
    slackChannelId: string;
    slackMessageTimestamp: string;
    subjectId?: string | null;
    auditMetadata: Record<string, unknown>;
  },
): Promise<CompleteSlackBotDeleteOperationResult> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) =>
      await scopedDb.transaction(async (txRaw) => {
        const tx = txRaw as unknown as Database;
        const [current] = await tx
          .select()
          .from(schema.slackBotDeleteOperations)
          .where(
            and(
              eq(schema.slackBotDeleteOperations.workspaceId, input.workspaceId),
              eq(schema.slackBotDeleteOperations.connectionId, input.connectionId),
              eq(schema.slackBotDeleteOperations.operationId, input.operationId),
            ),
          )
          .for("update")
          .limit(1);
        if (!current) return { kind: "not_found" } as const;
        if (current.status === "completed") {
          return {
            kind: "completed",
            operation: mapSlackBotDeleteOperation(current),
            newlyCompleted: false,
          } as const;
        }
        if (current.claimHolderId !== input.claimHolderId) {
          return { kind: "not_owned" } as const;
        }
        const [completed] = await tx
          .update(schema.slackBotDeleteOperations)
          .set({
            status: "completed",
            claimHolderId: null,
            claimExpiresAt: null,
            lastFailureCode: null,
            slackChannelId: input.slackChannelId,
            slackMessageTimestamp: input.slackMessageTimestamp,
            completedAt: sql`now()`,
            updatedAt: sql`now()`,
          })
          .where(eq(schema.slackBotDeleteOperations.id, current.id))
          .returning();
        if (!completed) throw new Error("Slack delete completion returned no row");
        await tx.insert(schema.auditEvents).values(
          withLosslessContentWriteVersion(
            {
              accountId: input.accountId,
              workspaceId: input.workspaceId,
              subjectId: input.subjectId ?? null,
              action: "slack_bot.message.delete",
              targetType: "connection",
              targetId: input.connectionId,
              metadata: input.auditMetadata,
            },
            "metadata",
            "metadataCodecVersion",
          ),
        );
        return {
          kind: "completed",
          operation: mapSlackBotDeleteOperation(completed),
          newlyCompleted: true,
        } as const;
      }),
  );
}

export async function getSlackBotDeleteOperation(
  db: Database,
  workspaceId: string,
  connectionId: string,
  operationId: string,
): Promise<SlackBotDeleteOperation | null> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select()
      .from(schema.slackBotDeleteOperations)
      .where(
        and(
          eq(schema.slackBotDeleteOperations.workspaceId, workspaceId),
          eq(schema.slackBotDeleteOperations.connectionId, connectionId),
          eq(schema.slackBotDeleteOperations.operationId, operationId),
        ),
      )
      .limit(1);
    return row ? mapSlackBotDeleteOperation(row) : null;
  });
}

function mapSlackBotPostOperation(
  row: typeof schema.slackBotPostOperations.$inferSelect,
): SlackBotPostOperation {
  return {
    id: row.id,
    accountId: row.accountId,
    workspaceId: row.workspaceId,
    connectionId: row.connectionId,
    operationId: row.operationId,
    clientMessageId: row.clientMessageId,
    targetKind: row.targetKind,
    targetId: row.targetId,
    requestDigest: row.requestDigest,
    status: row.status,
    claimHolderId: row.claimHolderId,
    claimExpiresAt: row.claimExpiresAt,
    claimMode: row.claimMode,
    attemptCount: row.attemptCount,
    lastFailureCode: row.lastFailureCode,
    slackChannelId: row.slackChannelId,
    slackMessageTimestamp: row.slackMessageTimestamp,
    completedAt: row.completedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function mapSlackBotUpdateOperation(
  row: typeof schema.slackBotUpdateOperations.$inferSelect,
): SlackBotUpdateOperation {
  return {
    id: row.id,
    accountId: row.accountId,
    workspaceId: row.workspaceId,
    connectionId: row.connectionId,
    operationId: row.operationId,
    slackChannelId: row.slackChannelId,
    slackMessageTimestamp: row.slackMessageTimestamp,
    requestDigest: row.requestDigest,
    status: row.status,
    claimHolderId: row.claimHolderId,
    claimExpiresAt: row.claimExpiresAt,
    attemptCount: row.attemptCount,
    lastFailureCode: row.lastFailureCode,
    completedAt: row.completedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function mapSlackBotDeleteOperation(
  row: typeof schema.slackBotDeleteOperations.$inferSelect,
): SlackBotDeleteOperation {
  return {
    id: row.id,
    accountId: row.accountId,
    workspaceId: row.workspaceId,
    connectionId: row.connectionId,
    operationId: row.operationId,
    principalType: row.principalType,
    principalId: row.principalId,
    toolName: row.toolName as "slack_bot_delete_message",
    channelId: row.channelId,
    messageTimestamp: row.messageTimestamp,
    requestDigest: row.requestDigest,
    status: row.status,
    claimHolderId: row.claimHolderId,
    claimExpiresAt: row.claimExpiresAt,
    attemptCount: row.attemptCount,
    lastFailureCode: row.lastFailureCode,
    slackChannelId: row.slackChannelId,
    slackMessageTimestamp: row.slackMessageTimestamp,
    completedAt: row.completedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}
