import { and, eq } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, withRlsContext, withWorkspaceRls } from "../database";
import { fromPostgresLosslessJson, withLosslessContentWriteVersion } from "../lossless-json";

/**
 * Persist the session's sandbox recovery descriptor (the small versioned
 * envelope used to reattach / snapshot-restore / rebuild the sandbox),
 * decoupled from the RunState blob.
 */
export async function upsertSandboxSessionEnvelope(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    envelope: Record<string, unknown>;
  },
): Promise<void> {
  await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      await scopedDb
        .insert(schema.sandboxSessionEnvelopes)
        .values(
          withLosslessContentWriteVersion(
            {
              accountId: input.accountId,
              workspaceId: input.workspaceId,
              sessionId: input.sessionId,
              envelope: input.envelope,
            },
            "envelope",
            "envelopeCodecVersion",
          ),
        )
        .onConflictDoUpdate({
          target: [
            schema.sandboxSessionEnvelopes.workspaceId,
            schema.sandboxSessionEnvelopes.sessionId,
          ],
          set: withLosslessContentWriteVersion(
            { envelope: input.envelope, updatedAt: new Date() },
            "envelope",
            "envelopeCodecVersion",
          ),
        });
    },
  );
}

export async function getSandboxSessionEnvelope(
  db: Database,
  workspaceId: string,
  sessionId: string,
): Promise<Record<string, unknown> | null> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select({
        envelope: schema.sandboxSessionEnvelopes.envelope,
        envelopeCodecVersion: schema.sandboxSessionEnvelopes.envelopeCodecVersion,
      })
      .from(schema.sandboxSessionEnvelopes)
      .where(
        and(
          eq(schema.sandboxSessionEnvelopes.workspaceId, workspaceId),
          eq(schema.sandboxSessionEnvelopes.sessionId, sessionId),
        ),
      )
      .limit(1);
    return row ? fromPostgresLosslessJson(row.envelope, row.envelopeCodecVersion) : null;
  });
}
