import {
  type ClaudeProviderAccountAuthoritySnapshotV1,
  type McpConnectionAccountBinding,
  type McpPersonalConnectionDelegation,
  SESSION_SYSTEM_UPDATE_WAKE_CLASS,
  type SessionEvent,
  type SessionSystemUpdate,
  type SessionSystemUpdateKind,
  SessionSystemUpdatePayload,
  type SessionSystemUpdateState,
  type SubscriptionPersonalAuthorityV2,
  type SystemUpdateClassification,
  type XaiProviderAccountAuthoritySnapshotV1,
  isChildLifecycleSystemUpdateKind,
  stableJson,
} from "@opengeni/contracts";
import { and, asc, eq, inArray, ne, sql } from "drizzle-orm";
import * as schema from "../schema";
import { sharedPoolSubscriptionAuthoritySnapshotsInTransaction } from "../accepted-subscription-authority";
import {
  type Database,
  withSessionActivityRlsContext,
  withWorkspaceRls,
  readInWorkspace,
} from "../database";
import { sessionQueueIsEmptyInTransaction } from "../empty-session-queue";
import {
  fromPostgresLosslessJson,
  fromPostgresLosslessText,
  withLosslessContentWriteVersion,
} from "../lossless-json";
import { parseAcceptedMcpAccountBindings } from "../mcp-account-bindings";
import { supersedeWaitingScheduledOccurrencesInTransaction } from "../scheduled-tasks/waiting-runs";
import { evaluateSessionControl } from "../session-control/effective-control";
import {
  lockSessionEventWriteRows,
  selectSequencedSessionRows,
} from "../session-control/write-lock";
import { registerInternalUpdateWakeInTransaction } from "../session-control/wakes";
import {
  type SessionGoalAutoResumedByExternalInput,
  autoResumeGoalPausedByCapInTransaction,
} from "../session-goal-pacing";
import { isStopHoldNewIntent, stopHoldSequenceTx } from "../session-input-hold";
import { sessionRealtimeIsActiveInTransaction } from "../session-realtime";
import { copySubscriptionAuthorityCompatInTransaction } from "../subscription-core-acceptance-authority";
import { systemUpdateMayWakeSession } from "../system-update-wake-policy";
import {
  childTerminalResultConsumedByParentReadTx,
  pendingChildResultsConsumedTx,
} from "./child-results";
import { mapEvent } from "./event-rows";
import { sessionInputWaitStateTx } from "./input-wait-state";
import {
  MAX_INTERNAL_UPDATE_BYTES,
  automationNamesForUpdatesInTransaction,
  internalUpdateEventMember,
} from "./system-update-batches";
import { isPassiveCommandNotice } from "./work-peek";

/**
 * This session's pending machine input, less each idle child result its model
 * already received whole: through a completed turn, or through a read by the
 * given exact live attempt, whose completion will supersede it. Such a result
 * would only repeat an answer the caller holds, so it is not input to wait for.
 */
export async function listOutstandingSessionSystemUpdatesForAttempt(
  db: Database,
  workspaceId: string,
  sessionId: string,
  attempt: { turnId: string; attemptId: string },
): Promise<SessionSystemUpdate[]> {
  const pending = await listOutstandingSessionSystemUpdates(db, workspaceId, sessionId);
  if (!pending.some((update) => update.kind === "child_terminal_result")) return pending;
  const consumed = new Set(
    await withWorkspaceRls(
      db,
      workspaceId,
      async (tx) =>
        await pendingChildResultsConsumedTx(tx, {
          workspaceId,
          parentSessionId: sessionId,
          attempt,
        }),
    ),
  );
  return pending.filter((update) => !consumed.has(update.id));
}

type SessionSystemUpdateInputVariant = {
  [Kind in SessionSystemUpdateKind]: {
    kind: Kind;
    payload: Extract<SessionSystemUpdatePayload, { type: Kind }>;
  };
}[SessionSystemUpdateKind];

export type AddSessionSystemUpdateInput = {
  accountId: string;
  workspaceId: string;
  sessionId: string;
  classification: SystemUpdateClassification;
  sourceId: string;
  dedupeKey: string;
  summary: string;
  lineage?: Record<string, unknown>;
  personalConnectionDelegations?: McpPersonalConnectionDelegation[];
  mcpAccountBindings?: McpConnectionAccountBinding[] | null;
  xaiProviderAccountAuthoritySnapshot?: XaiProviderAccountAuthoritySnapshotV1;
  claudeProviderAccountAuthoritySnapshot?: ClaudeProviderAccountAuthoritySnapshotV1;
  scheduledTaskRunId?: string | null;
  /**
   * Codex v2 (M3 PR 3b) frozen by the producer (a child notice's parent turn,
   * a scheduled task, a causal turn). Absent means none; the delivering turn
   * then copies its receiving context or takes the empty value.
   */
  subscriptionAuthority?: SubscriptionPersonalAuthorityV2 | null;
} & SessionSystemUpdateInputVariant;

