import { and, eq, inArray, sql } from "drizzle-orm";
import { createHash } from "node:crypto";
import * as schema from "../schema";
import type { Database } from "../database";
import { SessionCommandIdempotencyError, SessionControlInvariantError } from "./errors";
import type { SessionCommandActor, SessionCommandReceiptRow } from "./types";

export type SessionTurnAttemptOutcome =
  | "completed"
  | "failed"
  | "cancelled"
  | "superseded"
  | "requires_action"
  | "waiting_capacity"
  | "interrupted_recoverable"
  | "lease_lost_recoverable"
  | "pre_cutover_closed";

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, item]) => [key, canonicalize(item)]),
    );
  }
  return value;
}

export function canonicalSessionCommandHash(value: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(canonicalize(value)))
    .digest("hex");
}

async function findCommandReceipt(
  db: Database,
  input: {
    workspaceId: string;
    actor: SessionCommandActor;
    action: string;
    targetSessionId: string | null;
    targetTurnId: string | null;
    operationKey: string;
    identityScope: "actor" | "target_operation";
  },
): Promise<SessionCommandReceiptRow | null> {
  const actorSubjectId = input.actor.type === "agent_attempt" ? null : input.actor.subjectId;
  const actorAttemptId = input.actor.type === "agent_attempt" ? input.actor.attemptId : null;
  const identity =
    input.identityScope === "target_operation"
      ? and(
          eq(schema.sessionCommandReceipts.workspaceId, input.workspaceId),
          eq(schema.sessionCommandReceipts.actorType, "agent_attempt"),
          eq(schema.sessionCommandReceipts.action, input.action),
          eq(schema.sessionCommandReceipts.targetSessionId, input.targetSessionId!),
          sql`${schema.sessionCommandReceipts.targetTurnId} is null`,
          eq(schema.sessionCommandReceipts.operationKey, input.operationKey),
        )
      : and(
          eq(schema.sessionCommandReceipts.workspaceId, input.workspaceId),
          eq(schema.sessionCommandReceipts.actorType, input.actor.type),
          sql`${schema.sessionCommandReceipts.actorSubjectId} is not distinct from ${actorSubjectId}`,
          sql`${schema.sessionCommandReceipts.actorAttemptId} is not distinct from ${actorAttemptId}::uuid`,
          eq(schema.sessionCommandReceipts.action, input.action),
          sql`${schema.sessionCommandReceipts.targetSessionId} is not distinct from ${input.targetSessionId}::uuid`,
          sql`${schema.sessionCommandReceipts.targetTurnId} is not distinct from ${input.targetTurnId}::uuid`,
          eq(schema.sessionCommandReceipts.operationKey, input.operationKey),
        );
  const rows = await db.select().from(schema.sessionCommandReceipts).where(identity).for("update");
  return rows[0] ?? null;
}

export type SessionPromptCommandAction = "prompt.send" | "prompt.steer";

async function findPromptCommandReceipts(
  db: Database,
  input: {
    workspaceId: string;
    actor: SessionCommandActor;
    operationKey: string;
    lock?: "none" | "update";
  },
): Promise<SessionCommandReceiptRow[]> {
  const actorSubjectId = input.actor.type === "agent_attempt" ? null : input.actor.subjectId;
  const actorAttemptId = input.actor.type === "agent_attempt" ? input.actor.attemptId : null;
  const query = db
    .select()
    .from(schema.sessionCommandReceipts)
    .where(
      and(
        eq(schema.sessionCommandReceipts.workspaceId, input.workspaceId),
        eq(schema.sessionCommandReceipts.actorType, input.actor.type),
        sql`${schema.sessionCommandReceipts.actorSubjectId} is not distinct from ${actorSubjectId}`,
        sql`${schema.sessionCommandReceipts.actorAttemptId} is not distinct from ${actorAttemptId}::uuid`,
        inArray(schema.sessionCommandReceipts.action, ["prompt.send", "prompt.steer"]),
        eq(schema.sessionCommandReceipts.operationKey, input.operationKey),
      ),
    );
  const rows = input.lock === "update" ? await query.for("update") : await query;
  return rows;
}

