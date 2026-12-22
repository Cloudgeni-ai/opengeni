import type { FileAsset } from "@opengeni/contracts";
import {
  Param,
  type SQL,
  and,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  ne,
  or,
  sql,
} from "drizzle-orm";
import { unionAll } from "drizzle-orm/pg-core";
import { z } from "zod";
import * as schema from "../schema";
import {
  type Database,
  currentSessionAttachmentReadAccess,
  rawRows,
  setSubjectRlsContext,
  withDatabaseQueryCancellation,
  withRlsContext,
  withWorkspaceRls,
} from "../database";
import { fileReadableById } from "../file-read-authority";
import { recordAuditEvent } from "../organizations/audit";
import { readSessionFileAttachments } from "../session-file-attachments";
import { type FileVisibilityChangeResult, UNSHAREABLE_FILE_OBJECT_KEY, mapFile } from "./files";

/**
 * Share one finished file with the workspace, or limit a file back to its
 * owner. The file must already be visible to the caller's own scope. Only a
 * private owner shares it, only its owner limits it, and the database trigger
 * enforces the same two transitions. The change and its audit fact commit
 * together. Whether the owner may make anything Only me is decided first by
 * the caller.
 */
export async function updateFileVisibility(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    fileId: string;
    visibility: "private" | "workspace";
    /** The person changing it: the human caller, or the human an agent acts for. */
    actorSubjectId: string;
    /** Audit subject: the caller's own subject (an agent's technical subject). */
    auditSubjectId: string;
  },
): Promise<FileVisibilityChangeResult> {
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
      const current = row.privateOwnerSubjectIds ? "private" : "workspace";
      if (current === input.visibility) return { kind: "unchanged", file: mapFile(row) };
      if (row.status !== "ready" || UNSHAREABLE_FILE_OBJECT_KEY.test(row.objectKey))
        return { kind: "not_changeable" };
      const sharing = input.visibility === "workspace";
      if (
        sharing
          ? !row.privateOwnerSubjectIds?.includes(input.actorSubjectId)
          : row.ownerSubjectId !== input.actorSubjectId
      )
        return { kind: "not_owner" };
      // The change runs as its owner's private-file identity, the one the
      // row-level policies and the ownership trigger check, then restores the
      // caller's own identity for the rest of the transaction.
      const [previous] = await rawRows<{ owner: string | null }>(
        tx,
        sql`select current_setting('opengeni.private_file_owner', true) as owner`,
      );
      await rawRows(
        tx,
        sql`select set_config('opengeni.private_file_owner', ${input.actorSubjectId}::text, true)`,
      );
      const [updated] = await tx
        .update(schema.files)
        .set({
          privateOwnerSubjectIds: sharing ? null : [input.actorSubjectId],
          ownerSubjectId: sharing
            ? (row.ownerSubjectId ?? input.actorSubjectId)
            : input.actorSubjectId,
          updatedAt: new Date(),
        })
        .where(and(eq(schema.files.workspaceId, input.workspaceId), eq(schema.files.id, row.id)))
        .returning();
      await rawRows(
        tx,
        sql`select set_config('opengeni.private_file_owner', ${previous?.owner ?? ""}::text, true)`,
      );
      if (!updated) return { kind: "not_found" };
      await recordAuditEvent(tx, {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        subjectId: input.auditSubjectId,
        action: "file.visibility.changed",
        targetType: "workspace_file",
        targetId: row.id,
        metadata: { fileId: row.id, from: current, to: input.visibility },
      });
      return { kind: "changed", file: mapFile(updated) };
    },
  );
}

export type FileReachChangeResult =
  | { kind: "changed" | "unchanged"; file: FileAsset }
  | { kind: "not_found" }
  | { kind: "not_owner" }
  | { kind: "not_private" };

/**
 * Where the owner's Only me file works besides the workspace that stores it
 * and their Personal workspace: the other workspaces of the organization in
 * `reachWorkspaceIds`, or all of them (null). The caller resolves the list to
 * the owner's own workspaces of this organization first. Only the owner
 * changes it, from the workspace that stores the file, and the change and its
 * audit fact commit together.
 */
