import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { losslessCodecVersion, losslessText } from "../lossless-columns";
import { managedAccounts } from "./accounts";
import { vector } from "./columns";
import { files } from "./files";
import { organizationUserResourceAuthorities } from "./resource-authority";
import { sessions } from "./sessions";
import { workspaces } from "./workspaces";

export const documentBases = pgTable(
  "document_bases",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    description: text("description"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    workspaceCreated: index("document_bases_workspace_created_idx").on(
      table.workspaceId,
      table.createdAt,
    ),
    defaultName: uniqueIndex("document_bases_workspace_default_name_uq")
      .on(table.workspaceId)
      .where(sql`lower(btrim(${table.name})) = 'default'`),
  }),
);

export const documents = pgTable(
  "documents",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    baseId: uuid("base_id")
      .notNull()
      .references(() => documentBases.id, { onDelete: "cascade" }),
    fileId: uuid("file_id")
      .notNull()
      .references(() => files.id, { onDelete: "restrict" }),
    status: text("status").notNull().default("queued"),
    // The newest indexing run; only that run may write the status (indexing.ts).
    indexingRunId: uuid("indexing_run_id"),
    title: text("title").notNull(),
    parser: text("parser").notNull().default("liteparse"),
    chunkCount: integer("chunk_count").notNull().default(0),
    error: text("error"),
    sourceKind: text("source_kind").notNull().default("manual_upload"),
    sourceUri: text("source_uri"),
    sourceExternalId: text("source_external_id"),
    sourceTitle: text("source_title"),
    sourceAuthor: text("source_author"),
    sourceCreatedAt: timestamp("source_created_at", { withTimezone: true }),
    sourceUpdatedAt: timestamp("source_updated_at", { withTimezone: true }),
    sourceVersion: text("source_version"),
    // Connector imports keep immutable source-object/version identity separate
    // from the content-addressed file row so equal bytes never collapse two
    // independently authorized provider objects into one Document.
    knowledgeSourceIdentity: text("knowledge_source_identity"),
    aclTags: jsonb("acl_tags").$type<string[]>().notNull().default([]),
    // Durable authorization tuple. The workspace_id above remains ingestion
    // provenance; organization authority deliberately has no workspace owner.
    authorityKind: text("authority_kind").notNull().default("workspace"),
    authorityWorkspaceId: uuid("authority_workspace_id"),
    authoritySubjectId: text("authority_subject_id"),
    // Activated personal documents follow their organization membership across
    // workspaces. Legacy personal rows retain a null authority id and their
    // original workspace anchor; originWorkspaceId is provenance only.
    authorityId: uuid("authority_id"),
    ownerOrganizationMembershipId: uuid("owner_organization_membership_id"),
    originWorkspaceId: uuid("origin_workspace_id").notNull(),
    // Per-document access controls. visibility 'private' restricts human reads to
    // created_by (a grant subject id, not a uuid); agent_access=false hides the
    // document from agent retrieval surfaces (docs MCP) while humans keep REST.
    visibility: text("visibility").notNull().default("workspace"),
    createdBy: text("created_by"),
    // Trusted ingestion causality, frozen before async source preparation.
    // createdBy/authority ownership is not verified initiating-human evidence.
    billingAttribution: jsonb("billing_attribution")
      .$type<import("../credit-debit-attribution").CreditDebitAttribution>()
      .notNull()
      .default({ kind: "unknown" }),
    agentAccess: boolean("agent_access").notNull().default(true),
    // Auto-curation output (knowledge drops).
    summary: text("summary"),
    topics: jsonb("topics").$type<string[]>().notNull().default([]),
    curationStatus: text("curation_status").notNull().default("none"),
    curation: jsonb("curation").$type<Record<string, unknown>>(),
    // Assigned only by the database whenever indexing transitions to ready.
    // Unlike updated_at, metadata refreshes and base moves cannot advance this
    // checkpoint order.
    indexSequence: bigint("index_sequence", { mode: "bigint" }),
    indexedAt: timestamp("indexed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    baseFile: uniqueIndex("documents_workspace_base_file_idx")
      .on(table.workspaceId, table.baseId, table.fileId)
      .where(sql`${table.knowledgeSourceIdentity} is null`),
    knowledgeSourceIdentity: uniqueIndex("documents_workspace_knowledge_source_identity_uq")
      .on(table.workspaceId, table.knowledgeSourceIdentity)
      .where(sql`${table.knowledgeSourceIdentity} is not null`),
    baseStatus: index("documents_workspace_base_status_idx").on(
      table.workspaceId,
      table.baseId,
      table.status,
    ),
    sourceKind: index("documents_workspace_source_kind_idx").on(
      table.workspaceId,
      table.sourceKind,
    ),
    sourceExternalId: index("documents_workspace_source_external_id_idx").on(
      table.workspaceId,
      table.sourceExternalId,
    ),
    curationStatus: index("documents_workspace_curation_status_idx").on(
      table.workspaceId,
      table.curationStatus,
    ),
    accountIndexSequence: index("documents_account_index_sequence_idx")
      .on(table.accountId, table.indexSequence)
      .where(sql`${table.status} = 'ready' and ${table.indexSequence} is not null`),
    authority: index("documents_authority_idx").on(
      table.accountId,
      table.authorityKind,
      table.authorityWorkspaceId,
      table.authoritySubjectId,
      table.status,
    ),
    authorityWorkspaceAccount: foreignKey({
      name: "documents_authority_workspace_fk",
      columns: [table.authorityWorkspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("restrict"),
    userAuthority: foreignKey({
      name: "documents_user_authority_fk",
      columns: [table.authorityId, table.accountId, table.ownerOrganizationMembershipId],
      foreignColumns: [
        organizationUserResourceAuthorities.id,
        organizationUserResourceAuthorities.accountId,
        organizationUserResourceAuthorities.organizationMembershipId,
      ],
    }).onDelete("restrict"),
    authorityState: check(
      "documents_authority_chk",
      sql`(${table.authorityKind} = 'organization' and ${table.authorityWorkspaceId} is null and ${table.authoritySubjectId} is null and ${table.authorityId} is null and ${table.ownerOrganizationMembershipId} is null)
        or (${table.authorityKind} = 'workspace' and ${table.authorityWorkspaceId} = ${table.workspaceId} and ${table.authoritySubjectId} is null and ${table.authorityId} is null and ${table.ownerOrganizationMembershipId} is null)
        or (${table.authorityKind} = 'personal' and nullif(btrim(${table.authoritySubjectId}), '') is not null and octet_length(convert_to(${table.authoritySubjectId}, 'UTF8')) <= 1024 and ${table.authoritySubjectId} = ${table.createdBy} and ((${table.authorityWorkspaceId} = ${table.workspaceId} and ${table.authorityId} is null and ${table.ownerOrganizationMembershipId} is null) or (${table.authorityWorkspaceId} is null and ${table.authorityId} is not null and ${table.ownerOrganizationMembershipId} is not null)))`,
    ),
    authorityVisibility: check(
      "documents_authority_visibility_chk",
      sql`(${table.authorityKind} = 'personal') = (${table.visibility} = 'private')`,
    ),
    originWorkspace: check(
      "documents_origin_workspace_chk",
      sql`${table.originWorkspaceId} = ${table.workspaceId}`,
    ),
    visibilityState: check(
      "documents_visibility_chk",
      sql`${table.visibility} in ('workspace', 'private')`,
    ),
    curationState: check(
      "documents_curation_status_chk",
      sql`${table.curationStatus} in ('none', 'pending', 'suggested', 'auto_filed', 'failed')`,
    ),
    privateCreator: check(
      "documents_private_creator_chk",
      sql`${table.visibility} <> 'private' or nullif(btrim(${table.createdBy}), '') is not null`,
    ),
    knowledgeSourceIdentityBounds: check(
      "documents_knowledge_source_identity_chk",
      sql`${table.knowledgeSourceIdentity} is null or length(btrim(${table.knowledgeSourceIdentity})) between 1 and 512`,
    ),
    topicsArray: check("documents_topics_array_chk", sql`jsonb_typeof(${table.topics}) = 'array'`),
    curationObject: check(
      "documents_curation_object_chk",
      sql`${table.curation} is null or jsonb_typeof(${table.curation}) = 'object'`,
    ),
    indexSequenceState: check(
      "documents_index_sequence_chk",
      sql`(${table.indexSequence} is null or ${table.indexSequence} > 0)
        and (${table.status} <> 'ready' or (${table.indexSequence} is not null and ${table.indexedAt} is not null))`,
    ),
  }),
);

export const documentChunks = pgTable(
  "document_chunks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    documentId: uuid("document_id")
      .notNull()
      .references(() => documents.id, { onDelete: "cascade" }),
    baseId: uuid("base_id")
      .notNull()
      .references(() => documentBases.id, { onDelete: "cascade" }),
    fileId: uuid("file_id")
      .notNull()
      .references(() => files.id, { onDelete: "restrict" }),
    chunkIndex: integer("chunk_index").notNull(),
    text: text("text").notNull(),
    metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull().default({}),
    authorityKind: text("authority_kind").notNull().default("workspace"),
    authorityWorkspaceId: uuid("authority_workspace_id"),
    authoritySubjectId: text("authority_subject_id"),
    authorityId: uuid("authority_id"),
    ownerOrganizationMembershipId: uuid("owner_organization_membership_id"),
    embedding: vector("embedding").notNull(),
    embeddingModel: text("embedding_model").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    documentIndex: uniqueIndex("document_chunks_workspace_document_index_idx").on(
      table.workspaceId,
      table.documentId,
      table.chunkIndex,
    ),
    base: index("document_chunks_workspace_base_idx").on(table.workspaceId, table.baseId),
    authority: index("document_chunks_authority_idx").on(
      table.accountId,
      table.authorityKind,
      table.authorityWorkspaceId,
      table.authoritySubjectId,
    ),
    authorityWorkspaceAccount: foreignKey({
      name: "document_chunks_authority_workspace_fk",
      columns: [table.authorityWorkspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("restrict"),
    userAuthority: foreignKey({
      name: "document_chunks_user_authority_fk",
      columns: [table.authorityId, table.accountId, table.ownerOrganizationMembershipId],
      foreignColumns: [
        organizationUserResourceAuthorities.id,
        organizationUserResourceAuthorities.accountId,
        organizationUserResourceAuthorities.organizationMembershipId,
      ],
    }).onDelete("restrict"),
    authorityState: check(
      "document_chunks_authority_chk",
      sql`(${table.authorityKind} = 'organization' and ${table.authorityWorkspaceId} is null and ${table.authoritySubjectId} is null and ${table.authorityId} is null and ${table.ownerOrganizationMembershipId} is null)
        or (${table.authorityKind} = 'workspace' and ${table.authorityWorkspaceId} = ${table.workspaceId} and ${table.authoritySubjectId} is null and ${table.authorityId} is null and ${table.ownerOrganizationMembershipId} is null)
        or (${table.authorityKind} = 'personal' and nullif(btrim(${table.authoritySubjectId}), '') is not null and octet_length(convert_to(${table.authoritySubjectId}, 'UTF8')) <= 1024 and ((${table.authorityWorkspaceId} = ${table.workspaceId} and ${table.authorityId} is null and ${table.ownerOrganizationMembershipId} is null) or (${table.authorityWorkspaceId} is null and ${table.authorityId} is not null and ${table.ownerOrganizationMembershipId} is not null)))`,
    ),
  }),
);

export const knowledgeMemories = pgTable(
  "knowledge_memories",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    status: text("status").notNull().default("proposed"),
    kind: text("kind").notNull().default("semantic"),
    scope: text("scope").notNull().default("workspace"),
    text: losslessText("text").notNull(),
    textCodecVersion: losslessCodecVersion("text_codec_version"),
    sourceRefs: jsonb("source_refs").$type<unknown[]>().notNull().default([]),
    confidence: integer("confidence").notNull().default(50),
    metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull().default({}),
    createdBySessionId: uuid("created_by_session_id").references(() => sessions.id, {
      onDelete: "set null",
    }),
    reviewedBy: text("reviewed_by"),
    reviewedAt: timestamp("reviewed_at", { withTimezone: true }),
    // Workspace Memory V1 (migration 0045). Embedding is nullable: fail-soft writes
    // (embedder unavailable) persist keyword-searchable rows without a vector.
    embedding: vector("embedding"),
    embeddingModel: text("embedding_model"),
    pinned: boolean("pinned").notNull().default(false),
    usageCount: integer("usage_count").notNull().default(0),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    // Self-referential supersession chain. FKs live in migration 0045 (ON DELETE SET
    // NULL); declared here as plain columns like the migration-only composite FK.
    supersedesId: uuid("supersedes_id"),
    supersededById: uuid("superseded_by_id"),
    validFrom: timestamp("valid_from", { withTimezone: true }).notNull().defaultNow(),
    validUntil: timestamp("valid_until", { withTimezone: true }),
    // Hierarchical memory foundation (migration 0152). `scope` remains the V1
    // compatibility projection; typed selectors are the fail-closed authority.
    scopeType: text("scope_type").notNull().default("workspace"),
    scopeSubjectId: text("scope_subject_id"),
    scopeRoleKey: text("scope_role_key"),
    scopeSessionId: uuid("scope_session_id"),
    namespace: text("namespace_key").notNull().default("general"),
    labels: text("labels").array().notNull().default([]),
    memoryVersion: integer("memory_version").notNull().default(1),
    createdByKind: text("created_by_kind").notNull().default("service"),
    createdBySubjectId: text("created_by_subject_id").notNull().default("unattributed-legacy"),
    createdByContext: jsonb("created_by_context")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({ backfill: true }),
    // sha256(normalizeMemoryText(text)) — exact-dedup key; see memory-domain.
    textHash: text("text_hash"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    workspaceStatus: index("knowledge_memories_workspace_status_idx").on(
      table.workspaceId,
      table.status,
      table.updatedAt,
    ),
    workspaceKind: index("knowledge_memories_workspace_kind_idx").on(table.workspaceId, table.kind),
    workspaceScope: index("knowledge_memories_workspace_scope_idx").on(
      table.workspaceId,
      table.scope,
    ),
    workspaceTypedScope: index("knowledge_memories_workspace_typed_scope_idx").on(
      table.workspaceId,
      table.scopeType,
      table.scopeSubjectId,
      table.scopeRoleKey,
      table.scopeSessionId,
    ),
    workspaceNamespace: index("knowledge_memories_workspace_namespace_idx").on(
      table.workspaceId,
      table.namespace,
    ),
    labelsGin: index("knowledge_memories_labels_idx").using("gin", table.labels),
    createdBySession: index("knowledge_memories_workspace_created_by_session_idx").on(
      table.workspaceId,
      table.createdBySessionId,
    ),
    // Working-set selection (partial index mirrors migration 0045).
    workspaceVisible: index("knowledge_memories_workspace_visible_idx")
      .on(table.workspaceId, table.pinned, table.updatedAt)
      .where(sql`${table.status} in ('active', 'approved')`),
    workspaceTextHash: index("knowledge_memories_workspace_text_hash_idx").on(
      table.workspaceId,
      table.textHash,
    ),
    // Drizzle 0.45 cannot encode PostgreSQL `NULLS NOT DISTINCT`; migration
    // 0152 owns that option so nullable scope selectors remain one identity.
    scopeVisibleTextHashUnique: uniqueIndex("knowledge_memories_scope_visible_text_hash_uq")
      .on(
        table.workspaceId,
        table.scopeType,
        table.scopeSubjectId,
        table.scopeRoleKey,
        table.scopeSessionId,
        table.namespace,
        table.textHash,
      )
      .where(sql`${table.status} in ('active', 'approved') and ${table.textHash} is not null`),
  }),
);