function fingerprintedPromptCommandReceipt(
  receipts: readonly SessionCommandReceiptRow[],
): SessionCommandReceiptRow | null {
  const fingerprinted = receipts.filter(
    (receipt) => typeof receipt.result.boundaryRequestHash === "string",
  );
  if (fingerprinted.length > 1) {
    throw new SessionControlInvariantError(
      "Prompt operation key resolved to multiple fingerprinted receipts",
    );
  }
  return fingerprinted[0] ?? null;
}

function assertPromptCommandReceiptIdentity(
  receipt: SessionCommandReceiptRow,
  input: {
    action: SessionPromptCommandAction;
    targetSessionId: string;
    boundaryRequestHash: string;
  },
): void {
  if (
    receipt.action !== input.action ||
    receipt.targetSessionId !== input.targetSessionId ||
    receipt.targetTurnId !== null ||
    (typeof receipt.result.boundaryRequestHash === "string" &&
      receipt.result.boundaryRequestHash !== input.boundaryRequestHash)
  ) {
    throw new SessionCommandIdempotencyError();
  }
}

/**
 * Prompt operation keys are actor-scoped across target sessions and across the
 * Send/Steer action pair. The advisory lock closes the gap left by the legacy
 * action/target-specific unique index without changing old receipt identities.
 */
export async function reserveSessionPromptCommandReceipt(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    actor: SessionCommandActor;
    action: SessionPromptCommandAction;
    targetSessionId: string;
    operationKey: string;
    canonicalRequestHash: string;
    boundaryRequestHash: string;
  },
): Promise<{ receipt: SessionCommandReceiptRow; replay: boolean }> {
  await lockSessionPromptCommandOperation(db, input);
  const existingReceipts = await findPromptCommandReceipts(db, {
    workspaceId: input.workspaceId,
    actor: input.actor,
    operationKey: input.operationKey,
    lock: "update",
  });
  const fingerprinted = fingerprintedPromptCommandReceipt(existingReceipts);
  if (fingerprinted) {
    assertPromptCommandReceiptIdentity(fingerprinted, input);
    return { receipt: fingerprinted, replay: true };
  }
  const legacyExact = existingReceipts.find(
    (receipt) =>
      receipt.action === input.action &&
      receipt.targetSessionId === input.targetSessionId &&
      receipt.targetTurnId === null,
  );
  if (legacyExact) {
    if (legacyExact.canonicalRequestHash !== input.canonicalRequestHash) {
      throw new SessionCommandIdempotencyError();
    }
    return { receipt: legacyExact, replay: true };
  }
  return await reserveSessionCommandReceipt(db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    actor: input.actor,
    action: input.action,
    targetSessionId: input.targetSessionId,
    targetTurnId: null,
    operationKey: input.operationKey,
    canonicalRequestHash: input.canonicalRequestHash,
    ...(existingReceipts.length === 0
      ? { initialResult: { boundaryRequestHash: input.boundaryRequestHash } }
      : {}),
  });
}

