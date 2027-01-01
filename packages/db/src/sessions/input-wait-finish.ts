import type { SessionEvent } from "@opengeni/contracts";
import { eq } from "drizzle-orm";
import * as schema from "../schema";
import type { Database } from "../database";
import { withLosslessContentWriteVersion } from "../lossless-json";
import { transactionNow } from "../transaction-clock";
import { mapEvent } from "./event-rows";

/** The columns of a session that holds no input wait. */
export const FINISHED_SESSION_INPUT_WAIT = {
  inputWaitTurnId: null,
  inputWaitUntil: null,
  inputWaitReason: null,
  inputWaitSetAt: null,
} as const;

/**
 * Clear a session's stored input wait and record how it ended. The caller holds
 * the session's event-write lock, has evaluated the wait under it
 * (`sessionInputWaitStateTx`), and owns `sequence`.
 */
export async function finishSessionInputWaitTx(
  tx: Database,
  session: Pick<
    typeof schema.sessions.$inferSelect,
    "accountId" | "workspaceId" | "id" | "inputWaitTurnId" | "inputWaitUntil" | "inputWaitReason"
  >,
  outcome: "input" | "timeout",
  sequence: number,
): Promise<SessionEvent> {
  const now = await transactionNow(tx);
  const [event] = await tx
    .insert(schema.sessionEvents)
    .values(
      withLosslessContentWriteVersion(
        {
          accountId: session.accountId,
          workspaceId: session.workspaceId,
          sessionId: session.id,
          sequence,
          type: "session.wait.finished",
          payload: {
            waitTurnId: session.inputWaitTurnId,
            outcome,
            deadlineAt: session.inputWaitUntil?.toISOString() ?? null,
            reason: session.inputWaitReason,
          },
          occurredAt: now,
        },
        "payload",
        "payloadCodecVersion",
      ),
    )
    .returning();
  if (!event) throw new Error("Failed to append session.wait.finished event");
  await tx
    .update(schema.sessions)
    .set({ ...FINISHED_SESSION_INPUT_WAIT, updatedAt: now })
    .where(eq(schema.sessions.id, session.id));
  return mapEvent(event);
}
