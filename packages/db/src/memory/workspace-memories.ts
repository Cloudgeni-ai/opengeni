import {
  type KnowledgeMemory,
  type KnowledgeMemoryKind,
  type KnowledgeSourceRef,
} from "@opengeni/contracts";
import { type SQL, and, desc, eq, inArray, ne, or, sql } from "drizzle-orm";
import * as schema from "../schema";
import { confidenceToStorage } from "../column-values";
import { type Database, withWorkspaceRls } from "../database";
import { fromPostgresLosslessText, withLosslessContentWriteVersion } from "../lossless-json";
import {
  AGENT_VISIBLE_MEMORY_STATUSES,
  MEMORY_NEAR_DUP_COSINE_THRESHOLD,
  MEMORY_NEAR_DUP_NEIGHBORS,
  MEMORY_TEXT_MAX_CHARS,
  MEMORY_VISIBLE_RECORD_CAP,
  type MemoryScopeSpec,
  hashMemoryText,
  isMemoryTextTooLong,
  memoryTextForStorage,
  normalizeMemoryScope,
  normalizeMemoryText,
} from "../memory-domain";
import { mapKnowledgeMemory } from "./rows";

// ===========================================================================
// Workspace Memory V1 — agent-writable, hybrid-searchable memory over
// knowledge_memories. saveWorkspaceMemory is the single write gate; every write
// path (first-party tools, REST, future reflector) funnels through it. The
// embedder is a minimal structural port so packages/db need not depend on
// packages/documents; callers pass getDocumentServices().embedder.
// ===========================================================================

export type MemoryEmbedder = {
  model: string;
  embedMany: (texts: string[]) => Promise<number[][]>;
};

export type WorkspaceMemoryOrigin = "agent" | "human";

export type SaveWorkspaceMemoryInput = {
  accountId: string;
  workspaceId: string;
  text: string;
  kind?: KnowledgeMemoryKind | undefined;
  confidence?: number | undefined; // 0-1
  pinned?: boolean | undefined;
  replacesId?: string | null | undefined; // short or full id of the record this supersedes
  sessionId?: string | null | undefined; // provenance + event linkage
  origin?: WorkspaceMemoryOrigin | undefined;
  metadata?: Record<string, unknown> | undefined;
  /**
   * Typed selector the record is written under (migration 0427). Omitted
   * means the shared workspace layer; `user` and `session` write one private
   * layer whose rows only that end-user label / root tree can read back.
   */
  scope?: MemoryScopeSpec | undefined;
};

export type SaveWorkspaceMemoryResult = {
  memory: KnowledgeMemory;
  // true → a matching record already existed; nothing new was inserted (NOOP).
  deduped: boolean;
  dedupeReason: "exact" | "near" | null;
  // the record that `replacesId` retired, if any.
  superseded: KnowledgeMemory | null;
  supersededId: string | null;
  // true when `replacesId` matched the same row and the row was updated in place
  // instead of being superseded by a new/existing row.
  updated: boolean;
  embedded: boolean;
};

export type WorkspaceMemorySearchMode = "hybrid" | "vector" | "keyword";

export type WorkspaceMemorySearchResult = {
  memory: KnowledgeMemory;
  score: number;
  matchType: WorkspaceMemorySearchMode;
  vectorScore: number | null;
  keywordScore: number | null;
};

function memoryVectorLiteral(values: number[]): string {
  return `[${values.join(",")}]`;
}

export const agentVisibleMemoryStatuses = [...AGENT_VISIBLE_MEMORY_STATUSES];

const visibleTextHashUniqueIndexNames = new Set([
  "knowledge_memories_workspace_visible_text_hash_uq",
  "knowledge_memories_scope_visible_text_hash_uq",
]);

type AgentWritableMemoryScope = Extract<
  MemoryScopeSpec,
  { type: "workspace" } | { type: "user" } | { type: "session" }
>;

/** Session memory scope only ever writes the three agent-owned selectors. */
function requireAgentWritableMemoryScope(
  scope: MemoryScopeSpec | undefined,
): AgentWritableMemoryScope {
  const normalized = normalizeMemoryScope(scope ?? { type: "workspace" });
  if (
    normalized.type !== "workspace" &&
    normalized.type !== "user" &&
    normalized.type !== "session"
  ) {
    throw new Error(`Workspace memory writes do not accept the ${normalized.type} scope`);
  }
  return normalized;
}

