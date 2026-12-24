import {
  readTurnExecutionPolicyV1,
  reservedServiceTurnInitiatorContextKeys,
  stableJson,
  type TurnExecutionPolicyV1,
} from "@opengeni/contracts";
import { and, asc, eq, inArray, ne, sql } from "drizzle-orm";
import { rawRows, type Database } from "./database";
import { notWaitingForMachineOwnerSql, sessionMachineOwnerSubject } from "./machine-owner-wait";
import * as schema from "./schema";

// `add_or_send` (the Steer route's third delivery) adds a message to the turn
// that is running, without replacing it. The message is accepted exactly like
// a Send: its own queued turn (the carrier), same permission, receipt and
// limits. When the running turn may read it as its own sender's input, the
// carrier is marked `delivery: "add"` with `addToTurnId`. The running turn's
// worker then takes marked carriers in at its next model step, after the step
// in flight: their messages join its history and the carriers end
// `superseded` with `targetTurnId` naming the running turn, the same receipt
// a message merged into a later turn at claim gets. A carrier the running
// turn never reads (it ended first, or an older worker runs it) simply runs as
// its own next turn, exactly like a Send. Nothing is steered, interrupted or
// closed.

/** The carrier's mark: `metadata.delivery` and the turn it is added to. */
export const TURN_ADDITION_DELIVERY = "add" as const;
export const TURN_ADDITION_TARGET_METADATA_KEY = "addToTurnId" as const;

/**
 * Model context on each message added to a running turn. Written once into
 * that turn's durable history, after its cached prefix, and never re-rendered.
 */
export const TURN_ADDITION_MODEL_CONTEXT =
  "This message arrived while you were working on the current task. Take it into account and continue that work unless the message says otherwise.";

type TurnRow = typeof schema.sessionTurns.$inferSelect;

/** Turn states that may still read an added message at a later model step. */
const ADDABLE_TURN_STATUSES = new Set(["running", "recovering", "requires_action"]);

function effectivePolicyIdentity(policy: TurnExecutionPolicyV1): string {
  // How the model was chosen (session default or named) is not what runs;
  // only the effective model, provider, billing and restriction are.
  const {
    modelSource: _modelSource,
    reasoningSource: _reasoningSource,
    latencyModeSource: _latencyModeSource,
    requestedModelId: _requestedModelId,
    ...effective
  } = policy;
  return stableJson(effective);
}

function executionPolicyIdentity(metadata: unknown): string | null {
  try {
    const read = readTurnExecutionPolicyV1(metadata);
    return read.kind === "valid" ? effectivePolicyIdentity(read.policy) : "absent";
  } catch {
    return null;
  }
}

function initiatorContextIdentity(row: TurnRow): string {
  const context = row.initiatorContext ?? {};
  // A service's own provenance keys (for example which PR or work item a
  // message is about) are per message; Opengeni's reserved keys carry
  // authority (agent provenance, a setup-key restriction) and must match.
  if (row.initiatorKind !== "service") return stableJson(context);
  return stableJson(
    Object.fromEntries(
      Object.entries(context).filter(([key]) => reservedServiceTurnInitiatorContextKeys.has(key)),
    ),
  );
}

/**
 * Whether `carrier` was admitted with exactly the authority `running` runs
 * with, so reading its message inside `running` grants it nothing a Send
 * would not have had.
 */
function sameTurnAuthority(carrier: TurnRow, running: TurnRow): boolean {
  if (
    carrier.initiatorKind !== running.initiatorKind ||
    carrier.initiatorSubjectId !== running.initiatorSubjectId ||
    (carrier.initiatingHumanSubjectId ?? null) !== (running.initiatingHumanSubjectId ?? null) ||
    initiatorContextIdentity(carrier) !== initiatorContextIdentity(running) ||
    (carrier.billingOrigin ?? null) !== (running.billingOrigin ?? null) ||
    (carrier.sandboxBackend ?? null) !== (running.sandboxBackend ?? null)
  ) {
    return false;
  }
  const pairs: Array<[unknown, unknown]> = [
    [carrier.personalConnectionDelegations ?? [], running.personalConnectionDelegations ?? []],
    [carrier.mcpAccountBindings ?? null, running.mcpAccountBindings ?? null],
    [carrier.connectionAccountIntent ?? null, running.connectionAccountIntent ?? null],
    [carrier.xaiProviderAccountAuthoritySnapshot, running.xaiProviderAccountAuthoritySnapshot],
    [
      carrier.claudeProviderAccountAuthoritySnapshot,
      running.claudeProviderAccountAuthoritySnapshot,
    ],
    [carrier.subscriptionAuthority ?? null, running.subscriptionAuthority ?? null],
  ];
  if (pairs.some(([left, right]) => stableJson(left) !== stableJson(right))) return false;
  const carrierPolicy = executionPolicyIdentity(carrier.metadata);
  return carrierPolicy !== null && carrierPolicy === executionPolicyIdentity(running.metadata);
}