export type AddSessionSystemUpdateResult<RequireIdleSession extends boolean = boolean> =
  | { added: false; reason: "session_cancelled" }
  | (RequireIdleSession extends true
      ?
          | { added: false; reason: "session_not_idle" }
          | { added: false; reason: "session_waiting_capacity" }
          | { added: false; reason: "session_paused" }
          | { added: false; reason: "workspace_paused" }
      : never)
  | {
      added: boolean;
      reason: "added" | "duplicate";
      update: SessionSystemUpdate;
      shouldWake: boolean;
      workflowWakeRevision: number | null;
      wakeEventId: string;
      temporalWorkflowId: string | null;
      events: SessionEvent[];
    };

export type PrepareSessionSystemUpdateSourceResult = {
  /** Private, bounded, content-free source authority appended before insert. */
  lineage?: Record<string, unknown>;
  /** Source-owned events appended before the pending-update event. */
  events?: SessionEvent[];
};

export async function addSessionSystemUpdate(
  db: Database,
  input: AddSessionSystemUpdateInput,
): Promise<AddSessionSystemUpdateResult<false>> {
  if (input.payload.type !== input.kind) {
    throw new Error(`Internal update payload discriminator must equal kind ${input.kind}`);
  }
  return await addSessionSystemUpdateWithSourceMutation(db, input, async () => undefined);
}

/**
 * Persist one internal update without fabricating a user prompt or queue row.
 * Dedupe and any producer/outbox mutation commit in the same transaction.
 */
export async function addSessionSystemUpdateWithSourceMutation<
  RequireIdleSession extends boolean = false,
