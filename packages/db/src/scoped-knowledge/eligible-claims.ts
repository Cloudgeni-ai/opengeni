import type {
  EligibleKnowledgeClaim,
  KnowledgeClaimOrigin,
  KnowledgeFactObjectKind,
} from "@opengeni/contracts";
import { sql } from "drizzle-orm";
import type { Database } from "../database";
import {
  type KnowledgeReadContext,
  ScopedKnowledgeInvalidOperationError,
  type ScopedRow,
  iso,
  optionalIso,
  withKnowledgeReadRls,
} from "./context";
import { scopeFromRow } from "./rows";

type EligibleRow = {
  claim_id: string;
  claim_account_id: string;
  claim_scope_kind: string;
  claim_scope_workspace_id: string | null;
  claim_scope_subject_id: string | null;
  claim_scope_key: string;
  fact_id: string;
  origin: KnowledgeClaimOrigin;
  confidence_bps: number;
  effective_at: Date | string;
  expires_at: Date | string | null;
  extraction_method: string;
  model_provider: string | null;
  model_name: string | null;
  model_version: string | null;
  claim_created_at: Date | string;
  subject_entity_id: string;
  predicate_key: string;
  object_kind: KnowledgeFactObjectKind;
  object_entity_id: string | null;
  object_value: unknown | null;
  object_hash: string;
  fact_created_at: Date | string;
  supporting_evidence_count: number | string;
};

async function eligibleKnowledgeClaimRows(
  db: Database,
  input: KnowledgeReadContext & { limit: number },
  claimId: string | null,
): Promise<EligibleRow[]> {
  if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 100) {
    throw new ScopedKnowledgeInvalidOperationError("limit must be between 1 and 100");
  }
  const agentOnly = input.surface === "agent";
  return await withKnowledgeReadRls(db, input, async (scopedDb) => {
    return (await scopedDb.execute(sql`
      SELECT
        claim.id AS claim_id,
        claim.account_id AS claim_account_id,
        claim.scope_kind AS claim_scope_kind,
        claim.scope_workspace_id AS claim_scope_workspace_id,
        claim.scope_subject_id AS claim_scope_subject_id,
        claim.scope_key AS claim_scope_key,
        claim.fact_id,
        claim.origin,
        claim.confidence_bps,
        claim.effective_at,
        claim.expires_at,
        claim.extraction_method,
        claim.model_provider,
        claim.model_name,
        claim.model_version,
        claim.created_at AS claim_created_at,
        fact.subject_entity_id,
        fact.predicate_key,
        fact.object_kind,
        fact.object_entity_id,
        fact.object_value,
        fact.object_hash,
        fact.created_at AS fact_created_at,
        (
          SELECT count(*)::int
          FROM knowledge_claim_evidence support
          WHERE support.claim_id = claim.id AND support.polarity = 'supports'
        ) AS supporting_evidence_count
      FROM knowledge_claims claim
      JOIN knowledge_facts fact ON fact.id = claim.fact_id
        AND fact.account_id = claim.account_id
        AND fact.scope_key = claim.scope_key
      JOIN LATERAL (
        SELECT review.state
        FROM knowledge_claim_reviews review
        WHERE review.claim_id = claim.id
        ORDER BY review.review_revision DESC
        LIMIT 1
      ) latest_review ON latest_review.state = 'approved'
      WHERE claim.effective_at <= transaction_timestamp()
        AND (claim.expires_at IS NULL OR claim.expires_at > transaction_timestamp())
        AND (${claimId}::uuid IS NULL OR claim.id = ${claimId}::uuid)
        AND EXISTS (
          SELECT 1 FROM knowledge_claim_evidence support
          WHERE support.claim_id = claim.id AND support.polarity = 'supports'
        )
        AND NOT EXISTS (
          SELECT 1
          FROM knowledge_claim_evidence support
          LEFT JOIN knowledge_document_versions version
            ON version.id = support.document_version_id
            AND version.account_id = support.account_id
            AND version.scope_key = support.scope_key
          LEFT JOIN knowledge_source_objects object
            ON object.id = version.object_id
            AND object.account_id = version.account_id
            AND object.scope_key = version.scope_key
          LEFT JOIN knowledge_sources source
            ON source.id = version.source_id
            AND source.account_id = version.account_id
            AND source.scope_key = version.scope_key
          LEFT JOIN knowledge_providers provider
            ON provider.id = source.provider_id
            AND provider.account_id = source.account_id
            AND provider.scope_key = source.scope_key
          LEFT JOIN knowledge_source_acl_versions evidence_acl
            ON evidence_acl.id = version.acl_version_id
            AND evidence_acl.account_id = version.account_id
            AND evidence_acl.source_id = version.source_id
            AND evidence_acl.generation = version.acl_generation
          LEFT JOIN knowledge_source_acl_versions current_acl
            ON current_acl.account_id = source.account_id
            AND current_acl.source_id = source.id
            AND current_acl.generation = source.current_acl_generation
          LEFT JOIN documents document
            ON document.id = version.document_id
            AND document.account_id = version.account_id
            AND document.workspace_id = version.scope_workspace_id
          LEFT JOIN document_chunks chunk
            ON chunk.id = support.document_chunk_id
            AND chunk.account_id = support.account_id
            AND chunk.workspace_id = support.scope_workspace_id
            AND chunk.document_id = version.document_id
          WHERE support.claim_id = claim.id
            AND support.polarity = 'supports'
            AND (
              version.id IS NULL
              OR object.id IS NULL OR object.lifecycle_state <> 'active'
              OR source.id IS NULL OR source.lifecycle_state <> 'active'
              OR provider.id IS NULL OR provider.lifecycle_state <> 'active'
              OR evidence_acl.id IS NULL
              OR current_acl.id IS NULL
              OR (${agentOnly} AND (NOT evidence_acl.agent_access OR NOT current_acl.agent_access))
              OR (
                version.document_id IS NOT NULL
                AND (
                  document.id IS NULL
                  OR document.status <> 'ready'
                  OR (
                    document.visibility = 'private'
                    AND document.created_by IS DISTINCT FROM ${input.initiatingSubjectId}
                  )
                  OR (${agentOnly} AND NOT document.agent_access)
                )
              )
              OR (support.document_chunk_id IS NOT NULL AND chunk.id IS NULL)
            )
        )
      ORDER BY claim.created_at DESC, claim.id DESC
      LIMIT ${input.limit}
    `)) as unknown as EligibleRow[];
  });
}