async function sameTurnGrants(
  db: Database,
  workspaceId: string,
  carrierId: string,
  runningId: string,
): Promise<boolean> {
  const grants = await db
    .select({
      turnId: schema.sessionTurnAppActionGrants.turnId,
      subjectId: schema.sessionTurnAppActionGrants.subjectId,
      changes: schema.sessionTurnAppActionGrants.changes,
      permissions: schema.sessionTurnAppActionGrants.permissions,
    })
    .from(schema.sessionTurnAppActionGrants)
    .where(
      and(
        eq(schema.sessionTurnAppActionGrants.workspaceId, workspaceId),
        inArray(schema.sessionTurnAppActionGrants.turnId, [carrierId, runningId]),
      ),
    );
  const identity = (turnId: string) =>
    stableJson(
      grants
        .filter((grant) => grant.turnId === turnId)
        .map((grant) => ({
          subjectId: grant.subjectId,
          changes: grant.changes,
          permissions: [...grant.permissions].sort(),
        }))
        .sort((left, right) => stableJson(left).localeCompare(stableJson(right))),
    );
  if (identity(carrierId) !== identity(runningId)) return false;
  // Link-scoped authority belongs to its own turn; such turns never share.
  // In a savepoint, so a read the caller may not make refuses the addition
  // instead of failing the message.
  try {
    const linked = await db.transaction(
      async (savepoint) =>
        await rawRows<{ present: number }>(
          savepoint,
          sql`select 1 as present from external_link_turn_authorities
            where workspace_id = ${workspaceId}::uuid
              and turn_id in (${carrierId}::uuid, ${runningId}::uuid)
            limit 1`,
        ),
    );
    return linked.length === 0;
  } catch {
    return false;
  }
}

/**
 * Decide, inside `add_or_send` admission and after the carrier's authority
 * was captured, which running turn may read the carrier's message. Null keeps
 * the carrier an ordinary queued Send. Called under the session's semantic
 * lock, which every queue writer, claim and settlement also takes first.
 */
export async function turnAdditionTargetInTransaction(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    activeTurnId: string | null;
    /** The carrier, already inserted with its authority captured. */
    carrierId: string;
    /** Accepted request details the carrier row alone does not show. */
    carriesCredentialUpdates: boolean;
  },
): Promise<string | null> {
  if (!input.activeTurnId || input.carriesCredentialUpdates) return null;
  const [carrier] = await db
    .select()
    .from(schema.sessionTurns)
    .where(
      and(
        eq(schema.sessionTurns.workspaceId, input.workspaceId),
        eq(schema.sessionTurns.sessionId, input.sessionId),
        eq(schema.sessionTurns.id, input.carrierId),
      ),
    )
    .limit(1);
  if (!carrier) return null;
  // What the running turn's sandbox and tools were set up with is all it
  // has; a message that brings resources of its own needs its own turn.
  if (
    (Array.isArray(carrier.resources) && carrier.resources.length > 0) ||
    carrier.personalResourceAttachmentSummary !== null
  ) {
    return null;
  }
  const [running] = await db
    .select()
    .from(schema.sessionTurns)
    .where(
      and(
        eq(schema.sessionTurns.workspaceId, input.workspaceId),
        eq(schema.sessionTurns.sessionId, input.sessionId),
        eq(schema.sessionTurns.id, input.activeTurnId),
      ),
    )
    .limit(1);
  if (
    !running ||
    !ADDABLE_TURN_STATUSES.has(running.status) ||
    !["user", "api"].includes(running.source) ||
    running.scheduledTaskRunId !== null ||
    Object.prototype.hasOwnProperty.call(running.metadata ?? {}, "realtimeDelegation") ||
    !sameTurnAuthority(carrier, running)
  ) {
    return null;
  }
  // A turn already asked to stop or hand over is ending: its next step may
  // never come, so the message goes after it as a Send.
  if (running.activeAttemptId) {
    const [interruption] = await db
      .select({ id: schema.sessionAttemptInterruptions.id })
      .from(schema.sessionAttemptInterruptions)
      .where(
        and(
          eq(schema.sessionAttemptInterruptions.workspaceId, input.workspaceId),
          eq(schema.sessionAttemptInterruptions.sessionId, input.sessionId),
          eq(schema.sessionAttemptInterruptions.attemptId, running.activeAttemptId),
          inArray(schema.sessionAttemptInterruptions.state, [
            "pending",
            "delivered",
            "acknowledged",
          ]),
        ),
      )
      .limit(1);
    if (interruption) return null;
  }
  // Queue order holds: anything runnable already waiting (a Send, a Steer,
  // another sender's message) goes first, so this message goes after it.
  // Earlier messages added to the same turn are not ahead of it.
  const owner = await sessionMachineOwnerSubject(db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
  });
  const turns = schema.sessionTurns;
  const [ahead] = await rawRows<{ id: string }>(
    db,
    sql`select ${turns.id} as id from ${turns}
      where ${turns.workspaceId} = ${input.workspaceId} and ${turns.sessionId} = ${input.sessionId}
        and ${turns.status} = 'queued' and ${turns.id} <> ${carrier.id}
        and not ${isTurnAdditionForSql(running.id)}
        and ${notWaitingForMachineOwnerSql(owner)}
      limit 1`,
  );
  if (ahead) return null;
  if (!(await sameTurnGrants(db, input.workspaceId, carrier.id, running.id))) return null;
  return running.id;
}

