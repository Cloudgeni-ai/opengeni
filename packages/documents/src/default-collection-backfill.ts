import {
  DocumentDefaultCollectionBackfill,
  DocumentDefaultCollectionBackfillAudit,
  DocumentDefaultCollectionBackfillOperationAudit,
  DocumentDefaultCollectionBackfillReceiptAudit,
  DocumentDefaultCollectionBackfillRunAudit,
  ListDocumentDefaultCollectionBackfillRunsResponse,
} from "@opengeni/contracts";
import type { Database } from "@opengeni/db";
import { sql } from "drizzle-orm";
import { withDocumentAccountRls } from "./access";
import {
  decodeDocumentMigrationAuditCursor,
  encodeDocumentMigrationAuditCursor,
  validateDocumentMigrationAuditLimit,
} from "./migration-audit";
import type {
  DocumentMigrationAuditInput,
  RunDocumentDefaultCollectionBackfillInput,
} from "./types";

export async function runDocumentDefaultCollectionBackfill(
  db: Database,
  input: RunDocumentDefaultCollectionBackfillInput,
) {
  return await withDocumentAccountRls(
    db,
    input.accountId,
    input.workspaceId,
    { viewerSubjectId: input.actorSubjectId },
    async (scopedDb) => {
      const command = {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        actorSubjectId: input.actorSubjectId,
        runId: input.runId,
        operationId: input.operationId,
        batchSize: input.batchSize,
        accountAdminAuthorization: input.accountAdminAuthorization,
      };
      const rows = (await scopedDb.execute(sql`
        SELECT run_document_default_collection_backfill(
          ${JSON.stringify(command)}::jsonb
        ) AS result
      `)) as unknown as Array<{ result: unknown }>;
      const row = rows[0];
      if (!row) throw new Error("Document Default collection backfill returned no result");
      return DocumentDefaultCollectionBackfill.parse(row.result);
    },
  );
}

export async function listDocumentDefaultCollectionBackfillRuns(
  db: Database,
  input: DocumentMigrationAuditInput,
) {
  const limit = validateDocumentMigrationAuditLimit(input.limit);
  const cursor = input.cursor
    ? decodeDocumentMigrationAuditCursor(input.cursor, ["backfill-runs", input.accountId], true)
    : null;
  return await withDocumentAccountRls(
    db,
    input.accountId,
    input.workspaceId,
    { viewerSubjectId: input.actorSubjectId },
    async (scopedDb) => {
      const command = {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        actorSubjectId: input.actorSubjectId,
        accountAdminAuthorization: input.accountAdminAuthorization,
        limit: limit + 1,
        beforeStartedAt: cursor?.timestamp ?? null,
        beforeRunId: cursor?.id ?? null,
      };
      const rows = (await scopedDb.execute(sql`
        SELECT list_document_default_collection_backfill_runs(
          ${JSON.stringify(command)}::jsonb
        ) AS result
      `)) as unknown as Array<{ result: unknown }>;
      const parsed = rows.map((row) => DocumentDefaultCollectionBackfillRunAudit.parse(row.result));
      const hasMore = parsed.length > limit;
      const runs = parsed.slice(0, limit);
      const tail = hasMore ? runs.at(-1) : null;
      return ListDocumentDefaultCollectionBackfillRunsResponse.parse({
        runs,
        hasMore,
        nextCursor: tail
          ? encodeDocumentMigrationAuditCursor(["backfill-runs", input.accountId], {
              timestamp: tail.startedAt,
              id: tail.runId,
            })
          : null,
      });
    },
  );
}

export async function getDocumentDefaultCollectionBackfillAudit(
  db: Database,
  input: DocumentMigrationAuditInput & {
    runId: string;
    operationCursor?: string | undefined;
    receiptCursor?: string | undefined;
  },
) {
  const limit = validateDocumentMigrationAuditLimit(input.limit);
  const operationCursor = input.operationCursor
    ? decodeDocumentMigrationAuditCursor(
        input.operationCursor,
        ["backfill-operations", input.accountId, input.runId],
        true,
      )
    : null;
  const receiptCursor = input.receiptCursor
    ? decodeDocumentMigrationAuditCursor(
        input.receiptCursor,
        ["backfill-receipts", input.accountId, input.runId],
        false,
      )
    : null;
  return await withDocumentAccountRls(
    db,
    input.accountId,
    input.workspaceId,
    { viewerSubjectId: input.actorSubjectId },
    async (scopedDb) => {
      const command = {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        actorSubjectId: input.actorSubjectId,
        accountAdminAuthorization: input.accountAdminAuthorization,
        runId: input.runId,
        limit,
        operationBeforeCreatedAt: operationCursor?.timestamp ?? null,
        operationBeforeId: operationCursor?.id ?? null,
        receiptAfterWorkspaceId: receiptCursor?.id ?? null,
      };
      const rows = (await scopedDb.execute(sql`
        SELECT get_document_default_collection_backfill_audit(
          ${JSON.stringify(command)}::jsonb
        ) AS result
      `)) as unknown as Array<{ result: unknown }>;
      const raw = rows[0]?.result;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        throw new Error("document Default collection backfill audit returned no result");
      }
      const value = raw as Record<string, unknown>;
      const run = DocumentDefaultCollectionBackfillRunAudit.parse(value.run);
      const operations = Array.isArray(value.operations)
        ? value.operations.map((operation) =>
            DocumentDefaultCollectionBackfillOperationAudit.parse(operation),
          )
        : [];
      const receipts = Array.isArray(value.receipts)
        ? value.receipts.map((receipt) =>
            DocumentDefaultCollectionBackfillReceiptAudit.parse(receipt),
          )
        : [];
      const operationsHasMore = operations.length > limit;
      const receiptsHasMore = receipts.length > limit;
      const operationPage = operations.slice(0, limit);
      const receiptPage = receipts.slice(0, limit);
      const operationTail = operationsHasMore ? operationPage.at(-1) : null;
      const receiptTail = receiptsHasMore ? receiptPage.at(-1) : null;
      return DocumentDefaultCollectionBackfillAudit.parse({
        run,
        operations: operationPage,
        receipts: receiptPage,
        operationsHasMore,
        operationsNextCursor: operationTail
          ? encodeDocumentMigrationAuditCursor(
              ["backfill-operations", input.accountId, input.runId],
              {
                timestamp: operationTail.createdAt,
                id: operationTail.operationId,
              },
            )
          : null,
        receiptsHasMore,
        receiptsNextCursor: receiptTail
          ? encodeDocumentMigrationAuditCursor(
              ["backfill-receipts", input.accountId, input.runId],
              { timestamp: null, id: receiptTail.workspaceId },
            )
          : null,
      });
    },
  );
}
