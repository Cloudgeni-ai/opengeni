import { and, desc, eq, isNull, lte, or, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, withRlsContext } from "../database";
import { fromPostgresLosslessJson } from "../lossless-json";
import { databaseErrorCode } from "../machines/enrollment-finalization";
import type { SlackInteraction, SlackInteractionProgressDelivery } from "./installations";
import { mapSlackInteraction } from "./interactions";
import { slackRowDate, slackRowNumber, slackRowString } from "./row-values";

export type SlackInteractionProgressClaim =
  | {
      kind: "claimed";
      created: boolean;
      progressCount: number;
      delivery: SlackInteractionProgressDelivery;
    }
  | { kind: "limit_reached"; progressCount: number }
  | { kind: "not_owned" };

export type SlackInteractionProgressDeliveryEvidence = {
  sessionEventSequence: number;
  operationId: string;
  text: string;
  turnId: string | null;
};

/**
 * Read the at-most-three durable progress identities for terminal-delivery
 * reconciliation. A reserved operation may still be provider-started after a
 * response loss, so callers must retry the same operation id rather than
 * inventing a second final post.
 */
export async function listSlackInteractionProgressDeliveryEvidence(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    interactionId: string;
    sessionId: string;
  },
): Promise<SlackInteractionProgressDeliveryEvidence[]> {
  return await withRlsContext(db, input, async (scopedDb) => {
    const rows = await scopedDb
      .select({
        sessionEventSequence: schema.slackInteractionProgressDeliveries.sessionEventSequence,
        operationId: schema.slackInteractionProgressDeliveries.operationId,
        payload: schema.sessionEvents.payload,
        payloadCodecVersion: schema.sessionEvents.payloadCodecVersion,
        turnId: schema.sessionEvents.turnId,
      })
      .from(schema.slackInteractionProgressDeliveries)
      .innerJoin(
        schema.sessionEvents,
        and(
          eq(
            schema.sessionEvents.workspaceId,
            schema.slackInteractionProgressDeliveries.workspaceId,
          ),
          eq(schema.sessionEvents.sessionId, input.sessionId),
          eq(
            schema.sessionEvents.sequence,
            schema.slackInteractionProgressDeliveries.sessionEventSequence,
          ),
        ),
      )
      .where(
        and(
          eq(schema.slackInteractionProgressDeliveries.accountId, input.accountId),
          eq(schema.slackInteractionProgressDeliveries.workspaceId, input.workspaceId),
          eq(schema.slackInteractionProgressDeliveries.interactionId, input.interactionId),
          eq(schema.sessionEvents.type, "agent.message.completed"),
          or(
            isNull(schema.sessionEvents.turnAssociation),
            eq(schema.sessionEvents.turnAssociation, "current"),
          ),
          isNull(schema.sessionEvents.duplicateOfEventId),
        ),
      )
      .orderBy(desc(schema.slackInteractionProgressDeliveries.sessionEventSequence))
      .limit(3);
    return rows.map((row) => {
      const payload = fromPostgresLosslessJson(row.payload, row.payloadCodecVersion);
      const text =
        payload && typeof payload === "object" && !Array.isArray(payload)
          ? (payload as Record<string, unknown>).text
          : null;
      return {
        sessionEventSequence: row.sessionEventSequence,
        operationId: row.operationId,
        text: typeof text === "string" ? text : "",
        turnId: row.turnId,
      };
    });
  });
}

/**
 * Reserve one globally bounded progress slot before any Slack provider call.
 * The interaction row lock serializes replicas and expired delivery claim
 * successors; the event row preserves one operation UUID across every retry.
 */