export async function updateFileReach(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    fileId: string;
    reachWorkspaceIds: readonly string[] | null;
    /** The owner: the human caller, or the human an agent acts for. */
    actorSubjectId: string;
    /** Audit subject: the caller's own subject. */
    auditSubjectId: string;
  },
): Promise<FileReachChangeResult> {
  const reach =
    input.reachWorkspaceIds === null
      ? null
      : [...new Set(input.reachWorkspaceIds)].filter((id) => id !== input.workspaceId).sort();
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (tx) => {
      // Read and change it as its owner's private-file identity, the one the
      // row-level policies check, then restore the caller's own identity.
      const [previous] = await rawRows<{ owner: string | null }>(
        tx,
        sql`select current_setting('opengeni.private_file_owner', true) as owner`,
      );
      await rawRows(
        tx,
        sql`select set_config('opengeni.private_file_owner', ${input.actorSubjectId}::text, true)`,
      );
      const restore = async () =>
        await rawRows(
          tx,
          sql`select set_config('opengeni.private_file_owner', ${previous?.owner ?? ""}::text, true)`,
        );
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
      if (!row) {
        await restore();
        return { kind: "not_found" };
      }
      if (!row.privateOwnerSubjectIds) {
        await restore();
        return { kind: "not_private" };
      }
      if (mapFile(row).ownerSubjectId !== input.actorSubjectId) {
        await restore();
        return { kind: "not_owner" };
      }
      const current = row.reachWorkspaceIds === null ? null : [...row.reachWorkspaceIds].sort();
      if (JSON.stringify(current) === JSON.stringify(reach)) {
        await restore();
        return { kind: "unchanged", file: mapFile(row) };
      }
      const [updated] = await tx
        .update(schema.files)
        .set({ reachWorkspaceIds: reach, updatedAt: new Date() })
        .where(and(eq(schema.files.workspaceId, input.workspaceId), eq(schema.files.id, row.id)))
        .returning();
      await restore();
      if (!updated) return { kind: "not_found" };
      await recordAuditEvent(tx, {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        subjectId: input.auditSubjectId,
        action: "file.reach.changed",
        targetType: "workspace_file",
        targetId: row.id,
        metadata: { fileId: row.id, from: current, to: reach },
      });
      return { kind: "changed", file: mapFile(updated) };
    },
  );
}

/**
 * Whether a finished file exists in this workspace but is Only me for someone
 * other than the caller. It reveals nothing else: no name, owner or content.
 */
export async function isFilePrivateToAnother(
  db: Database,
  input: { accountId: string; workspaceId: string; fileId: string },
): Promise<boolean> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (tx) => {
      const [row] = await rawRows<{ private: boolean }>(
        tx,
        sql`select opengeni_private.file_private_to_another(${input.accountId}::uuid, ${input.workspaceId}::uuid, ${input.fileId}::uuid) as private`,
      );
      return row?.private === true;
    },
  );
}

/**
 * Subject-bound file read for user-visible and model-injection surfaces. The
 * database predicate returns true for ordinary workspace files, but Drive-
 * derived bytes require current per-object ACL evidence for every protecting
 * mapping. Missing/stale/mixed denied mappings therefore look not found.
 */
export async function requireFileForSubject(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    subjectId: string | null;
    fileId: string;
  },
): Promise<FileAsset> {
  if (currentSessionAttachmentReadAccess()) {
    const file = (await getFilesForSubject(db, { ...input, fileIds: [input.fileId] }))[0];
    if (!file) throw new Error(`File not found: ${input.fileId}`);
    return file;
  }

  const reaching = filesReachingWorkspace(input);
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      if (input.subjectId) await setSubjectRlsContext(scopedDb, input.subjectId);
      const subjectIdSql = input.subjectId === null ? sql`NULL::text` : sql`${input.subjectId}`;
      const [row] = await scopedDb
        .select()
        .from(schema.files)
        .where(
          and(
            eq(schema.files.accountId, input.accountId),
            reaching,
            eq(schema.files.id, input.fileId),
            fileReadableById(),
            sql`google_drive_file_authorized(
              ${input.accountId}::uuid,
              ${input.workspaceId}::uuid,
              ${subjectIdSql},
              ${input.fileId}::uuid
            )`,
          ),
        )
        .limit(1);
      if (!row) throw new Error(`File not found: ${input.fileId}`);
      return mapFile(row);
    },
  );
}