/**
 * Bind the typed selectors of one read/write to the transaction so the
 * FORCE-RLS `workspace_isolation` policy on knowledge_memories admits exactly
 * the workspace layer plus the named private layer. The subject GUC is the
 * opaque end-user memory subject (`end_user:v1:<tuple hash>`), never a human;
 * the memory session GUC is the lineage root.
 */
export async function withMemoryScopeRlsContext<T>(
  scopedDb: Database,
  scopes: readonly MemoryScopeSpec[] | null,
  fn: () => Promise<T>,
): Promise<T> {
  if (!scopes) return await fn();
  let subjectId = "";
  let sessionId = "";
  for (const scope of scopes) {
    if (scope.type === "user") subjectId = scope.subjectId;
    if (scope.type === "session") sessionId = scope.sessionId;
  }
  // The override is transaction-local and restored afterwards so a wrapping
  // caller (for example Slack publication in the same transaction) keeps its
  // own actor context rather than inheriting the opaque end-user subject.
  const [previous] = (await scopedDb.execute(sql`select
    current_setting('opengeni.subject_id', true) as subject_id,
    current_setting('opengeni.memory_session_id', true) as session_id`)) as unknown as Array<{
    subject_id: string | null;
    session_id: string | null;
  }>;
  await scopedDb.execute(sql`select
    set_config('opengeni.subject_id', ${subjectId}, true),
    set_config('opengeni.memory_session_id', ${sessionId}, true)`);
  try {
    return await fn();
  } finally {
    await scopedDb.execute(sql`select
      set_config('opengeni.subject_id', ${previous?.subject_id ?? ""}, true),
      set_config('opengeni.memory_session_id', ${previous?.session_id ?? ""}, true)`);
  }
}

/** Explicit typed-scope predicate matching the RLS layer (defense in depth). */
export function memoryScopeVisibilityFilter(scopes: readonly MemoryScopeSpec[]): SQL {
  const clauses: SQL[] = [];
  for (const scope of scopes) {
    if (scope.type === "workspace") {
      clauses.push(eq(schema.knowledgeMemories.scopeType, "workspace"));
    } else if (scope.type === "user") {
      clauses.push(
        and(
          eq(schema.knowledgeMemories.scopeType, "user"),
          eq(schema.knowledgeMemories.scopeSubjectId, scope.subjectId),
        )!,
      );
    } else if (scope.type === "session") {
      clauses.push(
        and(
          eq(schema.knowledgeMemories.scopeType, "session"),
          eq(schema.knowledgeMemories.scopeSessionId, scope.sessionId),
        )!,
      );
    }
  }
  if (clauses.length === 0) return sql`false`;
  return clauses.length === 1 ? clauses[0]! : or(...clauses)!;
}

function memoryScopeColumns(scope: AgentWritableMemoryScope): {
  scope: string;
  scopeType: string;
  scopeSubjectId: string | null;
  scopeSessionId: string | null;
} {
  return {
    scope: scope.type,
    scopeType: scope.type,
    scopeSubjectId: scope.type === "user" ? scope.subjectId : null,
    scopeSessionId: scope.type === "session" ? scope.sessionId : null,
  };
}

/** The typed scope a stored record lives in, when it is one an agent may write. */
function agentWritableMemoryScopeOfRow(
  row: Pick<
    typeof schema.knowledgeMemories.$inferSelect,
    "scopeType" | "scopeSubjectId" | "scopeSessionId"
  >,
): AgentWritableMemoryScope | null {
  if (row.scopeType === "workspace") return { type: "workspace" };
  if (row.scopeType === "user" && row.scopeSubjectId) {
    return { type: "user", subjectId: row.scopeSubjectId };
  }
  if (row.scopeType === "session" && row.scopeSessionId) {
    return { type: "session", sessionId: row.scopeSessionId };
  }
  return null;
}

/** Shared read access never grants a private agent shared write authority. */
function assertMemoryWriteScope(
  row: Parameters<typeof agentWritableMemoryScopeOfRow>[0],
  scope: AgentWritableMemoryScope,
): void {
  const actual = agentWritableMemoryScopeOfRow(row);
  if (!actual || JSON.stringify(normalizeMemoryScope(actual)) !== JSON.stringify(scope)) {
    throw new Error("Memory mutations must stay in the session's writable scope.");
  }
}