export async function claimSlackInteractionProgressDelivery(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    interactionId: string;
    claimHolderId: string;
    sessionEventSequence: number;
    maxProgress: number;
  },
): Promise<SlackInteractionProgressClaim> {
  if (
    !Number.isSafeInteger(input.sessionEventSequence) ||
    input.sessionEventSequence < 1 ||
    !Number.isSafeInteger(input.maxProgress) ||
    input.maxProgress < 1 ||
    input.maxProgress > 3
  ) {
    throw new RangeError("invalid Slack progress delivery claim bounds");
  }
  return await withRlsContext(db, input, async (scopedDb) => {
    const [interaction] = await scopedDb
      .select({
        progressCount: schema.slackInteractions.progressCount,
        deliveryClaimHolderId: schema.slackInteractions.deliveryClaimHolderId,
        terminalDeliveryState: schema.slackInteractions.terminalDeliveryState,
      })
      .from(schema.slackInteractions)
      .where(
        and(
          eq(schema.slackInteractions.id, input.interactionId),
          eq(schema.slackInteractions.accountId, input.accountId),
          eq(schema.slackInteractions.workspaceId, input.workspaceId),
        ),
      )
      .for("update")
      .limit(1);
    if (
      !interaction ||
      interaction.deliveryClaimHolderId !== input.claimHolderId ||
      interaction.terminalDeliveryState !== "open"
    ) {
      return { kind: "not_owned" };
    }

    const [existing] = await scopedDb
      .select()
      .from(schema.slackInteractionProgressDeliveries)
      .where(
        and(
          eq(schema.slackInteractionProgressDeliveries.interactionId, input.interactionId),
          eq(
            schema.slackInteractionProgressDeliveries.sessionEventSequence,
            input.sessionEventSequence,
          ),
        ),
      )
      .limit(1);
    if (existing) {
      return {
        kind: "claimed",
        created: false,
        progressCount: interaction.progressCount,
        delivery: mapSlackInteractionProgressDelivery(existing),
      };
    }
    if (interaction.progressCount >= input.maxProgress) {
      return {
        kind: "limit_reached",
        progressCount: interaction.progressCount,
      };
    }

    const slot = interaction.progressCount + 1;
    const [delivery] = await scopedDb
      .insert(schema.slackInteractionProgressDeliveries)
      .values({
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        interactionId: input.interactionId,
        sessionEventSequence: input.sessionEventSequence,
        slot,
        operationId: crypto.randomUUID(),
      })
      .returning();
    if (!delivery) throw new Error("Slack progress delivery claim returned no row");
    const [updated] = await scopedDb
      .update(schema.slackInteractions)
      .set({ progressCount: slot, updatedAt: sql`now()` })
      .where(
        and(
          eq(schema.slackInteractions.id, input.interactionId),
          eq(schema.slackInteractions.deliveryClaimHolderId, input.claimHolderId),
          eq(schema.slackInteractions.progressCount, interaction.progressCount),
        ),
      )
      .returning({ progressCount: schema.slackInteractions.progressCount });
    if (!updated) throw new Error("Slack progress delivery lost its durable interaction claim");
    return {
      kind: "claimed",
      created: true,
      progressCount: updated.progressCount,
      delivery: mapSlackInteractionProgressDelivery(delivery),
    };
  });
}

export async function claimSlackInteractionDelivery(
  db: Database,
  claimHolderId: string,
  claimLeaseMs: number,
): Promise<SlackInteraction | null> {
  const rows = await db.execute<typeof schema.slackInteractions.$inferSelect>(
    sql`select * from opengeni_private.claim_slack_interaction_delivery(${claimHolderId}::uuid, ${claimLeaseMs})`,
  );
  return rows[0] ? mapSlackInteraction(rows[0]) : null;
}

/**
 * Whether any Slack thread waits for its chat's answer (migration 1711). The
 * delivery pump claims every second while one does: an answer becomes due when
 * the chat writes an event, which sends no queue hint. Null when the check is
 * unavailable (a database before 1711, or before 1715 grants it, or a
 * read-only transaction under a migration owner without BYPASSRLS, where the
 * check writes its capability; see migration 1721).
 */
export async function slackInteractionDeliveryOpen(db: Database): Promise<boolean | null> {
  try {
    const rows = await db.execute<{ open: boolean }>(
      sql`select opengeni_private.slack_interaction_delivery_open_v1() as open`,
    );
    return rows[0]?.open ?? null;
  } catch (error) {
    const code = databaseErrorCode(error);
    if (code === "42883" || code === "42501" || code === "25006") return null;
    throw error;
  }
}

