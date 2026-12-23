import { createHash } from "node:crypto";
import type { ScopedKnowledgeScope } from "@opengeni/contracts";
import { sql } from "drizzle-orm";
import { type Database, setSubjectRlsContext, withRlsContext } from "../../src/database";
import * as schema from "../../src/schema";

// Rows for the source, document and claim tables behind scoped knowledge,
// written the way the application role may write them: plain inserts under the
// caller's row-level security, and the database's own routines wherever a head
// or a lifecycle moves. Nothing here retries, converges or checks input, so a
// test sees exactly what PostgreSQL decides.

export type KnowledgeRowActor = {
  kind: "human" | "service" | "agent";
  subjectId: string;
  initiatingHumanSubjectId: string | null;
};

export type KnowledgeRowContext = {
  accountId: string;
  workspaceId: string;
  actor: KnowledgeRowActor;
};

type RowScope = {
  scopeKind: string;
  scopeWorkspaceId: string | null;
  scopeSubjectId: string | null;
  scopeKey: string;
};

export function knowledgeRowHash(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function scopeColumns(scope: ScopedKnowledgeScope): RowScope {
  return {
    scopeKind: scope.kind,
    scopeWorkspaceId: scope.workspaceId,
    scopeSubjectId: scope.subjectId,
    scopeKey: `${scope.kind}:${scope.workspaceId ?? "-"}:${scope.subjectId ?? "-"}`,
  };
}

function rowScope(row: RowScope): RowScope {
  return {
    scopeKind: row.scopeKind,
    scopeWorkspaceId: row.scopeWorkspaceId,
    scopeSubjectId: row.scopeSubjectId,
    scopeKey: row.scopeKey,
  };
}

function writeColumns(context: KnowledgeRowContext, operationId: string) {
  return {
    accountId: context.accountId,
    operationId,
    inputHash: knowledgeRowHash(operationId),
    actorKind: context.actor.kind,
    actorSubjectId: context.actor.subjectId,
    initiatingHumanSubjectId: context.actor.initiatingHumanSubjectId,
  };
}

async function asActor<T>(
  db: Database,
  context: KnowledgeRowContext,
  write: (scopedDb: Database) => Promise<T>,
): Promise<T> {
  return await withRlsContext(
    db,
    { accountId: context.accountId, workspaceId: context.workspaceId },
    async (scopedDb) => {
      if (context.actor.initiatingHumanSubjectId !== null) {
        await setSubjectRlsContext(scopedDb, context.actor.initiatingHumanSubjectId);
      }
      return await write(scopedDb);
    },
  );
}

export async function insertKnowledgeSource(
  db: Database,
  context: KnowledgeRowContext,
  input: { label: string; scope: ScopedKnowledgeScope; providerKey?: string; sourceKind?: string },
) {
  return await asActor(db, context, async (scopedDb) => {
    const [provider] = await scopedDb
      .insert(schema.knowledgeProviders)
      .values({
        ...writeColumns(context, `${input.label}-provider`),
        ...scopeColumns(input.scope),
        providerKey: input.providerKey ?? `provider-${input.label}`,
        externalTenantId: `tenant-${input.label}`,
      })
      .returning();
    const [source] = await scopedDb
      .insert(schema.knowledgeSources)
      .values({
        ...writeColumns(context, `${input.label}-source`),
        ...scopeColumns(input.scope),
        providerId: provider!.id,
        externalSourceId: `source-${input.label}`,
        sourceKind: input.sourceKind ?? "test",
      })
      .returning();
    return { provider: provider!, source: source! };
  });
}

export async function insertKnowledgeSourceObject(
  db: Database,
  context: KnowledgeRowContext,
  input: { label: string; source: typeof schema.knowledgeSources.$inferSelect },
) {
  return await asActor(db, context, async (scopedDb) => {
    const [object] = await scopedDb
      .insert(schema.knowledgeSourceObjects)
      .values({
        ...writeColumns(context, `${input.label}-object`),
        ...rowScope(input.source),
        sourceId: input.source.id,
        externalObjectId: `object-${input.label}`,
      })
      .returning();
    return object!;
  });
}

/** Adds an ACL version and moves the source's ACL head to it, in one transaction. */
export async function advanceKnowledgeSourceAcl(
  db: Database,
  context: KnowledgeRowContext,
  input: {
    operationId: string;
    source: typeof schema.knowledgeSources.$inferSelect;
    audience: ScopedKnowledgeScope;
    expectedAclGeneration: number;
  },
) {
  return await asActor(db, context, async (scopedDb) => {
    const columns = writeColumns(context, input.operationId);
    const [acl] = await scopedDb
      .insert(schema.knowledgeSourceAclVersions)
      .values({
        ...columns,
        ...scopeColumns(input.audience),
        sourceId: input.source.id,
        sourceScopeKey: input.source.scopeKey,
        generation: input.expectedAclGeneration + 1,
        aclVersion: `v${input.expectedAclGeneration + 1}`,
        aclHash: knowledgeRowHash(`acl:${input.operationId}`),
        agentAccess: true,
      })
      .returning();
    await scopedDb.execute(sql`
      SELECT scoped_knowledge_advance_source_acl(
        ${context.accountId}::uuid, ${input.source.id}::uuid,
        ${input.source.lifecycleGeneration}::bigint, ${input.expectedAclGeneration}::bigint,
        ${acl!.id}::uuid, ${columns.operationId}, ${columns.inputHash}, 'observed',
        ${columns.actorKind}, ${columns.actorSubjectId}, ${columns.initiatingHumanSubjectId}
      )`);
    return acl!;
  });
}

/** Adds a document version and moves the object's version head to it, in one transaction. */
export async function advanceKnowledgeObjectVersion(
  db: Database,
  context: KnowledgeRowContext,
  input: {
    operationId: string;
    object: typeof schema.knowledgeSourceObjects.$inferSelect;
    acl: typeof schema.knowledgeSourceAclVersions.$inferSelect;
    expectedVersionGeneration: number;
  },
) {
  return await asActor(db, context, async (scopedDb) => {
    const columns = writeColumns(context, input.operationId);
    const [version] = await scopedDb
      .insert(schema.knowledgeDocumentVersions)
      .values({
        ...columns,
        ...rowScope(input.object),
        sourceId: input.object.sourceId,
        objectId: input.object.id,
        versionGeneration: input.expectedVersionGeneration + 1,
        externalVersionId: `version-${input.operationId}`,
        contentSha256: knowledgeRowHash(`content:${input.operationId}`),
        ingestionKey: `${input.operationId}-ingestion`,
        aclVersionId: input.acl.id,
        aclGeneration: input.acl.generation,
      })
      .returning();
    await scopedDb.execute(sql`
      SELECT scoped_knowledge_advance_object_version(
        ${context.accountId}::uuid, ${input.object.id}::uuid,
        ${input.object.lifecycleGeneration}::bigint, ${input.expectedVersionGeneration}::bigint,
        ${version!.id}::uuid, ${columns.operationId}, ${columns.inputHash}, 'observed',
        ${columns.actorKind}, ${columns.actorSubjectId}, ${columns.initiatingHumanSubjectId}
      )`);
    return version!;
  });
}

export async function applyKnowledgeLifecycle(
  db: Database,
  context: KnowledgeRowContext,
  input: {
    operationId: string;
    targetKind: "provider" | "source" | "object";
    targetId: string;
    eventType: "disabled" | "revoked" | "deleted" | "restored";
    expectedGeneration: number;
    /** Defaults to one hash per operation; another value is a replay with different input. */
    inputHash?: string;
  },
): Promise<{ lifecycleState: string; lifecycleGeneration: number; replayed: boolean }> {
  return await asActor(db, context, async (scopedDb) => {
    const columns = writeColumns(context, input.operationId);
    const rows = (await scopedDb.execute(sql`
      SELECT * FROM scoped_knowledge_apply_lifecycle(
        ${context.accountId}::uuid, ${input.targetKind}, ${input.targetId}::uuid,
        ${input.eventType}, ${input.expectedGeneration}::bigint, ${columns.operationId},
        ${input.inputHash ?? columns.inputHash}, ${input.eventType},
        ${columns.actorKind}, ${columns.actorSubjectId}, ${columns.initiatingHumanSubjectId}
      )`)) as unknown as Array<{
      lifecycle_state: string;
      lifecycle_generation: number | string;
      replayed: boolean;
    }>;
    return {
      lifecycleState: rows[0]!.lifecycle_state,
      lifecycleGeneration: Number(rows[0]!.lifecycle_generation),
      replayed: rows[0]!.replayed,
    };
  });
}

export async function insertKnowledgeSyncRun(
  db: Database,
  context: KnowledgeRowContext,
  input: {
    operationId: string;
    source: typeof schema.knowledgeSources.$inferSelect;
    inputSyncGeneration: number;
    inputCursor: string | null;
  },
) {
  return await asActor(db, context, async (scopedDb) => {
    const [run] = await scopedDb
      .insert(schema.knowledgeSyncRuns)
      .values({
        ...writeColumns(context, input.operationId),
        ...rowScope(input.source),
        sourceId: input.source.id,
        inputSyncGeneration: input.inputSyncGeneration,
        inputLifecycleGeneration: input.source.lifecycleGeneration,
        inputCursor: input.inputCursor,
      })
      .returning();
    return run!;
  });
}

export async function completeKnowledgeSyncRun(
  db: Database,
  context: KnowledgeRowContext,
  input: { runId: string; outputCursor: string; completionHash: string },
): Promise<void> {
  await asActor(db, context, async (scopedDb) => {
    await scopedDb.execute(sql`
      SELECT * FROM scoped_knowledge_complete_sync(
        ${context.accountId}::uuid, ${input.runId}::uuid, 'succeeded', ${input.outputCursor},
        null::timestamptz, '{}'::jsonb, null, ${input.completionHash}, 'complete'
      )`);
  });
}

/** A claim about one new entity, with one document version as its supporting evidence. */
export async function insertKnowledgeClaimWithEvidence(
  db: Database,
  context: KnowledgeRowContext,
  input: {
    label: string;
    scope: ScopedKnowledgeScope;
    version: typeof schema.knowledgeDocumentVersions.$inferSelect;
  },
) {
  return await asActor(db, context, async (scopedDb) => {
    const scope = scopeColumns(input.scope);
    const [entity] = await scopedDb
      .insert(schema.knowledgeEntities)
      .values({
        ...writeColumns(context, `${input.label}-entity`),
        ...scope,
        entityType: "concept",
        normalizedKey: input.label,
        displayName: input.label,
      })
      .returning();
    const [fact] = await scopedDb
      .insert(schema.knowledgeFacts)
      .values({
        ...writeColumns(context, `${input.label}-fact`),
        ...scope,
        subjectEntityId: entity!.id,
        predicateKey: "status",
        objectKind: "text",
        objectValue: input.label,
        objectHash: knowledgeRowHash(`fact:${input.label}`),
      })
      .returning();
    const [claim] = await scopedDb
      .insert(schema.knowledgeClaims)
      .values({
        ...writeColumns(context, `${input.label}-claim`),
        ...scope,
        factId: fact!.id,
        origin: "inferred",
        confidenceBps: 9_000,
        effectiveAt: new Date(Date.now() - 1_000),
        extractionMethod: "test",
      })
      .returning();
    const [evidence] = await scopedDb
      .insert(schema.knowledgeClaimEvidence)
      .values({
        ...writeColumns(context, `${input.label}-evidence`),
        ...scope,
        claimId: claim!.id,
        documentVersionId: input.version.id,
        polarity: "supports",
        contentHash: input.version.contentSha256,
      })
      .returning();
    return { claim: claim!, evidence: evidence! };
  });
}

export async function insertKnowledgeChangeProposal(
  db: Database,
  context: KnowledgeRowContext,
  input: {
    label: string;
    claim: typeof schema.knowledgeClaims.$inferSelect;
    evidence: typeof schema.knowledgeClaimEvidence.$inferSelect;
    targetKind: string;
    targetScope: string;
    targetKey: string;
    content: string;
  },
) {
  return await asActor(db, context, async (scopedDb) => {
    const [proposal] = await scopedDb
      .insert(schema.knowledgeChangeProposals)
      .values({
        ...writeColumns(context, `${input.label}-proposal`),
        ...rowScope(input.claim),
        targetKind: input.targetKind,
        targetScope: input.targetScope,
        targetKey: input.targetKey,
        content: input.content,
        contentHash: knowledgeRowHash(input.content),
        claimId: input.claim.id,
        evidenceId: input.evidence.id,
      })
      .returning();
    return proposal!;
  });
}