export function isVisibleTextHashUniqueViolation(error: unknown): boolean {
  const candidate = error as {
    code?: unknown;
    constraint?: unknown;
    constraint_name?: unknown;
    message?: unknown;
    cause?: unknown;
  } | null;
  if (!candidate || typeof candidate !== "object") {
    return false;
  }
  const constraint = candidate.constraint ?? candidate.constraint_name;
  if (candidate.code === "23505" && visibleTextHashUniqueIndexNames.has(String(constraint))) {
    return true;
  }
  const message = typeof candidate.message === "string" ? candidate.message : null;
  if (
    message !== null &&
    [...visibleTextHashUniqueIndexNames].some((name) => message.includes(name)) &&
    (candidate.code === "23505" ||
      message.includes("duplicate key value violates unique constraint"))
  ) {
    return true;
  }
  return isVisibleTextHashUniqueViolation(candidate.cause);
}

export async function findVisibleMemoryByTextHash(
  scopedDb: Database,
  workspaceId: string,
  textHash: string,
  excludeId?: string,
): Promise<typeof schema.knowledgeMemories.$inferSelect | null> {
  const filters = [
    eq(schema.knowledgeMemories.workspaceId, workspaceId),
    eq(schema.knowledgeMemories.textHash, textHash),
    inArray(schema.knowledgeMemories.status, agentVisibleMemoryStatuses),
  ];
  if (excludeId) {
    filters.push(ne(schema.knowledgeMemories.id, excludeId));
  }
  const [row] = await scopedDb
    .select()
    .from(schema.knowledgeMemories)
    .where(and(...filters))
    .orderBy(desc(schema.knowledgeMemories.updatedAt))
    .limit(1);
  return row ?? null;
}

function hasMetadataOrigin(metadata: Record<string, unknown>): boolean {
  return Object.prototype.hasOwnProperty.call(metadata, "origin");
}

function saveMemoryMetadata(input: SaveWorkspaceMemoryInput): Record<string, unknown> {
  return {
    ...(input.metadata ?? {}),
    ...(input.origin ? { origin: input.origin } : {}),
  };
}

function inPlaceSaveMemoryMetadata(
  existing: Record<string, unknown>,
  input: SaveWorkspaceMemoryInput,
): Record<string, unknown> | undefined {
  if (input.metadata === undefined && (!input.origin || hasMetadataOrigin(existing))) {
    return undefined;
  }
  const merged = {
    ...existing,
    ...(input.metadata ?? {}),
  };
  if (hasMetadataOrigin(existing)) {
    merged.origin = existing.origin;
  } else if (input.origin) {
    merged.origin = input.origin;
  }
  return merged;
}

// Resolve a short prefix or full uuid to the full id within a workspace. Full
// uuid lookup is status-agnostic so correction/archive paths can still surface a
// clear terminal-row result; prefix lookup is restricted to non-terminal rows
// because short ids are shown only for records an agent can legitimately target.
// Returns null when nothing matches; throws on an ambiguous live prefix.
async function resolveWorkspaceMemoryId(
  scopedDb: Database,
  workspaceId: string,
  rawId: string,
): Promise<string | null> {
  const candidate = rawId.trim().toLowerCase();
  if (!/^[0-9a-f-]{4,36}$/.test(candidate)) {
    return null;
  }
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(candidate)) {
    const [match] = await scopedDb
      .select({ id: schema.knowledgeMemories.id })
      .from(schema.knowledgeMemories)
      .where(
        and(
          eq(schema.knowledgeMemories.workspaceId, workspaceId),
          eq(schema.knowledgeMemories.id, candidate),
        ),
      )
      .limit(1);
    return match?.id ?? null;
  }
  const matches = await scopedDb
    .select({ id: schema.knowledgeMemories.id })
    .from(schema.knowledgeMemories)
    .where(
      and(
        eq(schema.knowledgeMemories.workspaceId, workspaceId),
        sql`${schema.knowledgeMemories.id}::text like ${`${candidate}%`}`,
        ne(schema.knowledgeMemories.status, "archived"),
        ne(schema.knowledgeMemories.status, "superseded"),
        ne(schema.knowledgeMemories.status, "rejected"),
      ),
    )
    .limit(2);
  if (matches.length === 0) {
    return null;
  }
  if (matches.length > 1) {
    throw new Error(
      `Ambiguous memory id "${rawId}": it matches multiple live memory records. Run memory_search and use the full id from the intended record.`,
    );
  }
  return matches[0]!.id;
}