function eligibleFromRow(row: EligibleRow): EligibleKnowledgeClaim {
  const scopeRow: ScopedRow = {
    scopeKind: row.claim_scope_kind,
    scopeWorkspaceId: row.claim_scope_workspace_id,
    scopeSubjectId: row.claim_scope_subject_id,
    scopeKey: row.claim_scope_key,
  };
  return {
    claim: {
      id: row.claim_id,
      accountId: row.claim_account_id,
      scope: scopeFromRow(scopeRow),
      factId: row.fact_id,
      origin: row.origin,
      confidenceBps: Number(row.confidence_bps),
      effectiveAt: iso(row.effective_at),
      expiresAt: optionalIso(row.expires_at),
      extractionMethod: row.extraction_method,
      modelProvider: row.model_provider,
      modelName: row.model_name,
      modelVersion: row.model_version,
      createdAt: iso(row.claim_created_at),
    },
    fact: {
      id: row.fact_id,
      accountId: row.claim_account_id,
      scope: scopeFromRow(scopeRow),
      subjectEntityId: row.subject_entity_id,
      predicateKey: row.predicate_key,
      objectKind: row.object_kind,
      objectEntityId: row.object_entity_id,
      objectValue: row.object_value,
      objectHash: row.object_hash,
      createdAt: iso(row.fact_created_at),
    },
    reviewState: "approved",
    supportingEvidenceCount: Number(row.supporting_evidence_count),
  };
}

export async function listEligibleKnowledgeClaims(
  db: Database,
  input: KnowledgeReadContext & { limit?: number | undefined },
): Promise<EligibleKnowledgeClaim[]> {
  const rows = await eligibleKnowledgeClaimRows(db, { ...input, limit: input.limit ?? 50 }, null);
  return rows.map(eligibleFromRow);
}

export async function getEligibleKnowledgeClaim(
  db: Database,
  input: KnowledgeReadContext & { claimId: string },
): Promise<EligibleKnowledgeClaim | null> {
  const rows = await eligibleKnowledgeClaimRows(db, { ...input, limit: 1 }, input.claimId);
  return rows[0] ? eligibleFromRow(rows[0]) : null;
}
