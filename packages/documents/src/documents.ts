import * as schema from "@opengeni/db/schema";
import type {
  AddDocumentRequest,
  Document,
  DocumentCurationStatus,
  FileAsset,
} from "@opengeni/contracts";
import {
  type Database,
  createPersonalDocumentAuthority,
  currentCreditDebitAttribution,
  resolveDocumentOriginalFileForSubject,
  setSubjectRlsContext,
  withRlsContext,
} from "@opengeni/db";
import { and, asc, desc, eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import {
  documentAccessConditions,
  documentMatchesAccess,
  resolveDocumentAuthority,
  withDocumentRls,
} from "./access";
import { getDocumentBase } from "./bases";
import { assertOrganizationDocumentAuthority, requireReadyFile } from "./indexing";
import { DEFAULT_DOCUMENT_PARSER } from "./limits";
import { mapDocument } from "./rows";
import type { DocumentAccessFilter } from "./types";
import { cleanString, cleanStringArray, parseOptionalDate } from "./values";

export async function addDocumentToBase(
  db: Database,
  input: AddDocumentRequest & {
    accountId: string;
    workspaceId: string;
    baseId: string;
    createdBy?: string | null | undefined;
    initiatingSubjectId?: string | null | undefined;
    organizationAuthorityGranted?: boolean | undefined;
    curationStatus?: DocumentCurationStatus | undefined;
    access?: DocumentAccessFilter | undefined;
  },
): Promise<Document> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const viewerSubjectId = cleanString(input.access?.viewerSubjectId ?? null);
      const authority = resolveDocumentAuthority({
        kind: input.authorityKind,
        legacyVisibility: input.visibility,
        workspaceId: input.workspaceId,
        initiatingSubjectId: input.initiatingSubjectId,
      });
      if (authority.kind === "organization" && input.organizationAuthorityGranted !== true) {
        throw new Error("organization document writes require exact account authority");
      }
      if (
        authority.kind === "personal" &&
        (viewerSubjectId !== authority.subjectId ||
          cleanString(input.createdBy ?? null) !== authority.subjectId)
      ) {
        throw new Error("personal document writes require the exact initiating subject");
      }
      if (viewerSubjectId) await setSubjectRlsContext(scopedDb, viewerSubjectId);
      const base = await getDocumentBase(scopedDb, input.workspaceId, input.baseId);
      if (!base) throw new Error(`Document base not found: ${input.baseId}`);
      const initiatingSubjectId = cleanString(input.initiatingSubjectId ?? null);
      const createdBy = cleanString(input.createdBy ?? null);
      if (initiatingSubjectId && createdBy && initiatingSubjectId !== createdBy) {
        throw new Error("document file authority must match the exact initiating subject");
      }
      const fileAuthoritySubjectId = initiatingSubjectId ?? createdBy ?? null;
      const file = await requireReadyFile(scopedDb, {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        subjectId: fileAuthoritySubjectId,
        fileId: input.fileId,
      });
      const now = new Date();
      const [existing] = await scopedDb
        .select()
        .from(schema.documents)
        .where(
          and(
            eq(schema.documents.workspaceId, input.workspaceId),
            eq(schema.documents.baseId, input.baseId),
            eq(schema.documents.fileId, input.fileId),
          ),
        )
        .limit(1);
      if (existing) {
        if (!documentMatchesAccess(existing, input.workspaceId, input.access)) {
          throw new Error(`Document not found: ${existing.id}`);
        }
        assertOrganizationDocumentAuthority(
          existing.authorityKind,
          input.organizationAuthorityGranted,
        );
        // Idempotent re-add: refresh caller-supplied source metadata on the
        // existing row instead of silently discarding it (aclTags especially —
        // a re-add that tightens tags must not be a no-op). Access policy is
        // deliberately inherited: re-adding a known file is not an implicit
        // visibility/agent-policy update that another manager can exploit.
        const [updated] = await scopedDb
          .update(schema.documents)
          .set({
            title: cleanString(input.title) ?? cleanString(input.sourceTitle) ?? existing.title,
            ...(input.sourceKind !== undefined ? { sourceKind: input.sourceKind } : {}),
            sourceUri: cleanString(input.sourceUri) ?? existing.sourceUri,
            sourceExternalId: cleanString(input.sourceExternalId) ?? existing.sourceExternalId,
            sourceTitle: cleanString(input.sourceTitle) ?? existing.sourceTitle,
            sourceAuthor: cleanString(input.sourceAuthor) ?? existing.sourceAuthor,
            sourceCreatedAt: parseOptionalDate(input.sourceCreatedAt) ?? existing.sourceCreatedAt,
            sourceUpdatedAt: parseOptionalDate(input.sourceUpdatedAt) ?? existing.sourceUpdatedAt,
            sourceVersion: cleanString(input.sourceVersion) ?? existing.sourceVersion,
            ...(input.aclTags !== undefined ? { aclTags: cleanStringArray(input.aclTags) } : {}),
            updatedAt: now,
          })
          .where(
            and(
              eq(schema.documents.workspaceId, input.workspaceId),
              eq(schema.documents.id, existing.id),
              ...documentAccessConditions(input.workspaceId, input.access),
            ),
          )
          .returning();
        return mapDocument(updated ?? existing);
      }
      const documentId = randomUUID();
      const row = await scopedDb.transaction(async (tx) => {
        const userAuthority =
          authority.kind === "personal"
            ? await createPersonalDocumentAuthority(tx, {
                accountId: input.accountId,
                workspaceId: input.workspaceId,
                subjectId: authority.subjectId!,
                documentId,
              })
            : null;
        const [inserted] = await tx
          .insert(schema.documents)
          .values({
            id: documentId,
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            baseId: input.baseId,
            fileId: input.fileId,
            status: "queued",
            title: cleanString(input.title) ?? cleanString(input.sourceTitle) ?? file.filename,
            parser: DEFAULT_DOCUMENT_PARSER,
            sourceKind: input.sourceKind ?? "manual_upload",
            sourceUri: cleanString(input.sourceUri) ?? null,
            sourceExternalId: cleanString(input.sourceExternalId) ?? null,
            sourceTitle: cleanString(input.sourceTitle) ?? null,
            sourceAuthor: cleanString(input.sourceAuthor) ?? null,
            sourceCreatedAt: parseOptionalDate(input.sourceCreatedAt),
            sourceUpdatedAt: parseOptionalDate(input.sourceUpdatedAt),
            sourceVersion: cleanString(input.sourceVersion) ?? null,
            aclTags: cleanStringArray(input.aclTags),
            authorityKind: authority.kind,
            authorityWorkspaceId: userAuthority ? null : authority.workspaceId,
            authoritySubjectId: authority.subjectId,
            authorityId: userAuthority?.authorityId ?? null,
            ownerOrganizationMembershipId: userAuthority?.ownerOrganizationMembershipId ?? null,
            originWorkspaceId: input.workspaceId,
            visibility: authority.kind === "personal" ? "private" : "workspace",
            agentAccess: input.agentAccess ?? true,
            createdBy: fileAuthoritySubjectId,
            billingAttribution: currentCreditDebitAttribution(),
            curationStatus: input.curationStatus ?? "none",
            updatedAt: now,
          })
          .returning();
        return inserted;
      });
      if (!row) throw new Error("Failed to create document");
      return mapDocument(row);
    },
  );
}

