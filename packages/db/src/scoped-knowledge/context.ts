import type { ScopedKnowledgeActor, ScopedKnowledgeScope } from "@opengeni/contracts";
import { createHash } from "node:crypto";
import type * as schema from "../schema";
import { type Database, setSubjectRlsContext, withRlsContext } from "../database";
import { nestedPostgresSqlState, safeDatabaseErrorFacts } from "../persistence-errors";

const SHA256_RE = /^[0-9a-f]{64}$/;

const OPERATION_ID_MAX_CHARS = 256;

const STABLE_KEY_RE = /^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/;

export type KnowledgeWriteContext = {
  accountId: string;
  workspaceId: string;
  scope: ScopedKnowledgeScope;
  operationId: string;
  actor: ScopedKnowledgeActor;
};

export type KnowledgeReadContext = {
  accountId: string;
  workspaceId: string;
  initiatingSubjectId: string;
  surface: "human" | "agent";
};

export type ScopedRow = {
  scopeKind: string;
  scopeWorkspaceId: string | null;
  scopeSubjectId: string | null;
  scopeKey: string;
};

export type ConvergentKnowledgeOperationKind =
  | "provider"
  | "source"
  | "source_object"
  | "document_version"
  | "entity"
  | "entity_alias"
  | "fact"
  | "claim_relation";

export class ScopedKnowledgeConflictError extends Error {
  readonly name = "ScopedKnowledgeConflictError";
  readonly code = "SCOPED_KNOWLEDGE_CONFLICT";
}

export class ScopedKnowledgeGenerationConflictError extends Error {
  readonly name = "ScopedKnowledgeGenerationConflictError";
  readonly code = "SCOPED_KNOWLEDGE_GENERATION_CONFLICT";
}

export class ScopedKnowledgeNotFoundError extends Error {
  readonly name = "ScopedKnowledgeNotFoundError";
}

export class ScopedKnowledgeInvalidOperationError extends Error {
  readonly name = "ScopedKnowledgeInvalidOperationError";
}

export class ScopedKnowledgeAuthorityError extends Error {
  readonly name = "ScopedKnowledgeAuthorityError";
}

export function iso(value: Date | string): string {
  return (value instanceof Date ? value : new Date(value)).toISOString();
}

export function optionalIso(value: Date | string | null): string | null {
  return value === null ? null : iso(value);
}

export function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, item]) => item !== undefined)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, item]) => [key, canonicalize(item)]),
    );
  }
  return value;
}

export function scopedKnowledgeInputHash(value: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(canonicalize(value)), "utf8")
    .digest("hex");
}

export function normalizeScopedKnowledgeKey(value: string): string {
  return value.normalize("NFKC").replace(/\s+/gu, " ").trim().toLowerCase();
}

export function scopedKnowledgeScopeKey(scope: ScopedKnowledgeScope): string {
  return `${scope.kind}:${scope.workspaceId ?? "-"}:${scope.subjectId ?? "-"}`;
}

export function normalizedStableKey(value: string, label: string, maxChars: number): string {
  const normalized = normalizeScopedKnowledgeKey(value);
  if (
    normalized.length < 1 ||
    normalized.length > maxChars ||
    !STABLE_KEY_RE.test(normalized) ||
    normalized.includes("--")
  ) {
    throw new ScopedKnowledgeInvalidOperationError(`${label} is not a valid normalized key`);
  }
  return normalized;
}

export function boundedText(value: string, label: string, maxChars: number): string {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxChars) {
    throw new ScopedKnowledgeInvalidOperationError(
      `${label} must contain between 1 and ${maxChars} characters`,
    );
  }
  return trimmed;
}

export function sha256(value: string, label: string): string {
  const normalized = value.trim().toLowerCase();
  if (!SHA256_RE.test(normalized)) {
    throw new ScopedKnowledgeInvalidOperationError(`${label} must be a lowercase SHA-256 hex`);
  }
  return normalized;
}

function validateOperationId(operationId: string): string {
  return boundedText(operationId, "operationId", OPERATION_ID_MAX_CHARS);
}

