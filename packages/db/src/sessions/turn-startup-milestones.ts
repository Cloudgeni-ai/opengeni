import { and, eq, lt, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, rawRows } from "../database";
import { sent } from "../sent-together";
import { sessionEventPayloadRecord } from "./turn-metadata";

export type CanonicalTurnStartupMilestoneReceipt = {
  milestone: "queue" | "provider_dispatch" | "first_byte";
  outcome: "completed" | "failed";
  eventId: string;
  durationMs: number;
};

const TURN_STARTUP_CHECKPOINTS = [
  { milestone: "queue", outcome: "completed" },
  { milestone: "provider_dispatch", outcome: "completed" },
  { milestone: "first_byte", outcome: "completed" },
  { milestone: "first_byte", outcome: "failed" },
] as const satisfies ReadonlyArray<
  Pick<CanonicalTurnStartupMilestoneReceipt, "milestone" | "outcome">
>;

function startupCheckpointKey(
  checkpoint: Pick<CanonicalTurnStartupMilestoneReceipt, "milestone" | "outcome">,
): string {
  return `${checkpoint.milestone}:${checkpoint.outcome}`;
}

function startupMilestoneForEvent(
  event: Pick<StartupEvent, "type" | "payload" | "payloadCodecVersion" | "turnAssociation">,
): Pick<CanonicalTurnStartupMilestoneReceipt, "milestone" | "outcome"> | null {
  if (event.turnAssociation !== "current") return null;
  if (event.type === "turn.started") return { milestone: "queue", outcome: "completed" };
  if (event.type === "turn.failed") return { milestone: "first_byte", outcome: "failed" };
  if (event.type !== "agent.model.request") return null;
  const phase = sessionEventPayloadRecord(event.payload, event.payloadCodecVersion).phase;
  if (phase === "started") return { milestone: "provider_dispatch", outcome: "completed" };
  if (phase === "first_byte" || phase === "first_event") {
    return { milestone: "first_byte", outcome: "completed" };
  }
  return null;
}

export type StartupEvent = Pick<
  typeof schema.sessionEvents.$inferSelect,
  "id" | "sequence" | "type" | "payload" | "payloadCodecVersion" | "turnAssociation" | "occurredAt"
>;

type TurnStartupCheckpoint = Pick<CanonicalTurnStartupMilestoneReceipt, "milestone" | "outcome">;

type TurnStartupLedgerScope = {
  accountId: string;
  workspaceId: string;
  sessionId: string;
  turnId: string;
};

/**
 * Claim one startup checkpoint for the turn in `session_turn_startup_milestones`.
 * Returns true only when this transaction inserted the row, i.e. it is the
 * canonical inserter of that checkpoint. A durable row from an earlier
 * transaction (or a pre-ledger sentinel) conflicts, so recovery and replay are
 * no-ops. The exclusive terminal-failed first_byte outcome is additionally
 * fenced on ledger state: a provider_dispatch row must exist for the turn and
 * no completed first_byte row may exist, mirroring the former exists/not-exists
 * scan over the turn's events. Every probe is a primary-key lookup; the turn's
 * session_events rows are never re-read.
 */
async function claimTurnStartupMilestone(
  tx: Database,
  input: TurnStartupLedgerScope & {
    checkpoint: TurnStartupCheckpoint;
    event: { id: string; occurredAt: Date };
  },
): Promise<boolean> {
  const { milestone, outcome } = input.checkpoint;
  const ledger = schema.sessionTurnStartupMilestones;
  const terminalFailedFence =
    outcome === "failed"
      ? sql`
        exists (
          select 1 from ${ledger}
          where ${ledger.workspaceId} = ${input.workspaceId}
            and ${ledger.turnId} = ${input.turnId}
            and ${ledger.milestone} = 'provider_dispatch'
            and ${ledger.outcome} = 'completed'
        )
        and not exists (
          select 1 from ${ledger}
          where ${ledger.workspaceId} = ${input.workspaceId}
            and ${ledger.turnId} = ${input.turnId}
            and ${ledger.milestone} = 'first_byte'
            and ${ledger.outcome} = 'completed'
        )`
      : sql`true`;
  const claimed = await rawRows<{ event_id: string }>(
    tx,
    sql`
    insert into ${ledger} (
      ${sql.identifier("account_id")}, ${sql.identifier("workspace_id")},
      ${sql.identifier("session_id")}, ${sql.identifier("turn_id")},
      ${sql.identifier("milestone")}, ${sql.identifier("outcome")},
      ${sql.identifier("canonical_source")}, ${sql.identifier("event_id")},
      ${sql.identifier("occurred_at")}
    )
    select
      ${input.accountId}::uuid, ${input.workspaceId}::uuid, ${input.sessionId}::uuid,
      ${input.turnId}::uuid, ${milestone}::text, ${outcome}::text, 'inserted_event',
      ${input.event.id}::uuid, ${input.event.occurredAt.toISOString()}::timestamptz
    where ${terminalFailedFence}
    on conflict do nothing
    returning ${sql.identifier("event_id")} as event_id
  `,
  );
  return claimed.length > 0;
}

/**
 * A turn whose canonical `turn.started` was durable before any ledger-aware
 * writer touched it (in flight across the ledger rollout, or claimed by a
 * pre-ledger worker during the rolling window) already observed, or may have
 * observed, its startup checkpoints through the former event scan. Re-claiming
 * them through the ledger would re-observe each checkpoint with a duration equal
 * to the turn's age, so the turn is sealed once: its queue row becomes a
 * `pre_ledger_history` sentinel and the remaining completed checkpoints receive
 * sentinels, after which every later claim conflicts and the terminal-failed
 * fence stays closed. The check is one bounded index probe for an earlier
 * current-association `turn.started` row, performed only by the transaction
 * that first claimed the queue checkpoint, never per model request.
 */
