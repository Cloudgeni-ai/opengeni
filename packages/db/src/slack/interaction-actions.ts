import { and, asc, eq, inArray, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, withRlsContext } from "../database";
import type {
  SlackInteraction,
  SlackInteractionActionHandle,
  SlackInteractionActionKind,
} from "./installations";

export async function reserveSlackInteractionActionHandles(
  db: Database,
  input: {
    interaction: Pick<
      SlackInteraction,
      | "id"
      | "accountId"
      | "workspaceId"
      | "connectionId"
      | "sessionId"
      | "owningSubjectId"
      | "initiatingSlackUserId"
    >;
    sessionEventSequence: number;
    messageOperationId: string;
    expiresAt: Date;
    actions: Array<{
      actionKind: SlackInteractionActionKind;
      actionKey: string;
      targetId?: string | null;
      targetValue?: string | null;
    }>;
  },
): Promise<SlackInteractionActionHandle[]> {
  if (
    !input.interaction.sessionId ||
    !input.interaction.initiatingSlackUserId ||
    !Number.isSafeInteger(input.sessionEventSequence) ||
    input.sessionEventSequence < 0 ||
    input.actions.length < 1 ||
    input.actions.length > 25
  ) {
    throw new RangeError("invalid Slack action handle reservation");
  }
  const sessionId = input.interaction.sessionId;
  const initiatingSlackUserId = input.interaction.initiatingSlackUserId;
  if (!sessionId || !initiatingSlackUserId) {
    throw new RangeError("Slack action handle reservation requires a bound requester");
  }
  return await withRlsContext(
    db,
    input.interaction,
    async (scopedDb) =>
      await scopedDb.transaction(async (txRaw) => {
        const tx = txRaw as unknown as Database;
        const [interaction] = await tx
          .select()
          .from(schema.slackInteractions)
          .where(
            and(
              eq(schema.slackInteractions.accountId, input.interaction.accountId),
              eq(schema.slackInteractions.workspaceId, input.interaction.workspaceId),
              eq(schema.slackInteractions.id, input.interaction.id),
            ),
          )
          .for("update")
          .limit(1);
        if (
          !interaction ||
          interaction.connectionId !== input.interaction.connectionId ||
          interaction.sessionId !== input.interaction.sessionId ||
          interaction.owningSubjectId !== input.interaction.owningSubjectId ||
          interaction.initiatingSlackUserId !== input.interaction.initiatingSlackUserId
        ) {
          throw new Error("Slack interaction action authority changed");
        }
        for (const action of input.actions) {
          await tx
            .insert(schema.slackInteractionActionHandles)
            .values({
              accountId: input.interaction.accountId,
              workspaceId: input.interaction.workspaceId,
              connectionId: input.interaction.connectionId,
              interactionId: input.interaction.id,
              sessionId,
              sessionEventSequence: input.sessionEventSequence,
              actionKind: action.actionKind,
              actionKey: action.actionKey,
              targetId: action.targetId ?? null,
              targetValue: action.targetValue ?? null,
              authorizedSubjectId: input.interaction.owningSubjectId,
              authorizedSlackUserId: initiatingSlackUserId,
              messageOperationId: input.messageOperationId,
              expiresAt: input.expiresAt,
            })
            .onConflictDoNothing({
              target: [
                schema.slackInteractionActionHandles.interactionId,
                schema.slackInteractionActionHandles.sessionEventSequence,
                schema.slackInteractionActionHandles.actionKey,
              ],
            });
        }
        const rows = await tx
          .select()
          .from(schema.slackInteractionActionHandles)
          .where(
            and(
              eq(schema.slackInteractionActionHandles.interactionId, input.interaction.id),
              eq(
                schema.slackInteractionActionHandles.sessionEventSequence,
                input.sessionEventSequence,
              ),
              inArray(
                schema.slackInteractionActionHandles.actionKey,
                input.actions.map((action) => action.actionKey),
              ),
            ),
          );
        const byKey = new Map(rows.map((row) => [row.actionKey, row]));
        return input.actions.map((action) => {
          const row = byKey.get(action.actionKey);
          if (
            !row ||
            row.actionKind !== action.actionKind ||
            row.targetId !== (action.targetId ?? null) ||
            row.targetValue !== (action.targetValue ?? null) ||
            row.messageOperationId !== input.messageOperationId
          ) {
            throw new Error("Slack action handle identity conflict");
          }
          return mapSlackInteractionActionHandle(row);
        });
      }),
  );
}

