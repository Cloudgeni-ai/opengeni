import {
  SESSION_GOAL_ROOT_CONSTRAINTS_MAX_BYTES,
  SESSION_GOAL_ROOT_CONSTRAINTS_MAX_ITEMS,
  SESSION_GOAL_ROOT_CONSTRAINT_MAX_BYTES,
  SESSION_GOAL_SUCCESS_CRITERIA_MAX_BYTES,
  SESSION_GOAL_TEXT_MAX_BYTES,
  SessionGoalRootConstraintsWrite,
  SessionGoalSnapshot,
  normalizeSessionGoalRootConstraints,
} from "@opengeni/contracts";
import { and, desc, eq, inArray, isNull, lte } from "drizzle-orm";
import * as schema from "../schema";
import type { Database } from "../database";
import { utf8ByteLength } from "@opengeni/contracts/values";

export function assertSessionGoalFieldBytes(value: string, maxBytes: number, field: string): void {
  const actualBytes = utf8ByteLength(value);
  if (actualBytes > maxBytes) {
    throw new Error(`${field} exceeds ${maxBytes} UTF-8 bytes (received ${actualBytes})`);
  }
}

export function normalizeAndAssertSessionGoalRootConstraints(values: readonly string[]): string[] {
  const normalized = normalizeSessionGoalRootConstraints(values);
  if (normalized.some((value) => value.length === 0)) {
    throw new Error("goal root constraints must not be blank");
  }
  if (normalized.length > SESSION_GOAL_ROOT_CONSTRAINTS_MAX_ITEMS) {
    throw new Error(
      `goal root constraints exceed ${SESSION_GOAL_ROOT_CONSTRAINTS_MAX_ITEMS} items`,
    );
  }
  for (const value of normalized) {
    assertSessionGoalFieldBytes(
      value,
      SESSION_GOAL_ROOT_CONSTRAINT_MAX_BYTES,
      "goal root constraint",
    );
  }
  const aggregateBytes = normalized.reduce((total, value) => total + utf8ByteLength(value), 0);
  if (aggregateBytes > SESSION_GOAL_ROOT_CONSTRAINTS_MAX_BYTES) {
    throw new Error(
      `goal root constraints exceed ${SESSION_GOAL_ROOT_CONSTRAINTS_MAX_BYTES} aggregate UTF-8 bytes (received ${aggregateBytes})`,
    );
  }
  return normalized;
}

/**
 * Bound legacy exact goal content only at the immutable model-context snapshot
 * boundary. The canonical goal/revision remains byte-for-byte unchanged.
 */
export function projectSessionGoalPromptField(value: string, maxBytes: number): string {
  const original = Buffer.from(value, "utf8");
  if (original.byteLength <= maxBytes) return value;
  const marker = `\n[truncated; original UTF-8 bytes=${original.byteLength}]`;
  const markerBytes = Buffer.byteLength(marker, "utf8");
  const prefixBudget = Math.max(0, maxBytes - markerBytes);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let prefix = "";
  for (let end = prefixBudget; end >= Math.max(0, prefixBudget - 3); end -= 1) {
    try {
      prefix = decoder.decode(original.subarray(0, end));
      break;
    } catch {
      // Move to the prior UTF-8 code-point boundary (at most three bytes).
    }
  }
  return `${prefix}${marker}`;
}

export async function goalSnapshotForAcceptedTurnInTransaction(
  tx: Database,
  row: typeof schema.sessionTurns.$inferSelect,
): Promise<SessionGoalSnapshot> {
  if (row.goalSnapshot !== null) {
    return SessionGoalSnapshot.parse(row.goalSnapshot);
  }

  // Only rolling-legacy rows can be null. Reconstruct from immutable timeline
  // evidence at the logical turn's accepted_at boundary, never from the mutable
  // current goal head. This also freezes an explicit no-goal result.
  const [lifecycle] = await tx
    .select({
      type: schema.sessionEvents.type,
      payload: schema.sessionEvents.payload,
    })
    .from(schema.sessionEvents)
    .where(
      and(
        eq(schema.sessionEvents.workspaceId, row.workspaceId),
        eq(schema.sessionEvents.sessionId, row.sessionId),
        inArray(schema.sessionEvents.type, [
          "goal.set",
          "goal.paused",
          "goal.resumed",
          "goal.completed",
          "goal.cleared",
        ]),
        lte(schema.sessionEvents.occurredAt, row.createdAt),
      ),
    )
    .orderBy(desc(schema.sessionEvents.occurredAt), desc(schema.sessionEvents.sequence))
    .limit(1);
  const [objective] = await tx
    .select({ payload: schema.sessionEvents.payload })
    .from(schema.sessionEvents)
    .where(
      and(
        eq(schema.sessionEvents.workspaceId, row.workspaceId),
        eq(schema.sessionEvents.sessionId, row.sessionId),
        // Lifecycle events such as resume intentionally carry no objective
        // text. Resolve semantics only from full objective-bearing events;
        // the independent lifecycle query above supplies paused/active state.
        inArray(schema.sessionEvents.type, ["goal.set", "goal.updated"]),
        lte(schema.sessionEvents.occurredAt, row.createdAt),
      ),
    )
    .orderBy(desc(schema.sessionEvents.occurredAt), desc(schema.sessionEvents.sequence))
    .limit(1);
  const capturedAt = row.createdAt.toISOString();
  const payload = objective?.payload as Record<string, unknown> | undefined;
  const parsedRootConstraints = SessionGoalRootConstraintsWrite.safeParse(
    payload?.rootConstraints ?? [],
  );
  const lifecycleType = lifecycle?.type;
  const state =
    lifecycleType === "goal.paused"
      ? "paused"
      : lifecycleType === "goal.completed"
        ? "completed"
        : lifecycleType === "goal.cleared" || !lifecycleType
          ? "none"
          : "active";
  const snapshot: SessionGoalSnapshot =
    state === "none" ||
    typeof payload?.goalId !== "string" ||
    typeof payload.text !== "string" ||
    payload.text.length === 0
      ? { state: "none", capturedAt }
      : {
          state,
          goalId: payload.goalId,
          objectiveRevision:
            typeof payload.objectiveRevision === "number" &&
            Number.isInteger(payload.objectiveRevision) &&
            payload.objectiveRevision > 0
              ? payload.objectiveRevision
              : 1,
          text: projectSessionGoalPromptField(payload.text, SESSION_GOAL_TEXT_MAX_BYTES),
          successCriteria:
            typeof payload.successCriteria === "string"
              ? projectSessionGoalPromptField(
                  payload.successCriteria,
                  SESSION_GOAL_SUCCESS_CRITERIA_MAX_BYTES,
                )
              : null,
          rootConstraints: parsedRootConstraints.success ? parsedRootConstraints.data : [],
          mutationPolicy:
            payload.mutationPolicy === "review_changes" ||
            payload.mutationPolicy === "autonomous_adaptation"
              ? payload.mutationPolicy
              : "preserve_intent",
          capturedAt,
        };
  await tx
    .update(schema.sessionTurns)
    .set({ goalSnapshot: snapshot })
    .where(
      and(
        eq(schema.sessionTurns.workspaceId, row.workspaceId),
        eq(schema.sessionTurns.id, row.id),
        isNull(schema.sessionTurns.goalSnapshot),
      ),
    );
  row.goalSnapshot = snapshot;
  return snapshot;
}