/**
 * The files a workspace may read for a person: its own, plus their Only me
 * files from the organization's other workspaces that work here, because the
 * file's reach list names this workspace or is null (every workspace, as all
 * files made before the list existed). In the person's own Personal
 * workspace all their Only me files work (docs/design/ownership-and-reach.md:
 * an Only me thing works where its owner turned it on, always in their
 * Personal workspace). Row-level security still decides whose Only me files
 * these are, and a Personal workspace has exactly one member, so a person
 * reading in one is its owner. The workspace kind is read once per statement
 * inside the caller's workspace context, never in a separate round trip.
 */
function filesReachingWorkspace(input: {
  accountId: string;
  workspaceId: string;
  subjectId: string | null;
}): SQL {
  const reachesHere = or(
    isNull(schema.files.reachWorkspaceIds),
    sql`${input.workspaceId}::uuid = ANY(${schema.files.reachWorkspaceIds})`,
  );
  return or(
    eq(schema.files.workspaceId, input.workspaceId),
    and(
      isNotNull(schema.files.privateOwnerSubjectIds),
      input.subjectId === null
        ? reachesHere
        : or(
            sql`(select get_workspace_kind(${input.accountId}::uuid, ${input.workspaceId}::uuid)) = 'personal'`,
            reachesHere,
          ),
    ),
  )!;
}

/**
 * Resolve a Document's immutable origin File through one database authority
 * statement. The resolver proves target-workspace Document visibility, live
 * portable-owner authority, and provider ACL before returning origin metadata;
 * it never grants generic visibility into the origin workspace's Files.
 */
export async function resolveDocumentOriginalFileForSubject(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    subjectId: string;
    documentId: string;
  },
): Promise<FileAsset | null> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      await setSubjectRlsContext(scopedDb, input.subjectId);
      const rows = await rawRows<FileAsset>(
        scopedDb,
        sql`select
          original_file.id as "id",
          original_file.account_id as "accountId",
          original_file.workspace_id as "workspaceId",
          original_file.status as "status",
          original_file.filename as "filename",
          original_file.safe_filename as "safeFilename",
          original_file.content_type as "contentType",
          original_file.size_bytes::double precision as "sizeBytes",
          original_file.sha256 as "sha256",
          original_file.bucket as "bucket",
          original_file.object_key as "objectKey",
          original_file.created_at::text as "createdAt",
          original_file.updated_at::text as "updatedAt"
        from resolve_document_original_file(
          ${input.accountId}::uuid,
          ${input.workspaceId}::uuid,
          ${input.subjectId},
          ${input.documentId}::uuid
        ) original_file`,
      );
      return rows[0] ?? null;
    },
  );
}

/** Batch form of requireFileForSubject; unauthorized or missing ids are omitted. */
/**
 * Ready originals the caller can see here, newest first, filtered by owner RLS
 * and provider ACL before pagination.
 *
 * A page costs about its size, not the organization's file count. The files
 * the caller can see are disjoint sets, and each is read newest first from its
 * own index, stopping after one page (`fileListCandidates`). Row-level
 * security still applies to every read. Another person's private file is
 * readable only through a capability that one function call holds for its
 * own duration, so no listing returns one.
 *
 * The provider ACL function writes a capability row per call, so it runs only
 * for the page's candidates after they are ordered and limited. A rejected
 * candidate is skipped and the walk continues after it.
 */
