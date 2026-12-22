import * as schema from "@opengeni/db/schema";
import type { CreateDocumentBaseRequest, DocumentBase } from "@opengeni/contracts";
import { type Database, withRlsContext, withWorkspaceRls } from "@opengeni/db";
import { and, desc, eq, sql } from "drizzle-orm";
import { DEFAULT_BASE_DESCRIPTION, DEFAULT_BASE_NAME } from "./limits";
import { mapDocumentBase } from "./rows";

export async function createDocumentBase(
  db: Database,
  input: CreateDocumentBaseRequest & { accountId: string; workspaceId: string },
): Promise<DocumentBase> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const [row] = await scopedDb
        .insert(schema.documentBases)
        .values({
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          name: input.name.trim(),
          description: input.description?.trim() || null,
        })
        .returning();
      if (!row) throw new Error("Failed to create document base");
      return mapDocumentBase(row);
    },
  );
}

export async function listDocumentBases(
  db: Database,
  workspaceId: string,
): Promise<DocumentBase[]> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const rows = await scopedDb
      .select()
      .from(schema.documentBases)
      .where(eq(schema.documentBases.workspaceId, workspaceId))
      .orderBy(desc(schema.documentBases.createdAt));
    return rows.map(mapDocumentBase);
  });
}

export async function getDocumentBase(
  db: Database,
  workspaceId: string,
  baseId: string,
): Promise<DocumentBase | null> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select()
      .from(schema.documentBases)
      .where(
        and(eq(schema.documentBases.workspaceId, workspaceId), eq(schema.documentBases.id, baseId)),
      )
      .limit(1);
    return row ? mapDocumentBase(row) : null;
  });
}

/**
 * Find-or-create the workspace's internal Default collection — where ordinary
 * uploads can start and knowledge drops land before configured curation files
 * them elsewhere. Matched by name (case-insensitive) so a user-created
 * "Default" is adopted rather than duplicated.
 */
export async function ensureDefaultBase(
  db: Database,
  input: { accountId: string; workspaceId: string },
): Promise<DocumentBase> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) =>
      await scopedDb.transaction(async (tx) => {
        const defaultName = sql`lower(btrim(${schema.documentBases.name})) = ${DEFAULT_BASE_NAME.toLowerCase()}`;
        const [existing] = await tx
          .select()
          .from(schema.documentBases)
          .where(and(eq(schema.documentBases.workspaceId, input.workspaceId), defaultName))
          .limit(1);
        if (existing) return mapDocumentBase(existing);

        // The partial unique index is the serialization point for concurrent
        // first uploads. A losing insert re-reads the winner instead of
        // surfacing a duplicate-base error.
        const [inserted] = await tx
          .insert(schema.documentBases)
          .values({
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            name: DEFAULT_BASE_NAME,
            description: DEFAULT_BASE_DESCRIPTION,
          })
          .onConflictDoNothing()
          .returning();
        if (inserted) return mapDocumentBase(inserted);

        const [raced] = await tx
          .select()
          .from(schema.documentBases)
          .where(and(eq(schema.documentBases.workspaceId, input.workspaceId), defaultName))
          .limit(1);
        if (raced) return mapDocumentBase(raced);
        throw new Error("Failed to create Default document base");
      }),
  );
}

/**
 * List a workspace's optional document collections after restoring the
 * internal Default collection when it is missing. Keeping the ensure and list
 * in the service layer gives every caller the same migration-free recovery
 * behavior after an old writer, manual repair, or future collection-management
 * path renames or removes Default.
 */
export async function listDocumentBasesEnsuringDefault(
  db: Database,
  input: { accountId: string; workspaceId: string },
): Promise<DocumentBase[]> {
  await ensureDefaultBase(db, input);
  return await listDocumentBases(db, input.workspaceId);
}
