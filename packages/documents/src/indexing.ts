import * as schema from "@opengeni/db/schema";
import type { Document, FileAsset } from "@opengeni/contracts";
import { errorMessage } from "@opengeni/contracts/values";
import {
  type Database,
  claimKnowledgeDocumentPreparation,
  completeKnowledgeDocumentPreparation,
  getFilesForSubject,
  isKnowledgeDocumentPreparationSuperseded,
  withWorkspaceRls,
} from "@opengeni/db";
import { type ObjectStorage, retryWhileMissing } from "@opengeni/storage";
import { and, eq } from "drizzle-orm";
import { createHash } from "node:crypto";
import { withDocumentRls } from "./access";
import { knowledgeIndexChunks } from "./knowledge-index";
import { type DocumentRow, mapDocument } from "./rows";
import { type DocumentServices, createDocumentServices } from "./services";
import type { DocumentAccessFilter } from "./types";

/**
 * Internal ingestion-only read used after the worker has independently resolved
 * and fenced the immutable document authority tuple. It deliberately does not
 * apply provider retrieval authorization because a new Drive document must be
 * indexed before its first ACL evidence can be attached. User, API, MCP, and
 * agent reads must use getDocument/effective retrieval instead.
 */
export async function getDocumentForIndexing(
  db: Database,
  workspaceId: string,
  documentId: string,
): Promise<Document | null> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select()
      .from(schema.documents)
      .where(
        and(eq(schema.documents.workspaceId, workspaceId), eq(schema.documents.id, documentId)),
      )
      .limit(1);
    return row ? mapDocument(row) : null;
  });
}

export function assertOrganizationDocumentAuthority(
  authorityKind: string,
  organizationAuthorityGranted: boolean | undefined,
): void {
  if (authorityKind === "organization" && organizationAuthorityGranted !== true) {
    throw new Error("organization document mutations require exact account authority");
  }
}

export async function indexDocumentNow(
  db: Database,
  objectStorage: ObjectStorage,
  workspaceId: string,
  documentId: string,
  services: DocumentServices = createDocumentServices(),
  access?: DocumentAccessFilter,
): Promise<Document> {
  const [loadedDocument] = await withDocumentRls(
    db,
    workspaceId,
    access,
    async (scopedDb) =>
      await scopedDb
        .select()
        .from(schema.documents)
        .where(
          and(eq(schema.documents.workspaceId, workspaceId), eq(schema.documents.id, documentId)),
        )
        .limit(1),
  );
  if (!loadedDocument) throw new Error(`Document not found: ${documentId}`);
  const document: DocumentRow = loadedDocument;
  await withDocumentRls(db, workspaceId, access, async (scopedDb) => {
    await scopedDb
      .update(schema.documents)
      .set({
        status: "indexing",
        parser: services.parser.name,
        error: null,
        updatedAt: new Date(),
      })
      .where(
        and(eq(schema.documents.workspaceId, workspaceId), eq(schema.documents.id, documentId)),
      );
  });
  try {
    const identity = {
      accountId: document.accountId,
      workspaceId,
      documentId,
      fileId: document.fileId,
    };
    const preparation = await claimKnowledgeDocumentPreparation(db, identity);
    let chunkCount = 0;
    if (preparation.status === "prepare") {
      const file = preparation.file;
      const object = await retryWhileMissing(() => objectStorage.getObjectBytes(file.objectKey));
      if (!object) throw new Error("document source object is missing");
      const bytes = object.bytes;
      if (bytes.length !== file.sizeBytes) throw new Error("document source size changed");
      const sourceVersion = createHash("sha256").update(bytes).digest("hex");
      if (file.sha256 && file.sha256 !== sourceVersion)
        throw new Error("document source hash changed");
      const parsed = await services.parser.parse(bytes, file);
      // Preparation copies source text. Findings and grouping use ordinary agents
      // and the same task policy as every other Knowledge write. Embeddings are
      // produced by the restartable canonical projection worker, not this adapter.
      await completeKnowledgeDocumentPreparation(db, {
        ...identity,
        leaseId: preparation.leaseId,
        title: document.title,
        content: parsed.text,
        sourceVersion,
      });
      for (const _chunk of knowledgeIndexChunks({ title: document.title, content: parsed.text }))
        chunkCount++;
    }
    await withDocumentRls(db, workspaceId, access, async (scopedDb) => {
      await scopedDb
        .update(schema.documents)
        .set({
          status: "ready",
          parser: services.parser.name,
          chunkCount,
          error: null,
          ...(document.curationStatus === "pending" ? { curationStatus: "none" as const } : {}),
          updatedAt: new Date(),
        })
        .where(
          and(eq(schema.documents.workspaceId, workspaceId), eq(schema.documents.id, documentId)),
        );
    });
  } catch (error) {
    // A newer run of this document owns its status and result now; marking it
    // failed here would refuse that run's result.
    if (isKnowledgeDocumentPreparationSuperseded(error)) {
      const current = await getDocumentForIndexing(db, workspaceId, documentId);
      if (!current) throw error;
      return current;
    }
    const [failed] = await withDocumentRls(
      db,
      workspaceId,
      access,
      async (scopedDb) =>
        await scopedDb
          .update(schema.documents)
          .set({
            status: "failed",
            error: errorMessage(error),
            updatedAt: new Date(),
          })
          .where(
            and(eq(schema.documents.workspaceId, workspaceId), eq(schema.documents.id, documentId)),
          )
          .returning(),
    );
    if (!failed) throw error;
    return mapDocument(failed);
  }
  // Internal indexing must be able to return a private document to the caller
  // that created/queued it. Public reads remain fail-closed when no subject is
  // supplied; the creator subject is the document's frozen access principal.
  const updated = await getDocumentForIndexing(db, workspaceId, documentId);
  if (!updated) throw new Error(`Document disappeared after indexing: ${documentId}`);
  return updated;
}

export async function requireReadyFile(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    subjectId: string | null;
    fileId: string;
  },
): Promise<FileAsset> {
  const [file] = await getFilesForSubject(db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    subjectId: input.subjectId,
    fileIds: [input.fileId],
  });
  if (!file) throw new Error(`File not found: ${input.fileId}`);
  if (file.status !== "ready") {
    throw new Error(`File ${input.fileId} is ${file.status}`);
  }
  return file;
}