/** The row is a queued message marked to be added to `turnId`. */
function isTurnAdditionForSql(turnId: string) {
  const turns = schema.sessionTurns;
  // Never null, so `not` of it is exact for rows without the keys.
  return sql`(${turns.metadata} ->> 'delivery' is not distinct from ${TURN_ADDITION_DELIVERY}
    and ${turns.metadata} ->> ${TURN_ADDITION_TARGET_METADATA_KEY} is not distinct from ${turnId})`;
}

/**
 * Whether any message is marked for this turn, of those its next step might
 * read. Almost every model step has none.
 */
export function markedTurnAdditionQuery(
  db: Database,
  input: { workspaceId: string; sessionId: string; turnId: string },
) {
  const turns = schema.sessionTurns;
  return db
    .select({ id: turns.id })
    .from(turns)
    .where(
      and(
        eq(turns.workspaceId, input.workspaceId),
        eq(turns.sessionId, input.sessionId),
        // Written out, so that every plan can use the partial index of queued turns.
        sql`${turns.status} = 'queued'`,
        ne(turns.id, input.turnId),
        isTurnAdditionForSql(input.turnId),
      ),
    )
    .limit(1);
}

/**
 * The single predicate for messages a running turn reads at its next model
 * step: the leading run, in queue order, of runnable queued messages marked
 * for that turn. Nothing is read while the session waits on a question or
 * decision (other than Opengeni's own secret approval cards, which outlive
 * turns), because a carrier ending closes the session's open inbox items.
 * The worker's unlocked read and the locked absorb both use it, so a read
 * that finds a carrier is one the absorb can take.
 */
export async function pendingTurnAdditions(
  db: Database,
  input: {
    accountId: string | null;
    workspaceId: string;
    sessionId: string;
    turnId: string;
    /** Lock the returned carriers FOR UPDATE (absorb, under the session lock). */
    lock?: boolean;
  },
): Promise<TurnRow[]> {
  const turns = schema.sessionTurns;
  const [marked] = await markedTurnAdditionQuery(db, input);
  if (!marked) return [];
  const [openRequest] = await db
    .select({ id: schema.sessionHumanInputRequests.id })
    .from(schema.sessionHumanInputRequests)
    .where(
      and(
        eq(schema.sessionHumanInputRequests.workspaceId, input.workspaceId),
        eq(schema.sessionHumanInputRequests.sessionId, input.sessionId),
        eq(schema.sessionHumanInputRequests.status, "pending"),
        ne(schema.sessionHumanInputRequests.origin, "secret_use_approval"),
      ),
    )
    .limit(1);
  if (openRequest) return [];
  const owner = await sessionMachineOwnerSubject(db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
  });
  const queued = await db
    .select()
    .from(turns)
    .where(
      and(
        eq(turns.workspaceId, input.workspaceId),
        eq(turns.sessionId, input.sessionId),
        eq(turns.status, "queued"),
        ne(turns.id, input.turnId),
        notWaitingForMachineOwnerSql(owner),
      ),
    )
    .orderBy(asc(turns.position), asc(turns.createdAt), asc(turns.id))
    .limit(64);
  const run: TurnRow[] = [];
  for (const row of queued) {
    const metadata = row.metadata ?? {};
    if (
      metadata.delivery !== TURN_ADDITION_DELIVERY ||
      metadata[TURN_ADDITION_TARGET_METADATA_KEY] !== input.turnId
    ) {
      break;
    }
    run.push(row);
  }
  if (!input.lock || run.length === 0) return run;
  const locked = await db
    .select()
    .from(turns)
    .where(
      and(
        eq(turns.workspaceId, input.workspaceId),
        inArray(
          turns.id,
          run.map((row) => row.id),
        ),
      ),
    )
    .orderBy(asc(turns.id))
    .for("update");
  const byId = new Map(locked.map((row) => [row.id, row]));
  // Every queue writer holds the session lock the caller already holds, so
  // the rows cannot have changed; check anyway rather than trust it, and
  // keep only the unchanged leading run.
  const unchanged: TurnRow[] = [];
  for (const row of run) {
    const current = byId.get(row.id);
    if (
      !current ||
      current.status !== "queued" ||
      current.version !== row.version ||
      current.metadata?.delivery !== TURN_ADDITION_DELIVERY
    ) {
      break;
    }
    unchanged.push(current);
  }
  return unchanged;
}