>(
  db: Database,
  input: AddSessionSystemUpdateInput,
  mutateSource: (
    tx: Database,
    wakeEventId: string | null,
    updateId: string | null,
    rejectionReason:
      | "session_cancelled"
      | "session_not_idle"
      | "session_waiting_capacity"
      | "session_paused"
      | "workspace_paused"
      | null,
  ) => Promise<void>,
  options: {
    /**
     * Child results come in bursts, and each needs the parent's row. They wait
     * for their turn here, before this transaction holds or asks for anything
     * else, so at most one of them stands in the queue for that row. The
     * parent's own calls and Pause then wait behind one delivery, not behind
     * every child that finished before them. The row still orders all writers;
     * this only decides where deliveries wait for it.
     */
    queueWithOtherDeliveries?: boolean;
    /**
     * Admit only when the already-locked session has no work in progress:
     * idle, or failed (its last turn ended and it accepts new turns).
     */
    requireIdleSession?: RequireIdleSession;
    /**
     * Refuse while a Pause holds the session, whatever its other work:
     * `session_paused` for a Pause of this session or an ancestor,
     * `workspace_paused` for a workspace Pause alone. Input queued behind a
     * Pause could neither run nor settle until someone resumes.
     */
    refusePaused?: RequireIdleSession;
    /**
     * This input is a schedule's newest occurrence: while the chat waits for
     * model or sandbox capacity, the same schedule's older undelivered
     * occurrences are recorded as skipped and withdrawn. `waitEnded`: this
     * transaction just ended that wait by replacing the run that waited.
     */
    replaceWaitingOccurrencesOf?:
      | { taskId: string; runId: string; waitEnded?: boolean }
      | undefined;
    /** Runs under the locked session/source transaction before any update/event insert. */
    prepareSource?: (
      tx: Database,
      sessionId: string,
    ) => Promise<PrepareSessionSystemUpdateSourceResult | void>;
  } = {},
): Promise<AddSessionSystemUpdateResult<RequireIdleSession>> {
  if (Buffer.byteLength(JSON.stringify(input.payload)) > MAX_INTERNAL_UPDATE_BYTES) {
    throw new Error(`Internal update payload exceeds ${MAX_INTERNAL_UPDATE_BYTES} bytes`);
  }
  if (Buffer.byteLength(input.summary) > MAX_INTERNAL_UPDATE_BYTES) {
    throw new Error(`Internal update summary exceeds ${MAX_INTERNAL_UPDATE_BYTES} bytes`);
  }
  return (await withSessionActivityRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) =>
      await scopedDb.transaction(async (tx) => {
        if (options.queueWithOtherDeliveries) {
          await tx.execute(
            sql`select pg_advisory_xact_lock(hashtextextended(${`session-child-deliveries:${input.sessionId}`}, 0))`,
          );
        }
        const locks = await lockSessionEventWriteRows(tx as unknown as Database, {
          workspaceId: input.workspaceId,
          controlLock: "share",
          sessionIds: [input.sessionId],
        });
        let session = locks.sessions[0];
        if (!session) throw new Error(`Session not found: ${input.sessionId}`);
        const temporalWorkflowId = session.temporalWorkflowId;
        const effectiveControl = await evaluateSessionControl(
          tx as unknown as Database,
          input.workspaceId,
          input.sessionId,
          { workspaceControl: locks.control ?? undefined },
        );
        // An archived session is read-only: machine input addressed to it (a
        // late child result, schedule or media completion) is settled exactly
        // like input to a cancelled session instead of being retried forever.
        // That includes a chat archived and waiting to be stored, so nothing
        // starts work in it again.
        if (
          session.status === "cancelled" ||
          session.contentArchiveState !== null ||
          session.archivedAt !== null
        ) {
          await mutateSource(tx as unknown as Database, null, null, "session_cancelled");
          return { added: false, reason: "session_cancelled" } as const;
        }
        const replayExistingUpdate = async (events: SessionEvent[]) => {
          const [existing] = await tx
            .select()
            .from(schema.sessionSystemUpdates)
            .where(
              and(
                eq(schema.sessionSystemUpdates.workspaceId, input.workspaceId),
                eq(schema.sessionSystemUpdates.sessionId, input.sessionId),
                eq(schema.sessionSystemUpdates.dedupeKey, input.dedupeKey),
              ),
            )
            .limit(1);
          if (!existing) return null;
          if (
            stableJson(parseAcceptedMcpAccountBindings(existing.mcpAccountBindings)) !==
            stableJson(parseAcceptedMcpAccountBindings(input.mcpAccountBindings))
          ) {
            throw new Error("System-update replay changed its accepted MCP accounts");
          }
          const [pendingEvent] = await tx
            .select({ id: schema.sessionEvents.id })
            .from(schema.sessionEvents)
            .where(
              and(
                eq(schema.sessionEvents.workspaceId, input.workspaceId),
                eq(schema.sessionEvents.sessionId, input.sessionId),
                eq(schema.sessionEvents.type, "system.update.pending"),
                sql`${schema.sessionEvents.payload} ->> 'updateId' = ${existing.id}`,
              ),
            )
            .limit(1);
          if (!pendingEvent) throw new Error("System-update pending event disappeared");
          await mutateSource(tx as unknown as Database, pendingEvent.id, existing.id, null);
          return {
            added: false,
            reason: "duplicate",
            update: mapSessionSystemUpdate(existing),
            shouldWake: false,
            workflowWakeRevision: null,
            wakeEventId: pendingEvent.id,
            temporalWorkflowId,
            events,
          } as const;
        };

        // A stale queued projection with no accepted work must not suppress
        // every future occurrence. Prove emptiness under the admission lock;
        // never bypass Pause, a parked turn, pending input or physical writers.
        const emptyQueuedProjection =
          options.requireIdleSession &&
          session.status === "queued" &&
          (await sessionQueueIsEmptyInTransaction(
            tx as unknown as Database,
            input.workspaceId,
            input.sessionId,
          ));
        const sessionPaused = effectiveControl.blockers.some(
          (blocker) => blocker.kind === "session",
        );
        if (
          (options.refusePaused && effectiveControl.state !== "active") ||
          (options.requireIdleSession &&
            ((session.status !== "idle" && session.status !== "failed" && !emptyQueuedProjection) ||
              session.activeTurnId !== null ||
              effectiveControl.state !== "active"))
        ) {
          const replayed = await replayExistingUpdate([]);
          if (replayed) {
            return replayed;
          }
          const reason =
            effectiveControl.state === "active"
              ? // A chat parked on a model account (for example a Codex plan
                // out of usage or no longer connected) is told apart, so the
                // schedule can name the fix: pick another model in the chat.
                session.status === "waiting_capacity"
                ? "session_waiting_capacity"
                : "session_not_idle"
              : sessionPaused
                ? "session_paused"
                : "workspace_paused";
          await mutateSource(tx as unknown as Database, null, null, reason);
          return { added: false, reason } as const;
        }
        const prepared = await options.prepareSource?.(tx as unknown as Database, input.sessionId);
        if ((prepared?.events?.length ?? 0) > 0) {
          const [refreshedSession] = await selectSequencedSessionRows(tx, input.workspaceId, [
            input.sessionId,
          ]);
          if (!refreshedSession) throw new Error(`Session not found: ${input.sessionId}`);
          session = refreshedSession;
        }
        const lineage = {
          ...(input.lineage ?? {}),
          ...(prepared?.lineage ?? {}),
        };
        // The parent's own attempt may already have read this exact answer
        // before the child's idle boundary committed it. Such a result stays
        // canonical but arrives consumed: no pending input, no wake.
        const consumedByParentRead =
          input.kind === "child_terminal_result" &&
          input.classification === "success" &&
          (await childTerminalResultConsumedByParentReadTx(tx as unknown as Database, {
            workspaceId: input.workspaceId,
            parentSessionId: input.sessionId,
            payload: input.payload,
          }));

        // Producers without causal authority have no exact human: resolve the
        // organization or workspace pool rather than assuming workspace.
        const sharedUpdatePool =
          input.xaiProviderAccountAuthoritySnapshot === undefined ||
          input.claudeProviderAccountAuthoritySnapshot === undefined
            ? await sharedPoolSubscriptionAuthoritySnapshotsInTransaction(
                tx as unknown as Database,
                input.workspaceId,
              )
            : null;
        const [inserted] = await tx
          .insert(schema.sessionSystemUpdates)
          .values(
            withLosslessContentWriteVersion(
              withLosslessContentWriteVersion(
                {
                  accountId: input.accountId,
                  workspaceId: input.workspaceId,
                  sessionId: input.sessionId,
                  kind: input.kind,
                  classification: input.classification,
                  sourceId: input.sourceId,
                  dedupeKey: input.dedupeKey,
                  summary: input.summary,
                  payload: input.payload,
                  lineage,
                  personalConnectionDelegations: input.personalConnectionDelegations ?? [],
                  mcpAccountBindings: parseAcceptedMcpAccountBindings(input.mcpAccountBindings),
                  xaiProviderAccountAuthoritySnapshot:
                    input.xaiProviderAccountAuthoritySnapshot ?? sharedUpdatePool!.xai,
                  claudeProviderAccountAuthoritySnapshot:
                    input.claudeProviderAccountAuthoritySnapshot ?? sharedUpdatePool!.claude,
                  subscriptionAuthority: input.subscriptionAuthority ?? null,
                  scheduledTaskRunId: input.scheduledTaskRunId ?? null,
                  state: consumedByParentRead ? "superseded" : "pending",
                },
                "summary",
                "summaryCodecVersion",
              ),
              "payload",
              "payloadCodecVersion",
            ),
          )
          .onConflictDoNothing({
            target: [
              schema.sessionSystemUpdates.workspaceId,
              schema.sessionSystemUpdates.sessionId,
              schema.sessionSystemUpdates.dedupeKey,
            ],
          })
          .returning();
        if (!inserted) {
          const replayed = await replayExistingUpdate(prepared?.events ?? []);
          if (!replayed) throw new Error("System-update dedupe row disappeared");
          return replayed;
        }
        await copySubscriptionAuthorityCompatInTransaction(tx as unknown as Database, [
          { kind: "session_system_update", workspaceId: input.workspaceId, id: inserted.id },
        ]);

        const now = new Date();
        const eventPreview = internalUpdateEventMember(
          inserted,
          await automationNamesForUpdatesInTransaction(
            tx as unknown as Database,
            input.workspaceId,
            [inserted],
          ),
        );
        const [event] = await tx
          .insert(schema.sessionEvents)
          .values(
            withLosslessContentWriteVersion(
              {
                accountId: session.accountId,
                workspaceId: input.workspaceId,
                sessionId: input.sessionId,
                sequence: session.lastSequence + 1,
                type: "system.update.pending",
                payload: {
                  updateId: eventPreview.id,
                  kind: eventPreview.kind,
                  classification: eventPreview.classification,
                  sourceId: eventPreview.sourceId,
                  sourceIdTruncated: eventPreview.sourceIdTruncated,
                  summary: eventPreview.summary,
                  summaryTruncated: eventPreview.summaryTruncated,
                },
                occurredAt: now,
              },
              "payload",
              "payloadCodecVersion",
            ),
          )
          .returning();
        if (!event) throw new Error("Failed to create system-update pending event");
        await mutateSource(tx as unknown as Database, event.id, inserted.id, null);
        // Producer-side supersession of this child's now-stale pending notices
        // on the parent: a newer child_progress replaces an older one, and a
        // resolution supersedes the child_requires_action of the same exact
        // (child, turn, generation) because one accepted response advances that
        // blocked boundary (a re-freeze is a new generation and a new notice).
        const supersededUpdateIds = options.replaceWaitingOccurrencesOf
          ? await replaceWaitingScheduledOccurrences(tx as unknown as Database, {
              workspaceId: input.workspaceId,
              sessionId: input.sessionId,
              taskId: options.replaceWaitingOccurrencesOf.taskId,
              newerRunId: options.replaceWaitingOccurrencesOf.runId,
              waitEnded: options.replaceWaitingOccurrencesOf.waitEnded === true,
            })
          : await supersedeStaleChildLifecycleNoticesInTransaction(tx as unknown as Database, {
              workspaceId: input.workspaceId,
              sessionId: input.sessionId,
              inserted,
            });
        const [supersededEvent] =
          supersededUpdateIds.length > 0
            ? await tx
                .insert(schema.sessionEvents)
                .values(
                  withLosslessContentWriteVersion(
                    {
                      accountId: session.accountId,
                      workspaceId: input.workspaceId,
                      sessionId: input.sessionId,
                      sequence: session.lastSequence + 2,
                      type: "system.update.cancelled",
                      payload: {
                        updateIds: supersededUpdateIds,
                        count: supersededUpdateIds.length,
                        reason: options.replaceWaitingOccurrencesOf
                          ? "superseded_by_newer_occurrence"
                          : childLifecycleSupersessionReason(input.kind),
                        supersededByUpdateId: inserted.id,
                      },
                      occurredAt: now,
                    },
                    "payload",
                    "payloadCodecVersion",
                  ),
                )
                .returning()
            : [];
        if (supersededUpdateIds.length > 0 && !supersededEvent) {
          throw new Error("Failed to append system-update supersession event");
        }
        const [consumedEvent] = consumedByParentRead
          ? await tx
              .insert(schema.sessionEvents)
              .values(
                withLosslessContentWriteVersion(
                  {
                    accountId: session.accountId,
                    workspaceId: input.workspaceId,
                    sessionId: input.sessionId,
                    sequence: session.lastSequence + 2 + (supersededEvent ? 1 : 0),
                    type: "system.update.cancelled",
                    payload: {
                      updateIds: [inserted.id],
                      count: 1,
                      reason: "consumed_by_parent_read",
                    },
                    occurredAt: now,
                  },
                  "payload",
                  "payloadCodecVersion",
                ),
              )
              .returning()
          : [];
        if (consumedByParentRead && !consumedEvent) {
          throw new Error("Failed to append consumed child result event");
        }
        const supersessionSequences = (supersededEvent ? 1 : 0) + (consumedEvent ? 1 : 0);
        const realtimeActive = await sessionRealtimeIsActiveInTransaction(
          tx as unknown as Database,
          input.workspaceId,
          input.sessionId,
        );
        // Wake class: only an `immediate` kind may register a workflow wake or
        // resume a cap-paused goal in this commit; a `deferred` kind is a
        // durable pending row that the next claim delivers coalesced.
        const wakeClass = SESSION_SYSTEM_UPDATE_WAKE_CLASS[input.kind];
        const childLifecycleKind = isChildLifecycleSystemUpdateKind(input.kind);
        const waitHeld =
          (input.kind === "background_command_result" || childLifecycleKind) &&
          (await sessionInputWaitStateTx(tx, input.workspaceId, input.sessionId, session))
            .disposition === "held";
        const commandMayWake = input.kind !== "background_command_result" || waitHeld;
        // Every immediate kind except the goal's own synthesized continuation
        // is external input for the goal. A child notice may not revive an
        // already-failed parent (settled authority); every other kind already
        // wakes one. A deferred notice never resumes a goal by itself: a goal
        // resumed without a workflow wake would strand its obligation.
        const externalGoalInput =
          !consumedByParentRead &&
          wakeClass === "immediate" &&
          commandMayWake &&
          input.kind !== "goal_continuation" &&
          (!childLifecycleKind || session.status !== "failed");
        let goalStatus: string | null = null;
        let autoResumed: SessionGoalAutoResumedByExternalInput | null = null;
        if (externalGoalInput) {
          // Session row first, then the goal row FOR UPDATE: the goal tools'
          // order. A `max_auto_continuations` pause is pacing, not intent, so
          // this new input resumes it in the same commit as the input itself
          // and the goal counts as active for the wake decision below. Any
          // other pause reason is left alone.
          autoResumed = await autoResumeGoalPausedByCapInTransaction(tx as unknown as Database, {
            workspaceId: input.workspaceId,
            sessionId: input.sessionId,
            cause: { kind: input.kind, updateId: inserted.id },
            now,
          });
          if (autoResumed) {
            goalStatus = autoResumed.goal.status;
          } else {
            const [goal] = await tx
              .select({ status: schema.sessionGoals.status })
              .from(schema.sessionGoals)
              .where(
                and(
                  eq(schema.sessionGoals.workspaceId, input.workspaceId),
                  eq(schema.sessionGoals.sessionId, input.sessionId),
                ),
              )
              .for("update")
              .limit(1);
            goalStatus = goal?.status ?? null;
          }
        }
        const [resumedEvent] = autoResumed
          ? await tx
              .insert(schema.sessionEvents)
              .values(
                withLosslessContentWriteVersion(
                  {
                    accountId: session.accountId,
                    workspaceId: input.workspaceId,
                    sessionId: input.sessionId,
                    sequence: session.lastSequence + 2 + supersessionSequences,
                    type: "goal.resumed",
                    payload: autoResumed.payload,
                    occurredAt: now,
                  },
                  "payload",
                  "payloadCodecVersion",
                ),
              )
              .returning()
          : [];
        if (autoResumed && !resumedEvent) {
          throw new Error("Failed to append goal.resumed event");
        }
        // Whether this input may wake the session by itself: one rule, shared
        // with the session-work reconciler so a held input stays held. After
        // a person's Stop only new intent may start a turn (`sessionInputHoldTx`);
        // this input is newer than the Stop, so its kind decides.
        const inputMayWake =
          systemUpdateMayWakeSession({
            kind: input.kind,
            passive: isPassiveCommandNotice({
              kind: input.kind,
              payload: input.payload as unknown as Record<string, unknown>,
            }),
            waitHeld,
            goalStatus,
            sessionFailed: session.status === "failed",
          }) &&
          (isStopHoldNewIntent(input) ||
            (await stopHoldSequenceTx(
              tx as unknown as Database,
              input.workspaceId,
              input.sessionId,
            )) === null);
        const shouldWake =
          !consumedByParentRead &&
          inputMayWake &&
          !session.admissionBlock &&
          !realtimeActive &&
          session.activeTurnId === null &&
          effectiveControl.state === "active";
        const wake = shouldWake
          ? await registerInternalUpdateWakeInTransaction(tx as unknown as Database, {
              accountId: session.accountId,
              workspaceId: input.workspaceId,
              sessionId: session.id,
              temporalWorkflowId: session.temporalWorkflowId ?? `session-${session.id}`,
            })
          : null;
        // An idle-gated admission consumes that boundary even when control or
        // realtime ownership withholds the workflow wake. Persisting `queued`
        // reserves the accepted work so a later distinct skip occurrence
        // cannot cross the same idle boundary while this update is pending.
        const shouldQueue =
          !session.admissionBlock && (shouldWake || options.requireIdleSession === true);
        await tx
          .update(schema.sessions)
          .set({
            ...(shouldQueue ? { status: "queued" as const } : {}),
            updatedAt: now,
          })
          .where(eq(schema.sessions.id, session.id));
        return {
          added: true,
          reason: "added",
          update: mapSessionSystemUpdate(inserted),
          shouldWake: wake !== null,
          workflowWakeRevision: wake?.wakeRevision ?? null,
          wakeEventId: event.id,
          temporalWorkflowId: session.temporalWorkflowId,
          events: [
            ...(prepared?.events ?? []),
            mapEvent(event),
            ...(supersededEvent ? [mapEvent(supersededEvent)] : []),
            ...(consumedEvent ? [mapEvent(consumedEvent)] : []),
            ...(resumedEvent ? [mapEvent(resumedEvent)] : []),
          ],
        };
      }),
  )) as AddSessionSystemUpdateResult<RequireIdleSession>;
}

