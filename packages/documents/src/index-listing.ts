import * as schema from "@opengeni/db/schema";
import type { ListIndexedDocumentsResponse } from "@opengeni/contracts";
import type { Database } from "@opengeni/db";
import { and, asc, eq, gt, isNotNull } from "drizzle-orm";
import { createHash } from "node:crypto";
import {
  canonicalEffectiveDocumentSubject,
  documentAccessConditions,
  resolveEffectiveDocumentAccess,
  withDocumentAccountRls,
} from "./access";
import { DOCUMENT_INDEX_CHECKPOINT_MAX_CHARS } from "./limits";
import { mapIndexedDocumentSummary } from "./rows";
import type { ListEffectiveIndexedDocumentsInput } from "./types";

/**
 * List newly ready documents in the same effective scope used by agent
 * retrieval. The opaque checkpoint is bound to the account, requesting
 * workspace, and immutable initiating subject, so it cannot be reused across
 * scheduled-task authority boundaries.
 */
export async function listEffectiveIndexedDocuments(
  db: Database,
  input: ListEffectiveIndexedDocumentsInput,
): Promise<ListIndexedDocumentsResponse> {
  const initiatingSubjectId = canonicalEffectiveDocumentSubject(input.initiatingSubjectId);
  const limit = input.limit ?? 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new Error("indexed document list limit must be between 1 and 100");
  }
  const afterSequence = input.checkpoint
    ? decodeDocumentIndexCheckpoint(input.checkpoint, {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        initiatingSubjectId,
      })
    : 0n;
  const access = await resolveEffectiveDocumentAccess(db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    initiatingSubjectId,
    surface: "agent",
    agentAuthority: input.agentAuthority,
  });
  const rows = await withDocumentAccountRls(
    db,
    input.accountId,
    input.workspaceId,
    access,
    async (scopedDb) =>
      await scopedDb
        .select()
        .from(schema.documents)
        .where(
          and(
            eq(schema.documents.accountId, input.accountId),
            eq(schema.documents.status, "ready"),
            isNotNull(schema.documents.indexSequence),
            gt(schema.documents.indexSequence, afterSequence),
            ...documentAccessConditions(input.workspaceId, access),
          ),
        )
        .orderBy(asc(schema.documents.indexSequence))
        .limit(limit + 1),
  );
  const hasMore = rows.length > limit;
  const pageRows = rows.slice(0, limit);
  const nextSequence = pageRows.at(-1)?.indexSequence ?? afterSequence;
  if (nextSequence === null) {
    throw new Error("ready document is missing its index sequence");
  }
  return {
    documents: pageRows.map(mapIndexedDocumentSummary),
    nextCheckpoint: encodeDocumentIndexCheckpoint({
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      initiatingSubjectId,
      sequence: nextSequence,
    }),
    hasMore,
  };
}

export function encodeDocumentIndexCheckpoint(input: {
  accountId: string;
  workspaceId: string;
  initiatingSubjectId: string;
  sequence: bigint;
}): string {
  if (input.sequence < 0n) throw new Error("document index checkpoint sequence is invalid");
  return Buffer.from(
    JSON.stringify({
      v: 1,
      s: documentIndexCheckpointScope(input),
      q: input.sequence.toString(),
    }),
    "utf8",
  ).toString("base64url");
}

export function decodeDocumentIndexCheckpoint(
  value: string,
  scope: {
    accountId: string;
    workspaceId: string;
    initiatingSubjectId: string;
  },
): bigint {
  try {
    if (!value || value.length > DOCUMENT_INDEX_CHECKPOINT_MAX_CHARS) {
      throw new Error("checkpoint length");
    }
    const bytes = Buffer.from(value, "base64url");
    if (bytes.toString("base64url") !== value) throw new Error("checkpoint encoding");
    const parsed = JSON.parse(bytes.toString("utf8")) as Record<string, unknown>;
    if (
      Object.keys(parsed).sort().join(",") !== "q,s,v" ||
      parsed.v !== 1 ||
      typeof parsed.s !== "string" ||
      typeof parsed.q !== "string" ||
      !/^(0|[1-9][0-9]*)$/.test(parsed.q)
    ) {
      throw new Error("checkpoint payload");
    }
    if (parsed.s !== documentIndexCheckpointScope(scope)) {
      throw new Error("document index checkpoint belongs to a different workspace or subject");
    }
    return BigInt(parsed.q);
  } catch (error) {
    if (
      error instanceof Error &&
      error.message === "document index checkpoint belongs to a different workspace or subject"
    ) {
      throw error;
    }
    throw new Error("invalid document index checkpoint", { cause: error });
  }
}

function documentIndexCheckpointScope(input: {
  accountId: string;
  workspaceId: string;
  initiatingSubjectId: string;
}): string {
  return createHash("sha256")
    .update("opengeni:document-index-checkpoint:v1\0")
    .update(input.accountId)
    .update("\0")
    .update(input.workspaceId)
    .update("\0")
    .update(canonicalEffectiveDocumentSubject(input.initiatingSubjectId))
    .digest("hex");
}