/**
 * Move a document and its indexed chunks to another base. With no explicit
 * target, applies the stored curation suggestion. A 'suggested' or 'pending'
 * document that gets moved counts as filed.
 */
export async function moveDocumentToBase(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    documentId: string;
    targetBaseId?: string | null | undefined;
    organizationAuthorityGranted?: boolean | undefined;
    access?: DocumentAccessFilter | undefined;
  },
): Promise<Document> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const viewerSubjectId = cleanString(input.access?.viewerSubjectId ?? null);
      if (viewerSubjectId) await setSubjectRlsContext(scopedDb, viewerSubjectId);
      const [row] = await scopedDb
        .select()
        .from(schema.documents)
        .where(
          and(
            eq(schema.documents.accountId, input.accountId),
            eq(schema.documents.id, input.documentId),
            ...documentAccessConditions(input.workspaceId, input.access),
          ),
        )
        .limit(1);
      if (!row) throw new Error(`Document not found: ${input.documentId}`);
      assertOrganizationDocumentAuthority(row.authorityKind, input.organizationAuthorityGranted);
      const suggestion = (row.curation as { suggestedBaseId?: string | null } | null)
        ?.suggestedBaseId;
      const targetBaseId = input.targetBaseId ?? suggestion;
      if (!targetBaseId) {
        throw new Error("document has no suggested base; pass targetBaseId");
      }
      if (targetBaseId === row.baseId) return mapDocument(row);
      // A portable personal Document retains its immutable ingestion workspace
      // as provenance and physical storage. Management may be authorized from
      // another same-organization workspace, but filing still targets a base
      // in that origin workspace rather than silently copying authority/data.
      const base = await getDocumentBase(scopedDb, row.workspaceId, targetBaseId);
      if (!base) throw new Error(`Document base not found: ${targetBaseId}`);
      const [conflict] = await scopedDb
        .select({ id: schema.documents.id })
        .from(schema.documents)
        .where(
          and(
            eq(schema.documents.workspaceId, row.workspaceId),
            eq(schema.documents.baseId, targetBaseId),
            eq(schema.documents.fileId, row.fileId),
          ),
        )
        .limit(1);
      if (conflict) {
        throw new Error("a document for this file already exists in the target base");
      }
      const now = new Date();
      const moved = await scopedDb.transaction(async (tx) => {
        const [updated] = await tx
          .update(schema.documents)
          .set({
            baseId: targetBaseId,
            ...(row.curationStatus === "suggested" || row.curationStatus === "pending"
              ? { curationStatus: "auto_filed" }
              : {}),
            updatedAt: now,
          })
          .where(
            and(
              eq(schema.documents.workspaceId, row.workspaceId),
              eq(schema.documents.id, input.documentId),
              ...documentAccessConditions(input.workspaceId, input.access),
            ),
          )
          .returning();
        if (updated) {
          await tx
            .update(schema.documentChunks)
            .set({ baseId: targetBaseId })
            .where(
              and(
                eq(schema.documentChunks.workspaceId, row.workspaceId),
                eq(schema.documentChunks.documentId, input.documentId),
              ),
            );
        }
        return updated;
      });
      if (!moved) throw new Error(`Document not found: ${input.documentId}`);
      return mapDocument(moved);
    },
  );
}