/** Best effort: when it fails, the older occurrences keep waiting beside the new one. */
async function replaceWaitingScheduledOccurrences(
  tx: Database,
  input: Parameters<typeof supersedeWaitingScheduledOccurrencesInTransaction>[1],
): Promise<string[]> {
  try {
    return await tx.transaction(
      async (savepoint) =>
        await supersedeWaitingScheduledOccurrencesInTransaction(
          savepoint as unknown as Database,
          input,
        ),
    );
  } catch (error) {
    console.warn("replacing a schedule's waiting occurrences failed; they keep waiting", {
      ...input,
      error: error instanceof Error ? error.message : String(error),
    });
    return [];
  }
}

/**
 * Mark this child's now-stale pending notices on the parent `superseded` and
 * return their ids. Rules (producer-side, under the parent session lock):
 * a newer `child_progress` from the same child supersedes every older pending
 * one; a `child_requires_action_resolved` supersedes the pending
 * `child_requires_action` of the same exact (child, turn, generation), because
 * one accepted response advances that blocked boundary and a later re-freeze
 * is a new generation with a new notice. Any other kind supersedes nothing.
 */
async function supersedeStaleChildLifecycleNoticesInTransaction(
  tx: Database,
  input: {
    workspaceId: string;
    sessionId: string;
    inserted: Pick<
      typeof schema.sessionSystemUpdates.$inferSelect,
      "id" | "kind" | "sourceId" | "payload" | "payloadCodecVersion"
    >;
  },
): Promise<string[]> {
  if (input.inserted.kind === "child_progress") {
    const rows = await tx
      .update(schema.sessionSystemUpdates)
      .set({ state: "superseded" })
      .where(
        and(
          eq(schema.sessionSystemUpdates.workspaceId, input.workspaceId),
          eq(schema.sessionSystemUpdates.sessionId, input.sessionId),
          eq(schema.sessionSystemUpdates.kind, "child_progress"),
          eq(schema.sessionSystemUpdates.sourceId, input.inserted.sourceId),
          eq(schema.sessionSystemUpdates.state, "pending"),
          ne(schema.sessionSystemUpdates.id, input.inserted.id),
        ),
      )
      .returning({ id: schema.sessionSystemUpdates.id });
    return rows.map((row) => row.id).sort();
  }
  if (input.inserted.kind === "child_requires_action_resolved") {
    const payload = SessionSystemUpdatePayload.parse(
      fromPostgresLosslessJson(input.inserted.payload, input.inserted.payloadCodecVersion),
    );
    if (payload.type !== "child_requires_action_resolved") return [];
    const rows = await tx
      .update(schema.sessionSystemUpdates)
      .set({ state: "superseded" })
      .where(
        and(
          eq(schema.sessionSystemUpdates.workspaceId, input.workspaceId),
          eq(schema.sessionSystemUpdates.sessionId, input.sessionId),
          eq(schema.sessionSystemUpdates.kind, "child_requires_action"),
          eq(schema.sessionSystemUpdates.sourceId, input.inserted.sourceId),
          eq(schema.sessionSystemUpdates.state, "pending"),
          sql`${schema.sessionSystemUpdates.payload} ->> 'childTurnId' = ${payload.childTurnId}`,
          sql`${schema.sessionSystemUpdates.payload} ->> 'childTurnGeneration' = ${String(payload.childTurnGeneration)}`,
          // An answer doesn't help a child that can't start (isChildAdmissionBlockedNotice).
          sql`(jsonb_array_length(${schema.sessionSystemUpdates.payload} -> 'requests') > 0
            or ${schema.sessionSystemUpdates.payload} ->> 'truncated' = 'true')`,
        ),
      )
      .returning({ id: schema.sessionSystemUpdates.id });
    return rows.map((row) => row.id).sort();
  }
  if (input.inserted.kind === "child_terminal_result") {
    // The child reached a terminal boundary: its still-pending progress and
    // capacity-wait notices describe a state that no longer exists. A pending
    // child_requires_action is deliberately NOT superseded here: terminal
    // delivery is unordered against notice creation (a stale idle result
    // delivered late by the reaper may land after the child got a new prompt
    // and froze again), and every terminal path already emits its own exact
    // (child, turn, generation) resolution, which is the ordered supersession.
    // (A pending resolution stays: it is already informational.)
    const rows = await tx
      .update(schema.sessionSystemUpdates)
      .set({ state: "superseded" })
      .where(
        and(
          eq(schema.sessionSystemUpdates.workspaceId, input.workspaceId),
          eq(schema.sessionSystemUpdates.sessionId, input.sessionId),
          inArray(schema.sessionSystemUpdates.kind, ["child_progress", "child_waiting_capacity"]),
          eq(schema.sessionSystemUpdates.sourceId, input.inserted.sourceId),
          eq(schema.sessionSystemUpdates.state, "pending"),
        ),
      )
      .returning({ id: schema.sessionSystemUpdates.id });
    return rows.map((row) => row.id).sort();
  }
  return [];
}

