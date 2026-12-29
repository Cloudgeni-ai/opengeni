import {
  AUTOMATIC_SESSION_TITLE_FALLBACK,
  type BillingOrigin,
  MESSAGE_TIME_ZONE_METADATA_KEY,
  OPENING_TOOLS_METADATA_KEY,
  PersonalResourceAttachmentSummary,
  type ReasoningEffort,
  type SessionEvent,
  type SessionGoalCreatedBy,
  type SessionGoalMutationPolicy,
  type SessionGoalReportRequirement,
  type SessionStatus,
  type SessionTurn,
  type SessionTurnSurface,
  type SubscriptionPersonalAuthorityV2,
  type TurnExecutionPolicyV1,
  metadataWithTurnExecutionPolicyV1,
  normalizeAutomaticSessionTitle,
  normalizeMessageTimeZone,
  openingToolsFromTurnMetadata,
} from "@opengeni/contracts";
import { and, asc, eq, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, setSubjectRlsContext, withSessionActivityRlsContext } from "../database";
import { inheritExternalLinkTurnAuthority } from "../external-link-work";
import { fromPostgresLosslessText, withLosslessContentWriteVersion } from "../lossless-json";
import {
  parseAcceptedMcpAccountBindings,
  parseConnectionAccountIntent,
} from "../mcp-account-bindings";
import {
  type NewSessionDraftSnapshot,
  rememberNewSessionSelectionInTransaction,
  seedNewSessionDraftInTransaction,
} from "../new-session-drafts";
import { evaluateSessionControl } from "../session-control/effective-control";
import { lockSessionEventWriteRows } from "../session-control/write-lock";
import { appendGoalReportRequirements } from "../session-goal-reports";
import { insertSessionTurn } from "../session-turn-creation";
import { mapSessionTurn, parsedPersonalConnectionDelegations } from "../session-turn-mapping";
import {
  coreSubscriptionAuthorityV2ForAcceptanceInTransaction,
  subscriptionAuthorityV2ForChildSession,
  subscriptionAuthorityV2OrEmpty,
} from "../subscription-core-acceptance-authority";
import {
  type FrozenTurnInitiator,
  goalMetadataForCaller,
  initiatorFromStorage,
  sentWithLimitedCredentialContext,
} from "../turn-initiator";
import { acceptTurnPersonalResourceAttachmentInTransaction } from "../user-resource-authority";
import { onlyMeMeetingSummaryOwner } from "./creation";
import { mapEvent } from "./event-rows";
import { normalizeAndAssertSessionGoalRootConstraints } from "./goal-snapshots";
import { enqueueSessionWorkflowWakeInTransaction } from "./workflow-wakes";

export type InitializeSessionStartInput = {
  accountId: string;
  workspaceId: string;
  sessionId: string;
  clientEventId?: string;
  reasoningEffortFallback: ReasoningEffort;
  /** Trusted create-session policy. Omitted only by legacy low-level callers. */
  turnExecutionPolicy?: TurnExecutionPolicyV1;
  /** Content-free product surface the create request entered through. */
  surface?: SessionTurnSurface | null;
  /** Funding origin frozen on the initial turn; null inherits the parent's. */
  billingOrigin?: BillingOrigin | null;
  /**
   * Normalized IANA zone of the person sending the initial message, frozen in
   * the initial turn's metadata.
   */
  initialTimeZone?: string;
  /**
   * Tools the opening context is for, already narrowed to the session's own
   * selection, frozen in the initial turn's metadata. That turn's first model
   * step loads them as a search by name would.
   */
  initialOpeningTools?: readonly string[];
  /**
   * Picked connector accounts the first message runs without because they
   * stopped working, recorded on the initial turn like any other turn's gaps.
   */
  initialConnectionAccountGaps?: ReadonlyArray<{
    serverId: string;
    connectionId: string | null;
    reason: string;
  }>;
  /**
   * Codex v2 (M3 PR 3b) frozen by a trusted producer for the first turn: a
   * scheduled firing passes its task's value, which is copied, never
   * recomputed. Omitted by every other caller (the acceptance rule applies).
   */
  initialSubscriptionAuthority?: SubscriptionPersonalAuthorityV2 | null;
  createdEventPayload: Record<string, unknown>;
  /** Trusted backend-only capture for a newly inserted initial turn. Runs under
   * the canonical activity transaction; failure rolls back events and turn.
   * Never invoked on replay or deferred starts; not caller JSON authority. */
  captureInitialTurnAuthority?: (tx: Database, turnId: string) => Promise<void>;
  /** Sensitive-safe semantic title supplied by the trusted agent-child create
   * path. It is committed with the initial timeline, never as a bare row edit. */
  initialAutomaticTitle?: string | null;
  goal?: {
    text: string;
    successCriteria?: string | null;
    rootConstraints?: string[];
    reportRequirements?: SessionGoalReportRequirement[];
    maxAutoContinuations?: number | null;
    mutationPolicy?: SessionGoalMutationPolicy;
    createdBy?: SessionGoalCreatedBy;
    /** The goal comes from work started with a limited credential. */
    limitedCredential?: boolean;
  } | null;
  consumeNewSessionDraft?: {
    subjectId: string;
    expectedRevision: number;
    expectedSnapshot?: NewSessionDraftSnapshot;
    acceptedSelection?: {
      channelId: string | null;
      targetSandboxId: string | null;
      workingDir: string | null;
    };
  } | null;
  /** Successful create that preserves, rather than consumes, the draft. */
  rememberNewSessionSelection?: {
    subjectId: string;
    acceptedSelection: {
      channelId: string | null;
      targetSandboxId: string | null;
      workingDir: string | null;
    };
  } | null;
  /** Persist session.created only; realtime will supply the first human turn. */
  deferInitialTurn?: boolean;
  /** Public status persisted with a deferred session start. Defaults to idle. */
  deferredStatus?: Extract<SessionStatus, "idle" | "queued">;
};

