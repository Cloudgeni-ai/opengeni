import * as schema from "@opengeni/db/schema";
import type { Document, FileAsset } from "@opengeni/contracts";
import { errorMessage } from "@opengeni/contracts/values";
import {
  type Database,
  claimKnowledgeDocumentPreparation,
  completeKnowledgeDocumentPreparation,
  getFilesForSubject,
  isKnowledgeDocumentPreparationSuperseded,
  knowledgeDocumentPreparationFailure,
  withWorkspaceRls,
} from "@opengeni/db";
import { type ObjectStorage, retryWhileMissing } from "@opengeni/storage";
import { and, eq, inArray, isNull, not, or, sql } from "drizzle-orm";
import { createHash } from "node:crypto";
import { withDocumentRls } from "./access";
import { knowledgeIndexChunks } from "./knowledge-index";
import { type DocumentRow, mapDocument } from "./rows";
import { DocumentReadStoppedError, DocumentReadWaitingError } from "./file-text";
import type { DocumentParseOptions } from "./parsing";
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

/**
 * A document's status and the run that last wrote it. One that a run put back in
 * line is queued with that run's `inLineRunId`; one that was asked for again keeps
 * the run that read it.
 */
export async function documentIndexingState(
  db: Database,
  workspaceId: string,
  documentId: string,
): Promise<{ status: string; runId: string | null } | null> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select({ status: schema.documents.status, runId: schema.documents.indexingRunId })
      .from(schema.documents)
      .where(
        and(eq(schema.documents.workspaceId, workspaceId), eq(schema.documents.id, documentId)),
      )
      .limit(1);
    return row ?? null;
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
  runId: string = crypto.randomUUID(),
  /**
   * `signal` stops the read: the run then throws and leaves the document for a
   * retry. With `wait`, a document whose turn doesn't come goes back to queued,
   * with `inLineRunId` as its run, and the run throws `DocumentReadWaitingError`,
   * unless this was its last try.
   * With `retryStopped`, a reading process that ended unexpectedly leaves the
   * document for a retry too, with `DocumentReadStoppedError`.
   */
  read: DocumentParseOptions & {
    lastTry?: boolean | undefined;
    inLineRunId?: string | undefined;
    retryStopped?: boolean | undefined;
  } = {},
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
  const thisDocument = and(
    eq(schema.documents.workspaceId, workspaceId),
    eq(schema.documents.id, documentId),
  );
  await withDocumentRls(db, workspaceId, access, async (scopedDb) => {
    await scopedDb
      .update(schema.documents)
      .set({
        status: "indexing",
        indexingRunId: runId,
        parser: services.parser.name,
        error: null,
        updatedAt: new Date(),
      })
      .where(thisDocument);
  });
  // Runs of one document can overlap. Only the newest writes the status: an
  // overtaken one must not end or relabel its work.
  const settle = async (values: Partial<typeof schema.documents.$inferInsert>) =>
    await withDocumentRls(db, workspaceId, access, async (scopedDb) => {
      const [settled] = await scopedDb
        .update(schema.documents)
        .set({ ...values, updatedAt: new Date() })
        .where(and(thisDocument, eq(schema.documents.indexingRunId, runId)))
        .returning();
      return settled ?? null;
    });
  try {
    const identity = {
      accountId: document.accountId,
      workspaceId,
      documentId,
      fileId: document.fileId,
    };
    const options = { signal: read.signal, wait: read.wait, large: read.large };
    // Claimed once the document has its turn: the lease covers reading, never waiting.
    const readFile = async () => {
      const preparation = await claimKnowledgeDocumentPreparation(db, identity);
      if (preparation.status !== "prepare") return null;
      const file = preparation.file;
      const object = await retryWhileMissing(() => objectStorage.getObjectBytes(file.objectKey));
      if (!object) throw new Error("document source object is missing");
      const bytes = object.bytes;
      if (bytes.length !== file.sizeBytes) throw new Error("document source size changed");
      const sourceVersion = createHash("sha256").update(bytes).digest("hex");
      if (file.sha256 && file.sha256 !== sourceVersion)
        throw new Error("document source hash changed");
      const parsed = await services.parser.parse(bytes, file, options);
      return { leaseId: preparation.leaseId, sourceVersion, parsed };
    };
    // Only says which line the file waits in; the claim checks access to it.
    const turnFile = async () => {
      const [known] = await getFilesForSubject(db, {
        accountId: document.accountId,
        workspaceId,
        subjectId: document.authoritySubjectId ?? document.createdBy,
        fileIds: [document.fileId],
      });
      return {
        workspaceId,
        filename: known?.filename ?? "",
        contentType: known?.contentType ?? "",
      };
    };
    const { parser } = services;
    const result = parser.turn
      ? await parser.turn(await turnFile(), options, readFile)
      : await readFile();
    let chunkCount = 0;
    if (result) {
      const { leaseId, sourceVersion, parsed } = result;
      // Preparation copies source text. Findings and grouping use ordinary agents
      // and the same task policy as every other Knowledge write. Embeddings are
      // produced by the restartable canonical projection worker, not this adapter.
      await completeKnowledgeDocumentPreparation(db, {
        ...identity,
        leaseId,
        title: document.title,
        content: parsed.text,
        sourceVersion,
      });
      for (const _chunk of knowledgeIndexChunks({ title: document.title, content: parsed.text }))
        chunkCount++;
    }
    await settle({
      status: "ready",
      parser: services.parser.name,
      chunkCount,
      error: null,
      ...(document.curationStatus === "pending" ? { curationStatus: "none" as const } : {}),
    });
  } catch (error) {
    const superseded = isKnowledgeDocumentPreparationSuperseded(error);
    if (error instanceof DocumentReadWaitingError && read.wait && !read.lastTry) {
      if (await settle({ status: "queued", indexingRunId: read.inLineRunId ?? null })) throw error;
    }
    // Stopped, for example by a deploy: that says nothing about the document.
    else if (read.signal?.aborted && !superseded) throw error;
    else if (error instanceof DocumentReadStoppedError && read.retryStopped) throw error;
    const failed = superseded
      ? null
      : await settle({
          status: "failed",
          error: knowledgeDocumentPreparationFailure(error) ?? errorMessage(error),
        });
    if (failed) return mapDocument(failed);
    // A newer run owns the document's status and result now.
    const current = await getDocumentForIndexing(db, workspaceId, documentId);
    if (!current) throw error;
    return current;
  }
  // Internal indexing must be able to return a private document to the caller
  // that created/queued it. Public reads remain fail-closed when no subject is
  // supplied; the creator subject is the document's frozen access principal.
  const updated = await getDocumentForIndexing(db, workspaceId, documentId);
  if (!updated) throw new Error(`Document disappeared after indexing: ${documentId}`);
  return updated;
}