function childLifecycleSupersessionReason(
  kind: string,
): "superseded_by_newer_progress" | "superseded_by_resolution" | "superseded_by_terminal" {
  if (kind === "child_progress") return "superseded_by_newer_progress";
  if (kind === "child_terminal_result") return "superseded_by_terminal";
  return "superseded_by_resolution";
}

/**
 * One durable machine input by id, under the ordinary workspace RLS scope.
 * The row outlives delivery, so a late bounded projection of an already
 * announced `system.update.pending` event (Slack notification delivery)
 * resolves the exact typed notice instead of re-deriving it from the
 * lossy event preview. Read-only: it never mutates or consumes the update.
 */
export async function getSessionSystemUpdateById(
  db: Database,
  workspaceId: string,
  sessionId: string,
  updateId: string,
): Promise<SessionSystemUpdate | null> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select()
      .from(schema.sessionSystemUpdates)
      .where(
        and(
          eq(schema.sessionSystemUpdates.workspaceId, workspaceId),
          eq(schema.sessionSystemUpdates.sessionId, sessionId),
          eq(schema.sessionSystemUpdates.id, updateId),
        ),
      )
      .limit(1);
    return row ? mapSessionSystemUpdate(row) : null;
  });
}

/**
 * Whether the parent already holds a `child_requires_action_resolved` notice
 * for one exact blocked boundary. Read-only, under the ordinary workspace RLS
 * scope, and answered entirely from the PARENT's own rows: the child session is
 * never read.
 *
 * A resolution supersedes a still-pending `child_requires_action` in the same
 * commit, but a notice already claimed into a parent turn is `delivered` and
 * keeps that state forever. A late reader (Slack delivery running behind a
 * widened retry window) therefore cannot decide staleness from `state` alone.
 * One accepted response advances that exact (child, turn, generation) boundary
 * - a re-freeze is a new generation and a new notice - so the presence of the
 * resolution row in any state is the durable "no longer blocked" fact.
 */
