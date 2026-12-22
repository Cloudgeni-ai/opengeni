import type {
  KnowledgeChangeProposalRecord,
  KnowledgeClaimOrigin,
  KnowledgeClaimRecord,
  KnowledgeDocumentVersionRecord,
  KnowledgeFactObjectKind,
  KnowledgeFactRecord,
  KnowledgeLifecycleState,
  KnowledgeProviderRecord,
  KnowledgeSourceAclVersionRecord,
  KnowledgeSourceObjectRecord,
  KnowledgeSourceRecord,
  KnowledgeSyncRunRecord,
  ScopedKnowledgeScope,
} from "@opengeni/contracts";
import type * as schema from "../schema";
import {
  type ScopedRow,
  type VersionRow,
  iso,
  optionalIso,
  scopedKnowledgeScopeKey,
} from "./context";

export function scopeFromRow(row: ScopedRow): ScopedKnowledgeScope {
  if (row.scopeKind === "organization") {
    return { kind: "organization", workspaceId: null, subjectId: null };
  }
  if (row.scopeKind === "workspace") {
    return { kind: "workspace", workspaceId: row.scopeWorkspaceId!, subjectId: null };
  }
  return {
    kind: "personal",
    workspaceId: row.scopeWorkspaceId,
    subjectId: row.scopeSubjectId!,
  };
}

export function sameScope(row: ScopedRow, scope: ScopedKnowledgeScope): boolean {
  return row.scopeKey === scopedKnowledgeScopeKey(scope);
}

type ProviderRow = typeof schema.knowledgeProviders.$inferSelect;

type SourceRow = typeof schema.knowledgeSources.$inferSelect;

type AclRow = typeof schema.knowledgeSourceAclVersions.$inferSelect;

type SyncRow = typeof schema.knowledgeSyncRuns.$inferSelect;

type ObjectRow = typeof schema.knowledgeSourceObjects.$inferSelect;

type FactRow = typeof schema.knowledgeFacts.$inferSelect;

type ClaimRow = typeof schema.knowledgeClaims.$inferSelect;

type ProposalRow = typeof schema.knowledgeChangeProposals.$inferSelect;

export function providerFromRow(row: ProviderRow): KnowledgeProviderRecord {
  return {
    id: row.id,
    accountId: row.accountId,
    scope: scopeFromRow(row),
    providerKey: row.providerKey,
    externalTenantId: row.externalTenantId,
    lifecycleState: row.lifecycleState as KnowledgeLifecycleState,
    lifecycleGeneration: row.lifecycleGeneration,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  };
}

export function sourceFromRow(row: SourceRow): KnowledgeSourceRecord {
  return {
    id: row.id,
    accountId: row.accountId,
    providerId: row.providerId,
    scope: scopeFromRow(row),
    externalSourceId: row.externalSourceId,
    sourceKind: row.sourceKind,
    sourceUri: row.sourceUri,
    currentAclGeneration: row.currentAclGeneration,
    syncGeneration: row.syncGeneration,
    syncCursor: row.syncCursor,
    lifecycleState: row.lifecycleState as KnowledgeLifecycleState,
    lifecycleGeneration: row.lifecycleGeneration,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  };
}

export function aclFromRow(row: AclRow): KnowledgeSourceAclVersionRecord {
  return {
    id: row.id,
    accountId: row.accountId,
    sourceId: row.sourceId,
    generation: row.generation,
    aclVersion: row.aclVersion,
    aclHash: row.aclHash,
    audience: scopeFromRow(row),
    agentAccess: row.agentAccess,
    createdAt: iso(row.createdAt),
  };
}

export function syncFromRow(row: SyncRow): KnowledgeSyncRunRecord {
  return {
    id: row.id,
    accountId: row.accountId,
    sourceId: row.sourceId,
    operationId: row.operationId,
    state: row.state as KnowledgeSyncRunRecord["state"],
    inputSyncGeneration: row.inputSyncGeneration,
    inputLifecycleGeneration: row.inputLifecycleGeneration,
    inputCursor: row.inputCursor,
    outputCursor: row.outputCursor,
    watermark: optionalIso(row.watermark),
    metadata: row.metadata,
    errorCode: row.errorCode,
    startedAt: iso(row.startedAt),
    completedAt: optionalIso(row.completedAt),
  };
}

export function objectFromRow(row: ObjectRow): KnowledgeSourceObjectRecord {
  return {
    id: row.id,
    accountId: row.accountId,
    sourceId: row.sourceId,
    scope: scopeFromRow(row),
    externalObjectId: row.externalObjectId,
    documentId: row.documentId,
    lifecycleState: row.lifecycleState as KnowledgeLifecycleState,
    lifecycleGeneration: row.lifecycleGeneration,
    versionGeneration: row.versionGeneration,
    currentVersionId: row.currentVersionId,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  };
}

export function versionFromRow(row: VersionRow): KnowledgeDocumentVersionRecord {
  return {
    id: row.id,
    accountId: row.accountId,
    sourceId: row.sourceId,
    objectId: row.objectId,
    scope: scopeFromRow(row),
    versionGeneration: row.versionGeneration,
    externalVersionId: row.externalVersionId,
    contentSha256: row.contentSha256,
    ingestionKey: row.ingestionKey,
    aclVersionId: row.aclVersionId,
    aclGeneration: row.aclGeneration,
    documentId: row.documentId,
    fileId: row.fileId,
    createdAt: iso(row.createdAt),
  };
}

export function factFromRow(row: FactRow): KnowledgeFactRecord {
  return {
    id: row.id,
    accountId: row.accountId,
    scope: scopeFromRow(row),
    subjectEntityId: row.subjectEntityId,
    predicateKey: row.predicateKey,
    objectKind: row.objectKind as KnowledgeFactObjectKind,
    objectEntityId: row.objectEntityId,
    objectValue: row.objectValue ?? null,
    objectHash: row.objectHash,
    createdAt: iso(row.createdAt),
  };
}

export function claimFromRow(row: ClaimRow): KnowledgeClaimRecord {
  return {
    id: row.id,
    accountId: row.accountId,
    scope: scopeFromRow(row),
    factId: row.factId,
    origin: row.origin as KnowledgeClaimOrigin,
    confidenceBps: row.confidenceBps,
    effectiveAt: iso(row.effectiveAt),
    expiresAt: optionalIso(row.expiresAt),
    extractionMethod: row.extractionMethod,
    modelProvider: row.modelProvider,
    modelName: row.modelName,
    modelVersion: row.modelVersion,
    createdAt: iso(row.createdAt),
  };
}

export function proposalFromRow(row: ProposalRow): KnowledgeChangeProposalRecord {
  return {
    id: row.id,
    accountId: row.accountId,
    scope: scopeFromRow(row),
    targetKind: row.targetKind as KnowledgeChangeProposalRecord["targetKind"],
    targetScope: row.targetScope,
    targetKey: row.targetKey,
    content: row.content,
    contentHash: row.contentHash,
    claimId: row.claimId,
    evidenceId: row.evidenceId,
    status: "proposed",
    createdAt: iso(row.createdAt),
  };
}
