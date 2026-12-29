import * as schema from "../schema";
import { type Database, withRlsContext } from "../database";
import { withLosslessContentWriteVersion } from "../lossless-json";

export async function recordAuditEvent(
  db: Database,
  input: {
    accountId: string;
    workspaceId?: string | null;
    subjectId?: string | null;
    action: string;
    targetType?: string | null;
    targetId?: string | null;
    metadata?: Record<string, unknown>;
  },
): Promise<void> {
  // audit_events has a FORCED RLS policy keyed on the account/workspace GUCs,
  // so the insert must run inside an RLS context.
  await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId ?? null },
    async (scopedDb) => {
      await scopedDb.insert(schema.auditEvents).values(
        withLosslessContentWriteVersion(
          {
            accountId: input.accountId,
            workspaceId: input.workspaceId ?? null,
            subjectId: input.subjectId ?? null,
            action: input.action,
            targetType: input.targetType ?? null,
            targetId: input.targetId ?? null,
            metadata: input.metadata ?? {},
          },
          "metadata",
          "metadataCodecVersion",
        ),
      );
    },
  );
}