async function sealPreLedgerTurnStartupHistory(
  tx: Database,
  input: TurnStartupLedgerScope & {
    queueEvent: { id: string; sequence: number };
  },
): Promise<boolean> {
  const [earlier] = await tx
    .select({ id: schema.sessionEvents.id })
    .from(schema.sessionEvents)
    .where(
      and(
        eq(schema.sessionEvents.workspaceId, input.workspaceId),
        eq(schema.sessionEvents.turnId, input.turnId),
        eq(schema.sessionEvents.type, "turn.started"),
        eq(schema.sessionEvents.turnAssociation, "current"),
        lt(schema.sessionEvents.sequence, input.queueEvent.sequence),
      ),
    )
    .limit(1);
  if (!earlier) return false;
  const ledger = schema.sessionTurnStartupMilestones;
  await tx
    .update(ledger)
    .set({
      canonicalSource: "pre_ledger_history",
      eventId: null,
      occurredAt: null,
    })
    .where(
      and(
        eq(ledger.workspaceId, input.workspaceId),
        eq(ledger.turnId, input.turnId),
        eq(ledger.milestone, "queue"),
        eq(ledger.outcome, "completed"),
        eq(ledger.eventId, input.queueEvent.id),
      ),
    );
  await tx
    .insert(ledger)
    .values(
      (["provider_dispatch", "first_byte"] as const).map((milestone) => ({
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        turnId: input.turnId,
        milestone,
        outcome: "completed",
        canonicalSource: "pre_ledger_history",
        eventId: null,
        occurredAt: null,
      })),
    )
    .onConflictDoNothing();
  return true;
}

/**
 * Its statements are sent before it first yields, unless the batch holds the
 * turn's `turn.started` (see below): a caller that needs no answer inside the
 * transaction can send them together with COMMIT.
 */
export async function canonicalTurnStartupMilestonesForInsertedEvents(
  tx: Database,
  input: TurnStartupLedgerScope & {
    turnCreatedAt: Date;
    inserted: readonly StartupEvent[];
    terminalTurnFailed: boolean;
  },
): Promise<CanonicalTurnStartupMilestoneReceipt[]> {
  // The lowest-sequence inserted event per checkpoint is this transaction's
  // candidate; a second same-kind event in one batch can never be canonical.
  const candidates = new Map<string, StartupEvent>();
  for (const event of [...input.inserted].sort((a, b) => a.sequence - b.sequence)) {
    const checkpoint = startupMilestoneForEvent(event);
    if (!checkpoint) continue;
    // A request-local transport terminal is not a logical startup failure: it
    // may recover, or it may follow a byte during a later tool loop. Only the
    // atomic terminal failed-turn settlement may project the exclusive failed
    // outcome; ordinary append/replay paths keep this flag false.
    if (checkpoint.outcome === "failed" && !input.terminalTurnFailed) continue;
    const key = startupCheckpointKey(checkpoint);
    if (!candidates.has(key)) candidates.set(key, event);
  }
  if (candidates.size === 0) return [];
  const scope = {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    turnId: input.turnId,
  };
  const claim = (checkpoint: TurnStartupCheckpoint, candidate: StartupEvent) =>
    // A durable ledger row from an earlier transaction means that checkpoint is
    // already canonical. Only the transaction that first inserts the checkpoint
    // may return a metric receipt, which makes ordinary recovery and callback
    // replay no-ops. The consumer's in-memory Prometheus observation happens
    // after COMMIT and remains explicitly at-most-once across a process crash.
    sent(
      claimTurnStartupMilestone(tx, {
        ...scope,
        checkpoint,
        event: { id: candidate.id, occurredAt: candidate.occurredAt },
      }),
    );
  const receipt = (
    { milestone, outcome }: TurnStartupCheckpoint,
    candidate: StartupEvent,
  ): CanonicalTurnStartupMilestoneReceipt => ({
    milestone,
    outcome,
    eventId: candidate.id,
    durationMs: Math.max(0, candidate.occurredAt.getTime() - input.turnCreatedAt.getTime()),
  });
  const receipts: CanonicalTurnStartupMilestoneReceipt[] = [];
  // Checkpoint order matters: queue first, and settled first, so a pre-ledger
  // turn is sealed before its later checkpoints claim. Then the completed ones,
  // so the terminal failed fence observes every completed row of this
  // transaction; those are sent together and run in this order.
  const [queue, ...later] = TURN_STARTUP_CHECKPOINTS;
  const queued = candidates.get(startupCheckpointKey(queue));
  if (queued && (await claim(queue, queued))) {
    const sealed = await sealPreLedgerTurnStartupHistory(tx, {
      ...scope,
      queueEvent: { id: queued.id, sequence: queued.sequence },
    });
    if (!sealed) receipts.push(receipt(queue, queued));
  }
  const claims = later.flatMap((checkpoint) => {
    const candidate = candidates.get(startupCheckpointKey(checkpoint));
    return candidate ? [{ checkpoint, candidate, claimed: claim(checkpoint, candidate) }] : [];
  });
  for (const { checkpoint, candidate, claimed } of claims) {
    if (await claimed) receipts.push(receipt(checkpoint, candidate));
  }
  return receipts;
}