/** Serialize one actor-scoped prompt operation before replay or reservation. */
export async function lockSessionPromptCommandOperation(
  db: Database,
  input: {
    workspaceId: string;
    actor: SessionCommandActor;
    operationKey: string;
  },
): Promise<void> {
  const actorIdentity =
    input.actor.type === "agent_attempt"
      ? `attempt:${input.actor.attemptId}`
      : `${input.actor.type}:${input.actor.subjectId}`;
  await db.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`session-prompt:${input.workspaceId}:${actorIdentity}:${input.operationKey}`}, 0))`,
  );
}

/** Return only a fully committed exact prompt receipt with the new boundary fingerprint. */
export async function getCompletedSessionPromptCommandReceipt(
  db: Database,
  input: {
    workspaceId: string;
    actor: SessionCommandActor;
    action: SessionPromptCommandAction;
    targetSessionId: string;
    operationKey: string;
    boundaryRequestHash: string;
  },
): Promise<SessionCommandReceiptRow | null> {
  const receipt = fingerprintedPromptCommandReceipt(
    await findPromptCommandReceipts(db, {
      workspaceId: input.workspaceId,
      actor: input.actor,
      operationKey: input.operationKey,
    }),
  );
  if (!receipt) return null;
  assertPromptCommandReceiptIdentity(receipt, input);
  if (
    typeof receipt.result.boundaryRequestHash !== "string" ||
    receipt.appliedQueueVersion === null
  ) {
    return null;
  }
  return receipt;
}

export async function reserveSessionCommandReceipt(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    actor: SessionCommandActor;
    action: string;
    targetSessionId: string | null;
    targetTurnId: string | null;
    operationKey: string;
    canonicalRequestHash: string;
    identityScope?: "actor" | "target_operation";
    initialResult?: Record<string, unknown>;
  },
): Promise<{ receipt: SessionCommandReceiptRow; replay: boolean }> {
  if (!input.operationKey.trim()) throw new Error("operationKey must not be empty");
  const identityScope = input.identityScope ?? "actor";
  if (
    identityScope === "target_operation" &&
    (input.actor.type !== "agent_attempt" ||
      !["goal.update", "goal.progress", "session.wait_for_input"].includes(input.action) ||
      input.targetSessionId === null ||
      input.targetTurnId !== null)
  ) {
    throw new SessionControlInvariantError(
      "Target-scoped receipt identity is reserved for agent self commands",
    );
  }
  const actorSubjectId = input.actor.type === "agent_attempt" ? null : input.actor.subjectId;
  const actorAttemptId = input.actor.type === "agent_attempt" ? input.actor.attemptId : null;
  const [inserted] = await db
    .insert(schema.sessionCommandReceipts)
    .values({
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      actorType: input.actor.type,
      actorSubjectId,
      actorAttemptId,
      action: input.action,
      targetSessionId: input.targetSessionId,
      targetTurnId: input.targetTurnId,
      operationKey: input.operationKey,
      canonicalRequestHash: input.canonicalRequestHash,
      result: input.initialResult ?? {},
    })
    .onConflictDoNothing()
    .returning();
  const receipt =
    inserted ??
    (await findCommandReceipt(db, {
      workspaceId: input.workspaceId,
      actor: input.actor,
      action: input.action,
      targetSessionId: input.targetSessionId,
      targetTurnId: input.targetTurnId,
      operationKey: input.operationKey,
      identityScope,
    }));
  if (!receipt) throw new SessionControlInvariantError("Command receipt conflict was not readable");
  if (receipt.canonicalRequestHash !== input.canonicalRequestHash) {
    throw new SessionCommandIdempotencyError();
  }
  return { receipt, replay: !inserted };
}

export async function updateSessionCommandReceiptResult(
  db: Database,
  receiptId: string,
  input: {
    controlRevision?: number | null;
    queueVersion?: number | null;
    turnVersion?: number | null;
    draftRevision?: number | null;
    result: Record<string, unknown>;
  },
): Promise<SessionCommandReceiptRow> {
  const [receipt] = await db
    .update(schema.sessionCommandReceipts)
    .set({
      ...(input.controlRevision !== undefined
        ? { appliedControlRevision: input.controlRevision }
        : {}),
      ...(input.queueVersion !== undefined ? { appliedQueueVersion: input.queueVersion } : {}),
      ...(input.turnVersion !== undefined ? { appliedTurnVersion: input.turnVersion } : {}),
      ...(input.draftRevision !== undefined ? { appliedDraftRevision: input.draftRevision } : {}),
      result: input.result,
      updatedAt: new Date(),
    })
    .where(eq(schema.sessionCommandReceipts.id, receiptId))
    .returning();
  if (!receipt) throw new SessionControlInvariantError("Command receipt disappeared");
  return receipt;
}

export function controlEtag(value: unknown): string {
  return `sc1:${canonicalSessionCommandHash(value)}`;
}