export async function listFilesForSubject(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    subjectId: string | null;
    scope?: "all" | "workspace" | "personal";
    limit?: number;
    cursor?: string | undefined;
    /** Cancels the running statement when the caller has gone away. */
    signal?: AbortSignal | undefined;
  },
): Promise<{ files: FileAsset[]; nextCursor: string | null }> {
  const limit = input.limit ?? 30;
  if (!Number.isInteger(limit) || limit < 1 || limit > 50)
    throw new RangeError("Invalid file page size");
  let after: FileListPosition | null = null;
  if (input.cursor) {
    try {
      after = z
        .object({ id: z.uuid(), at: z.string().datetime({ offset: true }) })
        .strict()
        .parse(JSON.parse(Buffer.from(input.cursor, "base64url").toString("utf8")));
    } catch {
      throw new z.ZodError([{ code: "custom", path: ["cursor"], message: "Invalid file cursor" }]);
    }
  }
  return withDatabaseQueryCancellation(db, input.signal, () =>
    withRlsContext(
      db,
      { accountId: input.accountId, workspaceId: input.workspaceId },
      async (tx) => {
        if (input.subjectId) await setSubjectRlsContext(tx, input.subjectId);
        // A person sees all their own files in their Personal workspace. A
        // read without a person keeps to what reaches this workspace.
        const personalWorkspace =
          input.subjectId !== null && input.scope !== "workspace"
            ? (
                await rawRows<{ kind: string }>(
                  tx,
                  sql`select get_workspace_kind(${input.accountId}::uuid, ${input.workspaceId}::uuid) as kind`,
                )
              )[0]?.kind === "personal"
            : false;
        const rows: FileListCandidate[] = [];
        for (let from = after; ;) {
          const wanted = limit + 1 - rows.length;
          const candidates = await fileListCandidates(
            tx,
            { ...input, personalWorkspace },
            from,
            wanted,
          );
          const authorized = await providerAuthorizedFileIds(
            tx,
            input,
            candidates.map((row) => row.file.id),
          );
          rows.push(...candidates.filter((row) => authorized.has(row.file.id)));
          const last = candidates.at(-1);
          if (!last || candidates.length < wanted || rows.length > limit) break;
          from = { id: last.file.id, at: last.position };
        }
        const page = rows.slice(0, limit),
          last = page.at(-1);
        return {
          files: page.map((row) => mapFile(row.file)),
          nextCursor:
            rows.length > limit && last
              ? Buffer.from(JSON.stringify({ id: last.file.id, at: last.position })).toString(
                  "base64url",
                )
              : null,
        };
      },
    ),
  );
}

type FileListPosition = { id: string; at: string };

type FileListCandidate = { file: typeof schema.files.$inferSelect; position: string };

/**
 * The next `limit` files the caller may see, newest first, before the provider
 * ACL. Each branch is an ordered walk of one index (migrations 1409-1412) that
 * stops after `limit` rows:
 *
 * - shared: this workspace's shared files;
 * - own files, keyed on their one owner (1431) and the owner the row-level
 *   security policy reads; a read without an owner sees none. In a Personal
 *   workspace that is every own file: those that may reach other workspaces
 *   (reach null or listed) and those that stay where they were made. Elsewhere
 *   it is the own files made here, plus own files made elsewhere whose reach
 *   includes here.
 *
 * Owner and status are index conditions because subscripting and text
 * equality are leakproof, which row-level security requires; array operators
 * and `coalesce` are not. Reach is a partial-index predicate for the same
 * reason. A walk skips only rows whose explicit reach list leaves this
 * workspace out.
 */
