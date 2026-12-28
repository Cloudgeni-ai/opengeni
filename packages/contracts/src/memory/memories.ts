import { z } from "zod";
import * as primitives from "../primitives";
import { defineSchema } from "../define-schema";
import { MemorySlackPublicationDistribution } from "../memory-slack-delivery";

// proposed/approved/rejected are the legacy curated-knowledge review states
// (docs-MCP memory_propose lane). active/superseded/archived are Workspace
// Memory V1: agent-written memories land `active` (usable immediately — human is
// auditor, not gatekeeper), get `superseded` when replaced, `archived` when
// retired. Agent-visible set = active ∪ approved.
export const KnowledgeMemoryStatus = /* @__PURE__ */ defineSchema(() =>
  z.enum(["proposed", "approved", "rejected", "active", "superseded", "archived"]),
);

export type KnowledgeMemoryStatus = z.infer<typeof KnowledgeMemoryStatus>;

export const KnowledgeMemoryKind = /* @__PURE__ */ defineSchema(() =>
  z.enum(["semantic", "episodic", "procedural", "decision", "preference"]),
);

export type KnowledgeMemoryKind = z.infer<typeof KnowledgeMemoryKind>;

export const KnowledgeSourceRef = /* @__PURE__ */ defineSchema(() =>
  z.object({
    kind: z.enum(["document_chunk", "document", "session_event", "memory", "external"]),
    id: primitives.nonEmptyString,
    uri: z.string().min(1).optional(),
    title: z.string().min(1).optional(),
    metadata: z.record(primitives.string, z.unknown()).default({}),
  }),
);

export type KnowledgeSourceRef = z.infer<typeof KnowledgeSourceRef>;

export const KnowledgeMemory = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: primitives.uuid,
    workspaceId: primitives.uuid,
    status: KnowledgeMemoryStatus,
    kind: KnowledgeMemoryKind,
    scope: primitives.string,
    /** Typed selector (migration 0152/0426): workspace, user, session, role, ephemeral, legacy. */
    scopeType: z.string().optional(),
    /** `end_user:v1:<tuple hash>` for a session end-user layer; null otherwise. */
    scopeSubjectId: z.string().nullable().optional(),
    /** Lineage root for a session layer; null otherwise. */
    scopeSessionId: z.string().uuid().nullable().optional(),
    text: primitives.string,
    sourceRefs: z.array(KnowledgeSourceRef),
    confidence: z.number().min(0).max(1),
    metadata: z.record(primitives.string, z.unknown()),
    createdBySessionId: primitives.nullableUuid,
    reviewedBy: primitives.nullableString,
    reviewedAt: primitives.nullableString,
    // Workspace Memory V1 fields. usageCount/lastUsedAt feed end-state ranking and
    // decay; supersedesId/supersededById link correction chains; validFrom/validUntil
    // are the point-in-time window. embedding/embeddingModel/textHash are internal
    // and never exposed on the wire.
    pinned: primitives.boolean,
    usageCount: z.number().int(),
    lastUsedAt: primitives.nullableString,
    supersedesId: primitives.nullableUuid,
    supersededById: primitives.nullableUuid,
    validFrom: primitives.string,
    validUntil: primitives.nullableString,
    createdAt: primitives.string,
    updatedAt: primitives.string,
  }),
);

export type KnowledgeMemory = z.infer<typeof KnowledgeMemory>;

// Default status is `active`: a create through this request lands an
// agent-visible memory via the one write gate (saveWorkspaceMemory). Passing an
// explicit `proposed`/`approved`/`rejected` status routes to the legacy curated
// create instead (the docs-MCP memory_propose lane). pinned/replacesId apply to
// the active (memory) path.
export const CreateKnowledgeMemoryRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    status: KnowledgeMemoryStatus.default("active"),
    kind: KnowledgeMemoryKind.default("semantic"),
    scope: primitives.nonEmptyString.default("workspace"),
    text: primitives.nonEmptyString,
    sourceRefs: z.array(KnowledgeSourceRef).default([]),
    confidence: z.number().min(0).max(1).default(0.5),
    metadata: z.record(primitives.string, z.unknown()).default({}),
    createdBySessionId: primitives.optionalUuid,
    pinned: primitives.optionalBoolean,
    replacesId: z.string().min(1).optional(),
    slackPublication: MemorySlackPublicationDistribution.optional(),
  }),
);

export type CreateKnowledgeMemoryRequest = z.infer<typeof CreateKnowledgeMemoryRequest>;

export const UpdateKnowledgeMemoryRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    status: KnowledgeMemoryStatus.optional(),
    kind: KnowledgeMemoryKind.optional(),
    scope: z.string().min(1).optional(),
    text: z.string().min(1).optional(),
    sourceRefs: z.array(KnowledgeSourceRef).optional(),
    confidence: z.number().min(0).max(1).optional(),
    metadata: z.record(primitives.string, z.unknown()).optional(),
    reviewedBy: z.string().min(1).optional(),
    // Human audit action: pin (never decays) / unpin.
    pinned: primitives.optionalBoolean,
  }),
);

export type UpdateKnowledgeMemoryRequest = z.infer<typeof UpdateKnowledgeMemoryRequest>;

// GET list/filter over knowledge memories (curated + memory).
export const KnowledgeMemorySearchRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    query: z.string().min(1).optional(),
    status: KnowledgeMemoryStatus.optional(),
    kind: KnowledgeMemoryKind.optional(),
    scope: z.string().min(1).optional(),
    limit: z.number().int().positive().max(100).default(20),
  }),
);

export type KnowledgeMemorySearchRequest = z.infer<typeof KnowledgeMemorySearchRequest>;

export const WorkspaceMemorySearchMode = /* @__PURE__ */ defineSchema(() =>
  z.enum(["hybrid", "vector", "keyword"]),
);

export type WorkspaceMemorySearchMode = z.infer<typeof WorkspaceMemorySearchMode>;

// POST hybrid search over the workspace's agent-visible memory (active ∪ approved).
export const WorkspaceMemorySearchRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    query: primitives.nonEmptyString,
    kind: KnowledgeMemoryKind.optional(),
    limit: z.number().int().positive().max(20).optional(),
    mode: WorkspaceMemorySearchMode.optional(),
  }),
);

export type WorkspaceMemorySearchRequest = z.infer<typeof WorkspaceMemorySearchRequest>;

export const WorkspaceMemorySearchResult = /* @__PURE__ */ defineSchema(() =>
  z.object({
    memory: KnowledgeMemory,
    score: z.number(),
    matchType: WorkspaceMemorySearchMode,
    vectorScore: z.number().nullable(),
    keywordScore: z.number().nullable(),
  }),
);

export type WorkspaceMemorySearchResult = z.infer<typeof WorkspaceMemorySearchResult>;

export const WorkspaceMemorySearchResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    results: z.array(WorkspaceMemorySearchResult),
  }),
);

export type WorkspaceMemorySearchResponse = z.infer<typeof WorkspaceMemorySearchResponse>;
