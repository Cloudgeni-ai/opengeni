import {
  BrowserSession,
  BrowserSessionCapabilities,
  BrowserSessionMutationResponse,
  type BrowserSessionMutationResponse as BrowserSessionMutationResponseValue,
  type InteractionControllerBinding,
  InteractionError,
  type InteractionError as InteractionErrorValue,
  type InteractionLifecycleOperationKind,
  InteractionLifecycleOperationReceipt,
  type InteractionLifecycleOperationReceipt as InteractionLifecycleOperationReceiptValue,
  type InteractionPlacement,
} from "@opengeni/contracts";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { createHash } from "node:crypto";
import * as schema from "../schema";
import type { Database } from "../database";
import { safeDatabaseErrorFacts } from "../persistence-errors";
import { BrowserSessionNotFoundError, BrowserSessionOperationConflictError } from "./capabilities";

export type BrowserSessionRow = typeof schema.browserSessions.$inferSelect;

export type BrowserAssociationRow = typeof schema.browserSessionAssociations.$inferSelect;

export type InteractionOperationRow = typeof schema.interactionOperations.$inferSelect;

export function safeInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${label} is outside safe range`);
  return value;
}

function placementFromRow(row: BrowserSessionRow): InteractionPlacement {
  switch (row.placementKind) {
    case "sandbox_group":
      if (!row.sandboxGroupId) throw new Error("BrowserSession sandbox placement is incomplete");
      return { kind: "sandbox_group", sandboxGroupId: row.sandboxGroupId };
    case "connected_machine":
      if (!row.connectedSandboxId) {
        throw new Error("BrowserSession connected-machine placement is incomplete");
      }
      return { kind: "connected_machine", sandboxId: row.connectedSandboxId };
    case "attached_device":
      if (!row.deviceId) throw new Error("BrowserSession attached-device placement is incomplete");
      return { kind: "attached_device", deviceId: row.deviceId };
    case "external_provider":
      if (!row.externalProviderId || !row.externalPlacementId) {
        throw new Error("BrowserSession external placement is incomplete");
      }
      return {
        kind: "external_provider",
        providerId: row.externalProviderId,
        placementId: row.externalPlacementId,
      };
  }
}

export function controllerFromRow(row: BrowserSessionRow): InteractionControllerBinding | null {
  if (!row.controllerId && !row.controllerGeneration && !row.placementInstanceId) return null;
  if (!row.controllerId || !row.controllerGeneration || !row.placementInstanceId) {
    throw new Error("BrowserSession controller binding is incomplete");
  }
  return {
    controllerId: row.controllerId,
    controllerGeneration: row.controllerGeneration,
    placementInstanceId: row.placementInstanceId,
  };
}

function associationFromRow(row: BrowserAssociationRow) {
  return {
    sessionId: row.sessionId,
    turnId: row.turnId,
    attemptId: row.attemptId,
    relationship: row.relationship,
    actorSubjectId: row.actorSubjectId,
    lastUsedAt: iso(row.lastUsedAt),
  } as const;
}

/** Legacy resources predate permission control; absence must never advertise support. */
export function readStoredBrowserCapabilities(value: Record<string, unknown>, engine?: string) {
  const capabilities = BrowserSessionCapabilities.parse({ permissions: false, ...value });
  // Correct existing sessions too: the pinned engine's static placeholder is
  // not a screenshot, even if an older controller advertised it as one.
  return engine === "lightpanda" ? { ...capabilities, screenshots: false } : capabilities;
}

export function browserSessionFromRows(
  row: BrowserSessionRow,
  associations: readonly BrowserAssociationRow[],
) {
  return BrowserSession.parse({
    id: row.id,
    accountId: row.accountId,
    workspaceId: row.workspaceId,
    name: row.name,
    lifecycle: row.lifecycle,
    placement: placementFromRow(row),
    controller: controllerFromRow(row),
    driverId: row.driverId,
    engine: row.engine,
    engineVersion: row.engineVersion,
    headless: row.headless,
    ...(row.display === "window" || row.display === "offscreen" ? { display: row.display } : {}),
    identityId: row.identityId,
    baseRevisionId: row.baseRevisionId,
    networkRouteId: row.networkRouteId,
    linkedComputerSessionId: row.linkedComputerSessionId,
    capabilities: readStoredBrowserCapabilities(row.capabilities, row.engine),
    associations: associations.map(associationFromRow),
    createdBySubjectId: row.createdBySubjectId,
    createdAt: iso(row.createdAt),
    lastUsedAt: iso(row.lastUsedAt),
    failureCode: row.failureCode,
  });
}

export function operationReceipt(
  row: InteractionOperationRow,
  replayed: boolean,
): InteractionLifecycleOperationReceiptValue {
  const error: InteractionErrorValue | null = row.errorCode
    ? InteractionError.parse({
        code: row.errorCode,
        message: row.errorMessage,
        retryable: row.errorRetryable,
        ...(row.errorDetails ? { details: row.errorDetails } : {}),
      })
    : null;
  return InteractionLifecycleOperationReceipt.parse({
    operationId: row.operationId,
    resourceKind: row.resourceKind,
    resourceId: row.resourceId,
    kind: row.kind,
    state: row.state,
    replayed,
    error,
    createdAt: iso(row.createdAt),
    dispatchedAt: row.dispatchedAt ? iso(row.dispatchedAt) : null,
    settledAt: row.settledAt ? iso(row.settledAt) : null,
  });
}

export async function loadAssociations(
  db: Database,
  workspaceId: string,
  browserSessionIds: readonly string[],
): Promise<BrowserAssociationRow[]> {
  if (browserSessionIds.length === 0) return [];
  return await db
    .select()
    .from(schema.browserSessionAssociations)
    .where(
      and(
        eq(schema.browserSessionAssociations.workspaceId, workspaceId),
        // The chats that use it are recorded for its clean-up only (use.ts).
        eq(schema.browserSessionAssociations.relationship, "created"),
        inArray(schema.browserSessionAssociations.browserSessionId, [...browserSessionIds]),
      ),
    )
    .orderBy(
      desc(schema.browserSessionAssociations.lastUsedAt),
      desc(schema.browserSessionAssociations.createdAt),
    );
}

export async function loadBrowserSession(
  db: Database,
  workspaceId: string,
  browserSessionId: string,
): Promise<ReturnType<typeof browserSessionFromRows> | null> {
  const [row] = await db
    .select()
    .from(schema.browserSessions)
    .where(
      and(
        eq(schema.browserSessions.workspaceId, workspaceId),
        eq(schema.browserSessions.id, browserSessionId),
      ),
    )
    .limit(1);
  if (!row) return null;
  const associations = await loadAssociations(db, workspaceId, [row.id]);
  return browserSessionFromRows(row, associations);
}

export async function loadOperation(
  db: Database,
  workspaceId: string,
  operationId: string,
): Promise<InteractionOperationRow | null> {
  const [row] = await db
    .select()
    .from(schema.interactionOperations)
    .where(
      and(
        eq(schema.interactionOperations.workspaceId, workspaceId),
        eq(schema.interactionOperations.operationId, operationId),
      ),
    )
    .limit(1);
  return row ?? null;
}

export function requestDigest(value: Record<string, unknown>): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export async function replayedMutation(
  db: Database,
  workspaceId: string,
  operation: InteractionOperationRow,
  expected: { kind: InteractionLifecycleOperationKind; digest: string },
): Promise<BrowserSessionMutationResponseValue> {
  if (
    operation.resourceKind !== "browser_session" ||
    operation.kind !== expected.kind ||
    operation.requestDigest !== expected.digest
  ) {
    throw new BrowserSessionOperationConflictError(
      "Interaction operation id is already bound to another request",
    );
  }
  const session = await loadBrowserSession(db, workspaceId, operation.resourceId);
  if (!session) throw new Error("Interaction operation references a missing BrowserSession");
  return BrowserSessionMutationResponse.parse({
    session,
    operation: operationReceipt(operation, true),
  });
}

export async function loadBrowserSessionRow(
  tx: Database,
  workspaceId: string,
  browserSessionId: string,
): Promise<BrowserSessionRow | undefined> {
  const [row] = await tx
    .select()
    .from(schema.browserSessions)
    .where(
      and(
        eq(schema.browserSessions.workspaceId, workspaceId),
        eq(schema.browserSessions.id, browserSessionId),
      ),
    )
    .limit(1);
  return row;
}

export async function lockOperation(
  db: Database,
  workspaceId: string,
  operationId: string,
): Promise<void> {
  await db.execute(sql`
    select operation_id from interaction_operations
    where workspace_id = ${workspaceId} and operation_id = ${operationId}
    for update
  `);
}

export async function lockBrowserSession(
  db: Database,
  workspaceId: string,
  browserSessionId: string,
): Promise<void> {
  await db.execute(sql`
    select id from browser_sessions
    where workspace_id = ${workspaceId} and id = ${browserSessionId}
    for update
  `);
}

export function assertOperationResource(
  operation: InteractionOperationRow | null,
  browserSessionId: string,
  kind?: InteractionLifecycleOperationKind,
): asserts operation is InteractionOperationRow {
  if (!operation) throw new BrowserSessionNotFoundError("BrowserSession operation not found");
  if (
    operation.resourceKind !== "browser_session" ||
    operation.resourceId !== browserSessionId ||
    (kind !== undefined && operation.kind !== kind)
  ) {
    throw new BrowserSessionOperationConflictError(
      "Interaction operation is bound to another resource",
    );
  }
}

export function postgresConstraint(error: unknown): string | null {
  return safeDatabaseErrorFacts(error).constraint ?? null;
}

export function iso(value: Date): string {
  return value.toISOString();
}

export function placementToColumns(
  placement: InteractionPlacement,
  workspaceId: string,
  attachedDeviceWorkspaceId: string | null | undefined,
): {
  placementKind: BrowserSessionRow["placementKind"];
  sandboxGroupId: string | null;
  connectedSandboxId: string | null;
  deviceId: string | null;
  deviceWorkspaceId: string | null;
  externalProviderId: string | null;
  externalPlacementId: string | null;
} {
  return {
    placementKind: placement.kind,
    sandboxGroupId: placement.kind === "sandbox_group" ? placement.sandboxGroupId : null,
    connectedSandboxId: placement.kind === "connected_machine" ? placement.sandboxId : null,
    deviceId: placement.kind === "attached_device" ? placement.deviceId : null,
    deviceWorkspaceId:
      placement.kind === "attached_device" ? (attachedDeviceWorkspaceId ?? workspaceId) : null,
    externalProviderId: placement.kind === "external_provider" ? placement.providerId : null,
    externalPlacementId: placement.kind === "external_provider" ? placement.placementId : null,
  };
}