async function fileListCandidates(
  tx: Database,
  input: {
    accountId: string;
    workspaceId: string;
    scope?: "all" | "workspace" | "personal";
    personalWorkspace: boolean;
  },
  after: FileListPosition | null,
  limit: number,
): Promise<FileListCandidate[]> {
  const newestFirst = [desc(schema.files.createdAt), desc(schema.files.id)] as const;
  const walk = (where: SQL | undefined) =>
    tx
      .select({
        file: schema.files,
        position: sql<string>`to_char(${schema.files.createdAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
      })
      .from(schema.files)
      .where(
        and(
          eq(schema.files.accountId, input.accountId),
          eq(schema.files.status, "ready"),
          fileReadableById(),
          after
            ? sql`(${schema.files.createdAt}, ${schema.files.id}) < (${after.at}::text::timestamptz, ${after.id}::uuid)`
            : undefined,
          where,
        ),
      )
      .orderBy(...newestFirst)
      .limit(limit);
  const own = sql`${schema.files.privateOwnerSubjectIds} IS NOT NULL AND ${schema.files.privateOwnerSubjectIds}[1] = nullif(current_setting('opengeni.private_file_owner', true), '')`;
  const roaming = sql`(${schema.files.reachWorkspaceIds} IS NULL OR cardinality(${schema.files.reachWorkspaceIds}) > 0)`;
  const branches = [];
  if (input.scope !== "personal")
    branches.push(
      walk(
        and(
          eq(schema.files.workspaceId, input.workspaceId),
          isNull(schema.files.privateOwnerSubjectIds),
        ),
      ),
    );
  if (input.scope !== "workspace" && input.personalWorkspace)
    branches.push(
      walk(and(own, roaming)),
      walk(
        and(
          own,
          sql`${schema.files.reachWorkspaceIds} IS NOT NULL AND cardinality(${schema.files.reachWorkspaceIds}) = 0`,
        ),
      ),
    );
  if (input.scope !== "workspace" && !input.personalWorkspace)
    branches.push(
      walk(and(own, eq(schema.files.workspaceId, input.workspaceId))),
      walk(
        and(
          own,
          roaming,
          ne(schema.files.workspaceId, input.workspaceId),
          or(
            isNull(schema.files.reachWorkspaceIds),
            sql`${input.workspaceId}::uuid = ANY(${schema.files.reachWorkspaceIds})`,
          ),
        ),
      ),
    );
  const [first, second, ...rest] = branches;
  if (!second) return await first!;
  return await unionAll(first!, second, ...rest)
    .orderBy(...newestFirst)
    .limit(limit);
}

/** The candidates the Google Drive provider ACL allows, one function call each. */
async function providerAuthorizedFileIds(
  tx: Database,
  input: { accountId: string; workspaceId: string; subjectId: string | null },
  fileIds: readonly string[],
): Promise<Set<string>> {
  if (fileIds.length === 0) return new Set();
  const rows = await rawRows<{ id: string }>(
    tx,
    sql`select candidate.id from unnest(${new Param([...fileIds])}::uuid[]) as candidate(id)
      where google_drive_file_authorized(${input.accountId}::uuid, ${input.workspaceId}::uuid, ${input.subjectId}::text, candidate.id)`,
  );
  return new Set(rows.map((row) => row.id));
}

export async function getFilesForSubject(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    subjectId: string | null;
    fileIds: readonly string[];
  },
): Promise<FileAsset[]> {
  const ids = [...new Set(input.fileIds)];
  if (ids.length === 0) return [];
  const reaching = filesReachingWorkspace(input);
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      // A service continuation has no human file authority. Its ambient actor
      // (for example service:agent-turn) must not disagree with the explicit null
      // passed to the file ACL function, or ordinary shared files disappear.
      const [previousScope] =
        input.subjectId === null
          ? await scopedDb.execute<{ subject: string | null; owner: string | null }>(sql`
            select current_setting('opengeni.subject_id', true) as subject,
                   current_setting('opengeni.private_file_owner', true) as owner`)
          : [];
      if (input.subjectId === null) {
        await scopedDb.execute(sql`select
          set_config('opengeni.subject_id', '', true),
          set_config('opengeni.private_file_owner', '', true)`);
      } else {
        await setSubjectRlsContext(scopedDb, input.subjectId);
      }
      const subjectIdSql = input.subjectId === null ? sql`NULL::text` : sql`${input.subjectId}`;
      const rows = await scopedDb
        .select()
        .from(schema.files)
        .where(
          and(
            eq(schema.files.accountId, input.accountId),
            reaching,
            inArray(schema.files.id, ids),
            fileReadableById(),
            sql`google_drive_file_authorized(
              ${input.accountId}::uuid,
              ${input.workspaceId}::uuid,
              ${subjectIdSql},
              ${schema.files.id}
            )`,
          ),
        );

      // withRlsContext can be a savepoint on a caller's transaction. Restore
      // its actor scope so this read cannot change later authorization.
      // On query failure, savepoint rollback restores scope; do not mask the
      // original SQLSTATE by issuing SQL in an aborted transaction.
      if (input.subjectId === null) {
        await scopedDb.execute(sql`select
            set_config('opengeni.subject_id', ${previousScope?.subject ?? ""}, true),
            set_config('opengeni.private_file_owner', ${previousScope?.owner ?? ""}, true)`);
      }
      const ordinary = rows.map(mapFile);
      const access = currentSessionAttachmentReadAccess();
      if (!access) return ordinary;
      const missing = ids.filter((id) => !ordinary.some((file) => file.id === id));
      const shared = await readSessionFileAttachments(scopedDb, {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        fileIds: missing,
        access,
      });
      return [...ordinary, ...shared];
    },
  );
}

/** One RLS-scoped query for all attachment metadata needed by a model turn. */
export async function getFiles(
  db: Database,
  workspaceId: string,
  fileIds: readonly string[],
): Promise<FileAsset[]> {
  const ids = [...new Set(fileIds)];
  if (ids.length === 0) return [];
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const rows = await scopedDb
      .select()
      .from(schema.files)
      .where(
        and(
          eq(schema.files.workspaceId, workspaceId),
          inArray(schema.files.id, ids),
          fileReadableById(),
        ),
      );
    return rows.map(mapFile);
  });
}
