import { and, eq, sql } from "drizzle-orm";
import { createHash } from "node:crypto";
import * as schema from "../schema";
import type { Database } from "../database";
import { safeDatabaseErrorFacts } from "../persistence-errors";

export type AuthRunRow = typeof schema.authRuns.$inferSelect;

export type ResourceOperationRow = typeof schema.interactionResourceOperations.$inferSelect;

export type InteractionMutationScope = {
  accountId: string;
  workspaceId: string;
  actorSubjectId: string;
};

type ResourceKind = ResourceOperationRow["resourceKind"];

type ResourceOperationKind = ResourceOperationRow["kind"];

export const CONSISTENT_READ = {
  isolationLevel: "repeatable read",
  accessMode: "read only",
} as const;

export const MAX_SITE_AUTH_MAINTENANCE_RETRY_MS = 15 * 60 * 1_000;

export class InteractionResourceNotFoundError extends Error {
  readonly name = "InteractionResourceNotFoundError";
}

export class InteractionResourceConflictError extends Error {
  readonly name = "InteractionResourceConflictError";
}

export class InteractionResourceStateError extends Error {
  readonly name = "InteractionResourceStateError";
}

export function iso(value: Date): string {
  return value.toISOString();
}

function canonicalJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalJsonValue);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => [key, canonicalJsonValue(entry)]),
  );
}

export function operationDigest(value: Record<string, unknown>): string {
  return createHash("sha256")
    .update(JSON.stringify(canonicalJsonValue(value)))
    .digest("hex");
}

export function postgresConstraint(error: unknown): string | null {
  return safeDatabaseErrorFacts(error).constraint ?? null;
}

export async function lockOperation(db: Database, operationId: string): Promise<void> {
  await db.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`interaction-resource:${operationId}`}, 0))`,
  );
}

export async function loadOperation(
  db: Database,
  workspaceId: string,
  operationId: string,
): Promise<ResourceOperationRow | null> {
  const [row] = await db
    .select()
    .from(schema.interactionResourceOperations)
    .where(
      and(
        eq(schema.interactionResourceOperations.workspaceId, workspaceId),
        eq(schema.interactionResourceOperations.operationId, operationId),
      ),
    )
    .limit(1);
  return row ?? null;
}

export function assertOperationIdentity(
  operation: ResourceOperationRow,
  expected: {
    resourceKind: ResourceKind;
    resourceId?: string;
    kind: ResourceOperationKind;
    requestDigest: string;
    actorSubjectId: string;
  },
): void {
  if (
    operation.resourceKind !== expected.resourceKind ||
    (expected.resourceId !== undefined && operation.resourceId !== expected.resourceId) ||
    operation.kind !== expected.kind ||
    operation.requestDigest !== expected.requestDigest ||
    operation.actorSubjectId !== expected.actorSubjectId
  ) {
    throw new InteractionResourceConflictError(
      "Operation id is already bound to another interaction request",
    );
  }
}

export function assertOperation(
  operation: ResourceOperationRow,
  expected: {
    resourceKind: ResourceKind;
    resourceId?: string;
    kind: ResourceOperationKind;
    requestDigest: string;
    actorSubjectId: string;
  },
): void {
  assertOperationIdentity(operation, expected);
  if (operation.state !== "completed" || !operation.result || !operation.resultVersion) {
    throw new InteractionResourceStateError("Interaction operation is not complete");
  }
}

export async function insertCompletedOperation(
  db: Database,
  input: {
    operationId: string;
    accountId: string;
    workspaceId: string;
    resourceKind: ResourceKind;
    resourceId: string;
    kind: ResourceOperationKind;
    requestDigest: string;
    resultVersion: number;
    result: Record<string, unknown>;
    actorSubjectId: string;
  },
): Promise<void> {
  await db.insert(schema.interactionResourceOperations).values({
    ...input,
    state: "completed",
    settledAt: sql`now()`,
  });
}

export async function assertWorkspaceAccount(
  db: Database,
  accountId: string,
  workspaceId: string,
): Promise<void> {
  const [workspace] = await db
    .select({ id: schema.workspaces.id })
    .from(schema.workspaces)
    .where(and(eq(schema.workspaces.id, workspaceId), eq(schema.workspaces.accountId, accountId)))
    .limit(1);
  if (!workspace) throw new InteractionResourceNotFoundError("Workspace not found");
}
