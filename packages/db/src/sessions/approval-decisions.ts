import { McpElicitationApprovalRequest } from "@opengeni/contracts";
import { and, asc, desc, eq, gt, lte, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, withWorkspaceRls } from "../database";
import { sessionEventPayloadRecord } from "./turn-metadata";

/** One approval's identity for one question round; rounds only for MCP questions. */
export function approvalDecisionKey(approvalId: string | null, round: number | undefined): string {
  return `${approvalId ?? ""}\u0000${round ?? ""}`;
}

/** A recorded approval decision: the call it decides and the decision payload. */
export type TurnApprovalDecision = {
  eventId: string;
  sequence: number;
  approvalId: string;
  /** The question round it answers or declined; none for an approval without one. */
  elicitationRound?: number;
  payload: Record<string, unknown>;
};

async function turnApprovalDecisionsTx(
  tx: Database,
  input: {
    workspaceId: string;
    sessionId: string;
    turnId: string;
    afterSequence?: number;
    throughSequence?: number;
  },
): Promise<TurnApprovalDecision[]> {
  const rows = await tx
    .select({
      id: schema.sessionEvents.id,
      sequence: schema.sessionEvents.sequence,
      payload: schema.sessionEvents.payload,
      payloadCodecVersion: schema.sessionEvents.payloadCodecVersion,
    })
    .from(schema.sessionEvents)
    .where(
      and(
        eq(schema.sessionEvents.workspaceId, input.workspaceId),
        eq(schema.sessionEvents.sessionId, input.sessionId),
        eq(schema.sessionEvents.type, "user.approvalDecision"),
        eq(schema.sessionEvents.turnId, input.turnId),
        ...(input.afterSequence !== undefined
          ? [gt(schema.sessionEvents.sequence, input.afterSequence)]
          : []),
        ...(input.throughSequence !== undefined
          ? [lte(schema.sessionEvents.sequence, input.throughSequence)]
          : []),
      ),
    )
    .orderBy(asc(schema.sessionEvents.sequence));
  return rows.flatMap((row) => {
    const payload = sessionEventPayloadRecord(row.payload, row.payloadCodecVersion);
    if (typeof payload.approvalId !== "string") return [];
    const round = approvalDecisionRound(payload);
    return [
      {
        eventId: row.id,
        sequence: row.sequence,
        approvalId: payload.approvalId,
        ...(round !== undefined ? { elicitationRound: round } : {}),
        payload,
      },
    ];
  });
}

/** Keys of the approvals decided after the attempt's trigger: the next resume applies them. */
export async function approvalDecisionsAfterTriggerTx(
  tx: Database,
  input: { workspaceId: string; sessionId: string; turnId: string; triggerEventId: string },
): Promise<Set<string>> {
  const [trigger] = await tx
    .select({ sequence: schema.sessionEvents.sequence })
    .from(schema.sessionEvents)
    .where(
      and(
        eq(schema.sessionEvents.workspaceId, input.workspaceId),
        eq(schema.sessionEvents.sessionId, input.sessionId),
        eq(schema.sessionEvents.id, input.triggerEventId),
      ),
    )
    .limit(1);
  if (!trigger) return new Set();
  const decisions = await turnApprovalDecisionsTx(tx, {
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    turnId: input.turnId,
    afterSequence: trigger.sequence,
  });
  return new Set(
    decisions.map((decision) =>
      approvalDecisionKey(decision.approvalId, decision.elicitationRound),
    ),
  );
}

/**
 * The approval decisions a resume applies besides its own trigger: every
 * decision of the turn recorded up to the trigger, oldest first. A pause's
 * decisions are applied together; one recorded later resumes the turn again.
 */
export async function listTurnApprovalDecisions(
  db: Database,
  input: { workspaceId: string; sessionId: string; turnId: string; throughSequence: number },
): Promise<TurnApprovalDecision[]> {
  return await withWorkspaceRls(
    db,
    input.workspaceId,
    async (scopedDb) => await turnApprovalDecisionsTx(scopedDb, input),
  );
}

/** The question round a decision answers; none for an approval without questions. */
export function approvalDecisionRound(payload: Record<string, unknown>): number | undefined {
  return typeof payload.elicitationRound === "number" ? payload.elicitationRound : undefined;
}

/** The question round an approval currently asks; none when it asks no question. */
export function pendingApprovalRound(pending: unknown): number | undefined {
  const elicitation =
    pending && typeof pending === "object"
      ? (pending as { elicitation?: unknown }).elicitation
      : undefined;
  if (elicitation === undefined) return undefined;
  const parsed = McpElicitationApprovalRequest.safeParse(elicitation);
  return parsed.success ? parsed.data.round : undefined;
}

/**
 * The newest recorded decision for one approval and question round, within
 * the live turn when there is one. Call ids are unique within a turn, and an
 * MCP server asking again under the same id asks a new round, so this is the
 * decision the person already made for exactly what they see.
 */
export async function latestApprovalDecisionForRound(
  tx: Database,
  input: {
    workspaceId: string;
    sessionId: string;
    approvalId: string;
    round: number | undefined;
    /** The live turn: call ids are only unique within one turn. */
    turnId?: string;
  },
): Promise<{
  event: typeof schema.sessionEvents.$inferSelect;
  payload: Record<string, unknown>;
} | null> {
  const rows = await tx
    .select()
    .from(schema.sessionEvents)
    .where(
      and(
        eq(schema.sessionEvents.workspaceId, input.workspaceId),
        eq(schema.sessionEvents.sessionId, input.sessionId),
        eq(schema.sessionEvents.type, "user.approvalDecision"),
        input.turnId === undefined ? undefined : eq(schema.sessionEvents.turnId, input.turnId),
        sql`${schema.sessionEvents.payload} ->> 'approvalId' = ${input.approvalId}`,
      ),
    )
    .orderBy(desc(schema.sessionEvents.sequence))
    .limit(16);
  for (const row of rows) {
    const payload = sessionEventPayloadRecord(row.payload, row.payloadCodecVersion);
    if (payload.approvalId !== input.approvalId) continue;
    if (approvalDecisionRound(payload) !== input.round) continue;
    return { event: row, payload };
  }
  return null;
}
