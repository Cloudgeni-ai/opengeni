import type {
  KnowledgeMemory,
  KnowledgeMemoryKind,
  KnowledgeMemoryStatus,
  KnowledgeSourceRef,
} from "@opengeni/contracts";
import type * as schema from "../schema";
import { confidenceFromStorage } from "../column-values";
import { fromPostgresLosslessText } from "../lossless-json";

export function mapKnowledgeMemory(
  row: typeof schema.knowledgeMemories.$inferSelect,
): KnowledgeMemory {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    status: row.status as KnowledgeMemoryStatus,
    kind: row.kind as KnowledgeMemoryKind,
    scope: row.scope,
    scopeType: row.scopeType,
    scopeSubjectId: row.scopeSubjectId ?? null,
    scopeSessionId: row.scopeSessionId ?? null,
    text: fromPostgresLosslessText(row.text, row.textCodecVersion),
    sourceRefs: Array.isArray(row.sourceRefs) ? (row.sourceRefs as KnowledgeSourceRef[]) : [],
    confidence: confidenceFromStorage(row.confidence),
    metadata: row.metadata,
    createdBySessionId: row.createdBySessionId,
    reviewedBy: row.reviewedBy,
    reviewedAt: row.reviewedAt ? row.reviewedAt.toISOString() : null,
    pinned: row.pinned,
    usageCount: row.usageCount,
    lastUsedAt: row.lastUsedAt ? row.lastUsedAt.toISOString() : null,
    supersedesId: row.supersedesId,
    supersededById: row.supersededById,
    validFrom: row.validFrom.toISOString(),
    validUntil: row.validUntil ? row.validUntil.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}