export async function reopenSlackInteractionDelivery(
  db: Database,
  input: Pick<SlackInteraction, "id" | "accountId" | "workspaceId">,
): Promise<boolean> {
  return await withRlsContext(db, input, async (scopedDb) => {
    const rows = await scopedDb
      .update(schema.slackInteractions)
      .set({
        terminalDeliveryState: "open",
        deliveryAttemptCount: 0,
        deliveryRetryAt: null,
        deliveryLastErrorCode: null,
        updatedAt: sql`now()`,
      })
      .where(eq(schema.slackInteractions.id, input.id))
      .returning({ id: schema.slackInteractions.id });
    return rows.length === 1;
  });
}

/**
 * Reopen a settled Slack thread delivery so the chat's next answer posts in
 * the thread again, skipping everything up to `afterSequence` (what the chat
 * did elsewhere meanwhile). Used when a one-time automation wakes a chat that
 * started in Slack, with `afterSequence` just before the wake's
 * `system.update.pending` event. A delivery that is still open (an earlier
 * answer is still being delivered) is marked instead: when a pass settles a
 * turn, it stays open while the wake still waits for a turn or went to a turn
 * that has not ended yet, and closes as usual once the wake's turn ended (see
 * closeSlackInteractionDelivery). Returns "reopened", "marked", or null when
 * the delivery is gone.
 */
export async function reopenSlackInteractionDeliveryAfter(
  db: Database,
  input: Pick<SlackInteraction, "id" | "accountId" | "workspaceId"> & { afterSequence: number },
): Promise<"reopened" | "marked" | null> {
  const afterSequence = Math.max(0, Math.trunc(input.afterSequence));
  return await withRlsContext(db, input, async (scopedDb) => {
    const reopenSettled = async () =>
      await scopedDb
        .update(schema.slackInteractions)
        .set({
          terminalDeliveryState: "open",
          deliveryReopenAfterSequence: null,
          deliveryAttemptCount: 0,
          deliveryRetryAt: null,
          deliveryLastErrorCode: null,
          lastDeliveredSessionEventSequence: sql`greatest(${schema.slackInteractions.lastDeliveredSessionEventSequence}, ${afterSequence})`,
          updatedAt: sql`now()`,
        })
        .where(
          and(
            eq(schema.slackInteractions.id, input.id),
            sql`${schema.slackInteractions.terminalDeliveryState} <> 'open'`,
          ),
        )
        .returning({ id: schema.slackInteractions.id });
    if ((await reopenSettled()).length === 1) return "reopened";
    const marked = await scopedDb
      .update(schema.slackInteractions)
      .set({
        deliveryReopenAfterSequence: sql`greatest(coalesce(${schema.slackInteractions.deliveryReopenAfterSequence}, 0), ${afterSequence})`,
        updatedAt: sql`now()`,
      })
      .where(
        and(
          eq(schema.slackInteractions.id, input.id),
          eq(schema.slackInteractions.terminalDeliveryState, "open"),
        ),
      )
      .returning({ id: schema.slackInteractions.id });
    if (marked.length === 1) return "marked";
    // It settled between the two statements: reopen it now.
    return (await reopenSettled()).length === 1 ? "reopened" : null;
  });
}

export async function advanceSlackInteractionDelivery(
  db: Database,
  input: Pick<SlackInteraction, "id" | "accountId" | "workspaceId"> & {
    claimHolderId: string;
    sequence: number;
    ackSlackMessageTs?: string | null;
  },
): Promise<boolean> {
  return await withRlsContext(db, input, async (scopedDb) => {
    const rows = await scopedDb
      .update(schema.slackInteractions)
      .set({
        lastDeliveredSessionEventSequence: input.sequence,
        ...(input.ackSlackMessageTs !== undefined
          ? { ackSlackMessageTs: input.ackSlackMessageTs }
          : {}),
        deliveryAttemptCount: 0,
        deliveryRetryAt: null,
        deliveryLastErrorCode: null,
        updatedAt: sql`now()`,
      })
      .where(
        and(
          eq(schema.slackInteractions.id, input.id),
          eq(schema.slackInteractions.deliveryClaimHolderId, input.claimHolderId),
          lte(schema.slackInteractions.lastDeliveredSessionEventSequence, input.sequence),
        ),
      )
      .returning({ id: schema.slackInteractions.id });
    return rows.length === 1;
  });
}