export async function childRequiresActionResolutionExists(
  db: Database,
  workspaceId: string,
  sessionId: string,
  boundary: {
    childSessionId: string;
    childTurnId: string;
    childTurnGeneration: number;
  },
): Promise<boolean> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select({ id: schema.sessionSystemUpdates.id })
      .from(schema.sessionSystemUpdates)
      .where(
        and(
          eq(schema.sessionSystemUpdates.workspaceId, workspaceId),
          eq(schema.sessionSystemUpdates.sessionId, sessionId),
          eq(schema.sessionSystemUpdates.kind, "child_requires_action_resolved"),
          eq(schema.sessionSystemUpdates.sourceId, boundary.childSessionId),
          sql`${schema.sessionSystemUpdates.payload} ->> 'childTurnId' = ${boundary.childTurnId}`,
          sql`${schema.sessionSystemUpdates.payload} ->> 'childTurnGeneration' = ${String(
            boundary.childTurnGeneration,
          )}`,
        ),
      )
      .limit(1);
    return row !== undefined;
  });
}

export async function listOutstandingSessionSystemUpdates(
  db: Database,
  workspaceId: string,
  sessionId: string,
): Promise<SessionSystemUpdate[]> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const rows = await scopedDb
      .select()
      .from(schema.sessionSystemUpdates)
      .where(
        and(
          eq(schema.sessionSystemUpdates.workspaceId, workspaceId),
          eq(schema.sessionSystemUpdates.sessionId, sessionId),
          eq(schema.sessionSystemUpdates.state, "pending"),
        ),
      )
      .orderBy(asc(schema.sessionSystemUpdates.createdAt), asc(schema.sessionSystemUpdates.id));
    return rows.map(mapSessionSystemUpdate);
  });
}