/**
 * End a document that one request could not finish; one that did finish, or that
 * was requested again since, is left alone. The failure takes over the status:
 * a read that is still running can no longer store its result or its error.
 */
export async function failUnfinishedDocument(
  db: Database,
  workspaceId: string,
  documentId: string,
  error: string,
  request: {
    /** The ids of the reads this request made. */
    readRunIds: readonly string[];
    /** The ids this request put the document in line with. */
    inLineRunIds?: readonly string[];
    /** Recorded as the run that ended the document. */
    runId: string;
  },
  access?: DocumentAccessFilter,
): Promise<Document> {
  await withDocumentRls(db, workspaceId, access, async (scopedDb) => {
    const runId = schema.documents.indexingRunId;
    const ownRead = inArray(runId, [...request.readRunIds]);
    const ownInLine = inArray(runId, [...(request.inLineRunIds ?? [])]);
    await scopedDb
      .update(schema.documents)
      .set({ status: "failed", error, indexingRunId: request.runId, updatedAt: new Date() })
      .where(
        and(
          eq(schema.documents.workspaceId, workspaceId),
          eq(schema.documents.id, documentId),
          or(
            // A random (version 4) id was written by a worker on the previous
            // release, which could have been serving this request.
            and(
              eq(schema.documents.status, "indexing"),
              or(isNull(runId), ownRead, sql`substr(${runId}::text, 15, 1) = '4'`),
            ),
            // Queued again after this request read it: that is a newer request.
            // Version 8 with a "b" says another request, or a later run of this
            // one, put it in line and will read it. A random id is version 4.
            and(
              eq(schema.documents.status, "queued"),
              or(
                isNull(runId),
                ownInLine,
                and(not(ownRead), sql`${runId}::text !~ '^.{14}8.{4}b'`),
              ),
            ),
          ),
        ),
      );
  });
  const ended = await getDocumentForIndexing(db, workspaceId, documentId);
  if (!ended) throw new Error(`Document not found: ${documentId}`);
  return ended;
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