export async function deleteDocumentFromBase(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    baseId: string;
    documentId: string;
    organizationAuthorityGranted?: boolean | undefined;
    access?: DocumentAccessFilter | undefined;
  },
): Promise<void> {
  await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const viewerSubjectId = cleanString(input.access?.viewerSubjectId ?? null);
      if (viewerSubjectId) await setSubjectRlsContext(scopedDb, viewerSubjectId);
      const [document] = await scopedDb
        .select()
        .from(schema.documents)
        .where(
          and(
            eq(schema.documents.accountId, input.accountId),
            eq(schema.documents.id, input.documentId),
            ...documentAccessConditions(input.workspaceId, input.access),
          ),
        )
        .limit(1);
      if (!document) {
        throw new Error(`Document not found: ${input.documentId}`);
      }
      assertOrganizationDocumentAuthority(
        document.authorityKind,
        input.organizationAuthorityGranted,
      );
      if (document.baseId !== input.baseId) {
        throw new Error(`Document not found: ${input.documentId}`);
      }
      await scopedDb
        .delete(schema.documents)
        .where(
          and(
            eq(schema.documents.accountId, input.accountId),
            eq(schema.documents.id, input.documentId),
            ...documentAccessConditions(input.workspaceId, input.access),
          ),
        );
    },
  );
}

