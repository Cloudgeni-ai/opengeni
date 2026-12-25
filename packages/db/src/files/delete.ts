import { and, eq, sql } from "drizzle-orm";
import { type Database, rawRows, withRlsContext } from "../database";
import { fileReadableById } from "../file-read-authority";
import { recordAuditEvent } from "../organizations/audit";
import { nestedPostgresSqlState } from "../persistence-errors";
import * as schema from "../schema";
import { mapFile } from "./files";

export type PublishedFileDeletionResult =
  | { kind: "deleted" }
  /** Missing, or someone else's Only me file: the caller can't tell which. */
  | { kind: "not_found" }
  /** Something still uses it: a chat it's attached to, a document, Knowledge. */
  | { kind: "in_use" }
  /** Not a file that was published to Artifacts; it belongs to its chat. */
  | { kind: "not_deletable" }
  /** The database doesn't let this release delete files yet. */
  | { kind: "not_available" };

const DELETE_ROUTINE = "opengeni_private.delete_published_file_v1(uuid, uuid, uuid)";
/** SQLSTATEs it raises (migration 2218). */
const NOT_DELETABLE = "55000";
const IN_USE = "55006";
/** A reference made while the deletion ran, refused by its foreign key. */
const FOREIGN_KEY = "23503";

/**
 * Whether this release may delete files. False while its runtime EXECUTE on the
 * routine is withheld (DEFERRED_RUNTIME_PRIVATE_ROUTINES) or it is absent.
 */
export async function publishedFileDeletionAvailable(db: Database): Promise<boolean> {
  const [routine] = await rawRows<{ granted: boolean | null }>(
    db,
    sql`select has_function_privilege(to_regprocedure(${DELETE_ROUTINE})::oid, 'EXECUTE')
      as granted`,
  );
  return routine?.granted === true;
}

/**
 * Delete one published file for a person: its row, its place in Artifacts and
 * its stored bytes. The database routine decides whether the file is one a
 * person can delete and whether something still uses it, and records the
 * stored object for removal in this same transaction. The object itself goes
 * after the commit, by the pass that empties the outbox
 * (`workspace-deletion-cleanup.ts`). The caller has checked who may delete a
 * shared file; an Only me file only its owner can see or delete.
 */
export async function deletePublishedFile(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    fileId: string;
    /** The signed-in person, or null for a workspace's own key. */
    actorSubjectId: string | null;
    auditSubjectId: string;
  },
): Promise<PublishedFileDeletionResult> {
  try {
    return await withRlsContext(
      db,
      { accountId: input.accountId, workspaceId: input.workspaceId },
      async (tx) => {
        const [row] = await tx
          .select()
          .from(schema.files)
          .where(
            and(
              eq(schema.files.workspaceId, input.workspaceId),
              eq(schema.files.id, input.fileId),
              fileReadableById(),
            ),
          )
          .for("update")
          .limit(1);
        if (!row) return { kind: "not_found" };
        if (
          row.privateOwnerSubjectIds &&
          (input.actorSubjectId === null || mapFile(row).ownerSubjectId !== input.actorSubjectId)
        )
          return { kind: "not_found" };
        if (!(await publishedFileDeletionAvailable(tx))) return { kind: "not_available" };
        const [result] = await rawRows<{ deleted: boolean }>(
          tx,
          sql`select opengeni_private.delete_published_file_v1(${input.accountId}::uuid,
            ${input.workspaceId}::uuid, ${row.id}::uuid) as deleted`,
        );
        if (result?.deleted !== true) return { kind: "not_found" };
        await recordAuditEvent(tx, {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          subjectId: input.auditSubjectId,
          action: "file.deleted",
          targetType: "workspace_file",
          targetId: row.id,
          metadata: {
            fileId: row.id,
            visibility: row.privateOwnerSubjectIds ? "private" : "workspace",
            sizeBytes: row.sizeBytes,
          },
        });
        return { kind: "deleted" };
      },
    );
  } catch (error) {
    const state = nestedPostgresSqlState(error);
    if (state === NOT_DELETABLE) return { kind: "not_deletable" };
    if (state === IN_USE || state === FOREIGN_KEY) return { kind: "in_use" };
    throw error;
  }
}
