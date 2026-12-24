import {
  DocumentAuthorityReclassification,
  ListDocumentAuthorityReclassificationsResponse,
  ListOrganizationDocumentAuthorityReclassificationsResponse,
  OrganizationDocumentAuthorityReclassification,
} from "@opengeni/contracts";
import type { Database } from "@opengeni/db";
import { sql } from "drizzle-orm";
import { createHash } from "node:crypto";
import { withDocumentAccountRls } from "./access";
import {
  decodeDocumentMigrationAuditCursor,
  encodeDocumentMigrationAuditCursor,
  validateDocumentMigrationAuditLimit,
} from "./migration-audit";
import type { DocumentMigrationAuditInput, ReclassifyDocumentAuthorityInput } from "./types";

export async function listOrganizationDocumentAuthorityReclassifications(
  db: Database,
  input: DocumentMigrationAuditInput,
) {
  const limit = validateDocumentMigrationAuditLimit(input.limit);
  const cursor = input.cursor
    ? decodeDocumentMigrationAuditCursor(
        input.cursor,
        ["organization-reclassifications", input.accountId],
        true,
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
        limit: limit + 1,
        beforeCreatedAt: cursor?.timestamp ?? null,
        beforeOperationId: cursor?.id ?? null,
      };
      const rows = (await scopedDb.execute(sql`
        SELECT list_organization_document_authority_reclassifications(
          ${JSON.stringify(command)}::jsonb
        ) AS result
      `)) as unknown as Array<{ result: unknown }>;
      const parsed = rows.map((row) =>
        OrganizationDocumentAuthorityReclassification.parse(row.result),
      );
      const hasMore = parsed.length > limit;
      const receipts = parsed.slice(0, limit);
      const tail = hasMore ? receipts.at(-1) : null;
      return ListOrganizationDocumentAuthorityReclassificationsResponse.parse({
        receipts,
        hasMore,
        nextCursor: tail
          ? encodeDocumentMigrationAuditCursor(
              ["organization-reclassifications", input.accountId],
              { timestamp: tail.createdAt, id: tail.operationId },
            )
          : null,
      });
    },
  );
}

export async function reclassifyDocumentAuthority(
  db: Database,
  input: ReclassifyDocumentAuthorityInput,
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
        documentId: input.documentId,
        operationId: input.operationId,
        actorSubjectId: input.actorSubjectId,
        expectedAuthority: input.expectedAuthority,
        targetAuthorityKind: input.targetAuthorityKind,
        accountAdminAuthorization: input.accountAdminAuthorization,
      };
      const rows = (await scopedDb.execute(sql`
        SELECT reclassify_document_authority(${JSON.stringify(command)}::jsonb) AS result
      `)) as unknown as Array<{ result: unknown }>;
      const row = rows[0];
      if (!row) throw new Error("Document authority reclassification returned no result");
      return DocumentAuthorityReclassification.parse(row.result);
    },
  );
}

export async function listDocumentAuthorityReclassifications(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    documentId: string;
    actorSubjectId: string;
    limit?: number | undefined;
    cursor?: string | undefined;
  },
) {
  const limit = input.limit ?? 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new Error("document authority receipt limit must be between 1 and 100");
  }
  const cursor = input.cursor
    ? decodeDocumentAuthorityReclassificationCursor(input.cursor, input)
    : null;
  return await withDocumentAccountRls(
    db,
    input.accountId,
    input.workspaceId,
    { viewerSubjectId: input.actorSubjectId },
    async (scopedDb) => {
      const rows = (await scopedDb.execute(sql`
        SELECT list_document_authority_reclassifications(
          ${input.accountId}::uuid,
          ${input.workspaceId}::uuid,
          ${input.actorSubjectId},
          ${input.documentId}::uuid,
          ${limit + 1}::integer,
          ${cursor?.createdAt ?? null}::timestamptz,
          ${cursor?.operationId ?? null}::uuid
        ) AS result
      `)) as unknown as Array<{ result: unknown }>;
      const parsed = rows.map((row) => DocumentAuthorityReclassification.parse(row.result));
      const hasMore = parsed.length > limit;
      const receipts = parsed.slice(0, limit);
      const tail = hasMore ? receipts.at(-1) : null;
      return ListDocumentAuthorityReclassificationsResponse.parse({
        receipts,
        hasMore,
        nextCursor: tail
          ? encodeDocumentAuthorityReclassificationCursor(input, {
              createdAt: tail.createdAt,
              operationId: tail.operationId,
            })
          : null,
      });
    },
  );
}

type DocumentAuthorityReclassificationCursor = {
  createdAt: string;
  operationId: string;
};

function documentAuthorityReclassificationCursorScope(input: {
  accountId: string;
  workspaceId: string;
  documentId: string;
  actorSubjectId: string;
}): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        "document_authority_reclassification_cursor",
        1,
        input.accountId,
        input.workspaceId,
        input.documentId,
        input.actorSubjectId,
      ]),
      "utf8",
    )
    .digest("hex")
    .slice(0, 32);
}

function encodeDocumentAuthorityReclassificationCursor(
  scope: Parameters<typeof documentAuthorityReclassificationCursorScope>[0],
  cursor: DocumentAuthorityReclassificationCursor,
): string {
  return Buffer.from(
    JSON.stringify({
      v: 1,
      s: documentAuthorityReclassificationCursorScope(scope),
      t: cursor.createdAt,
      i: cursor.operationId,
    }),
    "utf8",
  ).toString("base64url");
}

function decodeDocumentAuthorityReclassificationCursor(
  value: string,
  scope: Parameters<typeof documentAuthorityReclassificationCursorScope>[0],
): DocumentAuthorityReclassificationCursor {
  try {
    if (!value || value.length > 1_024) throw new Error("cursor length");
    const bytes = Buffer.from(value, "base64url");
    if (bytes.toString("base64url") !== value) throw new Error("cursor encoding");
    const parsed = JSON.parse(bytes.toString("utf8")) as Record<string, unknown>;
    if (
      Object.keys(parsed).sort().join(",") !== "i,s,t,v" ||
      parsed.v !== 1 ||
      parsed.s !== documentAuthorityReclassificationCursorScope(scope) ||
      typeof parsed.t !== "string" ||
      !Number.isFinite(new Date(parsed.t).getTime()) ||
      typeof parsed.i !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(parsed.i)
    ) {
      throw new Error("cursor payload");
    }
    return { createdAt: parsed.t, operationId: parsed.i };
  } catch {
    // No cause: the API answers by the innermost message, which must stay this one.
    throw new Error("invalid document authority receipt cursor");
  }
}