function validateActor(actor: ScopedKnowledgeActor): void {
  boundedText(actor.subjectId, "actor.subjectId", 1024);
  if (actor.kind === "human") {
    if (actor.initiatingHumanSubjectId !== actor.subjectId) {
      throw new ScopedKnowledgeAuthorityError(
        "A human knowledge actor must preserve itself as the initiating human",
      );
    }
    return;
  }
  if (actor.initiatingHumanSubjectId !== null) {
    boundedText(actor.initiatingHumanSubjectId, "actor.initiatingHumanSubjectId", 1024);
  }
}

export function validateScope(
  scope: ScopedKnowledgeScope,
  workspaceId: string,
  initiatingHumanSubjectId: string | null,
): void {
  if (scope.kind === "workspace" && scope.workspaceId !== workspaceId) {
    throw new ScopedKnowledgeAuthorityError(
      "Workspace-scoped knowledge must use the active workspace",
    );
  }
  if (
    scope.kind === "personal" &&
    (scope.subjectId !== initiatingHumanSubjectId ||
      (scope.workspaceId !== null && scope.workspaceId !== workspaceId))
  ) {
    throw new ScopedKnowledgeAuthorityError(
      "Personal knowledge requires the exact initiating human and active workspace anchor",
    );
  }
}

export function scopeColumns(scope: ScopedKnowledgeScope) {
  return {
    scopeKind: scope.kind,
    scopeWorkspaceId: scope.workspaceId,
    scopeSubjectId: scope.subjectId,
    scopeKey: scopedKnowledgeScopeKey(scope),
  };
}

export function actorColumns(actor: ScopedKnowledgeActor) {
  return {
    actorKind: actor.kind,
    actorSubjectId: actor.subjectId,
    initiatingHumanSubjectId: actor.initiatingHumanSubjectId,
  };
}

export async function withKnowledgeWriteRls<T>(
  db: Database,
  input: KnowledgeWriteContext,
  fn: (db: Database) => Promise<T>,
): Promise<T> {
  validateOperationId(input.operationId);
  validateActor(input.actor);
  validateScope(input.scope, input.workspaceId, input.actor.initiatingHumanSubjectId);
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      if (input.actor.initiatingHumanSubjectId !== null) {
        await setSubjectRlsContext(scopedDb, input.actor.initiatingHumanSubjectId);
      }
      return await fn(scopedDb);
    },
  );
}

export async function withKnowledgeReadRls<T>(
  db: Database,
  input: KnowledgeReadContext,
  fn: (db: Database) => Promise<T>,
): Promise<T> {
  const subjectId = boundedText(input.initiatingSubjectId, "initiatingSubjectId", 1024);
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      await setSubjectRlsContext(scopedDb, subjectId);
      return await fn(scopedDb);
    },
  );
}

export async function withKnowledgeAuthorityRls<T>(
  db: Database,
  input: { accountId: string; workspaceId: string; initiatingSubjectId: string | null },
  fn: (db: Database) => Promise<T>,
): Promise<T> {
  const subjectId =
    input.initiatingSubjectId === null
      ? null
      : boundedText(input.initiatingSubjectId, "initiatingSubjectId", 1024);
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      if (subjectId !== null) await setSubjectRlsContext(scopedDb, subjectId);
      return await fn(scopedDb);
    },
  );
}

export function translatePersistenceError(error: unknown, fallback: string): never {
  const state = nestedPostgresSqlState(error);
  const facts = safeDatabaseErrorFacts(error);
  if (state === "40001") {
    throw new ScopedKnowledgeGenerationConflictError(fallback, { cause: error });
  }
  if (state === "P0002") {
    throw new ScopedKnowledgeNotFoundError(fallback, { cause: error });
  }
  if (state === "42501") {
    throw new ScopedKnowledgeAuthorityError(fallback, { cause: error });
  }
  if (state === "23505") {
    if ((facts.constraint ?? "").includes("generation")) {
      throw new ScopedKnowledgeGenerationConflictError(fallback, { cause: error });
    }
    throw new ScopedKnowledgeConflictError(fallback, { cause: error });
  }
  if (state === "23514" || state === "55000") {
    throw new ScopedKnowledgeInvalidOperationError(fallback, { cause: error });
  }
  throw error;
}

export type VersionRow = typeof schema.knowledgeDocumentVersions.$inferSelect;