export async function getSlackInteractionActionHandle(
  db: Database,
  input: { accountId: string; workspaceId: string; handleId: string },
): Promise<SlackInteractionActionHandle | null> {
  return await withRlsContext(db, input, async (scopedDb) => {
    const [row] = await scopedDb
      .select()
      .from(schema.slackInteractionActionHandles)
      .where(
        and(
          eq(schema.slackInteractionActionHandles.accountId, input.accountId),
          eq(schema.slackInteractionActionHandles.workspaceId, input.workspaceId),
          eq(schema.slackInteractionActionHandles.id, input.handleId),
        ),
      )
      .limit(1);
    return row ? mapSlackInteractionActionHandle(row) : null;
  });
}

/**
 * The still-pending handles one interaction rendered on one exact message,
 * oldest first. The message is identified by the post operation that created
 * it, which is what every handle on it carries as `messageOperationId`.
 */
export async function listPendingSlackInteractionMessageActionHandles(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    interactionId: string;
    messageOperationId: string;
  },
): Promise<SlackInteractionActionHandle[]> {
  return await withRlsContext(db, input, async (scopedDb) => {
    const rows = await scopedDb
      .select()
      .from(schema.slackInteractionActionHandles)
      .where(
        and(
          eq(schema.slackInteractionActionHandles.accountId, input.accountId),
          eq(schema.slackInteractionActionHandles.workspaceId, input.workspaceId),
          eq(schema.slackInteractionActionHandles.interactionId, input.interactionId),
          eq(schema.slackInteractionActionHandles.messageOperationId, input.messageOperationId),
          eq(schema.slackInteractionActionHandles.status, "pending"),
        ),
      )
      .orderBy(
        asc(schema.slackInteractionActionHandles.createdAt),
        asc(schema.slackInteractionActionHandles.id),
      );
    return rows.map(mapSlackInteractionActionHandle);
  });
}

export async function settleSlackInteractionActionHandles(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    handleId: string;
    result: string;
    stale?: boolean;
    /**
     * Settle every other pending handle rendered on the same message as
     * superseded (the default: one card, one decision). A message whose single
     * button is replaced in place by a freshly reserved one (Stop becoming
     * Resume) passes false, so the replacement stays pending.
     */
    supersedeSiblings?: boolean;
  },
): Promise<SlackInteractionActionHandle | null> {
  return await withRlsContext(
    db,
    input,
    async (scopedDb) =>
      await scopedDb.transaction(async (txRaw) => {
        const tx = txRaw as unknown as Database;
        const [current] = await tx
          .select()
          .from(schema.slackInteractionActionHandles)
          .where(
            and(
              eq(schema.slackInteractionActionHandles.accountId, input.accountId),
              eq(schema.slackInteractionActionHandles.workspaceId, input.workspaceId),
              eq(schema.slackInteractionActionHandles.id, input.handleId),
            ),
          )
          .for("update")
          .limit(1);
        if (!current) return null;
        if (current.status === "pending") {
          if (input.supersedeSiblings !== false) {
            await tx
              .update(schema.slackInteractionActionHandles)
              .set({
                status: "stale",
                result: "superseded",
                completedAt: sql`now()`,
                updatedAt: sql`now()`,
              })
              .where(
                and(
                  eq(
                    schema.slackInteractionActionHandles.messageOperationId,
                    current.messageOperationId,
                  ),
                  eq(schema.slackInteractionActionHandles.status, "pending"),
                ),
              );
          }
          const [settled] = await tx
            .update(schema.slackInteractionActionHandles)
            .set({
              status: input.stale ? "stale" : "completed",
              result: input.result.slice(0, 64),
              completedAt: sql`now()`,
              updatedAt: sql`now()`,
            })
            .where(eq(schema.slackInteractionActionHandles.id, current.id))
            .returning();
          return settled ? mapSlackInteractionActionHandle(settled) : null;
        }
        return mapSlackInteractionActionHandle(current);
      }),
  );
}

function mapSlackInteractionActionHandle(
  row: typeof schema.slackInteractionActionHandles.$inferSelect,
): SlackInteractionActionHandle {
  return {
    id: row.id,
    accountId: row.accountId,
    workspaceId: row.workspaceId,
    connectionId: row.connectionId,
    interactionId: row.interactionId,
    sessionId: row.sessionId,
    sessionEventSequence: row.sessionEventSequence,
    actionKind: row.actionKind,
    actionKey: row.actionKey,
    targetId: row.targetId,
    targetValue: row.targetValue,
    authorizedSubjectId: row.authorizedSubjectId,
    authorizedSlackUserId: row.authorizedSlackUserId,
    messageOperationId: row.messageOperationId,
    status: row.status,
    result: row.result,
    expiresAt: row.expiresAt,
    completedAt: row.completedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}