export type InitializeSessionStartResult = {
  events: SessionEvent[];
  turn: SessionTurn | null;
  temporalWorkflowId: string;
  workflowWakeRevision: number | null;
  /** True when this call installed/repaired start state or committed a new wake revision. */
  changed: boolean;
};

/** Trusted per-message facts the create request froze for the initial turn. */
function initialTurnMetadata(
  input: Pick<
    InitializeSessionStartInput,
    "initialTimeZone" | "initialOpeningTools" | "initialConnectionAccountGaps"
  >,
): Record<string, unknown> {
  const timeZone = normalizeMessageTimeZone(input.initialTimeZone);
  const openingTools = openingToolsFromTurnMetadata({
    [OPENING_TOOLS_METADATA_KEY]: input.initialOpeningTools,
  });
  return {
    ...(timeZone ? { [MESSAGE_TIME_ZONE_METADATA_KEY]: timeZone } : {}),
    ...(openingTools.length ? { [OPENING_TOOLS_METADATA_KEY]: openingTools } : {}),
    ...(input.initialConnectionAccountGaps?.length
      ? { connectionAccountGaps: input.initialConnectionAccountGaps.slice(0, 32) }
      : {}),
  };
}

/**
 * Install a newly created session's complete first runnable unit atomically.
 * The canonical user event, optional goal, queued turn, public status, and
 * workflow wake revision either all commit or all roll back. Retrying the same
 * create repairs any pre-transaction partial state and emits only missing
 * records; it never creates a second initial turn.
 */
