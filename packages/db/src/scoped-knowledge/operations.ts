import type { ScopedKnowledgeActor, ScopedKnowledgeScope } from "@opengeni/contracts";
import { and, eq, sql } from "drizzle-orm";
import * as schema from "../schema";
import type { Database } from "../database";
import {
  type ConvergentKnowledgeOperationKind,
  ScopedKnowledgeConflictError,
  actorColumns,
  scopeColumns,
} from "./context";

export async function lockConvergentKnowledgeOperation(
  db: Database,
  input: {
    accountId: string;
    operationKind: ConvergentKnowledgeOperationKind;
    operationNamespace: string;
    operationId: string;
    inputHash: string;
  },
): Promise<string | null> {
  const lockIdentity = [
    "scoped-knowledge",
    input.accountId,
    input.operationKind,
    input.operationNamespace,
    input.operationId,
  ].join(":");
  await db.execute(sql`select pg_advisory_xact_lock(hashtextextended(${lockIdentity}, 0::bigint))`);
  const [receipt] = await db
    .select()
    .from(schema.knowledgeOperationReceipts)
    .where(
      and(
        eq(schema.knowledgeOperationReceipts.accountId, input.accountId),
        eq(schema.knowledgeOperationReceipts.operationKind, input.operationKind),
        eq(schema.knowledgeOperationReceipts.operationNamespace, input.operationNamespace),
        eq(schema.knowledgeOperationReceipts.operationId, input.operationId),
      ),
    )
    .limit(1);
  if (!receipt) return null;
  if (receipt.inputHash !== input.inputHash) {
    throw new ScopedKnowledgeConflictError(
      "Knowledge operation id was replayed with different immutable input",
    );
  }
  return receipt.resultId;
}

export async function recordConvergentKnowledgeOperation(
  db: Database,
  input: {
    accountId: string;
    scope: ScopedKnowledgeScope;
    operationKind: ConvergentKnowledgeOperationKind;
    operationNamespace: string;
    operationId: string;
    inputHash: string;
    resultId: string;
    actor: ScopedKnowledgeActor;
  },
): Promise<void> {
  await db.insert(schema.knowledgeOperationReceipts).values({
    accountId: input.accountId,
    ...scopeColumns(input.scope),
    operationKind: input.operationKind,
    operationNamespace: input.operationNamespace,
    operationId: input.operationId,
    inputHash: input.inputHash,
    resultId: input.resultId,
    ...actorColumns(input.actor),
  });
}