export async function saveWorkspaceMemory(
  db: Database,
  input: SaveWorkspaceMemoryInput,
  embedder?: MemoryEmbedder,
): Promise<SaveWorkspaceMemoryResult> {
  const exactText = memoryTextForStorage(input.text);
  if (normalizeMemoryText(exactText).length === 0) {
    throw new Error("Memory text is empty; nothing to save.");
  }
  if (isMemoryTextTooLong(exactText)) {
    throw new Error(
      `Memory text is too long (${exactText.length} chars; max ${MEMORY_TEXT_MAX_CHARS}). Store one crisp fact per record.`,
    );
  }
  const textHash = hashMemoryText(exactText);
  const kind: KnowledgeMemoryKind = input.kind ?? "semantic";
  const writeScope = requireAgentWritableMemoryScope(input.scope);
  // A private write still sees the shared layer: an agent saving into its
  // user/session layer dedupes against workspace facts it can already read.
  const visibleScopes: MemoryScopeSpec[] =
    writeScope.type === "workspace" ? [writeScope] : [{ type: "workspace" }, writeScope];
  const visibleScopeFilter = memoryScopeVisibilityFilter(visibleScopes);

  // Embed fail-soft, OUTSIDE the transaction: a provider error must never block a
  // write (the row stays keyword-searchable). Mirrors indexDocumentNow.
  let embedding: number[] | null = null;
  let embeddingModel: string | null = null;
  if (embedder) {
    try {
      const [vector] = await embedder.embedMany([exactText]);
      if (vector && vector.length > 0) {
        embedding = vector;
        embeddingModel = embedder.model;
      }
    } catch {
      console.warn("workspace memory save: embedding failed; saving keyword-only", {
        errorClass: "MemoryEmbeddingOperationError",
        errorCode: "memory_save_embedding_failed",
        origin: "db",
      });
    }
  }

  return await withWorkspaceRls(db, input.workspaceId, (scopedDb) =>
    withMemoryScopeRlsContext(scopedDb, visibleScopes, async () => {
      // Resolve the supersession target first so an invalid replaces_id fails before
      // we insert anything (cross-workspace ids are RLS-invisible → treated as not found).
      let replacesFullId: string | null = null;
      let replacesRow: typeof schema.knowledgeMemories.$inferSelect | null = null;
      if (input.replacesId) {
        replacesFullId = await resolveWorkspaceMemoryId(
          scopedDb,
          input.workspaceId,
          input.replacesId,
        );
        if (!replacesFullId) {
          throw new Error(
            `replaces_id "${input.replacesId}" does not match a memory in this workspace.`,
          );
        }
        const [row] = await scopedDb
          .select()
          .from(schema.knowledgeMemories)
          .where(
            and(
              eq(schema.knowledgeMemories.workspaceId, input.workspaceId),
              eq(schema.knowledgeMemories.id, replacesFullId),
            ),
          )
          .limit(1)
          .for("update");
        if (!row) {
          throw new Error(
            `replaces_id "${input.replacesId}" does not match a memory in this workspace.`,
          );
        }
        if (input.origin === "agent" && row.status !== "active") {
          throw new Error(
            `Autonomous Memory can replace only active agent-writable records; memory "${row.id}" has status "${row.status}". Human-reviewed Knowledge must be changed through its review lifecycle.`,
          );
        }
        assertMemoryWriteScope(row, writeScope);
        replacesRow = row;
      }

      const updateReplacesInPlace = async (): Promise<SaveWorkspaceMemoryResult> => {
        if (!replacesFullId) {
          throw new Error("Cannot update a memory in place without replaces_id.");
        }
        // A caller can "replace" a row with text that exact/near-dedups only to
        // that same row. In that case there is no supersession target; keep the
        // row live and update its text/vector metadata so the call still has an
        // observable effect.
        const normalizedTextChanged = replacesRow
          ? hashMemoryText(
              fromPostgresLosslessText(replacesRow.text, replacesRow.textCodecVersion),
            ) !== textHash
          : true;
        const metadata = replacesRow
          ? inPlaceSaveMemoryMetadata(replacesRow.metadata, input)
          : undefined;
        const [updated] = await scopedDb
          .update(schema.knowledgeMemories)
          .set(
            withLosslessContentWriteVersion(
              {
                text: exactText,
                textHash,
                ...(normalizedTextChanged
                  ? {
                      // New text with no fresh vector must clear the old vector. Keeping a
                      // stale vector would make vector search return this row for the old
                      // text's meaning; keyword search still covers the new text.
                      embedding,
                      embeddingModel,
                    }
                  : {}),
                ...(input.kind !== undefined ? { kind } : {}),
                ...(input.confidence !== undefined
                  ? { confidence: confidenceToStorage(input.confidence) }
                  : {}),
                ...(input.pinned !== undefined ? { pinned: input.pinned } : {}),
                ...(metadata !== undefined ? { metadata } : {}),
                updatedAt: new Date(),
              },
              "text",
              "textCodecVersion",
            ),
          )
          .where(
            and(
              eq(schema.knowledgeMemories.workspaceId, input.workspaceId),
              eq(schema.knowledgeMemories.id, replacesFullId),
            ),
          )
          .returning();
        if (!updated) {
          throw new Error(
            `replaces_id "${input.replacesId}" does not match a memory in this workspace.`,
          );
        }
        return {
          memory: mapKnowledgeMemory(updated),
          deduped: false,
          dedupeReason: null,
          superseded: null,
          supersededId: null,
          updated: true,
          embedded: embedding !== null,
        };
      };

      const dedupeToExisting = async (
        row: typeof schema.knowledgeMemories.$inferSelect,
        dedupeReason: "exact" | "near",
      ): Promise<SaveWorkspaceMemoryResult> => {
        if (replacesFullId && row.id === replacesFullId) {
          return await updateReplacesInPlace();
        }
        let superseded: KnowledgeMemory | null = null;
        if (replacesFullId) {
          const [old] = await scopedDb
            .update(schema.knowledgeMemories)
            .set({
              status: "superseded",
              supersededById: row.id,
              validUntil: new Date(),
              updatedAt: new Date(),
            })
            .where(
              and(
                eq(schema.knowledgeMemories.workspaceId, input.workspaceId),
                eq(schema.knowledgeMemories.id, replacesFullId),
              ),
            )
            .returning();
          if (!old) {
            throw new Error(
              `replaces_id "${input.replacesId}" does not match a memory in this workspace.`,
            );
          }
          superseded = mapKnowledgeMemory(old);
        }
        return {
          memory: mapKnowledgeMemory(row),
          deduped: true,
          dedupeReason,
          superseded,
          supersededId: superseded?.id ?? null,
          updated: false,
          embedded: embedding !== null,
        };
      };

      // Exact-dup gate: same normalized text among agent-visible rows → NOOP.
      const exactMatches = await scopedDb
        .select()
        .from(schema.knowledgeMemories)
        .where(
          and(
            eq(schema.knowledgeMemories.workspaceId, input.workspaceId),
            eq(schema.knowledgeMemories.textHash, textHash),
            inArray(schema.knowledgeMemories.status, agentVisibleMemoryStatuses),
            visibleScopeFilter,
          ),
        )
        .orderBy(
          replacesFullId
            ? sql`case when ${schema.knowledgeMemories.id} = ${replacesFullId} then 1 else 0 end`
            : schema.knowledgeMemories.updatedAt,
        )
        .limit(replacesFullId ? 2 : 1);
      const exact = exactMatches.find((row) => row.id !== replacesFullId) ?? exactMatches[0];
      if (exact) {
        return await dedupeToExisting(exact, "exact");
      }

      // Near-dup gate: top-N cosine neighbours among agent-visible rows with a
      // vector from the SAME model; similarity ≥ threshold → NOOP. This check is
      // advisory: cosine similarity cannot be protected by a unique index, unlike
      // the exact text_hash gate below.
      if (embedding && embeddingModel) {
        const distance = sql<number>`${schema.knowledgeMemories.embedding} <=> ${memoryVectorLiteral(embedding)}::vector`;
        const neighbours = await scopedDb
          .select({
            id: schema.knowledgeMemories.id,
            distance,
          })
          .from(schema.knowledgeMemories)
          .where(
            and(
              eq(schema.knowledgeMemories.workspaceId, input.workspaceId),
              inArray(schema.knowledgeMemories.status, agentVisibleMemoryStatuses),
              eq(schema.knowledgeMemories.embeddingModel, embeddingModel),
              sql`${schema.knowledgeMemories.embedding} is not null`,
              visibleScopeFilter,
            ),
          )
          .orderBy(distance)
          .limit(MEMORY_NEAR_DUP_NEIGHBORS);
        const duplicateNeighbours = neighbours.filter(
          (row) => 1 - Number(row.distance) >= MEMORY_NEAR_DUP_COSINE_THRESHOLD,
        );
        const nearest =
          duplicateNeighbours.find((row) => row.id !== replacesFullId) ?? duplicateNeighbours[0];
        if (nearest) {
          const [row] = await scopedDb
            .select()
            .from(schema.knowledgeMemories)
            .where(
              and(
                eq(schema.knowledgeMemories.workspaceId, input.workspaceId),
                eq(schema.knowledgeMemories.id, nearest.id),
              ),
            )
            .limit(1);
          if (row) {
            return await dedupeToExisting(row, "near");
          }
        }
      }

      // Per-workspace visible-record cap: fail actionably rather than silently drop.
      const [{ visibleCount } = { visibleCount: 0 }] = await scopedDb
        .select({
          visibleCount: sql<number>`count(*)::int`,
        })
        .from(schema.knowledgeMemories)
        .where(
          and(
            eq(schema.knowledgeMemories.workspaceId, input.workspaceId),
            inArray(schema.knowledgeMemories.status, agentVisibleMemoryStatuses),
          ),
        );
      const replacesVisible = replacesRow
        ? agentVisibleMemoryStatuses.includes(
            replacesRow.status as (typeof agentVisibleMemoryStatuses)[number],
          )
        : false;
      const effectiveVisibleCount = Number(visibleCount) - (replacesVisible ? 1 : 0);
      if (effectiveVisibleCount >= MEMORY_VISIBLE_RECORD_CAP) {
        throw new Error(
          `Workspace's visible memory is full (${MEMORY_VISIBLE_RECORD_CAP} visible records). Correct or supersede stale memories before adding new ones.`,
        );
      }

      const sourceRefs: KnowledgeSourceRef[] = input.sessionId
        ? [{ kind: "session_event", id: input.sessionId, metadata: {} }]
        : [];
      let inserted: typeof schema.knowledgeMemories.$inferSelect | undefined;
      try {
        const rows = await scopedDb.transaction(
          async (tx) =>
            await tx
              .insert(schema.knowledgeMemories)
              .values(
                withLosslessContentWriteVersion(
                  {
                    accountId: input.accountId,
                    workspaceId: input.workspaceId,
                    status: "active",
                    kind,
                    ...memoryScopeColumns(writeScope),
                    text: exactText,
                    textHash,
                    sourceRefs,
                    confidence: confidenceToStorage(input.confidence ?? 0.5),
                    pinned: input.pinned ?? false,
                    metadata: saveMemoryMetadata(input),
                    createdBySessionId: input.sessionId ?? null,
                    supersedesId: replacesFullId,
                    ...(embedding ? { embedding, embeddingModel } : {}),
                  },
                  "text",
                  "textCodecVersion",
                ),
              )
              .returning(),
        );
        inserted = rows[0];
      } catch (error) {
        if (!isVisibleTextHashUniqueViolation(error)) {
          throw error;
        }
        const winner = await findVisibleMemoryByTextHash(scopedDb, input.workspaceId, textHash);
        if (!winner) {
          throw error;
        }
        return await dedupeToExisting(winner, "exact");
      }
      if (!inserted) {
        throw new Error("Failed to save workspace memory");
      }

      let superseded: KnowledgeMemory | null = null;
      if (replacesFullId) {
        const [old] = await scopedDb
          .update(schema.knowledgeMemories)
          .set({
            status: "superseded",
            supersededById: inserted.id,
            validUntil: new Date(),
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(schema.knowledgeMemories.workspaceId, input.workspaceId),
              eq(schema.knowledgeMemories.id, replacesFullId),
            ),
          )
          .returning();
        superseded = old ? mapKnowledgeMemory(old) : null;
      }

      return {
        memory: mapKnowledgeMemory(inserted),
        deduped: false,
        dedupeReason: null,
        superseded,
        supersededId: superseded?.id ?? null,
        updated: false,
        embedded: embedding !== null,
      };
    }),
  );
}