export async function releaseSlackInteractionDelivery(
  db: Database,
  input: Pick<SlackInteraction, "id" | "accountId" | "workspaceId"> & {
    claimHolderId: string;
  },
): Promise<boolean> {
  return await withRlsContext(db, input, async (scopedDb) => {
    const rows = await scopedDb
      .update(schema.slackInteractions)
      .set({
        deliveryClaimHolderId: null,
        deliveryClaimExpiresAt: null,
        updatedAt: sql`now()`,
      })
      .where(
        and(
          eq(schema.slackInteractions.id, input.id),
          eq(schema.slackInteractions.deliveryClaimHolderId, input.claimHolderId),
        ),
      )
      .returning({ id: schema.slackInteractions.id });
    return rows.length === 1;
  });
}

export async function deferSlackInteractionDelivery(
  db: Database,
  input: Pick<SlackInteraction, "id" | "accountId" | "workspaceId"> & {
    claimHolderId: string;
    retryAt: Date;
    errorCode: string;
  },
): Promise<boolean> {
  return await withRlsContext(db, input, async (scopedDb) => {
    const rows = await scopedDb
      .update(schema.slackInteractions)
      .set({
        deliveryClaimHolderId: null,
        deliveryClaimExpiresAt: null,
        deliveryRetryAt: input.retryAt,
        deliveryLastErrorCode: input.errorCode.slice(0, 128),
        updatedAt: sql`now()`,
      })
      .where(
        and(
          eq(schema.slackInteractions.id, input.id),
          eq(schema.slackInteractions.deliveryClaimHolderId, input.claimHolderId),
        ),
      )
      .returning({ id: schema.slackInteractions.id });
    return rows.length === 1;
  });
}

export async function closeSlackInteractionDelivery(
  db: Database,
  input: Pick<SlackInteraction, "id" | "accountId" | "workspaceId"> & {
    claimHolderId: string;
    sequence: number;
    state: Exclude<SlackInteraction["terminalDeliveryState"], "open">;
    errorCode?: string | null;
    /**
     * The pass settled a turn (its terminal event is at or before `sequence`).
     * If a wake was marked meanwhile (see reopenSlackInteractionDeliveryAfter)
     * and its update is still pending, or went to a turn that has not ended
     * by `sequence`, the delivery stays open for the woken answer, skipping to
     * the wake. A wake whose turn already ended here closes as usual. The
     * database decides that (trigger slack_interactions_delivery_stays_open_for_wake_v1,
     * migration 1532), so every release's close behaves the same; a close
     * with an `errorCode` (a failed delivery) always closes. Kept for callers.
     */
    settledTurn?: boolean;
  },
): Promise<boolean> {
  return await withRlsContext(db, input, async (scopedDb) => {
    const rows = await scopedDb
      .update(schema.slackInteractions)
      .set({
        lastDeliveredSessionEventSequence: input.sequence,
        terminalDeliveryState: input.state,
        deliveryReopenAfterSequence: null,
        deliveryClaimHolderId: null,
        deliveryClaimExpiresAt: null,
        deliveryRetryAt: null,
        deliveryLastErrorCode: input.errorCode?.slice(0, 128) ?? null,
        updatedAt: sql`now()`,
      })
      .where(
        and(
          eq(schema.slackInteractions.id, input.id),
          eq(schema.slackInteractions.deliveryClaimHolderId, input.claimHolderId),
        ),
      )
      .returning({ id: schema.slackInteractions.id });
    return rows.length === 1;
  });
}

function mapSlackInteractionProgressDelivery(
  row: typeof schema.slackInteractionProgressDeliveries.$inferSelect | Record<string, unknown>,
): SlackInteractionProgressDelivery {
  return {
    id: slackRowString(row, "id", "id"),
    accountId: slackRowString(row, "accountId", "account_id"),
    workspaceId: slackRowString(row, "workspaceId", "workspace_id"),
    interactionId: slackRowString(row, "interactionId", "interaction_id"),
    sessionEventSequence: slackRowNumber(row, "sessionEventSequence", "session_event_sequence"),
    slot: slackRowNumber(row, "slot", "slot"),
    operationId: slackRowString(row, "operationId", "operation_id"),
    createdAt: slackRowDate(row, "createdAt", "created_at"),
  };
}
