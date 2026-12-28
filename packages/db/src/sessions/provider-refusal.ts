import { readProviderRefusal, type ProviderRefusal } from "@opengeni/contracts/provider-refusal";
import { and, desc, eq } from "drizzle-orm";
import type { Database } from "../database";
import { withWorkspaceRls } from "../database";
import * as schema from "../schema";

/**
 * Why the provider's safety systems refused a turn's latest attempt, when the
 * provider said. For a person reading the failed chat: callers leave it out of
 * what agents read.
 */
export async function getTurnProviderRefusal(
  db: Database,
  workspaceId: string,
  sessionId: string,
  turnId: string,
): Promise<ProviderRefusal | null> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [attempt] = await scopedDb
      .select({ refusal: schema.sessionTurnAttempts.providerRefusal })
      .from(schema.sessionTurnAttempts)
      .where(
        and(
          eq(schema.sessionTurnAttempts.workspaceId, workspaceId),
          eq(schema.sessionTurnAttempts.sessionId, sessionId),
          eq(schema.sessionTurnAttempts.turnId, turnId),
        ),
      )
      .orderBy(desc(schema.sessionTurnAttempts.startedAt), desc(schema.sessionTurnAttempts.id))
      .limit(1);
    return readProviderRefusal(attempt?.refusal);
  });
}