export async function listDocuments(
  db: Database,
  workspaceId: string,
  baseId: string,
  access?: DocumentAccessFilter,
): Promise<Document[]> {
  return await withDocumentRls(db, workspaceId, access, async (scopedDb) => {
    const rows = await scopedDb
      .select()
      .from(schema.documents)
      .where(
        and(
          eq(schema.documents.workspaceId, workspaceId),
          eq(schema.documents.baseId, baseId),
          ...documentAccessConditions(workspaceId, access),
        ),
      )
      .orderBy(asc(schema.documents.createdAt));
    return rows.map(mapDocument);
  });
}

/**
 * List Documents the human can discover and manage from the requested
 * workspace. Organization Documents are account-wide, workspace Documents are
 * local, activated organization-user Documents are portable across the owner's
 * same-organization workspaces, and legacy personal rows remain anchored to
 * their ingestion workspace through documentAccessConditions.
 */
export async function listAccessibleDocuments(
  db: Database,
  workspaceId: string,
  access: DocumentAccessFilter,
): Promise<Document[]> {
  return await withDocumentRls(db, workspaceId, access, async (scopedDb) => {
    const rows = await scopedDb
      .select()
      .from(schema.documents)
      .where(and(...documentAccessConditions(workspaceId, access)))
      .orderBy(desc(schema.documents.updatedAt), asc(schema.documents.createdAt));
    return rows.map(mapDocument);
  });
}

export async function getDocument(
  db: Database,
  workspaceId: string,
  documentId: string,
  access?: DocumentAccessFilter,
): Promise<Document | null> {
  return await withDocumentRls(db, workspaceId, access, async (scopedDb) => {
    const [row] = await scopedDb
      .select()
      .from(schema.documents)
      .where(
        and(eq(schema.documents.id, documentId), ...documentAccessConditions(workspaceId, access)),
      )
      .limit(1);
    return row ? mapDocument(row) : null;
  });
}

/**
 * Resolve the immutable source file through Document authority in the requested
 * workspace. The file remains physically owned by its ingestion workspace;
 * callers never gain generic access to that workspace's file inventory.
 */
export async function getDocumentOriginalFile(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    documentId: string;
    access: DocumentAccessFilter;
  },
): Promise<FileAsset | null> {
  const subjectId = cleanString(input.access.viewerSubjectId ?? null);
  if (!subjectId || input.access.agentOnly) return null;
  return await resolveDocumentOriginalFileForSubject(db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    subjectId,
    documentId: input.documentId,
  });
}

export async function queueDocumentForReindex(
  db: Database,
  workspaceId: string,
  documentId: string,
  access?: DocumentAccessFilter,
  organizationAuthorityGranted?: boolean,
): Promise<Document> {
  return await withDocumentRls(db, workspaceId, access, async (scopedDb) => {
    const [document] = await scopedDb
      .select()
      .from(schema.documents)
      .where(
        and(eq(schema.documents.id, documentId), ...documentAccessConditions(workspaceId, access)),
      )
      .limit(1);
    if (!document) throw new Error(`Document not found: ${documentId}`);
    assertOrganizationDocumentAuthority(document.authorityKind, organizationAuthorityGranted);
    const [row] = await scopedDb
      .update(schema.documents)
      .set({
        status: "queued",
        error: null,
        updatedAt: new Date(),
      })
      .where(
        and(eq(schema.documents.id, documentId), ...documentAccessConditions(workspaceId, access)),
      )
      .returning();
    if (!row) throw new Error(`Document not found: ${documentId}`);
    return mapDocument(row);
  });
}