/** Internal updates atomically attached when this inference was claimed. */
export async function listSessionSystemUpdatesForTurn(
  db: Database,
  workspaceId: string,
  sessionId: string,
  turnId: string,
): Promise<SessionSystemUpdate[]> {
  return await readInWorkspace(db, workspaceId, async (scopedDb) => {
    const rows = await scopedDb
      .select()
      .from(schema.sessionSystemUpdates)
      .where(
        and(
          eq(schema.sessionSystemUpdates.workspaceId, workspaceId),
          eq(schema.sessionSystemUpdates.sessionId, sessionId),
          eq(schema.sessionSystemUpdates.deliveredTurnId, turnId),
          eq(schema.sessionSystemUpdates.state, "delivered"),
        ),
      )
      .orderBy(
        // A Steer is the authoritative replacement direction even when its
        // transaction started before, but committed after, a concurrently
        // materialized goal continuation. Keep all coalesced work in one
        // metered inference, but render the winning Steer last so transaction
        // timestamps cannot let an older goal prompt override it.
        sql`case when ${schema.sessionSystemUpdates.kind} = 'agent_steer_instruction' then 1 else 0 end`,
        asc(schema.sessionSystemUpdates.createdAt),
        asc(schema.sessionSystemUpdates.id),
      );
    return rows.map(mapSessionSystemUpdate);
  });
}

export function mapSessionSystemUpdate(
  row: typeof schema.sessionSystemUpdates.$inferSelect,
): SessionSystemUpdate {
  return {
    id: row.id,
    sessionId: row.sessionId,
    kind: row.kind as SessionSystemUpdateKind,
    classification: row.classification as SystemUpdateClassification,
    sourceId: row.sourceId,
    dedupeKey: row.dedupeKey,
    summary: fromPostgresLosslessText(row.summary, row.summaryCodecVersion),
    payload: SessionSystemUpdatePayload.parse(
      fromPostgresLosslessJson(row.payload, row.payloadCodecVersion),
    ),
    lineage: row.lineage,
    state: row.state as SessionSystemUpdateState,
    deliveredTurnId: row.deliveredTurnId,
    deliveredHistoryItemId: row.deliveredHistoryItemId,
    deliveredAt: row.deliveredAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}