export async function initializeSessionStartAtomically(
  db: Database,
  input: InitializeSessionStartInput,
): Promise<InitializeSessionStartResult> {
  if (input.deferInitialTurn && input.captureInitialTurnAuthority)
    throw new Error("Deferred session starts cannot capture initial turn authority");
  return await withSessionActivityRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) =>
      await scopedDb.transaction(async (tx) => {
        const locks = await lockSessionEventWriteRows(tx as unknown as Database, {
          workspaceId: input.workspaceId,
          controlLock: "share",
          sessionIds: [input.sessionId],
        });
        const session = locks.sessions[0];
        if (!locks.workspace || !session) throw new Error(`Session not found: ${input.sessionId}`);
        const canonicalInitialMessage = fromPostgresLosslessText(
          session.initialMessage,
          session.initialMessageCodecVersion,
        );
        const creatorContext = session.createdByContext ?? {};
        const creator: FrozenTurnInitiator = {
          initiator: initiatorFromStorage(
            session.createdByKind,
            session.createdBySubjectId,
            creatorContext,
          ),
          context: creatorContext,
        };
        const effectiveControl = await evaluateSessionControl(
          tx as unknown as Database,
          input.workspaceId,
          input.sessionId,
          { workspaceControl: locks.control ?? undefined },
        );

        const temporalWorkflowId = session.temporalWorkflowId ?? `session-${session.id}`;
        if (session.status === "cancelled") {
          return {
            events: [],
            turn: null,
            temporalWorkflowId,
            workflowWakeRevision: null,
            changed: false,
          };
        }

        const normalizedInitialAutomaticTitle =
          typeof input.initialAutomaticTitle === "string"
            ? normalizeAutomaticSessionTitle(input.initialAutomaticTitle)
            : null;
        let appliedInitialAutomaticTitle: string | null = null;
        if (
          normalizedInitialAutomaticTitle &&
          normalizedInitialAutomaticTitle !== AUTOMATIC_SESSION_TITLE_FALLBACK &&
          session.title === AUTOMATIC_SESSION_TITLE_FALLBACK &&
          session.titleSource === "agent"
        ) {
          await tx.execute(
            sql`select pg_catalog.set_config('opengeni.automatic_session_title_v1_candidate', ${normalizedInitialAutomaticTitle}, true)`,
          );
          const [updatedTitle] = await tx
            .update(schema.sessions)
            .set({
              title: normalizedInitialAutomaticTitle,
              titleSource: "agent",
              updatedAt: new Date(),
            })
            .where(
              and(
                eq(schema.sessions.workspaceId, input.workspaceId),
                eq(schema.sessions.id, session.id),
                eq(schema.sessions.title, AUTOMATIC_SESSION_TITLE_FALLBACK),
                eq(schema.sessions.titleSource, "agent"),
              ),
            )
            .returning({ title: schema.sessions.title });
          appliedInitialAutomaticTitle = updatedTitle?.title ?? null;
        }

        let insertedGoal = false;
        let [goal] = await tx
          .select()
          .from(schema.sessionGoals)
          .where(
            and(
              eq(schema.sessionGoals.workspaceId, input.workspaceId),
              eq(schema.sessionGoals.sessionId, session.id),
            ),
          )
          .for("update")
          .limit(1);
        if (!goal && input.goal) {
          const rootConstraints = normalizeAndAssertSessionGoalRootConstraints(
            input.goal.rootConstraints ?? [],
          );
          [goal] = await tx
            .insert(schema.sessionGoals)
            .values({
              accountId: session.accountId,
              workspaceId: input.workspaceId,
              sessionId: session.id,
              text: input.goal.text,
              successCriteria: input.goal.successCriteria ?? null,
              rootConstraints,
              metadata: goalMetadataForCaller(
                appendGoalReportRequirements({}, input.goal.reportRequirements),
                input.goal.limitedCredential === true ||
                  sentWithLimitedCredentialContext(creatorContext),
              ),
              maxAutoContinuations: input.goal.maxAutoContinuations ?? null,
              mutationPolicy: input.goal.mutationPolicy ?? "preserve_intent",
              createdBy: input.goal.createdBy ?? "api",
            })
            .returning();
          if (!goal) throw new Error("Failed to create initial session goal");
          insertedGoal = true;
        }

        if (input.deferInitialTurn) {
          const deferredStatus = input.deferredStatus ?? "idle";
          const [existingCreatedEvent] = await tx
            .select({ id: schema.sessionEvents.id })
            .from(schema.sessionEvents)
            .where(
              and(
                eq(schema.sessionEvents.workspaceId, input.workspaceId),
                eq(schema.sessionEvents.sessionId, session.id),
                eq(schema.sessionEvents.type, "session.created"),
              ),
            )
            .limit(1);
          let sequence = session.lastSequence;
          let initializedNow = false;
          let insertedEvents: Array<typeof schema.sessionEvents.$inferSelect> = [];
          if (!existingCreatedEvent) {
            insertedEvents = await tx
              .insert(schema.sessionEvents)
              .values(
                withLosslessContentWriteVersion(
                  [
                    {
                      accountId: session.accountId,
                      workspaceId: input.workspaceId,
                      sessionId: session.id,
                      sequence: ++sequence,
                      type: "session.created",
                      payload: {
                        ...input.createdEventPayload,
                        status: deferredStatus,
                        createdBy: creator.initiator,
                        ...(session.resources.length ? { resources: session.resources } : {}),
                      },
                    },
                    ...(appliedInitialAutomaticTitle
                      ? [
                          {
                            accountId: session.accountId,
                            workspaceId: input.workspaceId,
                            sessionId: session.id,
                            sequence: ++sequence,
                            type: "session.title_set" as const,
                            payload: {
                              title: appliedInitialAutomaticTitle,
                              source: "agent",
                            },
                          },
                        ]
                      : []),
                    ...(goal
                      ? [
                          {
                            accountId: session.accountId,
                            workspaceId: input.workspaceId,
                            sessionId: session.id,
                            sequence: ++sequence,
                            type: "goal.set" as const,
                            payload: {
                              goalId: goal.id,
                              text: goal.text,
                              ...(goal.successCriteria
                                ? { successCriteria: goal.successCriteria }
                                : {}),
                              rootConstraints: goal.rootConstraints,
                              version: goal.version,
                              objectiveRevision: goal.objectiveRevision,
                              mutationPolicy: goal.mutationPolicy,
                              actor: input.goal?.createdBy ?? "api",
                              replaced: false,
                            },
                          },
                        ]
                      : []),
                  ],
                  "payload",
                  "payloadCodecVersion",
                ),
              )
              .returning();
            initializedNow = true;
          } else if (appliedInitialAutomaticTitle) {
            const [titleEvent] = await tx
              .insert(schema.sessionEvents)
              .values(
                withLosslessContentWriteVersion(
                  {
                    accountId: session.accountId,
                    workspaceId: input.workspaceId,
                    sessionId: session.id,
                    sequence: ++sequence,
                    type: "session.title_set",
                    payload: {
                      title: appliedInitialAutomaticTitle,
                      source: "agent",
                    },
                  },
                  "payload",
                  "payloadCodecVersion",
                ),
              )
              .returning();
            if (!titleEvent) throw new Error("Failed to append initial session title event");
            insertedEvents.push(titleEvent);
          }
          const deferredStatusNeedsRepair = initializedNow && session.status !== deferredStatus;
          const sessionNeedsRepair =
            session.temporalWorkflowId !== temporalWorkflowId ||
            session.lastSequence !== sequence ||
            deferredStatusNeedsRepair;
          if (sessionNeedsRepair) {
            await tx
              .update(schema.sessions)
              .set({
                temporalWorkflowId,
                ...(deferredStatusNeedsRepair ? { status: deferredStatus } : {}),
                updatedAt: new Date(),
              })
              .where(
                and(
                  eq(schema.sessions.workspaceId, input.workspaceId),
                  eq(schema.sessions.id, session.id),
                ),
              );
          }
          if (initializedNow && input.consumeNewSessionDraft) {
            await setSubjectRlsContext(
              tx as unknown as Database,
              input.consumeNewSessionDraft.subjectId,
            );
            await seedNewSessionDraftInTransaction(tx as unknown as Database, {
              workspaceId: input.workspaceId,
              subjectId: input.consumeNewSessionDraft.subjectId,
              expectedRevision: input.consumeNewSessionDraft.expectedRevision,
              ...(input.consumeNewSessionDraft.expectedSnapshot
                ? {
                    expectedSnapshot: input.consumeNewSessionDraft.expectedSnapshot,
                  }
                : {}),
              ...(input.consumeNewSessionDraft.acceptedSelection
                ? {
                    acceptedSelection: input.consumeNewSessionDraft.acceptedSelection,
                  }
                : {}),
            });
          } else if (initializedNow && input.rememberNewSessionSelection) {
            await setSubjectRlsContext(
              tx as unknown as Database,
              input.rememberNewSessionSelection.subjectId,
            );
            await rememberNewSessionSelectionInTransaction(tx as unknown as Database, {
              workspaceId: input.workspaceId,
              subjectId: input.rememberNewSessionSelection.subjectId,
              acceptedSelection: input.rememberNewSessionSelection.acceptedSelection,
            });
          }
          return {
            events: insertedEvents.map(mapEvent),
            turn: null,
            temporalWorkflowId,
            workflowWakeRevision: null,
            changed: insertedGoal || insertedEvents.length > 0 || sessionNeedsRepair,
          };
        }

        const existingUserEvents = await tx
          .select()
          .from(schema.sessionEvents)
          .where(
            and(
              eq(schema.sessionEvents.workspaceId, input.workspaceId),
              eq(schema.sessionEvents.sessionId, session.id),
              eq(schema.sessionEvents.type, "user.message"),
            ),
          )
          .orderBy(asc(schema.sessionEvents.sequence))
          .limit(1);
        let userEvent: typeof schema.sessionEvents.$inferSelect | undefined = existingUserEvents[0];
        let sequence = session.lastSequence;
        const insertedEvents: Array<typeof schema.sessionEvents.$inferSelect> = [];
        const runnable = effectiveControl.state === "active";
        const publicQueuedStatus: SessionStatus = "queued";
        let initializedNow = false;

        if (!userEvent) {
          const initialPayload = {
            text: canonicalInitialMessage,
            ...(session.resources.length ? { resources: session.resources } : {}),
            ...(session.tools.length ? { tools: session.tools } : {}),
          };
          const rows = await tx
            .insert(schema.sessionEvents)
            .values(
              withLosslessContentWriteVersion(
                [
                  {
                    accountId: session.accountId,
                    workspaceId: input.workspaceId,
                    sessionId: session.id,
                    sequence: ++sequence,
                    type: "session.created",
                    payload: {
                      ...input.createdEventPayload,
                      status: publicQueuedStatus,
                      createdBy: creator.initiator,
                    },
                  },
                  ...(appliedInitialAutomaticTitle
                    ? [
                        {
                          accountId: session.accountId,
                          workspaceId: input.workspaceId,
                          sessionId: session.id,
                          sequence: ++sequence,
                          type: "session.title_set" as const,
                          payload: {
                            title: appliedInitialAutomaticTitle,
                            source: "agent",
                          },
                        },
                      ]
                    : []),
                  ...(goal
                    ? [
                        {
                          accountId: session.accountId,
                          workspaceId: input.workspaceId,
                          sessionId: session.id,
                          sequence: ++sequence,
                          type: "goal.set" as const,
                          payload: {
                            goalId: goal.id,
                            text: goal.text,
                            ...(goal.successCriteria
                              ? { successCriteria: goal.successCriteria }
                              : {}),
                            rootConstraints: goal.rootConstraints,
                            version: goal.version,
                            objectiveRevision: goal.objectiveRevision,
                            mutationPolicy: goal.mutationPolicy,
                            actor: "api",
                            replaced: false,
                          },
                        },
                      ]
                    : []),
                  {
                    accountId: session.accountId,
                    workspaceId: input.workspaceId,
                    sessionId: session.id,
                    sequence: ++sequence,
                    type: "user.message",
                    payload: {
                      ...initialPayload,
                      ...(session.initialModelContext
                        ? { modelContext: session.initialModelContext }
                        : {}),
                      routing: runnable ? "accepted_for_execution" : "queued_for_execution",
                      initiator: creator.initiator,
                    },
                    clientEventId: input.clientEventId ?? `session-initial:${session.id}`,
                  },
                  {
                    accountId: session.accountId,
                    workspaceId: input.workspaceId,
                    sessionId: session.id,
                    sequence: ++sequence,
                    type: "session.status.changed",
                    payload: { status: publicQueuedStatus },
                  },
                ],
                "payload",
                "payloadCodecVersion",
              ),
            )
            .returning();
          insertedEvents.push(...rows);
          userEvent = rows.find((event) => event.type === "user.message");
          if (!userEvent) throw new Error("Failed to create initial user event");
          initializedNow = true;
        } else if (appliedInitialAutomaticTitle) {
          const [titleEvent] = await tx
            .insert(schema.sessionEvents)
            .values(
              withLosslessContentWriteVersion(
                {
                  accountId: session.accountId,
                  workspaceId: input.workspaceId,
                  sessionId: session.id,
                  sequence: ++sequence,
                  type: "session.title_set",
                  payload: {
                    title: appliedInitialAutomaticTitle,
                    source: "agent",
                  },
                },
                "payload",
                "payloadCodecVersion",
              ),
            )
            .returning();
          if (!titleEvent) throw new Error("Failed to append initial session title event");
          insertedEvents.push(titleEvent);
        }

        let [turn] = await tx
          .select()
          .from(schema.sessionTurns)
          .where(
            and(
              eq(schema.sessionTurns.workspaceId, input.workspaceId),
              eq(schema.sessionTurns.sessionId, session.id),
              eq(schema.sessionTurns.triggerEventId, userEvent.id),
            ),
          )
          .orderBy(asc(schema.sessionTurns.createdAt))
          .limit(1);
        let insertedTurn = false;
        let queueTailPosition = Number(session.queueTailPosition);
        if (!turn) {
          const initialPersonalConnectionDelegations = parsedPersonalConnectionDelegations(
            session.initialPersonalConnectionDelegations,
            `sessions:${session.workspaceId}:${session.id}:initial`,
          );
          const creatorHumanSubjectId =
            creator.initiator.kind === "subject" ? creator.initiator.subjectId : null;
          let initialTurnInitiatingHumanSubjectId =
            creatorHumanSubjectId ?? onlyMeMeetingSummaryOwner(session);
          let causalParentSubscriptionAuthority: SubscriptionPersonalAuthorityV2 | null = null;
          if (session.parentSessionId && session.parentTurnId) {
            const [causalParentTurn] = await tx
              .select({
                initiatingHumanSubjectId: schema.sessionTurns.initiatingHumanSubjectId,
                initiatorKind: schema.sessionTurns.initiatorKind,
                initiatorSubjectId: schema.sessionTurns.initiatorSubjectId,
                subscriptionAuthority: schema.sessionTurns.subscriptionAuthority,
              })
              .from(schema.sessionTurns)
              .where(
                and(
                  eq(schema.sessionTurns.accountId, session.accountId),
                  eq(schema.sessionTurns.workspaceId, input.workspaceId),
                  eq(schema.sessionTurns.sessionId, session.parentSessionId),
                  eq(schema.sessionTurns.id, session.parentTurnId),
                ),
              )
              .limit(1);
            if (!causalParentTurn) {
              throw new Error(`Causal parent turn not found: ${session.parentTurnId}`);
            }
            initialTurnInitiatingHumanSubjectId =
              causalParentTurn.initiatingHumanSubjectId ??
              (causalParentTurn.initiatorKind === "subject"
                ? causalParentTurn.initiatorSubjectId
                : null);
            causalParentSubscriptionAuthority = causalParentTurn.subscriptionAuthority ?? null;
          }
          queueTailPosition += 1;
          const acceptedAt = new Date();
          // v2 accepted authority for every provider on the shared core (M3
          // PR 2a; M4 X2b): the owner's own initial message freezes their
          // personal authority, and so does an Only me meeting summary, which
          // runs for its owner (the database proves the summary's shape and
          // owner again before it grants anything). A scheduled firing
          // copies its task's frozen value (M3 PR 3b). A child session's first
          // turn takes its exact causal parent turn's immutable value (M3 PR 3,
          // design 3.7 EP-T13), never a fresh computation: it gains nothing the
          // parent did not hold, and the database rechecks owner, session and
          // generation before any personal lease. A parent with no v2 value
          // yields the empty value. An entry restricted to the parent chat is
          // restricted to this child chat instead (same connection, owner and
          // generation), so a worker of the person's own turn can use the
          // account that turn could.
          const initialSubscriptionAuthority = subscriptionAuthorityV2OrEmpty(
            input.initialSubscriptionAuthority !== undefined
              ? input.initialSubscriptionAuthority
              : session.parentSessionId
                ? causalParentSubscriptionAuthority !== null
                  ? subscriptionAuthorityV2ForChildSession(causalParentSubscriptionAuthority, {
                      parentSessionId: session.parentSessionId,
                      childSessionId: session.id,
                    })
                  : await coreSubscriptionAuthorityV2ForAcceptanceInTransaction(
                      tx as unknown as Database,
                      {
                        accountId: session.accountId,
                        workspaceId: input.workspaceId,
                        sessionId: session.id,
                        acceptingSubjectId: null,
                      },
                    )
                : await coreSubscriptionAuthorityV2ForAcceptanceInTransaction(
                    tx as unknown as Database,
                    {
                      accountId: session.accountId,
                      workspaceId: input.workspaceId,
                      sessionId: session.id,
                      acceptingSubjectId:
                        creatorHumanSubjectId ?? onlyMeMeetingSummaryOwner(session),
                    },
                  ),
          );
          turn = await insertSessionTurn(tx as unknown as Database, {
            turn: {
              accountId: session.accountId,
              workspaceId: input.workspaceId,
              sessionId: session.id,
              triggerEventId: userEvent.id,
              temporalWorkflowId,
              status: "queued",
              promptRouting: runnable ? "accepted_for_execution" : "queued_for_execution",
              position: queueTailPosition,
              prompt: canonicalInitialMessage,
              modelContext: session.initialModelContext ?? null,
              resources: session.resources,
              tools: session.tools,
              toolsProvided: session.toolPolicy?.mode === "explicit",
              model: session.model,
              reasoningEffort: session.reasoningEffort,
              latencyMode: input.turnExecutionPolicy?.latencyMode ?? session.latencyMode,
              sandboxBackend: session.sandboxBackend,
              sandboxOs: session.sandboxOs,
              metadata: input.turnExecutionPolicy
                ? metadataWithTurnExecutionPolicyV1(
                    initialTurnMetadata(input),
                    input.turnExecutionPolicy,
                  )
                : initialTurnMetadata(input),
              lineage: {},
              createdAt: acceptedAt,
              updatedAt: acceptedAt,
            },
            origin: {
              source: "user",
              surface: input.surface ?? null,
              billingOrigin: input.billingOrigin ?? null,
            },
            authority: {
              initiator: creator,
              initiatingHumanSubjectId: initialTurnInitiatingHumanSubjectId,
              personalConnectionDelegations: initialPersonalConnectionDelegations,
              mcpAccountBindings: parseAcceptedMcpAccountBindings(
                session.initialMcpAccountBindings,
              ),
              connectionAccountIntent: parseConnectionAccountIntent(
                session.initialConnectionAccountIntent,
              ),
              xaiProviderAccountAuthoritySnapshot:
                session.initialXaiProviderAccountAuthoritySnapshot,
              claudeProviderAccountAuthoritySnapshot:
                session.initialClaudeProviderAccountAuthoritySnapshot,
              subscriptionAuthority: initialSubscriptionAuthority,
              executionContextTurnId: null,
              scheduledTaskRunId: null,
            },
          });
          insertedTurn = true;
        }
        await lockSessionEventWriteRows(tx as unknown as Database, {
          rowProjection: "event",
          workspaceId: input.workspaceId,
          controlLock: "already_locked",
          workspaceLock: "already_locked",
          turnIds: [turn.id],
        });

        const initialPersonalResourceIntent = session.initialPersonalResourceAttachmentIntent;
        if (insertedTurn && input.captureInitialTurnAuthority)
          await input.captureInitialTurnAuthority(tx as unknown as Database, turn.id);
        if (insertedTurn && session.parentSessionId && session.parentTurnId)
          await inheritExternalLinkTurnAuthority(tx as unknown as Database, {
            accountId: session.accountId,
            workspaceId: input.workspaceId,
            sessionId: session.id,
            turnId: turn.id,
            sourceTurnId: session.parentTurnId,
            kind: "child",
          });

        if (initialPersonalResourceIntent) {
          const attachmentInitiatingHumanSubjectId =
            turn.initiatingHumanSubjectId ??
            (turn.initiatorKind === "subject" ? turn.initiatorSubjectId : null);
          if (!attachmentInitiatingHumanSubjectId) {
            throw new Error("Atomic personal-resource attachment requires an initiating human");
          }
          const acceptedPersonalResources =
            turn.personalResourceProtocolVersion === 1 && turn.personalResourceAttachmentSummary
              ? {
                  summary: PersonalResourceAttachmentSummary.parse(
                    turn.personalResourceAttachmentSummary,
                  ),
                  replay: true,
                }
              : await acceptTurnPersonalResourceAttachmentInTransaction(tx as unknown as Database, {
                  accountId: session.accountId,
                  workspaceId: input.workspaceId,
                  sessionId: session.id,
                  turnId: turn.id,
                  subjectId: attachmentInitiatingHumanSubjectId,
                  intent: {
                    ...initialPersonalResourceIntent,
                    expectedAuthorityEpoch: session.authorityEpoch,
                    // Choosing the machine for a new chat is allowing it there.
                    explicitAllow: true,
                  },
                });
          // Only a renewal can come back empty.
          if (!acceptedPersonalResources) {
            throw new Error("a new session's personal resources were not attached");
          }
          turn = {
            ...turn,
            personalResourceAttachmentSummary: acceptedPersonalResources.summary,
            personalResourceProtocolVersion: 1,
          };
          const [existingAttachmentEvent] = await tx
            .select({ id: schema.sessionEvents.id })
            .from(schema.sessionEvents)
            .where(
              and(
                eq(schema.sessionEvents.workspaceId, input.workspaceId),
                eq(schema.sessionEvents.sessionId, session.id),
                eq(schema.sessionEvents.turnId, turn.id),
                eq(schema.sessionEvents.type, "session.personal_resources.attached"),
              ),
            )
            .limit(1);
          if (!existingAttachmentEvent) {
            const [attachmentEvent] = await tx
              .insert(schema.sessionEvents)
              .values(
                withLosslessContentWriteVersion(
                  {
                    accountId: session.accountId,
                    workspaceId: input.workspaceId,
                    sessionId: session.id,
                    turnId: turn.id,
                    sequence: ++sequence,
                    type: "session.personal_resources.attached",
                    payload: {
                      turnId: turn.id,
                      ...acceptedPersonalResources.summary,
                    },
                  },
                  "payload",
                  "payloadCodecVersion",
                ),
              )
              .returning();
            if (!attachmentEvent) {
              throw new Error("Failed to append initial personal-resource attachment event");
            }
            insertedEvents.push(attachmentEvent);
          }
        }

        const [queuedEvent] = await tx
          .select({ id: schema.sessionEvents.id })
          .from(schema.sessionEvents)
          .where(
            and(
              eq(schema.sessionEvents.workspaceId, input.workspaceId),
              eq(schema.sessionEvents.sessionId, session.id),
              eq(schema.sessionEvents.turnId, turn.id),
              eq(schema.sessionEvents.type, "turn.queued"),
            ),
          )
          .limit(1);
        if (!queuedEvent) {
          const [event] = await tx
            .insert(schema.sessionEvents)
            .values(
              withLosslessContentWriteVersion(
                {
                  accountId: session.accountId,
                  workspaceId: input.workspaceId,
                  sessionId: session.id,
                  turnId: turn.id,
                  sequence: ++sequence,
                  type: "turn.queued",
                  payload: {
                    turnId: turn.id,
                    triggerEventId: userEvent.id,
                    source: turn.source,
                    ...(turn.promptRouting ? { routing: turn.promptRouting } : {}),
                    initiator: creator.initiator,
                  },
                },
                "payload",
                "payloadCodecVersion",
              ),
            )
            .returning();
          if (!event) throw new Error("Failed to create initial turn event");
          insertedEvents.push(event);
        }

        const turnNeedsWake = turn.status === "queued" && runnable;
        const sessionNeedsRepair =
          session.temporalWorkflowId !== temporalWorkflowId ||
          session.lastSequence !== sequence ||
          insertedTurn ||
          (turn.status === "queued" && session.status !== publicQueuedStatus);
        if (sessionNeedsRepair) {
          await tx
            .update(schema.sessions)
            .set({
              temporalWorkflowId,
              ...(insertedTurn
                ? {
                    queueVersion: session.queueVersion + 1,
                    queueTailPosition,
                  }
                : {}),
              ...(turn.status === "queued" ? { status: publicQueuedStatus } : {}),
              updatedAt: new Date(),
            })
            .where(
              and(
                eq(schema.sessions.workspaceId, input.workspaceId),
                eq(schema.sessions.id, session.id),
              ),
            );
        }
        const workflowWakeRevision = turnNeedsWake
          ? await enqueueSessionWorkflowWakeInTransaction(tx as unknown as Database, {
              accountId: session.accountId,
              workspaceId: input.workspaceId,
              sessionId: session.id,
              temporalWorkflowId,
              reason: "initial_session",
            })
          : null;
        if (initializedNow && input.consumeNewSessionDraft) {
          await setSubjectRlsContext(
            tx as unknown as Database,
            input.consumeNewSessionDraft.subjectId,
          );
          await seedNewSessionDraftInTransaction(tx as unknown as Database, {
            workspaceId: input.workspaceId,
            subjectId: input.consumeNewSessionDraft.subjectId,
            expectedRevision: input.consumeNewSessionDraft.expectedRevision,
            ...(input.consumeNewSessionDraft.expectedSnapshot
              ? {
                  expectedSnapshot: input.consumeNewSessionDraft.expectedSnapshot,
                }
              : {}),
            ...(input.consumeNewSessionDraft.acceptedSelection
              ? {
                  acceptedSelection: input.consumeNewSessionDraft.acceptedSelection,
                }
              : {}),
          });
        } else if (initializedNow && input.rememberNewSessionSelection) {
          await setSubjectRlsContext(
            tx as unknown as Database,
            input.rememberNewSessionSelection.subjectId,
          );
          await rememberNewSessionSelectionInTransaction(tx as unknown as Database, {
            workspaceId: input.workspaceId,
            subjectId: input.rememberNewSessionSelection.subjectId,
            acceptedSelection: input.rememberNewSessionSelection.acceptedSelection,
          });
        }
        const changed =
          insertedGoal ||
          insertedEvents.length > 0 ||
          insertedTurn ||
          sessionNeedsRepair ||
          workflowWakeRevision !== null;
        return {
          events: insertedEvents.map(mapEvent),
          turn: mapSessionTurn(turn),
          temporalWorkflowId,
          workflowWakeRevision,
          changed,
        };
      }),
  );
}
