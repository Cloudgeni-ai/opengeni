import type { KnowledgeChangeProposalRecord, ScopedKnowledgeScope } from "@opengeni/contracts";
import { and, eq } from "drizzle-orm";
import { createHash } from "node:crypto";
import * as schema from "../schema";
import type { Database } from "../database";
import {
  type KnowledgeWriteContext,
  ScopedKnowledgeConflictError,
  ScopedKnowledgeInvalidOperationError,
  actorColumns,
  boundedText,
  normalizedStableKey,
  scopedKnowledgeInputHash,
  translatePersistenceError,
  withKnowledgeWriteRls,
} from "./context";
import { proposalFromRow } from "./rows";

export async function createKnowledgeChangeProposal(
  db: Database,
  input: Omit<KnowledgeWriteContext, "scope"> & {
    claimId: string;
    evidenceId: string;
    targetKind: "instruction_policy" | "preference";
    targetScope: string;
    targetKey?: string | null;
    content: string;
  },
): Promise<KnowledgeChangeProposalRecord> {
  const content = boundedText(input.content, "content", 1_048_576);
  const contentHash = createHash("sha256").update(content, "utf8").digest("hex");
  const targetKey =
    input.targetKey == null
      ? null
      : input.targetKind === "preference"
        ? normalizedStableKey(input.targetKey, "targetKey", 96)
        : boundedText(input.targetKey, "targetKey", 96);
  const placeholderScope: ScopedKnowledgeScope = {
    kind: "workspace",
    workspaceId: input.workspaceId,
    subjectId: null,
  };
  return await withKnowledgeWriteRls(
    db,
    { ...input, scope: placeholderScope },
    async (scopedDb) => {
      try {
        const [claim, evidence] = await Promise.all([
          scopedDb
            .select()
            .from(schema.knowledgeClaims)
            .where(eq(schema.knowledgeClaims.id, input.claimId))
            .limit(1),
          scopedDb
            .select()
            .from(schema.knowledgeClaimEvidence)
            .where(eq(schema.knowledgeClaimEvidence.id, input.evidenceId))
            .limit(1),
        ]).then(([claims, evidenceRows]) => [claims[0], evidenceRows[0]] as const);
        if (
          !claim ||
          !evidence ||
          evidence.claimId !== claim.id ||
          evidence.polarity !== "supports"
        ) {
          throw new ScopedKnowledgeInvalidOperationError(
            "Knowledge change proposals require exact supporting claim evidence",
          );
        }
        const inputHash = scopedKnowledgeInputHash({
          claimId: input.claimId,
          evidenceId: input.evidenceId,
          targetKind: input.targetKind,
          targetScope: input.targetScope,
          targetKey,
          contentHash,
          actor: input.actor,
        });
        const [created] = await scopedDb
          .insert(schema.knowledgeChangeProposals)
          .values({
            accountId: input.accountId,
            scopeKind: claim.scopeKind,
            scopeWorkspaceId: claim.scopeWorkspaceId,
            scopeSubjectId: claim.scopeSubjectId,
            scopeKey: claim.scopeKey,
            targetKind: input.targetKind,
            targetScope: input.targetScope,
            targetKey,
            content,
            contentHash,
            claimId: claim.id,
            evidenceId: evidence.id,
            operationId: input.operationId,
            inputHash,
            ...actorColumns(input.actor),
          })
          .onConflictDoNothing()
          .returning();
        const row =
          created ??
          (
            await scopedDb
              .select()
              .from(schema.knowledgeChangeProposals)
              .where(
                and(
                  eq(schema.knowledgeChangeProposals.accountId, input.accountId),
                  eq(schema.knowledgeChangeProposals.operationId, input.operationId),
                ),
              )
              .limit(1)
          )[0];
        if (!row || row.inputHash !== inputHash) {
          throw new ScopedKnowledgeConflictError(
            "Change-proposal operation id was replayed with different input",
          );
        }
        return proposalFromRow(row);
      } catch (error) {
        if (error instanceof Error && error.name.startsWith("ScopedKnowledge")) throw error;
        translatePersistenceError(error, "Knowledge change proposal conflicted");
      }
    },
  );
}
